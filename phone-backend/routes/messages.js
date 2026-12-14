'use strict';
// Messages app extras: group management (rename, avatar, members, host, moderators, leave), reactions, pinned
// messages, reporting and the in-phone staff console (scope "messages").
module.exports = function (ctx) {
  const { api, q, db, push, userRow, nowIso, addNotification, membersOf } = ctx;

  const threadRow = (id) => q('SELECT * FROM threads WHERE id = ?').get(Number(id));
  const isMember = (tid, cid) => !!q('SELECT 1 FROM thread_members WHERE thread_id = ? AND citizen_id = ?').get(tid, cid);
  const host = (t) => t.creator_cid || membersOf(t.id)[0];
  const isHost = (t, cid) => host(t) === cid;
  const isMod = (t, cid) => isHost(t, cid) || !!q('SELECT 1 FROM thread_members WHERE thread_id = ? AND citizen_id = ? AND moderator = 1').get(t.id, cid);

  // threadOut/messageOut live in server.js; reload them through a tiny request-free helper
  const out = (tid, viewer) => ctx.threadOut(tid, viewer);

  function broadcastUpdate(tid, membersChanged) {
    for (const c of membersOf(tid)) push('messages', c, { type: 'thread.update', payload: out(tid, c), membersChanged: !!membersChanged });
  }
  function systemNote(tid, cid, text) {      // visible "X added Y" style line
    const id = q('INSERT INTO messages (thread_id, sender_cid, text, attachments, created_at) VALUES (?, ?, ?, ?, ?)').run(tid, cid, text, '[]', nowIso()).lastInsertRowid;
    const row = q('SELECT * FROM messages WHERE id = ?').get(id);
    for (const c of membersOf(tid)) push('messages', c, { type: 'message.new', payload: ctx.messageOut(row, c) });
  }
  const groupGuard = (req, res) => {
    const t = threadRow(req.params.id);
    if (!t || !isMember(t.id, req.cid)) { res.status(404).json({ error: 'not found' }); return null; }
    if (!t.is_group) { res.status(400).json({ error: 'not a group' }); return null; }
    return t;
  };

  // ---------- group management ----------
  api.patch('/messages/threads/:id', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    const name = String(req.body?.groupName ?? '').trim().slice(0, 60);
    q('UPDATE threads SET group_name = ? WHERE id = ?').run(name || null, t.id);
    broadcastUpdate(t.id, false);
    res.json({ thread: out(t.id, req.cid) });
  });

  api.patch('/messages/threads/:id/avatar', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    const url = String(req.body?.avatarUrl ?? '');
    if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'bad url' });
    q('UPDATE threads SET group_avatar = ? WHERE id = ?').run(url || null, t.id);
    broadcastUpdate(t.id, false);
    res.json({ thread: out(t.id, req.cid) });
  });

  api.post('/messages/threads/:id/participants', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    if (!isMod(t, req.cid)) return res.status(403).json({ error: 'Only the host or a moderator can add people.' });
    const ids = [...new Set((Array.isArray(req.body?.citizenIds) ? req.body.citizenIds : []).map(String))].filter((c) => userRow(c) && !isMember(t.id, c)).slice(0, 20);
    const ins = q('INSERT OR IGNORE INTO thread_members (thread_id, citizen_id, last_read_id) VALUES (?, ?, ?)');
    const lastId = q('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE thread_id = ?').get(t.id).m;
    for (const c of ids) { ins.run(t.id, c, lastId); push('messages', c, { type: 'thread.new', payload: out(t.id, c) }); }
    if (ids.length) {
      systemNote(t.id, req.cid, `${userRow(req.cid)?.name || 'Someone'} added ${ids.map((c) => userRow(c)?.name || 'a member').join(', ')}.`);
      broadcastUpdate(t.id, true);
    }
    res.json({ thread: out(t.id, req.cid) });
  });

  api.delete('/messages/threads/:id/participants/:cid', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    const target = String(req.params.cid);
    if (!isMember(t.id, target)) return res.status(404).json({ error: 'not a member' });
    if (target !== req.cid) {
      if (!isMod(t, req.cid)) return res.status(403).json({ error: 'Only the host or a moderator can remove people.' });
      if (isHost(t, target)) return res.status(403).json({ error: 'The host cannot be removed.' });
    }
    removeMember(t, target);
    res.json({ ok: true });
  });

  function removeMember(t, cid) {
    const wasHost = isHost(t, cid);
    q('DELETE FROM thread_members WHERE thread_id = ? AND citizen_id = ?').run(t.id, cid);
    push('messages', cid, { type: 'thread.removed', payload: { threadId: t.id } });
    const left = membersOf(t.id);
    if (!left.length) {                               // empty group: remove everything
      q('DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)').run(t.id);
      q('DELETE FROM messages WHERE thread_id = ?').run(t.id); q('DELETE FROM message_pins WHERE thread_id = ?').run(t.id);
      q('DELETE FROM threads WHERE id = ?').run(t.id);
      return;
    }
    if (wasHost) q('UPDATE threads SET creator_cid = ? WHERE id = ?').run(left[0], t.id);
    broadcastUpdate(t.id, true);
  }

  // leaving a group (the UI posts a "has left" note first, then DELETEs the thread)
  api.delete('/messages/threads/:id', (req, res) => {
    const tid = Number(req.params.id), t = threadRow(tid);
    if (!t || !isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    if (t.is_group) removeMember(t, req.cid);
    else q('UPDATE thread_members SET hidden = 1 WHERE thread_id = ? AND citizen_id = ?').run(tid, req.cid);
    res.json({ ok: true });
  });

  api.patch('/messages/threads/:id/host', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    if (!isHost(t, req.cid)) return res.status(403).json({ error: 'Only the host can transfer hosting.' });
    const to = String(req.body?.citizenId || '');
    if (!isMember(t.id, to)) return res.status(400).json({ error: 'not a member' });
    q('UPDATE threads SET creator_cid = ? WHERE id = ?').run(to, t.id);
    q('UPDATE thread_members SET moderator = 0 WHERE thread_id = ? AND citizen_id = ?').run(t.id, to);
    broadcastUpdate(t.id, false);
    res.json({ thread: out(t.id, req.cid) });
  });

  api.patch('/messages/threads/:id/participants/:cid/moderator', (req, res) => {
    const t = groupGuard(req, res); if (!t) return;
    if (!isHost(t, req.cid)) return res.status(403).json({ error: 'Only the host can change moderators.' });
    const target = String(req.params.cid);
    if (!isMember(t.id, target) || isHost(t, target)) return res.status(400).json({ error: 'bad target' });
    q('UPDATE thread_members SET moderator = ? WHERE thread_id = ? AND citizen_id = ?').run(req.body?.moderator ? 1 : 0, t.id, target);
    broadcastUpdate(t.id, false);
    res.json({ thread: out(t.id, req.cid) });
  });

  // ---------- reactions ----------
  const msgIn = (req) => q('SELECT * FROM messages WHERE id = ? AND thread_id = ? AND deleted_at IS NULL').get(Number(req.params.mid), Number(req.params.id));
  function reactionPush(tid, mid) {
    const reactions = ctx.reactionsOf(mid);
    for (const c of membersOf(tid)) push('messages', c, { type: 'message.reaction', payload: { threadId: tid, messageId: mid, reactions } });
    return reactions;
  }
  api.put('/messages/threads/:id/messages/:mid/reaction', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    const m = msgIn(req); if (!m) return res.status(404).json({ error: 'message not found' });
    const emoji = String(req.body?.emoji || '').slice(0, 16);
    if (!emoji) return res.status(400).json({ error: 'emoji required' });
    q('INSERT OR REPLACE INTO message_reactions (message_id, citizen_id, emoji) VALUES (?, ?, ?)').run(m.id, req.cid, emoji);
    res.json({ reactions: reactionPush(tid, m.id) });
  });
  api.delete('/messages/threads/:id/messages/:mid/reaction', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    const m = msgIn(req); if (!m) return res.status(404).json({ error: 'message not found' });
    q('DELETE FROM message_reactions WHERE message_id = ? AND citizen_id = ?').run(m.id, req.cid);
    res.json({ reactions: reactionPush(tid, m.id) });
  });

  // ---------- pins ----------
  const pinsOf = (tid, viewer) => q(`SELECT m.* FROM message_pins p JOIN messages m ON m.id = p.message_id WHERE p.thread_id = ? AND m.deleted_at IS NULL ORDER BY p.at DESC`).all(tid).map((r) => ctx.messageOut(r, viewer));
  function pinsPush(tid) {
    const ids = pinsOf(tid, undefined).map((m) => m.id);
    for (const c of membersOf(tid)) push('messages', c, { type: 'message.pins', payload: { threadId: tid, messageIds: ids } });
  }
  api.get('/messages/threads/:id/pins', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    res.json({ pins: pinsOf(tid, req.cid) });
  });
  api.put('/messages/threads/:id/messages/:mid/pin', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    const m = msgIn(req); if (!m) return res.status(404).json({ error: 'message not found' });
    const t = threadRow(tid);
    if (t.is_group && !isMod(t, req.cid)) return res.status(403).json({ error: 'Only the host or a moderator can pin in a group.' });
    if (q('SELECT COUNT(*) n FROM message_pins WHERE thread_id = ?').get(tid).n >= 3 && !q('SELECT 1 FROM message_pins WHERE thread_id = ? AND message_id = ?').get(tid, m.id))
      return res.status(409).json({ error: 'You can pin up to 3 messages.' });
    q('INSERT OR IGNORE INTO message_pins (thread_id, message_id, pinned_by, at) VALUES (?, ?, ?, ?)').run(tid, m.id, req.cid, nowIso());
    pinsPush(tid);
    res.json({ pins: pinsOf(tid, req.cid) });
  });
  api.delete('/messages/threads/:id/messages/:mid/pin', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    const t = threadRow(tid);
    if (t.is_group && !isMod(t, req.cid)) return res.status(403).json({ error: 'Only the host or a moderator can unpin in a group.' });
    q('DELETE FROM message_pins WHERE thread_id = ? AND message_id = ?').run(tid, Number(req.params.mid));
    pinsPush(tid);
    res.json({ pins: pinsOf(tid, req.cid) });
  });

  // ---------- reporting ----------
  api.post('/messages/threads/:id/report', (req, res) => {
    const tid = Number(req.params.id);
    if (!isMember(tid, req.cid)) return res.status(404).json({ error: 'not found' });
    q('INSERT INTO message_reports (thread_id, reporter_cid, reason, reported_at) VALUES (?, ?, ?, ?)').run(tid, req.cid, String(req.body?.reason || 'Reported').slice(0, 300), nowIso());
    res.json({ ok: true });
  });

  // ---------- staff console ----------
  const need = (req, res, next) => (ctx.isAdmin(req.cid, 'messages') ? next() : res.status(403).json({ error: 'staff only' }));
  const adminMsg = (r) => ({ id: r.id, threadId: r.thread_id, senderName: userRow(r.sender_cid)?.name || r.sender_cid, text: r.deleted_at ? '' : r.text, createdAt: r.created_at, deletedAt: r.deleted_at || undefined });

  api.get('/messages/admin/threads', need, (req, res) => {
    const rows = q('SELECT * FROM threads ORDER BY id DESC LIMIT 500').all();
    res.json({
      threads: rows.map((t) => {
        const last = q('SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(t.id);
        return {
          id: t.id, isGroup: !!t.is_group, groupName: t.group_name || undefined, createdAt: t.created_at,
          participants: membersOf(t.id).map((c) => ({ name: userRow(c)?.name || c })),
          messageCount: q('SELECT COUNT(*) n FROM messages WHERE thread_id = ?').get(t.id).n,
          lastMessage: last ? adminMsg(last) : undefined,
        };
      }),
    });
  });
  api.get('/messages/admin/threads/:id/messages', need, (req, res) => {
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER, limit = 100;
    const rows = q('SELECT * FROM messages WHERE thread_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(Number(req.params.id), before, limit + 1);
    res.json({ messages: rows.slice(0, limit).reverse().map(adminMsg), hasMore: rows.length > limit });
  });
  api.delete('/messages/admin/threads/:id', need, (req, res) => {
    const t = threadRow(req.params.id); if (!t) return res.status(404).json({ error: 'not found' });
    const members = membersOf(t.id);
    q('DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)').run(t.id);
    q('DELETE FROM message_pins WHERE thread_id = ?').run(t.id);
    q('DELETE FROM messages WHERE thread_id = ?').run(t.id);
    q('DELETE FROM thread_members WHERE thread_id = ?').run(t.id);
    q('DELETE FROM threads WHERE id = ?').run(t.id);
    for (const c of members) push('messages', c, { type: 'thread.removed', payload: { threadId: t.id } });
    res.json({ ok: true });
  });
  const reportOut = (r) => ({ id: r.id, threadId: r.thread_id, reason: r.reason || '', reporterName: userRow(r.reporter_cid)?.name || undefined, reportedAt: r.reported_at, status: r.status, reviewedAt: r.reviewed_at || undefined, reviewedBy: r.reviewed_by || undefined, note: r.note || undefined });
  api.get('/messages/admin/reports', need, (req, res) => {
    const where = ['1=1'], p = [];
    if (req.query.status === 'pending') where.push("status = 'pending'");
    else if (req.query.status === 'reviewed') where.push("status != 'pending'");
    if (req.query.q) { where.push('(lower(reason) LIKE ? OR lower(note) LIKE ?)'); const l = `%${String(req.query.q).toLowerCase()}%`; p.push(l, l); }
    const total = q(`SELECT COUNT(*) n FROM message_reports WHERE ${where.join(' AND ')}`).get(...p).n;
    const rows = q(`SELECT * FROM message_reports WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...p, Math.min(Number(req.query.limit) || 50, 200), Number(req.query.offset) || 0);
    res.json({ reports: rows.map(reportOut), total });
  });
  for (const [action, status] of [['action', 'actioned'], ['dismiss', 'dismissed']]) {
    api.post(`/messages/admin/reports/:id/${action}`, need, (req, res) => {
      const r = q('SELECT * FROM message_reports WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
      q('UPDATE message_reports SET status = ?, reviewed_at = ?, reviewed_by = ?, note = ? WHERE id = ?').run(status, nowIso(), String(req.body?.reviewedBy || userRow(req.cid)?.name || req.cid), req.body?.note || null, r.id);
      res.json({ report: reportOut(q('SELECT * FROM message_reports WHERE id = ?').get(r.id)) });
    });
  }
};
