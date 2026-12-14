'use strict';
// Dynasty 8 real-estate app: listing meta (status + photos), agents, viewings (appointments), quotations, activity log.
//
// The FiveM resource `qb-houses` is the source of truth for the properties themselves (address, price, owner ...).
// It mirrors what the phone needs into this server through the /internal/dynasty8/* endpoints (X-Api-Key):
//   POST /internal/dynasty8/sync                 { listings:[...open], soldIds:[...], agents:[...] }   full resync (resource start)
//   POST /internal/dynasty8/agent                { citizenId, name, role, canManage, canViewLogs, active }
//   POST /internal/dynasty8/listing              { id, address, area, door:{x,y,z}, price, shell, createdBy, agentName }
//   POST /internal/dynasty8/listing/:id/state    { state: 'open'|'sold'|'removed', actorCid?, actorName?, actorRole?, reason? }
//   POST /internal/dynasty8/log                  { listingId, event, actorCid, actorName, actorRole }
//   GET  /internal/dynasty8/viewing?citizenId=&listingId=       -> { allowed, until }
//   GET  /internal/dynasty8/accepted-quote?citizenId=&listingId= -> { ok, price, id }
// The phone talks to /api/v1/dynasty8/* (Bearer token) - see below.
module.exports = function (ctx) {
  const { api, app, q, db, userRow, addNotification, internalAuth, multer, crypto, uploadDir, PUBLIC_URL } = ctx;

  const QUOTE_TTL_MS = (Number(process.env.D8_QUOTE_TTL_SECONDS) || 300) * 1000;     // how long a quotation stays open
  const VIEW_EARLY_MS = (Number(process.env.D8_VIEW_EARLY_MINUTES) || 10) * 60000;   // client may enter a listing this long before the slot
  const VIEW_LATE_MS = (Number(process.env.D8_VIEW_LATE_MINUTES) || 60) * 60000;     // ... and this long after it started
  const MAX_AHEAD_MS = 14 * 24 * 3600 * 1000;                                        // viewings can be booked at most 14 days ahead
  const MAX_PHOTOS = 8;                                                              // keep equal to the UI limit

  db.exec(`
  CREATE TABLE IF NOT EXISTS d8_agents (
    citizen_id TEXT PRIMARY KEY, name TEXT, role TEXT, can_manage INTEGER NOT NULL DEFAULT 0, can_logs INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS d8_listings (
    id TEXT PRIMARY KEY, address TEXT NOT NULL DEFAULT '', area TEXT, door TEXT, price INTEGER NOT NULL DEFAULT 0, shell TEXT,
    created_by TEXT, agent_name TEXT, status TEXT NOT NULL DEFAULT 'active', state TEXT NOT NULL DEFAULT 'open', updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS d8_photos (
    id TEXT PRIMARY KEY, listing_id TEXT NOT NULL, url TEXT NOT NULL, pos INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_d8_photos_listing ON d8_photos(listing_id, pos);
  CREATE TABLE IF NOT EXISTS d8_appointments (
    id TEXT PRIMARY KEY, listing_id TEXT NOT NULL, client_cid TEXT NOT NULL, agent_cid TEXT, scheduled_at INTEGER NOT NULL, message TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', remarks TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, cancel_reason TEXT,
    re_at INTEGER, re_message TEXT, re_status TEXT, re_remarks TEXT, re_created INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_d8_appt_client ON d8_appointments(client_cid);
  CREATE INDEX IF NOT EXISTS idx_d8_appt_agent ON d8_appointments(agent_cid);
  CREATE TABLE IF NOT EXISTS d8_quotations (
    id TEXT PRIMARY KEY, appointment_id TEXT NOT NULL, listing_id TEXT NOT NULL, agent_cid TEXT NOT NULL, client_cid TEXT NOT NULL,
    price INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, responded_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS d8_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id TEXT NOT NULL, address TEXT, event TEXT NOT NULL, actor_cid TEXT, actor_name TEXT, actor_role TEXT, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_d8_logs_at ON d8_logs(at);
  `);

  // ---------- helpers ----------
  const now = () => Date.now();
  const uid = (p) => `${p}-${crypto.randomUUID()}`;
  const nameOf = (cid) => userRow(cid)?.name || cid || 'Unknown';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
  const fmtPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length === 7 ? `${d.slice(0, 3)}-${d.slice(3)}` : d; };
  const parseDoor = (s) => { try { const d = JSON.parse(s); return d && typeof d.x === 'number' ? { x: d.x, y: d.y, z: d.z } : undefined; } catch { return undefined; } };
  const agentRow = (cid) => q('SELECT * FROM d8_agents WHERE citizen_id = ? AND active = 1').get(cid);
  const listingRow = (id) => q('SELECT * FROM d8_listings WHERE id = ?').get(String(id));
  const photosOf = (id) => q('SELECT id, url FROM d8_photos WHERE listing_id = ? ORDER BY pos, rowid').all(String(id));
  const canEdit = (cid, l) => { const a = agentRow(cid); return !!a && !!l && (a.can_manage === 1 || l.created_by === cid); };
  const notify = (cid, title, body, targetId) => { if (cid) { try { addNotification(cid, { appId: 'dynasty8', title, body, targetId }); } catch (e) { console.error('d8 notify', e); } } };
  // agent-side notice: a listing without a creator (imported houses) has no agent, so every active manager is told instead
  const notifyAgentSide = (cid, title, body, targetId) => {
    if (cid) return notify(cid, title, body, targetId);
    for (const m of q('SELECT citizen_id FROM d8_agents WHERE active = 1 AND can_manage = 1').all()) notify(m.citizen_id, title, body, targetId);
  };
  const addLog = (l, event, actorCid, actorName, actorRole) => {
    q('INSERT INTO d8_logs (listing_id, address, event, actor_cid, actor_name, actor_role, at) VALUES (?,?,?,?,?,?,?)')
      .run(String(l.id), l.address || '', event, actorCid || null, actorName || null, actorRole || null, now());
  };
  const actorOf = (cid) => { const a = agentRow(cid); return { name: a?.name || nameOf(cid), role: a?.role || 'Agent' }; };

  // ---------- internal (FiveM server) ----------
  const upsertAgent = (a) => {
    if (!a || !a.citizenId) return;
    q(`INSERT INTO d8_agents (citizen_id, name, role, can_manage, can_logs, active) VALUES (?,?,?,?,?,?)
       ON CONFLICT(citizen_id) DO UPDATE SET name = excluded.name, role = excluded.role, can_manage = excluded.can_manage, can_logs = excluded.can_logs, active = excluded.active`)
      .run(String(a.citizenId), a.name || null, a.role || 'Agent', a.canManage ? 1 : 0, a.canViewLogs ? 1 : 0, a.active === false ? 0 : 1);
  };
  const upsertListing = (l) => {
    if (!l || l.id === undefined || l.id === null) return;
    q(`INSERT INTO d8_listings (id, address, area, door, price, shell, created_by, agent_name, state, updated_at) VALUES (?,?,?,?,?,?,?,?, 'open', ?)
       ON CONFLICT(id) DO UPDATE SET address = excluded.address, area = excluded.area, door = excluded.door, price = excluded.price, shell = excluded.shell,
         created_by = excluded.created_by, agent_name = excluded.agent_name, state = 'open', updated_at = excluded.updated_at`)
      .run(String(l.id), String(l.address || ''), l.area || null, l.door ? JSON.stringify(l.door) : null, Math.max(0, Math.floor(Number(l.price) || 0)),
        l.shell || null, l.createdBy || null, l.agentName || null, now());
  };

  // a listing leaves the market (sold or withdrawn): open viewings / quotations end
  function closeListing(l, state, why) {
    q('UPDATE d8_listings SET state = ?, updated_at = ? WHERE id = ?').run(state, now(), String(l.id));
    const reason = why || (state === 'sold' ? 'This property has been sold.' : 'This property is no longer available.');
    for (const a of q("SELECT * FROM d8_appointments WHERE listing_id = ? AND status IN ('pending','accepted') AND scheduled_at > ?").all(String(l.id), now())) {
      q("UPDATE d8_appointments SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, a.id);
      notify(a.client_cid, 'Viewing cancelled', `${l.address}: ${reason}`, a.id);
      if (a.agent_cid) notify(a.agent_cid, 'Viewing cancelled', `${l.address}: ${reason}`, a.id);
    }
    q("UPDATE d8_quotations SET status = 'expired' WHERE listing_id = ? AND status = 'pending'").run(String(l.id));
  }

  app.post('/internal/dynasty8/agent', internalAuth, (req, res) => {
    if (!req.body?.citizenId) return res.status(400).json({ error: 'citizenId required' });
    upsertAgent(req.body);
    res.json({ ok: true });
  });

  app.post('/internal/dynasty8/listing', internalAuth, (req, res) => {
    if (req.body?.id === undefined) return res.status(400).json({ error: 'id required' });
    upsertListing(req.body);
    res.json({ ok: true });
  });

  app.post('/internal/dynasty8/listing/:id/state', internalAuth, (req, res) => {
    const l = listingRow(req.params.id);
    const state = String(req.body?.state || '');
    if (!l) return res.status(404).json({ error: 'unknown listing' });
    if (!['open', 'sold', 'removed'].includes(state)) return res.status(400).json({ error: 'bad state' });
    if (state === 'open') q("UPDATE d8_listings SET state = 'open', updated_at = ? WHERE id = ?").run(now(), l.id);
    else closeListing(l, state, req.body?.reason);
    if (state === 'sold') addLog(l, 'closed', req.body?.actorCid, req.body?.actorName, req.body?.actorRole);
    res.json({ ok: true });
  });

  app.post('/internal/dynasty8/log', internalAuth, (req, res) => {
    const b = req.body || {};
    const l = listingRow(b.listingId);
    if (!l || !['opened', 'hold', 'resumed', 'closed'].includes(b.event)) return res.status(400).json({ error: 'bad body' });
    addLog(l, b.event, b.actorCid, b.actorName, b.actorRole);
    res.json({ ok: true });
  });

  app.post('/internal/dynasty8/sync', internalAuth, (req, res) => {
    const b = req.body || {};
    const open = Array.isArray(b.listings) ? b.listings : [];
    const sold = Array.isArray(b.soldIds) ? b.soldIds.map(String) : [];
    const tx = db.transaction(() => {
      const openIds = new Set();
      for (const l of open) { upsertListing(l); openIds.add(String(l.id)); }
      for (const row of q("SELECT * FROM d8_listings WHERE state = 'open'").all()) {
        if (!openIds.has(row.id)) closeListing(row, sold.includes(row.id) ? 'sold' : 'removed');
      }
      for (const id of sold) {
        const row = listingRow(id);
        if (row && row.state !== 'sold') closeListing(row, 'sold');
      }
      if (Array.isArray(b.agents)) {
        const ids = new Set(b.agents.map((a) => String(a.citizenId)));
        for (const a of b.agents) upsertAgent(a);
        for (const r of q('SELECT citizen_id FROM d8_agents WHERE active = 1').all()) if (!ids.has(r.citizen_id)) q('UPDATE d8_agents SET active = 0 WHERE citizen_id = ?').run(r.citizen_id);
      }
    });
    tx();
    res.json({ ok: true, listings: open.length, sold: sold.length });
  });

  // may this citizen walk through an unsold listing right now? (accepted viewing around its time slot)
  app.get('/internal/dynasty8/viewing', internalAuth, (req, res) => {
    const t = now();
    const row = q(`SELECT scheduled_at FROM d8_appointments WHERE listing_id = ? AND client_cid = ? AND status = 'accepted'
                   AND scheduled_at - ? <= ? AND scheduled_at + ? >= ? ORDER BY scheduled_at LIMIT 1`)
      .get(String(req.query.listingId || ''), String(req.query.citizenId || ''), VIEW_EARLY_MS, t, VIEW_LATE_MS, t);
    res.json({ allowed: !!row, until: row ? row.scheduled_at + VIEW_LATE_MS : null });
  });

  app.get('/internal/dynasty8/accepted-quote', internalAuth, (req, res) => {
    const row = q("SELECT * FROM d8_quotations WHERE listing_id = ? AND client_cid = ? AND status = 'accepted' ORDER BY created_at DESC LIMIT 1")
      .get(String(req.query.listingId || ''), String(req.query.citizenId || ''));
    res.json(row ? { ok: true, id: row.id, price: row.price } : { ok: false });
  });

  // ---------- listings (phone) ----------
  api.get('/dynasty8/listings/meta', (req, res) => {
    const a = agentRow(req.cid);
    const listings = {};
    for (const l of q("SELECT id, status FROM d8_listings WHERE state != 'removed'").all()) listings[l.id] = { status: l.status, photos: photosOf(l.id) };
    res.json({ canManage: !!a && a.can_manage === 1, canViewLogs: !!a && a.can_logs === 1, listings });
  });

  api.get('/dynasty8/listings/logs', (req, res) => {
    const a = agentRow(req.cid);
    if (!a || a.can_logs !== 1) return res.status(403).json({ error: 'You cannot view the activity log.' });
    const rows = q('SELECT * FROM d8_logs ORDER BY id DESC LIMIT 200').all();
    res.json({ logs: rows.map((r) => ({ id: `log-${r.id}`, listingId: r.listing_id, address: r.address || `Property #${r.listing_id}`, event: r.event, actorName: r.actor_name || 'Unknown', actorRole: r.actor_role || 'Agent', at: r.at })) });
  });

  function editable(req, res) {
    const l = listingRow(req.params.id);
    if (!l || l.state === 'removed') { res.status(404).json({ error: 'This property no longer exists.' }); return null; }
    if (!canEdit(req.cid, l)) { res.status(403).json({ error: "You can't manage this listing." }); return null; }
    return l;
  }

  api.put('/dynasty8/listings/:id/status', (req, res) => {
    const l = editable(req, res); if (!l) return;
    const status = req.body?.status;
    if (!['active', 'hold'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    if (l.state !== 'open') return res.status(409).json({ error: 'This property is no longer on the market.' });
    if (status !== l.status) {
      q('UPDATE d8_listings SET status = ? WHERE id = ?').run(status, l.id);
      const who = actorOf(req.cid);
      addLog(l, status === 'hold' ? 'hold' : 'resumed', req.cid, who.name, who.role);
    }
    res.json({ ok: true });
  });

  api.post('/dynasty8/listings/:id/log', (req, res) => {       // the phone reports "opened" / "closed" after it created / withdrew a listing
    const l = listingRow(req.params.id);
    const event = req.body?.event;
    if (!l) return res.status(404).json({ error: 'not found' });
    if (!canEdit(req.cid, l)) return res.status(403).json({ error: 'forbidden' });
    if (!['opened', 'closed'].includes(event)) return res.status(400).json({ error: 'bad event' });
    const who = actorOf(req.cid);
    addLog(l, event, req.cid, who.name, who.role);
    res.json({ ok: true });
  });

  // ---------- photos ----------
  const IMG = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
  const up = multer({
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    storage: multer.diskStorage({ destination: uploadDir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (IMG[f.mimetype] || '.jpg')) }),
    fileFilter: (r, f, cb) => cb(null, !!IMG[f.mimetype]),
  });
  const FILES_PREFIX = `${PUBLIC_URL}/files/`;
  // image from the request: an uploaded file, or { copyFrom } pointing at a file that is already in this server's storage
  const imageUrl = (req) => {
    const f = (req.files || [])[0];
    if (f) return `${FILES_PREFIX}${f.filename}`;
    const u = req.body?.copyFrom;
    if (typeof u === 'string' && u.startsWith(FILES_PREFIX) && !u.slice(FILES_PREFIX.length).includes('/') && !u.includes('..')) return u;
    return null;
  };

  api.post('/dynasty8/listings/:id/photos', up.any(), (req, res) => {
    const l = editable(req, res); if (!l) return;
    if (photosOf(l.id).length >= MAX_PHOTOS) return res.status(409).json({ error: `A listing can have up to ${MAX_PHOTOS} photos.` });
    const url = imageUrl(req);
    if (!url) return res.status(400).json({ error: "Couldn't read that picture." });
    const pos = (q('SELECT COALESCE(MAX(pos), -1) AS m FROM d8_photos WHERE listing_id = ?').get(l.id).m) + 1;
    q('INSERT INTO d8_photos (id, listing_id, url, pos) VALUES (?,?,?,?)').run(uid('ph'), l.id, url, pos);
    res.json({ photos: photosOf(l.id) });
  });

  api.put('/dynasty8/listings/:id/photos/:pid', up.any(), (req, res) => {
    const l = editable(req, res); if (!l) return;
    const row = q('SELECT * FROM d8_photos WHERE id = ? AND listing_id = ?').get(req.params.pid, l.id);
    if (!row) return res.status(404).json({ error: 'Photo not found.' });
    const url = imageUrl(req);
    if (!url) return res.status(400).json({ error: "Couldn't read that picture." });
    q('UPDATE d8_photos SET url = ? WHERE id = ?').run(url, row.id);
    res.json({ photos: photosOf(l.id) });
  });

  api.post('/dynasty8/listings/:id/photos/:pid/cover', (req, res) => {
    const l = editable(req, res); if (!l) return;
    const list = photosOf(l.id);
    const cover = list.find((p) => p.id === req.params.pid);
    if (!cover) return res.status(404).json({ error: 'Photo not found.' });
    [cover, ...list.filter((p) => p.id !== cover.id)].forEach((p, i) => q('UPDATE d8_photos SET pos = ? WHERE id = ?').run(i, p.id));
    res.json({ photos: photosOf(l.id) });
  });

  api.delete('/dynasty8/listings/:id/photos/:pid', (req, res) => {
    const l = editable(req, res); if (!l) return;
    if (!q('DELETE FROM d8_photos WHERE id = ? AND listing_id = ?').run(req.params.pid, l.id).changes) return res.status(404).json({ error: 'Photo not found.' });
    res.json({ photos: photosOf(l.id) });
  });

  // ---------- appointments (viewings) ----------
  const reOut = (a) => (a.re_status ? { scheduledAt: a.re_at, message: a.re_message || '', status: a.re_status, remarks: a.re_remarks || '', createdAt: a.re_created || a.created_at } : undefined);
  function apptOut(a, viewer) {
    const l = listingRow(a.listing_id) || { address: `Property #${a.listing_id}` };
    const sent = a.client_cid === viewer;
    const out = {
      id: a.id, direction: sent ? 'sent' : 'received', listingId: a.listing_id, address: l.address, door: parseDoor(l.door),
      counterpartName: sent ? (l.agent_name || nameOf(a.agent_cid)) : nameOf(a.client_cid),
      scheduledAt: a.scheduled_at, message: a.message || '', status: a.status, remarks: a.remarks || '', createdAt: a.created_at,
    };
    if (!sent) {
      out.clientCitizenId = a.client_cid;
      out.clientPhone = fmtPhone(userRow(a.client_cid)?.phone_number);
      if (a.agent_cid && a.agent_cid !== viewer) out.listingAgentName = l.agent_name || nameOf(a.agent_cid);   // a colleague's listing (managers see these too)
    }
    const re = reOut(a); if (re) out.reschedule = re;
    if (a.cancel_reason) out.cancelReason = a.cancel_reason;
    return out;
  }
  const apptRow = (id) => q('SELECT * FROM d8_appointments WHERE id = ?').get(String(id));
  const mayAnswer = (cid, a) => { const g = agentRow(cid); return !!g && (g.can_manage === 1 || a.agent_cid === cid); };
  const activeSent = (cid) => q("SELECT 1 FROM d8_appointments WHERE client_cid = ? AND status IN ('pending','accepted') AND scheduled_at > ?").get(cid, now());
  const fmtTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  api.get('/dynasty8/appointments', (req, res) => {
    const g = agentRow(req.cid);
    const rows = g
      ? (g.can_manage === 1
        ? q('SELECT * FROM d8_appointments ORDER BY created_at DESC LIMIT 300').all()      // managers see everything, incl. listings with no creator (agent_cid NULL)
        : q('SELECT * FROM d8_appointments WHERE client_cid = ? OR agent_cid = ? ORDER BY created_at DESC LIMIT 300').all(req.cid, req.cid))
      : q('SELECT * FROM d8_appointments WHERE client_cid = ? ORDER BY created_at DESC LIMIT 300').all(req.cid);
    res.json({ appointments: rows.map((a) => apptOut(a, req.cid)) });
  });

  api.post('/dynasty8/appointments', (req, res) => {
    const { listingId, scheduledAt, message } = req.body || {};
    const l = listingRow(listingId);
    const at = Number(scheduledAt);
    if (!l || l.state !== 'open' || l.status === 'hold') return res.status(404).json({ error: 'This property is not available for viewing.' });
    if (l.created_by === req.cid) return res.status(400).json({ error: "You can't book a viewing of your own listing." });
    if (!Number.isFinite(at) || at <= now()) return res.status(400).json({ error: 'Pick a time in the future.' });
    if (at > now() + MAX_AHEAD_MS) return res.status(400).json({ error: "That's too far ahead — pick a date within two weeks." });
    if (activeSent(req.cid)) return res.status(409).json({ error: 'You already have an active viewing.' });
    const id = uid('appt');
    q('INSERT INTO d8_appointments (id, listing_id, client_cid, agent_cid, scheduled_at, message, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, l.id, req.cid, l.created_by || null, Math.floor(at), String(message || '').slice(0, 300), now());
    notifyAgentSide(l.created_by, 'New viewing request', `${nameOf(req.cid)} wants to view ${l.address} on ${fmtTime(at)}`, id);
    res.json({ appointment: apptOut(apptRow(id), req.cid) });
  });

  api.post('/dynasty8/appointments/:id/reschedule', (req, res) => {
    const a = apptRow(req.params.id);
    if (!a || a.client_cid !== req.cid) return res.status(404).json({ error: 'Viewing not found.' });
    const at = Number(req.body?.scheduledAt);
    if (a.status !== 'accepted' || a.scheduled_at <= now()) return res.status(409).json({ error: 'Only an upcoming, accepted viewing can be rescheduled.' });
    if (a.re_status === 'pending') return res.status(409).json({ error: 'A reschedule request is already waiting for an answer.' });
    if (!Number.isFinite(at) || at <= now() || at > now() + MAX_AHEAD_MS) return res.status(400).json({ error: 'Pick a time within the next two weeks.' });
    q("UPDATE d8_appointments SET re_at = ?, re_message = ?, re_status = 'pending', re_remarks = '', re_created = ? WHERE id = ?")
      .run(Math.floor(at), String(req.body?.message || '').slice(0, 300), now(), a.id);
    const l = listingRow(a.listing_id);
    notifyAgentSide(a.agent_cid, 'Reschedule request', `${nameOf(req.cid)} asks to move the viewing of ${l?.address || a.listing_id} to ${fmtTime(at)}`, a.id);
    res.json({ appointment: apptOut(apptRow(a.id), req.cid) });
  });

  api.post('/dynasty8/appointments/:id/cancel', (req, res) => {
    const a = apptRow(req.params.id);
    if (!a || a.client_cid !== req.cid) return res.status(404).json({ error: 'Viewing not found.' });
    if (!['pending', 'accepted'].includes(a.status) || a.scheduled_at <= now()) return res.status(409).json({ error: "This viewing can't be cancelled any more." });
    q("UPDATE d8_appointments SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(String(req.body?.reason || '').slice(0, 300), a.id);
    const l = listingRow(a.listing_id);
    notifyAgentSide(a.agent_cid, 'Viewing cancelled', `${nameOf(req.cid)} cancelled the viewing of ${l?.address || a.listing_id}`, a.id);
    res.json({ appointment: apptOut(apptRow(a.id), req.cid) });
  });

  api.post('/dynasty8/appointments/:id/respond', (req, res) => {
    const a = apptRow(req.params.id);
    if (!a || !mayAnswer(req.cid, a)) return res.status(404).json({ error: 'Viewing not found.' });
    const answer = req.body?.answer === 'accepted' ? 'accepted' : req.body?.answer === 'declined' ? 'declined' : null;
    if (!answer) return res.status(400).json({ error: 'Answer must be accepted or declined.' });
    const remarks = String(req.body?.remarks || '').slice(0, 300);
    const l = listingRow(a.listing_id);
    if (a.scheduled_at <= now()) return res.status(409).json({ error: 'This viewing time has already passed.' });
    if (a.status === 'pending') {
      q('UPDATE d8_appointments SET status = ?, remarks = ?, agent_cid = ? WHERE id = ?').run(answer, remarks, a.agent_cid || req.cid, a.id);
      notify(a.client_cid, answer === 'accepted' ? 'Viewing accepted' : 'Viewing declined', `${l?.address || ''}${remarks ? ` — ${remarks}` : ''}`, a.id);
    } else if (a.status === 'accepted' && a.re_status === 'pending' && a.re_at > now()) {
      if (answer === 'accepted') q("UPDATE d8_appointments SET scheduled_at = re_at, re_status = 'accepted', re_remarks = ? WHERE id = ?").run(remarks, a.id);
      else q("UPDATE d8_appointments SET re_status = 'declined', re_remarks = ? WHERE id = ?").run(remarks, a.id);
      notify(a.client_cid, answer === 'accepted' ? 'Reschedule accepted' : 'Reschedule declined', `${l?.address || ''}${remarks ? ` — ${remarks}` : ''}`, a.id);
    } else {
      return res.status(409).json({ error: 'This request was already answered.' });
    }
    res.json({ appointment: apptOut(apptRow(a.id), req.cid) });
  });

  // ---------- quotations ----------
  function quoteOut(r, viewer) {
    const l = listingRow(r.listing_id) || { address: `Property #${r.listing_id}` };
    const sent = r.agent_cid === viewer;
    const status = r.status === 'pending' && r.expires_at <= now() ? 'expired' : r.status;
    const out = {
      id: r.id, appointmentId: r.appointment_id, direction: sent ? 'sent' : 'received', listingId: r.listing_id, address: l.address, price: r.price,
      counterpartName: sent ? nameOf(r.client_cid) : (l.agent_name || nameOf(r.agent_cid)), note: r.note || '', status, createdAt: r.created_at,
      remainingMs: status === 'pending' ? Math.max(0, r.expires_at - now()) : 0,
    };
    if (r.responded_at) out.respondedAt = r.responded_at;
    return out;
  }

  const quoteMail = (r, l) => {
    const agent = l.agent_name || nameOf(r.agent_cid);
    const minutes = Math.max(1, Math.round(QUOTE_TTL_MS / 60000));
    return `<h2>Quotation &amp; Offer to Sell Real Property</h2><p><small>Dynasty 8 Executive Realty</small></p><p>Quotation No. <strong>${esc(r.id.slice(-8).toUpperCase())}</strong></p>`
      + `<p>Dear ${esc(nameOf(r.client_cid))},</p><p>Following your viewing, ${esc(agent)}, acting as listing agent for Dynasty 8, is pleased to offer you the property described below.</p>`
      + `<h3>The property</h3><table><tbody><tr><th>Address</th><td>${esc(l.address)}</td></tr><tr><th>Listing ref.</th><td>#${esc(l.id)}</td></tr>${l.shell ? `<tr><th>Interior</th><td>${esc(l.shell)}</td></tr>` : ''}</tbody></table>`
      + `<h3>The offer</h3><table><tbody><tr><th>Quoted price</th><td><strong>${money(r.price)}</strong></td></tr><tr><th>Valid for</th><td>${minutes} minute${minutes === 1 ? '' : 's'} from issue</td></tr></tbody></table>`
      + (r.note ? `<h3>Note from ${esc(agent)}</h3><blockquote>${esc(r.note)}</blockquote>` : '')
      + `<h3>Terms &amp; conditions</h3><ol><li><strong>Offer.</strong> The seller, through Dynasty 8, offers to sell the property at the quoted price, in the condition in which it was viewed.</li>`
      + `<li><strong>Time limit.</strong> This offer stays open for ${minutes} minute${minutes === 1 ? '' : 's'} and then lapses automatically.</li>`
      + `<li><strong>Completion.</strong> Accepting does not transfer ownership by itself. Title passes when your agent sends the purchase to your phone, you approve it and the price has been paid in full.</li></ol>`
      + `<hr><p><small>Dynasty 8 will never ask you to pay a deposit or share your PIN before you accept.</small></p>`;
  };

  api.get('/dynasty8/quotations', (req, res) => {
    const rows = q('SELECT * FROM d8_quotations WHERE client_cid = ? OR agent_cid = ? ORDER BY created_at DESC LIMIT 100').all(req.cid, req.cid);
    res.json({ quotations: rows.map((r) => quoteOut(r, req.cid)) });
  });

  api.get('/dynasty8/quotations/:id', (req, res) => {
    const r = q('SELECT * FROM d8_quotations WHERE id = ?').get(req.params.id);
    if (!r || (r.client_cid !== req.cid && r.agent_cid !== req.cid)) return res.status(404).json({ error: 'Quotation not found.' });
    res.json({ quotation: quoteOut(r, req.cid) });
  });

  api.post('/dynasty8/appointments/:id/quotation', (req, res) => {
    const a = apptRow(req.params.id);
    if (!a || !mayAnswer(req.cid, a)) return res.status(404).json({ error: 'Viewing not found.' });
    if (a.status !== 'accepted') return res.status(409).json({ error: 'A quotation can only be sent for an accepted viewing.' });
    const l = listingRow(a.listing_id);
    if (!l || l.state !== 'open') return res.status(409).json({ error: 'This property is no longer on the market.' });
    const last = q('SELECT * FROM d8_quotations WHERE appointment_id = ? ORDER BY created_at DESC LIMIT 1').get(a.id);
    if (last?.status === 'accepted') return res.status(409).json({ error: 'The buyer has already accepted a quotation for this viewing.' });
    if (last?.status === 'pending' && last.expires_at > now()) return res.status(409).json({ error: "A quotation is already waiting for the buyer's answer." });
    const id = uid('qt');
    const t = now();
    q('INSERT INTO d8_quotations (id, appointment_id, listing_id, agent_cid, client_cid, price, note, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, a.id, l.id, req.cid, a.client_cid, l.price, String(req.body?.note || '').slice(0, 300), t, t + QUOTE_TTL_MS);
    const r = q('SELECT * FROM d8_quotations WHERE id = ?').get(id);
    if (ctx.sendMail) ctx.sendMail(a.client_cid, { sender: 'Dynasty 8 Real Estate', address: 'quotations@dynasty8.com', subject: `Quotation ${id.slice(-8).toUpperCase()} — ${l.address}`, body: quoteMail(r, l), action: { kind: 'dynasty8-quotation', ref: id } });
    notify(a.client_cid, 'New quotation', `${l.address}: ${money(l.price)}`, a.id);
    res.json({ quotation: quoteOut(r, req.cid) });
  });

  api.post('/dynasty8/quotations/:id/respond', (req, res) => {
    const r = q('SELECT * FROM d8_quotations WHERE id = ?').get(req.params.id);
    if (!r || r.client_cid !== req.cid) return res.status(404).json({ error: 'Quotation not found.' });
    const answer = req.body?.answer === 'accepted' ? 'accepted' : req.body?.answer === 'rejected' ? 'rejected' : null;
    if (!answer) return res.status(400).json({ error: 'Answer must be accepted or rejected.' });
    if (r.status !== 'pending') return res.status(409).json({ error: `This quotation has already been ${r.status}.` });
    if (r.expires_at <= now()) return res.status(409).json({ error: 'This quotation has expired.' });
    const l = listingRow(r.listing_id);
    if (!l || l.state !== 'open') return res.status(409).json({ error: 'This property is no longer on the market.' });
    q('UPDATE d8_quotations SET status = ?, responded_at = ? WHERE id = ?').run(answer, now(), r.id);
    notify(r.agent_cid, answer === 'accepted' ? 'Quotation accepted' : 'Quotation rejected', `${nameOf(r.client_cid)} ${answer} your quotation for ${l.address}`, r.appointment_id);
    res.json({ quotation: quoteOut(q('SELECT * FROM d8_quotations WHERE id = ?').get(r.id), req.cid) });
  });
};