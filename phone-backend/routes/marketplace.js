'use strict';
// Marketplace: listings, hold/confirm flow, buyer<->seller chat (+ /ws/marketplace-chat), moderation.
// Payment is settled in person between the players (the app only tracks the deal status), like the UI expects.
module.exports = function (ctx) {
  const { api, q, db, push, userRow, nowIso, addNotification, isAdmin, registerChannel } = ctx;
  db.exec(`
  CREATE TABLE IF NOT EXISTS mkt_listings (id INTEGER PRIMARY KEY AUTOINCREMENT, seller TEXT NOT NULL, title TEXT NOT NULL, description TEXT, price REAL NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, category TEXT NOT NULL, location TEXT, photos TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', buyer TEXT, created_at TEXT NOT NULL, requested_at TEXT, sold_at TEXT, removed_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_mkt_status ON mkt_listings(status, id);
  CREATE TABLE IF NOT EXISTS mkt_threads (id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER NOT NULL, buyer TEXT NOT NULL, seller_unread INTEGER NOT NULL DEFAULT 0, buyer_unread INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, UNIQUE (listing_id, buyer));
  CREATE TABLE IF NOT EXISTS mkt_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_mkt_msg ON mkt_messages(thread_id, id);
  CREATE TABLE IF NOT EXISTS mkt_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, listing_id INTEGER NOT NULL, reporter TEXT NOT NULL, reason TEXT, reported_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reviewed_at TEXT, reviewed_by TEXT, note TEXT);
  `);
  const nameOf = (cid) => userRow(cid)?.name || 'Unknown';
  const lst = (id) => q('SELECT * FROM mkt_listings WHERE id = ?').get(Number(id));
  const lOut = (r) => ({ id: r.id, title: r.title, description: r.description || '', price: r.price, quantity: r.quantity, category: r.category, sellerCitizenId: r.seller, sellerName: nameOf(r.seller), location: r.location || '', photos: JSON.parse(r.photos), status: r.status, createdAt: r.created_at, requestedAt: r.requested_at || undefined, soldAt: r.sold_at || undefined, buyerCitizenId: r.buyer || undefined, buyerName: r.buyer ? nameOf(r.buyer) : undefined });
  const BAN = /\b(gun|pistol|rifle|shotgun|firearm|weapon|ammo|ammunition|grenade|vehicle|car|truck|motorcycle|motorbike|bike|boat|helicopter|aircraft|plane|house|apartment|property|condo|garage|deed)\b/i;

  api.get('/marketplace/listings', (req, res) => res.json({ listings: q("SELECT * FROM mkt_listings WHERE status = 'active' AND seller != ? ORDER BY id DESC LIMIT 300").all(req.cid).map(lOut) }));
  api.get('/marketplace/listings/mine', (req, res) => res.json({ listings: q('SELECT * FROM mkt_listings WHERE seller = ? ORDER BY id DESC LIMIT 200').all(req.cid).map(lOut) }));
  api.get('/marketplace/listings/holds', (req, res) => res.json({ listings: q('SELECT * FROM mkt_listings WHERE buyer = ? ORDER BY id DESC LIMIT 100').all(req.cid).map(lOut) }));
  api.post('/marketplace/listings', (req, res) => {
    const b = req.body || {}, title = String(b.title || '').trim().slice(0, 80), desc = String(b.description || '').trim().slice(0, 600);
    const price = Math.round(Number(b.price) * 100) / 100, qty = Math.floor(Number(b.quantity) || 1);
    if (!title || !(price > 0) || qty < 1 || !b.category) return res.status(400).json({ error: 'Invalid listing.' });
    if (BAN.test(title) || BAN.test(desc)) return res.status(400).json({ error: "Properties, vehicles, and weapons can't be listed on Marketplace." });
    if (q("SELECT COUNT(*) n FROM mkt_listings WHERE seller = ? AND status IN ('active','pending')").get(req.cid).n >= 15) return res.status(409).json({ error: 'You have too many active listings.' });
    const photos = (Array.isArray(b.photos) ? b.photos : []).filter((p) => typeof p === 'string').slice(0, 3);
    const id = q('INSERT INTO mkt_listings (seller,title,description,price,quantity,category,location,photos,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(req.cid, title, desc, price, qty, String(b.category), String(b.location || '').slice(0, 60), JSON.stringify(photos), nowIso()).lastInsertRowid;
    res.json({ listing: lOut(lst(id)) });
  });
  api.delete('/marketplace/listings/:id', (req, res) => {
    const l = lst(req.params.id); if (!l || l.seller !== req.cid) return res.status(404).json({ error: 'not found' });
    if (l.status !== 'active') return res.status(409).json({ error: 'Only active listings can be cancelled.' });
    q("UPDATE mkt_listings SET status = 'cancelled' WHERE id = ?").run(l.id); res.json({ ok: true });
  });
  api.post('/marketplace/listings/:id/request', (req, res) => {
    const l = lst(req.params.id); if (!l) return res.status(404).json({ error: 'not found' });
    if (l.seller === req.cid) return res.status(400).json({ error: "You can't buy your own listing." });
    const r = q("UPDATE mkt_listings SET status = 'pending', buyer = ?, requested_at = ? WHERE id = ? AND status = 'active'").run(req.cid, nowIso(), l.id);
    if (!r.changes) return res.status(409).json({ error: 'This listing is no longer available.' });
    addNotification(l.seller, { appId: 'marketplace', title: 'Item on hold', body: `${nameOf(req.cid)} wants "${l.title}"` });
    broadcastThreads(l.id);
    res.json({ listing: lOut(lst(l.id)) });
  });
  const reset = (id) => q("UPDATE mkt_listings SET status = 'active', buyer = NULL, requested_at = NULL WHERE id = ?").run(id);
  api.post('/marketplace/listings/:id/cancel-request', (req, res) => {
    const l = lst(req.params.id); if (!l || l.buyer !== req.cid || l.status !== 'pending') return res.status(404).json({ error: 'not found' });
    reset(l.id); broadcastThreads(l.id); res.json({ ok: true });
  });
  api.post('/marketplace/listings/:id/decline', (req, res) => {
    const l = lst(req.params.id); if (!l || l.seller !== req.cid || l.status !== 'pending') return res.status(404).json({ error: 'not found' });
    addNotification(l.buyer, { appId: 'marketplace', title: 'Hold declined', body: l.title });
    reset(l.id); broadcastThreads(l.id); res.json({ ok: true });
  });
  api.post('/marketplace/listings/:id/confirm', (req, res) => {
    const l = lst(req.params.id); if (!l || l.buyer !== req.cid || l.status !== 'pending') return res.status(404).json({ error: 'not found' });
    q("UPDATE mkt_listings SET status = 'sold', sold_at = ? WHERE id = ?").run(nowIso(), l.id);
    addNotification(l.seller, { appId: 'marketplace', title: 'Item sold', body: `${nameOf(req.cid)} confirmed receiving "${l.title}"` });
    broadcastThreads(l.id); res.json({ ok: true });
  });
  api.post('/marketplace/listings/:id/report', (req, res) => {
    if (!lst(req.params.id)) return res.status(404).json({ error: 'not found' });
    q('INSERT INTO mkt_reports (listing_id,reporter,reason,reported_at) VALUES (?,?,?,?)').run(Number(req.params.id), req.cid, String(req.body?.reason || '').slice(0, 200), nowIso()); res.json({ ok: true });
  });

  // ---- chat ----
  const tOut = (t, viewer) => { const l = lst(t.listing_id); return { id: t.id, listingId: t.listing_id, listingTitle: l.title, listingStatus: l.status, listingPrice: l.price, sellerCitizenId: l.seller, sellerName: nameOf(l.seller), buyerCitizenId: t.buyer, buyerName: nameOf(t.buyer), unreadCount: viewer === t.buyer ? t.buyer_unread : t.seller_unread, updatedAt: t.updated_at }; };
  const mOut = (m) => ({ id: m.id, threadId: m.thread_id, senderCitizenId: m.sender, kind: m.kind, body: m.body, createdAt: m.created_at });
  const thr = (id) => q('SELECT * FROM mkt_threads WHERE id = ?').get(Number(id));
  const mine = (t, cid) => t && (t.buyer === cid || lst(t.listing_id)?.seller === cid);
  function broadcastThreads(listingId) { for (const t of q('SELECT * FROM mkt_threads WHERE listing_id = ?').all(listingId)) for (const c of [t.buyer, lst(listingId).seller]) push('marketplace-chat', c, { type: 'marketplacechat.thread.update', payload: tOut(t, c) }); }
  api.get('/marketplace/threads', (req, res) => {
    const rows = q('SELECT t.* FROM mkt_threads t JOIN mkt_listings l ON l.id = t.listing_id WHERE t.buyer = ? OR l.seller = ? ORDER BY t.updated_at DESC LIMIT 200').all(req.cid, req.cid);
    res.json({ threads: rows.map((t) => tOut(t, req.cid)) });
  });
  api.get('/marketplace/listings/:id/thread', (req, res) => {
    const l = lst(req.params.id); if (!l || l.seller === req.cid) return res.status(404).json({ error: 'not found' });
    let t = q('SELECT * FROM mkt_threads WHERE listing_id = ? AND buyer = ?').get(l.id, req.cid);
    if (!t) { const id = q('INSERT INTO mkt_threads (listing_id,buyer,updated_at) VALUES (?,?,?)').run(l.id, req.cid, nowIso()).lastInsertRowid; t = thr(id); push('marketplace-chat', l.seller, { type: 'marketplacechat.thread.new', payload: tOut(t, l.seller) }); }
    res.json({ thread: tOut(t, req.cid) });
  });
  api.get('/marketplace/listings/:id/threads', (req, res) => {
    const l = lst(req.params.id); if (!l || l.seller !== req.cid) return res.status(404).json({ error: 'not found' });
    res.json({ threads: q('SELECT * FROM mkt_threads WHERE listing_id = ? ORDER BY updated_at DESC').all(l.id).map((t) => tOut(t, req.cid)) });
  });
  api.get('/marketplace/threads/:id/messages', (req, res) => {
    const t = thr(req.params.id); if (!mine(t, req.cid)) return res.status(404).json({ error: 'not found' });
    res.json({ messages: q('SELECT * FROM mkt_messages WHERE thread_id = ? ORDER BY id').all(t.id).map(mOut) });
  });
  api.post('/marketplace/threads/:id/messages', (req, res) => {
    const t = thr(req.params.id); if (!mine(t, req.cid)) return res.status(404).json({ error: 'not found' });
    const kind = ['text', 'location', 'payment'].includes(req.body?.kind) ? req.body.kind : 'text';
    const body = String(req.body?.body || '').slice(0, 1000); if (!body.trim()) return res.status(400).json({ error: 'empty message' });
    const id = q('INSERT INTO mkt_messages (thread_id,sender,kind,body,created_at) VALUES (?,?,?,?,?)').run(t.id, req.cid, kind, body, nowIso()).lastInsertRowid;
    const l = lst(t.listing_id), other = req.cid === t.buyer ? l.seller : t.buyer;
    q(`UPDATE mkt_threads SET updated_at = ?, ${other === t.buyer ? 'buyer_unread' : 'seller_unread'} = ${other === t.buyer ? 'buyer_unread' : 'seller_unread'} + 1 WHERE id = ?`).run(nowIso(), t.id);
    const m = mOut(q('SELECT * FROM mkt_messages WHERE id = ?').get(id));
    push('marketplace-chat', other, { type: 'marketplacechat.message.new', payload: m });
    addNotification(other, { appId: 'marketplaceChat', targetId: String(t.id), title: l.title, body: kind === 'text' ? body : kind === 'location' ? 'Shared a location' : body });
    res.json({ message: m });
  });
  api.post('/marketplace/threads/:id/read', (req, res) => {
    const t = thr(req.params.id); if (mine(t, req.cid)) q(`UPDATE mkt_threads SET ${req.cid === t.buyer ? 'buyer_unread' : 'seller_unread'} = 0 WHERE id = ?`).run(t.id); res.json({ ok: true });
  });
  registerChannel('/ws/marketplace-chat', 'marketplace-chat');

  // ---- moderation (phone staff) ----
  const needMod = (req, res, next) => (ctx.isAdmin(req.cid, 'marketplace') ? next() : res.status(403).json({ error: 'moderators only' }));
  const A = '/marketplace/admin';
  api.get(`${A}/listings`, needMod, (req, res) => res.json({ listings: q('SELECT * FROM mkt_listings ORDER BY id DESC LIMIT 300').all().map((r) => ({ ...lOut(r), removedAt: r.removed_at || undefined, status: r.status === 'cancelled' ? 'cancelled' : r.status })) }));
  api.post(`${A}/listings/:id/remove`, needMod, (req, res) => {
    const l = lst(req.params.id); if (!l) return res.status(404).json({ error: 'not found' });
    if (l.status === 'pending') return res.status(409).json({ error: 'A buyer currently has a hold on this listing.' });
    q("UPDATE mkt_listings SET status = 'removed', removed_at = ? WHERE id = ?").run(nowIso(), l.id); res.json({ ok: true });
  });
  api.post(`${A}/listings/:id/reinstate`, needMod, (req, res) => { q("UPDATE mkt_listings SET status = 'active', removed_at = NULL WHERE id = ? AND status = 'removed'").run(Number(req.params.id)); res.json({ ok: true }); });
  const rOut = (r) => ({ id: r.id, listingId: r.listing_id, reason: r.reason || '', reporterName: nameOf(r.reporter), reportedAt: r.reported_at, status: r.status, reviewedAt: r.reviewed_at || undefined, reviewedBy: r.reviewed_by || undefined, note: r.note || undefined });
  api.get(`${A}/reports`, needMod, (req, res) => {
    const pend = req.query.status === 'pending';
    const rows = q(`SELECT * FROM mkt_reports WHERE status ${pend ? '=' : '!='} 'pending' ORDER BY id DESC`).all();
    const off = Number(req.query.offset) || 0, lim = Math.min(Number(req.query.limit) || 50, 200);
    res.json({ reports: rows.slice(off, off + lim).map(rOut), total: rows.length });
  });
  for (const [act, status] of [['remove', 'removed'], ['dismiss', 'dismissed']]) {
    api.post(`${A}/reports/:id/${act}`, needMod, (req, res) => {
      const r = q('SELECT * FROM mkt_reports WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
      q('UPDATE mkt_reports SET status = ?, reviewed_at = ?, reviewed_by = ?, note = ? WHERE id = ?').run(status, nowIso(), String(req.body?.reviewedBy || nameOf(req.cid)), req.body?.note || null, r.id);
      if (act === 'remove') q("UPDATE mkt_listings SET status = 'removed', removed_at = ? WHERE id = ? AND status != 'pending'").run(nowIso(), r.listing_id);
      res.json({ report: rOut(q('SELECT * FROM mkt_reports WHERE id = ?').get(r.id)) });
    });
  }
};