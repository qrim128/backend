'use strict';
// "Y" social network: accounts (personal + business with managers), posts, replies, quotes, reposts, likes, bookmarks,
// follows, blocks, stories, trends, search, notifications, reports and moderation.
module.exports = function (ctx) {
  const { api, q, db, userRow, nowIso, addNotification, isAdmin, multer, crypto, uploadDir, PUBLIC_URL, hubs, push, registerChannel } = ctx;
  db.exec(`
  CREATE TABLE IF NOT EXISTS y_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, handle TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', location TEXT, avatar TEXT, banner TEXT, avatar_color TEXT NOT NULL DEFAULT '#1d9bf0', verified INTEGER NOT NULL DEFAULT 0, is_business INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', recaps_public INTEGER NOT NULL DEFAULT 0, notif_enabled INTEGER NOT NULL DEFAULT 1, handle_changed_at TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_y_owner ON y_accounts(owner);
  CREATE TABLE IF NOT EXISTS y_managers (account_id INTEGER NOT NULL, citizen_id TEXT NOT NULL, PRIMARY KEY (account_id, citizen_id));
  CREATE TABLE IF NOT EXISTS y_follows (follower INTEGER NOT NULL, followee INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (follower, followee));
  CREATE TABLE IF NOT EXISTS y_blocks (blocker INTEGER NOT NULL, blocked INTEGER NOT NULL, PRIMARY KEY (blocker, blocked));
  CREATE TABLE IF NOT EXISTS y_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, author INTEGER NOT NULL, text TEXT NOT NULL DEFAULT '', parent_id INTEGER, quoted_id INTEGER, media TEXT NOT NULL DEFAULT '[]', video TEXT, embed_platform TEXT, embed_url TEXT, views INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, client_id TEXT);
  CREATE INDEX IF NOT EXISTS idx_y_posts_author ON y_posts(author, id);
  CREATE INDEX IF NOT EXISTS idx_y_posts_parent ON y_posts(parent_id);
  CREATE TABLE IF NOT EXISTS y_likes (account INTEGER NOT NULL, post INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (account, post));
  CREATE TABLE IF NOT EXISTS y_reposts (account INTEGER NOT NULL, post INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (account, post));
  CREATE TABLE IF NOT EXISTS y_bookmarks (account INTEGER NOT NULL, post INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (account, post));
  CREATE TABLE IF NOT EXISTS y_stories (id INTEGER PRIMARY KEY AUTOINCREMENT, author INTEGER NOT NULL, media TEXT NOT NULL, linked_post INTEGER, created_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS y_story_likes (account INTEGER NOT NULL, story INTEGER NOT NULL, PRIMARY KEY (account, story));
  CREATE TABLE IF NOT EXISTS y_story_views (account INTEGER NOT NULL, story INTEGER NOT NULL, PRIMARY KEY (account, story));
  CREATE TABLE IF NOT EXISTS y_notifs (id INTEGER PRIMARY KEY AUTOINCREMENT, account INTEGER NOT NULL, kind TEXT NOT NULL, actor INTEGER NOT NULL, post_id INTEGER, read INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_y_notifs ON y_notifs(account, id);
  CREATE TABLE IF NOT EXISTS y_trends (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, topic TEXT NOT NULL, post_count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS y_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter INTEGER NOT NULL, target_kind TEXT NOT NULL, post_id INTEGER, account_id INTEGER, reason TEXT, details TEXT, status TEXT NOT NULL DEFAULT 'pending', submitted_at TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT, note TEXT);
  CREATE TABLE IF NOT EXISTS y_mods (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'moderator', citizen_id TEXT, added_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS y_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT NOT NULL, target_kind TEXT, target_label TEXT, detail TEXT, created_at TEXT NOT NULL);
  `);

  const handleClean = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 15);

  // ---- Jobs businesses <-> Y business accounts ----
  // Every business of the Jobs app gets a Y business account, and the people whose role allows it become its managers, so they
  // can switch to it in the Y app. It follows hires, fires and role changes. Managers added by hand (Y admin panel) are left alone.
  // Who qualifies: Y_MANAGER_PERM in .env = one of garage|stash|bank|actions|doors|hire|roles (default hire; owners always qualify),
  // or "any" = everybody on the staff.
  try { db.exec('ALTER TABLE y_accounts ADD COLUMN biz_code TEXT'); } catch { /* column already there */ }
  try { db.exec('ALTER TABLE y_managers ADD COLUMN auto INTEGER NOT NULL DEFAULT 0'); } catch { /* column already there */ }
  const Y_MANAGER_PERM = String(process.env.Y_MANAGER_PERM || 'hire').trim().toLowerCase();
  const BIZ_PERMS = ['garage', 'stash', 'bank', 'actions', 'doors', 'hire', 'roles'];
  function syncYBusinesses() {
    try {
      db.transaction(() => {
        for (const b of q('SELECT code, name FROM biz').all()) {
          const staff = q('SELECT s.citizen_id cid, r.* FROM biz_staff s LEFT JOIN biz_roles r ON r.code = s.code AND r.name = s.role WHERE s.code = ?').all(b.code);
          const want = new Set(staff.filter((s) => Y_MANAGER_PERM === 'any' || s.owner || (BIZ_PERMS.includes(Y_MANAGER_PERM) && s[Y_MANAGER_PERM])).map((s) => s.cid));
          let a = q('SELECT * FROM y_accounts WHERE biz_code = ?').get(b.code);
          if (!a) {
            if (!want.size) continue;                      // created as soon as somebody qualifies
            const base = handleClean(b.code) || 'business';
            let handle = base, n = 1;
            while (q('SELECT 1 FROM y_accounts WHERE handle = ?').get(handle)) { n += 1; handle = base.slice(0, 15 - String(n).length) + n; }
            const id = q('INSERT INTO y_accounts (owner,handle,display_name,is_business,avatar_color,created_at,biz_code) VALUES (NULL,?,?,1,?,?,?)')
              .run(handle, String(b.name).trim().slice(0, 40) || handle, COLORS[Math.floor(Math.random() * COLORS.length)], nowIso(), b.code).lastInsertRowid;
            a = acc(id);
          }
          for (const cid of want) q('INSERT OR IGNORE INTO y_managers (account_id,citizen_id,auto) VALUES (?,?,1)').run(a.id, cid);
          for (const m of q('SELECT citizen_id FROM y_managers WHERE account_id = ? AND auto = 1').all(a.id)) {
            if (!want.has(m.citizen_id)) q('DELETE FROM y_managers WHERE account_id = ? AND citizen_id = ? AND auto = 1').run(a.id, m.citizen_id);
          }
        }
      })();
    } catch (e) { console.error('[y] business account sync failed:', e.message); }
  }
  ctx.syncYBusinesses = syncYBusinesses;
  const COLORS = ['#1d9bf0', '#f91880', '#7856ff', '#ff7a00', '#00ba7c', '#ffd400'];
  const acc = (id) => q('SELECT * FROM y_accounts WHERE id = ?').get(Number(id));
  syncYBusinesses();   // must run after COLORS and acc are declared (const, no hoisting)
  const isManager = (a, cid) => a && (a.owner === cid || !!q('SELECT 1 FROM y_managers WHERE account_id = ? AND citizen_id = ?').get(a.id, cid));
  const personal = (cid) => q('SELECT * FROM y_accounts WHERE owner = ? AND is_business = 0 ORDER BY id LIMIT 1').get(cid);
  const myAccounts = (cid) => q(`SELECT DISTINCT a.* FROM y_accounts a LEFT JOIN y_managers m ON m.account_id = a.id WHERE (a.owner = ? OR m.citizen_id = ?) AND a.status != 'banned' ORDER BY a.is_business, a.id`).all(cid, cid);
  function active(req) {                                   // the account the phone is acting as (?accountId=)
    const want = Number(req.query.accountId);
    if (Number.isFinite(want) && want > 0) { const a = acc(want); if (a && isManager(a, req.cid)) return a; return 'forbidden'; }
    return personal(req.cid);
  }
  const withAcc = (fn, { need = true } = {}) => (req, res) => {
    const a = active(req);
    if (a === 'forbidden') return res.status(403).json({ error: 'No access to that account.' });
    if (!a && need) return res.status(404).json({ error: 'Create an account first.' });
    if (a && a.status === 'banned') return res.status(403).json({ error: 'This account is banned.' });
    return fn(req, res, a);
  };
  const needLive = (a, res) => (a.status === 'suspended' ? (res.status(403).json({ error: 'This account is suspended.' }), false) : true);
  const count = (sql, ...p) => q(sql).get(...p).n;

  const aOut = (a, viewer) => ({
    id: a.id, displayName: a.display_name, handle: a.handle, verified: !!a.verified, isBusiness: !!a.is_business, avatarColor: a.avatar_color,
    avatarImage: a.avatar || undefined, bannerImage: a.banner || undefined, hasBanner: !!a.banner,
    followedByCaller: viewer ? !!q('SELECT 1 FROM y_follows WHERE follower = ? AND followee = ?').get(viewer.id, a.id) : false,
    followsCaller: viewer ? !!q('SELECT 1 FROM y_follows WHERE follower = ? AND followee = ?').get(a.id, viewer.id) : false,
    blockedByCaller: viewer ? !!q('SELECT 1 FROM y_blocks WHERE blocker = ? AND blocked = ?').get(viewer.id, a.id) : false,
    hasBlockedCaller: viewer ? !!q('SELECT 1 FROM y_blocks WHERE blocker = ? AND blocked = ?').get(a.id, viewer.id) : false,
    recapsPublic: !!a.recaps_public, status: a.status, bio: a.bio || '', location: a.location || undefined, createdAt: a.created_at,
    followersCount: count('SELECT COUNT(*) n FROM y_follows WHERE followee = ?', a.id), followingCount: count('SELECT COUNT(*) n FROM y_follows WHERE follower = ?', a.id),
  });
  const adminAOut = (a) => {
    const managers = a.is_business ? q('SELECT citizen_id FROM y_managers WHERE account_id = ?').all(a.id).map((m) => m.citizen_id) : [a.owner].filter(Boolean);
    return { ...aOut(a, null), managerCitizenIds: managers, managers: a.is_business ? managers.map((cid) => { const p = personal(cid); return { citizenId: cid, accountId: p?.id, name: p?.display_name || userRow(cid)?.name || 'Unknown', handle: p?.handle || '' }; }) : undefined };
  };

  // ---- post serialisation ----
  function pOut(p, viewer, { repostedBy, activityAt, depth = 0 } = {}) {
    const media = JSON.parse(p.media);
    const out = {
      id: p.id, authorAccountId: p.author, text: p.text, createdAt: p.created_at, parentId: p.parent_id ?? undefined, media, mediaCount: media.length,
      videoUrl: p.video || undefined, embedPlatform: p.embed_platform || undefined, embedUrl: p.embed_url || undefined,
      repliesCount: count('SELECT COUNT(*) n FROM y_posts WHERE parent_id = ? AND deleted = 0', p.id), repostsCount: count('SELECT COUNT(*) n FROM y_reposts WHERE post = ?', p.id) + count('SELECT COUNT(*) n FROM y_posts WHERE quoted_id = ? AND deleted = 0', p.id),
      likesCount: count('SELECT COUNT(*) n FROM y_likes WHERE post = ?', p.id), views: p.views,
      likedByCaller: !!viewer && !!q('SELECT 1 FROM y_likes WHERE account = ? AND post = ?').get(viewer.id, p.id),
      repostedByCaller: !!viewer && !!q('SELECT 1 FROM y_reposts WHERE account = ? AND post = ?').get(viewer.id, p.id),
      bookmarkedByCaller: !!viewer && !!q('SELECT 1 FROM y_bookmarks WHERE account = ? AND post = ?').get(viewer.id, p.id),
      repostedByAccountId: repostedBy, quotedPostId: p.quoted_id ?? undefined, activityAt: activityAt || p.created_at,
    };
    if (p.quoted_id && depth === 0) { const qp = q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(p.quoted_id); if (qp) { const qo = pOut(qp, viewer, { depth: 1 }); out.quotedPost = { id: qo.id, authorAccountId: qo.authorAccountId, text: qo.text, createdAt: qo.createdAt, media: qo.media, mediaCount: qo.mediaCount, videoUrl: qo.videoUrl, embedPlatform: qo.embedPlatform, embedUrl: qo.embedUrl }; } }
    return out;
  }
  const hidden = (viewer, authorId) => viewer && !!q('SELECT 1 FROM y_blocks WHERE (blocker = ? AND blocked = ?) OR (blocker = ? AND blocked = ?)').get(viewer.id, authorId, authorId, viewer.id);
  const visibleAuthor = (a) => a && a.status === 'active';
  function accountsFor(posts, viewer) {
    const ids = new Set(); for (const p of posts) { ids.add(p.authorAccountId); if (p.repostedByAccountId) ids.add(p.repostedByAccountId); if (p.quotedPost) ids.add(p.quotedPost.authorAccountId); }
    return [...ids].map(acc).filter(Boolean).map((a) => aOut(a, viewer));
  }
  const notify = (to, kind, actor, postId) => {
    if (!to || to.id === actor.id) return;
    q('INSERT INTO y_notifs (account,kind,actor,post_id,at) VALUES (?,?,?,?,?)').run(to.id, kind, actor.id, postId || null, nowIso());
    if (to.notif_enabled) for (const cid of ownersOf(to)) if (!ownersOf(actor).has(cid)) addNotification(cid, { appId: 'y', targetId: kind === 'follow' ? `profile:${actor.id}` : (postId ? `post:${postId}` : undefined), title: actor.display_name, body: { like: 'liked your post', repost: 'reposted your post', follow: 'followed you', mention: 'mentioned you', reply: 'replied to your post', quote: 'quoted your post' }[kind] || kind });
  };


  // ---- live updates over /ws/notifications ------------------------------------------------------------------
  // The Y screens join the topics y:foryou, y:following and post:<id>; the events below are what they listen for.
  registerChannel('/ws/notifications', 'notifications', { onMessage: (ws, cid, data) => {
    if (!data || typeof data.topic !== 'string' || data.topic.length > 120) return;
    ws.topics = ws.topics || new Set();
    if (data.type === 'topic.join') { if (ws.topics.size < 20) ws.topics.add(data.topic); }
    else if (data.type === 'topic.leave') ws.topics.delete(data.topic);
  } });
  // citizen ids that run an account (the owner, plus the managers of a business account)
  function ownersOf(a) {
    const set = new Set(); if (!a) return set;
    if (a.owner) set.add(a.owner);
    for (const m of q('SELECT citizen_id FROM y_managers WHERE account_id = ?').all(a.id)) set.add(m.citizen_id);
    return set;
  }
  function followerCids(accountId) {
    const set = new Set();
    for (const f of q('SELECT follower FROM y_follows WHERE followee = ?').all(accountId)) for (const c of ownersOf(acc(f.follower))) set.add(c);
    return set;
  }
  // send to every open phone that joined one of the topics (once per socket); only / except are sets of citizen ids
  function sendTopic(topics, obj, { only, except } = {}) {
    for (const [cid, set] of hubs.notifications || []) {
      if (only && !only.has(cid)) continue;
      if (except && except.has(cid)) continue;
      for (const ws of set) {
        if (ws.readyState !== 1) continue;
        const t = topics.find((x) => ws.topics?.has(x));
        if (t) ws.send(JSON.stringify({ ...obj, topic: t }));
      }
    }
  }
  const sendCids = (cids, obj) => { for (const cid of cids) push('notifications', cid, obj); };
  function liveCounts(postId) {    // like / repost / reply counters changed
    const p = q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(Number(postId)); if (!p) return;
    const o = pOut(p, null);
    sendTopic([`post:${p.id}`], { type: 'y.postUpdate', payload: { postId: p.id, likes: o.likesCount, reposts: o.repostsCount, replies: o.repliesCount } });
  }
  // phone notification for every follower of an account that just posted
  function notifyFollowers(author, row) {
    const text = String(row.text || '').trim();
    const body = (text ? text.slice(0, 80) : 'Shared new media') + (text.length > 80 ? '…' : '');
    const mine = ownersOf(author);
    for (const f of q('SELECT follower FROM y_follows WHERE followee = ?').all(author.id)) {
      const fa = acc(f.follower);
      if (!fa || fa.status !== 'active' || !fa.notif_enabled || hidden(fa, author.id)) continue;
      for (const cid of ownersOf(fa)) if (!mine.has(cid)) addNotification(cid, { appId: 'y', targetId: `post:${row.id}`, title: author.display_name + ' posted', body });
    }
  }
  function liveNewPost(a, row, parent, quoted) {
    const mine = ownersOf(a);
    if (parent) {
      sendTopic([`post:${parent.id}`], { type: 'y.newReply', payload: { post: pOut(row, null) } }, { except: mine });
      liveCounts(parent.id);
    } else {
      sendTopic(['y:foryou'], { type: 'y.newPost' }, { except: mine });
      sendTopic(['y:following'], { type: 'y.newPost' }, { only: followerCids(a.id), except: mine });
      notifyFollowers(a, row);
    }
    if (quoted) liveCounts(quoted.id);
  }

  // ---- me / accounts ----
  api.get('/y/me', (req, res) => { const a = active(req); if (a === 'forbidden') return res.status(403).json({ error: 'No access to that account.' }); res.json({ account: a ? aOut(a, a) : null }); });
  api.get('/y/me/accounts', (req, res) => res.json({ accounts: myAccounts(req.cid).map((a) => aOut(a, a)) }));
  api.post('/y/me', (req, res) => {
    if (personal(req.cid)) return res.status(409).json({ error: 'You already have an account.' });
    const b = req.body || {}, handle = handleClean(b.handle);
    if (!handle) return res.status(400).json({ error: 'Enter a valid username.' });
    if (q('SELECT 1 FROM y_accounts WHERE handle = ?').get(handle)) return res.status(409).json({ error: 'That username is taken.' });
    const name = String(b.displayName || b.name || userRow(req.cid)?.name || handle).trim().slice(0, 40);
    const id = q('INSERT INTO y_accounts (owner,handle,display_name,bio,location,avatar_color,created_at) VALUES (?,?,?,?,?,?,?)').run(req.cid, handle, name, String(b.bio || '').slice(0, 160), b.location ? String(b.location).slice(0, 30) : null, COLORS[Math.floor(Math.random() * COLORS.length)], nowIso()).lastInsertRowid;
    res.json({ account: aOut(acc(id), acc(id)) });
  });
  api.patch('/y/me', withAcc((req, res, a) => {
    const b = req.body || {};
    q('UPDATE y_accounts SET display_name = ?, bio = ?, location = ? WHERE id = ?').run(String(b.displayName ?? b.name ?? a.display_name).trim().slice(0, 40) || a.display_name, String(b.bio ?? a.bio).slice(0, 160), b.location === undefined ? a.location : (b.location ? String(b.location).slice(0, 30) : null), a.id);
    res.json({ account: aOut(acc(a.id), acc(a.id)) });
  }));
  api.patch('/y/me/handle', withAcc((req, res, a) => {
    const handle = handleClean(req.body?.handle); if (!handle) return res.status(400).json({ error: 'Enter a valid username.' });
    if (a.handle_changed_at && Date.now() - new Date(a.handle_changed_at).getTime() < 360 * 3600e3) return res.status(429).json({ error: 'You can change your username only every 15 days.' });
    if (q('SELECT 1 FROM y_accounts WHERE handle = ? AND id != ?').get(handle, a.id)) return res.status(409).json({ error: 'That username is taken.' });
    q('UPDATE y_accounts SET handle = ?, handle_changed_at = ? WHERE id = ?').run(handle, nowIso(), a.id);
    res.json({ account: aOut(acc(a.id), acc(a.id)) });
  }));
  api.patch('/y/me/notifications', withAcc((req, res, a) => { q('UPDATE y_accounts SET notif_enabled = ? WHERE id = ?').run(req.body?.enabled ? 1 : 0, a.id); res.json({ ok: true }); }));
  api.patch('/y/me/recaps', withAcc((req, res, a) => { q('UPDATE y_accounts SET recaps_public = ? WHERE id = ?').run(req.body?.public ? 1 : 0, a.id); res.json({ ok: true }); }));

  const IMG = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif' };
  const imgUp = multer({ limits: { fileSize: 8 * 1024 * 1024, files: 1 }, storage: multer.diskStorage({ destination: uploadDir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (IMG[f.mimetype] || '.jpg')) }), fileFilter: (r, f, cb) => cb(null, !!IMG[f.mimetype]) });
  const saved = (req) => { const f = (req.files || [])[0]; return f ? `${PUBLIC_URL}/files/${f.filename}` : null; };
  for (const kind of ['avatar', 'banner']) {
    const col = kind === 'avatar' ? 'avatar' : 'banner';
    api.put(`/y/me/${kind}`, imgUp.any(), withAcc((req, res, a) => { const url = saved(req); if (!url) return res.status(400).json({ error: 'no valid image' }); q(`UPDATE y_accounts SET ${col} = ? WHERE id = ?`).run(url, a.id); res.json({ url }); }));
    api.delete(`/y/me/${kind}`, withAcc((req, res, a) => { q(`UPDATE y_accounts SET ${col} = NULL WHERE id = ?`).run(a.id); res.json({ ok: true }); }));
  }
  api.post('/y/media', imgUp.any(), withAcc((req, res) => {
    if (req.body?.copyFrom && !(req.files || []).length) return res.json({ url: String(req.body.copyFrom) });
    const url = saved(req); url ? res.json({ url }) : res.status(400).json({ error: 'no valid image' });
  }));

  // ---- accounts ----
  const viewer = (req) => { const a = active(req); return a === 'forbidden' ? null : a; };
  api.get('/y/accounts', (req, res) => {
    const v = viewer(req), ids = String(req.query.ids || '').split(',').map(Number).filter((n) => n > 0).slice(0, 100);
    res.json({ accounts: ids.map(acc).filter(Boolean).map((a) => aOut(a, v)) });
  });
  api.get('/y/accounts/handle/:handle', (req, res) => { const a = q('SELECT * FROM y_accounts WHERE handle = ?').get(handleClean(req.params.handle)); a ? res.json({ account: aOut(a, viewer(req)) }) : res.status(404).json({ error: 'not found' }); });
  api.get('/y/accounts/:id', (req, res) => { const a = acc(req.params.id); a ? res.json({ account: aOut(a, viewer(req)) }) : res.status(404).json({ error: 'not found' }); });
  const lim = (req, d = 30) => Math.min(Math.max(Number(req.query.limit) || d, 1), 100);
  api.get('/y/accounts/:id/posts', (req, res) => {
    const v = viewer(req), t = acc(req.params.id); if (!t || hidden(v, t.id)) return res.json({ posts: [], accounts: [] });
    const posts = q('SELECT * FROM y_posts WHERE author = ? AND parent_id IS NULL AND deleted = 0 ORDER BY id DESC LIMIT ?').all(t.id, lim(req, 50)).map((p) => pOut(p, v));
    res.json({ posts, accounts: accountsFor(posts, v) });
  });
  api.get('/y/accounts/:id/replies', (req, res) => {
    const v = viewer(req), t = acc(req.params.id); if (!t || hidden(v, t.id)) return res.json({ posts: [], accounts: [] });
    const posts = q('SELECT * FROM y_posts WHERE author = ? AND parent_id IS NOT NULL AND deleted = 0 ORDER BY id DESC LIMIT ?').all(t.id, lim(req, 50)).map((p) => pOut(p, v));
    res.json({ posts, accounts: accountsFor(posts, v) });
  });
  for (const [path, sql] of [['followers', 'SELECT a.* FROM y_follows f JOIN y_accounts a ON a.id = f.follower WHERE f.followee = ?'], ['following', 'SELECT a.* FROM y_follows f JOIN y_accounts a ON a.id = f.followee WHERE f.follower = ?']]) {
    api.get(`/y/accounts/:id/${path}`, (req, res) => {
      const v = viewer(req), before = Number(req.query.before) || 1e12;
      const rows = q(`${sql} AND a.id < ? AND a.status = 'active' ORDER BY a.id DESC LIMIT ?`).all(Number(req.params.id), before, lim(req));
      res.json({ accounts: rows.map((a) => aOut(a, v)) });
    });
  }
  api.get('/y/accounts/:id/stories', (req, res) => {
    const v = viewer(req), t = acc(req.params.id); if (!t || hidden(v, t.id) || (!t.recaps_public && !(v && v.id === t.id) && false)) return res.json({ stories: [] });
    res.json({ stories: storyRows('s.author = ?', [t.id], v) });
  });
  api.post('/y/accounts/:id/follow', withAcc((req, res, a) => {
    const t = acc(req.params.id); if (!t || t.id === a.id || hidden(a, t.id) || !visibleAuthor(t)) return res.status(404).json({ error: 'not found' });
    if (!needLive(a, res)) return;
    const r = q('INSERT OR IGNORE INTO y_follows (follower,followee,at) VALUES (?,?,?)').run(a.id, t.id, nowIso()); if (r.changes) notify(t, 'follow', a);
    res.json({ ok: true });
  }));
  api.delete('/y/accounts/:id/follow', withAcc((req, res, a) => { q('DELETE FROM y_follows WHERE follower = ? AND followee = ?').run(a.id, Number(req.params.id)); res.json({ ok: true }); }));
  api.post('/y/accounts/:id/block', withAcc((req, res, a) => {
    const id = Number(req.params.id); if (id === a.id || !acc(id)) return res.status(404).json({ error: 'not found' });
    q('INSERT OR IGNORE INTO y_blocks (blocker,blocked) VALUES (?,?)').run(a.id, id);
    q('DELETE FROM y_follows WHERE (follower = ? AND followee = ?) OR (follower = ? AND followee = ?)').run(a.id, id, id, a.id); res.json({ ok: true });
  }));
  api.delete('/y/accounts/:id/block', withAcc((req, res, a) => { q('DELETE FROM y_blocks WHERE blocker = ? AND blocked = ?').run(a.id, Number(req.params.id)); res.json({ ok: true }); }));

  // ---- feed ----
  api.get('/y/feed', withAcc((req, res, a) => {
    const tab = req.query.tab === 'following' ? 'following' : 'foryou', limit = lim(req, 10);
    const before = Number(req.query.before) || null, beforeAtMs = (Number(req.query.beforeAt) || 0) * 1000;
    const follows = tab === 'following' ? new Set([a.id, ...q('SELECT followee FROM y_follows WHERE follower = ?').all(a.id).map((r) => r.followee)]) : null;
    const items = [];
    for (const p of q('SELECT p.*, au.status ast FROM y_posts p JOIN y_accounts au ON au.id = p.author WHERE p.parent_id IS NULL AND p.deleted = 0 AND au.status = \'active\' ORDER BY p.id DESC LIMIT 400').all()) items.push({ p, at: p.created_at, by: undefined });
    for (const r of q('SELECT r.*, p.id pid FROM y_reposts r JOIN y_posts p ON p.id = r.post WHERE p.deleted = 0 ORDER BY r.at DESC LIMIT 200').all()) { const p = q('SELECT * FROM y_posts WHERE id = ?').get(r.post); if (p) items.push({ p, at: r.at, by: r.account }); }
    const best = new Map();
    for (const it of items) {
      if (hidden(a, it.p.author) || (it.by && hidden(a, it.by))) continue;
      if (follows && !(follows.has(it.p.author) || (it.by && follows.has(it.by)))) continue;
      if (it.by && !visibleAuthor(acc(it.by))) continue;
      const cur = best.get(it.p.id); if (!cur || it.at > cur.at) best.set(it.p.id, it);
    }
    let list = [...best.values()].sort((x, y) => (y.at < x.at ? -1 : y.at > x.at ? 1 : y.p.id - x.p.id));
    if (before) { const idx = list.findIndex((x) => x.p.id === before); if (idx >= 0) list = list.slice(idx + 1); else if (beforeAtMs) list = list.filter((x) => new Date(x.at).getTime() < beforeAtMs); }
    const posts = list.slice(0, limit).map((x) => pOut(x.p, a, { repostedBy: x.by, activityAt: x.at }));
    res.json({ posts, accounts: accountsFor(posts, a) });
  }));
  api.get('/y/likes', withAcc((req, res, a) => {
    const rows = q('SELECT p.* FROM y_likes l JOIN y_posts p ON p.id = l.post WHERE l.account = ? AND p.deleted = 0 ORDER BY l.at DESC LIMIT ?').all(a.id, lim(req, 50));
    const posts = rows.map((p) => pOut(p, a)); res.json({ posts, accounts: accountsFor(posts, a) });
  }));

  // ---- posts ----
  api.get('/y/posts/media', (req, res) => {
    const ids = String(req.query.ids || '').split(',').map(Number).filter((n) => n > 0).slice(0, 50), media = {};
    for (const id of ids) { const p = q('SELECT media FROM y_posts WHERE id = ?').get(id); media[id] = p ? JSON.parse(p.media) : []; }
    res.json({ media });
  });
  api.post('/y/posts', withAcc((req, res, a) => {
    if (!needLive(a, res)) return;
    const b = req.body || {}, text = String(b.text || '').slice(0, 280);
    const media = (Array.isArray(b.media) ? b.media : []).filter((u) => typeof u === 'string').slice(0, 4);
    if (!text.trim() && !media.length && !b.video && !b.embed) return res.status(400).json({ error: 'Write something first.' });
    if (b.clientRequestId) { const dup = q('SELECT * FROM y_posts WHERE client_id = ? AND author = ?').get(String(b.clientRequestId), a.id); if (dup) return res.json({ post: pOut(dup, a) }); }
    const parent = b.parentId ? q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(Number(b.parentId)) : null;
    const quoted = b.quotedPostId ? q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(Number(b.quotedPostId)) : null;
    if ((b.parentId && !parent) || (b.quotedPostId && !quoted)) return res.status(404).json({ error: 'That post no longer exists.' });
    const id = q('INSERT INTO y_posts (author,text,parent_id,quoted_id,media,video,embed_platform,embed_url,created_at,client_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(a.id, text, parent?.id ?? null, quoted?.id ?? null, JSON.stringify(media), b.video || null, b.embed?.platform || null, b.embed?.url || null, nowIso(), b.clientRequestId ? String(b.clientRequestId) : null).lastInsertRowid;
    if (parent) notify(acc(parent.author), 'reply', a, id);
    if (quoted) notify(acc(quoted.author), 'quote', a, id);
    for (const m of new Set([...text.matchAll(/@([a-z0-9_]{1,15})/gi)].map((x) => x[1].toLowerCase()))) { const t = q('SELECT * FROM y_accounts WHERE handle = ?').get(m); if (t && !(parent && t.id === parent.author)) notify(t, 'mention', a, id); }
    const row = q('SELECT * FROM y_posts WHERE id = ?').get(id);
    try { liveNewPost(a, row, parent, quoted); } catch (e) { console.error('y live', e); }
    res.json({ post: pOut(row, a) });
  }));
  api.get('/y/posts/:id', (req, res) => {
    const v = viewer(req), p = q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(Number(req.params.id));
    if (!p || hidden(v, p.author)) return res.status(404).json({ error: 'not found' });
    if (req.query.preview !== '1') q('UPDATE y_posts SET views = views + 1 WHERE id = ?').run(p.id);
    const out = pOut(p, v); res.json({ post: out, accounts: accountsFor([out], v) });
  });
  api.get('/y/posts/:id/replies', (req, res) => {
    const v = viewer(req), rows = q('SELECT * FROM y_posts WHERE parent_id = ? AND deleted = 0 ORDER BY id LIMIT ?').all(Number(req.params.id), lim(req, 100));
    const posts = rows.filter((p) => !hidden(v, p.author)).map((p) => pOut(p, v)); res.json({ posts, accounts: accountsFor(posts, v) });
  });
  api.delete('/y/posts/:id', withAcc((req, res, a) => {
    const p = q('SELECT * FROM y_posts WHERE id = ? AND author = ?').get(Number(req.params.id), a.id); if (!p) return res.status(404).json({ error: 'not found' });
    const kill = (id) => { q('UPDATE y_posts SET deleted = 1 WHERE id = ?').run(id); for (const c of q('SELECT id FROM y_posts WHERE parent_id = ? AND deleted = 0').all(id)) kill(c.id); };
    kill(p.id);
    try { sendTopic([`post:${p.id}`, 'y:foryou', 'y:following'], { type: 'y.postDeleted', payload: { postId: p.id } }); if (p.parent_id) liveCounts(p.parent_id); } catch (e) { console.error('y live', e); }
    res.json({ ok: true });
  }));
  const toggle = (path, table, kind) => {
    api.post(`/y/posts/:id/${path}`, withAcc((req, res, a) => {
      if (!needLive(a, res)) return;
      const p = q('SELECT * FROM y_posts WHERE id = ? AND deleted = 0').get(Number(req.params.id)); if (!p || hidden(a, p.author)) return res.status(404).json({ error: 'not found' });
      const r = q(`INSERT OR IGNORE INTO ${table} (account,post,at) VALUES (?,?,?)`).run(a.id, p.id, nowIso()); if (r.changes && kind) notify(acc(p.author), kind, a, p.id);
      if (r.changes) liveCounts(p.id);
      res.json({ ok: true });
    }));
    api.delete(`/y/posts/:id/${path}`, withAcc((req, res, a) => { q(`DELETE FROM ${table} WHERE account = ? AND post = ?`).run(a.id, Number(req.params.id)); liveCounts(Number(req.params.id)); res.json({ ok: true }); }));
  };
  toggle('like', 'y_likes', 'like'); toggle('repost', 'y_reposts', 'repost'); toggle('bookmark', 'y_bookmarks', null);

  // ---- stories ----
  function storyRows(where, params, v) {
    const cutoff = new Date(Date.now() - 24 * 3600e3).toISOString();
    return q(`SELECT s.* FROM y_stories s JOIN y_accounts a ON a.id = s.author WHERE s.deleted = 0 AND s.created_at > ? AND a.status = 'active' AND ${where} ORDER BY s.id DESC LIMIT 200`).all(cutoff, ...params)
      .filter((s) => !hidden(v, s.author)).map((s) => ({ id: s.id, authorAccountId: s.author, media: s.media, createdAt: s.created_at, linkedPostId: s.linked_post ?? undefined, likesCount: count('SELECT COUNT(*) n FROM y_story_likes WHERE story = ?', s.id), likedByCaller: !!v && !!q('SELECT 1 FROM y_story_likes WHERE account = ? AND story = ?').get(v.id, s.id), viewsCount: count('SELECT COUNT(*) n FROM y_story_views WHERE story = ?', s.id) }));
  }
  api.get('/y/stories', withAcc((req, res, a) => res.json({ stories: storyRows(`(s.author = ? OR s.author IN (SELECT followee FROM y_follows WHERE follower = ?))`, [a.id, a.id], a) })));
  api.post('/y/stories', withAcc((req, res, a) => {
    if (!needLive(a, res)) return; const b = req.body || {}; if (!b.media) return res.status(400).json({ error: 'media required' });
    const id = q('INSERT INTO y_stories (author,media,linked_post,created_at) VALUES (?,?,?,?)').run(a.id, String(b.media), b.linkedPostId ? Number(b.linkedPostId) : null, nowIso()).lastInsertRowid;
    try { sendCids([...followerCids(a.id)].filter((c) => !ownersOf(a).has(c)), { type: 'y.newStory' }); } catch (e) { console.error('y live', e); }
    res.json({ story: storyRows('s.id = ?', [id], a)[0] });
  }));
  api.get('/y/stories/:id/media', (req, res) => { const s = q('SELECT media FROM y_stories WHERE id = ?').get(Number(req.params.id)); s ? res.redirect(s.media) : res.status(404).end(); });
  api.delete('/y/stories/:id', withAcc((req, res, a) => {
    const r = q('UPDATE y_stories SET deleted = 1 WHERE id = ? AND author = ?').run(Number(req.params.id), a.id);
    if (r.changes) sendCids(new Set([...followerCids(a.id), ...ownersOf(a)]), { type: 'y.storyDeleted', payload: { storyId: Number(req.params.id) } });
    res.json({ ok: true });
  }));
  api.post('/y/stories/:id/view', withAcc((req, res, a) => { q('INSERT OR IGNORE INTO y_story_views (account,story) VALUES (?,?)').run(a.id, Number(req.params.id)); res.json({ ok: true }); }));
  api.post('/y/stories/:id/like', withAcc((req, res, a) => { q('INSERT OR IGNORE INTO y_story_likes (account,story) VALUES (?,?)').run(a.id, Number(req.params.id)); res.json({ ok: true }); }));
  api.delete('/y/stories/:id/like', withAcc((req, res, a) => { q('DELETE FROM y_story_likes WHERE account = ? AND story = ?').run(a.id, Number(req.params.id)); res.json({ ok: true }); }));

  // ---- notifications ----
  api.get('/y/notifications', withAcc((req, res, a) => {
    const rows = q('SELECT * FROM y_notifs WHERE account = ? ORDER BY id DESC LIMIT ?').all(a.id, lim(req, 10));
    res.json({ notifications: rows.map((n) => ({ id: n.id, kind: n.kind, actorAccountId: n.actor, postText: n.post_id ? (q('SELECT text FROM y_posts WHERE id = ?').get(n.post_id)?.text ?? '') : '', read: !!n.read, createdAt: n.at })) });
  }));
  api.post('/y/notifications/read', withAcc((req, res, a) => { q('UPDATE y_notifs SET read = 1 WHERE account = ?').run(a.id); res.json({ ok: true }); }));
  api.post('/y/notifications/:id/read', withAcc((req, res, a) => { q('UPDATE y_notifs SET read = 1 WHERE id = ? AND account = ?').run(Number(req.params.id), a.id); res.json({ ok: true }); }));

  // ---- search / trends / reports ----
  api.get('/y/search', (req, res) => {
    const term = String(req.query.q || '').trim().replace(/^@/, '').toLowerCase(); if (!term) return res.json({ accounts: [] });
    const like = `%${term.replace(/[%_]/g, '')}%`, v = viewer(req);
    res.json({ accounts: q("SELECT * FROM y_accounts WHERE status = 'active' AND (handle LIKE ? OR lower(display_name) LIKE ?) ORDER BY verified DESC, id LIMIT 20").all(like, like).filter((a) => !hidden(v, a.id)).map((a) => aOut(a, v)) });
  });
  api.get('/y/search/posts', (req, res) => {
    const term = String(req.query.q || '').trim(); if (!term) return res.json({ posts: [], accounts: [] });
    const v = viewer(req), like = `%${term.replace(/[%_]/g, '')}%`;
    const rows = q("SELECT p.* FROM y_posts p JOIN y_accounts a ON a.id = p.author WHERE p.deleted = 0 AND a.status = 'active' AND p.text LIKE ? ORDER BY p.id DESC LIMIT ?").all(like, lim(req, 50));
    const posts = rows.filter((p) => !hidden(v, p.author)).map((p) => pOut(p, v)); res.json({ posts, accounts: accountsFor(posts, v) });
  });
  function computedTrends() {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString(), tally = new Map();
    for (const p of q('SELECT text FROM y_posts WHERE deleted = 0 AND created_at > ?').all(since)) for (const t of new Set([...p.text.matchAll(/#([\p{L}\p{N}_]{2,30})/gu)].map((m) => m[1].toLowerCase()))) tally.set(t, (tally.get(t) || 0) + 1);
    return [...tally.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([t, n]) => ({ id: `t-${t}`, category: 'Trending', topic: `#${t}`, postCount: n }));
  }
  api.get('/y/trends', (req, res) => {
    const custom = q('SELECT * FROM y_trends ORDER BY id DESC').all().map((t) => ({ id: t.id, category: t.category, topic: t.topic, postCount: t.post_count }));
    res.json({ trends: [...custom, ...computedTrends()].slice(0, 10) });
  });
  api.post('/y/reports', withAcc((req, res, a) => {
    const b = req.body || {};
    q('INSERT INTO y_reports (reporter,target_kind,post_id,account_id,reason,details,submitted_at) VALUES (?,?,?,?,?,?,?)').run(a.id, b.targetKind === 'account' ? 'account' : 'post', b.postId ? Number(b.postId) : null, b.accountId ? Number(b.accountId) : null, String(b.reason || '').slice(0, 80), String(b.details || '').slice(0, 500), nowIso());
    res.json({ ok: true });
  }));

  // ================= moderation =================
  const isMod = (cid) => ctx.isAdmin(cid, 'y') || !!q('SELECT 1 FROM y_mods WHERE citizen_id = ?').get(cid);
  const needMod = (req, res, next) => (isMod(req.cid) ? next() : res.status(403).json({ error: 'moderators only' }));
  const actor = (req) => String(req.body?.actorName || userRow(req.cid)?.name || req.cid);
  const log = (req, action, kind, label, detail) => q('INSERT INTO y_logs (actor,action,target_kind,target_label,detail,created_at) VALUES (?,?,?,?,?,?)').run(actor(req), action, kind, label, detail || null, nowIso());
  const A = '/y/admin';
  api.get(`${A}/accounts`, needMod, (req, res) => {
    const where = ['1=1'], p = [];
    if (req.query.q) { where.push('(handle LIKE ? OR lower(display_name) LIKE ?)'); const l = `%${String(req.query.q).toLowerCase()}%`; p.push(l, l); }
    if (req.query.status) { where.push('status = ?'); p.push(String(req.query.status)); }
    if (req.query.business === 'false') where.push('is_business = 0'); if (req.query.business === 'true') where.push('is_business = 1');
    const sort = req.query.sort === 'recent' ? 'id DESC' : 'is_business, id';
    const total = count(`SELECT COUNT(*) n FROM y_accounts WHERE ${where.join(' AND ')}`, ...p);
    let rows = q(`SELECT * FROM y_accounts WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...p, Math.min(Number(req.query.limit) || 50, 200), Number(req.query.offset) || 0);
    if (req.query.eligibleFor) { const biz = Number(req.query.eligibleFor); rows = rows.filter((a) => !a.is_business && a.owner && a.status === 'active' && !q('SELECT 1 FROM y_managers WHERE account_id = ? AND citizen_id = ?').get(biz, a.owner)); }
    const counts = { total: count('SELECT COUNT(*) n FROM y_accounts'), active: count("SELECT COUNT(*) n FROM y_accounts WHERE status = 'active'"), suspended: count("SELECT COUNT(*) n FROM y_accounts WHERE status = 'suspended'"), banned: count("SELECT COUNT(*) n FROM y_accounts WHERE status = 'banned'"), business: count('SELECT COUNT(*) n FROM y_accounts WHERE is_business = 1'), verified: count('SELECT COUNT(*) n FROM y_accounts WHERE verified = 1') };
    res.json({ accounts: rows.map(adminAOut), total, counts });
  });
  api.post(`${A}/accounts`, needMod, (req, res) => {
    const b = req.body || {}, name = String(b.name || '').trim().slice(0, 40), handle = handleClean(b.handle || '');
    if (!name || !handle) return res.status(400).json({ error: 'Name and handle are required.' });
    if (q('SELECT 1 FROM y_accounts WHERE handle = ?').get(handle)) return res.status(409).json({ error: 'That handle is taken.' });
    const biz = b.isBusiness ? 1 : 0;
    const id = q('INSERT INTO y_accounts (owner,handle,display_name,is_business,avatar_color,created_at) VALUES (?,?,?,?,?,?)').run(biz ? null : (b.ownerCitizenId || null), handle, name, biz, COLORS[Math.floor(Math.random() * COLORS.length)], nowIso()).lastInsertRowid;
    if (biz) for (const c of (Array.isArray(b.managerCitizenIds) ? b.managerCitizenIds : []).slice(0, 20)) q('INSERT OR IGNORE INTO y_managers (account_id,citizen_id) VALUES (?,?)').run(id, String(c));
    log(req, 'create', 'account', `@${handle}`); res.json({ account: adminAOut(acc(id)) });
  });
  api.get(`${A}/accounts/:id`, needMod, (req, res) => { const a = acc(req.params.id); a ? res.json({ account: adminAOut(a) }) : res.status(404).json({ error: 'not found' }); });
  api.patch(`${A}/accounts/:id`, needMod, (req, res) => {
    const a = acc(req.params.id); if (!a) return res.status(404).json({ error: 'not found' }); const b = req.body || {};
    const handle = b.handle !== undefined ? handleClean(b.handle) : a.handle;
    if (q('SELECT 1 FROM y_accounts WHERE handle = ? AND id != ?').get(handle, a.id)) return res.status(409).json({ error: 'That handle is taken.' });
    q('UPDATE y_accounts SET display_name = ?, handle = ?, bio = ? WHERE id = ?').run(b.displayName ?? a.display_name, handle, b.bio ?? a.bio, a.id);
    log(req, 'edit', 'account', `@${handle}`); res.json({ account: adminAOut(acc(a.id)) });
  });
  api.delete(`${A}/accounts/:id`, needMod, (req, res) => {
    const a = acc(req.params.id); if (!a) return res.status(404).json({ error: 'not found' });
    q('UPDATE y_posts SET deleted = 1 WHERE author = ?').run(a.id); q('DELETE FROM y_accounts WHERE id = ?').run(a.id); q('DELETE FROM y_managers WHERE account_id = ?').run(a.id);
    log(req, 'delete', 'account', `@${a.handle}`); res.json({ ok: true });
  });
  for (const [verb, apply] of [['verify', (a) => q('UPDATE y_accounts SET verified = ? WHERE id = ?').run(a.verified ? 0 : 1, a.id)], ['suspend', (a) => q("UPDATE y_accounts SET status = 'suspended' WHERE id = ?").run(a.id)], ['reinstate', (a) => q("UPDATE y_accounts SET status = 'active' WHERE id = ?").run(a.id)], ['ban', (a) => q("UPDATE y_accounts SET status = 'banned' WHERE id = ?").run(a.id)], ['unban', (a) => q("UPDATE y_accounts SET status = 'active' WHERE id = ?").run(a.id)]]) {
    api.post(`${A}/accounts/:id/${verb}`, needMod, (req, res) => { const a = acc(req.params.id); if (!a) return res.status(404).json({ error: 'not found' }); apply(a); sendCids(ownersOf(a), { type: 'y.accountStatus' }); log(req, verb, 'account', `@${a.handle}`); res.json({ ok: true }); });
  }
  for (const kind of ['avatar', 'banner']) {
    api.put(`${A}/accounts/:id/${kind}`, needMod, imgUp.any(), (req, res) => { const a = acc(req.params.id), url = saved(req); if (!a || !url) return res.status(400).json({ error: 'bad request' }); q(`UPDATE y_accounts SET ${kind} = ? WHERE id = ?`).run(url, a.id); log(req, `set ${kind}`, 'account', `@${a.handle}`); res.json({ url }); });
    api.delete(`${A}/accounts/:id/${kind}`, needMod, (req, res) => { const a = acc(req.params.id); if (a) { q(`UPDATE y_accounts SET ${kind} = NULL WHERE id = ?`).run(a.id); log(req, `remove ${kind}`, 'account', `@${a.handle}`); } res.json({ ok: true }); });
  }
  api.post(`${A}/accounts/:id/managers`, needMod, (req, res) => { const a = acc(req.params.id); if (!a || !req.body?.citizenId) return res.status(400).json({ error: 'bad request' }); q('INSERT OR IGNORE INTO y_managers (account_id,citizen_id) VALUES (?,?)').run(a.id, req.body.citizenId); log(req, 'grant manager', 'account', `@${a.handle}`, req.body.citizenId); res.json({ ok: true }); });
  api.delete(`${A}/accounts/:id/managers/:cid`, needMod, (req, res) => { const a = acc(req.params.id); if (a) { q('DELETE FROM y_managers WHERE account_id = ? AND citizen_id = ?').run(a.id, req.params.cid); log(req, 'revoke manager', 'account', `@${a.handle}`, req.params.cid); } res.json({ ok: true }); });
  api.get(`${A}/accounts/:id/posts`, needMod, (req, res) => { const rows = q('SELECT * FROM y_posts WHERE author = ? AND deleted = 0 ORDER BY id DESC LIMIT ?').all(Number(req.params.id), lim(req, 50)); res.json({ posts: rows.map((p) => pOut(p, null)) }); });
  const mOut = (r) => ({ id: r.id, name: r.name, role: r.role, citizenId: r.citizen_id || undefined, addedAt: r.added_at });
  api.get(`${A}/moderators`, needMod, (req, res) => res.json({ moderators: q('SELECT * FROM y_mods').all().map(mOut) }));
  api.post(`${A}/moderators`, needMod, (req, res) => { const id = q('INSERT INTO y_mods (name,role,citizen_id,added_at) VALUES (?,?,?,?)').run(String(req.body?.name || '').slice(0, 60), req.body?.role === 'admin' ? 'admin' : 'moderator', req.body?.citizenId || null, nowIso()).lastInsertRowid; log(req, 'add moderator', 'moderator', req.body?.name); res.json({ moderator: mOut(q('SELECT * FROM y_mods WHERE id = ?').get(id)) }); });
  api.patch(`${A}/moderators/:id`, needMod, (req, res) => { q('UPDATE y_mods SET role = ? WHERE id = ?').run(req.body?.role === 'admin' ? 'admin' : 'moderator', Number(req.params.id)); res.json({ ok: true }); });
  api.delete(`${A}/moderators/:id`, needMod, (req, res) => { q('DELETE FROM y_mods WHERE id = ?').run(Number(req.params.id)); res.json({ ok: true }); });
  api.post(`${A}/trends`, needMod, (req, res) => { const b = req.body || {}; const id = q('INSERT INTO y_trends (category,topic,post_count) VALUES (?,?,?)').run(String(b.category || 'Trending').slice(0, 40), String(b.topic || '').slice(0, 60), Math.max(0, Math.round(Number(b.postCount) || 0))).lastInsertRowid; log(req, 'add trend', 'trend', b.topic); const t = q('SELECT * FROM y_trends WHERE id = ?').get(id); res.json({ trend: { id: t.id, category: t.category, topic: t.topic, postCount: t.post_count } }); });
  api.delete(`${A}/trends/:id`, needMod, (req, res) => { q('DELETE FROM y_trends WHERE id = ?').run(Number(req.params.id)); log(req, 'remove trend', 'trend', req.params.id); res.json({ ok: true }); });
  api.get(`${A}/logs`, needMod, (req, res) => {
    const before = Number(req.query.before) || 1e12;
    res.json({ logs: q('SELECT * FROM y_logs WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, lim(req, 50)).map((l) => ({ id: l.id, actorName: l.actor, action: l.action, targetKind: l.target_kind, targetLabel: l.target_label, detail: l.detail || undefined, createdAt: l.created_at })) });
  });
  const rOut = (r) => {
    const p = r.post_id ? q('SELECT * FROM y_posts WHERE id = ?').get(r.post_id) : null, pa = p ? acc(p.author) : null, qp = p?.quoted_id ? q('SELECT * FROM y_posts WHERE id = ?').get(p.quoted_id) : null, qa = qp ? acc(qp.author) : null, rep = acc(r.reporter);
    return { id: r.id, targetKind: r.target_kind, accountId: r.account_id ?? pa?.id, postAuthorName: pa?.display_name, postAuthorHandle: pa?.handle, postText: p?.text, quotedPostAuthorName: qa?.display_name, quotedPostAuthorHandle: qa?.handle, quotedPostText: qp?.text, reason: r.reason, details: r.details || undefined, reporterName: rep?.display_name, reporterAccountId: r.reporter, status: r.status, submittedAt: r.submitted_at, resolvedAt: r.resolved_at || undefined, resolvedBy: r.resolved_by || undefined, resolutionNote: r.note || undefined };
  };
  api.get(`${A}/reports`, needMod, (req, res) => {
    const pend = req.query.status === 'pending', rows = q(`SELECT * FROM y_reports WHERE status ${pend ? '=' : '!='} 'pending' ORDER BY id DESC`).all();
    const off = Number(req.query.offset) || 0; res.json({ reports: rows.slice(off, off + lim(req, 50)).map(rOut), total: rows.length });
  });
  for (const [verb, status] of [['resolve', 'resolved'], ['dismiss', 'dismissed']]) {
    api.post(`${A}/reports/:id/${verb}`, needMod, (req, res) => {
      const r = q('SELECT * FROM y_reports WHERE id = ?').get(Number(req.params.id)); if (!r) return res.status(404).json({ error: 'not found' });
      q('UPDATE y_reports SET status = ?, resolved_at = ?, resolved_by = ?, note = ? WHERE id = ?').run(status, nowIso(), String(req.body?.resolvedBy || actor(req)), req.body?.note || null, r.id);
      if (verb === 'resolve' && r.post_id) q('UPDATE y_posts SET deleted = 1 WHERE id = ?').run(r.post_id);
      log(req, verb, 'report', `#${r.id}`); res.json({ report: rOut(q('SELECT * FROM y_reports WHERE id = ?').get(r.id)) });
    });
  }

  // server-created business accounts (e.g. a news channel): POST /internal/y/business { handle, displayName, bio, managerCitizenIds[] }
  ctx.app.post('/internal/y/business', ctx.internalAuth, (req, res) => {
    const b = req.body || {}, handle = handleClean(b.handle); if (!handle || !b.displayName) return res.status(400).json({ error: 'handle and displayName required' });
    if (q('SELECT 1 FROM y_accounts WHERE handle = ?').get(handle)) return res.status(409).json({ error: 'handle taken' });
    const id = q('INSERT INTO y_accounts (owner,handle,display_name,bio,is_business,verified,avatar_color,created_at) VALUES (NULL,?,?,?,1,?,?,?)').run(handle, String(b.displayName).slice(0, 40), String(b.bio || '').slice(0, 160), b.verified ? 1 : 0, COLORS[Math.floor(Math.random() * COLORS.length)], nowIso()).lastInsertRowid;
    for (const cid of Array.isArray(b.managerCitizenIds) ? b.managerCitizenIds : []) q('INSERT OR IGNORE INTO y_managers (account_id,citizen_id) VALUES (?,?)').run(id, cid);
    res.json({ ok: true, id });
  });
};