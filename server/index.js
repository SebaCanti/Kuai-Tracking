#!/usr/bin/env node
/**
 * Kuai Tracking local editor server (Start Kuai Tracking).
 * Serves the app on http://localhost:3100 and answers /api/* without hanging on Drive.
 *
 * Login: POST /api/editor/claim with { password } — verifies against local-config hash,
 * or (first run) by decrypting data/snapshot.json with that password and seeding db.json.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');

const PORT = Number(process.env.KUAI_PORT || 3100);
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const CONFIG_PATH = path.join(DATA_DIR, 'local-config.json');
const SNAP_PATH = path.join(DATA_DIR, 'snapshot.json');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const SAVES_DIR = path.join(ROOT, 'Saves');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.map': 'application/json',
};

let db = emptyDb();
let config = { passwordHash: '', passwordSalt: '', place: 'Windows', machine: hostName() };
let editor = { token: null, at: 0, place: config.place, machine: config.machine };

function hostName() {
  try { return require('os').hostname() || 'Kuai-PC'; } catch { return 'Kuai-PC'; }
}
function emptyDb() {
  return {
    containers: [],
    daily: [],
    history: [],
    weather: {},
    lastSave: null,
    lastLoad: '',
    qc: { map: {}, scannedAt: 0 },
    marketPrices: null,
    marketNotes: [],
    at: new Date().toISOString(),
  };
}
function log(...a) { console.log(new Date().toISOString(), ...a); }

async function ensureDirs() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(HISTORY_DIR, { recursive: true });
  await fsp.mkdir(path.join(SAVES_DIR, 'Full DB'), { recursive: true });
  await fsp.mkdir(path.join(SAVES_DIR, 'Backups'), { recursive: true });
}

async function loadConfig() {
  try {
    const j = JSON.parse(await fsp.readFile(CONFIG_PATH, 'utf8'));
    config = { ...config, ...j };
  } catch { /* first run */ }
}
async function saveConfig() {
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2));
}
async function loadDb() {
  try {
    const j = JSON.parse(await fsp.readFile(DB_PATH, 'utf8'));
    db = { ...emptyDb(), ...j };
    if (!Array.isArray(db.containers)) db.containers = [];
    if (!Array.isArray(db.daily)) db.daily = [];
  } catch {
    db = emptyDb();
  }
}
async function saveDb() {
  db.at = new Date().toISOString();
  db.lastSave = { at: db.at, where: 'local' };
  const tmp = DB_PATH + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(db));
  await fsp.rename(tmp, DB_PATH);
}

function hashPassword(password, saltB64) {
  const salt = Buffer.from(saltB64, 'base64');
  const hash = crypto.pbkdf2Sync(String(password || ''), salt, 120000, 32, 'sha256');
  return hash.toString('base64');
}
function setPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64');
  config.passwordSalt = salt;
  config.passwordHash = hashPassword(password, salt);
}
function checkPassword(password) {
  if (!config.passwordHash || !config.passwordSalt) return false;
  const a = Buffer.from(config.passwordHash, 'base64');
  const b = Buffer.from(hashPassword(password, config.passwordSalt), 'base64');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Match browser decryptSnapshot (PBKDF2-SHA256 + AES-GCM + gzip). */
function decryptSnapshotSync(enc, password) {
  if (!enc || !enc.data || !enc.salt || !enc.iv || !enc.iter) throw new Error('Invalid snapshot');
  const salt = Buffer.from(enc.salt, 'base64');
  const iv = Buffer.from(enc.iv, 'base64');
  const raw = Buffer.from(enc.data, 'base64');
  if (raw.length < 17) throw new Error('Invalid snapshot data');
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(0, raw.length - 16);
  const key = crypto.pbkdf2Sync(String(password || ''), salt, Number(enc.iter) || 200000, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const text = zlib.gunzipSync(gz).toString('utf8');
  return JSON.parse(text);
}

function trySeedFromSnapshot(password) {
  if (!fs.existsSync(SNAP_PATH)) return null;
  const enc = JSON.parse(fs.readFileSync(SNAP_PATH, 'utf8'));
  const s = decryptSnapshotSync(enc, password);
  return s;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function editorHeldBy(req) {
  const c = parseCookies(req);
  return !!(editor.token && c['kt-editor'] === editor.token);
}
function claimEditor(res) {
  editor.token = crypto.randomBytes(16).toString('hex');
  editor.at = Date.now();
  editor.place = config.place || 'Windows';
  editor.machine = config.machine || hostName();
  res.setHeader('Set-Cookie', `kt-editor=${editor.token}; Path=/; SameSite=Lax; HttpOnly`);
  return editorInfo(true);
}
function editorInfo(mine) {
  return {
    ok: true,
    held: !!editor.token,
    mine: !!mine,
    place: editor.place,
    machine: editor.machine,
    message: editor.token ? `Web open on ${editor.place || editor.machine}` : '',
  };
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}
function readBody(req, limit = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { return {}; }
}

function statePayload(req) {
  const mine = editorHeldBy(req);
  return {
    ...db,
    viewOnly: !mine,
    editor: editorInfo(mine),
    editorMessage: mine ? '' : (editor.token ? editorInfo(false).message : ''),
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  // ---- health (never hangs) ----
  if (p === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      version: 'local-server-v276',
      port: PORT,
      containers: db.containers.length,
      hasPassword: !!config.passwordHash,
      editorHeld: !!editor.token,
    });
  }

  // ---- editor lock (must stay snappy — never await Drive) ----
  if (p === '/api/editor/policy' && method === 'GET') {
    return sendJson(res, 200, { forceViewOnly: false, editor: editorInfo(editorHeldBy(req)) });
  }
  if (p === '/api/editor/status' && method === 'GET') {
    return sendJson(res, 200, editorInfo(editorHeldBy(req)));
  }
  if (p === '/api/editor/heartbeat' && method === 'POST') {
    if (!editorHeldBy(req)) {
      return sendJson(res, 409, { ok: false, kicked: true, ...editorInfo(false) });
    }
    editor.at = Date.now();
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/editor/claim' && method === 'POST') {
    const body = await readJson(req);
    const password = String(body.password || '');
    if (!password) return sendJson(res, 400, { error: 'Wrong password.' });

    // Already configured: verify hash only (instant — never touches Drive).
    if (config.passwordHash) {
      if (!checkPassword(password)) return sendJson(res, 403, { error: 'Wrong password.' });
      return sendJson(res, 200, claimEditor(res));
    }

    // First run with a published snapshot: password must decrypt it (same as phone link).
    if (fs.existsSync(SNAP_PATH)) {
      try {
        const seeded = trySeedFromSnapshot(password);
        if (!seeded || !Array.isArray(seeded.containers)) throw new Error('Invalid snapshot payload');
        db = {
          ...emptyDb(),
          containers: seeded.containers || [],
          daily: seeded.daily || [],
          history: seeded.history || [],
          weather: seeded.weather || {},
          qc: seeded.qc || { map: {}, scannedAt: 0 },
          marketPrices: seeded.marketPrices || null,
          marketNotes: seeded.marketNotes || [],
          lastSave: seeded.lastSave || null,
          lastLoad: seeded.lastLoad || '',
        };
        setPassword(password);
        await saveConfig();
        await saveDb();
        log(`Seeded db.json from snapshot.json (${db.containers.length} containers).`);
        return sendJson(res, 200, claimEditor(res));
      } catch {
        return sendJson(res, 403, { error: 'Wrong password.' });
      }
    }

    // No snapshot yet: accept first password and start from empty / existing db.json.
    if (!db.containers.length) await loadDb();
    setPassword(password);
    await saveConfig();
    if (!fs.existsSync(DB_PATH)) await saveDb();
    log('Editor password set (first run, no snapshot).');
    return sendJson(res, 200, claimEditor(res));
  }

  // ---- state ----
  if (p === '/api/state' && method === 'GET') {
    return sendJson(res, 200, statePayload(req));
  }

  // ---- mutate helpers (editor only) ----
  const needEditor = () => {
    if (!editorHeldBy(req)) {
      sendJson(res, 409, { error: 'Editor lock not held on this computer. Unlock again.', ...editorInfo(false) });
      return false;
    }
    return true;
  };

  if (p.startsWith('/api/container/') && method === 'PATCH') {
    if (!needEditor()) return;
    const key = decodeURIComponent(p.slice('/api/container/'.length));
    const patch = await readJson(req);
    const i = db.containers.findIndex(c => c.key === key);
    if (i < 0) return sendJson(res, 404, { error: 'Container not found' });
    db.containers[i] = { ...db.containers[i], ...patch, key };
    await saveDb();
    return sendJson(res, 200, db.containers[i]);
  }
  if (p.startsWith('/api/container/') && method === 'DELETE') {
    if (!needEditor()) return;
    const key = decodeURIComponent(p.slice('/api/container/'.length));
    const body = await readJson(req);
    if (!checkPassword(body.password || '')) return sendJson(res, 403, { error: 'Wrong password.' });
    const c = db.containers.find(x => x.key === key);
    if (!c) return sendJson(res, 404, { error: 'Container not found' });
    db.containers = db.containers.filter(x => x.key !== key);
    let daily = 0;
    // Simplified: do not auto-delete daily here unless unique vessel — mirror frontend expectation loosely
    await saveDb();
    return sendJson(res, 200, { containerNo: c.containerNo, vesselCode: c.vesselCode, daily });
  }

  if (p === '/api/daily' && method === 'POST') {
    if (!needEditor()) return;
    const rows = await readJson(req);
    const list = Array.isArray(rows) ? rows : [];
    const created = list.map(r => ({ ...r, id: r.id || crypto.randomBytes(8).toString('hex') }));
    db.daily.push(...created);
    await saveDb();
    return sendJson(res, 200, created);
  }
  if (p.startsWith('/api/daily/') && method === 'PATCH') {
    if (!needEditor()) return;
    const id = decodeURIComponent(p.slice('/api/daily/'.length));
    const patch = await readJson(req);
    const i = db.daily.findIndex(d => d.id === id);
    if (i < 0) return sendJson(res, 404, { error: 'Row not found' });
    db.daily[i] = { ...db.daily[i], ...patch, id };
    await saveDb();
    return sendJson(res, 200, db.daily[i]);
  }
  if (p.startsWith('/api/daily/') && method === 'DELETE') {
    if (!needEditor()) return;
    const id = decodeURIComponent(p.slice('/api/daily/'.length));
    db.daily = db.daily.filter(d => d.id !== id);
    await saveDb();
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/save' && method === 'POST') {
    if (!needEditor()) return;
    await saveDb();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fullName = `Kuai Tracking db ${stamp}.json`;
    const dest = path.join(SAVES_DIR, 'Full DB', fullName);
    await fsp.writeFile(dest, JSON.stringify(db, null, 2));
    return sendJson(res, 200, { ok: true, fullDb: fullName, lastSave: db.lastSave });
  }

  if (p === '/api/restore-db' && method === 'POST') {
    if (!needEditor()) return;
    const buf = await readBody(req);
    let incoming;
    try { incoming = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fsp.writeFile(path.join(SAVES_DIR, 'Full DB', `safety-before-restore-${stamp}.json`), JSON.stringify(db));
    db = { ...emptyDb(), ...incoming };
    if (!Array.isArray(db.containers)) db.containers = [];
    if (!Array.isArray(db.daily)) db.daily = [];
    await saveDb();
    return sendJson(res, 200, { ok: true, containers: db.containers.length, daily: db.daily.length });
  }

  if (p === '/api/clear-all' && method === 'POST') {
    if (!needEditor()) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(SAVES_DIR, 'Backups', `backup-${stamp}.json`);
    await fsp.writeFile(backup, JSON.stringify(db));
    const nc = db.containers.length, nd = db.daily.length;
    db = emptyDb();
    await saveDb();
    return sendJson(res, 200, { containers: nc, daily: nd, backup });
  }

  if (p === '/api/publish' && method === 'GET') {
    return sendJson(res, 200, { enabled: false, hasToken: false, hasPassword: !!config.passwordHash, url: '' });
  }
  if (p === '/api/publish' && method === 'POST') {
    if (!needEditor()) return;
    return sendJson(res, 200, { enabled: false, hasToken: false, hasPassword: !!config.passwordHash, url: '', note: 'Publish from this lightweight server is not configured yet — editing works locally.' });
  }

  if (p === '/api/history' && method === 'GET') {
    try {
      const files = await fsp.readdir(HISTORY_DIR);
      const list = [];
      for (const name of files) {
        const st = await fsp.stat(path.join(HISTORY_DIR, name));
        list.push({ id: name, name, at: st.mtime.toISOString(), size: st.size, kind: 'download' });
      }
      return sendJson(res, 200, list.sort((a, b) => b.at.localeCompare(a.at)));
    } catch { return sendJson(res, 200, []); }
  }
  if (p === '/api/history' && method === 'POST') {
    const name = decodeURIComponent(req.headers['x-filename'] || `file-${Date.now()}`);
    const buf = await readBody(req);
    const id = `${Date.now()}-${name.replace(/[^\w.\-]+/g, '_')}`;
    await fsp.writeFile(path.join(HISTORY_DIR, id), buf);
    return sendJson(res, 200, { ok: true, id });
  }

  // Stubs so Settings / tabs do not crash while Drive-backed features are offline
  const stubs = {
    '/api/qc-reports': { map: {}, scannedAt: 0, files: [] },
    '/api/prog-plans': {},
    '/api/market-notes': { notes: db.marketNotes || [] },
    '/api/market-prices': db.marketPrices || { rows: [] },
    '/api/market-weather': {},
    '/api/quality': { rows: [] },
    '/api/benchmarking': { items: [] },
    '/api/benchmarking-data': { ok: true },
    '/api/upload-ignore': { items: [] },
    '/api/firmness/history': { items: [] },
    '/api/season/2025-2026': { containers: [], volumes: {}, boxesPerFcl: {} },
  };
  if (method === 'GET' && stubs[p]) return sendJson(res, 200, stubs[p]);
  if (method === 'GET' && p.startsWith('/api/benchmarking-data/check')) return sendJson(res, 200, { exists: false });
  if (method === 'GET' && p.startsWith('/api/season/')) return sendJson(res, 200, { containers: [], volumes: {}, boxesPerFcl: {} });

  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    if (p.startsWith('/api/')) {
      // Accept no-op for optional features so UI toasts stay quiet when possible
      if (!needEditor()) return;
      return sendJson(res, 200, { ok: true, skipped: true });
    }
  }

  return sendJson(res, 404, { error: `No handler for ${method} ${p}` });
}

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  try {
    const st = await fsp.stat(filePath);
    if (st.isDirectory()) {
      return serveStatic(req, res, path.join(rel, 'index.html'));
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-store' : 'public, max-age=3600',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}

async function main() {
  await ensureDirs();
  await loadConfig();
  await loadDb();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }
      // Do not let a stale service worker be required for local edit
      if (url.pathname === '/sw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Service-Worker-Allowed': '/' });
        res.end(`// Local editor: no-op SW (avoids cache fighting Start Kuai Tracking)\nself.addEventListener('install', e => self.skipWaiting());\nself.addEventListener('activate', e => e.waitUntil(self.clients.claim()));\n`);
        return;
      }
      await serveStatic(req, res, url.pathname);
    } catch (e) {
      log('ERR', e && e.stack || e);
      if (!res.headersSent) sendJson(res, 500, { error: String(e && e.message || e) });
    }
  });

  server.requestTimeout = 120000;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 10000;

  server.listen(PORT, '127.0.0.1', () => {
    log(`Kuai Tracking local server ready → http://127.0.0.1:${PORT}/`);
    log(`Containers in db: ${db.containers.length}. Password configured: ${!!config.passwordHash}`);
    log('Open Start-Kuai-Tracking (this server). Enter the phone / publish password to unlock.');
  });

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${PORT} is already in use.\nClose the other "Start Kuai Tracking" / old server, then run this one again.\n`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
}

main().catch(e => { console.error(e); process.exit(1); });
