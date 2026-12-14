'use strict';
// Gallery, Mail, Personalization (sounds), Presenter, Weazel News, Fleeca (proxy to the in-game bank), audio uploads.
module.exports = function (ctx) {
  const { api, app, q, db, push, userRow, nowIso, addNotification, internalAuth, multer, crypto, uploadDir, PUBLIC_URL } = ctx;

  db.exec(`
  CREATE TABLE IF NOT EXISTS gallery_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'photo',
    album TEXT, favorite INTEGER NOT NULL DEFAULT 0, duration INTEGER, thumb TEXT, size INTEGER, taken_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_gallery_cid ON gallery_photos(citizen_id, id);
  CREATE TABLE IF NOT EXISTS mail (
    id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, sender TEXT, address TEXT, subject TEXT, body TEXT,
    received_at TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1, flagged INTEGER NOT NULL DEFAULT 0, action TEXT);
  CREATE INDEX IF NOT EXISTS idx_mail_cid ON mail(citizen_id, id);
  CREATE TABLE IF NOT EXISTS sounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, audio_url TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, uploaded_by TEXT);
  CREATE TABLE IF NOT EXISTS slideshows (
    id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, title TEXT NOT NULL, slides TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS weazel_articles (
    id TEXT PRIMARY KEY, category TEXT NOT NULL, title TEXT NOT NULL, summary TEXT, body TEXT NOT NULL DEFAULT '[]',
    author TEXT NOT NULL, published_at INTEGER NOT NULL, hero TEXT, headline INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS weazel_announcements (
    id TEXT PRIMARY KEY, agency TEXT NOT NULL, title TEXT NOT NULL, body TEXT, posted_at INTEGER NOT NULL, priority TEXT NOT NULL DEFAULT 'info');
  CREATE TABLE IF NOT EXISTS weazel_ads (
    id TEXT PRIMARY KEY, sponsor TEXT NOT NULL, tagline TEXT, cta TEXT, accent TEXT, app_id TEXT);
  CREATE TABLE IF NOT EXISTS weazel_tips (
    id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT, category TEXT, text TEXT, extra TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS weazel_state (k TEXT PRIMARY KEY, v TEXT);
  `);

  const MAX_VIDEOS = 20;
  const toInt = (v) => Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : null;

  // ---------------- uploads: audio / sounds / delete-video ----------------
  const AEXT = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav', 'audio/ogg': '.ogg', 'audio/webm': '.webm', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/x-m4a': '.m4a' };
  const audioUpload = multer({
    limits: { fileSize: 40 * 1024 * 1024, files: 1 },
    storage: multer.diskStorage({ destination: uploadDir, filename: (req, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (AEXT[f.mimetype] || '.mp3')) }),
    fileFilter: (req, f, cb) => cb(null, !!AEXT[f.mimetype] || /\.(mp3|wav|ogg|m4a|aac|webm)$/i.test(f.originalname || '')),
  });
  const audioReply = (req, res) => {
    const f = (req.files || [])[0];
    if (!f) return res.status(400).json({ error: 'no valid audio file' });
    const url = `${PUBLIC_URL}/files/${f.filename}`;
    res.json({ audio: { url, size: f.size }, url });
  };
  api.post('/storage/upload-audio', audioUpload.any(), audioReply);
  api.post('/storage/upload-sound', audioUpload.any(), audioReply);
  api.post('/storage/delete-video', (req, res) => {
    const m = /\/files\/([a-f0-9]+\.[a-z0-9]+)$/i.exec(String(req.body?.url || ''));
    if (m) fs_unlink(m[1]);
    res.json({ ok: true });
  });
  function fs_unlink(name) { try { require('fs').unlinkSync(require('path').join(uploadDir, name)); } catch { /* already gone */ } }

  // ---------------- gallery ----------------
  const photoOut = (r) => ({
    id: r.id, url: r.url, takenAt: r.taken_at, album: r.album || undefined, favorite: !!r.favorite,
    kind: r.kind, durationSeconds: r.duration ?? undefined, thumbnailUrl: r.thumb || undefined, sizeBytes: r.size || undefined,
  });
  api.get('/gallery/photos', (req, res) => {
    const rows = q('SELECT * FROM gallery_photos WHERE citizen_id = ? ORDER BY id DESC').all(req.cid);
    res.json({ photos: rows.map(photoOut), maxVideos: MAX_VIDEOS });
  });
  api.post('/gallery/photos', (req, res) => {
    const b = req.body || {};
    if (typeof b.url !== 'string' || !b.url) return res.status(400).json({ error: 'url required' });
    const kind = b.kind === 'video' ? 'video' : 'photo';
    if (kind === 'video') {
      const n = q("SELECT COUNT(*) n FROM gallery_photos WHERE citizen_id = ? AND kind = 'video'").get(req.cid).n;
      if (n >= MAX_VIDEOS) return res.status(409).json({ error: `video limit reached (${MAX_VIDEOS})` });
    }
    const id = q('INSERT INTO gallery_photos (citizen_id,url,kind,album,duration,thumb,size,taken_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(req.cid, b.url, kind, b.album || null, toInt(b.durationSeconds), b.thumbnailUrl || null, toInt(b.sizeBytes), nowIso()).lastInsertRowid;
    res.json({ photo: photoOut(q('SELECT * FROM gallery_photos WHERE id = ?').get(id)) });
  });
  api.patch('/gallery/photos/:id', (req, res) => {
    const row = q('SELECT * FROM gallery_photos WHERE id = ? AND citizen_id = ?').get(Number(req.params.id), req.cid);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (req.body.favorite !== undefined) q('UPDATE gallery_photos SET favorite = ? WHERE id = ?').run(req.body.favorite ? 1 : 0, row.id);
    if (req.body.album !== undefined) q('UPDATE gallery_photos SET album = ? WHERE id = ?').run(req.body.album || null, row.id);
    res.json({ photo: photoOut(q('SELECT * FROM gallery_photos WHERE id = ?').get(row.id)) });
  });
  api.delete('/gallery/photos/:id', (req, res) => {
    const row = q('SELECT * FROM gallery_photos WHERE id = ? AND citizen_id = ?').get(Number(req.params.id), req.cid);
    if (!row) return res.status(404).json({ error: 'not found' });
    q('DELETE FROM gallery_photos WHERE id = ?').run(row.id);
    res.json({ ok: true });
  });

  // ---------------- mail ----------------
  const mailOut = (r) => ({
    id: r.id, sender: r.sender || 'Unknown', address: r.address || '', subject: r.subject || '(no subject)', body: r.body || '',
    receivedAt: r.received_at, unread: !!r.unread, flagged: !!r.flagged, action: r.action ? JSON.parse(r.action) : undefined,
  });
  api.get('/mail', (req, res) => {
    res.json({ mail: q('SELECT * FROM mail WHERE citizen_id = ? ORDER BY id DESC LIMIT 200').all(req.cid).map(mailOut) });
  });
  api.post('/mail/:id/read', (req, res) => { q('UPDATE mail SET unread = 0 WHERE id = ? AND citizen_id = ?').run(Number(req.params.id), req.cid); res.json({ ok: true }); });
  api.patch('/mail/:id', (req, res) => {
    if (req.body.flagged !== undefined) q('UPDATE mail SET flagged = ? WHERE id = ? AND citizen_id = ?').run(req.body.flagged ? 1 : 0, Number(req.params.id), req.cid);
    res.json({ ok: true });
  });
  api.delete('/mail/:id', (req, res) => { q('DELETE FROM mail WHERE id = ? AND citizen_id = ?').run(Number(req.params.id), req.cid); res.json({ ok: true }); });

  function sendMail(cid, { sender, address, subject, body, action }) {
    const id = q('INSERT INTO mail (citizen_id,sender,address,subject,body,received_at,action) VALUES (?,?,?,?,?,?,?)')
      .run(cid, sender || 'System', address || 'no-reply@ifruit.mail', subject || '', body || '', nowIso(), action ? JSON.stringify(action) : null).lastInsertRowid;
    addNotification(cid, { appId: 'mail', targetId: String(id), title: sender || 'New mail', body: subject || '' });
    return id;
  }
  ctx.sendMail = sendMail;
  app.post('/internal/mail', internalAuth, (req, res) => {
    const b = req.body || {};
    if (!b.citizenId) return res.status(400).json({ error: 'citizenId required' });
    res.json({ ok: true, id: sendMail(b.citizenId, b) });
  });

  // ---------------- personalization: ringtones / notification sounds ----------------
  const soundOut = (r) => ({ id: r.id, kind: r.kind, name: r.name, audioUrl: r.audio_url, disabled: !!r.disabled, createdAt: r.created_at, uploadedBy: r.uploaded_by || undefined });
  api.get('/personalization/sounds', (req, res) => {
    const kind = req.query.kind === 'notification' ? 'notification' : 'ringtone';
    res.json({ sounds: q('SELECT * FROM sounds WHERE kind = ? AND disabled = 0 ORDER BY id DESC').all(kind).map(soundOut) });
  });
  const needAdmin = (req, res, next) => (ctx.isAdmin(req.cid, 'personalization') ? next() : res.status(403).json({ error: 'staff only' }));
  api.get('/personalization/admin/sounds', needAdmin, (req, res) => res.json({ sounds: q('SELECT * FROM sounds ORDER BY id DESC').all().map(soundOut) }));
  api.post('/personalization/admin/sounds', needAdmin, (req, res) => {
    const b = req.body || {};
    if (!['ringtone', 'notification'].includes(b.kind) || !b.name || !b.audioUrl) return res.status(400).json({ error: 'bad body' });
    const id = q('INSERT INTO sounds (kind,name,audio_url,created_at,uploaded_by) VALUES (?,?,?,?,?)').run(b.kind, String(b.name).slice(0, 60), b.audioUrl, nowIso(), req.cid).lastInsertRowid;
    res.json({ sound: soundOut(q('SELECT * FROM sounds WHERE id = ?').get(id)) });
  });
  api.post('/personalization/admin/sounds/:id/disable', needAdmin, (req, res) => { q('UPDATE sounds SET disabled = 1 WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
  api.post('/personalization/admin/sounds/:id/enable', needAdmin, (req, res) => { q('UPDATE sounds SET disabled = 0 WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });

  // ---------------- presenter (slideshows) ----------------
  const showOut = (r) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at, slides: JSON.parse(r.slides) });
  const cleanSlides = (s) => (Array.isArray(s) ? s.slice(0, 60) : []);
  api.get('/presenter/slideshows', (req, res) => res.json({ slideshows: q('SELECT * FROM slideshows WHERE citizen_id = ? ORDER BY updated_at DESC').all(req.cid).map(showOut) }));
  api.post('/presenter/slideshows', (req, res) => {
    const b = req.body || {}; const t = nowIso();
    const id = q('INSERT INTO slideshows (citizen_id,title,slides,created_at,updated_at) VALUES (?,?,?,?,?)').run(req.cid, String(b.title || 'Untitled').slice(0, 80), JSON.stringify(cleanSlides(b.slides)), t, t).lastInsertRowid;
    res.json({ slideshow: showOut(q('SELECT * FROM slideshows WHERE id = ?').get(id)) });
  });
  api.put('/presenter/slideshows/:id', (req, res) => {
    const row = q('SELECT * FROM slideshows WHERE id = ? AND citizen_id = ?').get(Number(req.params.id), req.cid);
    if (!row) return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    q('UPDATE slideshows SET title = ?, slides = ?, updated_at = ? WHERE id = ?').run(String(b.title ?? row.title).slice(0, 80), JSON.stringify(b.slides ? cleanSlides(b.slides) : JSON.parse(row.slides)), nowIso(), row.id);
    res.json({ slideshow: showOut(q('SELECT * FROM slideshows WHERE id = ?').get(row.id)) });
  });
  api.delete('/presenter/slideshows/:id', (req, res) => { q('DELETE FROM slideshows WHERE id = ? AND citizen_id = ?').run(Number(req.params.id), req.cid); res.json({ ok: true }); });

  // presenter slide media (images / short videos used inside slideshows): {image:{url}} / {video:{url}}
  const PMEDIA = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm' };
  const pUp = multer({ limits: { fileSize: 25 * 1024 * 1024, files: 1 }, storage: multer.diskStorage({ destination: uploadDir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (PMEDIA[f.mimetype] || '')) }), fileFilter: (r, f, cb) => cb(null, !!PMEDIA[f.mimetype]) });
  for (const kind of ['image', 'video']) {
    api.post(`/presenter/media/${kind}`, pUp.any(), (req, res) => {
      const f = (req.files || []).find((x) => x.mimetype.startsWith(kind + '/'));
      if (!f) return res.status(400).json({ error: `no valid ${kind}` });
      res.json({ [kind]: { url: `${PUBLIC_URL}/files/${f.filename}`, size: f.size } });
    });
  }

  // ---------------- weazel news ----------------
  api.get('/weazel/feed', (req, res) => {
    res.json({
      articles: q('SELECT * FROM weazel_articles ORDER BY published_at DESC LIMIT 60').all().map((r) => ({
        id: r.id, category: r.category, title: r.title, summary: r.summary || '', body: JSON.parse(r.body), author: r.author,
        publishedAt: r.published_at, hero: r.hero || undefined, headline: !!r.headline || undefined })),
      announcements: q('SELECT * FROM weazel_announcements ORDER BY posted_at DESC LIMIT 30').all().map((r) => ({
        id: r.id, agency: r.agency, title: r.title, body: r.body || '', postedAt: r.posted_at, priority: r.priority })),
      ads: q('SELECT * FROM weazel_ads').all().map((r) => ({ id: r.id, sponsor: r.sponsor, tagline: r.tagline || '', cta: r.cta || '', accent: r.accent || undefined, appId: r.app_id || undefined })),
    });
  });
  const wstate = (k, d) => { const r = q('SELECT v FROM weazel_state WHERE k = ?').get(k); return r ? JSON.parse(r.v) : d; };
  api.get('/weazel/live', (req, res) => res.json({ radio: wstate('radio', { onAir: false, title: '', streamUrl: null }), streams: wstate('streams', []) }));
  api.post('/weazel/tips', (req, res) => {
    const b = req.body || {};
    const text = String(b.text || b.message || b.body || '').slice(0, 1000);
    if (text.length < 10) return res.status(400).json({ error: 'tip too short' });
    q('INSERT INTO weazel_tips (citizen_id,category,text,extra,created_at) VALUES (?,?,?,?,?)').run(req.cid, String(b.category || 'Other').slice(0, 40), text, JSON.stringify(b), nowIso());
    res.json({ ok: true });
  });
  const chat = new Map();   // streamId -> [{id,at,name,staff,text}]
  const isAdmin = (cid) => ctx.isAdmin(cid, 'weazel');
  api.post('/weazel/live/:id/chat', (req, res) => {
    const text = String(req.body?.text || '').slice(0, 200).trim();
    if (!text) return res.status(400).json({ error: 'empty' });
    const list = chat.get(req.params.id) || []; chat.set(req.params.id, list);
    const m = { id: (list.at(-1)?.id || 0) + 1, at: Date.now(), name: userRow(req.cid)?.name || 'Viewer', staff: isAdmin(req.cid), text };
    list.push(m); if (list.length > 200) list.shift();
    res.json({ message: m });
  });
  // staff publishing, called from the FiveM server (exports / commands): see server/main.lua
  app.post('/internal/weazel/article', internalAuth, (req, res) => {
    const b = req.body || {};
    if (!b.title || !b.author) return res.status(400).json({ error: 'title and author required' });
    const cats = ['Breaking', 'Crime', 'City', 'Business', 'Weather', 'Sports'];
    const id = b.id || 'a-' + crypto.randomBytes(6).toString('hex');
    q('INSERT OR REPLACE INTO weazel_articles (id,category,title,summary,body,author,published_at,hero,headline) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, cats.includes(b.category) ? b.category : 'City', b.title, b.summary || '', JSON.stringify(Array.isArray(b.body) ? b.body : String(b.body || '').split(/\n+/).filter(Boolean)), b.author, Date.now(), b.hero || null, b.headline ? 1 : 0);
    res.json({ ok: true, id });
  });
  app.post('/internal/weazel/announcement', internalAuth, (req, res) => {
    const b = req.body || {};
    if (!b.agency || !b.title) return res.status(400).json({ error: 'agency and title required' });
    const id = 'n-' + crypto.randomBytes(6).toString('hex');
    q('INSERT INTO weazel_announcements (id,agency,title,body,posted_at,priority) VALUES (?,?,?,?,?,?)').run(id, b.agency, b.title, b.body || '', Date.now(), b.priority === 'alert' ? 'alert' : 'info');
    res.json({ ok: true, id });
  });
  app.post('/internal/weazel/ad', internalAuth, (req, res) => {
    const b = req.body || {};
    if (!b.sponsor) return res.status(400).json({ error: 'sponsor required' });
    const id = 'ad-' + crypto.randomBytes(6).toString('hex');
    q('INSERT INTO weazel_ads (id,sponsor,tagline,cta,accent,app_id) VALUES (?,?,?,?,?,?)').run(id, b.sponsor, b.tagline || '', b.cta || '', b.accent || null, b.appId || null);
    res.json({ ok: true, id });
  });
  app.post('/internal/weazel/radio', internalAuth, (req, res) => {
    const b = req.body || {};
    q('INSERT OR REPLACE INTO weazel_state (k,v) VALUES (?,?)').run('radio', JSON.stringify({ onAir: !!b.onAir, title: String(b.title || ''), streamUrl: b.streamUrl || null }));
    res.json({ ok: true });
  });

  // ---------------- fleeca: accounts, history, invoices ----------------
  // The in-game bank (qrim-banking) is the single source of truth. Every call is forwarded to the FiveM server's
  // smartphone bridge with the citizenId from the caller's signed token, so a player can only ever see and act on
  // their own money. Transfers, loans and paying an invoice are done in-game by the phone itself.
  const bank = (route, build) => async (req, res) => {
    const r = await ctx.fivem(route, { citizenId: req.cid, ...build(req) });
    res.status(r.status).json(r.json);
  };
  api.get('/fleeca/accounts', bank('/bank/accounts', () => ({})));
  api.get('/fleeca/accounts/:id/transactions', bank('/bank/transactions', (req) => ({
    accountId: req.params.id, limit: Number(req.query.limit) || 30, before: req.query.before,
  })));
  api.get('/fleeca/invoices', bank('/bank/invoices', () => ({})));
  api.get('/fleeca/invoices/billable-accounts', bank('/bank/billable', () => ({})));
  api.post('/fleeca/invoices', bank('/bank/invoices/create', (req) => ({
    targetCitizenId: req.body?.citizenId, amount: req.body?.amount,
    description: req.body?.description, asAccountId: req.body?.asAccountId,
  })));
  api.delete('/fleeca/invoices/:id', bank('/bank/invoices/void', (req) => ({ id: req.params.id })));
};