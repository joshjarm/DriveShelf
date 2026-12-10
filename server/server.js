'use strict';
// DriveShelf server: serves index.html with the saved data injected, plus a small JSON API.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { scanTrueNAS } = require('./truenas');
const { createFiles } = require('./files');

const VERSION = '0.2.0';
const MAX_BODY = 10 * 1024 * 1024;
const MAX_SCAN_BODY = 100 * 1024 * 1024;
const HISTORY_KEEP = 30;
const HISTORY_INTERVAL_MS = 10 * 60 * 1000;
const emptyDoc = () => ({ rev: 0, savedAt: null, state: null, layouts: {}, setup: null });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

// JSON that is safe inside a <script> element and in older JS parsers.
function safeJson(v) {
  return JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(new RegExp(String.fromCharCode(0x2028), 'g'), '\\u2028')
    .replace(new RegExp(String.fromCharCode(0x2029), 'g'), '\\u2029');
}

function createServer(opts) {
  const { dataDir, indexPath, password } = opts;
  const now = opts.now || Date.now;
  const scan = opts.scan || scanTrueNAS;
  const historyIntervalMs = opts.historyIntervalMs == null ? HISTORY_INTERVAL_MS : opts.historyIntervalMs;
  const dataFile = path.join(dataDir, 'data.json');
  const historyDir = path.join(dataDir, 'history');
  const nasFile = path.join(dataDir, 'nas.json');
  fs.mkdirSync(historyDir, { recursive: true });
  const files = createFiles({
    scanDir: opts.scanDir || '/scan',
    dataDir,
    now,
    ...(opts.nativeBin !== undefined ? { nativeBin: opts.nativeBin } : {}),
    ...(opts.hashBin !== undefined ? { hashBin: opts.hashBin } : {}),
  });

  // ---- storage ----
  function loadDoc() {
    let raw;
    try { raw = fs.readFileSync(dataFile, 'utf8'); } catch (e) { return emptyDoc(); }
    try {
      const d = JSON.parse(raw);
      if (!isObj(d) || !Number.isInteger(d.rev)) throw new Error('bad shape');
      return { ...emptyDoc(), ...d, layouts: isObj(d.layouts) ? d.layouts : {} };
    } catch (e) {
      const bad = dataFile + '.corrupt-' + Date.now();
      fs.renameSync(dataFile, bad);
      console.warn('DriveShelf: data.json is corrupt, moved to ' + bad + '; starting empty');
      return emptyDoc();
    }
  }
  let doc = loadDoc();

  function writeDoc(d) {
    const tmp = dataFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d));
    fs.renameSync(tmp, dataFile);
  }

  // ---- NAS connections (nas.json, mode 0o600; holds API keys) ----
  function loadNas() {
    let raw;
    try { raw = fs.readFileSync(nasFile, 'utf8'); } catch (e) { return { hosts: [] }; }
    try {
      const d = JSON.parse(raw);
      if (!isObj(d) || !Array.isArray(d.hosts)) throw new Error('bad shape');
      return { hosts: d.hosts.filter(isObj) };
    } catch (e) {
      const bad = nasFile + '.corrupt-' + Date.now();
      fs.renameSync(nasFile, bad);
      console.warn('DriveShelf: nas.json is corrupt, moved to ' + bad + '; starting empty');
      return { hosts: [] };
    }
  }
  let nas = loadNas();

  function writeNas(d) {
    const tmp = nasFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* best effort, e.g. on Windows */ }
    fs.renameSync(tmp, nasFile);
  }

  // ---- history snapshots ----
  const listHistory = () => fs.readdirSync(historyDir).filter((f) => /^data-.*\.json$/.test(f)).sort();
  let lastSnap = 0;
  const newest = listHistory().pop();
  if (newest) lastSnap = fs.statSync(path.join(historyDir, newest)).mtimeMs;

  function maybeSnapshot() {
    const t = now();
    if (t - lastSnap < historyIntervalMs) return;
    lastSnap = t;
    const name = 'data-' + new Date(t).toISOString().replace(/[:.]/g, '-') + '.json';
    fs.writeFileSync(path.join(historyDir, name), JSON.stringify(doc));
    for (const old of listHistory().slice(0, -HISTORY_KEEP)) fs.unlinkSync(path.join(historyDir, old));
  }

  // ---- index.html cache, re-read when mtime changes ----
  let page = { mtime: -1, html: '' };
  function getIndex() {
    const m = fs.statSync(indexPath).mtimeMs;
    if (m !== page.mtime) page = { mtime: m, html: fs.readFileSync(indexPath, 'utf8') };
    return page.html;
  }
  function renderIndex() {
    const html = getIndex();
    const boot = { server: true, version: VERSION, ...doc };
    const tag = '<script id="ds-boot" type="application/json">' + safeJson(boot) + '</script>';
    const i = html.indexOf('</head>');
    return i < 0 ? tag + html : html.slice(0, i) + tag + html.slice(i);
  }

  // ---- response helpers ----
  function send(res, status, body, headers) {
    res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }
  function json(res, status, obj, headers) {
    send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  }
  const err = (res, status, code) => json(res, status, { error: code });

  // ---- guards ----
  function originOk(req) {
    const o = req.headers.origin;
    if (!o || req.method === 'GET' || req.method === 'HEAD') return true;
    try { return new URL(o).host === req.headers.host; } catch (e) { return false; }
  }
  function authOk(req) {
    if (!password) return true;
    const h = req.headers.authorization || '';
    if (!/^Basic /i.test(h)) return false;
    const given = Buffer.from(h.slice(6), 'base64').toString('utf8');
    const pw = given.slice(given.indexOf(':') + 1); // any username
    return crypto.timingSafeEqual(sha(pw), sha(password));
  }

  // ---- PUT /api/data ----
  function readBodyBuf(req, res, maxBytes, cb) {
    const chunks = [];
    let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        req.resume(); // discard the rest without buffering
        json(res, 413, { error: 'too-large' }, { Connection: 'close' });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; cb(Buffer.concat(chunks)); } });
    req.on('error', () => { done = true; });
  }
  function readBody(req, res, cb) {
    readBodyBuf(req, res, MAX_BODY, (buf) => cb(buf.toString('utf8')));
  }

  function putData(req, res) {
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      req.resume();
      return json(res, 415, { error: 'content-type' }, { Connection: 'close' });
    }
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text); } catch (e) { return err(res, 400, 'bad-request'); }
      const has = (k) => Object.prototype.hasOwnProperty.call(b || {}, k);
      const ok = isObj(b) && Number.isInteger(b.baseRev) &&
        (!has('state') || b.state === null || isObj(b.state)) &&
        (!has('layouts') || isObj(b.layouts)) &&
        (!has('setup') || b.setup === null || isObj(b.setup));
      if (!ok) return err(res, 400, 'bad-request');
      // Everything below is synchronous, so two PUTs cannot both pass the baseRev check.
      if (b.baseRev !== doc.rev) return json(res, 409, { error: 'conflict', ...doc });
      const next = { ...doc };
      for (const k of ['state', 'layouts', 'setup']) if (has(k)) next[k] = b[k];
      next.rev = doc.rev + 1;
      next.savedAt = new Date(now()).toISOString();
      writeDoc(next);
      doc = next;
      try { maybeSnapshot(); } catch (e) { console.warn('DriveShelf: history snapshot failed: ' + e.message); }
      json(res, 200, { rev: doc.rev, savedAt: doc.savedAt });
    });
  }

  // ---- /api/nas ----
  const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
  const KEY_RE = /^[A-Za-z0-9._-]{8,200}$/;
  const MAX_NAS = 24;
  const publicHost = (h) => ({
    id: h.id, kind: h.kind, name: h.name, host: h.host, port: h.port, serverId: h.serverId || null,
    lastSync: h.lastSync || null, pin: h.pin || null, hasKey: !!h.apiKey,
    keyHint: h.apiKey ? '…' + h.apiKey.slice(-4) : '',
  });
  const nasView = () => ({ hosts: nas.hosts.map(publicHost) });
  const badRequest = (res, detail) => json(res, 400, { error: 'bad-request', detail });

  // Returns the new host list, or a string describing the first problem.
  function buildHosts(b) {
    if (!isObj(b) || !Array.isArray(b.hosts)) return 'hosts must be an array';
    if (b.hosts.length > MAX_NAS) return 'at most ' + MAX_NAS + ' hosts';
    const known = new Map(nas.hosts.map((h) => [h.id, h]));
    const seen = new Set();
    const out = [];
    for (const [i, h] of b.hosts.entries()) {
      const at = 'hosts[' + i + ']: ';
      if (!isObj(h)) return at + 'must be an object';
      if (h.kind !== 'truenas') return at + 'kind must be "truenas"';
      if (typeof h.name !== 'string' || h.name.length < 1 || h.name.length > 40) return at + 'name must be 1 to 40 characters';
      if (typeof h.host !== 'string' || !HOST_RE.test(h.host)) return at + 'host is not a valid host name or address';
      if (!Number.isInteger(h.port) || h.port < 1 || h.port > 65535) return at + 'port must be an integer from 1 to 65535';
      const hasKey = h.apiKey !== undefined && h.apiKey !== null;
      if (hasKey && (typeof h.apiKey !== 'string' || !KEY_RE.test(h.apiKey))) return at + 'apiKey has an invalid format';
      if (h.serverId !== undefined && h.serverId !== null && (typeof h.serverId !== 'string' || h.serverId.length > 40)) {
        return at + 'serverId must be a string of at most 40 characters or null';
      }
      if (h.id !== undefined) {
        if (typeof h.id !== 'string' || h.id.length < 1 || h.id.length > 64) return at + 'id must be a string';
        if (seen.has(h.id)) return at + 'id is duplicated';
        seen.add(h.id);
      }
      const old = h.id !== undefined ? known.get(h.id) : undefined;
      const same = !!old && old.host === h.host && old.port === h.port;
      out.push({
        id: old ? old.id : crypto.randomUUID(),
        kind: 'truenas',
        name: h.name,
        host: h.host,
        port: h.port,
        apiKey: hasKey ? h.apiKey : (old ? old.apiKey || '' : ''),
        pin: same ? old.pin || null : null,
        serverId: h.serverId !== undefined ? h.serverId : (old ? old.serverId || null : null),
        lastSync: old ? old.lastSync || null : null,
      });
    }
    return out;
  }

  function putNas(req, res) {
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      req.resume();
      return json(res, 415, { error: 'content-type' }, { Connection: 'close' });
    }
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      const hosts = buildHosts(b);
      if (typeof hosts === 'string') return badRequest(res, hosts);
      const next = { hosts };
      writeNas(next);
      nas = next;
      json(res, 200, nasView());
    });
  }

  // only === 'space': datasets and pools for the dataset view; does not count as a sync.
  function scanNas(req, res, id, only) {
    const h = nas.hosts.find((x) => x.id === id);
    if (!h) { req.resume(); return err(res, 404, 'not-found'); }
    readBody(req, res, (text) => {
      let b = {};
      if (text.trim()) {
        try { b = JSON.parse(text); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
        if (!isObj(b)) return badRequest(res, 'body must be an object');
      }
      const trust = b.trustNewCert === true;
      const reply = (r) => json(res, 200, { ...r, hostId: id });
      if (!h.apiKey) return reply({ ok: false, error: 'auth', detail: 'no API key is saved for this NAS' });
      Promise.resolve()
        .then(() => scan({ host: h.host, port: h.port, apiKey: h.apiKey, pin: trust ? null : h.pin || null, ...(only ? { only } : {}) }))
        .catch((e) => ({ ok: false, error: 'protocol', detail: String((e && e.message) || e) }))
        .then((r) => {
          if (r && r.ok === true) {
            // Save only if the entry is still there with the same address (a PUT may have run meanwhile).
            const cur = nas.hosts.find((x) => x.id === id);
            if (cur && cur.host === h.host && cur.port === h.port) {
              const upd = only ? { pin: r.pin || null } : { pin: r.pin || null, lastSync: new Date(now()).toISOString() };
              const hosts = nas.hosts.map((x) => (x === cur ? { ...x, ...upd } : x));
              try { writeNas({ hosts }); nas = { hosts }; } catch (e) { console.warn('DriveShelf: saving nas.json failed: ' + e.message); }
            }
          }
          reply(r);
        });
    });
  }

  // ---- /api/files: read-only folder scans, search, treemap, insights, archives, colors ----
  function fileRef(q) {
    const scanId = q.get('scanId');
    if (scanId) return { scanId };
    return { root: q.get('root') || '' };
  }
  function postFilesScan(req, res) {
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text || '{}'); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      if (!isObj(b) || typeof b.root !== 'string') return badRequest(res, 'root must be a string');
      const r = files.start(b.root, { skipSystem: b.skipSystem !== false });
      if (r.ok) return json(res, 202, { job: r.job });
      if (r.error === 'busy') return json(res, 409, { error: 'busy', job: r.job });
      return json(res, 404, { error: 'not-found', detail: 'no folder of that name is mounted under ' + files.scanDir });
    });
  }
  function postSaveScan(req, res) {
    readBodyBuf(req, res, MAX_SCAN_BODY, (buf) => {
      let raw = buf;
      // Support raw gzipped .dsscan.json.gz uploads directly
      if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
        try { raw = zlib.gunzipSync(buf); } catch (e) { return badRequest(res, 'invalid gzip archive'); }
      }
      const text = raw.toString('utf8');
      let b;
      try { b = JSON.parse(text || '{}'); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      if (!isObj(b)) return badRequest(res, 'body must be an object');
      // If a raw exported .dsscan.json file was posted directly, wrap it as { archive: b }
      const payload = b.format === 'driveshelf-scan' && isObj(b.tree) ? { archive: b } : b;
      const r = files.saveScan(payload);
      if (r.ok) return json(res, 201, { scan: r.scan });
      if (r.error === 'not-found') return json(res, 404, { error: 'not-found', detail: r.detail });
      return badRequest(res, r.detail || r.error);
    });
  }
  function patchScanMeta(req, res, id) {
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text || '{}'); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      if (!isObj(b)) return badRequest(res, 'body must be an object');
      const updated = files.updateScanMeta(id, b);
      if (!updated) return err(res, 404, 'not-found');
      return json(res, 200, { scan: updated });
    });
  }
  function putFileColors(req, res) {
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text || '{}'); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      if (!isObj(b)) return badRequest(res, 'body must be an object');
      return json(res, 200, files.setColors(b));
    });
  }
  function postDupVerify(req, res) {
    readBody(req, res, (text) => {
      let b;
      try { b = JSON.parse(text || '{}'); } catch (e) { return badRequest(res, 'body is not valid JSON'); }
      if (!isObj(b) || typeof b.root !== 'string' || !b.root) return badRequest(res, 'root is required');
      const r = files.startDupVerify(b.root, { path: b.path || '', minSize: b.minSize });
      if (!r.ok) return json(res, r.error === 'busy' ? 409 : 404, r);
      return json(res, 202, r);
    });
  }
  const INLINE_MIME = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
    mov: 'video/quicktime', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
    m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/opus',
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
    csv: 'text/plain; charset=utf-8', json: 'text/plain; charset=utf-8', xml: 'text/plain; charset=utf-8',
    ini: 'text/plain; charset=utf-8', cfg: 'text/plain; charset=utf-8', conf: 'text/plain; charset=utf-8',
    yaml: 'text/plain; charset=utf-8', yml: 'text/plain; charset=utf-8', nfo: 'text/plain; charset=utf-8',
    sh: 'text/plain; charset=utf-8', py: 'text/plain; charset=utf-8', c: 'text/plain; charset=utf-8',
    h: 'text/plain; charset=utf-8', js: 'text/plain; charset=utf-8', ts: 'text/plain; charset=utf-8',
    css: 'text/plain; charset=utf-8', sql: 'text/plain; charset=utf-8',
  };
  function sendLiveFile(req, res, root, relPath, forceDownload) {
    const info = files.resolveLiveFile(root, relPath);
    if (!info) return err(res, 404, 'not-found');
    const inlineMime = INLINE_MIME[info.ext] || null;
    const asAttach = !!forceDownload || !inlineMime;
    const contentType = asAttach ? 'application/octet-stream' : inlineMime;
    const safeName = info.name.replace(/["\\\r\n]/g, '_');
    const disp = `${asAttach ? 'attachment' : 'inline'}; filename="${safeName}"`;
    const baseHeaders = {
      'Content-Type': contentType,
      'Content-Disposition': disp,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    const total = info.size;
    const range = req.headers.range;
    if (range && total > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
      let end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (!m[1]) end = total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1,
      });
      if (req.method === 'HEAD') return res.end();
      const s = fs.createReadStream(info.absPath, { start, end });
      s.on('error', () => { if (!res.headersSent) err(res, 500, 'server'); else res.end(); });
      return s.pipe(res);
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(info.absPath);
    s.on('error', () => { if (!res.headersSent) err(res, 500, 'server'); else res.end(); });
    return s.pipe(res);
  }
  function sendExport(req, res, ref, format, relPath) {
    const exp = files.exportScan(ref, format || 'json', relPath || '');
    if (!exp) return err(res, 404, 'not-found');
    return send(res, 200, req.method === 'HEAD' ? undefined : exp.body, {
      'Content-Type': exp.contentType,
      'Content-Disposition': `attachment; filename="${exp.filename}"`,
    });
  }

  // The collector script is embedded in index.html as <script type="text/plain" id="ds-collector">.
  function collectorScript() {
    const html = getIndex();
    const open = '<script type="text/plain" id="ds-collector">';
    const a = html.indexOf(open);
    if (a < 0) return null;
    const from = a + open.length;
    const z = html.indexOf('</script>', from);
    if (z < 0) return null;
    return html.slice(from, z).replace(/^\r?\n/, '');
  }

  // ---- routing ----
  function route(req, res) {
    const p = req.url.split('?')[0]; // raw path: no normalisation, never mapped to files
    const read = req.method === 'GET' || req.method === 'HEAD';

    if (!originOk(req)) return err(res, 403, 'origin');
    if (p !== '/api/health' && !authOk(req)) {
      return json(res, 401, { error: 'auth' }, { 'WWW-Authenticate': 'Basic realm="DriveShelf"' });
    }

    if (p === '/' || p === '/index.html') {
      if (!read) return err(res, 405, 'method');
      return send(res, 200, req.method === 'HEAD' ? undefined : renderIndex(), { 'Content-Type': 'text/html; charset=utf-8' });
    }
    if (p === '/collect.sh') {
      if (!read) return err(res, 405, 'method');
      const script = collectorScript();
      if (script === null) return err(res, 404, 'not-found');
      return send(res, 200, req.method === 'HEAD' ? undefined : script, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!p.startsWith('/api/')) return err(res, 404, 'not-found');

    if (p === '/api/health') {
      if (!read) return err(res, 405, 'method');
      return json(res, 200, { ok: true, version: VERSION });
    }
    if (p === '/api/data') {
      if (req.method === 'PUT') return putData(req, res);
      if (!read) return err(res, 405, 'method');
      const etag = '"' + doc.rev + '"';
      if (req.headers['if-none-match'] === etag) return send(res, 304, undefined, { ETag: etag });
      return json(res, 200, { rev: doc.rev, savedAt: doc.savedAt, state: doc.state, layouts: doc.layouts, setup: doc.setup }, { ETag: etag });
    }
    if (p === '/api/nas') {
      if (req.method === 'PUT') return putNas(req, res);
      if (!read) return err(res, 405, 'method');
      return json(res, 200, nasView());
    }
    if (p === '/api/files') {
      if (!read) return err(res, 405, 'method');
      return json(res, 200, files.status());
    }
    if (p === '/api/files/scan') {
      if (req.method !== 'POST') return err(res, 405, 'method');
      return postFilesScan(req, res);
    }
    if (p === '/api/files/cancel') {
      if (req.method !== 'POST') return err(res, 405, 'method');
      req.resume();
      return json(res, 200, { job: files.cancel() });
    }
    if (p === '/api/files/tree') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const ref = fileRef(q);
      const hasExt = q.has('fileLimit') || q.has('fileOffset') || q.has('dirLimit') || q.has('dirOffset') || q.has('sort') || q.has('order');
      const tOpts = hasExt ? {
        fileLimit: q.has('fileLimit') ? Number(q.get('fileLimit')) : undefined,
        fileOffset: q.has('fileOffset') ? Number(q.get('fileOffset')) : undefined,
        dirLimit: q.has('dirLimit') ? Number(q.get('dirLimit')) : undefined,
        dirOffset: q.has('dirOffset') ? Number(q.get('dirOffset')) : undefined,
        sort: q.get('sort') || undefined,
        order: q.get('order') || undefined,
      } : undefined;
      const out = files.tree(ref, q.get('path') || '', Number(q.get('depth')) || 1, tOpts);
      if (!out) return err(res, 404, 'not-found');
      return json(res, 200, out);
    }
    if (p === '/api/files/report') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const out = files.report(fileRef(q), { allTypes: q.get('allTypes') === '1' });
      if (!out) return err(res, 404, 'not-found');
      return json(res, 200, out);
    }
    if (p === '/api/files/treemap') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const out = files.treemap(fileRef(q), q.get('path') || '', {
        metric: q.get('metric') || 'a',
        maxNodes: Number(q.get('maxNodes')) || 30000,
        foldersOnly: q.get('foldersOnly') === '1',
      });
      if (!out) return err(res, 404, 'not-found');
      return json(res, 200, out);
    }
    if (p === '/api/files/search') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const out = files.search(fileRef(q), {
        path: q.get('path') || '',
        q: q.get('q') || '',
        exclude: q.get('exclude') || '',
        matchPath: q.get('matchPath') !== '0',
        regex: q.get('regex') === '1',
        ext: q.get('ext') || '',
        kind: q.get('kind') || 'files',
        minSize: q.get('minSize'),
        maxSize: q.get('maxSize'),
        minMtime: q.get('minMtime'),
        maxMtime: q.get('maxMtime'),
        sort: q.get('sort') || 'a',
        order: q.get('order') || 'desc',
        limit: Number(q.get('limit')) || 200,
        offset: Number(q.get('offset')) || 0,
      });
      if (!out) return err(res, 404, 'not-found');
      if (out.error) return badRequest(res, out.detail || out.error);
      return json(res, 200, out);
    }
    if (p === '/api/files/insights') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const out = files.insights(fileRef(q), q.get('path') || '');
      if (!out) return err(res, 404, 'not-found');
      return json(res, 200, out);
    }
    if (p === '/api/files/dups/verify') {
      if (req.method !== 'POST') return err(res, 405, 'method');
      return postDupVerify(req, res);
    }
    if (p === '/api/files/dups/status') {
      if (!read) return err(res, 405, 'method');
      return json(res, 200, files.dupVerifyStatus());
    }
    if (p === '/api/files/dups/cancel') {
      if (req.method !== 'POST') return err(res, 405, 'method');
      req.resume();
      return json(res, 200, files.cancelDupVerify());
    }
    if (p === '/api/files/compare') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      const out = files.compareScans(q.get('a') || '', q.get('b') || '', q.get('path') || '');
      if (!out) return err(res, 404, 'not-found');
      return json(res, 200, out);
    }
    if (p === '/api/files/export') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      return sendExport(req, res, fileRef(q), q.get('format') || 'json', q.get('path') || '');
    }
    if (p === '/api/files/raw') {
      if (!read) return err(res, 405, 'method');
      const q = new URL(req.url, 'http://x').searchParams;
      return sendLiveFile(req, res, q.get('root') || '', q.get('path') || '', q.get('download') === '1');
    }
    if (p === '/api/files/colors') {
      if (req.method === 'PUT') return putFileColors(req, res);
      if (!read) return err(res, 405, 'method');
      return json(res, 200, files.getColors());
    }
    if (p === '/api/files/scans') {
      if (req.method === 'POST') return postSaveScan(req, res);
      if (!read) return err(res, 405, 'method');
      return json(res, 200, { scans: files.listScans() });
    }
    const fse = /^\/api\/files\/scans\/([^/]+)\/export$/.exec(p);
    if (fse) {
      if (!read) return err(res, 405, 'method');
      let id;
      try { id = decodeURIComponent(fse[1]); } catch (e) { return err(res, 404, 'not-found'); }
      const q = new URL(req.url, 'http://x').searchParams;
      return sendExport(req, res, { scanId: id }, q.get('format') || 'json', q.get('path') || '');
    }
    const fsm = /^\/api\/files\/scans\/([^/]+)$/.exec(p);
    if (fsm) {
      let id;
      try { id = decodeURIComponent(fsm[1]); } catch (e) { return err(res, 404, 'not-found'); }
      if (read) {
        const d = files.getScanDetail(id);
        if (!d) return err(res, 404, 'not-found');
        return json(res, 200, { scan: d });
      }
      if (req.method === 'PATCH') return patchScanMeta(req, res, id);
      if (req.method === 'DELETE') {
        req.resume();
        return files.deleteScan(id) ? json(res, 200, { ok: true }) : err(res, 404, 'not-found');
      }
      return err(res, 405, 'method');
    }
    const sm = /^\/api\/nas\/([^/]+)\/(scan|space)$/.exec(p);
    if (sm) {
      if (req.method !== 'POST') return err(res, 405, 'method');
      let id;
      try { id = decodeURIComponent(sm[1]); } catch (e) { return err(res, 404, 'not-found'); }
      return scanNas(req, res, id, sm[2] === 'space' ? 'space' : undefined);
    }
    err(res, 404, 'not-found');
  }

  return http.createServer((req, res) => {
    try { route(req, res); } catch (e) {
      console.error(e);
      if (!res.headersSent) err(res, 500, 'server');
      else res.end();
    }
  });
}

module.exports = { createServer, VERSION };

if (require.main === module) {
  const port = Number(process.env.PORT) || 8484;
  const dataDir = process.env.DATA_DIR || '/data';
  const indexPath = process.env.INDEX_PATH || path.join(__dirname, '..', 'index.html');
  fs.mkdirSync(dataDir, { recursive: true });
  const scanDir = process.env.SCAN_DIR || '/scan';
  const server = createServer({ dataDir, indexPath, scanDir, password: process.env.DRIVESHELF_PASSWORD || '' });
  server.listen(port, '0.0.0.0', () => {
    console.log(`DriveShelf ${VERSION} listening on :${port}, data in ${dataDir}, file scans from ${scanDir}, auth ${process.env.DRIVESHELF_PASSWORD ? 'on' : 'off'}`);
  });
  const stop = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
