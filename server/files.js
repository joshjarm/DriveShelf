'use strict';
// File view: a read-only walk of the folders mounted under the scan folder (/scan by default), WizTree style.
// Each folder mounted there is a "root" (for example /mnt/tank mounted at /scan/tank). A scan keeps, in memory:
//   a folder tree with allocated and logical sizes and file counts, the biggest files of each folder,
//   the biggest files overall, and totals by file type.
// Nothing here writes, renames or deletes, and nothing outside the scan folder is opened.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const DIR_FILES = 24; // biggest files kept per folder; the rest are summed into "other files"
const TOP_FILES = 200; // biggest files kept for the whole root
const MAX_TYPES = 4000; // distinct file types tracked; any beyond go into "(other types)"
const WORKERS = 16; // folders read at once
const STAT_BATCH = 64; // lstat calls in flight per folder
const KIDS_MAX = 300; // subfolders returned per folder by tree()
const KIDS_NESTED = 40; // subfolders of each subfolder when depth is 2
const ERR_SAMPLES = 20;
const ROOT_RE = /^[^/\\\0]{1,255}$/;

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 && name.length - i <= 12 ? name.slice(i + 1).toLowerCase() : '';
};

// A folder: n name, a allocated bytes, s logical bytes, f files, d subfolders (all below it, once summed),
// k subfolders, t biggest own files [[name, a, s]], o own files not in t {a, s, f}, e 1 when it couldn't be read.
const newDir = (n) => ({ n, a: 0, s: 0, f: 0, d: 0, k: [], t: [], o: { a: 0, s: 0, f: 0 }, e: 0 });

// Keeps the `max` largest items of arr (sorted, largest first) by item[key].
// Returns the item that didn't make it (the new one, or the one it pushed out), or null.
function keepTop(arr, item, key, max) {
  if (arr.length >= max && item[key] <= arr[arr.length - 1][key]) return item;
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m][key] >= item[key]) lo = m + 1; else hi = m; }
  arr.splice(lo, 0, item);
  return arr.length > max ? arr.pop() : null;
}

function createFiles(opts) {
  const scanDir = path.resolve(opts.scanDir);
  const now = opts.now || Date.now;
  const results = new Map(); // root -> finished scan
  let job = null; // the running or last scan

  function roots() {
    let ents;
    try { ents = fs.readdirSync(scanDir, { withFileTypes: true }); } catch (e) { return []; }
    return ents.filter((d) => d.isDirectory() && ROOT_RE.test(d.name) && d.name !== '.' && d.name !== '..')
      .map((d) => d.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  const jobView = (j) => j && {
    root: j.root, state: j.state, startedAt: j.startedAt, finishedAt: j.finishedAt || null,
    files: j.files, dirs: j.dirs, alloc: j.alloc, size: j.size, errors: j.errors, current: j.current, detail: j.detail || null,
  };
  const summary = (r) => r && {
    at: r.at, ms: r.ms, files: r.tree.f, dirs: r.tree.d, alloc: r.tree.a, size: r.tree.s, errors: r.errors,
  };

  function status() {
    return {
      scanDir, roots: roots().map((name) => ({ name, last: summary(results.get(name)) || null })),
      job: jobView(job),
    };
  }

  // Starts a scan of one root. Returns {ok:true, job} or {ok:false, error}.
  function start(root) {
    if (typeof root !== 'string' || !roots().includes(root)) return { ok: false, error: 'no-root' };
    if (job && job.state === 'running') return { ok: false, error: 'busy', job: jobView(job) };
    const j = {
      root, state: 'running', startedAt: new Date(now()).toISOString(), files: 0, dirs: 0, alloc: 0, size: 0,
      errors: 0, current: '', cancel: false,
    };
    job = j;
    walk(j).then((r) => {
      if (j.cancel) { j.state = 'cancelled'; } else { results.set(root, r); j.state = 'done'; }
      j.finishedAt = new Date(now()).toISOString();
    }, (e) => {
      j.state = 'failed'; j.detail = String((e && e.message) || e); j.finishedAt = new Date(now()).toISOString();
    });
    return { ok: true, job: jobView(j) };
  }

  function cancel() {
    if (job && job.state === 'running') job.cancel = true;
    return jobView(job);
  }

  async function walk(j) {
    const t0 = now();
    const base = path.join(scanDir, j.root);
    const tree = newDir(j.root);
    const top = []; // [rel path, a, s]
    const types = new Map(); // ext -> {a, s, f}
    const seen = new Set(); // dev:ino of files with more than one link, counted once
    const errSamples = [];
    const queue = [[tree, base, '']];
    const fail = (rel, e) => {
      j.errors++;
      if (errSamples.length < ERR_SAMPLES) errSamples.push({ path: rel || '/', error: (e && e.code) || 'error' });
    };

    async function readDir(dir, abs, rel) {
      j.current = rel || '/';
      let h;
      try { h = await fsp.opendir(abs, { bufferSize: 256 }); } catch (e) { dir.e = 1; fail(rel, e); return; }
      const files = [];
      try {
        for await (const ent of h) {
          if (j.cancel) break;
          if (ent.isDirectory()) {
            if (ent.name === '.zfs') continue; // snapshot folder, when snapdir=visible: would count every snapshot
            const kid = newDir(ent.name);
            dir.k.push(kid);
            j.dirs++;
            queue.push([kid, path.join(abs, ent.name), rel + '/' + ent.name]);
          } else {
            files.push(ent.name);
          }
        }
      } catch (e) { dir.e = 1; fail(rel, e); }
      for (let i = 0; i < files.length && !j.cancel; i += STAT_BATCH) {
        const batch = files.slice(i, i + STAT_BATCH);
        const stats = await Promise.all(batch.map((n) => fsp.lstat(path.join(abs, n), { bigint: false }).catch((e) => e)));
        stats.forEach((st, x) => {
          const name = batch[x];
          if (st instanceof Error) { fail(rel + '/' + name, st); return; }
          let a = st.blocks != null ? st.blocks * 512 : st.size;
          let s = st.size;
          if (st.nlink > 1) {
            const key = st.dev + ':' + st.ino;
            if (seen.has(key)) { a = 0; s = 0; } else seen.add(key);
          }
          j.files++; j.alloc += a; j.size += s;
          dir.f++;
          const out = keepTop(dir.t, [name, a, s], 1, DIR_FILES);
          if (out) { dir.o.a += out[1]; dir.o.s += out[2]; dir.o.f++; }
          keepTop(top, [rel + '/' + name, a, s], 1, TOP_FILES);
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
          const [dir, abs, rel] = queue.pop();
          active++;
          readDir(dir, abs, rel).catch((e) => fail(rel, e)).finally(() => { active--; pump(); });
        }
        if (!active && !queue.length) resolve();
      };
      pump();
    });

    // Sum sizes bottom up, without recursion (folder trees can be deep).
    const order = [];
    const stack = [tree];
    while (stack.length) { const d = stack.pop(); order.push(d); for (const k of d.k) stack.push(k); }
    for (let i = order.length - 1; i >= 0; i--) {
      const d = order[i];
      // own files: the kept ones plus "other"
      let a = d.o.a, s = d.o.s;
      for (const t of d.t) { a += t[1]; s += t[2]; }
      let f = d.f, n = d.k.length;
      for (const k of d.k) { a += k.a; s += k.s; f += k.f; n += k.d; }
      d.k.sort((x, y) => y.a - x.a);
      d.a = a; d.s = s; d.f = f; d.d = n;
    }
    return {
      root: j.root, at: new Date(now()).toISOString(), ms: now() - t0, tree, top, errors: j.errors, errSamples,
      types: [...types.entries()].map(([ext, v]) => ({ ext, ...v })).sort((x, y) => y.a - x.a),
    };
  }

  // The folder at rel ("" or "/a/b") of a finished scan, with its subfolders and biggest files.
  function tree(root, rel, depth) {
    const r = results.get(root);
    if (!r) return null;
    let d = r.tree;
    const parts = String(rel || '').split('/').filter(Boolean);
    for (const p of parts) { d = d.k.find((k) => k.n === p); if (!d) return null; }
    const own = (x) => {
      let a = x.o.a, s = x.o.s;
      for (const t of x.t) { a += t[1]; s += t[2]; }
      return { a, s };
    };
    const view = (x, lvl, max) => {
      const v = { name: x.n, a: x.a, s: x.s, f: x.f, d: x.d, e: x.e };
      if (lvl <= 0) { v.more = x.k.length > 0 || x.t.length > 0; return v; }
      v.dirs = x.k.slice(0, max).map((k) => view(k, lvl - 1, KIDS_NESTED));
      const rest = x.k.slice(max);
      v.moreDirs = rest.length ? { n: rest.length, a: rest.reduce((t, k) => t + k.a, 0), s: rest.reduce((t, k) => t + k.s, 0) } : null;
      v.files = x.t.map(([name, a, s]) => ({ name, a, s }));
      v.otherFiles = x.o.f ? { ...x.o } : null;
      v.own = own(x);
      return v;
    };
    const out = view(d, Math.max(1, Math.min(2, depth | 0 || 1)), KIDS_MAX);
    out.path = parts.length ? '/' + parts.join('/') : '/';
    out.root = root;
    out.at = r.at;
    return out;
  }

  function report(root) {
    const r = results.get(root);
    if (!r) return null;
    return {
      root, at: r.at, ms: r.ms, totals: { files: r.tree.f, dirs: r.tree.d, alloc: r.tree.a, size: r.tree.s },
      errors: r.errors, errSamples: r.errSamples,
      top: r.top.map(([p, a, s]) => ({ path: p, a, s })),
      types: r.types.slice(0, 60),
      typeCount: r.types.length,
    };
  }

  return { roots, status, start, cancel, tree, report, scanDir };
}

module.exports = { createFiles, keepTop, extOf };
