'use strict';
// Staff scopes for the in-phone admin consoles (loaded first so every module can call ctx.isAdmin(cid, scope)).
module.exports = function (ctx) {
  const { api, app, q, db, push, userRow, nowIso, internalAuth, registerChannel } = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS admin_scopes (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id TEXT NOT NULL, scope TEXT NOT NULL, role TEXT, added_at TEXT NOT NULL, UNIQUE (citizen_id, scope));`);
  const ALL = ['music', 'y', 'fleeca', 'marketplace', 'cupid', 'messages', 'personalization', 'system', 'staff'];
  const scopesOf = (cid) => q('SELECT * FROM admin_scopes WHERE citizen_id = ?').all(cid);
  ctx.isAdmin = (cid, scope) => { const s = scopesOf(cid).map((r) => r.scope); return s.includes('*') || (scope ? s.includes(scope) : s.length > 0); };
  const member = (cid) => { const sc = scopesOf(cid); return { citizenId: cid, fullName: userRow(cid)?.name || cid, isSuperAdmin: sc.some((r) => r.scope === '*'), scopes: sc.map((r) => ({ id: r.id, scope: r.scope, role: r.role || undefined, addedAt: r.added_at })) }; };
  const pushScopes = (cid) => { const sc = scopesOf(cid).map((r) => r.scope), sup = sc.includes('*'); push('admin', cid, { type: 'admin.scopes.changed', payload: { scopes: sup ? ALL : sc, isSuperAdmin: sup } }); };
  registerChannel('/ws/admin', 'admin');

  api.get('/admin/me', (req, res) => { const sc = scopesOf(req.cid).map((r) => r.scope), sup = sc.includes('*'); res.json({ scopes: sup ? ALL : sc, isSuperAdmin: sup }); });
  const canManage = (req, res, next) => (ctx.isAdmin(req.cid, 'staff') ? next() : res.status(403).json({ error: 'staff only' }));
  api.get('/admin/staff', canManage, (req, res) => {
    const ids = [...new Set(q('SELECT citizen_id FROM admin_scopes ORDER BY citizen_id').all().map((r) => r.citizen_id))];
    res.json({ staff: ids.map(member) });
  });
  api.post('/admin/staff', canManage, (req, res) => {
    const { citizenId, scope, role } = req.body || {};
    if (!citizenId || ![...ALL, '*'].includes(scope)) return res.status(400).json({ error: 'Invalid scope.' });
    if (scope === '*' && !ctx.isAdmin(req.cid, '*')) return res.status(403).json({ error: 'Only superadmins can grant that.' });
    if (!userRow(citizenId)) return res.status(404).json({ error: 'No such citizen.' });
    q('INSERT INTO admin_scopes (citizen_id,scope,role,added_at) VALUES (?,?,?,?) ON CONFLICT(citizen_id,scope) DO UPDATE SET role = excluded.role').run(citizenId, scope, role || null, nowIso());
    pushScopes(citizenId); res.json({ member: member(citizenId) });
  });
  api.patch('/admin/staff/:id', canManage, (req, res) => {
    const r = q('SELECT * FROM admin_scopes WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
    q('UPDATE admin_scopes SET role = ? WHERE id = ?').run(req.body?.role || null, r.id); res.json({ member: member(r.citizen_id) });
  });
  api.delete('/admin/staff/citizen/:cid', canManage, (req, res) => { q('DELETE FROM admin_scopes WHERE citizen_id = ?').run(req.params.cid); pushScopes(req.params.cid); res.json({ ok: true }); });
  api.delete('/admin/staff/:id', canManage, (req, res) => {
    const r = q('SELECT * FROM admin_scopes WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
    if (r.scope === '*' && !ctx.isAdmin(req.cid, '*')) return res.status(403).json({ error: 'Only superadmins can remove that.' });
    q('DELETE FROM admin_scopes WHERE id = ?').run(r.id); pushScopes(r.citizen_id); res.json({ ok: true });
  });
  // from the FiveM server: grant/revoke superadmin (or any scope): { citizenId, enabled, scope? }
  app.post('/internal/admin', internalAuth, (req, res) => {
    const { citizenId, enabled, scope = '*' } = req.body || {}; if (!citizenId) return res.status(400).json({ error: 'citizenId required' });
    if (enabled === false) q('DELETE FROM admin_scopes WHERE citizen_id = ? AND scope = ?').run(citizenId, scope);
    else q('INSERT OR IGNORE INTO admin_scopes (citizen_id,scope,added_at) VALUES (?,?,?)').run(citizenId, scope, nowIso());
    pushScopes(citizenId); res.json({ ok: true });
  });
  // generic push used by the FiveM server for realtime events (e.g. Concord): { channel, citizenId, type, payload }
  app.post('/internal/push', internalAuth, (req, res) => {
    const { channel, citizenId, type, payload } = req.body || {};
    if (!channel || !citizenId || !type) return res.status(400).json({ error: 'channel, citizenId and type required' });
    push(channel, citizenId, { type, payload }); res.json({ ok: true });
  });
};
