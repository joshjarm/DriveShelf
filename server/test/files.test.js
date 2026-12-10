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

test('WizTree: full file tree, search filters, treemap, and insights', async () => {
  const scan = makeScanDir();
  // Add an identical-size duplicate file for duplicate-finder testing
  fs.writeFileSync(path.join(scan, 'tank', 'photos', 'dup-copy.mp3'), Buffer.alloc(50000, 2));
  try {
    const files = createFiles({ scanDir: scan });
    files.start('tank');
    assert.equal((await waitDone(files)).state, 'done');

    // Extended tree returns all 30 files in /many when fileLimit=0 and supports sorting by name
    const manyAll = files.tree('tank', '/many', 1, { fileLimit: 0, sort: 'n', order: 'asc' });
    assert.equal(manyAll.files.length, 30);
    assert.equal(manyAll.otherFiles, null);
    assert.equal(manyAll.files[0].name, 'f0.txt');
    assert.ok(manyAll.files[0].m > 0);

    // Search: wildcard, exclude, ext, minSize, regex, subtree
    const mkv = files.search('tank', { q: '*.mkv' });
    assert.equal(mkv.totalMatches, 3);
    const noLink = files.search('tank', { q: '*.mkv', exclude: '*link*' });
    assert.equal(noLink.totalMatches, 2);
    const inMedia = files.search('tank', { path: '/media', ext: 'mp3' });
    assert.equal(inMedia.totalMatches, 1);
    assert.equal(inMedia.items[0].name, 'song.mp3');
    const big = files.search('tank', { minSize: 100000 });
    assert.equal(big.totalMatches, 2);
    const rx = files.search('tank', { q: '^f1[0-5]\\.txt$', regex: true, matchPath: false });
    assert.equal(rx.totalMatches, 6);
    const badRx = files.search('tank', { q: '[unclosed', regex: true });
    assert.equal(badRx.error, 'invalid-regex');
    const dirsOnly = files.search('tank', { kind: 'dirs', q: 'mov' });
    assert.equal(dirsOnly.totalMatches, 1);
    assert.equal(dirsOnly.items[0].path, '/media/movies');

    // Treemap returns nested structure with exact totals
    const tm = files.treemap('tank', '/', { metric: 's', maxNodes: 500 });
    assert.equal(tm.path, '/');
    assert.ok(tm.node.k.length >= 3);
    assert.equal(tm.total, files.report('tank').totals.size);

    // Insights finds the 50,000-byte duplicate pair (song.mp3 + dup-copy.mp3)
    const ins = files.insights('tank', '/');
    assert.ok(ins.duplicates.groups.some((g) => g.s === 50000 && g.count === 2));
    assert.equal(ins.ageBuckets.length, 7);
    assert.ok(ins.ageBuckets[0].f > 0);
  } finally { fs.rmSync(scan, { recursive: true, force: true }); }
});

test('Verbose scan archives survive disconnected RAID & server restart, export/import CSV+GZ, compare, and file colors', async () => {
  const scan = makeScanDir();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-arch-'));
  const dataDir = path.join(root, 'data');
  const indexPath = path.join(root, 'index.html');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(indexPath, '<html><head></head></html>');

  let server = createServer({ dataDir, indexPath, scanDir: scan });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let base = 'http://127.0.0.1:' + server.address().port;
  const req = (method, p, body, hdrs = {}) => fetch(base + p, {
    method,
    headers: { ...(body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...hdrs },
    body: body === undefined ? undefined : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)),
  });

  try {
    // Set custom file-type colors
    let r = await req('PUT', '/api/files/colors', { ext: { mkv: '#112233', bad: 'nothex' }, groups: { video: '#445566' } });
    assert.equal(r.status, 200);
    let cols = await r.json();
    assert.deepEqual(cols, { ext: { mkv: '#112233' }, groups: { video: '#445566' } });

    // Scan live root 'tank'
    assert.equal((await req('POST', '/api/files/scan', { root: 'tank' })).status, 202);
    for (let i = 0; i < 200; i++) {
      const st = await (await fetch(base + '/api/files')).json();
      if (st.job.state !== 'running') break;
      await sleep(10);
    }

    // Verbose save with poolInfo + notes + tags
    const saveRes = await req('POST', '/api/files/scans', {
      root: 'tank',
      name: 'Tank Cold Archive',
      pool: 'tank',
      tags: ['cold-storage', 'shelf-b'],
      notes: 'Unplugged 6x4TB RAIDZ2',
      poolInfo: { pool: 'tank', vdevs: [{ name: 'tank · Z2', layout: 'raidz2', drives: 6 }], drives: [{ id: 'D01', sn: 'K7Q2', gb: 4000 }] },
    });
    assert.equal(saveRes.status, 201);
    const saved = (await saveRes.json()).scan;
    assert.equal(saved.name, 'Tank Cold Archive');
    assert.equal(saved.hasPoolInfo, true);
    assert.equal(saved.poolDrives, 1);
    assert.ok(saved.archiveBytes > 0);

    // Export WizTree CSV & gzipped archive
    const csvRes = await fetch(base + '/api/files/scans/' + saved.id + '/export?format=csv');
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /^File Name,Size,Allocated,Modified,Attributes,Files,Folders/);
    assert.ok(csvText.includes('/tank/media/movies/a.mkv'));

    const gzRes = await fetch(base + '/api/files/scans/' + saved.id + '/export?format=gz');
    assert.equal(gzRes.status, 200);
    const gzBuf = Buffer.from(await gzRes.arrayBuffer());
    assert.equal(gzBuf[0], 0x1f);
    assert.equal(gzBuf[1], 0x8b);

    // Simulate disconnecting the RAID (remove /scan/tank) and restarting DriveShelf server!
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(path.join(scan, 'tank'), { recursive: true, force: true });

    server = createServer({ dataDir, indexPath, scanDir: scan });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + server.address().port;

    // Colors survived restart
    cols = await (await fetch(base + '/api/files/colors')).json();
    assert.equal(cols.ext.mkv, '#112233');

    // Live root 'tank' is gone, but the saved archive is still fully accessible!
    const st2 = await (await fetch(base + '/api/files')).json();
    assert.deepEqual(st2.roots.map((x) => x.name), ['backup']);
    assert.equal(st2.scans.length, 1);
    assert.equal(st2.scans[0].id, saved.id);

    const archTree = await (await fetch(base + '/api/files/tree?scanId=' + saved.id + '&path=/many&fileLimit=0')).json();
    assert.equal(archTree.files.length, 30);
    const archSearch = await (await fetch(base + '/api/files/search?scanId=' + saved.id + '&q=*.mkv')).json();
    assert.equal(archSearch.totalMatches, 3);
    const archTm = await (await fetch(base + '/api/files/treemap?scanId=' + saved.id)).json();
    assert.ok(archTm.node.k.length >= 3);
    const archDet = await (await fetch(base + '/api/files/scans/' + saved.id)).json();
    assert.equal(archDet.scan.poolInfo.drives[0].sn, 'K7Q2');

    // Update archive metadata
    const patchRes = await req('PATCH', '/api/files/scans/' + saved.id, { name: 'Tank Renamed', notes: 'Moved to vault' });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).scan.name, 'Tank Renamed');

    // Import WizTree CSV (with an extra file so compare shows a diff!)
    const csvPlus = csvText + '"/tank/extra/new-movie.mkv",500000,500000,"2026-12-01 10:00:00","",0,0\r\n';
    const impCsv = await req('POST', '/api/files/scans', { csv: csvPlus, name: 'CSV Import' });
    assert.equal(impCsv.status, 201);
    const csvScan = (await impCsv.json()).scan;
    assert.equal(csvScan.totals.files, 38);

    // Import raw gzipped .dsscan.json.gz
    const impGz = await req('POST', '/api/files/scans', gzBuf, { 'Content-Type': 'application/gzip' });
    assert.equal(impGz.status, 201);

    // Compare original saved archive vs CSV import with extra file
    const cmp = await (await fetch(base + '/api/files/compare?a=scan:' + saved.id + '&b=scan:' + csvScan.id)).json();
    assert.equal(cmp.delta.f, 1);
    assert.ok(cmp.folders.some((f) => f.path === '/extra' && f.status === 'added'));

    // Delete archive
    assert.equal((await req('DELETE', '/api/files/scans/' + csvScan.id)).status, 200);
    assert.equal((await fetch(base + '/api/files/scans/' + csvScan.id)).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(scan, { recursive: true, force: true });
  }
});

test('Native C scanner (ds-scan) matches JS fallback, handles skipSystem and unreadable folders', async (t) => {
  const cp = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-native-'));
  const bin = path.join(tmp, 'ds-scan');
  const src = path.join(__dirname, '..', 'ds-scan.c');
  const comp = cp.spawnSync('gcc', ['-O2', '-Wall', '-Wextra', '-pthread', src, '-o', bin], { encoding: 'utf8' });
  if (comp.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    t.skip('gcc not available in test environment');
    return;
  }
  const scan = makeScanDir();
  // Add root-level TrueNAS app/system dirs + a file with spaces/unicode
  fs.mkdirSync(path.join(scan, 'tank', '.ix-apps', 'docker'), { recursive: true });
  fs.writeFileSync(path.join(scan, 'tank', '.ix-apps', 'docker', 'layer.bin'), Buffer.alloc(123456, 3));
  fs.mkdirSync(path.join(scan, 'tank', '.system', 'rrd'), { recursive: true });
  fs.writeFileSync(path.join(scan, 'tank', '.system', 'rrd', 'stat.db'), Buffer.alloc(23456, 4));
  fs.writeFileSync(path.join(scan, 'tank', 'media', 'café clip 01.mp4'), Buffer.alloc(12000, 5));
  const locked = path.join(scan, 'tank', 'photos', 'locked-dir');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'secret.bin'), Buffer.alloc(999, 6));
  const nonRoot = !(process.getuid && process.getuid() === 0);
  if (nonRoot) fs.chmodSync(locked, 0o000);

  try {
    const fNative = createFiles({ scanDir: scan, nativeBin: bin });
    const fJs = createFiles({ scanDir: scan, nativeBin: null });
    assert.equal(fNative.status().nativeScanner, true);
    assert.equal(fJs.status().nativeScanner, false);

    // 1. Default skipSystem: true skips .ix-apps and .system on both engines
    fNative.start('tank');
    fJs.start('tank');
    const jN = await waitDone(fNative);
    const jJ = await waitDone(fJs);
    assert.equal(jN.state, 'done');
    assert.equal(jN.engine, 'native');
    assert.equal(jJ.engine, 'js');
    const rN = fNative.report('tank', { allTypes: true });
    const rJ = fJs.report('tank', { allTypes: true });
    assert.deepEqual(rN.totals, rJ.totals);
    assert.equal(rN.errors, rJ.errors);
    if (nonRoot) assert.deepEqual(rN.errSamples, [{ path: '/photos/locked-dir', error: 'EACCES' }]);
    assert.deepEqual(rN.types, rJ.types);
    assert.equal(fNative.search('tank', { q: 'café' }).totalMatches, 1);
    assert.equal(fNative.search('tank', { q: 'layer.bin' }).totalMatches, 0, '.ix-apps skipped by default');

    // 2. skipSystem: false includes .ix-apps and .system
    fNative.start('tank', { skipSystem: false });
    assert.equal((await waitDone(fNative)).state, 'done');
    const rAll = fNative.report('tank');
    assert.equal(rAll.totals.files, rN.totals.files + 2);
    assert.equal(rAll.totals.size, rN.totals.size + 123456 + 23456);
    assert.equal(fNative.search('tank', { q: 'layer.bin' }).totalMatches, 1);
  } finally {
    if (nonRoot) fs.chmodSync(locked, 0o755);
    fs.rmSync(scan, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
