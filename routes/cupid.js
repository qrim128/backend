'use strict';
// Cupid dating app: profiles, deck, swipes, matches, chat (+ /ws/cupid), reports, blocking, moderation.
module.exports = function (ctx) {
  const { api, q, db, push, userRow, nowIso, addNotification, isAdmin, registerChannel, multer, crypto, uploadDir, PUBLIC_URL } = ctx;
  db.exec(`
  CREATE TABLE IF NOT EXISTS cupid_profiles (citizen_id TEXT PRIMARY KEY, username TEXT, age INTEGER, gender TEXT, show_me TEXT NOT NULL DEFAULT 'everyone', bio TEXT, interests TEXT NOT NULL DEFAULT '[]', photo TEXT, job_code TEXT, job_name TEXT, visible INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', onboarded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cupid_swipes (citizen_id TEXT NOT NULL, target TEXT NOT NULL, direction TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (citizen_id, target));
  CREATE TABLE IF NOT EXISTS cupid_matches (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT NOT NULL, b TEXT NOT NULL, matched_at TEXT NOT NULL, a_opened INTEGER NOT NULL DEFAULT 0, b_opened INTEGER NOT NULL DEFAULT 0, unmatched_at TEXT, unmatched_by TEXT, mod_unmatched_at TEXT);
  CREATE TABLE IF NOT EXISTS cupid_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, match_id INTEGER NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', images TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_cupid_msg ON cupid_messages(match_id, id);
  CREATE TABLE IF NOT EXISTS cupid_blocks (citizen_id TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (citizen_id, target));
  CREATE TABLE IF NOT EXISTS cupid_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter TEXT NOT NULL, reported TEXT NOT NULL, match_id INTEGER, reason TEXT, details TEXT, status TEXT NOT NULL DEFAULT 'pending', submitted_at TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT, note TEXT);
  CREATE TABLE IF NOT EXISTS cupid_mods (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'moderator', added_at TEXT NOT NULL);
  `);

  const nameOf = (cid) => userRow(cid)?.name || cid;
  const prof = (cid) => q('SELECT * FROM cupid_profiles WHERE citizen_id = ?').get(cid);
  const jobNameFor = (cid, code) => (code && ctx.jobName ? ctx.jobName(cid, code) : null);
  const profOut = (r) => ({ citizenId: r.citizen_id, username: r.username, age: r.age, jobName: r.job_name || undefined, bio: r.bio || '', interests: JSON.parse(r.interests), photo: r.photo || undefined });
  const myProfileOut = (r) => ({ ...profOut(r), onboarded: !!r.onboarded, gender: r.gender || undefined, showMe: r.show_me, jobCode: r.job_code || undefined, visible: !!r.visible, status: r.status });
  const MALE = ['man', 'men', 'male', 'm'], FEMALE = ['woman', 'women', 'female', 'f', 'w'];
  const wants = (showMe, gender) => {
    const s = String(showMe || 'everyone').toLowerCase(), g = String(gender || '').toLowerCase();
    if (s === 'everyone' || s === 'all' || !g) return true;
    if (MALE.includes(s)) return MALE.includes(g);
    if (FEMALE.includes(s)) return FEMALE.includes(g);
    return s === g;
  };
  const blocked = (a, b) => !!q('SELECT 1 FROM cupid_blocks WHERE (citizen_id = ? AND target = ?) OR (citizen_id = ? AND target = ?)').get(a, b, b, a);
  const activeMatch = (a, b) => q('SELECT * FROM cupid_matches WHERE unmatched_at IS NULL AND mod_unmatched_at IS NULL AND ((a = ? AND b = ?) OR (a = ? AND b = ?))').get(a, b, b, a);

  // ---- own profile ----
  api.get('/cupid/profile', (req, res) => {
    let p = prof(req.cid);
    if (!p) {
      q('INSERT INTO cupid_profiles (citizen_id, username, age, created_at) VALUES (?,?,?,?)').run(req.cid, (userRow(req.cid)?.name || '').split(' ')[0] || 'Me', 25, nowIso());
      p = prof(req.cid);
    }
    res.json({ profile: myProfileOut(p) });
  });
  api.put('/cupid/profile', (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim().slice(0, 30), age = Math.round(Number(b.age));
    if (!username) return res.status(400).json({ error: 'Pick a username.' });
    if (!(age >= 18 && age <= 99)) return res.status(400).json({ error: 'You must be 18 or older.' });
    if (q('SELECT 1 FROM cupid_profiles WHERE lower(username) = lower(?) AND citizen_id != ?').get(username, req.cid)) return res.status(409).json({ error: 'That username is taken.' });
    const interests = Array.isArray(b.interests) ? b.interests.map((x) => String(x).slice(0, 24)).slice(0, 12) : [];
    const jobName = b.jobCode ? jobNameFor(req.cid, b.jobCode) : null;
    if (!prof(req.cid)) q('INSERT INTO cupid_profiles (citizen_id, created_at) VALUES (?,?)').run(req.cid, nowIso());
    q('UPDATE cupid_profiles SET username=?, age=?, gender=?, show_me=?, bio=?, interests=?, job_code=?, job_name=?, visible=?, onboarded=1 WHERE citizen_id=?')
      .run(username, age, b.gender || null, b.showMe || 'everyone', String(b.bio || '').slice(0, 300), JSON.stringify(interests), b.jobCode || null, jobName, b.visible === false ? 0 : 1, req.cid);
    res.json({ profile: myProfileOut(prof(req.cid)) });
  });
  const IMG = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
  const photoUp = multer({ limits: { fileSize: 8 * 1024 * 1024, files: 1 }, storage: multer.diskStorage({ destination: uploadDir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (IMG[f.mimetype] || '.jpg')) }), fileFilter: (r, f, cb) => cb(null, !!IMG[f.mimetype]) });
  api.put('/cupid/profile/photo', photoUp.any(), (req, res) => {
    const f = (req.files || [])[0]; if (!f) return res.status(400).json({ error: 'no valid image' });
    if (!prof(req.cid)) q('INSERT INTO cupid_profiles (citizen_id, created_at) VALUES (?,?)').run(req.cid, nowIso());
    const url = `${PUBLIC_URL}/files/${f.filename}`;
    q('UPDATE cupid_profiles SET photo = ? WHERE citizen_id = ?').run(url, req.cid);
    res.json({ url });
  });
  api.delete('/cupid/profile/photo', (req, res) => { q('UPDATE cupid_profiles SET photo = NULL WHERE citizen_id = ?').run(req.cid); res.json({ ok: true }); });

  // ---- deck / swipes ----
  api.get('/cupid/deck', (req, res) => {
    const me = prof(req.cid);
    if (!me || !me.onboarded) return res.json({ profiles: [] });
    const rows = q(`SELECT * FROM cupid_profiles p WHERE p.citizen_id != ? AND p.visible = 1 AND p.status = 'active' AND p.onboarded = 1
                    AND NOT EXISTS (SELECT 1 FROM cupid_swipes s WHERE s.citizen_id = ? AND s.target = p.citizen_id)
                    AND NOT EXISTS (SELECT 1 FROM cupid_blocks b WHERE (b.citizen_id = ? AND b.target = p.citizen_id) OR (b.citizen_id = p.citizen_id AND b.target = ?))
                    ORDER BY RANDOM() LIMIT 40`).all(req.cid, req.cid, req.cid, req.cid);
    res.json({ profiles: rows.filter((p) => wants(me.show_me, p.gender) && wants(p.show_me, me.gender)).map(profOut) });
  });
  const matchOut = (m, viewer) => {
    const other = m.a === viewer ? m.b : m.a, p = prof(other);
    return { id: m.id, otherCitizenId: other, matchedAt: m.matched_at, opened: !!(m.a === viewer ? m.a_opened : m.b_opened), profile: p ? profOut(p) : undefined };
  };
  api.post('/cupid/swipes', (req, res) => {
    const target = String(req.body?.targetCitizenId || ''), dir = req.body?.direction === 'right' ? 'right' : 'left';
    if (!target || target === req.cid || !prof(target)) return res.status(404).json({ error: 'not found' });
    if (blocked(req.cid, target)) return res.status(403).json({ error: 'unavailable' });
    q('INSERT OR REPLACE INTO cupid_swipes (citizen_id,target,direction,at) VALUES (?,?,?,?)').run(req.cid, target, dir, Date.now());
    if (dir !== 'right') return res.json({ matched: false });
    const back = q("SELECT 1 FROM cupid_swipes WHERE citizen_id = ? AND target = ? AND direction = 'right'").get(target, req.cid);
    if (!back || activeMatch(req.cid, target)) return res.json({ matched: false });
    const id = q('INSERT INTO cupid_matches (a,b,matched_at,a_opened,b_opened) VALUES (?,?,?,1,0)').run(req.cid, target, nowIso()).lastInsertRowid;
    addNotification(target, { appId: 'cupid', targetId: String(id), title: "It's a match!", body: `You matched with ${prof(req.cid)?.username || 'someone'}` });
    res.json({ matched: true, match: matchOut(q('SELECT * FROM cupid_matches WHERE id = ?').get(id), req.cid) });
  });
  api.post('/cupid/rewind', (req, res) => {
    const last = q(`SELECT s.* FROM cupid_swipes s WHERE s.citizen_id = ? AND NOT EXISTS (SELECT 1 FROM cupid_matches m WHERE (m.a = s.citizen_id AND m.b = s.target) OR (m.b = s.citizen_id AND m.a = s.target)) ORDER BY at DESC LIMIT 1`).get(req.cid);
    if (last) q('DELETE FROM cupid_swipes WHERE citizen_id = ? AND target = ?').run(last.citizen_id, last.target);
    res.json({ ok: true });
  });
  api.post('/cupid/reset', (req, res) => {
    q(`DELETE FROM cupid_swipes WHERE citizen_id = ? AND direction = 'left'`).run(req.cid);
    res.json({ ok: true });
  });

  // ---- matches / chat ----
  api.get('/cupid/matches', (req, res) => {
    const rows = q('SELECT * FROM cupid_matches WHERE unmatched_at IS NULL AND mod_unmatched_at IS NULL AND (a = ? OR b = ?) ORDER BY id DESC').all(req.cid, req.cid);
    res.json({ matches: rows.map((m) => matchOut(m, req.cid)) });
  });
  const myMatch = (req) => { const m = q('SELECT * FROM cupid_matches WHERE id = ? AND (a = ? OR b = ?)').get(Number(req.params.id), req.cid, req.cid); return m && !m.unmatched_at && !m.mod_unmatched_at ? m : null; };
  const msgOut = (r) => ({ id: r.id, matchId: r.match_id, senderCitizenId: r.sender, text: r.text, images: JSON.parse(r.images), createdAt: r.created_at });
  api.get('/cupid/matches/:id/messages', (req, res) => {
    const m = myMatch(req); if (!m) return res.status(404).json({ error: 'not found' });
    res.json({ messages: q('SELECT * FROM cupid_messages WHERE match_id = ? ORDER BY id').all(m.id).map(msgOut) });
  });
  api.post('/cupid/matches/:id/messages', (req, res) => {
    const m = myMatch(req); if (!m) return res.status(404).json({ error: 'not found' });
    const text = String(req.body?.text || '').slice(0, 1000);
    const images = Array.isArray(req.body?.images) ? req.body.images.filter((u) => typeof u === 'string').slice(0, 6) : [];
    if (!text.trim() && !images.length) return res.status(400).json({ error: 'empty message' });
    const other = m.a === req.cid ? m.b : m.a;
    if (blocked(req.cid, other)) return res.status(403).json({ error: 'unavailable' });
    const id = q('INSERT INTO cupid_messages (match_id,sender,text,images,created_at) VALUES (?,?,?,?,?)').run(m.id, req.cid, text, JSON.stringify(images), nowIso()).lastInsertRowid;
    const out = msgOut(q('SELECT * FROM cupid_messages WHERE id = ?').get(id));
    q(`UPDATE cupid_matches SET ${m.a === other ? 'a_opened' : 'b_opened'} = 0 WHERE id = ?`).run(m.id);
    push('cupid', other, { type: 'cupidMessage.new', payload: out });
    addNotification(other, { appId: 'cupid', targetId: String(m.id), title: prof(req.cid)?.username || 'New message', body: text || 'Sent a photo' });
    res.json({ message: out });
  });
  api.post('/cupid/matches/:id/read', (req, res) => { const m = myMatch(req); if (m) q(`UPDATE cupid_matches SET ${m.a === req.cid ? 'a_opened' : 'b_opened'} = 1 WHERE id = ?`).run(m.id); res.json({ ok: true }); });
  api.post('/cupid/matches/:id/unmatch', (req, res) => { const m = myMatch(req); if (m) q('UPDATE cupid_matches SET unmatched_at = ?, unmatched_by = ? WHERE id = ?').run(nowIso(), req.cid, m.id); res.json({ ok: true }); });
  api.post('/cupid/block', (req, res) => {
    const t = String(req.body?.targetCitizenId || ''); if (!t) return res.status(400).json({ error: 'target required' });
    q('INSERT OR IGNORE INTO cupid_blocks (citizen_id,target) VALUES (?,?)').run(req.cid, t);
    const m = activeMatch(req.cid, t); if (m) q('UPDATE cupid_matches SET unmatched_at = ?, unmatched_by = ? WHERE id = ?').run(nowIso(), req.cid, m.id);
    res.json({ ok: true });
  });
  api.post('/cupid/reports', (req, res) => {
    const b = req.body || {}; if (!b.reportedCitizenId) return res.status(400).json({ error: 'reportedCitizenId required' });
    q('INSERT INTO cupid_reports (reporter,reported,match_id,reason,details,submitted_at) VALUES (?,?,?,?,?,?)').run(req.cid, b.reportedCitizenId, b.matchId || null, String(b.reason || '').slice(0, 80), String(b.details || '').slice(0, 500), nowIso());
    res.json({ ok: true });
  });

  registerChannel('/ws/cupid', 'cupid');

  // ---- moderation ----
  const isMod = (cid) => ctx.isAdmin(cid, 'cupid');   // phone staff (grant with the /internal/admin endpoint)
  const needMod = (req, res, next) => (isMod(req.cid) ? next() : res.status(403).json({ error: 'moderators only' }));
  const A = '/cupid/admin';
  api.get(`${A}/profiles`, needMod, (req, res) => res.json({ profiles: q('SELECT * FROM cupid_profiles WHERE onboarded = 1 ORDER BY created_at DESC').all().map((r) => ({ ...profOut(r), citizenName: nameOf(r.citizen_id), visible: !!r.visible, status: r.status, createdAt: r.created_at })) }));
  api.post(`${A}/profiles/:cid/suspend`, needMod, (req, res) => { q("UPDATE cupid_profiles SET status = 'suspended' WHERE citizen_id = ?").run(req.params.cid); res.json({ ok: true }); });
  api.post(`${A}/profiles/:cid/reinstate`, needMod, (req, res) => { q("UPDATE cupid_profiles SET status = 'active' WHERE citizen_id = ?").run(req.params.cid); res.json({ ok: true }); });
  api.get(`${A}/matches`, needMod, (req, res) => res.json({ matches: q('SELECT * FROM cupid_matches ORDER BY id DESC LIMIT 300').all().map((m) => ({ id: m.id, citizenAId: m.a, citizenAName: nameOf(m.a), citizenBId: m.b, citizenBName: nameOf(m.b), matchedAt: m.matched_at, moderatorUnmatchedAt: m.mod_unmatched_at || undefined, unmatchedAt: m.unmatched_at || undefined, unmatchedByCitizenId: m.unmatched_by || undefined })) }));
  api.get(`${A}/matches/:id/messages`, needMod, (req, res) => res.json({ messages: q('SELECT * FROM cupid_messages WHERE match_id = ? ORDER BY id').all(Number(req.params.id)).map(msgOut) }));
  api.post(`${A}/matches/:id/unmatch`, needMod, (req, res) => { q('UPDATE cupid_matches SET mod_unmatched_at = ? WHERE id = ? AND mod_unmatched_at IS NULL').run(nowIso(), Number(req.params.id)); res.json({ ok: true }); });
  const repOut = (r) => ({ id: r.id, reportedCitizenId: r.reported, reportedName: nameOf(r.reported), matchId: r.match_id ?? undefined, reporterName: nameOf(r.reporter), reason: r.reason, details: r.details || undefined, status: r.status, submittedAt: r.submitted_at, resolvedAt: r.resolved_at || undefined, resolvedBy: r.resolved_by || undefined, resolutionNote: r.note || undefined });
  api.get(`${A}/reports`, needMod, (req, res) => {
    const pending = req.query.status === 'pending';
    const where = pending ? "status = 'pending'" : "status != 'pending'";
    const term = req.query.q ? `%${req.query.q}%` : null;
    const rows = q(`SELECT * FROM cupid_reports WHERE ${where} ORDER BY id DESC`).all().filter((r) => !term || `${nameOf(r.reported)} ${nameOf(r.reporter)} ${r.reason}`.toLowerCase().includes(term.slice(1, -1).toLowerCase()));
    const off = Number(req.query.offset) || 0, lim = Math.min(Number(req.query.limit) || 50, 200);
    res.json({ reports: rows.slice(off, off + lim).map(repOut), total: rows.length });
  });
  for (const act of ['resolve', 'dismiss']) {
    api.post(`${A}/reports/:id/${act}`, needMod, (req, res) => {
      const r = q('SELECT * FROM cupid_reports WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
      q('UPDATE cupid_reports SET status = ?, resolved_at = ?, resolved_by = ?, note = ? WHERE id = ?').run(act === 'resolve' ? 'resolved' : 'dismissed', nowIso(), String(req.body?.resolvedBy || nameOf(req.cid)), req.body?.note || null, r.id);
      if (act === 'resolve' && req.body?.suspendProfile) q("UPDATE cupid_profiles SET status = 'suspended' WHERE citizen_id = ?").run(r.reported);
      res.json({ report: repOut(q('SELECT * FROM cupid_reports WHERE id = ?').get(r.id)) });
    });
  }
  const modOut = (r) => ({ id: r.id, name: r.name, role: r.role, addedAt: r.added_at });
  api.get(`${A}/moderators`, needMod, (req, res) => res.json({ moderators: q('SELECT * FROM cupid_mods').all().map(modOut) }));
  api.post(`${A}/moderators`, needMod, (req, res) => { const id = q('INSERT INTO cupid_mods (name,role,added_at) VALUES (?,?,?)').run(String(req.body?.name || '').slice(0, 60), req.body?.role === 'admin' ? 'admin' : 'moderator', nowIso()).lastInsertRowid; res.json({ moderator: modOut(q('SELECT * FROM cupid_mods WHERE id = ?').get(id)) }); });
  api.patch(`${A}/moderators/:id`, needMod, (req, res) => { q('UPDATE cupid_mods SET role = ? WHERE id = ?').run(req.body?.role === 'admin' ? 'admin' : 'moderator', Number(req.params.id)); res.json({ ok: true }); });
  api.delete(`${A}/moderators/:id`, needMod, (req, res) => { q('DELETE FROM cupid_mods WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
};