'use strict';
// Jobs app: player-run businesses with roles, roster, invites. Businesses are created by the server (see /internal/jobs/business).
module.exports = function (ctx) {
  const { api, app, q, db, userRow, nowIso, addNotification, internalAuth } = ctx;
  db.exec(`
  CREATE TABLE IF NOT EXISTS biz (code TEXT PRIMARY KEY, name TEXT NOT NULL, invite_message TEXT NOT NULL DEFAULT 'You have been offered a position — accept to get started.');
  CREATE TABLE IF NOT EXISTS biz_roles (code TEXT NOT NULL, name TEXT NOT NULL, garage INTEGER NOT NULL DEFAULT 0, stash INTEGER NOT NULL DEFAULT 0, bank INTEGER NOT NULL DEFAULT 0, actions INTEGER NOT NULL DEFAULT 0, doors INTEGER NOT NULL DEFAULT 0, hire INTEGER NOT NULL DEFAULT 0, roles INTEGER NOT NULL DEFAULT 0, paycheck INTEGER NOT NULL DEFAULT 0, owner INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (code, name));
  CREATE TABLE IF NOT EXISTS biz_staff (code TEXT NOT NULL, citizen_id TEXT NOT NULL, role TEXT NOT NULL, on_duty INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (code, citizen_id));
  CREATE TABLE IF NOT EXISTS biz_invites (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, citizen_id TEXT NOT NULL, role TEXT NOT NULL, message TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
  `);
  // managed = the business mirrors a qrim-jobs job: roles/roster come from the game server (see /internal/jobs/sync)
  try { db.exec('ALTER TABLE biz ADD COLUMN managed INTEGER NOT NULL DEFAULT 0'); } catch { /* column already there */ }
  const FLAGS = ['garage', 'stash', 'bank', 'actions', 'doors', 'hire', 'roles'];
  const bizOf = (code) => q('SELECT * FROM biz WHERE code = ?').get(code);
  const roleOf = (code, name) => q('SELECT * FROM biz_roles WHERE code = ? AND name = ?').get(code, name);
  const permsOf = (r) => ({ ...Object.fromEntries(FLAGS.map((f) => [f, !!r?.[f]])), paycheck: r?.paycheck || 0, owner: !!r?.owner });
  ctx.jobName = (cid, code) => (q('SELECT 1 FROM biz_staff WHERE code = ? AND citizen_id = ?').get(code, cid) ? bizOf(code)?.name : null);

  const isManaged = (code) => !!q('SELECT managed FROM biz WHERE code = ?').get(code)?.managed;
  // for managed businesses the game server (qrim-jobs) has to accept the change first: job limits, offline players ...
  // resolves true when the caller may carry on; otherwise it has already answered the request
  async function bridge(res, code, action, body) {
    if (!isManaged(code)) return true;
    const r = await ctx.fivem('/jobs/' + action, { code, ...body });
    if (r.status >= 200 && r.status < 300) return true;
    const down = r.status === 502 || r.status === 503;
    res.status(down ? 503 : r.status).json({ error: down ? 'The game server could not be reached.' : (r.json?.error || 'Not allowed.') });
    return false;
  }

  // Any change to a roster or a role can change who may open the business bank account: tell the game server,
  // which makes qrim-banking re-check access right away instead of waiting for its next sweep.
  api.use('/jobs', (req, res, next) => {
    if (req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400) { ctx.fivem('/jobs/changed', {}); ctx.syncYBusinesses?.(); } });
    next();
  });
  // Read by the smartphone resource for qrim-banking: who may open which business bank account.
  // A person qualifies when their role has the Bank permission (owners always do).
  app.get('/internal/jobs/bank-access', internalAuth, (req, res) => {
    const businesses = {}, access = {};
    for (const b of q('SELECT code, name FROM biz').all()) businesses[b.code] = b.name;
    for (const r of q('SELECT s.code, s.citizen_id AS cid FROM biz_staff s JOIN biz_roles r ON r.code = s.code AND r.name = s.role WHERE r.bank = 1 OR r.owner = 1').all()) {
      (access[r.cid] ||= {})[r.code] = true;
    }
    res.json({ access, businesses });
  });

  api.get('/jobs/me', (req, res) => {
    const rows = q('SELECT s.*, b.name bname FROM biz_staff s JOIN biz b ON b.code = s.code WHERE s.citizen_id = ?').all(req.cid);
    res.json({ jobs: rows.map((s) => { const r = roleOf(s.code, s.role); return { id: `job-${s.code}`, code: s.code, businessName: s.bname, roleTitle: s.role, onDuty: !!s.on_duty, payPerCycle: r?.paycheck || 0, pendingPayroll: s.pending, permissions: permsOf(r) }; }) });
  });
  // access guard: caller must be on staff and hold the permission
  const guard = (perm) => (req, res, next) => {
    const s = q('SELECT * FROM biz_staff WHERE code = ? AND citizen_id = ?').get(req.params.code, req.cid);
    if (!s) return res.status(403).json({ error: 'Not part of this business.' });
    const r = roleOf(s.code, s.role);
    if (perm && !r?.owner && !r?.[perm]) return res.status(403).json({ error: "You don't have permission." });
    req.staff = s; req.role = r; next();
  };
  // a non-owner can only create/assign roles whose permissions are a subset of their own (no self-promotion)
  const within = (mine, target) => !!mine?.owner || (FLAGS.every((f) => !target[f] || mine?.[f]) && !target.owner);
  const roleOut = (r) => ({ name: r.name, ...Object.fromEntries(FLAGS.map((f) => [f, !!r[f]])), paycheck: r.paycheck, owner: !!r.owner });
  api.get('/jobs/:code/roster', guard(), (req, res) => {
    res.json({ roster: q('SELECT * FROM biz_staff WHERE code = ?').all(req.params.code).map((s) => ({ citizenId: s.citizen_id, fullName: userRow(s.citizen_id)?.name || s.citizen_id, role: s.role, onDuty: !!s.on_duty, paycheck: roleOf(s.code, s.role)?.paycheck || 0, pendingPaycheck: s.pending })) });
  });
  api.get('/jobs/:code/roles', guard(), (req, res) => res.json({ roles: q('SELECT * FROM biz_roles WHERE code = ? ORDER BY owner DESC, paycheck DESC').all(req.params.code).map(roleOut) }));
  api.get('/jobs/:code/settings', guard(), (req, res) => res.json({ settings: { inviteMessage: bizOf(req.params.code).invite_message } }));
  api.patch('/jobs/:code/settings', guard('hire'), (req, res) => { q('UPDATE biz SET invite_message = ? WHERE code = ?').run(String(req.body?.inviteMessage || '').slice(0, 300), req.params.code); res.json({ ok: true }); });

  api.post('/jobs/:code/roster', guard('hire'), async (req, res) => {
    const { citizenId, role } = req.body || {};
    if (!userRow(citizenId)) return res.status(404).json({ error: 'No such player.' });
    const r = roleOf(req.params.code, role);
    if (!r || r.owner) return res.status(400).json({ error: 'Invalid role.' });
    if (!within(req.role, r)) return res.status(403).json({ error: "You can't assign a role with more permissions than yours." });
    if (q('SELECT 1 FROM biz_staff WHERE code = ? AND citizen_id = ?').get(req.params.code, citizenId)) return res.status(409).json({ error: 'Already on staff.' });
    if (!(await bridge(res, req.params.code, 'hire', { citizenId, role }))) return;
    q('INSERT OR REPLACE INTO biz_staff (code,citizen_id,role) VALUES (?,?,?)').run(req.params.code, citizenId, role);
    addNotification(citizenId, { appId: 'jobs', title: 'New job', body: `You were hired at ${bizOf(req.params.code).name} as ${role}` });
    res.json({ ok: true });
  });
  api.patch('/jobs/:code/roster/:cid', guard('hire'), async (req, res) => {
    const r = roleOf(req.params.code, req.body?.role); const tgt = q('SELECT * FROM biz_staff WHERE code = ? AND citizen_id = ?').get(req.params.code, req.params.cid);
    if (!r || r.owner || !tgt) return res.status(400).json({ error: 'Invalid role or employee.' });
    if (!within(req.role, r)) return res.status(403).json({ error: "You can't assign a role with more permissions than yours." });
    if (roleOf(req.params.code, tgt.role)?.owner) return res.status(403).json({ error: "You can't change the owner." });
    if (!(await bridge(res, req.params.code, 'grade', { citizenId: tgt.citizen_id, role: r.name }))) return;
    q('UPDATE biz_staff SET role = ? WHERE code = ? AND citizen_id = ?').run(r.name, req.params.code, tgt.citizen_id);
    res.json({ ok: true });
  });
  api.delete('/jobs/:code/roster/:cid', guard('hire'), async (req, res) => {
    const tgt = q('SELECT * FROM biz_staff WHERE code = ? AND citizen_id = ?').get(req.params.code, req.params.cid);
    if (!tgt) return res.status(404).json({ error: 'not found' });
    if (roleOf(req.params.code, tgt.role)?.owner) return res.status(403).json({ error: "You can't fire the owner." });
    if (!(await bridge(res, req.params.code, 'fire', { citizenId: tgt.citizen_id }))) return;
    q('DELETE FROM biz_staff WHERE code = ? AND citizen_id = ?').run(req.params.code, tgt.citizen_id);
    res.json({ ok: true });
  });
  const roleBody = (b) => ({ name: String(b.name || '').trim().slice(0, 40), ...Object.fromEntries(FLAGS.map((f) => [f, b[f] ? 1 : 0])), paycheck: Math.max(0, Math.round(Number(b.paycheck) || 0)), owner: 0 });
  api.post('/jobs/:code/roles', guard('roles'), async (req, res) => {
    const b = roleBody(req.body || {}); if (!b.name) return res.status(400).json({ error: 'Name required.' });
    if (roleOf(req.params.code, b.name)) return res.status(409).json({ error: 'A role with that name already exists.' });
    if (!within(req.role, b)) return res.status(403).json({ error: "You can't give a role permissions you don't have." });
    // qrim-jobs job: the game server saves the new grade and pushes the result back to us (/internal/jobs/sync)
    if (isManaged(req.params.code)) { if (!(await bridge(res, req.params.code, 'role/create', b))) return; return res.json({ ok: true }); }
    q('INSERT INTO biz_roles (code,name,garage,stash,bank,actions,doors,hire,roles,paycheck,owner) VALUES (?,?,?,?,?,?,?,?,?,?,0)').run(req.params.code, b.name, b.garage, b.stash, b.bank, b.actions, b.doors, b.hire, b.roles, b.paycheck);
    res.json({ ok: true });
  });
  api.patch('/jobs/:code/roles/:name', guard('roles'), async (req, res) => {
    const old = roleOf(req.params.code, req.params.name); if (!old || old.owner) return res.status(400).json({ error: 'Cannot edit this role.' });
    const b = roleBody(req.body || {}); if (!b.name) return res.status(400).json({ error: 'Name required.' });
    if (b.name !== old.name && roleOf(req.params.code, b.name)) return res.status(409).json({ error: 'A role with that name already exists.' });
    if (!within(req.role, b) || !within(req.role, old)) return res.status(403).json({ error: "You can't give a role permissions you don't have." });
    if (isManaged(req.params.code)) {
      if (!(await bridge(res, req.params.code, 'role/update', { role: old.name, ...b }))) return;
      if (b.name !== old.name) q("UPDATE biz_invites SET role = ? WHERE code = ? AND role = ? AND status = 'pending'").run(b.name, req.params.code, old.name);
      return res.json({ ok: true });
    }
    q('UPDATE biz_roles SET name=?,garage=?,stash=?,bank=?,actions=?,doors=?,hire=?,roles=?,paycheck=? WHERE code=? AND name=?').run(b.name, b.garage, b.stash, b.bank, b.actions, b.doors, b.hire, b.roles, b.paycheck, req.params.code, old.name);
    if (b.name !== old.name) {
      q('UPDATE biz_staff SET role = ? WHERE code = ? AND role = ?').run(b.name, req.params.code, old.name);
      q("UPDATE biz_invites SET role = ? WHERE code = ? AND role = ? AND status = 'pending'").run(b.name, req.params.code, old.name);
    }
    res.json({ ok: true });
  });
  api.delete('/jobs/:code/roles/:name', guard('roles'), async (req, res) => {
    const old = roleOf(req.params.code, req.params.name); if (!old || old.owner) return res.status(400).json({ error: 'Cannot delete this role.' });
    if (q('SELECT 1 FROM biz_staff WHERE code = ? AND role = ?').get(req.params.code, old.name)) return res.status(409).json({ error: 'Reassign everyone with this role first.' });
    if (isManaged(req.params.code)) { if (!(await bridge(res, req.params.code, 'role/delete', { role: old.name }))) return; return res.json({ ok: true }); }
    q('DELETE FROM biz_roles WHERE code = ? AND name = ?').run(req.params.code, old.name);
    res.json({ ok: true });
  });

  // invites
  api.post('/jobs/:code/invites', guard('hire'), (req, res) => {
    const { citizenId, role, message } = req.body || {};
    const r = roleOf(req.params.code, role);
    if (!userRow(citizenId) || !r || r.owner) return res.status(400).json({ error: 'Invalid invite.' });
    if (!within(req.role, r)) return res.status(403).json({ error: "You can't invite someone to a role with more permissions than yours." });
    if (q('SELECT 1 FROM biz_staff WHERE code = ? AND citizen_id = ?').get(req.params.code, citizenId)) return res.status(409).json({ error: 'Already on staff.' });
    q("UPDATE biz_invites SET status = 'rejected' WHERE code = ? AND citizen_id = ? AND status = 'pending'").run(req.params.code, citizenId);
    const ins = q('INSERT INTO biz_invites (code,citizen_id,role,message,created_at) VALUES (?,?,?,?,?)').run(req.params.code, citizenId, role, String(message || '').slice(0, 300), Date.now());
    // targetId = invite id, so tapping the notification opens that invite in the Jobs app
    addNotification(citizenId, { appId: 'jobs', title: 'Job invitation', body: `${bizOf(req.params.code).name} invited you as ${role}`, targetId: String(ins.lastInsertRowid) });
    res.json({ ok: true });
  });
  api.get('/jobs/invites/me', (req, res) => {
    const rows = q("SELECT i.*, b.name bname FROM biz_invites i JOIN biz b ON b.code = i.code WHERE i.citizen_id = ? AND i.status = 'pending' ORDER BY i.id DESC").all(req.cid);
    res.json({ invites: rows.map((i) => ({ id: String(i.id), code: i.code, businessName: i.bname, role: i.role, message: i.message || '', status: i.status, createdAt: i.created_at })) });
  });
  const myInvite = (req) => q("SELECT * FROM biz_invites WHERE id = ? AND citizen_id = ? AND status = 'pending'").get(Number(req.params.id), req.cid);
  api.post('/jobs/invites/:id/accept', async (req, res) => {
    const i = myInvite(req); if (!i) return res.status(404).json({ error: 'Invite no longer exists.' });
    if (!roleOf(i.code, i.role)) return res.status(409).json({ error: 'That role no longer exists.' });
    if (!(await bridge(res, i.code, 'hire', { citizenId: req.cid, role: i.role }))) return;
    q('INSERT INTO biz_staff (code,citizen_id,role) VALUES (?,?,?) ON CONFLICT(code,citizen_id) DO UPDATE SET role = excluded.role').run(i.code, req.cid, i.role);
    q("UPDATE biz_invites SET status = 'accepted' WHERE id = ?").run(i.id);
    res.json({ ok: true });
  });
  api.post('/jobs/invites/:id/reject', (req, res) => { const i = myInvite(req); if (i) q("UPDATE biz_invites SET status = 'rejected' WHERE id = ?").run(i.id); res.json({ ok: true }); });

  // ---- server-side management (FiveM export / command) ----
  app.post('/internal/jobs/business', internalAuth, (req, res) => {   // { code, businessName, ownerCitizenId, roles?: [{name,garage,...,paycheck}] }
    const b = req.body || {}; if (!b.code || !b.businessName) return res.status(400).json({ error: 'code and businessName required' });
    q('INSERT INTO biz (code,name) VALUES (?,?) ON CONFLICT(code) DO UPDATE SET name = excluded.name').run(b.code, b.businessName);
    q('INSERT OR REPLACE INTO biz_roles (code,name,garage,stash,bank,actions,doors,hire,roles,paycheck,owner) VALUES (?,?,1,1,1,1,1,1,1,0,1)').run(b.code, 'Owner');
    for (const r of Array.isArray(b.roles) ? b.roles : []) { const x = roleBody(r); if (x.name) q('INSERT OR REPLACE INTO biz_roles (code,name,garage,stash,bank,actions,doors,hire,roles,paycheck,owner) VALUES (?,?,?,?,?,?,?,?,?,?,0)').run(b.code, x.name, x.garage, x.stash, x.bank, x.actions, x.doors, x.hire, x.roles, x.paycheck); }
    if (b.ownerCitizenId) q("INSERT OR REPLACE INTO biz_staff (code,citizen_id,role) VALUES (?,?,'Owner')").run(b.code, b.ownerCitizenId);
    ctx.fivem('/jobs/changed', {});
    ctx.syncYBusinesses?.();
    res.json({ ok: true });
  });
  // Mirrors a qrim-jobs job (sent by the smartphone resource): grades -> roles, holders -> staff, active -> on duty.
  // { code, businessName, roles: [{name,paycheck,garage,stash,bank,actions,doors,hire}], staff: [{citizenId,role,onDuty,name?}] }
  app.post('/internal/jobs/sync', internalAuth, (req, res) => {
    const b = req.body || {};
    if (!b.code || !b.businessName) return res.status(400).json({ error: 'code and businessName required' });
    const roles = Array.isArray(b.roles) ? b.roles : [], staff = Array.isArray(b.staff) ? b.staff : [];
    db.transaction(() => {
      q('INSERT INTO biz (code,name,managed) VALUES (?,?,1) ON CONFLICT(code) DO UPDATE SET name = excluded.name, managed = 1').run(b.code, String(b.businessName));
      q('DELETE FROM biz_roles WHERE code = ?').run(b.code);
      for (const r of roles) {
        const x = roleBody(r);
        if (x.name) q('INSERT OR REPLACE INTO biz_roles (code,name,garage,stash,bank,actions,doors,hire,roles,paycheck,owner) VALUES (?,?,?,?,?,?,?,?,?,?,0)').run(b.code, x.name, x.garage, x.stash, x.bank, x.actions, x.doors, x.hire, x.roles, x.paycheck);
      }
      const keep = new Set();
      for (const s of staff) {
        if (!s || !s.citizenId || !s.role) continue;
        keep.add(String(s.citizenId));
        if (s.name) q('INSERT INTO users (citizen_id, name) VALUES (?, ?) ON CONFLICT(citizen_id) DO UPDATE SET name = COALESCE(users.name, excluded.name)').run(s.citizenId, String(s.name));
        q('INSERT INTO biz_staff (code,citizen_id,role,on_duty) VALUES (?,?,?,?) ON CONFLICT(code,citizen_id) DO UPDATE SET role = excluded.role, on_duty = excluded.on_duty').run(b.code, s.citizenId, String(s.role), s.onDuty ? 1 : 0);
      }
      for (const s of q('SELECT citizen_id FROM biz_staff WHERE code = ?').all(b.code)) {
        if (!keep.has(s.citizen_id)) q('DELETE FROM biz_staff WHERE code = ? AND citizen_id = ?').run(b.code, s.citizen_id);
      }
    })();
    ctx.fivem('/jobs/changed', {});   // business bank access may have changed
    ctx.syncYBusinesses?.();          // Y business account + its managers follow the roster
    res.json({ ok: true });
  });
  app.post('/internal/jobs/duty', internalAuth, (req, res) => { q('UPDATE biz_staff SET on_duty = ? WHERE code = ? AND citizen_id = ?').run(req.body?.onDuty ? 1 : 0, req.body?.code, req.body?.citizenId); res.json({ ok: true }); });
};