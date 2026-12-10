'use strict';
// File view: a read-only walk of the folders mounted under the scan folder (/scan by default), WizTree style.
// Each folder mounted there is a "root" (for example /mnt/tank mounted at /scan/tank).
// A scan keeps the full folder & file tree (up to MAX_STORED_FILES), biggest files, totals by file type,
// and supports full search, cushion treemap queries, insights, scan comparison, and verbose persistent
// scan archives under <dataDir>/scans/ so offline/disconnected RAID pools stay browsable and searchable.
// Nothing here modifies anything inside the scan folder.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const cp = require('node:child_process');
const blake3 = require('./blake3');

const DIR_FILES = 24; // default biggest files returned per folder by legacy tree()
const TOP_FILES = 200; // biggest files kept for the whole root
const MAX_TYPES = 4000; // distinct file types tracked; any beyond go into "(other types)"
const MAX_STORED_FILES = 1500000; // safety ceiling on individual file records kept per scan
const WORKERS = 32; // folders read at once in JS fallback
const STAT_BATCH = 128; // lstat calls in flight per folder in JS fallback
const SYSTEM_SKIP_DIRS = ['.ix-apps', 'ix-apps', 'ix-applications', '.system'];
const SYSTEM_SKIP_SET = new Set(SYSTEM_SKIP_DIRS);
const KIDS_MAX = 300; // default subfolders returned per folder by legacy tree()
const KIDS_NESTED = 40; // subfolders of each subfolder when depth is 2
const ERR_SAMPLES = 20;
const ARCHIVE_CACHE_MAX = 4; // LRU cache size for loaded saved archives
const ROOT_RE = /^[^/\\\0]{1,255}$/;
const SCAN_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 && name.length - i <= 12 ? name.slice(i + 1).toLowerCase() : '';
};

// A folder: n name, a allocated bytes, s logical bytes, f files, d subfolders (all below it, once summed),
// m max mtime (epoch seconds), k subfolders, t own files [[name, a, s, m]], o overflow files {a, s, f}, e 1 when unreadable.
const newDir = (n) => ({ n, a: 0, s: 0, f: 0, d: 0, m: 0, k: [], t: [], o: { a: 0, s: 0, f: 0 }, e: 0 });

// Keeps the `max` largest items of arr (sorted, largest first) by item[key].
// Returns the item that didn't make it (the new one, or the one it pushed out), or null.
function keepTop(arr, item, key, max) {
  if (arr.length >= max && item[key] <= arr[arr.length - 1][key]) return item;
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m][key] >= item[key]) lo = m + 1; else hi = m; }
  arr.splice(lo, 0, item);
  return arr.length > max ? arr.pop() : null;
}

// Convert glob (* and ?) to case-insensitive RegExp; plain strings use fast .includes().
function compileTerm(term) {
  const low = term.toLowerCase();
  if (low.includes('*') || low.includes('?')) {
    const esc = low.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp('^' + esc + '$', 'i');
    return (s) => re.test(s);
  }
  return (s) => s.toLowerCase().includes(low);
}

function buildMatcher(query, useRegex) {
  const raw = String(query || '').trim();
  if (!raw) return { ok: true, fn: null };
  if (useRegex) {
    try {
      const re = new RegExp(raw, 'i');
      return { ok: true, fn: (s) => re.test(s) };
    } catch (e) {
      return { ok: false, error: 'invalid-regex', detail: e.message };
    }
  }
  const terms = raw.split(/\s+/).filter(Boolean).map(compileTerm);
  return { ok: true, fn: (s) => terms.every((fn) => fn(s)) };
}

function findDir(tree, rel) {
  let d = tree;
  const parts = String(rel || '').split('/').filter(Boolean);
  for (const p of parts) {
    d = d.k.find((k) => k.n === p);
    if (!d) return null;
  }
  return { dir: d, parts };
}

// Sum sizes bottom up, without recursion (folder trees can be deep), and rebuild types/top if needed.
function finalizeTree(tree) {
  const order = [];
  const stack = [tree];
  while (stack.length) {
    const d = stack.pop();
    order.push(d);
    for (const k of d.k) stack.push(k);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const d = order[i];
    if (d.t.length > 1) d.t.sort((x, y) => y[1] - x[1] || y[2] - x[2]);
    let a = d.o.a, s = d.o.s, m = d.m || 0;
    for (const t of d.t) {
      a += t[1]; s += t[2];
      if ((t[3] || 0) > m) m = t[3] || 0;
    }
    let f = d.t.length + (d.o.f || 0), n = d.k.length;
    for (const k of d.k) {
      a += k.a; s += k.s; f += k.f; n += k.d;
      if ((k.m || 0) > m) m = k.m || 0;
    }
    d.k.sort((x, y) => y.a - x.a || y.s - x.s);
    d.a = a; d.s = s; d.f = f; d.d = n; d.m = m;
  }
}

function rebuildIndexFromTree(tree) {
  const top = [];
  const types = new Map();
  const stack = [[tree, '']];
  while (stack.length) {
    const [d, rel] = stack.pop();
    for (const t of d.t) {
      const [name, a, s, m] = t;
      keepTop(top, [rel + '/' + name, a, s, m || 0], 1, TOP_FILES);
      let ext = extOf(name);
      if (!types.has(ext) && types.size >= MAX_TYPES) ext = '(other types)';
      const ty = types.get(ext) || types.set(ext, { a: 0, s: 0, f: 0 }).get(ext);
      ty.a += a; ty.s += s; ty.f++;
    }
    for (const k of d.k) stack.push([k, rel + '/' + k.n]);
  }
  return {
    top,
    types: [...types.entries()].map(([ext, v]) => ({ ext, ...v })).sort((x, y) => y.a - x.a),
  };
}

// Validate and normalize a deserialized tree node (iterative, safe against malformed JSON).
function normalizeTree(raw, fallbackName) {
  if (!isObj(raw)) return null;
  const toDir = (src, defName) => {
    const d = newDir(typeof src.n === 'string' && src.n ? src.n.slice(0, 255) : defName);
    d.m = Number.isFinite(+src.m) ? Math.max(0, Math.floor(+src.m)) : 0;
    d.e = src.e ? 1 : 0;
    if (isObj(src.o)) {
      d.o = {
        a: Math.max(0, Number(src.o.a) || 0),
        s: Math.max(0, Number(src.o.s) || 0),
        f: Math.max(0, Math.floor(Number(src.o.f) || 0)),
      };
    }
    if (Array.isArray(src.t)) {
      for (const item of src.t) {
        if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
        d.t.push([
          item[0].slice(0, 512),
          Math.max(0, Number(item[1]) || 0),
          Math.max(0, Number(item[2]) || 0),
          Math.max(0, Math.floor(Number(item[3]) || 0)),
        ]);
      }
    }
    return d;
  };
  const root = toDir(raw, fallbackName || 'root');
  const stack = [[raw, root]];
  let totalDirs = 1;
  while (stack.length) {
    const [src, dst] = stack.pop();
    if (!Array.isArray(src.k)) continue;
    for (const child of src.k) {
      if (!isObj(child) || totalDirs > 2000000) continue;
      const kd = toDir(child, 'dir');
      dst.k.push(kd);
      totalDirs++;
      stack.push([child, kd]);
    }
  }
  finalizeTree(root);
  return root;
}

// Parse RFC-4180 CSV line (handles quoted fields with embedded commas and doubled quotes).
function parseCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function csvEsc(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Parse a WizTree CSV export into a DriveShelf scan tree.
function parseWizTreeCsv(csvText, fallbackRoot) {
  const lines = String(csvText || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let headerIdx = -1, cols = null;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const l = lines[i].trim();
    if (!l) continue;
    const f = parseCsvLine(l).map((x) => x.trim().toLowerCase());
    if (f.includes('file name') && f.includes('size')) {
      headerIdx = i;
      cols = {
        name: f.indexOf('file name'),
        size: f.indexOf('size'),
        alloc: f.indexOf('allocated'),
        mod: f.indexOf('modified'),
        files: f.indexOf('files'),
      };
      break;
    }
  }
  if (headerIdx < 0) return null;

  let rootName = fallbackRoot || 'imported';
  const root = newDir(rootName);
  const dirMap = new Map([['', root]]);
  const ensureDir = (parts) => {
    let cur = root, key = '';
    for (const seg of parts) {
      key = key ? key + '/' + seg : seg;
      let next = dirMap.get(key);
      if (!next) {
        next = newDir(seg);
        cur.k.push(next);
        dirMap.set(key, next);
      }
      cur = next;
    }
    return cur;
  };

  let prefix = null;
  let stored = 0;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l || !l.trim()) continue;
    const f = parseCsvLine(l);
    let rawPath = (f[cols.name] || '').trim();
    if (!rawPath) continue;
    const isFolder = rawPath.endsWith('\\') || rawPath.endsWith('/');
    const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (prefix === null) {
      // First row in WizTree CSV is typically the scanned root (e.g. C:\ or /mnt/tank/)
      prefix = norm;
      const base = norm.replace(/^[A-Za-z]:/, '').split('/').filter(Boolean).pop() || norm.replace(/[:/]/g, '') || rootName;
      root.n = base;
      rootName = base;
      if (isFolder) continue;
    }
    let rel = norm;
    if (prefix && (rel === prefix || rel.startsWith(prefix + '/'))) {
      rel = rel.slice(prefix.length).replace(/^\/+/, '');
    } else {
      rel = rel.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '');
    }
    if (!rel) continue;
    const segs = rel.split('/').filter(Boolean);
    const s = Math.max(0, Number(f[cols.size]) || 0);
    const a = cols.alloc >= 0 && f[cols.alloc] !== '' ? Math.max(0, Number(f[cols.alloc]) || 0) : s;
    const modRaw = cols.mod >= 0 ? (f[cols.mod] || '').trim() : '';
    const modMs = modRaw ? Date.parse(modRaw.replace(/\//g, '-')) : NaN;
    const m = Number.isFinite(modMs) && modMs > 0 ? Math.floor(modMs / 1000) : 0;

    if (isFolder) {
      const d = ensureDir(segs);
      if (m > d.m) d.m = m;
    } else {
      const fname = segs.pop();
      const parent = ensureDir(segs);
      if (stored < MAX_STORED_FILES) {
        parent.t.push([fname, a, s, m]);
        stored++;
      } else {
        parent.o.a += a; parent.o.s += s; parent.o.f++;
      }
    }
  }
  finalizeTree(root);
  const { top, types } = rebuildIndexFromTree(root);
  return { rootName, tree: root, top, types };
}

function serializeCsv(scan) {
  const lines = ['File Name,Size,Allocated,Modified,Attributes,Files,Folders'];
  const fmtDate = (sec) => {
    if (!sec) return '';
    const d = new Date(sec * 1000);
    return isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
  };
  const rootPrefix = '/' + scan.root;
  const stack = [[scan.tree, rootPrefix]];
  while (stack.length) {
    const [d, p] = stack.pop();
    lines.push([csvEsc(p + '/'), d.s, d.a, fmtDate(d.m), 'D', d.f, d.d].join(','));
    for (const f of d.t) {
      lines.push([csvEsc(p + '/' + f[0]), f[2], f[1], fmtDate(f[3]), '', 0, 0].join(','));
    }
    for (let i = d.k.length - 1; i >= 0; i--) {
      stack.push([d.k[i], p + '/' + d.k[i].n]);
    }
  }
  return lines.join('\r\n') + '\r\n';
}

// Binary max-heap helper for O(N log N) treemap best-first expansion.
function heapPush(h, item) {
  h.push(item);
  let i = h.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (h[p].pri >= h[i].pri) break;
    const tmp = h[p]; h[p] = h[i]; h[i] = tmp;
    i = p;
  }
}
function heapPop(h) {
  const top = h[0];
  const last = h.pop();
  if (h.length) {
    h[0] = last;
    let i = 0;
    const n = h.length;
    while (true) {
      let best = i;
      const l = i * 2 + 1, r = l + 1;
      if (l < n && h[l].pri > h[best].pri) best = l;
      if (r < n && h[r].pri > h[best].pri) best = r;
      if (best === i) break;
      const tmp = h[i]; h[i] = h[best]; h[best] = tmp;
      i = best;
    }
  }
  return top;
}

function createFiles(opts) {
  const scanDir = path.resolve(opts.scanDir);
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : null;
  const scansDir = dataDir ? path.join(dataDir, 'scans') : null;
  const indexFile = scansDir ? path.join(scansDir, 'index.json') : null;
  const colorsFile = dataDir ? path.join(dataDir, 'file-colors.json') : null;
  const now = opts.now || Date.now;
  const maxStoredFiles = opts.maxStoredFiles || MAX_STORED_FILES;
  const nativeBinOpt = opts.nativeBin !== undefined ? opts.nativeBin : path.join(__dirname, 'ds-scan');
  const hashBinOpt = opts.hashBin !== undefined ? opts.hashBin : path.join(__dirname, 'ds-hash');

  function findNativeBin() {
    if (!nativeBinOpt) return null;
    try { fs.accessSync(nativeBinOpt, fs.constants.X_OK); return nativeBinOpt; } catch (e) { return null; }
  }
  function findHashBin() {
    if (!hashBinOpt) return null;
    try { fs.accessSync(hashBinOpt, fs.constants.X_OK); return hashBinOpt; } catch (e) { return null; }
  }

  const results = new Map(); // root -> finished live scan
  const archiveCache = new Map(); // scanId -> loaded full archive (LRU order)
  let job = null; // the running or last scan
  let dupJob = null; // the running or last BLAKE3 duplicate verification job

  if (scansDir) {
    try { fs.mkdirSync(scansDir, { recursive: true }); } catch (e) { /* best effort */ }
  }

  // ---- persistent archive index ----
  let scanIndex = [];
  function loadScanIndex() {
    if (!indexFile) return [];
    let raw;
    try { raw = fs.readFileSync(indexFile, 'utf8'); } catch (e) { return []; }
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((x) => isObj(x) && typeof x.id === 'string') : [];
    } catch (e) {
      return [];
    }
  }
  function writeScanIndex() {
    if (!indexFile) return;
    fs.mkdirSync(scansDir, { recursive: true });
    const tmp = indexFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(scanIndex));
    fs.renameSync(tmp, indexFile);
  }
  scanIndex = loadScanIndex();

  // ---- persistent file-type colors ----
  function loadColors() {
    if (!colorsFile) return { ext: {}, groups: {} };
    let raw;
    try { raw = fs.readFileSync(colorsFile, 'utf8'); } catch (e) { return { ext: {}, groups: {} }; }
    try {
      const d = JSON.parse(raw);
      return cleanColors(d);
    } catch (e) {
      return { ext: {}, groups: {} };
    }
  }
  function cleanColors(d) {
    const out = { ext: {}, groups: {} };
    if (!isObj(d)) return out;
    if (isObj(d.ext)) {
      let n = 0;
      for (const [k, v] of Object.entries(d.ext)) {
        if (n >= 2000) break;
        const ek = String(k).toLowerCase().replace(/^\./, '').slice(0, 24);
        if (typeof v === 'string' && HEX_RE.test(v)) { out.ext[ek] = v.toLowerCase(); n++; }
      }
    }
    if (isObj(d.groups)) {
      let n = 0;
      for (const [k, v] of Object.entries(d.groups)) {
        if (n >= 100) break;
        const gk = String(k).slice(0, 40);
        if (typeof v === 'string' && HEX_RE.test(v)) { out.groups[gk] = v.toLowerCase(); n++; }
      }
    }
    if (Array.isArray(d.rules)) {
      const rules = [];
      for (const r of d.rules.slice(0, 64)) {
        if (!isObj(r) || typeof r.color !== 'string' || !HEX_RE.test(r.color)) continue;
        const exts = Array.isArray(r.exts)
          ? [...new Set(r.exts.map((e) => String(e || '').trim().toLowerCase().replace(/^\./, '').slice(0, 24)).filter(Boolean))].slice(0, 200)
          : [];
        rules.push({ color: r.color.toLowerCase(), exts });
      }
      out.rules = rules;
    }
    return out;
  }
  let fileColors = loadColors();
  function getColors() {
    const c = { ext: { ...fileColors.ext }, groups: { ...fileColors.groups } };
    if (Array.isArray(fileColors.rules)) c.rules = fileColors.rules.map((r) => ({ color: r.color, exts: [...r.exts] }));
    return c;
  }
  function setColors(raw) {
    fileColors = cleanColors(raw);
    if (colorsFile) {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = colorsFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(fileColors));
      fs.renameSync(tmp, colorsFile);
    }
    return getColors();
  }

  function cachePut(id, scan) {
    if (archiveCache.has(id)) archiveCache.delete(id);
    archiveCache.set(id, scan);
    while (archiveCache.size > ARCHIVE_CACHE_MAX) {
      const oldest = archiveCache.keys().next().value;
      archiveCache.delete(oldest);
    }
  }

  function loadArchivedScan(id) {
    if (!scansDir || !SCAN_ID_RE.test(String(id || ''))) return null;
    if (archiveCache.has(id)) {
      const hit = archiveCache.get(id);
      archiveCache.delete(id);
      archiveCache.set(id, hit);
      return hit;
    }
    const fp = path.join(scansDir, id + '.dsscan.json.gz');
    let gz;
    try { gz = fs.readFileSync(fp); } catch (e) { return null; }
    try {
      const doc = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
      const tree = normalizeTree(doc.tree, (doc.meta && doc.meta.root) || 'root');
      if (!tree) return null;
      const idx = (!Array.isArray(doc.types) || !Array.isArray(doc.top)) ? rebuildIndexFromTree(tree) : null;
      const scan = {
        scanId: id,
        root: (doc.meta && doc.meta.root) || tree.n,
        at: (doc.meta && doc.meta.scannedAt) || (doc.meta && doc.meta.savedAt) || new Date(now()).toISOString(),
        ms: (doc.meta && doc.meta.ms) || 0,
        meta: doc.meta || { id },
        poolInfo: doc.poolInfo || null,
        datasets: doc.datasets || null,
        colors: doc.colors || null,
        verifiedDups: isObj(doc.verifiedDups) ? doc.verifiedDups : null,
        errors: Number(doc.errors) || 0,
        errSamples: Array.isArray(doc.errSamples) ? doc.errSamples : [],
        tree,
        top: Array.isArray(doc.top) ? doc.top : idx.top,
        types: Array.isArray(doc.types) ? doc.types : idx.types,
      };
      cachePut(id, scan);
      return scan;
    } catch (e) {
      return null;
    }
  }

  // Resolve either a live root name, { root }, { scanId }, or "scan:<id>" / "root:<name>"
  function resolveScan(ref) {
    if (!ref) return null;
    if (typeof ref === 'string') {
      if (ref.startsWith('scan:')) return loadArchivedScan(ref.slice(5));
      if (ref.startsWith('root:')) return results.get(ref.slice(5)) || null;
      return results.get(ref) || null;
    }
    if (isObj(ref)) {
      if (ref.scanId) return loadArchivedScan(ref.scanId);
      if (ref.root) return results.get(ref.root) || null;
    }
    return null;
  }

  function roots() {
    let ents;
    try { ents = fs.readdirSync(scanDir, { withFileTypes: true }); } catch (e) { return []; }
    return ents.filter((d) => d.isDirectory() && ROOT_RE.test(d.name) && d.name !== '.' && d.name !== '..')
      .map((d) => d.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  const jobView = (j) => j && {
    root: j.root, state: j.state, engine: j.engine || 'js', skipSystem: j.skipSystem !== false,
    startedAt: j.startedAt, finishedAt: j.finishedAt || null,
    files: j.files, dirs: j.dirs, alloc: j.alloc, size: j.size, errors: j.errors, current: j.current, detail: j.detail || null,
  };
  const summary = (r) => r && {
    at: r.at, ms: r.ms, engine: r.engine || 'js', skipSystem: r.skipSystem !== false,
    files: r.tree.f, dirs: r.tree.d, alloc: r.tree.a, size: r.tree.s, errors: r.errors,
  };

  function listScans() {
    return scanIndex.slice().sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
  }

  function status() {
    return {
      scanDir,
      nativeScanner: !!findNativeBin(),
      roots: roots().map((name) => ({ name, last: summary(results.get(name)) || null })),
      job: jobView(job),
      scans: listScans(),
    };
  }

  // Starts a scan of one root. Returns {ok:true, job} or {ok:false, error}.
  function start(root, scanOpts) {
    if (typeof root !== 'string' || !roots().includes(root)) return { ok: false, error: 'no-root' };
    if (job && job.state === 'running') return { ok: false, error: 'busy', job: jobView(job) };
    const skipSystem = !isObj(scanOpts) || scanOpts.skipSystem !== false;
    const bin = findNativeBin();
    const j = {
      root, state: 'running', engine: bin ? 'native' : 'js', skipSystem,
      startedAt: new Date(now()).toISOString(), files: 0, dirs: 0, alloc: 0, size: 0,
      errors: 0, current: '', cancel: false, proc: null,
    };
    job = j;
    const run = bin ? walkNative(j, bin, skipSystem) : walkJs(j, skipSystem);
    run.then((r) => {
      j.proc = null;
      if (j.cancel) { j.state = 'cancelled'; } else { results.set(root, r); j.state = 'done'; }
      j.finishedAt = new Date(now()).toISOString();
    }, (e) => {
      j.proc = null;
      if (j.cancel) { j.state = 'cancelled'; } else { j.state = 'failed'; j.detail = String((e && e.message) || e); }
      j.finishedAt = new Date(now()).toISOString();
    });
    return { ok: true, job: jobView(j) };
  }

  function cancel() {
    if (job && job.state === 'running') {
      job.cancel = true;
      if (job.proc) { try { job.proc.kill('SIGTERM'); } catch (e) { /* already exited */ } }
    }
    return jobView(job);
  }

  // Native multi-threaded C scanner (openat/fstatat): streams compact binary records into Node.
  function walkNative(j, binPath, skipSystem) {
    const t0 = now();
    const base = path.join(scanDir, j.root);
    const tree = newDir(j.root);
    const dirs = [tree];
    const dirPaths = [''];
    const top = []; // [rel path, a, s, m]
    const types = new Map(); // ext -> {a, s, f}
    const seen = new Set(); // dev:ino for nlink > 1
    const errSamples = [];
    let storedFiles = 0;
    const fail = (rel, code) => {
      j.errors++;
      if (errSamples.length < ERR_SAMPLES) errSamples.push({ path: rel || '/', error: code || 'error' });
    };

    const args = [];
    if (skipSystem) {
      for (const s of SYSTEM_SKIP_DIRS) { args.push('-x', s); }
    }
    args.push(base);

    return new Promise((resolve, reject) => {
      const proc = cp.spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      j.proc = proc;
      let rem = null;
      let errText = '';

      proc.stderr.on('data', (c) => { if (errText.length < 1000) errText += c.toString('utf8'); });
      proc.on('error', (e) => reject(e));

      proc.stdout.on('data', (chunk) => {
        if (j.cancel) return;
        const buf = rem ? Buffer.concat([rem, chunk]) : chunk;
        const len = buf.length;
        let off = 0;

        while (off < len) {
          const tag = buf[off];
          if (tag === 0x46) { // 'F' file record
            if (off + 26 > len) break;
            const link = buf[off + 25];
            const hdrEnd = off + 26 + (link ? 16 : 0);
            if (hdrEnd + 2 > len) break;
            const nlen = buf.readUInt16LE(hdrEnd);
            const recEnd = hdrEnd + 2 + nlen;
            if (recEnd > len) break;

            const dirId = buf.readUInt32LE(off + 1);
            let a = buf.readDoubleLE(off + 5);
            let s = buf.readDoubleLE(off + 13);
            const m = buf.readUInt32LE(off + 21);
            if (link) {
              const key = buf.readBigUInt64LE(off + 26) + ':' + buf.readBigUInt64LE(off + 34);
              if (seen.has(key)) { a = 0; s = 0; } else seen.add(key);
            }
            const name = buf.toString('utf8', hdrEnd + 2, recEnd);
            const dir = dirs[dirId];
            if (dir) {
              j.files++; j.alloc += a; j.size += s;
              if (m > dir.m) dir.m = m;
              if (storedFiles < maxStoredFiles) {
                dir.t.push([name, a, s, m]);
                storedFiles++;
              } else {
                dir.o.a += a; dir.o.s += s; dir.o.f++;
              }
              if (top.length < TOP_FILES || a > top[top.length - 1][1]) {
                keepTop(top, [(dirPaths[dirId] || '') + '/' + name, a, s, m], 1, TOP_FILES);
              }
              let ext = extOf(name);
              if (!types.has(ext) && types.size >= MAX_TYPES) ext = '(other types)';
              const ty = types.get(ext) || types.set(ext, { a: 0, s: 0, f: 0 }).get(ext);
              ty.a += a; ty.s += s; ty.f++;
            }
            off = recEnd;
          } else if (tag === 0x44) { // 'D' directory record
            if (off + 11 > len) break;
            const nlen = buf.readUInt16LE(off + 9);
            const recEnd = off + 11 + nlen;
            if (recEnd > len) break;

            const parentId = buf.readUInt32LE(off + 1);
            const dirId = buf.readUInt32LE(off + 5);
            const name = buf.toString('utf8', off + 11, recEnd);
            const parent = dirs[parentId];
            if (parent) {
              const kid = newDir(name);
              parent.k.push(kid);
              dirs[dirId] = kid;
              const rel = (dirPaths[parentId] || '') + '/' + name;
              dirPaths[dirId] = rel;
              j.dirs++;
              j.current = rel;
            }
            off = recEnd;
          } else if (tag === 0x45) { // 'E' error record
            if (off + 6 > len) break;
            const clen = buf[off + 5];
            const nameOff = off + 6 + clen;
            if (nameOff + 2 > len) break;
            const nlen = buf.readUInt16LE(nameOff);
            const recEnd = nameOff + 2 + nlen;
            if (recEnd > len) break;

            const dirId = buf.readUInt32LE(off + 1);
            const code = buf.toString('ascii', off + 6, nameOff);
            const name = nlen ? buf.toString('utf8', nameOff + 2, recEnd) : '';
            const rel = dirPaths[dirId] || '';
            if (!nlen) {
              if (dirs[dirId]) dirs[dirId].e = 1;
              fail(rel || '/', code);
            } else {
              fail(rel + '/' + name, code);
            }
            off = recEnd;
          } else {
            off++;
          }
        }
        rem = off < len ? buf.subarray(off) : null;
      });

      proc.on('close', (code) => {
        if (j.cancel) { resolve(null); return; }
        if (code !== 0) { reject(new Error(errText.trim() || ('ds-scan exited with code ' + code))); return; }
        finalizeTree(tree);
        resolve({
          root: j.root, engine: 'native', skipSystem,
          at: new Date(now()).toISOString(), ms: now() - t0, tree, top, errors: j.errors, errSamples,
          types: [...types.entries()].map(([ext, v]) => ({ ext, ...v })).sort((x, y) => y.a - x.a),
        });
      });
    });
  }

  async function walkJs(j, skipSystem) {
    const t0 = now();
    const base = path.join(scanDir, j.root);
    const tree = newDir(j.root);
    const top = []; // [rel path, a, s, m]
    const types = new Map(); // ext -> {a, s, f}
    const seen = new Set(); // dev:ino of files with more than one link, counted once
    const errSamples = [];
    const queue = [[tree, base, '', 0]];
    let storedFiles = 0;
    const fail = (rel, e) => {
      j.errors++;
      if (errSamples.length < ERR_SAMPLES) errSamples.push({ path: rel || '/', error: (e && e.code) || 'error' });
    };

    async function readDir(dir, abs, rel, depth) {
      j.current = rel || '/';
      let ents;
      try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch (e) { dir.e = 1; fail(rel, e); return; }
      const files = [];
      for (const ent of ents) {
        if (j.cancel) break;
        if (ent.isDirectory()) {
          if (ent.name === '.zfs') continue;
          if (skipSystem && depth === 0 && SYSTEM_SKIP_SET.has(ent.name)) continue;
          const kid = newDir(ent.name);
          dir.k.push(kid);
          j.dirs++;
          queue.push([kid, abs + '/' + ent.name, rel + '/' + ent.name, depth + 1]);
        } else {
          files.push(ent.name);
        }
      }
      for (let i = 0; i < files.length && !j.cancel; i += STAT_BATCH) {
        const batch = files.slice(i, i + STAT_BATCH);
        const stats = await Promise.all(batch.map((n) => fsp.lstat(abs + '/' + n, { bigint: false }).catch((e) => e)));
        stats.forEach((st, x) => {
          const name = batch[x];
          if (st instanceof Error) { fail(rel + '/' + name, st); return; }
          let a = st.blocks != null ? st.blocks * 512 : st.size;
          let s = st.size;
          const m = st.mtimeMs ? Math.floor(st.mtimeMs / 1000) : 0;
          if (st.nlink > 1) {
            const key = st.dev + ':' + st.ino;
            if (seen.has(key)) { a = 0; s = 0; } else seen.add(key);
          }
          j.files++; j.alloc += a; j.size += s;
          if (m > dir.m) dir.m = m;
          if (storedFiles < maxStoredFiles) {
            dir.t.push([name, a, s, m]);
            storedFiles++;
          } else {
            dir.o.a += a; dir.o.s += s; dir.o.f++;
          }
          if (top.length < TOP_FILES || a > top[top.length - 1][1]) {
            keepTop(top, [rel + '/' + name, a, s, m], 1, TOP_FILES);
          }
          let ext = extOf(name);
          if (!types.has(ext) && types.size >= MAX_TYPES) ext = '(other types)';
          const ty = types.get(ext) || types.set(ext, { a: 0, s: 0, f: 0 }).get(ext);
          ty.a += a; ty.s += s; ty.f++;
        });
      }
    }

    let active = 0;
    await new Promise((resolve) => {
      const pump = () => {
        if (j.cancel) { queue.length = 0; }
        while (active < WORKERS && queue.length) {
          const [dir, abs, rel, depth] = queue.pop();
          active++;
          readDir(dir, abs, rel, depth).catch((e) => fail(rel, e)).finally(() => { active--; pump(); });
        }
        if (!active && !queue.length) resolve();
      };
      pump();
    });

    finalizeTree(tree);
    return {
      root: j.root, engine: 'js', skipSystem,
      at: new Date(now()).toISOString(), ms: now() - t0, tree, top, errors: j.errors, errSamples,
      types: [...types.entries()].map(([ext, v]) => ({ ext, ...v })).sort((x, y) => y.a - x.a),
    };
  }

  // The folder at rel ("" or "/a/b") of a finished scan or saved archive, with its subfolders and files.
  // Legacy call tree(root, rel, depth) caps files at 24 and dirs at 300 (grouping remaining into otherFiles / moreDirs).
  // Extended call tree(ref, rel, depth, opts) supports pagination, sorting, and full file listings.
  function tree(ref, rel, depth, opts) {
    const r = resolveScan(ref);
    if (!r) return null;
    const found = findDir(r.tree, rel);
    if (!found) return null;
    const { dir: d, parts } = found;
    const extOpts = isObj(opts) ? opts : null;
    const fileLimit = extOpts && extOpts.fileLimit != null ? Math.max(0, Math.min(5000, extOpts.fileLimit | 0)) : DIR_FILES;
    const fileOffset = extOpts && extOpts.fileOffset != null ? Math.max(0, extOpts.fileOffset | 0) : 0;
    const dirLimit = extOpts && extOpts.dirLimit != null ? Math.max(0, Math.min(5000, extOpts.dirLimit | 0)) : KIDS_MAX;
    const dirOffset = extOpts && extOpts.dirOffset != null ? Math.max(0, extOpts.dirOffset | 0) : 0;
    const sortKey = extOpts && extOpts.sort ? String(extOpts.sort) : 'a';
    const sortDir = extOpts && extOpts.order === 'asc' ? 1 : -1;

    const cmpDir = (x, y) => {
      let c = 0;
      if (sortKey === 'n') c = x.n.localeCompare(y.n, undefined, { numeric: true });
      else if (sortKey === 's') c = x.s - y.s;
      else if (sortKey === 'f') c = x.f - y.f;
      else if (sortKey === 'd') c = x.d - y.d;
      else if (sortKey === 'm') c = (x.m || 0) - (y.m || 0);
      else c = x.a - y.a;
      return c * sortDir || x.n.localeCompare(y.n, undefined, { numeric: true });
    };
    const cmpFile = (x, y) => {
      let c = 0;
      if (sortKey === 'n') c = x[0].localeCompare(y[0], undefined, { numeric: true });
      else if (sortKey === 's') c = x[2] - y[2];
      else if (sortKey === 'm') c = (x[3] || 0) - (y[3] || 0);
      else if (sortKey === 'ext') c = extOf(x[0]).localeCompare(extOf(y[0]));
      else c = x[1] - y[1];
      return c * sortDir || x[0].localeCompare(y[0], undefined, { numeric: true });
    };

    const own = (x) => {
      let a = x.o.a, s = x.o.s;
      for (const t of x.t) { a += t[1]; s += t[2]; }
      return { a, s };
    };

    const view = (x, lvl, maxDirs, maxFiles, dOff, fOff) => {
      const v = { name: x.n, a: x.a, s: x.s, f: x.f, d: x.d, e: x.e, m: x.m || 0 };
      if (lvl <= 0) { v.more = x.k.length > 0 || x.t.length > 0 || x.o.f > 0; return v; }
      const dirsSrc = sortKey === 'a' && sortDir === -1 ? x.k : x.k.slice().sort(cmpDir);
      const dSlice = maxDirs === 0 ? dirsSrc.slice(dOff) : dirsSrc.slice(dOff, dOff + maxDirs);
      v.dirs = dSlice.map((k) => view(k, lvl - 1, KIDS_NESTED, DIR_FILES, 0, 0));
      v.totalDirs = x.k.length;
      const dRest = maxDirs === 0 ? [] : dirsSrc.slice(dOff + maxDirs);
      v.moreDirs = dRest.length ? { n: dRest.length, a: dRest.reduce((t, k) => t + k.a, 0), s: dRest.reduce((t, k) => t + k.s, 0) } : null;

      const filesSrc = sortKey === 'a' && sortDir === -1 ? x.t : x.t.slice().sort(cmpFile);
      const fSlice = maxFiles === 0 ? filesSrc.slice(fOff) : filesSrc.slice(fOff, fOff + maxFiles);
      v.files = fSlice.map(([name, a, s, m]) => ({ name, a, s, m: m || 0, ext: extOf(name) }));
      v.totalFiles = x.t.length + x.o.f;
      const fRest = maxFiles === 0 ? [] : filesSrc.slice(fOff + maxFiles);
      let oa = x.o.a, os = x.o.s, of = x.o.f;
      for (const t of fRest) { oa += t[1]; os += t[2]; of++; }
      v.otherFiles = of ? { a: oa, s: os, f: of } : null;
      v.own = own(x);
      return v;
    };

    const out = view(d, Math.max(1, Math.min(3, depth | 0 || 1)), dirLimit, fileLimit, dirOffset, fileOffset);
    out.path = parts.length ? '/' + parts.join('/') : '/';
    out.root = r.root;
    if (r.scanId) out.scanId = r.scanId;
    out.at = r.at;
    out.rootTotalA = r.tree.a;
    out.rootTotalS = r.tree.s;
    return out;
  }

  function report(ref, opts) {
    const r = resolveScan(ref);
    if (!r) return null;
    const allTypes = isObj(opts) && opts.allTypes;
    return {
      root: r.root,
      ...(r.scanId ? { scanId: r.scanId, meta: r.meta, poolInfo: r.poolInfo, datasets: r.datasets } : {}),
      at: r.at, ms: r.ms,
      totals: { files: r.tree.f, dirs: r.tree.d, alloc: r.tree.a, size: r.tree.s },
      errors: r.errors, errSamples: r.errSamples,
      top: r.top.map(([p, a, s, m]) => ({ path: p, a, s, m: m || 0, ext: extOf(p.slice(p.lastIndexOf('/') + 1)) })),
      types: allTypes ? r.types : r.types.slice(0, 60),
      typeCount: r.types.length,
    };
  }

  // Deep hierarchical treemap payload optimized for Canvas WizTree rendering.
  // Uses best-first max-heap expansion so the exact `maxNodes` largest folders & files in the subtree are included.
  function treemap(ref, rel, opts) {
    const r = resolveScan(ref);
    if (!r) return null;
    const found = findDir(r.tree, rel);
    if (!found) return null;
    const { dir: startDir, parts } = found;
    const o = isObj(opts) ? opts : {};
    const metric = o.metric === 's' ? 's' : 'a';
    const maxNodes = Math.max(100, Math.min(60000, (o.maxNodes | 0) || 30000));
    const foldersOnly = !!o.foldersOnly;
    const valDir = (d) => (metric === 's' ? d.s : d.a);
    const valFile = (f) => (metric === 's' ? f[2] : f[1]);

    const makeOut = (d) => ({ n: d.n, a: d.a, s: d.s, f: d.f, d: d.d, m: d.m || 0, k: [], t: [] });
    const rootOut = makeOut(startDir);
    const allOut = [];
    const heap = [];

    const pushDir = (d, outNode) => {
      const kArr = metric === 'a' ? d.k : d.k.slice().sort((x, y) => y.s - x.s);
      const tArr = foldersOnly ? [] : (metric === 'a' ? d.t : d.t.slice().sort((x, y) => y[2] - x[2]));
      const st = { pri: 0, kArr, tArr, ki: 0, ti: 0, outNode };
      allOut.push([d, outNode, st]);
      const kv = kArr.length ? valDir(kArr[0]) : -1;
      const tv = tArr.length ? valFile(tArr[0]) : -1;
      const pri = kv >= tv ? kv : tv;
      if (pri > 0) { st.pri = pri; heapPush(heap, st); }
    };

    pushDir(startDir, rootOut);
    let emitted = 1;
    while (heap.length && emitted < maxNodes) {
      const st = heapPop(heap);
      const kv = st.ki < st.kArr.length ? valDir(st.kArr[st.ki]) : -1;
      const tv = st.ti < st.tArr.length ? valFile(st.tArr[st.ti]) : -1;
      if (kv <= 0 && tv <= 0) continue;
      if (kv >= tv) {
        const child = st.kArr[st.ki++];
        const childOut = makeOut(child);
        st.outNode.k.push(childOut);
        emitted++;
        pushDir(child, childOut);
      } else {
        const file = st.tArr[st.ti++];
        st.outNode.t.push([file[0], file[1], file[2], file[3] || 0, extOf(file[0])]);
        emitted++;
      }
      const nextKV = st.ki < st.kArr.length ? valDir(st.kArr[st.ki]) : -1;
      const nextTV = st.ti < st.tArr.length ? valFile(st.tArr[st.ti]) : -1;
      const nextPri = nextKV >= nextTV ? nextKV : nextTV;
      if (nextPri > 0) { st.pri = nextPri; heapPush(heap, st); }
    }

    // Aggregate any unexpanded remainder by file extension so the treemap NEVER draws giant gray "smaller files" blobs!
    const sumByExt = (kSlice, tSlice, overflow) => {
      const byExt = new Map();
      const add = (ext, a, s, f) => {
        if (!(a > 0 || s > 0)) return;
        const cur = byExt.get(ext);
        if (cur) { cur[1] += a; cur[2] += s; cur[3] += f; }
        else byExt.set(ext, [ext, a, s, f]);
      };
      for (const f of tSlice) add(extOf(f[0]), f[1], f[2], 1);
      if (overflow && overflow.f > 0) add('', overflow.a, overflow.s, overflow.f);
      if (kSlice.length) {
        const stack = kSlice.slice();
        while (stack.length) {
          const d = stack.pop();
          for (const f of d.t) add(extOf(f[0]), f[1], f[2], 1);
          if (d.o.f > 0) add('', d.o.a, d.o.s, d.o.f);
          for (const k of d.k) stack.push(k);
        }
      }
      const list = [...byExt.values()].sort((x, y) => (metric === 's' ? y[2] - x[2] : y[1] - x[1]));
      if (list.length > 16) {
        let ra = 0, rs = 0, rf = 0;
        for (let i = 15; i < list.length; i++) { ra += list[i][1]; rs += list[i][2]; rf += list[i][3]; }
        list.length = 15;
        list.push(['', ra, rs, rf]);
      }
      return list;
    };

    for (const [src, out, st] of allOut) {
      const remK = st.kArr.slice(st.ki);
      const remT = st.tArr.slice(st.ti);
      const hasRem = remK.length > 0 || remT.length > 0 || src.o.f > 0;
      if (hasRem) {
        if (out.k.length || out.t.length) {
          const oe = sumByExt(remK, remT, src.o);
          if (oe.length) out.oe = oe;
        } else if (!foldersOnly) {
          // Unexpanded leaf folder: attach dominant extension so it renders in its real file-type color!
          const oe = sumByExt(remK, remT, src.o);
          if (oe.length) out.oe = oe;
        }
      }
      if (!out.k.length) delete out.k;
      if (!out.t.length) delete out.t;
    }

    return {
      root: r.root,
      ...(r.scanId ? { scanId: r.scanId } : {}),
      path: parts.length ? '/' + parts.join('/') : '/',
      at: r.at,
      metric,
      total: valDir(startDir),
      rootTotalA: r.tree.a,
      rootTotalS: r.tree.s,
      node: rootOut,
    };
  }

  // Full WizTree-style search across ALL files and/or folders in the scan (or subtree).
  function search(ref, opts) {
    const r = resolveScan(ref);
    if (!r) return null;
    const o = isObj(opts) ? opts : {};
    const found = findDir(r.tree, o.path || '');
    if (!found) return null;
    const { dir: startDir, parts } = found;
    const basePath = parts.length ? '/' + parts.join('/') : '';

    const inc = buildMatcher(o.q, !!o.regex);
    if (!inc.ok) return { error: inc.error, detail: inc.detail };
    const exc = buildMatcher(o.exclude, !!o.regex);
    if (!exc.ok) return { error: exc.error, detail: exc.detail };

    const kind = o.kind === 'dirs' || o.kind === 'all' ? o.kind : 'files';
    const matchPath = o.matchPath !== false && o.matchPath !== '0';
    const extList = typeof o.ext === 'string' && o.ext.trim()
      ? new Set(o.ext.split(',').map((x) => { const s = x.trim().toLowerCase().replace(/^\./, ''); return s === '(none)' ? '' : s; }))
      : null;
    const minSize = o.minSize != null && o.minSize !== '' ? Math.max(0, Number(o.minSize) || 0) : 0;
    const maxSize = o.maxSize != null && o.maxSize !== '' ? Math.max(0, Number(o.maxSize) || 0) : 0;
    const minMtime = o.minMtime != null && o.minMtime !== '' ? Math.floor(Number(o.minMtime) / 1000) : 0;
    const maxMtime = o.maxMtime != null && o.maxMtime !== '' ? Math.floor(Number(o.maxMtime) / 1000) : 0;
    const sortKey = ['a', 's', 'n', 'p', 'm', 'ext', 'f', 'd'].includes(o.sort) ? o.sort : 'a';
    const sortDir = o.order === 'asc' ? 1 : -1;
    const limit = Math.max(1, Math.min(2000, (o.limit | 0) || 200));
    const offset = Math.max(0, (o.offset | 0) || 0);

    const matches = [];
    let totalMatches = 0, totalAlloc = 0, totalSize = 0, scannedFiles = 0, scannedDirs = 0;
    const CAP_COLLECT = 100000; // keep full match array up to 100k for exact sorting; beyond that keep top sorted slice
    const stack = [[startDir, basePath]];

    while (stack.length) {
      const [d, rel] = stack.pop();
      if (kind !== 'files' && rel !== basePath) {
        scannedDirs++;
        const target = matchPath ? rel : d.n;
        const ok = (!inc.fn || inc.fn(target))
          && (!exc.fn || !exc.fn(target))
          && !extList
          && (!minSize || d.a >= minSize || d.s >= minSize)
          && (!maxSize || (d.a <= maxSize && d.s <= maxSize))
          && (!minMtime || (d.m || 0) >= minMtime)
          && (!maxMtime || ((d.m || 0) > 0 && d.m <= maxMtime));
        if (ok) {
          totalMatches++;
          totalAlloc += d.a;
          totalSize += d.s;
          if (matches.length < CAP_COLLECT) {
            const slash = rel.lastIndexOf('/');
            matches.push({ kind: 'dir', name: d.n, dir: slash > 0 ? rel.slice(0, slash) : '/', path: rel, ext: '', a: d.a, s: d.s, m: d.m || 0, f: d.f, d: d.d });
          }
        }
      }
      if (kind !== 'dirs') {
        const dirDisp = rel || '/';
        for (const f of d.t) {
          scannedFiles++;
          const [name, a, s, m] = f;
          const ext = extOf(name);
          if (extList && !extList.has(ext)) continue;
          if (minSize && a < minSize && s < minSize) continue;
          if (maxSize && a > maxSize && s > maxSize) continue;
          if (minMtime && (m || 0) < minMtime) continue;
          if (maxMtime && (!(m > 0) || m > maxMtime)) continue;
          const full = rel + '/' + name;
          const target = matchPath ? full : name;
          if (inc.fn && !inc.fn(target)) continue;
          if (exc.fn && exc.fn(target)) continue;
          totalMatches++;
          totalAlloc += a;
          totalSize += s;
          if (matches.length < CAP_COLLECT) {
            matches.push({ kind: 'file', name, dir: dirDisp, path: full, ext, a, s, m: m || 0 });
          }
        }
      }
      for (let i = d.k.length - 1; i >= 0; i--) {
        const k = d.k[i];
        stack.push([k, rel + '/' + k.n]);
      }
    }

    matches.sort((x, y) => {
      let c = 0;
      if (sortKey === 'n') c = x.name.localeCompare(y.name, undefined, { numeric: true });
      else if (sortKey === 'p') c = x.path.localeCompare(y.path, undefined, { numeric: true });
      else if (sortKey === 's') c = x.s - y.s;
      else if (sortKey === 'm') c = x.m - y.m;
      else if (sortKey === 'ext') c = x.ext.localeCompare(y.ext);
      else if (sortKey === 'f') c = (x.f || 0) - (y.f || 0);
      else if (sortKey === 'd') c = (x.d || 0) - (y.d || 0);
      else c = x.a - y.a;
      return c * sortDir || x.path.localeCompare(y.path, undefined, { numeric: true });
    });

    return {
      root: r.root,
      ...(r.scanId ? { scanId: r.scanId } : {}),
      path: basePath || '/',
      rootTotalA: r.tree.a,
      rootTotalS: r.tree.s,
      totalMatches,
      capped: totalMatches > CAP_COLLECT,
      totalAlloc,
      totalSize,
      scannedFiles,
      scannedDirs,
      offset,
      limit,
      items: matches.slice(offset, offset + limit),
    };
  }

  // Deep analytics: duplicates (by exact size & optional name), age buckets, compression savings, heaviest folders.
  function insights(ref, rel) {
    const r = resolveScan(ref);
    if (!r) return null;
    const found = findDir(r.tree, rel || '');
    if (!found) return null;
    const { dir: startDir, parts } = found;
    const basePath = parts.length ? '/' + parts.join('/') : '';

    const nowSec = Math.floor(now() / 1000);
    const DAY = 86400;
    const ageDefs = [
      { key: '7d', label: '< 7 days', maxAge: 7 * DAY, a: 0, s: 0, f: 0 },
      { key: '30d', label: '7–30 days', maxAge: 30 * DAY, a: 0, s: 0, f: 0 },
      { key: '6m', label: '1–6 months', maxAge: 180 * DAY, a: 0, s: 0, f: 0 },
      { key: '1y', label: '6–12 months', maxAge: 365 * DAY, a: 0, s: 0, f: 0 },
      { key: '3y', label: '1–3 years', maxAge: 3 * 365 * DAY, a: 0, s: 0, f: 0 },
      { key: 'old', label: '3+ years', maxAge: Infinity, a: 0, s: 0, f: 0 },
      { key: 'unk', label: 'Unknown', maxAge: -1, a: 0, s: 0, f: 0 },
    ];

    const topFiles = [];
    const topOwnDirs = [];
    const compDirs = [];
    const bySize = new Map(); // logical size (>= 1024) -> list of { path, name, dir, a, s, m, ext }
    const types = new Map();
    const stack = [[startDir, basePath]];

    while (stack.length) {
      const [d, p] = stack.pop();
      let ownA = d.o.a, ownS = d.o.s, ownF = d.o.f;
      for (const f of d.t) {
        const [name, a, s, m] = f;
        ownA += a; ownS += s; ownF++;
        const ext = extOf(name);
        const full = p + '/' + name;
        keepTop(topFiles, { path: full, name, dir: p || '/', ext, a, s, m: m || 0 }, 'a', 150);

        let bIdx = 6;
        if (m > 0) {
          const age = Math.max(0, nowSec - m);
          for (let i = 0; i < 6; i++) { if (age <= ageDefs[i].maxAge) { bIdx = i; break; } }
        }
        ageDefs[bIdx].a += a; ageDefs[bIdx].s += s; ageDefs[bIdx].f++;

        const tk = (!types.has(ext) && types.size >= MAX_TYPES) ? '(other types)' : ext;
        const ty = types.get(tk) || types.set(tk, { ext: tk, a: 0, s: 0, f: 0 }).get(tk);
        ty.a += a; ty.s += s; ty.f++;

        if (s >= 1024 && a > 0) {
          let arr = bySize.get(s);
          if (!arr) {
            if (bySize.size < 250000) bySize.set(s, [{ path: full, name, dir: p || '/', a, s, m: m || 0, ext }]);
          } else if (arr.length < 30) {
            arr.push({ path: full, name, dir: p || '/', a, s, m: m || 0, ext });
          }
        }
      }
      if (ownA > 0) {
        keepTop(topOwnDirs, { path: p || '/', name: d.n, ownA, ownS, ownF, totalA: d.a, totalS: d.s, f: d.f, d: d.d, m: d.m || 0 }, 'ownA', 80);
      }
      if (d.s > d.a + 1024 * 1024 && p) {
        const saved = d.s - d.a;
        keepTop(compDirs, { path: p, name: d.n, a: d.a, s: d.s, saved, ratio: d.a > 0 ? +(d.s / d.a).toFixed(2) : 0, f: d.f }, 'saved', 60);
      }
      for (const k of d.k) stack.push([k, p + '/' + k.n]);
    }

    const dupGroups = [];
    let totalDupWaste = 0;
    for (const [s, files] of bySize.entries()) {
      if (files.length < 2) continue;
      const names = new Set(files.map((x) => x.name.toLowerCase()));
      const sameName = names.size === 1;
      const allocAvg = files.reduce((acc, x) => acc + x.a, 0) / files.length;
      const waste = Math.round((files.length - 1) * allocAvg);
      totalDupWaste += waste;
      keepTop(dupGroups, {
        s, a: files[0].a, count: files.length, waste, sameName, ext: files[0].ext, files,
      }, 'waste', 120);
    }

    const allTypes = [...types.values()].sort((x, y) => y.a - x.a);
    const compTypes = allTypes
      .filter((t) => t.s > t.a + 1024 * 1024)
      .map((t) => ({ ...t, saved: t.s - t.a, ratio: t.a > 0 ? +(t.s / t.a).toFixed(2) : 0 }))
      .sort((x, y) => y.saved - x.saved)
      .slice(0, 40);

    let verifiedDuplicates = null;
    if (isObj(r.verifiedDups) && Array.isArray(r.verifiedDups.groups)) {
      const vd = r.verifiedDups;
      const vp = vd.path || '/';
      const curPath = basePath || '/';
      const matchesScope = vp === curPath || vp === '/' || (curPath.startsWith(vp + '/'));
      if (matchesScope) {
        if (vp === curPath) {
          verifiedDuplicates = vd;
        } else {
          const pref = curPath + '/';
          const subGroups = [];
          let subWaste = 0;
          for (const g of vd.groups) {
            const subFiles = (g.files || []).filter((f) => f.path === curPath || f.path.startsWith(pref));
            if (subFiles.length < 2) continue;
            const allocAvg = subFiles.reduce((acc, x) => acc + x.a, 0) / subFiles.length;
            const waste = Math.round((subFiles.length - 1) * allocAvg);
            subWaste += waste;
            subGroups.push({
              ...g,
              count: subFiles.length,
              waste,
              sameName: new Set(subFiles.map((x) => x.name.toLowerCase())).size === 1,
              files: subFiles,
            });
          }
          subGroups.sort((x, y) => y.waste - x.waste);
          verifiedDuplicates = { ...vd, path: curPath, totalGroups: subGroups.length, totalWaste: subWaste, groups: subGroups };
        }
      }
    }

    return {
      root: r.root,
      ...(r.scanId ? { scanId: r.scanId } : {}),
      path: basePath || '/',
      totals: { a: startDir.a, s: startDir.s, f: startDir.f, d: startDir.d, saved: Math.max(0, startDir.s - startDir.a), ratio: startDir.a > 0 ? +(startDir.s / startDir.a).toFixed(2) : 1 },
      topFiles,
      topOwnDirs,
      duplicates: { groups: dupGroups, totalWaste: totalDupWaste },
      verifiedDuplicates,
      ageBuckets: ageDefs.map(({ key, label, a, s, f }) => ({ key, label, a, s, f })),
      compression: { dirs: compDirs, types: compTypes },
      types: allTypes,
    };
  }

  // ---- 3-Stage BLAKE3 Duplicate Verifier ----
  // Stage 1: Exact logical size match (already in memory, 0 disk I/O)
  // Stage 2: Partial BLAKE3 pre-hash (first 16 KiB + middle 16 KiB + last 16 KiB) for files > 64 KiB
  // Stage 3: Full-file 256-bit BLAKE3 confirmation on Stage 2 survivors (+ small files <= 64 KiB)
  function dupVerifyStatus() {
    if (!dupJob) return { running: false, job: null };
    const elapsedMs = Math.max(1, (dupJob.finishedAt || now()) - dupJob.startedAt);
    return {
      running: dupJob.state === 'running',
      job: {
        root: dupJob.root,
        path: dupJob.path,
        algo: 'blake3',
        engine: dupJob.engine,
        state: dupJob.state, // 'running' | 'done' | 'cancelled' | 'error'
        stage: dupJob.stage, // 1 | 2 | 3
        startedAt: new Date(dupJob.startedAt).toISOString(),
        ms: elapsedMs,
        candidateGroups: dupJob.candidateGroups,
        candidateFiles: dupJob.candidateFiles,
        stage2Done: dupJob.stage2Done,
        stage2Total: dupJob.stage2Total,
        stage2Eliminated: dupJob.stage2Eliminated,
        stage3Done: dupJob.stage3Done,
        stage3Total: dupJob.stage3Total,
        confirmedGroups: dupJob.confirmedGroups,
        confirmedWaste: dupJob.confirmedWaste,
        bytesRead: dupJob.bytesRead,
        bytesPerSec: Math.round(dupJob.bytesRead / (elapsedMs / 1000)),
        errors: dupJob.errors,
        error: dupJob.error || null,
      },
    };
  }

  function cancelDupVerify() {
    if (!dupJob || dupJob.state !== 'running') return { ok: true, running: false };
    dupJob.cancel = true;
    if (dupJob.ac) { try { dupJob.ac.abort(); } catch (e) { /* ignore */ } }
    if (dupJob.proc) { try { dupJob.proc.kill('SIGTERM'); } catch (e) { /* ignore */ } }
    return { ok: true, running: true };
  }

  function runHashBatch(dj, items, mode, onProgress) {
    if (!items.length) return Promise.resolve(new Map());
    const bin = findHashBin();
    const canNative = !!bin && items.every((it) => !/[\r\n\t]/.test(it.abs));
    if (canNative) {
      return new Promise((resolve, reject) => {
        const out = new Map();
        const proc = cp.spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
        dj.proc = proc;
        let rem = '';
        let errText = '';

        const handleLine = (line) => {
          if (!line) return;
          const parts = line.split('\t');
          const tag = parts[0];
          const idx = Number(parts[1]);
          if (tag === 'OK') {
            const hash = parts[2];
            const bytesRead = Number(parts[3]) || 0;
            const actualSize = Number(parts[4]) || 0;
            out.set(idx, { ok: true, hash, bytesRead, actualSize });
            dj.bytesRead += bytesRead;
          } else if (tag === 'CHG') {
            out.set(idx, { ok: false, sizeChanged: true });
          } else {
            out.set(idx, { ok: false, error: parts[2] || 'err' });
            dj.errors++;
          }
          onProgress();
        };

        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
          rem += chunk;
          let nl;
          while ((nl = rem.indexOf('\n')) >= 0) {
            handleLine(rem.slice(0, nl).trim());
            rem = rem.slice(nl + 1);
          }
        });
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (c) => { if (errText.length < 4000) errText += c; });
        proc.on('error', (e) => { dj.proc = null; reject(e); });
        proc.on('close', (code) => {
          dj.proc = null;
          if (rem.trim()) handleLine(rem.trim());
          if (dj.cancel) return resolve(out);
          if (code !== 0) return reject(new Error(errText.trim() || ('ds-hash exited with code ' + code)));
          resolve(out);
        });

        proc.stdin.on('error', () => { /* child exited or killed */ });
        const lines = items.map((it) => `${it.idx}\t${mode}\t${it.size}\t${it.abs}\n`).join('');
        proc.stdin.end(lines);
      });
    }

    // Pure-JS BLAKE3 fallback (4 concurrent file readers)
    return new Promise((resolve) => {
      const out = new Map();
      let cursor = 0;
      let active = 0;
      const CONC = 4;
      const pump = () => {
        if (dj.cancel) {
          if (active === 0) resolve(out);
          return;
        }
        while (active < CONC && cursor < items.length) {
          const it = items[cursor++];
          active++;
          const p = mode === 'P'
            ? blake3.hashFilePartial(it.abs, it.size)
            : blake3.hashFileFull(it.abs, { signal: dj.ac && dj.ac.signal });
          p.then((res) => {
            if (res.sizeChanged) {
              out.set(it.idx, { ok: false, sizeChanged: true });
            } else {
              out.set(it.idx, { ok: true, hash: res.hash, bytesRead: res.bytesRead, actualSize: res.actualSize != null ? res.actualSize : res.bytesRead });
              dj.bytesRead += res.bytesRead;
            }
          }).catch(() => {
            if (!dj.cancel) {
              out.set(it.idx, { ok: false, error: 'io' });
              dj.errors++;
            }
          }).finally(() => {
            active--;
            if (!dj.cancel) onProgress();
            if (active === 0 && (dj.cancel || cursor >= items.length)) resolve(out);
            else pump();
          });
        }
        if (active === 0 && cursor >= items.length) resolve(out);
      };
      pump();
    });
  }

  function startDupVerify(root, opts) {
    if (dupJob && dupJob.state === 'running') {
      return { ok: false, error: 'busy', status: dupVerifyStatus() };
    }
    const r = results.get(root);
    if (!r) return { ok: false, error: 'not-found', detail: 'no live scan found for that root' };
    const o = isObj(opts) ? opts : {};
    const found = findDir(r.tree, o.path || '');
    if (!found) return { ok: false, error: 'not-found', detail: 'folder not found in scan' };
    const { dir: startDir, parts } = found;
    const basePath = parts.length ? '/' + parts.join('/') : '';
    const scopePath = basePath || '/';
    const minSize = Math.max(1, Math.min(1024 * 1024 * 1024, Number(o.minSize) || 1024));
    const rootAbs = path.join(scanDir, r.root);

    // Stage 1: Group all candidate files by exact logical size
    const bySize = new Map();
    const stack = [[startDir, basePath]];
    while (stack.length) {
      const [d, p] = stack.pop();
      for (const f of d.t) {
        const [name, a, s, m] = f;
        if (s < minSize || a <= 0) continue;
        const full = p + '/' + name;
        let arr = bySize.get(s);
        const rec = { path: full, name, dir: p || '/', a, s, m: m || 0, ext: extOf(name), abs: path.join(rootAbs, full.slice(1)) };
        if (!arr) {
          if (bySize.size < 300000) bySize.set(s, [rec]);
        } else if (arr.length < 200) {
          arr.push(rec);
        }
      }
      for (const k of d.k) stack.push([k, p + '/' + k.n]);
    }

    const sizeGroups = [];
    let candidateFiles = 0;
    for (const [s, files] of bySize.entries()) {
      if (files.length < 2) continue;
      sizeGroups.push({ s, files, potWaste: (files.length - 1) * s });
      candidateFiles += files.length;
    }
    sizeGroups.sort((x, y) => y.potWaste - x.potWaste);

    const engine = findHashBin() ? 'native' : 'js';
    const dj = {
      root: r.root,
      path: scopePath,
      minSize,
      engine,
      state: 'running',
      stage: 1,
      startedAt: now(),
      finishedAt: 0,
      candidateGroups: sizeGroups.length,
      candidateFiles,
      stage2Done: 0,
      stage2Total: 0,
      stage2Eliminated: 0,
      stage3Done: 0,
      stage3Total: 0,
      confirmedGroups: 0,
      confirmedWaste: 0,
      bytesRead: 0,
      errors: 0,
      error: null,
      cancel: false,
      proc: null,
      ac: typeof AbortController === 'function' ? new AbortController() : null,
    };
    dupJob = dj;

    (async () => {
      try {
        const stage2Items = [];
        const stage3Direct = []; // files <= PARTIAL_THRESHOLD skip Stage 2
        let nextIdx = 0;
        for (const g of sizeGroups) {
          if (g.s > blake3.PARTIAL_THRESHOLD) {
            for (const f of g.files) stage2Items.push({ idx: nextIdx++, abs: f.abs, size: g.s, file: f, groupSize: g.s });
          } else {
            for (const f of g.files) stage3Direct.push({ idx: nextIdx++, abs: f.abs, size: g.s, file: f, groupSize: g.s });
          }
        }

        dj.stage = 2;
        dj.stage2Total = stage2Items.length;
        const stage3Items = [...stage3Direct];

        if (stage2Items.length && !dj.cancel) {
          const pRes = await runHashBatch(dj, stage2Items, 'P', () => { dj.stage2Done++; });
          if (!dj.cancel) {
            // Sub-group Stage 2 items by exact size + partial BLAKE3 hash
            const byPartial = new Map();
            for (const it of stage2Items) {
              const res = pRes.get(it.idx);
              if (!res || !res.ok) continue;
              const k = it.groupSize + ':' + res.hash;
              const arr = byPartial.get(k);
              if (arr) arr.push(it); else byPartial.set(k, [it]);
            }
            for (const arr of byPartial.values()) {
              if (arr.length < 2) {
                dj.stage2Eliminated += arr.length;
              } else {
                for (const it of arr) stage3Items.push(it);
              }
            }
          }
        }

        if (dj.cancel) {
          dj.state = 'cancelled';
          dj.finishedAt = now();
          return;
        }

        dj.stage = 3;
        dj.stage3Total = stage3Items.length;
        const confirmed = [];
        let totalWaste = 0;

        if (stage3Items.length) {
          const fRes = await runHashBatch(dj, stage3Items, 'F', () => { dj.stage3Done++; });
          if (!dj.cancel) {
            // Group confirmed duplicates by exact live bytesRead + full 256-bit BLAKE3 digest
            const byFull = new Map();
            for (const it of stage3Items) {
              const res = fRes.get(it.idx);
              if (!res || !res.ok || !res.hash) continue;
              const k = res.bytesRead + ':' + res.hash;
              let entry = byFull.get(k);
              if (!entry) { entry = { hash: res.hash, s: res.bytesRead, files: [] }; byFull.set(k, entry); }
              const f = it.file;
              entry.files.push({ path: f.path, name: f.name, dir: f.dir, a: f.a, s: res.bytesRead, m: f.m, ext: f.ext });
            }
            for (const entry of byFull.values()) {
              if (entry.files.length < 2) continue;
              const files = entry.files;
              const sameName = new Set(files.map((x) => x.name.toLowerCase())).size === 1;
              const allocAvg = files.reduce((acc, x) => acc + x.a, 0) / files.length;
              const waste = Math.round((files.length - 1) * allocAvg);
              totalWaste += waste;
              confirmed.push({
                hash: entry.hash,
                algo: 'blake3',
                s: entry.s,
                a: files[0].a,
                count: files.length,
                waste,
                sameName,
                ext: files[0].ext,
                files,
              });
            }
            confirmed.sort((x, y) => y.waste - x.waste || y.s - x.s);
          }
        }

        if (dj.cancel) {
          dj.state = 'cancelled';
          dj.finishedAt = now();
          return;
        }

        dj.confirmedGroups = confirmed.length;
        dj.confirmedWaste = totalWaste;
        dj.state = 'done';
        dj.finishedAt = now();

        r.verifiedDups = {
          algo: 'blake3',
          engine: dj.engine,
          path: scopePath,
          minSize,
          at: new Date(dj.finishedAt).toISOString(),
          ms: dj.finishedAt - dj.startedAt,
          candidateGroups: dj.candidateGroups,
          candidateFiles: dj.candidateFiles,
          stage2Eliminated: dj.stage2Eliminated,
          fullHashedFiles: dj.stage3Done,
          bytesRead: dj.bytesRead,
          errors: dj.errors,
          totalGroups: confirmed.length,
          totalWaste,
          groups: confirmed.slice(0, 500),
        };
      } catch (e) {
        dj.state = dj.cancel ? 'cancelled' : 'error';
        dj.error = e && e.message ? e.message : String(e);
        dj.finishedAt = now();
      }
    })();

    return { ok: true, status: dupVerifyStatus() };
  }

  // Compare two scans (live or saved) and return per-folder & per-extension deltas.
  function compareScans(refA, refB, rel) {
    const a = resolveScan(refA);
    const b = resolveScan(refB);
    if (!a || !b) return null;
    const mapDirs = (rootDir, prefix) => {
      const m = new Map();
      const stack = [[rootDir, prefix]];
      while (stack.length) {
        const [d, p] = stack.pop();
        m.set(p || '/', { a: d.a, s: d.s, f: d.f, d: d.d });
        for (const k of d.k) stack.push([k, p + '/' + k.n]);
      }
      return m;
    };
    const fa = findDir(a.tree, rel || '');
    const fb = findDir(b.tree, rel || '');
    const basePath = (fa ? fa.parts : fb ? fb.parts : []).length ? '/' + (fa || fb).parts.join('/') : '';
    const mapA = fa ? mapDirs(fa.dir, basePath) : new Map();
    const mapB = fb ? mapDirs(fb.dir, basePath) : new Map();

    const allPaths = new Set([...mapA.keys(), ...mapB.keys()]);
    const changes = [];
    for (const p of allPaths) {
      if (p === (basePath || '/')) continue;
      const va = mapA.get(p) || { a: 0, s: 0, f: 0, d: 0 };
      const vb = mapB.get(p) || { a: 0, s: 0, f: 0, d: 0 };
      const da = vb.a - va.a, ds = vb.s - va.s, df = vb.f - va.f;
      if (da === 0 && ds === 0 && df === 0) continue;
      const status = !mapA.has(p) ? 'added' : !mapB.has(p) ? 'removed' : da > 0 ? 'grown' : 'shrunk';
      changes.push({ path: p, status, aA: va.a, aB: vb.a, deltaA: da, sA: va.s, sB: vb.s, deltaS: ds, fA: va.f, fB: vb.f, deltaF: df });
    }
    changes.sort((x, y) => Math.abs(y.deltaA) - Math.abs(x.deltaA) || Math.abs(y.deltaS) - Math.abs(x.deltaS));

    const tMapA = new Map(a.types.map((t) => [t.ext, t]));
    const tMapB = new Map(b.types.map((t) => [t.ext, t]));
    const allExts = new Set([...tMapA.keys(), ...tMapB.keys()]);
    const typeChanges = [];
    for (const ext of allExts) {
      const ta = tMapA.get(ext) || { a: 0, s: 0, f: 0 };
      const tb = tMapB.get(ext) || { a: 0, s: 0, f: 0 };
      const da = tb.a - ta.a, df = tb.f - ta.f;
      if (da === 0 && df === 0) continue;
      typeChanges.push({ ext, aA: ta.a, aB: tb.a, deltaA: da, fA: ta.f, fB: tb.f, deltaF: df });
    }
    typeChanges.sort((x, y) => Math.abs(y.deltaA) - Math.abs(x.deltaA));

    const totA = fa ? { a: fa.dir.a, s: fa.dir.s, f: fa.dir.f, d: fa.dir.d } : { a: 0, s: 0, f: 0, d: 0 };
    const totB = fb ? { a: fb.dir.a, s: fb.dir.s, f: fb.dir.f, d: fb.dir.d } : { a: 0, s: 0, f: 0, d: 0 };
    return {
      a: { root: a.root, scanId: a.scanId || null, name: (a.meta && a.meta.name) || a.root, at: a.at, totals: totA },
      b: { root: b.root, scanId: b.scanId || null, name: (b.meta && b.meta.name) || b.root, at: b.at, totals: totB },
      path: basePath || '/',
      delta: { a: totB.a - totA.a, s: totB.s - totA.s, f: totB.f - totA.f, d: totB.d - totA.d },
      folders: changes.slice(0, 250),
      totalFolderChanges: changes.length,
      types: typeChanges.slice(0, 80),
    };
  }

  // ---- Verbose persistent scan archives ----
  function makeScanId() {
    return 'sc_' + now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
  }

  function cleanTags(tags) {
    if (typeof tags === 'string') tags = tags.split(',');
    if (!Array.isArray(tags)) return [];
    return [...new Set(tags.map((t) => String(t || '').trim().slice(0, 32)).filter(Boolean))].slice(0, 20);
  }

  function saveArchivePayload(doc) {
    if (!scansDir) return { ok: false, error: 'no-storage', detail: 'server dataDir not configured' };
    fs.mkdirSync(scansDir, { recursive: true });
    const id = doc.meta.id;
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(doc), 'utf8'), { level: 6 });
    const fp = path.join(scansDir, id + '.dsscan.json.gz');
    const tmp = fp + '.tmp';
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, fp);

    const summaryEntry = {
      id,
      name: doc.meta.name,
      root: doc.meta.root,
      pool: doc.meta.pool || '',
      host: doc.meta.host || '',
      notes: doc.meta.notes || '',
      tags: doc.meta.tags || [],
      source: doc.meta.source || 'scan',
      scannedAt: doc.meta.scannedAt,
      savedAt: doc.meta.savedAt,
      ms: doc.meta.ms || 0,
      totals: doc.totals,
      errors: doc.errors || 0,
      typeCount: Array.isArray(doc.types) ? doc.types.length : 0,
      hasDatasets: !!doc.datasets,
      hasPoolInfo: !!doc.poolInfo,
      hasVerifiedDups: !!(isObj(doc.verifiedDups) && Array.isArray(doc.verifiedDups.groups)),
      verifiedDupGroups: isObj(doc.verifiedDups) ? (doc.verifiedDups.totalGroups || 0) : 0,
      poolDrives: doc.poolInfo && Array.isArray(doc.poolInfo.drives) ? doc.poolInfo.drives.length : 0,
      archiveBytes: gz.length,
    };
    scanIndex = scanIndex.filter((x) => x.id !== id);
    scanIndex.unshift(summaryEntry);
    writeScanIndex();
    archiveCache.delete(id);
    return { ok: true, scan: summaryEntry };
  }

  // Save a live scan into the persistent archive store.
  function saveScan(opts) {
    if (!isObj(opts)) return { ok: false, error: 'bad-request', detail: 'body must be an object' };
    const savedAt = new Date(now()).toISOString();

    // Mode 1: Import WizTree CSV
    if (typeof opts.csv === 'string') {
      const parsed = parseWizTreeCsv(opts.csv, opts.root || opts.name || 'imported');
      if (!parsed) return { ok: false, error: 'bad-request', detail: 'not a valid WizTree CSV file' };
      const id = makeScanId();
      const name = String(opts.name || '').trim().slice(0, 100) || (parsed.rootName + ' (CSV import)');
      const doc = {
        format: 'driveshelf-scan',
        version: 2,
        meta: {
          id, name,
          root: String(opts.root || parsed.rootName).slice(0, 100),
          pool: String(opts.pool || '').trim().slice(0, 60),
          host: String(opts.host || '').trim().slice(0, 80),
          notes: String(opts.notes || '').slice(0, 8000),
          tags: cleanTags(opts.tags),
          source: 'wiztree-csv',
          scannedAt: opts.scannedAt || savedAt,
          savedAt,
          ms: 0,
        },
        totals: { files: parsed.tree.f, dirs: parsed.tree.d, alloc: parsed.tree.a, size: parsed.tree.s },
        errors: 0,
        errSamples: [],
        poolInfo: isObj(opts.poolInfo) ? opts.poolInfo : null,
        datasets: isObj(opts.datasets) ? opts.datasets : null,
        colors: isObj(opts.colors) ? cleanColors(opts.colors) : null,
        types: parsed.types,
        top: parsed.top,
        tree: parsed.tree,
      };
      return saveArchivePayload(doc);
    }

    // Mode 2: Import a verbose DriveShelf scan JSON archive
    if (isObj(opts.archive)) {
      const a = opts.archive;
      const tree = normalizeTree(a.tree, (a.meta && a.meta.root) || 'imported');
      if (!tree) return { ok: false, error: 'bad-request', detail: 'archive is missing a valid folder tree' };
      const idx = rebuildIndexFromTree(tree);
      const id = makeScanId();
      const am = isObj(a.meta) ? a.meta : {};
      const name = String(opts.name || am.name || am.root || 'Imported scan').trim().slice(0, 100);
      const doc = {
        format: 'driveshelf-scan',
        version: 2,
        meta: {
          id, name,
          root: String(opts.root || am.root || tree.n).slice(0, 100),
          pool: String(opts.pool != null ? opts.pool : (am.pool || '')).trim().slice(0, 60),
          host: String(opts.host != null ? opts.host : (am.host || '')).trim().slice(0, 80),
          notes: String(opts.notes != null ? opts.notes : (am.notes || '')).slice(0, 8000),
          tags: cleanTags(opts.tags != null ? opts.tags : am.tags),
          source: 'imported',
          scannedAt: am.scannedAt || savedAt,
          savedAt,
          ms: Number(am.ms) || 0,
        },
        totals: { files: tree.f, dirs: tree.d, alloc: tree.a, size: tree.s },
        errors: Number(a.errors) || 0,
        errSamples: Array.isArray(a.errSamples) ? a.errSamples.slice(0, ERR_SAMPLES) : [],
        poolInfo: isObj(a.poolInfo) ? a.poolInfo : (isObj(opts.poolInfo) ? opts.poolInfo : null),
        datasets: isObj(a.datasets) ? a.datasets : (isObj(opts.datasets) ? opts.datasets : null),
        colors: isObj(a.colors) ? cleanColors(a.colors) : null,
        verifiedDups: isObj(a.verifiedDups) ? a.verifiedDups : null,
        types: idx.types,
        top: idx.top,
        tree,
      };
      return saveArchivePayload(doc);
    }

    // Mode 3: Snapshot a live scan (or re-save an existing archive)
    const src = opts.scanId ? loadArchivedScan(opts.scanId) : (typeof opts.root === 'string' ? results.get(opts.root) : null);
    if (!src) return { ok: false, error: 'not-found', detail: 'no finished scan found for that root' };
    const id = makeScanId();
    const defaultName = `${src.root} — ${savedAt.slice(0, 10)}`;
    const name = String(opts.name || '').trim().slice(0, 100) || defaultName;
    const includeColors = opts.includeColors !== false;
    const doc = {
      format: 'driveshelf-scan',
      version: 2,
      meta: {
        id,
        name,
        root: src.root,
        pool: String(opts.pool || src.root || '').trim().slice(0, 60),
        host: String(opts.host || '').trim().slice(0, 80),
        notes: String(opts.notes || '').slice(0, 8000),
        tags: cleanTags(opts.tags),
        source: 'live-scan',
        scannedAt: src.at,
        savedAt,
        ms: src.ms || 0,
      },
      totals: { files: src.tree.f, dirs: src.tree.d, alloc: src.tree.a, size: src.tree.s },
      errors: src.errors || 0,
      errSamples: src.errSamples || [],
      poolInfo: isObj(opts.poolInfo) ? opts.poolInfo : (src.poolInfo || null),
      datasets: isObj(opts.datasets) ? opts.datasets : (src.datasets || null),
      colors: includeColors ? (isObj(opts.colors) ? cleanColors(opts.colors) : getColors()) : null,
      verifiedDups: src.verifiedDups || null,
      types: src.types,
      top: src.top,
      tree: src.tree,
    };
    return saveArchivePayload(doc);
  }

  function getScanDetail(id) {
    const entry = scanIndex.find((x) => x.id === id);
    if (!entry) return null;
    const loaded = loadArchivedScan(id);
    if (!loaded) return null;
    return {
      ...entry,
      errSamples: loaded.errSamples || [],
      poolInfo: loaded.poolInfo || null,
      datasets: loaded.datasets || null,
      colors: loaded.colors || null,
      verifiedDups: loaded.verifiedDups || null,
    };
  }

  function updateScanMeta(id, patch) {
    if (!isObj(patch)) return null;
    const entry = scanIndex.find((x) => x.id === id);
    if (!entry) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) entry.name = patch.name.trim().slice(0, 100);
    if (typeof patch.pool === 'string') entry.pool = patch.pool.trim().slice(0, 60);
    if (typeof patch.host === 'string') entry.host = patch.host.trim().slice(0, 80);
    if (typeof patch.notes === 'string') entry.notes = patch.notes.slice(0, 8000);
    if (patch.tags !== undefined) entry.tags = cleanTags(patch.tags);
    writeScanIndex();
    // Also update the metadata inside the gzip archive so exports carry updated notes/name.
    const loaded = loadArchivedScan(id);
    if (loaded && scansDir) {
      loaded.meta = { ...loaded.meta, name: entry.name, pool: entry.pool, host: entry.host, notes: entry.notes, tags: entry.tags };
      const doc = {
        format: 'driveshelf-scan',
        version: 2,
        meta: loaded.meta,
        totals: entry.totals,
        errors: loaded.errors,
        errSamples: loaded.errSamples,
        poolInfo: loaded.poolInfo,
        datasets: loaded.datasets,
        colors: loaded.colors,
        verifiedDups: loaded.verifiedDups || null,
        types: loaded.types,
        top: loaded.top,
        tree: loaded.tree,
      };
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(doc), 'utf8'), { level: 6 });
      const fp = path.join(scansDir, id + '.dsscan.json.gz');
      const tmp = fp + '.tmp';
      fs.writeFileSync(tmp, gz);
      fs.renameSync(tmp, fp);
      entry.archiveBytes = gz.length;
      writeScanIndex();
    }
    return entry;
  }

  function deleteScan(id) {
    const idx = scanIndex.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    scanIndex.splice(idx, 1);
    writeScanIndex();
    archiveCache.delete(id);
    if (scansDir) {
      try { fs.unlinkSync(path.join(scansDir, id + '.dsscan.json.gz')); } catch (e) { /* already gone */ }
    }
    return true;
  }

  function exportScan(ref, format, relPath) {
    const r = resolveScan(ref);
    if (!r) return null;
    const baseName = String((r.meta && r.meta.name) || r.root || 'scan')
      .replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'scan';
    if (format === 'types-csv') {
      const totA = r.tree.a || 1;
      const lines = ['Extension,Percent,Size,Allocated,Files'];
      for (const t of r.types) {
        const pct = (t.a / totA * 100).toFixed(2) + '%';
        lines.push([csvEsc(t.ext ? '.' + t.ext : '(no extension)'), pct, t.s, t.a, t.f].join(','));
      }
      return {
        contentType: 'text/csv; charset=utf-8',
        filename: baseName + '-file-types.csv',
        body: Buffer.from(lines.join('\r\n') + '\r\n', 'utf8'),
      };
    }
    if (format === 'csv') {
      if (relPath && relPath !== '/') {
        const found = findDir(r.tree, relPath);
        if (!found) return null;
        const sub = { root: r.root + '/' + found.parts.join('/'), tree: found.dir };
        const subName = found.parts[found.parts.length - 1].replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'folder';
        return {
          contentType: 'text/csv; charset=utf-8',
          filename: baseName + '-' + subName + '-wiztree.csv',
          body: Buffer.from(serializeCsv(sub), 'utf8'),
        };
      }
      return {
        contentType: 'text/csv; charset=utf-8',
        filename: baseName + '-wiztree.csv',
        body: Buffer.from(serializeCsv(r), 'utf8'),
      };
    }
    const doc = {
      format: 'driveshelf-scan',
      version: 2,
      meta: r.meta || {
        name: r.root, root: r.root, pool: r.root, host: '', notes: '', tags: [],
        source: 'live-scan', scannedAt: r.at, savedAt: new Date(now()).toISOString(), ms: r.ms || 0,
      },
      totals: { files: r.tree.f, dirs: r.tree.d, alloc: r.tree.a, size: r.tree.s },
      errors: r.errors || 0,
      errSamples: r.errSamples || [],
      poolInfo: r.poolInfo || null,
      datasets: r.datasets || null,
      colors: r.colors || getColors(),
      verifiedDups: r.verifiedDups || null,
      types: r.types,
      top: r.top,
      tree: r.tree,
    };
    const jsonBuf = Buffer.from(JSON.stringify(doc), 'utf8');
    if (format === 'gz') {
      return {
        contentType: 'application/gzip',
        filename: baseName + '.dsscan.json.gz',
        body: zlib.gzipSync(jsonBuf, { level: 6 }),
      };
    }
    return {
      contentType: 'application/json; charset=utf-8',
      filename: baseName + '.dsscan.json',
      body: jsonBuf,
    };
  }

  function resolveLiveFile(root, relPath) {
    if (typeof root !== 'string' || !ROOT_RE.test(root) || root === '.' || root === '..') return null;
    if (typeof relPath !== 'string' || !relPath) return null;
    const parts = relPath.split('/').filter(Boolean);
    if (!parts.length) return null;
    for (const seg of parts) {
      if (seg === '.' || seg === '..' || seg.includes('\0') || seg.includes('\\')) return null;
    }
    let rootReal, targetReal;
    try {
      rootReal = fs.realpathSync(path.join(scanDir, root));
      targetReal = fs.realpathSync(path.join(rootReal, ...parts));
    } catch (e) {
      return null;
    }
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) return null;
    let st;
    try { st = fs.statSync(targetReal); } catch (e) { return null; }
    if (!st.isFile()) return null;
    const name = parts[parts.length - 1];
    return { absPath: targetReal, size: st.size, mtime: st.mtime, name, ext: extOf(name) };
  }

  return {
    roots, status, start, cancel, tree, report, treemap, search, insights, compareScans,
    startDupVerify, dupVerifyStatus, cancelDupVerify, resolveLiveFile,
    listScans, saveScan, getScanDetail, updateScanMeta, deleteScan, exportScan,
    getColors, setColors, scanDir,
  };
}

module.exports = { createFiles, keepTop, extOf, parseWizTreeCsv, serializeCsv };
