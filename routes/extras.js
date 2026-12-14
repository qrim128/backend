'use strict';
// WebRTC signalling relay (/ws/calls, /ws/newscam*), ICE servers, profile images / wallpapers.
module.exports = function (ctx) {
  const { app, api, publicApi, q, db, hubs, internalAuth, registerChannel, multer, crypto, uploadDir, PUBLIC_URL } = ctx;

  // ---- signalling relay: clients send {topic, type, payload}; "topic.join" subscribes, everything else is forwarded to the other subscribers of that topic ----
  const relay = (channel) => (ws, cid, data) => {
    if (!data || typeof data.topic !== 'string' || data.topic.length > 120) return;
    ws.topics = ws.topics || new Set();
    if (data.type === 'topic.join') { ws.topics.add(data.topic); return; }
    if (data.type === 'topic.leave') { ws.topics.delete(data.topic); return; }
    if (!ws.topics.has(data.topic)) return;                          // must join before talking
    const msg = JSON.stringify({ topic: data.topic, type: data.type, payload: data.payload, from: cid });
    for (const set of hubs[channel].values()) for (const peer of set) if (peer !== ws && peer.readyState === 1 && peer.topics?.has(data.topic)) peer.send(msg);
  };
  // Assets app (vehicles): the garage resource on the FiveM server is the source of truth. Forwarded through the smartphone
  // bridge with the citizenId from the caller's signed token, so a player only ever sees / changes their own vehicles.
  // The vehicle id is the plate. AuraPlay LED walls still need your LED-wall resource: empty list instead of an error.
  api.get('/assets/vehicles', async (req, res) => {
    const r = await ctx.fivem('/assets/vehicles', { citizenId: req.cid });
    res.status(r.status).json(r.status === 200 ? { vehicles: r.json.vehicles || [] } : r.json);
  });
  api.patch('/assets/vehicles/:id', async (req, res) => {
    const b = req.body || {};
    const body = { citizenId: req.cid, id: req.params.id };
    if (typeof b.insured === 'boolean') body.insured = b.insured;
    if (typeof b.listed === 'boolean') body.listed = b.listed;
    const r = await ctx.fivem('/assets/vehicles/update', body);
    res.status(r.status).json(r.json);
  });
  api.get('/auraplay/walls/nearby', (req, res) => res.json({ walls: [] }));
  registerChannel('/ws/concord', 'concord');      // realtime pushed by the FiveM server via /internal/push
  for (const [p, name] of [['/ws/calls', 'calls'], ['/ws/newscam', 'newscam'], ['/ws/newscam/view', 'newscam-view']]) registerChannel(p, name, { onMessage: relay(name) });

  const ICE = (() => { try { return JSON.parse(process.env.ICE_SERVERS || ''); } catch { return null; } })() || [{ urls: 'stun:stun.l.google.com:19302' }];
  api.get('/calls/ice-servers', (req, res) => res.json({ iceServers: ICE }));

  // ---- profile images ----
  db.exec('CREATE TABLE IF NOT EXISTS profile_media (citizen_id TEXT NOT NULL, slot TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY (citizen_id, slot))');
  const IMG = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
  const up = multer({ limits: { fileSize: 8 * 1024 * 1024, files: 1 }, storage: multer.diskStorage({ destination: uploadDir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (IMG[f.mimetype] || '.jpg')) }), fileFilter: (r, f, cb) => cb(null, !!IMG[f.mimetype]) });
  const SLOTS = { avatar: 'avatar', cover: 'cover', 'wallpaper/home': 'wallpaperHome', 'wallpaper/lock': 'wallpaperLock' };
  for (const [path, slot] of Object.entries(SLOTS)) {
    api.put(`/profile/${path}`, up.any(), (req, res) => {
      const f = (req.files || [])[0];
      const url = f ? `${PUBLIC_URL}/files/${f.filename}` : (typeof req.body?.url === 'string' && /^https?:\/\//i.test(req.body.url) ? req.body.url : null);
      if (!url) return res.status(400).json({ error: 'no valid image' });
      q('INSERT OR REPLACE INTO profile_media (citizen_id,slot,url) VALUES (?,?,?)').run(req.cid, slot, url);
      res.json({ url });
    });
    api.delete(`/profile/${path}`, (req, res) => { q('DELETE FROM profile_media WHERE citizen_id = ? AND slot = ?').run(req.cid, slot); res.json({ ok: true }); });
  }
  api.get('/profile', (req, res) => res.json(Object.fromEntries(q('SELECT slot,url FROM profile_media WHERE citizen_id = ?').all(req.cid).map((r) => [r.slot, r.url]))));

  // ---- contact media: avatar + contact background of the people in a player's Contacts ----
  // Called by the FiveM server only (X-Api-Key). The game server decides WHO may be looked up (numbers that are in the
  // caller's own contacts); this just maps phone numbers -> that owner's avatar / cover.  POST { numbers: [..] } -> { media: { "<digits>": { avatar, cover } } }
  const digitsOf = (n) => String(n || '').replace(/\D/g, '');
  app.post('/internal/contact-media', internalAuth, (req, res) => {
    const nums = [...new Set((Array.isArray(req.body?.numbers) ? req.body.numbers : []).map(digitsOf).filter(Boolean))].slice(0, 500);
    const media = {};
    if (!nums.length) return res.json({ media });
    const want = new Set(nums);
    const rows = q(`SELECT u.phone_number AS num, m.slot AS slot, m.url AS url FROM users u JOIN profile_media m ON m.citizen_id = u.citizen_id
                    WHERE m.slot IN ('avatar','cover') AND u.phone_number IS NOT NULL`).all();
    for (const r of rows) {
      const n = digitsOf(r.num);
      if (!want.has(n)) continue;
      (media[n] = media[n] || {})[r.slot] = r.url;
    }
    res.json({ media });
  });

  // ---- Concord chat images: upload returns {image:{id}}, the app renders /api/v1/concord/media/<id>.webp ----
  db.exec('CREATE TABLE IF NOT EXISTS concord_media (id TEXT PRIMARY KEY, file TEXT NOT NULL, mime TEXT NOT NULL, citizen_id TEXT, created_at TEXT NOT NULL)');
  const path = require('path');
  api.post('/concord/channels/:id/media', up.any(), (req, res) => {
    const f = (req.files || [])[0];
    let file = f?.filename, mime = f?.mimetype;
    if (!f && typeof req.body?.copyFrom === 'string') {                  // re-use an already uploaded image (from Photos)
      const m = /\/files\/([a-f0-9]+\.(?:jpg|png|webp|gif))$/i.exec(req.body.copyFrom);
      if (m && require('fs').existsSync(path.join(uploadDir, m[1]))) { file = m[1]; mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[m[1].split('.').pop().toLowerCase()]; }
    }
    if (!file) return res.status(400).json({ error: 'no valid image' });
    const id = crypto.randomBytes(12).toString('hex');
    q('INSERT INTO concord_media (id,file,mime,citizen_id,created_at) VALUES (?,?,?,?,?)').run(id, file, mime, req.cid, new Date().toISOString());
    res.json({ image: { id } });
  });
  publicApi.get('/concord/media/:id', (req, res) => {
    const id = String(req.params.id).replace(/\.webp$/i, '');
    if (!/^[a-f0-9]{24}$/.test(id)) return res.status(404).end();
    const r = q('SELECT * FROM concord_media WHERE id = ?').get(id);
    if (!r) return res.status(404).end();
    res.setHeader('Content-Type', r.mime); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(path.join(uploadDir, r.file));
  });

  // organizations live in the qrim-organization resource; pending invites are read from the game server
  api.get('/organizations/invites/me', async (req, res) => {
    const r = await ctx.fivem('/organizations/invites', { citizenId: req.cid });
    res.json({ invites: r.status === 200 && Array.isArray(r.json.invites) ? r.json.invites : [] });
  });
};