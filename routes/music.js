'use strict';
// Music app: catalog, library (likes / recent), playlists, charts, artist portal, moderation.
module.exports = function (ctx) {
  const { api, q, db, userRow, nowIso, addNotification, isAdmin } = ctx;
  db.exec(`
  CREATE TABLE IF NOT EXISTS music_artists (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT UNIQUE NOT NULL, stage_name TEXT NOT NULL, full_name TEXT, genre TEXT, status TEXT NOT NULL DEFAULT 'active', joined_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS music_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, title TEXT NOT NULL, genre TEXT, duration INTEGER NOT NULL DEFAULT 0, audio_url TEXT NOT NULL, cover TEXT, disabled INTEGER NOT NULL DEFAULT 0, unpublished INTEGER NOT NULL DEFAULT 0, play_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS music_submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, artist_id INTEGER NOT NULL, track_id INTEGER, title TEXT NOT NULL, genre TEXT, duration INTEGER NOT NULL DEFAULT 0, audio_url TEXT NOT NULL, cover TEXT, status TEXT NOT NULL DEFAULT 'pending', submitted_at TEXT NOT NULL, reviewed_at TEXT, reviewed_by TEXT, note TEXT);
  CREATE TABLE IF NOT EXISTS music_likes (citizen_id TEXT NOT NULL, track_id INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (citizen_id, track_id));
  CREATE TABLE IF NOT EXISTS music_recent (citizen_id TEXT NOT NULL, track_id INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (citizen_id, track_id));
  CREATE TABLE IF NOT EXISTS music_plays (id INTEGER PRIMARY KEY AUTOINCREMENT, track_id INTEGER NOT NULL, citizen_id TEXT NOT NULL, at INTEGER NOT NULL, voided INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS idx_music_plays_track ON music_plays(track_id, at);
  CREATE TABLE IF NOT EXISTS music_playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, name TEXT NOT NULL, track_ids TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS music_moderators (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL DEFAULT 'moderator', added_at TEXT NOT NULL);
  `);

  const num = (id) => { const m = /(\d+)$/.exec(String(id)); return m ? Number(m[1]) : NaN; };
  const tid = (n) => `track-${n}`;
  const artistOf = (cid) => q('SELECT * FROM music_artists WHERE citizen_id = ?').get(cid);
  const artistById = (id) => q('SELECT * FROM music_artists WHERE id = ?').get(id);
  const isMod = (cid) => ctx.isAdmin(cid, 'music') || !!q('SELECT 1 FROM music_moderators WHERE citizen_id = ?').get(cid);
  const needMod = (req, res, next) => (isMod(req.cid) ? next() : res.status(403).json({ error: 'moderators only' }));

  const trackOut = (r) => ({ id: r.id, title: r.title, genre: r.genre || '', duration: r.duration, audioUrl: r.audio_url, coverArtUrl: r.cover || undefined, disabled: !!r.disabled || !!r.unpublished, playCount: r.play_count, createdAt: r.created_at });
  const subOut = (r) => ({ id: r.id, artistId: r.artist_id, title: r.title, genre: r.genre || '', duration: r.duration, audioUrl: r.audio_url, coverArtUrl: r.cover || undefined, status: r.status, submittedAt: r.submitted_at, reviewedAt: r.reviewed_at || undefined, reviewedBy: r.reviewed_by || undefined, note: r.note || undefined });
  const artistOut = (r) => ({ id: r.id, name: r.stage_name, fullName: r.full_name || undefined, genre: r.genre || '', status: r.status, joinedAt: r.joined_at, citizenId: r.citizen_id });

  // ---- listener side ----
  api.get('/music/catalog', (req, res) => {
    const rows = q(`SELECT t.*, a.stage_name FROM music_tracks t JOIN music_artists a ON a.id = t.artist_id
                    WHERE t.disabled = 0 AND t.unpublished = 0 AND a.status = 'active' ORDER BY t.id DESC`).all();
    res.json({ tracks: rows.map((r) => ({ ...trackOut(r), artistName: r.stage_name })) });
  });
  api.get('/music/library', (req, res) => res.json({
    likedTrackIds: q('SELECT track_id FROM music_likes WHERE citizen_id = ? ORDER BY at DESC').all(req.cid).map((r) => tid(r.track_id)),
    recentTrackIds: q('SELECT track_id FROM music_recent WHERE citizen_id = ? ORDER BY at DESC LIMIT 8').all(req.cid).map((r) => tid(r.track_id)),
  }));
  api.patch('/music/library/:id', (req, res) => {
    const n = num(req.params.id); if (!Number.isFinite(n)) return res.status(400).json({ error: 'bad id' });
    if (req.body.liked) q('INSERT OR REPLACE INTO music_likes (citizen_id,track_id,at) VALUES (?,?,?)').run(req.cid, n, nowIso());
    else q('DELETE FROM music_likes WHERE citizen_id = ? AND track_id = ?').run(req.cid, n);
    res.json({ ok: true });
  });
  api.post('/music/recently-played', (req, res) => {
    const n = num(req.body?.trackId); if (!Number.isFinite(n)) return res.status(400).json({ error: 'bad id' });
    q('INSERT OR REPLACE INTO music_recent (citizen_id,track_id,at) VALUES (?,?,?)').run(req.cid, n, nowIso());
    res.json({ ok: true });
  });
  const lastStart = new Map();          // `${cid}:${track}` -> ms ; a play only counts if it was started
  api.post('/music/tracks/:id/play/start', (req, res) => { lastStart.set(`${req.cid}:${req.params.id}`, Date.now()); res.json({ ok: true }); });
  api.post('/music/tracks/:id/play', (req, res) => {
    const n = Number(req.params.id); const key = `${req.cid}:${req.params.id}`;
    const t0 = lastStart.get(key); lastStart.delete(key);
    if (!t0 || Date.now() - t0 < 5000) return res.json({ ok: true, counted: false });
    if (!q('SELECT 1 FROM music_tracks WHERE id = ?').get(n)) return res.status(404).json({ error: 'not found' });
    q('INSERT INTO music_plays (track_id,citizen_id,at) VALUES (?,?,?)').run(n, req.cid, Date.now());
    q('UPDATE music_tracks SET play_count = play_count + 1 WHERE id = ?').run(n);
    res.json({ ok: true, counted: true });
  });
  const since = (range) => ({ day: 1, week: 7, month: 30 }[range] ? Date.now() - { day: 1, week: 7, month: 30 }[range] * 864e5 : 0);
  api.get('/music/top-picks', (req, res) => {
    const rows = q(`SELECT p.track_id id, COUNT(*) plays FROM music_plays p JOIN music_tracks t ON t.id = p.track_id
                    WHERE p.voided = 0 AND p.at >= ? AND t.disabled = 0 AND t.unpublished = 0 GROUP BY p.track_id ORDER BY plays DESC LIMIT 20`).all(since(req.query.range));
    res.json({ tracks: rows });
  });
  api.get('/music/trending-artists', (req, res) => {
    const rows = q(`SELECT a.id, a.stage_name name, COUNT(*) plays FROM music_plays p JOIN music_tracks t ON t.id = p.track_id JOIN music_artists a ON a.id = t.artist_id
                    WHERE p.voided = 0 AND p.at >= ? AND a.status = 'active' GROUP BY a.id ORDER BY plays DESC LIMIT 20`).all(since(req.query.range));
    res.json({ artists: rows.map((r) => ({ id: String(r.id), name: r.name, plays: r.plays })) });
  });

  // ---- playlists ----
  const plOut = (r) => ({ id: r.id, name: r.name, trackIds: JSON.parse(r.track_ids), createdAt: r.created_at });
  const myPl = (req) => q('SELECT * FROM music_playlists WHERE id = ? AND citizen_id = ?').get(Number(req.params.id), req.cid);
  const savePl = (row, ids) => q('UPDATE music_playlists SET track_ids = ? WHERE id = ?').run(JSON.stringify(ids), row.id);
  api.get('/music/playlists', (req, res) => res.json({ playlists: q('SELECT * FROM music_playlists WHERE citizen_id = ? ORDER BY id DESC').all(req.cid).map(plOut) }));
  api.post('/music/playlists', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60); if (!name) return res.status(400).json({ error: 'name required' });
    const ids = Array.isArray(req.body?.trackIds) ? [...new Set(req.body.trackIds.map(String))] : [];
    const id = q('INSERT INTO music_playlists (citizen_id,name,track_ids,created_at) VALUES (?,?,?,?)').run(req.cid, name, JSON.stringify(ids), nowIso()).lastInsertRowid;
    res.json({ playlist: plOut(q('SELECT * FROM music_playlists WHERE id = ?').get(id)) });
  });
  api.patch('/music/playlists/:id', (req, res) => { const r = myPl(req); if (!r) return res.status(404).json({ error: 'not found' }); q('UPDATE music_playlists SET name = ? WHERE id = ?').run(String(req.body?.name || r.name).slice(0, 60), r.id); res.json({ ok: true }); });
  api.delete('/music/playlists/:id', (req, res) => { q('DELETE FROM music_playlists WHERE id = ? AND citizen_id = ?').run(Number(req.params.id), req.cid); res.json({ ok: true }); });
  api.post('/music/playlists/:id/tracks', (req, res) => { const r = myPl(req); if (!r) return res.status(404).json({ error: 'not found' }); const cur = JSON.parse(r.track_ids); savePl(r, [...new Set([...cur, ...(req.body?.trackIds || []).map(String)])]); res.json({ ok: true }); });
  api.delete('/music/playlists/:id/tracks/:trackId', (req, res) => { const r = myPl(req); if (!r) return res.status(404).json({ error: 'not found' }); savePl(r, JSON.parse(r.track_ids).filter((x) => x !== req.params.trackId)); res.json({ ok: true }); });
  api.put('/music/playlists/:id/order', (req, res) => { const r = myPl(req); if (!r) return res.status(404).json({ error: 'not found' }); savePl(r, (req.body?.trackIds || []).map(String)); res.json({ ok: true }); });

  // ---- artist portal ----
  api.get('/music/artist/me', (req, res) => { const a = artistOf(req.cid); res.json(a ? { registered: true, artist: { id: a.id, stageName: a.stage_name, genre: a.genre, status: a.status } } : { registered: false }); });
  api.post('/music/artist/me', (req, res) => {
    const stage = String(req.body?.stageName || '').trim().slice(0, 40);
    if (!stage) return res.status(400).json({ error: 'Enter a stage name.' });
    if (artistOf(req.cid)) return res.status(409).json({ error: 'You already have an artist profile.' });
    if (q('SELECT 1 FROM music_artists WHERE lower(stage_name) = lower(?)').get(stage)) return res.status(409).json({ error: 'That stage name is taken.' });
    const id = q('INSERT INTO music_artists (citizen_id,stage_name,full_name,genre,joined_at) VALUES (?,?,?,?,?)').run(req.cid, stage, userRow(req.cid)?.name || null, req.body?.genre || null, nowIso()).lastInsertRowid;
    const a = artistById(id);
    res.json({ artist: { id: a.id, stageName: a.stage_name, genre: a.genre, status: a.status } });
  });
  const needArtist = (req, res, next) => { const a = artistOf(req.cid); if (!a) return res.status(403).json({ error: 'Register as an artist first.' }); if (a.status !== 'active') return res.status(403).json({ error: 'Your artist account is suspended.' }); req.artist = a; next(); };
  api.get('/music/artist/me/submissions', needArtist, (req, res) => res.json({ submissions: q('SELECT * FROM music_submissions WHERE artist_id = ? ORDER BY id DESC').all(req.artist.id).map(subOut) }));
  api.get('/music/artist/me/tracks', needArtist, (req, res) => res.json({ tracks: q('SELECT * FROM music_tracks WHERE artist_id = ? ORDER BY id DESC').all(req.artist.id).map(trackOut) }));
  api.post('/music/artist/me/submissions', needArtist, (req, res) => {
    const b = req.body || {};
    if (!b.title || !b.audioUrl) return res.status(400).json({ error: 'Title and audio are required.' });
    if (q("SELECT 1 FROM music_submissions WHERE artist_id = ? AND status = 'pending'").get(req.artist.id)) return res.status(409).json({ error: 'You already have a submission waiting for review.' });
    const id = q('INSERT INTO music_submissions (artist_id,title,genre,duration,audio_url,cover,submitted_at) VALUES (?,?,?,?,?,?,?)').run(req.artist.id, String(b.title).slice(0, 80), b.genre || req.artist.genre, Math.max(0, Math.round(Number(b.duration) || 0)), b.audioUrl, b.coverArtUrl || null, nowIso()).lastInsertRowid;
    res.json({ submission: subOut(q('SELECT * FROM music_submissions WHERE id = ?').get(id)) });
  });
  api.post('/music/artist/me/tracks/:id/update', needArtist, (req, res) => {
    const t = q('SELECT * FROM music_tracks WHERE id = ? AND artist_id = ?').get(Number(req.params.id), req.artist.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    const id = q('INSERT INTO music_submissions (artist_id,track_id,title,genre,duration,audio_url,cover,submitted_at) VALUES (?,?,?,?,?,?,?,?)').run(req.artist.id, t.id, String(b.title || t.title).slice(0, 80), b.genre || t.genre, Math.round(Number(b.duration) || t.duration), b.audioUrl || t.audio_url, b.coverArtUrl || t.cover, nowIso()).lastInsertRowid;
    res.json({ submission: subOut(q('SELECT * FROM music_submissions WHERE id = ?').get(id)) });
  });
  for (const [verb, val] of [['unpublish', 1], ['republish', 0]]) {
    api.post(`/music/artist/me/tracks/:id/${verb}`, needArtist, (req, res) => {
      const t = q('SELECT * FROM music_tracks WHERE id = ? AND artist_id = ?').get(Number(req.params.id), req.artist.id);
      if (!t) return res.status(404).json({ error: 'not found' });
      q('UPDATE music_tracks SET unpublished = ? WHERE id = ?').run(val, t.id);
      res.json({ track: trackOut(q('SELECT * FROM music_tracks WHERE id = ?').get(t.id)) });
    });
  }

  // ---- moderation ----
  const A = '/music/admin';
  api.get(`${A}/artists`, needMod, (req, res) => res.json({ artists: q('SELECT * FROM music_artists ORDER BY id DESC').all().map(artistOut) }));
  api.post(`${A}/artists`, needMod, (req, res) => {
    const b = req.body || {}; if (!b.citizenId || !b.stageName) return res.status(400).json({ error: 'citizenId and stageName required' });
    if (artistOf(b.citizenId)) return res.status(409).json({ error: 'Already an artist.' });
    const id = q('INSERT INTO music_artists (citizen_id,stage_name,full_name,genre,joined_at) VALUES (?,?,?,?,?)').run(b.citizenId, String(b.stageName).slice(0, 40), userRow(b.citizenId)?.name || null, b.genre || null, nowIso()).lastInsertRowid;
    res.json({ artist: artistOut(artistById(id)) });
  });
  api.delete(`${A}/artists/:id`, needMod, (req, res) => {
    const id = Number(req.params.id); if (!artistById(id)) return res.status(404).json({ error: 'not found' });
    if (q("SELECT 1 FROM music_submissions WHERE artist_id = ? AND status = 'pending'").get(id)) return res.status(409).json({ error: 'Resolve their pending submissions before removing them.' });
    q('UPDATE music_tracks SET disabled = 1, unpublished = 1 WHERE artist_id = ?').run(id);
    q('DELETE FROM music_artists WHERE id = ?').run(id);
    res.json({ ok: true });
  });
  api.post(`${A}/artists/:id/suspend`, needMod, (req, res) => { q("UPDATE music_artists SET status = 'suspended' WHERE id = ?").run(Number(req.params.id)); res.json({ ok: true }); });
  api.post(`${A}/artists/:id/reinstate`, needMod, (req, res) => { q("UPDATE music_artists SET status = 'active' WHERE id = ?").run(Number(req.params.id)); res.json({ ok: true }); });
  api.get(`${A}/submissions`, needMod, (req, res) => res.json({ submissions: q('SELECT * FROM music_submissions ORDER BY id DESC LIMIT 200').all().map(subOut) }));
  api.post(`${A}/submissions/:id/:action`, needMod, (req, res) => {
    const s = q('SELECT * FROM music_submissions WHERE id = ?').get(Number(req.params.id));
    if (!s || !['approve', 'reject'].includes(req.params.action)) return res.status(404).json({ error: 'not found' });
    if (s.status !== 'pending') return res.status(409).json({ error: 'Already reviewed.' });
    const ok = req.params.action === 'approve';
    q('UPDATE music_submissions SET status = ?, reviewed_at = ?, reviewed_by = ?, note = ? WHERE id = ?').run(ok ? 'approved' : 'rejected', nowIso(), String(req.body?.reviewedBy || userRow(req.cid)?.name || req.cid), req.body?.note || null, s.id);
    if (ok) {
      if (s.track_id) q('UPDATE music_tracks SET title=?, genre=?, duration=?, audio_url=?, cover=? WHERE id = ?').run(s.title, s.genre, s.duration, s.audio_url, s.cover, s.track_id);
      else q('INSERT INTO music_tracks (artist_id,title,genre,duration,audio_url,cover,created_at) VALUES (?,?,?,?,?,?,?)').run(s.artist_id, s.title, s.genre, s.duration, s.audio_url, s.cover, nowIso());
    }
    const art = artistById(s.artist_id);
    if (art) addNotification(art.citizen_id, { appId: 'music', title: ok ? 'Song approved' : 'Song rejected', body: s.title });
    res.json({ submission: subOut(q('SELECT * FROM music_submissions WHERE id = ?').get(s.id)) });
  });
  const modOut = (r) => ({ id: r.id, name: r.name || r.citizen_id, role: r.role, addedAt: r.added_at, citizenId: r.citizen_id });
  api.get(`${A}/moderators`, needMod, (req, res) => res.json({ moderators: q('SELECT * FROM music_moderators').all().map(modOut) }));
  api.post(`${A}/moderators`, needMod, (req, res) => {
    const b = req.body || {}; if (!b.citizenId) return res.status(400).json({ error: 'citizenId required' });
    const id = q('INSERT OR REPLACE INTO music_moderators (citizen_id,name,role,added_at) VALUES (?,?,?,?)').run(b.citizenId, b.name || userRow(b.citizenId)?.name || null, b.role === 'admin' ? 'admin' : 'moderator', nowIso()).lastInsertRowid;
    res.json({ moderator: modOut(q('SELECT * FROM music_moderators WHERE id = ?').get(id)) });
  });
  api.patch(`${A}/moderators/:id`, needMod, (req, res) => { q('UPDATE music_moderators SET role = ? WHERE id = ?').run(req.body?.role === 'admin' ? 'admin' : 'moderator', Number(req.params.id)); res.json({ ok: true }); });
  api.delete(`${A}/moderators/:id`, needMod, (req, res) => { q('DELETE FROM music_moderators WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
  const adminTrack = (r) => ({ ...trackOut(r), artistId: r.artist_id, uniqueListeners: q('SELECT COUNT(DISTINCT citizen_id) n FROM music_plays WHERE track_id = ? AND voided = 0').get(r.id).n });
  api.get(`${A}/tracks`, needMod, (req, res) => res.json({ tracks: q('SELECT * FROM music_tracks ORDER BY id DESC').all().map(adminTrack) }));
  api.post(`${A}/tracks/:id/disable`, needMod, (req, res) => { q('UPDATE music_tracks SET disabled = 1 WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
  api.post(`${A}/tracks/:id/enable`, needMod, (req, res) => { q('UPDATE music_tracks SET disabled = 0 WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
  api.get(`${A}/tracks/:id/listeners`, needMod, (req, res) => {
    const rows = q('SELECT citizen_id, COUNT(*) plays FROM music_plays WHERE track_id = ? AND voided = 0 GROUP BY citizen_id ORDER BY plays DESC').all(Number(req.params.id));
    res.json({ listeners: rows.map((r) => ({ citizenId: r.citizen_id, fullName: userRow(r.citizen_id)?.name || undefined, plays: r.plays })) });
  });
  api.post(`${A}/tracks/:id/listeners/:cid/void`, needMod, (req, res) => {
    const id = Number(req.params.id);
    q('UPDATE music_plays SET voided = 1 WHERE track_id = ? AND citizen_id = ?').run(id, req.params.cid);
    const n = q('SELECT COUNT(*) n FROM music_plays WHERE track_id = ? AND voided = 0').get(id).n;
    q('UPDATE music_tracks SET play_count = ? WHERE id = ?').run(n, id);
    res.json({ track: adminTrack(q('SELECT * FROM music_tracks WHERE id = ?').get(id)) });
  });
  api.put(`${A}/tracks/:id/play-count`, needMod, (req, res) => {
    const id = Number(req.params.id); q('UPDATE music_tracks SET play_count = ? WHERE id = ?').run(Math.max(0, Math.round(Number(req.body?.playCount) || 0)), id);
    res.json({ track: adminTrack(q('SELECT * FROM music_tracks WHERE id = ?').get(id)) });
  });
};
