'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server.js');

const FIXTURE = '<!doctype html><html><head><title>t</title></head><body>hi</body></html>';

// Start a server on port 0 with a fresh data dir; returns helpers and a cleanup.
async function start(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-test-'));
  const dataDir = path.join(root, 'data');
  const indexPath = path.join(root, 'index.html');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(indexPath, FIXTURE);
  if (opts.setup) opts.setup(dataDir);
  const server = createServer({ dataDir, indexPath, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const put = (body, headers = {}) => fetch(base + '/api/data', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const close = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { base, dataDir, indexPath, put, close };
}

async function withServer(opts, fn) {
  const s = await start(opts);
  try { await fn(s); } finally { await s.close(); }
}

test('boot block is injected before </head> with escaping', () => withServer({}, async (s) => {
  const nasty = { note: '</script><b>', sep: 'a\u2028b\u2029c' };
  assert.equal((await s.put({ baseRev: 0, state: nasty })).status, 200);
  const res = await fetch(s.base + '/');
  assert.match(res.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  const m = html.match(/<script id="ds-boot" type="application\/json">(.*?)<\/script><\/head>/s);
  assert.ok(m, 'boot block sits right before </head>');
  assert.ok(!m[1].includes('<') && !m[1].includes('\u2028') && !m[1].includes('\u2029'));
  assert.ok(m[1].includes('\\u003c/script>') && m[1].includes('\\u2028') && m[1].includes('\\u2029'));
  const boot = JSON.parse(m[1]);
  assert.equal(boot.server, true);
  assert.equal(boot.rev, 1);
  assert.deepEqual(boot.state, nasty);
  assert.equal((await fetch(s.base + '/index.html')).status, 200);
}));

test('index.html is re-read when its mtime changes', () => withServer({}, async (s) => {
  await (await fetch(s.base + '/')).text();
  fs.writeFileSync(s.indexPath, FIXTURE.replace('hi', 'changed'));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(s.indexPath, t, t);
  assert.match(await (await fetch(s.base + '/')).text(), /changed/);
}));

test('GET/PUT round trip, rev increments, partial merge', () => withServer({}, async (s) => {
  let d = await (await fetch(s.base + '/api/data')).json();
  assert.deepEqual(d, { rev: 0, savedAt: null, state: null, layouts: {}, setup: null });
  let r = await s.put({ baseRev: 0, state: { a: 1 }, setup: { kind: 'x', at: 'now' } });
  const r1 = await r.json();
  assert.equal(r1.rev, 1);
  assert.ok(r1.savedAt);
  r = await s.put({ baseRev: 1, layouts: { L: { b: 2 } } });
  assert.equal((await r.json()).rev, 2);
  d = await (await fetch(s.base + '/api/data')).json();
  assert.equal(d.rev, 2);
  assert.deepEqual(d.state, { a: 1 });
  assert.deepEqual(d.layouts, { L: { b: 2 } });
  assert.deepEqual(d.setup, { kind: 'x', at: 'now' });
  await s.put({ baseRev: 2, state: null });
  d = await (await fetch(s.base + '/api/data')).json();
  assert.equal(d.state, null);
  assert.deepEqual(d.layouts, { L: { b: 2 } });
}));

test('stale baseRev gives 409 with the current doc', () => withServer({}, async (s) => {
  await s.put({ baseRev: 0, state: { a: 1 } });
  const r = await s.put({ baseRev: 0, state: { a: 2 } });
  assert.equal(r.status, 409);
  const b = await r.json();
  assert.equal(b.error, 'conflict');
  assert.equal(b.rev, 1);
  assert.deepEqual(b.state, { a: 1 });
  assert.deepEqual(b.layouts, {});
}));

test('ETag and 304', () => withServer({}, async (s) => {
  await s.put({ baseRev: 0, state: {} });
  const r = await fetch(s.base + '/api/data');
  assert.equal(r.headers.get('etag'), '"1"');
  await r.text();
  const r2 = await fetch(s.base + '/api/data', { headers: { 'If-None-Match': '"1"' } });
  assert.equal(r2.status, 304);
  assert.equal(await r2.text(), '');
  const r3 = await fetch(s.base + '/api/data', { headers: { 'If-None-Match': '"0"' } });
  assert.equal(r3.status, 200);
}));

test('415 for wrong content type', () => withServer({}, async (s) => {
  const r = await fetch(s.base + '/api/data', { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
  assert.deepEqual(await r.json(), { error: 'content-type' });
}));

test('400 for bad JSON and wrong shapes', () => withServer({}, async (s) => {
  const bad = ['{nope', '[]', 'null', '{}', '{"baseRev":"0"}', '{"baseRev":0.5}',
    '{"baseRev":0,"state":[]}', '{"baseRev":0,"state":1}', '{"baseRev":0,"layouts":null}',
    '{"baseRev":0,"layouts":[]}', '{"baseRev":0,"setup":[]}', '{"baseRev":0,"setup":"x"}'];
  for (const b of bad) {
    const r = await s.put(b);
    assert.equal(r.status, 400, b);
    assert.deepEqual(await r.json(), { error: 'bad-request' });
  }
  assert.equal((await s.put({ baseRev: 0, state: null, layouts: {}, setup: null })).status, 200);
}));

test('413 for bodies over 10 MB', () => withServer({}, async (s) => {
  const big = '{"baseRev":0,"state":{"x":"' + 'a'.repeat(11 * 1024 * 1024) + '"}}';
  const r = await s.put(big);
  assert.equal(r.status, 413);
  assert.deepEqual(await r.json(), { error: 'too-large' });
  assert.equal((await (await fetch(s.base + '/api/data')).json()).rev, 0);
}));

test('Origin guard', () => withServer({}, async (s) => {
  const host = new URL(s.base).host;
  let r = await s.put({ baseRev: 0, state: {} }, { Origin: 'http://evil.example' });
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: 'origin' });
  r = await s.put({ baseRev: 0, state: {} }, { Origin: 'http://' + host });
  assert.equal(r.status, 200);
  r = await s.put({ baseRev: 1, state: {} });
  assert.equal(r.status, 200);
  r = await fetch(s.base + '/api/data', { headers: { Origin: 'http://evil.example' } });
  assert.equal(r.status, 200);
}));

test('Basic auth', () => withServer({ password: 'sesame' }, async (s) => {
  let r = await fetch(s.base + '/api/data');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'), 'Basic realm="DriveShelf"');
  assert.equal((await fetch(s.base + '/')).status, 401);
  const cred = (u, p) => ({ Authorization: 'Basic ' + Buffer.from(u + ':' + p).toString('base64') });
  assert.equal((await fetch(s.base + '/api/data', { headers: cred('x', 'wrong') })).status, 401);
  assert.equal((await fetch(s.base + '/api/data', { headers: cred('anyone', 'sesame') })).status, 200);
  assert.equal((await fetch(s.base + '/', { headers: cred('', 'sesame') })).status, 200);
  assert.equal((await s.put({ baseRev: 0, state: {} })).status, 401);
  assert.equal((await s.put({ baseRev: 0, state: {} }, cred('u', 'sesame'))).status, 200);
  r = await fetch(s.base + '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, version: '0.2.0' });
}));

test('atomic write leaves no .tmp and persists across restarts', () => withServer({}, async (s) => {
  await s.put({ baseRev: 0, state: { a: 1 } });
  const files = fs.readdirSync(s.dataDir);
  assert.ok(files.includes('data.json'));
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
  const saved = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'data.json'), 'utf8'));
  assert.equal(saved.rev, 1);
  const s2 = createServer({ dataDir: s.dataDir, indexPath: s.indexPath });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  try {
    const d = await (await fetch('http://127.0.0.1:' + s2.address().port + '/api/data')).json();
    assert.deepEqual(d.state, { a: 1 });
  } finally { s2.closeAllConnections(); s2.close(); }
}));

test('history is throttled and pruned to 30', () => {
  let t = Date.parse('2030-01-01T00:00:00Z');
  return withServer({ now: () => t, historyIntervalMs: 1000 }, async (s) => {
    const hist = () => fs.readdirSync(path.join(s.dataDir, 'history'));
    await s.put({ baseRev: 0, state: {} });
    t += 500; // within the interval: no new snapshot
    await s.put({ baseRev: 1, state: {} });
    assert.equal(hist().length, 1);
    assert.match(hist()[0], /^data-2030-01-01T00-00-00-000Z\.json$/);
    for (let i = 2; i < 40; i++) {
      t += 1000;
      await s.put({ baseRev: i, state: { i } });
    }
    const names = hist().sort();
    assert.equal(names.length, 30);
    const last = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'history', names[29]), 'utf8'));
    assert.equal(last.rev, 40);
  });
});

test('history respects the newest existing snapshot at startup', () => withServer({
  setup: (dir) => {
    fs.mkdirSync(path.join(dir, 'history'));
    fs.writeFileSync(path.join(dir, 'history', 'data-2020-01-01T00-00-00-000Z.json'), '{}');
  },
}, async (s) => {
  await s.put({ baseRev: 0, state: {} });
  assert.equal(fs.readdirSync(path.join(s.dataDir, 'history')).length, 1);
}));

test('corrupt data.json is renamed and the server starts empty', () => {
  const orig = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(m);
  return withServer({ setup: (dir) => fs.writeFileSync(path.join(dir, 'data.json'), '{not json') }, async (s) => {
    console.warn = orig;
    assert.equal(warned.length, 1);
    const files = fs.readdirSync(s.dataDir);
    assert.ok(files.some((f) => /^data\.json\.corrupt-\d+$/.test(f)));
    assert.ok(!files.includes('data.json'));
    const d = await (await fetch(s.base + '/api/data')).json();
    assert.equal(d.rev, 0);
    assert.equal((await s.put({ baseRev: 0, state: {} })).status, 200);
  }).finally(() => { console.warn = orig; });
});

test('other paths are 404 and never map to files', () => withServer({}, async (s) => {
  for (const p of ['/server/server.js', '/..%2findex.html',
    '/data.json', '/favicon.ico', '/index.html/', '/api/nope', '/api']) {
    const r = await fetch(s.base + p);
    assert.equal(r.status, 404, p);
    await r.text();
  }
  // raw path with dot segments, not normalised by fetch
  const http = require('node:http');
  const rawStatus = (p) => new Promise((resolve, reject) => {
    const u = new URL(s.base);
    http.get({ host: u.hostname, port: u.port, path: p }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  for (const p of ['/../index.html', '/%2e%2e/index.html']) assert.equal(await rawStatus(p), 404, p);
  const r = await fetch(s.base + '/api/nope');
  assert.deepEqual(await r.json(), { error: 'not-found' });
}));

test('405 for wrong methods on known routes', () => withServer({}, async (s) => {
  for (const [m, p] of [['POST', '/api/data'], ['DELETE', '/api/data'], ['POST', '/api/health'], ['POST', '/']]) {
    const r = await fetch(s.base + p, { method: m });
    assert.equal(r.status, 405, m + ' ' + p);
    await r.text();
  }
}));

test('HEAD works on health and page', () => withServer({}, async (s) => {
  assert.equal((await fetch(s.base + '/api/health', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(s.base + '/', { method: 'HEAD' })).status, 200);
}));
