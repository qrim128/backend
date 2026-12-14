'use strict';
// Minimal .env loader (no dependency): KEY=value lines next to server.js; real environment variables win.
try {
  for (const line of require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
} catch { /* no .env file */ }
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const Database = require('better-sqlite3');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY;
const TOKEN_SECRET = process.env.TOKEN_SECRET;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
// How THIS server reaches the FiveM server's smartphone resource (its HTTP bridge), e.g. http://127.0.0.1:30120/smartphone
const FIVEM_URL = (process.env.FIVEM_URL || '').replace(/\/+$/, '');
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
if (!API_KEY || !TOKEN_SECRET) { console.error('Set API_KEY and TOKEN_SECRET (see .env.example)'); process.exit(1); }

// ---------- database ----------
const db = new Database(process.env.DB_FILE || path.join(__dirname, 'phone.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  citizen_id TEXT PRIMARY KEY, name TEXT, phone_number TEXT, serial TEXT, model TEXT
);
CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT, is_group INTEGER NOT NULL DEFAULT 0,
  group_name TEXT, group_avatar TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_members (
  thread_id INTEGER NOT NULL, citizen_id TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, citizen_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL, sender_cid TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '', attachments TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, payload TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS call_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, number TEXT NOT NULL,
  direction TEXT NOT NULL, duration_sec INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_call_logs_cid ON call_logs(citizen_id, id);
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id INTEGER NOT NULL, citizen_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (message_id, citizen_id)
);
CREATE TABLE IF NOT EXISTS message_pins (
  thread_id INTEGER NOT NULL, message_id INTEGER NOT NULL, pinned_by TEXT, at TEXT NOT NULL, PRIMARY KEY (thread_id, message_id)
);
CREATE TABLE IF NOT EXISTS message_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL, reporter_cid TEXT, reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending', reported_at TEXT NOT NULL, reviewed_at TEXT, reviewed_by TEXT, note TEXT
);
`);
// columns added after the first release (ignored if they already exist)
for (const sql of ['ALTER TABLE threads ADD COLUMN creator_cid TEXT', 'ALTER TABLE thread_members ADD COLUMN moderator INTEGER NOT NULL DEFAULT 0']) {
  try { db.exec(sql); } catch { /* column already exists */ }
}
const q = (sql) => db.prepare(sql);
const nowIso = () => new Date().toISOString();

// ---------- tokens ----------
const b64 = (b) => Buffer.from(b).toString('base64url');
function signToken(payload) {
  const body = b64(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest();
  let given; try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expect.length || !crypto.timingSafeEqual(given, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

// ---------- websocket hub ----------
const hubs = { messages: new Map(), notifications: new Map() };   // path -> Map(cid -> Set(ws))
function push(channel, cid, obj) {
  const set = hubs[channel]?.get(cid);
  if (!set) return false;
  const data = JSON.stringify(obj);
  for (const ws of set) if (ws.readyState === 1) ws.send(data);
  return set.size > 0;
}
const isOnline = (channel, cid) => (hubs[channel]?.get(cid)?.size || 0) > 0;

// ---------- model helpers ----------
const userRow = (cid) => q('SELECT * FROM users WHERE citizen_id = ?').get(cid);
const membersOf = (tid) => q('SELECT citizen_id FROM thread_members WHERE thread_id = ? ORDER BY rowid').all(tid).map((r) => r.citizen_id);

function reactionsOf(messageId) {
  const by = new Map();
  for (const r of q('SELECT citizen_id, emoji FROM message_reactions WHERE message_id = ? ORDER BY rowid').all(messageId)) {
    if (!by.has(r.emoji)) by.set(r.emoji, []);
    by.get(r.emoji).push(r.citizen_id);
  }
  return [...by].map(([emoji, citizenIds]) => ({ emoji, citizenIds }));
}

function messageOut(row, viewerCid) {
  const out = {
    id: row.id, threadId: row.thread_id, senderCitizenId: row.sender_cid,
    senderName: userRow(row.sender_cid)?.name || undefined,
    senderNumber: userRow(row.sender_cid)?.phone_number || undefined,
    text: row.deleted_at ? '' : row.text,
    attachments: row.deleted_at ? [] : JSON.parse(row.attachments),
    createdAt: row.created_at, deletedAt: row.deleted_at || undefined, reactions: reactionsOf(row.id),
  };
  if (viewerCid === row.sender_cid || viewerCid === undefined) {
    const others = q('SELECT last_read_id FROM thread_members WHERE thread_id = ? AND citizen_id != ?').all(row.thread_id, row.sender_cid);
    out.status = others.length && others.every((o) => o.last_read_id >= row.id) ? 'read' : 'delivered';
  }
  return out;
}

function threadOut(tid, viewerCid) {
  const t = q('SELECT * FROM threads WHERE id = ?').get(tid);
  if (!t) return null;
  const participants = membersOf(tid);
  const names = {};
  for (const c of participants) { const n = userRow(c)?.name; if (n) names[c] = n; }
  const last = q('SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(tid);
  const me = q('SELECT last_read_id FROM thread_members WHERE thread_id = ? AND citizen_id = ?').get(tid, viewerCid);
  const unread = q('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND id > ? AND sender_cid != ? AND deleted_at IS NULL')
    .get(tid, me?.last_read_id || 0, viewerCid).n;
  return {
    id: t.id, participants, isGroup: !!t.is_group, groupName: t.group_name || undefined,
    groupAvatar: t.group_avatar || undefined, participantNames: names,
    creatorCitizenId: t.is_group ? (t.creator_cid || participants[0]) : undefined,
    moderatorCitizenIds: t.is_group ? q('SELECT citizen_id FROM thread_members WHERE thread_id = ? AND moderator = 1').all(tid).map((r) => r.citizen_id) : undefined,
    lastMessage: last ? messageOut(last, viewerCid) : undefined, unreadCount: unread,
  };
}

function addNotification(cid, { appId, title, body, targetId, imageUrl }) {
  const u = userRow(cid);
  const payload = { id: '', appId, title, body, timestamp: Date.now(), serial: u?.serial, model: u?.model };
  if (imageUrl) payload.imageUrl = String(imageUrl);                                   // shown in the banner / on-screen toast instead of text like "Sent a photo"
  if (targetId !== undefined && targetId !== null) payload.targetId = String(targetId);   // lets a tap on the notification open that item (e.g. a Dynasty 8 viewing)
  const info = q('INSERT INTO notifications (citizen_id, payload, created_at) VALUES (?, ?, ?)').run(cid, '{}', nowIso());
  payload.id = `n-${info.lastInsertRowid}`;
  q('UPDATE notifications SET payload = ? WHERE id = ?').run(JSON.stringify(payload), info.lastInsertRowid);
  if (push('notifications', cid, { type: 'notification', payload })) {
    q('UPDATE notifications SET delivered = 1 WHERE id = ?').run(info.lastInsertRowid);
  }
}

// ---------- http ----------
const app = express();
app.use((req, res, next) => {            // NUI (nui://resource) is a cross-origin caller
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Admin-Key',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '12mb' }));

const uploadDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
app.use('/files', express.static(uploadDir, { maxAge: '7d' }));

// --- internal (called by the FiveM server with X-Api-Key) ---
function internalAuth(req, res, next) {
  const a = Buffer.from(String(req.get('X-Api-Key') || ''));
  const b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'bad api key' });
  next();
}
app.post('/internal/session', internalAuth, (req, res) => {
  const { citizenId, name, phoneNumber, serial, model } = req.body || {};
  if (!citizenId) return res.status(400).json({ error: 'citizenId required' });
  q(`INSERT INTO users (citizen_id, name, phone_number, serial, model) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(citizen_id) DO UPDATE SET name = excluded.name, phone_number = excluded.phone_number,
       serial = excluded.serial, model = excluded.model`)
    .run(citizenId, name || null, phoneNumber || null, serial || null, model || null);
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  let profile = {};
  try { profile = Object.fromEntries(q('SELECT slot, url FROM profile_media WHERE citizen_id = ?').all(citizenId).map((r) => [r.slot, r.url])); } catch { /* table is created by routes/extras.js */ }
  res.json({ token: signToken({ cid: citizenId, exp: expiresAt }), expiresAt, isAdmin: !!(ctx.isAdmin && ctx.isAdmin(citizenId)), profile });
});
app.post('/internal/call-log', internalAuth, (req, res) => {
  const { citizenId, number, direction, durationSec } = req.body || {};
  if (!citizenId || !number || !['incoming', 'outgoing', 'missed'].includes(direction)) return res.status(400).json({ error: 'bad body' });
  q('INSERT INTO call_logs (citizen_id, number, direction, duration_sec, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(citizenId, number, direction, Math.max(0, Number(durationSec) || 0), nowIso());
  res.json({ ok: true });
});
app.post('/internal/call-logs', internalAuth, (req, res) => {
  const { citizenId } = req.body || {};
  if (!citizenId) return res.status(400).json({ error: 'bad body' });
  const rows = q('SELECT * FROM call_logs WHERE citizen_id = ? ORDER BY id DESC LIMIT 100').all(citizenId);
  res.json({ logs: rows.map((r) => ({ id: r.id, number: r.number, direction: r.direction, durationSec: r.duration_sec, timestamp: Date.parse(r.created_at) || Date.now() })) });
});
app.post('/internal/notify', internalAuth, (req, res) => {
  const { citizenId, appId, title, body, targetId } = req.body || {};
  if (!citizenId || !title) return res.status(400).json({ error: 'bad body' });
  addNotification(citizenId, { appId: appId || 'system', title, body: body || '', targetId: targetId ? String(targetId) : undefined });
  res.json({ ok: true });
});

// --- phone api (Bearer token) ---
function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get('Authorization') || '');
  const p = m && verifyToken(m[1]);
  if (!p) return res.status(401).json({ error: 'unauthorized' });
  req.cid = p.cid;
  next();
}
const publicApi = express.Router();       // unauthenticated /api/v1 routes (e.g. images loaded by <img> tags)
app.use('/api/v1', publicApi);
const api = express.Router();
api.use(auth);

api.get('/me', (req, res) => {
  const u = userRow(req.cid);
  res.json({ citizenId: req.cid, name: u?.name, phoneNumber: u?.phone_number });
});

api.get('/messages/threads', (req, res) => {
  const ids = q('SELECT tm.thread_id FROM thread_members tm WHERE tm.citizen_id = ? AND tm.hidden = 0').all(req.cid).map((r) => r.thread_id);
  const threads = ids.map((id) => threadOut(id, req.cid)).filter(Boolean);
  threads.sort((a, b) => (b.lastMessage?.id || 0) - (a.lastMessage?.id || 0));
  res.json({ threads });
});

api.post('/messages/threads', (req, res) => {
  const ids = [...new Set([req.cid, ...((req.body && req.body.participantCitizenIds) || []).map(String)])];
  if (ids.length < 2) return res.status(400).json({ error: 'need at least one other participant' });
  const groupName = req.body.groupName ? String(req.body.groupName).slice(0, 60) : null;
  const isGroup = ids.length > 2 || !!groupName;
  let tid;
  if (!isGroup) {
    tid = q(`SELECT t.id FROM threads t WHERE t.is_group = 0
             AND EXISTS (SELECT 1 FROM thread_members WHERE thread_id = t.id AND citizen_id = ?)
             AND EXISTS (SELECT 1 FROM thread_members WHERE thread_id = t.id AND citizen_id = ?)`).get(ids[0], ids[1])?.id;
    if (tid) q('UPDATE thread_members SET hidden = 0 WHERE thread_id = ? AND citizen_id = ?').run(tid, req.cid);
  }
  if (!tid) {
    tid = q('INSERT INTO threads (is_group, group_name, created_at, creator_cid) VALUES (?, ?, ?, ?)').run(isGroup ? 1 : 0, groupName, nowIso(), isGroup ? req.cid : null).lastInsertRowid;
    const ins = q('INSERT INTO thread_members (thread_id, citizen_id) VALUES (?, ?)');
    for (const c of ids) ins.run(tid, c);
    for (const c of ids) if (c !== req.cid) push('messages', c, { type: 'thread.new', payload: threadOut(tid, c) });
  }
  res.json({ thread: threadOut(Number(tid), req.cid) });
});

const isMember = (tid, cid) => !!q('SELECT 1 FROM thread_members WHERE thread_id = ? AND citizen_id = ?').get(tid, cid);

api.get('/messages/threads/:id/messages', (req, res) => {
  const tid = Number(req.params.id);
  if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = q('SELECT * FROM messages WHERE thread_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(tid, before, limit).reverse();
  res.json({ messages: rows.map((r) => messageOut(r, req.cid)) });
});

api.post('/messages/threads/:id/messages', (req, res) => {
  const tid = Number(req.params.id);
  if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
  const text = String((req.body && req.body.text) || '').slice(0, 4000);
  const attachments = Array.isArray(req.body?.attachments)
    ? req.body.attachments.filter((a) => a && ['image', 'video'].includes(a.type) && typeof a.url === 'string').slice(0, 10).map((a) => ({ type: a.type, url: a.url }))
    : [];
  if (!text && !attachments.length) return res.status(400).json({ error: 'empty message' });

  const id = q('INSERT INTO messages (thread_id, sender_cid, text, attachments, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(tid, req.cid, text, JSON.stringify(attachments), nowIso()).lastInsertRowid;
  q('UPDATE thread_members SET last_read_id = ? WHERE thread_id = ? AND citizen_id = ?').run(id, tid, req.cid);
  q('UPDATE thread_members SET hidden = 0 WHERE thread_id = ?').run(tid);

  const row = q('SELECT * FROM messages WHERE id = ?').get(id);
  const sender = userRow(req.cid);
  const thread = q('SELECT * FROM threads WHERE id = ?').get(tid);
  let delivered = false;
  for (const c of membersOf(tid)) {
    if (c === req.cid) continue;
    if (push('messages', c, { type: 'message.new', payload: messageOut(row, c) })) delivered = true;
    addNotification(c, {
      appId: 'messages',
      targetId: String(tid),
      title: thread.is_group ? (thread.group_name || 'Group') : (sender?.name || sender?.phone_number || 'New message'),
      body: text || (attachments[0]?.type === 'video' ? 'Sent a video' : ''),   // photo-only messages show the photo itself (imageUrl)
      imageUrl: attachments.find((a) => a.type === 'image')?.url,
    });
  }
  if (delivered) push('messages', req.cid, { type: 'message.delivered', payload: { threadId: tid, upToMessageId: id } });
  res.json({ message: messageOut(row, req.cid) });
});

api.post('/messages/threads/:id/read', (req, res) => {
  const tid = Number(req.params.id);
  if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
  const last = q('SELECT MAX(id) AS m FROM messages WHERE thread_id = ?').get(tid).m || 0;
  q('UPDATE thread_members SET last_read_id = ? WHERE thread_id = ? AND citizen_id = ?').run(last, tid, req.cid);
  for (const c of membersOf(tid)) if (c !== req.cid) push('messages', c, { type: 'message.read', payload: { threadId: tid, upToMessageId: last } });
  res.json({ ok: true });
});

api.post('/messages/threads/:id/hide', (req, res) => {
  q('UPDATE thread_members SET hidden = 1 WHERE thread_id = ? AND citizen_id = ?').run(Number(req.params.id), req.cid);
  res.json({ ok: true });
});

api.delete('/messages/threads/:id/messages/:mid', (req, res) => {
  const tid = Number(req.params.id), mid = Number(req.params.mid);
  const row = q('SELECT * FROM messages WHERE id = ? AND thread_id = ?').get(mid, tid);
  if (!row || row.sender_cid !== req.cid) return res.status(404).json({ error: 'not found' });
  q('UPDATE messages SET deleted_at = ? WHERE id = ?').run(nowIso(), mid);
  for (const c of membersOf(tid)) push('messages', c, { type: 'message.deleted', payload: { threadId: tid, messageId: mid } });
  res.json({ ok: true });
});

api.get('/notifications/backlog', (req, res) => {
  const rows = q('SELECT id, payload FROM notifications WHERE citizen_id = ? AND delivered = 0 ORDER BY id').all(req.cid);
  q('UPDATE notifications SET delivered = 1 WHERE citizen_id = ? AND delivered = 0').run(req.cid);
  res.json({ notifications: rows.map((r) => JSON.parse(r.payload)) });
});

api.get('/calls/logs', (req, res) => {
  const rows = q('SELECT * FROM call_logs WHERE citizen_id = ? ORDER BY id DESC LIMIT 100').all(req.cid);
  res.json({ logs: rows.map((r) => ({ id: r.id, number: r.number, direction: r.direction, durationSec: r.duration_sec, createdAt: r.created_at })) });
});

const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm' };
const upload = multer({
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (EXT[file.mimetype] || '')),
  }),
  fileFilter: (req, file, cb) => cb(null, !!EXT[file.mimetype]),
});
api.post('/storage/upload', upload.any(), (req, res) => {
  const f = (req.files || [])[0];
  if (!f) return res.status(400).json({ error: 'no valid file' });
  const url = `${PUBLIC_URL}/files/${f.filename}`;
  res.json({ image: { url, size: f.size }, url });
});

// ---------- feature modules (routes/*.js) ----------
const wsChannels = { '/ws/messages': { name: 'messages' }, '/ws/notifications': { name: 'notifications' } };
function registerChannel(wsPath, name, opts = {}) {      // opts.onMessage(ws, cid, data), opts.onConnect(ws, cid, url), opts.onClose(ws, cid)
  if (!hubs[name]) hubs[name] = new Map();
  wsChannels[wsPath] = { name, ...opts };
}
// --- bridge to the FiveM server (qrim-banking answers through the smartphone resource) ---
// Always resolves to { status, json } and never throws, so routes can pass it straight to the phone.
async function fivem(pathname, body) {
  if (!FIVEM_URL) return { status: 503, json: { error: 'Fleeca Bank is not connected to the game server yet.' } };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(FIVEM_URL + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': API_KEY },
      body: JSON.stringify(body || {}),
      signal: ctl.signal,
    });
    let json = {};
    try { json = await r.json(); } catch { /* empty body */ }
    // a 401 here means OUR key is wrong; the phone must not read that as "you are logged out"
    if (r.status === 401) return { status: 502, json: { error: 'Fleeca Bank rejected the connection (check API_KEY).' } };
    return { status: r.status, json };
  } catch {
    return { status: 503, json: { error: 'Fleeca Bank is unreachable right now.' } };
  } finally {
    clearTimeout(timer);
  }
}

const ctx = { app, api, publicApi, fivem, q, db, push, hubs, isOnline, userRow, nowIso, addNotification, internalAuth, multer, crypto, uploadDir, PUBLIC_URL, registerChannel, verifyToken, membersOf, threadOut, messageOut, reactionsOf };
for (const f of fs.readdirSync(path.join(__dirname, 'routes')).sort()) if (f.endsWith('.js')) require('./routes/' + f)(ctx);

// everything the UI calls that this server doesn't implement: 404 (the UI falls back to its built-in data)
api.use((req, res) => res.status(404).json({ error: 'not implemented' }));
app.use('/api/v1', api);
app.get('/health', (req, res) => res.json({ ok: true }));

// ---------- websockets ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const cfg = wsChannels[url.pathname];
  const p = verifyToken(url.searchParams.get('token'));
  if (!p) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  if (!cfg) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const map = hubs[cfg.name];
    if (!map.has(p.cid)) map.set(p.cid, new Set());
    map.get(p.cid).add(ws);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => {
      if (!cfg.onMessage) return;
      let data; try { data = JSON.parse(raw.toString()); } catch { return; }
      try { cfg.onMessage(ws, p.cid, data); } catch (e) { console.error('ws handler', url.pathname, e); }
    });
    ws.on('close', () => { const s = map.get(p.cid); s?.delete(ws); if (s && !s.size) map.delete(p.cid); try { cfg.onClose?.(ws, p.cid); } catch { /* ignore */ } });
    try { cfg.onConnect?.(ws, p.cid, url); } catch (e) { console.error('ws connect', url.pathname, e); }
  });
});
setInterval(() => {                         // drop dead sockets
  for (const map of Object.values(hubs)) for (const set of map.values()) for (const ws of set) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`phone-backend listening on :${PORT} (public ${PUBLIC_URL})`));