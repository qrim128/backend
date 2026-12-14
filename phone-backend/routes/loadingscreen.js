'use strict';
// FiveM loading-screen media backend (formerly its own server on :3000), now served by this same process.
// Same URLs as before: /  (admin panel), /api/active, /api/media, /api/upload, /media/<file>
//   ADMIN_KEY      required (8+ chars) for upload/delete/activate. If missing, this module is skipped and the phone API still starts.
//   MAX_MB         max upload size (default 500)
//   LOADING_DATA_DIR  where media + state.json live (default ./loadingscreen/data)
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

module.exports = function (ctx) {
  const { app } = ctx;
  const ADMIN_KEY = process.env.ADMIN_KEY || '';
  if (ADMIN_KEY.length < 8) {
    console.warn('[loadingscreen] ADMIN_KEY missing or shorter than 8 characters: loading screen module NOT started (set it in .env)');
    return;
  }
  const PUBLIC_BASE = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');   // empty -> derive from the request host
  const MAX_MB = Number(process.env.MAX_MB || 500);
  const ROOT = path.join(__dirname, '..', 'loadingscreen');
  const DATA = path.resolve(process.env.LOADING_DATA_DIR || path.join(ROOT, 'data'));
  const MEDIA = path.join(DATA, 'media');
  const STATE = path.join(DATA, 'state.json');
  fs.mkdirSync(MEDIA, { recursive: true });

  const TYPES = {
    '.mp4': 'video', '.webm': 'video',
    '.mp3': 'audio', '.ogg': 'audio', '.wav': 'audio', '.m4a': 'audio',
    '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image', '.gif': 'image',
  };

  const readState = () => {
    try { return { video: null, audio: null, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; }
    catch { return { video: null, audio: null }; }
  };
  const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  const exists = (name) => typeof name === 'string' && name === path.basename(name) && fs.existsSync(path.join(MEDIA, name));
  const kindOf = (name) => TYPES[path.extname(name).toLowerCase()];
  const urlFor = (req, name) =>
    `${PUBLIC_BASE || `${req.protocol}://${req.get('host')}`}/media/${encodeURIComponent(name)}`;

  function adminAuth(req, res, next) {
    const given = req.get('x-admin-key') || '';
    if (crypto.timingSafeEqual(hash(given), hash(ADMIN_KEY))) return next();
    res.status(401).json({ error: 'Invalid admin key' });
  }

  const upload = multer({
    limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const ok = TYPES[path.extname(file.originalname).toLowerCase()] &&
        /^(video|audio|image)\//.test(file.mimetype);
      cb(ok ? null : new Error('Unsupported file type'), ok);
    },
    storage: multer.diskStorage({
      destination: MEDIA,
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const base = path.basename(file.originalname, path.extname(file.originalname))
          .replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 50) || 'file';
        cb(null, `${crypto.randomBytes(4).toString('hex')}-${base}${ext}`);
      },
    }),
  });

  const router = express.Router();

  // Media files: served with HTTP Range support so videos stream/seek properly
  router.use('/media', express.static(MEDIA, {
    index: false,
    dotfiles: 'ignore',
    setHeaders: (res) => {
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'public, max-age=3600');
    },
  }));

  // Public: what the loading screen asks for
  router.get('/api/active', (req, res) => {
    const s = readState();
    res.set('Cache-Control', 'no-store');
    res.json({
      video: s.video && exists(s.video) ? urlFor(req, s.video) : null,
      audio: s.audio && exists(s.audio) ? urlFor(req, s.audio) : null,
    });
  });

  // Admin (x-admin-key header)
  router.get('/api/media', adminAuth, (req, res) => {
    const s = readState();
    const files = fs.readdirSync(MEDIA).filter(kindOf).map((name) => {
      const st = fs.statSync(path.join(MEDIA, name));
      return { name, type: kindOf(name), size: st.size, uploaded: st.mtimeMs,
        url: urlFor(req, name), active: s.video === name || s.audio === name };
    }).sort((a, b) => b.uploaded - a.uploaded);
    res.json(files);
  });

  router.post('/api/upload', adminAuth, upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    const type = kindOf(req.file.filename);
    if (req.query.activate === '1' && (type === 'video' || type === 'audio')) {
      writeState({ ...readState(), [type]: req.file.filename });
    }
    res.status(201).json({ name: req.file.filename, type, url: urlFor(req, req.file.filename) });
  });

  // Body: { "video": "<file name>|null", "audio": "<file name>|null" }
  router.post('/api/active', adminAuth, (req, res) => {
    const s = readState();
    const body = req.body || {};
    for (const type of ['video', 'audio']) {
      if (!(type in body)) continue;
      const name = body[type];
      if (name !== null && !(exists(name) && kindOf(name) === type))
        return res.status(400).json({ error: `Invalid ${type} file` });
      s[type] = name;
    }
    writeState(s);
    res.json(s);
  });

  router.delete('/api/media/:name', adminAuth, (req, res) => {
    if (!exists(req.params.name)) return res.status(404).json({ error: 'Not found' });
    fs.unlinkSync(path.join(MEDIA, req.params.name));
    const s = readState();
    for (const t of ['video', 'audio']) if (s[t] === req.params.name) s[t] = null;
    writeState(s);
    res.json({ deleted: req.params.name });
  });

  // Admin panel page at "/"
  router.use(express.static(path.join(ROOT, 'public')));

  // Errors from this router only (upload rejections etc.)
  router.use((err, req, res, next) => {
    const status = err instanceof multer.MulterError || /Unsupported/.test(err.message) ? 400 : 500;
    res.status(status).json({ error: err.message });
  });

  app.use(router);
  console.log(`[loadingscreen] enabled at / (panel), /api/active, /media  (max upload ${MAX_MB} MB, data in ${DATA})`);
};
