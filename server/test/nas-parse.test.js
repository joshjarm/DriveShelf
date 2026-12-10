'use strict';
// Tests the NAS import module (<script id="ds-nas"> in index.html) on its own, outside a browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
const block = (open) => {
  const i = html.indexOf(open);
  assert.ok(i >= 0, 'missing ' + open);
  const j = html.indexOf('</script>', i);
  return html.slice(i + open.length, j);
};
const ctx = vm.createContext({});
vm.runInContext(block('<script id="ds-nas">'), ctx);
const NAS = ctx.NAS;
const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const plain = (o) => JSON.parse(JSON.stringify(o)); // vm objects -> this realm, for deepEqual

const tnText = NAS.parse(fx('collector-truenas.txt'));
const tnApi = NAS.fromTrueNAS(JSON.parse(fx('truenas-api.json')));
const empty = () => ({ servers: [], drives: [], vdevs: [], bays: [], poolNotes: {}, poolMeta: {} });
const choose = (pl, extra) => ({ pools: Object.fromEntries(pl.pools.map((p) => [p.name, p.include])), unused: true, notes: true, place: false, shelveMissing: false, ...extra });

test('collector block is in index.html, read-only and safe inside a script tag', () => {
  const sh = block('<script type="text/plain" id="ds-collector">').trim();
  assert.match(sh, /^#!\/bin\/sh/);
  for (const cmd of ['lsblk -J -b', 'zpool status -P -L', 'zpool list -H -p', 'zfs list -H -p -d 1', 'zfs list -H -p -t filesystem,volume']) assert.ok(sh.includes(cmd), cmd);
  assert.doesNotMatch(sh, /\b(rm|zpool (create|destroy|add|remove|offline|online|replace|import|export|set)|zfs (create|destroy|set|rename|snapshot))\b/);
});

test('parse: TrueNAS collector output pasted from a terminal (CRLF, prompts around it)', () => {
  const s = tnText;
  assert.equal(s.host, 'nas');
  assert.deepEqual(plain(s.disks.map((d) => d.key)), ['sda', 'sdb', 'sdc', 'sdd', 'sde', 'sdf', 'sdg', 'sdh', 'sdi', 'sdj', 'nvme0n1', 'nvme1n1', 'sdk', 'sdl']);
  const sda = s.disks[0];
  assert.equal(sda.serial, 'WD-WCC7K7Q2A'); assert.equal(sda.type, 'HDD'); assert.equal(sda.bytes, 4000787030016); assert.equal(sda.bus, 'SATA'); assert.equal(sda.port, 0);
  assert.equal(s.disks.find((d) => d.key === 'sdg').type, 'SSD'); // rota "0" as a string
  assert.equal(s.disks.find((d) => d.key === 'sdg').bytes, 480103981056); // size as a string
  assert.equal(s.disks.find((d) => d.key === 'sdi').port, 10); // after the 8 SATA ports and 2 NVMe slots
  assert.equal(s.disks.find((d) => d.key === 'sdi').model, 'TOSHIBA MG08ACA08TE'); // SAS vendor joined to the model
  const tank = s.pools.find((p) => p.name === 'tank');
  assert.equal(tank.health, 'DEGRADED');
  assert.deepEqual(plain(tank.vdevs.map((v) => [v.cls, v.layout, v.members.map((m) => m.disk)])), [
    ['data', 'raidz2', ['sda', 'sdb', 'sdc', 'sdd', 'sde', 'sdf']],
    ['special', 'mirror', ['nvme0n1', 'nvme1n1']],
    ['log', 'disk', ['sdg']], ['cache', 'disk', ['sdh']], ['spare', 'disk', ['sdi']]]);
  const sdf = tank.vdevs[0].members[5];
  assert.equal(sdf.state, 'FAULTED'); assert.equal(sdf.errors, 1203);
  assert.equal(tank.usedB, 9612345678901); assert.equal(tank.availB, 5512345678901); assert.equal(tank.enc, true);
  assert.deepEqual(plain(tank.datasets.map((d) => d.name)), ['media', 'photos', 'vm disks']);
  const boot = s.pools.find((p) => p.name === 'boot-pool');
  assert.deepEqual(plain(boot.vdevs.map((v) => v.members.map((m) => m.disk))), [['sdk', 'sdl']]);
  assert.deepEqual(plain(s.warnings), []);
});

test('fromTrueNAS gives the same picture as the collector', () => {
  const a = tnApi, b = tnText;
  assert.equal(a.host, 'nas');
  const tank = (s) => s.pools.find((p) => p.name === 'tank');
  const shape = (p) => p.vdevs.map((v) => [v.cls, v.layout, v.members.map((m) => [m.disk, m.state])]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
  assert.deepEqual(plain(shape(tank(a))), plain(shape(tank(b))));
  assert.deepEqual(plain(tank(a).datasets), plain(tank(b).datasets)); // nested children flattened, movies (depth 2) dropped
  assert.equal(tank(a).usedB, tank(b).usedB);
  for (const d of a.disks) {
    const o = b.disks.find((x) => x.key === d.key);
    assert.equal(normalize(d.serial), normalize(o.serial)); assert.equal(d.type, o.type); assert.equal(d.bytes, o.bytes);
  }
  assert.equal(a.disks.find((d) => d.key === 'sdi').bus, 'SAS');
  function normalize(s) { return NAS.normSerial(s); }
});

// ---- dataset tree (disk usage view) ----
const node = (sp, name) => {
  const find = (n) => n.name === name ? n : n.kids.reduce((f, k) => f || find(k), null);
  return sp.pools.reduce((f, p) => f || find(p.root), null);
};

test('space from collector output: full tree, space split, volumes, pools sorted with boot last', () => {
  const sp = tnText.space;
  assert.equal(sp.partial, false);
  assert.deepEqual(plain(sp.pools.map((p) => p.name)), ['tank', 'boot-pool']);
  const tank = sp.pools[0];
  assert.equal(tank.health, 'DEGRADED');
  assert.equal(tank.used, 9612345678901);
  assert.equal(tank.size, 9612345678901 + 5512345678901);
  assert.deepEqual(plain(tank.root.kids.map((k) => k.leaf)), ['media', 'photos', 'vm disks', '.ix-apps', '.system']);
  assert.equal(tank.root.snap, 480345678901);
  assert.equal(tank.root.self, 2000000000000);
  const media = node(sp, 'tank/media');
  assert.deepEqual(plain(media.kids.map((k) => k.name)), ['tank/media/movies']);
  assert.equal(media.snap, 200000000000);
  const vm = node(sp, 'tank/vm disks');
  assert.equal(vm.type, 'vol');
  assert.equal(vm.refres, 400000000000);
  assert.equal(vm.ratio, 1.35);
  assert.equal(vm.enc, true);
  assert.equal(node(sp, 'boot-pool/ROOT').enc, false);
});

test('space from older collector output (no zfs-space): top level only, own data worked out', () => {
  const sp = NAS.parse(fx('collector-proxmox.txt')).space;
  assert.equal(sp.partial, true);
  const r = sp.pools.find((p) => p.name === 'rpool').root;
  assert.deepEqual(plain(r.kids.map((k) => k.leaf)), ['data', 'ROOT']);
  assert.equal(r.snap, null);
  assert.equal(r.child, 412316860416);
  assert.equal(r.self, 0);
});

test('space from the TrueNAS API: nested children, given and worked-out splits, mountpoint', () => {
  const sp = tnApi.space;
  assert.equal(sp.source, 'truenas');
  assert.deepEqual(plain(sp.pools.map((p) => p.name)), ['tank']);
  const media = node(sp, 'tank/media');
  assert.equal(media.child, 4000000000000);
  assert.equal(media.self, 1200000000000, 'used minus children when TrueNAS gives no split');
  const photos = node(sp, 'tank/photos');
  assert.equal(photos.self, 1100000000000);
  assert.equal(photos.snap, 300000000000);
  assert.equal(photos.ratio, 1.02);
  assert.equal(photos.mount, '/mnt/tank/photos');
  assert.equal(node(sp, 'tank/vm disks').type, 'vol');
});

test('spaceTree: a missing parent hangs a dataset on the nearest ancestor; bad rows are dropped', () => {
  const pools = NAS.spaceTree([
    { name: 'p', used: 100, avail: 50 },
    { name: 'p/a/b', used: 40, avail: 50 },
    { name: 'p/c', used: null },
    { name: '', used: 5 },
    { name: 'p', used: 1 },
  ]);
  assert.equal(pools.length, 1);
  const r = pools[0].root;
  assert.deepEqual(plain(r.kids.map((k) => [k.name, k.leaf])), [['p/a/b', 'a/b']]);
  assert.equal(r.used, 100);
  assert.equal(r.self, 60);
  assert.equal(pools[0].size, 150);
});

test('parse: Proxmox output with spaces instead of tabs, a resilvering replacement and a missing disk', () => {
  const s = NAS.parse(fx('collector-proxmox.txt'));
  const rp = s.pools[0];
  assert.equal(rp.name, 'rpool'); assert.equal(rp.health, 'DEGRADED');
  assert.deepEqual(plain(rp.vdevs.map((v) => [v.layout, v.members.map((m) => [m.disk, m.state])])), [['mirror', [['sda', 'ONLINE'], [null, 'UNAVAIL'], ['sdb', 'ONLINE']]]]);
  assert.equal(rp.usedB, 412316860416); assert.equal(rp.enc, false);
  assert.deepEqual(plain(rp.datasets.map((d) => d.name)), ['ROOT', 'data']);
  assert.equal(s.disks.find((d) => d.key === 'sdc').bus, 'USB');
});

test('parse: junk input gives a warning, not an exception', () => {
  const s = NAS.parse('hello world');
  assert.equal(s.disks.length, 0); assert.equal(s.warnings.length, 1);
  assert.equal(NAS.parse('@@driveshelf meta\nhost=x\n@@driveshelf zpool-status\nno pools available\n').warnings.length, 1); // only the missing lsblk
});

test('makeOf', () => {
  const cases = [['ATA', 'WDC WD40EFRX-68N32N0', 'WD'], ['', 'WUH721414ALE6L4', 'WD'], ['HGST', 'HUH721010AL5200', 'HGST'], ['ATA', 'ST8000VN004-2M2101', 'SG'],
    ['SEAGATE', 'ST4000NM0023', 'SG'], ['TOSHIBA', 'MG08ACA16TE', 'TOSH'], ['', 'Samsung SSD 870 EVO 1TB', 'SAM'], ['', 'CT1000MX500SSD1', 'CRU'],
    ['', 'INTEL SSDSC2BB480G4', 'INTEL'], ['', 'KINGSTON SA400S37120G', 'KING'], ['', 'Some Weird Drive', 'SOME'], ['', '', '']];
  for (const [v, m, want] of cases) assert.equal(NAS.makeOf(v, m), want, `${v} ${m}`);
});

test('plan on an empty DriveShelf: every disk new, boot-pool left out by default', () => {
  const pl = NAS.plan(empty(), tnText, { today: '2026-11-30' });
  assert.equal(pl.pools.find((p) => p.name === 'boot-pool').include, false);
  assert.equal(pl.counts.pools, 1);
  assert.equal(pl.counts.newDrives, 12); // 14 disks minus the two boot SSDs
  assert.equal(pl.counts.faulted, 1);
  const tank = pl.pools.find((p) => p.name === 'tank');
  assert.deepEqual(plain(tank.vdevs.map((v) => [v.layout, v.diskKeys.length])), [['raidz2', 6]]);
  assert.equal(tank.usedGB, 9612.3); assert.equal(tank.usableGB, 15124.7);
  assert.ok(tank.warnings.some((w) => /degraded on the NAS/.test(w)));
  const sda = pl.drives.find((e) => e.diskKey === 'sda');
  assert.deepEqual(plain(sda.fields), { gb: 4001, type: 'HDD', make: 'WD', sn: '7Q2A', serial: 'WD-WCC7K7Q2A', model: 'WDC WD40EFRX-68N32N0' });
  assert.equal(sda.newId, 'D01');
  assert.equal(pl.drives.find((e) => e.diskKey === 'sdg').newId, 'S01');
  assert.deepEqual(plain(pl.drives.find((e) => e.diskKey === 'sdg').role), { k: 'log', pool: 'tank' });
  assert.equal(pl.drives.find((e) => e.diskKey === 'sdj').unused, true);
});

test('apply on an empty DriveShelf builds pools, roles, datasets and notes', () => {
  const pl = NAS.plan(empty(), tnText, { today: '2026-11-30' });
  const s = NAS.apply(empty(), pl, choose(pl));
  assert.equal(s.drives.length, 12);
  assert.equal(s.vdevs.length, 1);
  const v = s.vdevs[0];
  assert.equal(v.pool, 'tank'); assert.equal(v.layout, 'raidz2'); assert.equal(v.c, 0);
  assert.equal(s.drives.filter((d) => d.v === v.id).length, 6);
  const bySerial = (x) => s.drives.find((d) => d.serial === x);
  assert.deepEqual(plain(bySerial('BTWL5123ABCD480QGN').role), { k: 'log', pool: 'tank' });
  assert.equal(bySerial('BTWL5123ABCD480QGN').v, null);
  assert.match(bySerial('WD-WCC7KW8JE').note, /^Failing: FAULTED in tank \(sync 2026-11-30\)$/);
  assert.equal(bySerial('X1C9A0B1FVGG').v, null); // the unused disk came in, on the shelf
  assert.deepEqual(plain(s.poolMeta.tank.ds.map((d) => [d.name, d.gb, d.enc])), [['media', 5200, true], ['photos', 1400, true], ['vm disks', 500, true]]);
  assert.equal(s.poolMeta.tank.enc, true);
  // the input was not touched
  assert.equal(empty().drives.length, 0);
});

test('a second sync changes nothing', () => {
  const pl1 = NAS.plan(empty(), tnText, { today: '2026-11-30' });
  const s1 = NAS.apply(empty(), pl1, choose(pl1));
  const pl2 = NAS.plan(s1, tnApi, { today: '2026-11-30' }); // and the API agrees with the collector
  assert.equal(pl2.counts.newDrives, 0);
  assert.equal(pl2.counts.updatedDrives, 0, JSON.stringify(pl2.drives.filter((e) => e.changes.length).map((e) => [e.diskKey, e.changes])));
  const s2 = NAS.apply(s1, pl2, choose(pl2));
  assert.deepEqual(plain(s2.vdevs), plain(s1.vdevs)); // same vdev id and color
  assert.deepEqual(plain(s2.drives), plain(s1.drives)); // the Failing note is not added twice
  assert.deepEqual(plain(s2.poolMeta), plain(s1.poolMeta));
});

test('matching an inventory typed by hand: last-4 serials, plans kept, vdev color and note kept', () => {
  const st = {
    servers: [{ id: 'srv', name: 'Main NAS', n: 8, cols: 0 }],
    drives: [
      { id: 'D01', gb: 4000, type: 'HDD', make: 'WD', sn: '7Q2A', v: 'vd-tank' }, { id: 'D02', gb: 4000, type: 'HDD', make: 'WD', sn: 'M3XA', v: 'vd-tank' },
      { id: 'D03', gb: 4000, type: 'HDD', make: 'WD', sn: 'P9LD', v: 'vd-tank' }, { id: 'D04', gb: 4000, type: 'HDD', make: 'WD', sn: 'R2VN', v: 'vd-tank' },
      { id: 'D05', gb: 4000, type: 'HDD', make: 'WD', sn: 'T6HC', v: 'vd-tank' }, { id: 'D06', gb: 3000, type: 'HDD', make: '', sn: 'W8JE', v: 'vd-tank', note: 'old one' },
      { id: 'D20', gb: 12000, type: 'HDD', make: 'SG', sn: 'ZZZZ', v: 'vd-plan' }, // a planned drive, not on the NAS
      { id: 'X1', gb: 8000, type: 'HDD', make: 'TOSH', sn: 'FVGG', v: null }, // ambiguous: both Toshibas end in FVGG
    ],
    vdevs: [{ id: 'vd-tank', pool: 'tank', layout: 'raidz2', c: 5, color: '#123456', note: 'main pool' }, { id: 'vd-plan', pool: 'future', layout: 'mirror', c: 1 }],
    bays: [{ d: 'D01' }, { d: 'D02' }, { d: 'D03' }, { d: 'D04' }, { d: 'D05' }, { d: 'D06' }, { d: 'D20' }, null],
    poolNotes: { tank: 'keep me' }, poolMeta: { tank: { enc: true, usedGB: null, usableGB: null, ds: [{ id: 'ds-media', name: 'media', gb: 1, enc: true }] } },
  };
  const pl = NAS.plan(st, tnText, { today: '2026-11-30', serverId: 'srv' });
  const e = (k) => pl.drives.find((x) => x.diskKey === k);
  assert.equal(e('sda').matchId, 'D01'); assert.equal(e('sda').how, 'sn');
  assert.deepEqual(plain(e('sdf').changes), [['gb', 3000, 4001], ['make', '', 'WD'], ['serial', '', 'WD-WCC7KW8JE'], ['model', '', 'WDC WD40EFRX-68N32N0']]);
  assert.equal(e('sdi').matchId, null); assert.equal(e('sdj').matchId, null); // FVGG is ambiguous: no guess
  assert.deepEqual(plain(pl.missing), ['D20']);
  assert.deepEqual(plain(pl.placement), { serverId: 'srv', empty: 1, defaultOn: false });
  assert.equal(pl.pools.find((p) => p.name === 'tank').vdevs[0].reuseId, 'vd-tank');
  const s = NAS.apply(st, pl, choose(pl, { place: true, shelveMissing: true }));
  const tank = s.vdevs.find((v) => v.pool === 'tank');
  assert.deepEqual(plain(tank), { id: 'vd-tank', pool: 'tank', layout: 'raidz2', c: 5, color: '#123456', note: 'main pool' });
  assert.ok(s.vdevs.find((v) => v.id === 'vd-plan')); // DriveShelf-only plan untouched
  assert.equal(s.drives.find((d) => d.id === 'D20').v, 'vd-plan');
  assert.equal(s.drives.find((d) => d.id === 'D06').note, 'old one\nFailing: FAULTED in tank (sync 2026-11-30)');
  assert.equal(s.poolNotes.tank, 'keep me');
  assert.equal(s.poolMeta.tank.ds.find((d) => d.name === 'media').id, 'ds-media'); // dataset id kept by name
  assert.ok(!s.bays.some((b) => b && b.d === 'D20')); // D20 shelved
  // its bay and the empty one are filled with unplaced NAS drives in controller port order: sdg (port 6), then sdh (port 7)
  assert.equal(s.drives.find((d) => d.id === s.bays[6].d).serial, 'BTWL5123ABCD480QGN');
  assert.equal(s.drives.find((d) => d.id === s.bays[7].d).serial, 'S6PTNM0R123456X');
  assert.equal(st.drives[5].note, 'old one'); // input not mutated
});

test('a full serial wins over a last-4 and new ids skip taken ones', () => {
  const st = { ...empty(), drives: [{ id: 'D01', gb: 1, type: 'HDD', make: '', sn: 'AAAA', serial: 'X1C9A0B1FVGG', v: null }, { id: 'D02', gb: 1, type: 'HDD', make: '', sn: 'BBBB', v: null }] };
  const pl = NAS.plan(st, tnApi, { today: '2026-11-30' });
  assert.equal(pl.drives.find((e) => e.diskKey === 'sdj').matchId, 'D01');
  assert.equal(pl.drives.find((e) => e.diskKey === 'sdj').how, 'serial');
  const ids = pl.drives.filter((e) => e.newId).map((e) => e.newId);
  assert.ok(!ids.includes('D01') && !ids.includes('D02'));
  assert.equal(new Set(ids).size, ids.length);
});

test('excluding a pool skips its disks and leaves its DriveShelf vdevs alone', () => {
  const st = { ...empty(), vdevs: [{ id: 'old', pool: 'tank', layout: 'mirror', c: 0 }] };
  const pl = NAS.plan(st, tnText, { today: '2026-11-30' });
  const s = NAS.apply(st, pl, choose(pl, { pools: { tank: false, 'boot-pool': false }, unused: false }));
  assert.equal(s.drives.length, 0);
  assert.deepEqual(plain(s.vdevs), [{ id: 'old', pool: 'tank', layout: 'mirror', c: 0 }]);
});
