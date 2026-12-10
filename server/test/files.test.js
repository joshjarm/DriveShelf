'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server.js');
const { createFiles, keepTop, extOf } = require('../files.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// /scan/tank with folders, a hard link, a .zfs folder that must be skipped, and an empty second root.
function makeScanDir() {
  const scan = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-scan-'));
  const t = path.join(scan, 'tank');
  const w = (rel, bytes) => { fs.mkdirSync(path.dirname(path.join(t, rel)), { recursive: true }); fs.writeFileSync(path.join(t, rel), Buffer.alloc(bytes, 1)); };
  w('media/movies/a.mkv', 300000);
  w('media/movies/b.MKV', 200000);
  w('media/song.mp3', 50000);
  w('photos/2024/img1.jpg', 40000);
  w('photos/2024/img2.jpg', 30000);
  w('readme', 1000);
  w('.zfs/snapshot/old/huge.bin', 900000);
  fs.linkSync(path.join(t, 'media/movies/a.mkv'), path.join(t, 'photos/a-link.mkv'));
  for (let i = 0; i < 30; i++) w('many/f' + i + '.txt', 100 + i);
  fs.mkdirSync(path.join(scan, 'backup'));
  fs.writeFileSync(path.join(scan, 'not-a-folder'), 'x');
  return scan;
}

async function waitDone(files) {
  for (let i = 0; i < 200; i++) {
    const j = files.status().job;
    if (j && j.state !== 'running') return j;
    await sleep(10);
  }
  throw new Error('scan did not finish');
}

test('keepTop keeps the largest, sorted, and returns what fell out', () => {
  const a = [];
  assert.equal(keepTop(a, ['x', 5], 1, 2), null);
  assert.equal(keepTop(a, ['y', 9], 1, 2), null);
  assert.deepEqual(keepTop(a, ['z', 7], 1, 2), ['x', 5]);
  assert.deepEqual(keepTop(a, ['w', 1], 1, 2), ['w', 1]);
  assert.deepEqual(a, [['y', 9], ['z', 7]]);
});

test('extOf: lower case, none for dotfiles, no dot or very long tails', () => {
  assert.equal(extOf('A.MKV'), 'mkv');
  assert.equal(extOf('.bashrc'), '');
  assert.equal(extOf('readme'), '');
  assert.equal(extOf('x.'), '');
  assert.equal(extOf('x.thisisnotanextension'), '');
});

test('scan: totals, folder sizes, hard links once, .zfs skipped, top files, types', async () => {
  const scan = makeScanDir();
  try {
    const files = createFiles({ scanDir: scan });
    assert.deepEqual(files.roots(), ['backup', 'tank']);
    assert.deepEqual(files.start('nope'), { ok: false, error: 'no-root' });
    assert.deepEqual(files.start('../etc'), { ok: false, error: 'no-root' });
    assert.equal(files.start('tank').ok, true);
    assert.equal(files.start('tank').error, 'busy');
    const j = await waitDone(files);
    assert.equal(j.state, 'done');
    const logical = 300000 + 200000 + 50000 + 40000 + 30000 + 1000 + Array.from({ length: 30 }, (_, i) => 100 + i).reduce((a, b) => a + b, 0);
    const rep = files.report('tank');
    assert.equal(rep.totals.size, logical, 'the hard link and .zfs are not counted');
    assert.equal(rep.totals.files, 37);
    assert.equal(rep.errors, 0);
    assert.ok(['/media/movies/a.mkv', '/photos/a-link.mkv'].includes(rep.top[0].path), 'whichever link was seen first');
    assert.equal(rep.top[0].s, 300000);
    assert.equal(rep.types.find((t) => t.ext === 'mkv').f, 3, 'b.MKV counts as mkv; the link is a file too');
    assert.equal(rep.types.find((t) => t.ext === 'mkv').s, 500000);

    const root = files.tree('tank', '', 2);
    assert.equal(root.path, '/');
    assert.equal(root.s, logical);
    assert.deepEqual(root.dirs.map((d) => d.name).sort(), ['many', 'media', 'photos']);
    assert.equal(root.dirs.at(-1).name, 'many', 'sorted by size');
    const media = root.dirs.find((d) => d.name === 'media');
    assert.equal(root.dirs.find((d) => d.name === 'photos').s + media.s, 300000 + 200000 + 50000 + 40000 + 30000);
    assert.deepEqual(media.dirs.map((d) => d.name), ['movies']);
    assert.equal(media.dirs[0].more, true);
    assert.deepEqual(root.files.map((f) => f.name), ['readme']);
    assert.ok(!root.dirs.some((d) => d.name === '.zfs'));

    const many = files.tree('tank', '/many', 1);
    assert.equal(many.files.length, 24);
    assert.equal(many.otherFiles.f, 6);
    assert.equal(many.own.s, many.s);
    assert.equal(many.files.reduce((a, f) => a + f.s, 0) + many.otherFiles.s, many.s);

    assert.equal(files.tree('tank', '/media/nope', 1), null);
    assert.equal(files.tree('backup', '', 1), null, 'not scanned yet');
    assert.equal(files.status().roots.find((r) => r.name === 'tank').last.files, 37);
  } finally { fs.rmSync(scan, { recursive: true, force: true }); }
});

test('scan: an unreadable folder is counted as an error and the scan goes on', { skip: process.getuid && process.getuid() === 0 }, async () => {
  const scan = makeScanDir();
  const locked = path.join(scan, 'tank', 'photos', '2024');
  fs.chmodSync(locked, 0o000);
  try {
    const files = createFiles({ scanDir: scan });
    files.start('tank');
    const j = await waitDone(files);
    assert.equal(j.state, 'done');
    const rep = files.report('tank');
    assert.equal(rep.errors, 1);
    assert.deepEqual(rep.errSamples, [{ path: '/photos/2024', error: 'EACCES' }]);
    const photos = files.tree('tank', '/photos', 1);
    assert.equal(photos.dirs[0].e, 1);
  } finally { fs.chmodSync(locked, 0o755); fs.rmSync(scan, { recursive: true, force: true }); }
});

test('cancel stops a scan and keeps the previous result', async () => {
  const scan = makeScanDir();
  try {
    const files = createFiles({ scanDir: scan });
    files.start('tank');
    await waitDone(files);
    files.start('tank');
    files.cancel();
    const j = await waitDone(files);
    assert.equal(j.state, 'cancelled');
    assert.ok(files.report('tank'), 'the earlier scan is still there');
  } finally { fs.rmSync(scan, { recursive: true, force: true }); }
});

test('API: /api/files, scan, tree, report, errors and methods', async () => {
  const scan = makeScanDir();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-test-'));
  const dataDir = path.join(root, 'data');
  const indexPath = path.join(root, 'index.html');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(indexPath, '<html><head></head></html>');
  const server = createServer({ dataDir, indexPath, scanDir: scan });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    let st = await (await fetch(base + '/api/files')).json();
    assert.deepEqual(st.roots.map((r) => r.name), ['backup', 'tank']);
    assert.equal(st.job, null);
    assert.equal((await post('/api/files/scan', { root: 'x' })).status, 404);
    assert.equal((await post('/api/files/scan', { root: 5 })).status, 400);
    assert.equal((await post('/api/files/scan', '{')).status, 400);
    assert.equal((await fetch(base + '/api/files/scan')).status, 405);
    assert.equal((await fetch(base + '/api/files/tree?root=tank')).status, 404, 'nothing scanned yet');
    const r = await post('/api/files/scan', { root: 'tank' });
    assert.equal(r.status, 202);
    assert.equal((await r.json()).job.root, 'tank');
    for (let i = 0; i < 200; i++) {
      st = await (await fetch(base + '/api/files')).json();
      if (st.job.state !== 'running') break;
      await sleep(10);
    }
    assert.equal(st.job.state, 'done');
    const t = await (await fetch(base + '/api/files/tree?root=tank&path=' + encodeURIComponent('/media') + '&depth=2')).json();
    assert.equal(t.name, 'media');
    assert.equal(t.path, '/media');
    const rep = await (await fetch(base + '/api/files/report?root=tank')).json();
    assert.equal(rep.totals.files, 37);
    assert.equal((await post('/api/files/cancel')).status, 200);
    const cross = await fetch(base + '/api/files/scan', { method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: '{"root":"tank"}' });
    assert.equal(cross.status, 403);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(scan, { recursive: true, force: true });
  }
});

test('API: no scan folder means no roots, not an error', async () => {
  const files = createFiles({ scanDir: path.join(os.tmpdir(), 'ds-does-not-exist-' + process.pid) });
  assert.deepEqual(files.status().roots, []);
});
