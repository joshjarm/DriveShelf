'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server.js');

const FIXTURE = '<!doctype html><html><head><title>t</title></head><body>hi</body></html>';
const COLLECTOR = '#!/bin/sh\necho "<hello>"\nexit 0\n';
const WITH_COLLECTOR = '<!doctype html><html><head></head><body>x<script type="text/plain" id="ds-collector">\n' +
  COLLECTOR + '</script><script>var a = 1;</script></body></html>';
const KEY = 'abcd1234-wxyz';

async function start(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-nas-'));
  const dataDir = path.join(root, 'data');
  const indexPath = path.join(root, 'index.html');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(indexPath, opts.html || FIXTURE);
  const server = createServer({ dataDir, indexPath, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const send = (method, p, body, headers = {}) => fetch(base + p, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const putNas = (body, headers) => send('PUT', '/api/nas', body, headers);
  const close = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { base, dataDir, indexPath, send, putNas, close };
}
async function withServer(opts, fn) {
  const s = await start(opts);
  try { await fn(s); } finally { await s.close(); }
}
const host = (o = {}) => ({ kind: 'truenas', name: 'Main NAS', host: 'nas.local', port: 443, apiKey: KEY, ...o });

test('PUT then GET round trip: no apiKey in any response, keyHint and hasKey correct', () => withServer({}, async (s) => {
  let r = await (await fetch(s.base + '/api/nas')).json();
  assert.deepEqual(r, { hosts: [] });
  const res = await s.putNas({ hosts: [host({ serverId: 'srv1' }), host({ name: 'No key', host: '10.0.0.5', port: 8443, apiKey: undefined })] });
  assert.equal(res.status, 200);
  const put = await res.json();
  const get = await (await fetch(s.base + '/api/nas')).json();
  assert.deepEqual(put, get);
  for (const body of [JSON.stringify(put), JSON.stringify(get)]) assert.ok(!/apiKey|abcd1234-wxyz/.test(body));
  assert.equal(get.hosts.length, 2);
  const [a, b] = get.hosts;
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(a.id, b.id);
  assert.deepEqual({ ...a, id: 'x' }, {
    id: 'x', kind: 'truenas', name: 'Main NAS', host: 'nas.local', port: 443, serverId: 'srv1',
    lastSync: null, pin: null, hasKey: true, keyHint: '…wxyz',
  });
  assert.equal(b.hasKey, false);
  assert.equal(b.keyHint, '');
  assert.equal(b.serverId, null);
  assert.equal(b.port, 8443);
  // stored on disk, atomically, with the key
  const files = fs.readdirSync(s.dataDir);
  assert.ok(files.includes('nas.json'));
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
  const disk = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'nas.json'), 'utf8'));
  assert.equal(disk.hosts[0].apiKey, KEY);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dataDir, 'nas.json')).mode & 0o777, 0o600);
}));

test('nas.json survives a restart', () => withServer({}, async (s) => {
  await s.putNas({ hosts: [host()] });
  const s2 = createServer({ dataDir: s.dataDir, indexPath: s.indexPath });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  try {
    const d = await (await fetch('http://127.0.0.1:' + s2.address().port + '/api/nas')).json();
    assert.equal(d.hosts.length, 1);
    assert.equal(d.hosts[0].keyHint, '…wxyz');
  } finally { s2.closeAllConnections(); s2.close(); }
}));

test('a known id without apiKey keeps its key; a new key replaces it; unknown ids get new ids', () => {
  const calls = [];
  return withServer({ scan: async (o) => { calls.push(o); return { ok: true, pin: 'P1' }; } }, async (s) => {
    const { hosts: [h] } = await (await s.putNas({ hosts: [host()] })).json();
    let r = await (await s.putNas({ hosts: [{ id: h.id, kind: 'truenas', name: 'Renamed', host: 'nas.local', port: 443 }] })).json();
    assert.equal(r.hosts[0].id, h.id);
    assert.equal(r.hosts[0].name, 'Renamed');
    assert.equal(r.hosts[0].keyHint, '…wxyz');
    await s.send('POST', '/api/nas/' + h.id + '/scan');
    assert.equal(calls[0].apiKey, KEY);
    r = await (await s.putNas({ hosts: [{ id: h.id, kind: 'truenas', name: 'R', host: 'nas.local', port: 443, apiKey: 'newkey-7777' }] })).json();
    assert.equal(r.hosts[0].keyHint, '…7777');
    r = await (await s.putNas({ hosts: [{ id: 'not-known', kind: 'truenas', name: 'R', host: 'nas.local', port: 443 }] })).json();
    assert.notEqual(r.hosts[0].id, 'not-known');
    assert.equal(r.hosts[0].hasKey, false);
    // omitting a host from the list removes it
    r = await (await s.putNas({ hosts: [] })).json();
    assert.deepEqual(r, { hosts: [] });
  });
});

test('changing host or port resets the pin; keeping them keeps it (and lastSync)', () => withServer({
  scan: async () => ({ ok: true, kind: 'truenas', pin: 'AA:BB' }),
}, async (s) => {
  const { hosts: [h] } = await (await s.putNas({ hosts: [host()] })).json();
  await (await s.send('POST', '/api/nas/' + h.id + '/scan')).json();
  let cur = (await (await fetch(s.base + '/api/nas')).json()).hosts[0];
  assert.equal(cur.pin, 'AA:BB');
  assert.ok(cur.lastSync);
  const same = { id: h.id, kind: 'truenas', name: 'New name', host: 'nas.local', port: 443 };
  cur = (await (await s.putNas({ hosts: [same] })).json()).hosts[0];
  assert.equal(cur.pin, 'AA:BB');
  assert.ok(cur.lastSync);
  cur = (await (await s.putNas({ hosts: [{ ...same, port: 444 }] })).json()).hosts[0];
  assert.equal(cur.pin, null);
  await (await s.send('POST', '/api/nas/' + h.id + '/scan')).json();
  cur = (await (await s.putNas({ hosts: [{ ...same, port: 444, host: 'other.local' }] })).json()).hosts[0];
  assert.equal(cur.pin, null);
}));

test('validation: every rule rejects with 400 bad-request and a detail', () => withServer({}, async (s) => {
  const long = (n) => 'a'.repeat(n);
  const bad = [
    '{nope', 'null', '[]', '{}', '{"hosts":{}}',
    { hosts: [null] }, { hosts: ['x'] },
    { hosts: [host({ kind: 'other' })] }, { hosts: [host({ kind: undefined })] },
    { hosts: [host({ name: '' })] }, { hosts: [host({ name: long(41) })] }, { hosts: [host({ name: 5 })] },
    { hosts: [host({ host: '' })] }, { hosts: [host({ host: '-evil' })] }, { hosts: [host({ host: '-oProxyCommand=x' })] },
    { hosts: [host({ host: '.x' })] }, { hosts: [host({ host: 'a b' })] }, { hosts: [host({ host: 'a/b' })] },
    { hosts: [host({ host: 'a_b' })] }, { hosts: [host({ host: long(254) })] }, { hosts: [host({ host: 5 })] },
    { hosts: [host({ port: 0 })] }, { hosts: [host({ port: 65536 })] }, { hosts: [host({ port: 1.5 })] },
    { hosts: [host({ port: '443' })] }, { hosts: [host({ port: undefined })] },
    { hosts: [host({ apiKey: 'short' })] }, { hosts: [host({ apiKey: 'has space in it' })] },
    { hosts: [host({ apiKey: long(201) })] }, { hosts: [host({ apiKey: 12345678 })] }, { hosts: [host({ apiKey: '' })] },
    { hosts: [host({ serverId: long(41) })] }, { hosts: [host({ serverId: 5 })] },
    { hosts: [host({ id: 5 })] },
    { hosts: Array.from({ length: 25 }, (_, i) => host({ name: 'n' + i })) },
    { hosts: [host({ id: 'dup' }), host({ id: 'dup', name: 'b' })] },
  ];
  for (const b of bad) {
    const r = await s.putNas(b);
    assert.equal(r.status, 400, JSON.stringify(b).slice(0, 80));
    const j = await r.json();
    assert.equal(j.error, 'bad-request');
    assert.equal(typeof j.detail, 'string');
  }
  assert.deepEqual(await (await fetch(s.base + '/api/nas')).json(), { hosts: [] }, 'nothing was saved');
  // boundaries that are fine
  const ok = { hosts: Array.from({ length: 24 }, (_, i) => host({ name: long(40), host: i === 0 ? 'fe80::1' : 'h' + i, port: 65535, serverId: long(40) })) };
  assert.equal((await s.putNas(ok)).status, 200);
  assert.equal((await s.putNas({ hosts: [host({ port: 1, serverId: null })] })).status, 200);
  assert.equal((await s.putNas({ hosts: [host({ host: '10.1.2.3', apiKey: 'a'.repeat(8) })] })).status, 200);
  const r = await fetch(s.base + '/api/nas', { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
}));

test('scan: stubbed result is passed through with hostId; pin and lastSync are saved on ok', () => {
  const calls = [];
  let result = { ok: true, kind: 'truenas', at: 'now', pin: 'PIN1', system: { hostname: 'n' }, disks: [], pools: [], datasets: [] };
  return withServer({ now: () => Date.parse('2031-02-03T04:05:06Z'), scan: async (o) => { calls.push(o); return result; } }, async (s) => {
    const { hosts: [h] } = await (await s.putNas({ hosts: [host({ port: 8443 })] })).json();
    let r = await s.send('POST', '/api/nas/' + h.id + '/scan');
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body, { ...result, hostId: h.id });
    assert.deepEqual(calls[0], { host: 'nas.local', port: 8443, apiKey: KEY, pin: null });
    const cur = (await (await fetch(s.base + '/api/nas')).json()).hosts[0];
    assert.equal(cur.pin, 'PIN1');
    assert.equal(cur.lastSync, '2031-02-03T04:05:06.000Z');
    assert.ok(!JSON.stringify(body).includes(KEY));
    // second scan sends the stored pin
    await (await s.send('POST', '/api/nas/' + h.id + '/scan', {})).json();
    assert.equal(calls[1].pin, 'PIN1');
    // failure: 200 with the error, nothing saved, new pin not stored
    result = { ok: false, error: 'cert-changed', detail: 'changed', pin: 'PIN2' };
    r = await s.send('POST', '/api/nas/' + h.id + '/scan');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ...result, hostId: h.id });
    assert.equal((await (await fetch(s.base + '/api/nas')).json()).hosts[0].pin, 'PIN1');
    // trustNewCert passes pin:null, and a good result replaces the pin
    result = { ok: true, kind: 'truenas', pin: 'PIN2' };
    await (await s.send('POST', '/api/nas/' + h.id + '/scan', { trustNewCert: true })).json();
    assert.equal(calls[calls.length - 1].pin, null);
    assert.equal((await (await fetch(s.base + '/api/nas')).json()).hosts[0].pin, 'PIN2');
    // only the literal true counts
    await (await s.send('POST', '/api/nas/' + h.id + '/scan', { trustNewCert: 'yes' })).json();
    assert.equal(calls[calls.length - 1].pin, 'PIN2');
  });
});

test('space: asks the scan for datasets only, saves the pin but not lastSync', () => {
  const calls = [];
  let t = Date.parse('2031-02-03T04:05:06Z');
  return withServer({ now: () => t, scan: async (o) => { calls.push(o); return { ok: true, pin: 'PIN1', only: o.only, pools: [], datasets: [] }; } }, async (s) => {
    const { hosts: [h] } = await (await s.putNas({ hosts: [host()] })).json();
    const r = await s.send('POST', '/api/nas/' + h.id + '/space');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).only, 'space');
    assert.equal(calls[0].only, 'space');
    let cur = (await (await fetch(s.base + '/api/nas')).json()).hosts[0];
    assert.equal(cur.pin, 'PIN1');
    assert.equal(cur.lastSync, null);
    await (await s.send('POST', '/api/nas/' + h.id + '/scan')).json();
    assert.equal(calls[1].only, undefined);
    cur = (await (await fetch(s.base + '/api/nas')).json()).hosts[0];
    assert.equal(cur.lastSync, '2031-02-03T04:05:06.000Z');
    t += 60000;
    await (await s.send('POST', '/api/nas/' + h.id + '/space')).json();
    assert.equal((await (await fetch(s.base + '/api/nas')).json()).hosts[0].lastSync, '2031-02-03T04:05:06.000Z');
    assert.equal((await s.send('GET', '/api/nas/' + h.id + '/space')).status, 405);
  });
});

test('scan: unknown id is 404, bad body is 400, wrong method is 405, a throwing scan still answers 200', () => withServer({
  scan: async () => { throw new Error('boom'); },
}, async (s) => {
  let r = await s.send('POST', '/api/nas/nope/scan');
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: 'not-found' });
  const { hosts: [h] } = await (await s.putNas({ hosts: [host(), host({ name: 'keyless', apiKey: undefined })] })).json();
  const all = (await (await fetch(s.base + '/api/nas')).json()).hosts;
  assert.equal((await s.send('POST', '/api/nas/' + h.id + '/scan', '{bad')).status, 400);
  assert.equal((await s.send('POST', '/api/nas/' + h.id + '/scan', '[]')).status, 400);
  assert.equal((await s.send('GET', '/api/nas/' + h.id + '/scan')).status, 405);
  assert.equal((await s.send('DELETE', '/api/nas')).status, 405);
  r = await s.send('POST', '/api/nas/' + h.id + '/scan');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, false);
  assert.equal(j.error, 'protocol');
  assert.equal(j.hostId, h.id);
  // a NAS with no saved key is not scanned at all
  r = await s.send('POST', '/api/nas/' + all[1].id + '/scan');
  assert.equal((await r.json()).error, 'auth');
}));

test('Origin guard and Basic auth apply to the NAS endpoints', () => withServer({
  password: 'sesame', scan: async () => ({ ok: true, pin: 'P' }),
}, async (s) => {
  const cred = { Authorization: 'Basic ' + Buffer.from('u:sesame').toString('base64') };
  const evil = { Origin: 'http://evil.example', ...cred };
  assert.equal((await fetch(s.base + '/api/nas')).status, 401);
  assert.equal((await s.putNas({ hosts: [] })).status, 401);
  assert.equal((await s.send('POST', '/api/nas/x/scan')).status, 401);
  assert.equal((await fetch(s.base + '/collect.sh')).status, 401);
  let r = await s.putNas({ hosts: [host()] }, evil);
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: 'origin' });
  r = await s.putNas({ hosts: [host()] }, cred);
  assert.equal(r.status, 200);
  const { hosts: [h] } = await r.json();
  r = await s.send('POST', '/api/nas/' + h.id + '/scan', undefined, evil);
  assert.equal(r.status, 403);
  assert.equal((await s.send('POST', '/api/nas/' + h.id + '/scan', undefined, cred)).status, 200);
  assert.equal((await fetch(s.base + '/api/nas', { headers: cred })).status, 200);
  // the Origin guard did not let the evil scan through
  assert.equal((await (await fetch(s.base + '/api/nas', { headers: cred })).json()).hosts[0].pin, 'P');
}));

test('corrupt nas.json is set aside and the server starts empty', async () => {
  const orig = console.warn;
  console.warn = () => {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-nas-'));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'index.html'), FIXTURE);
  fs.writeFileSync(path.join(root, 'data', 'nas.json'), '{broken');
  const server = createServer({ dataDir: path.join(root, 'data'), indexPath: path.join(root, 'index.html') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    console.warn = orig;
    assert.deepEqual(await (await fetch('http://127.0.0.1:' + server.address().port + '/api/nas')).json(), { hosts: [] });
    assert.ok(fs.readdirSync(path.join(root, 'data')).some((f) => /^nas\.json\.corrupt-\d+$/.test(f)));
  } finally { console.warn = orig; server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('/collect.sh is 404 without the block', () => withServer({}, async (s) => {
  const r = await fetch(s.base + '/collect.sh');
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: 'not-found' });
}));

test('/collect.sh returns the script text, shares the index cache, and rejects other methods', () => withServer({ html: WITH_COLLECTOR }, async (s) => {
  let r = await fetch(s.base + '/collect.sh');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(await r.text(), COLLECTOR);
  assert.equal((await fetch(s.base + '/collect.sh', { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(s.base + '/collect.sh', { method: 'POST' })).status, 405);
  // the page still renders from the same file, and a changed file is picked up by both
  assert.match(await (await fetch(s.base + '/')).text(), /var a = 1/);
  fs.writeFileSync(s.indexPath, WITH_COLLECTOR.replace('exit 0', 'exit 7'));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(s.indexPath, t, t);
  assert.match(await (await fetch(s.base + '/collect.sh')).text(), /exit 7/);
  // an unterminated block counts as absent
  fs.writeFileSync(s.indexPath, '<script type="text/plain" id="ds-collector">\nabc');
  const t2 = new Date(Date.now() + 10000);
  fs.utimesSync(s.indexPath, t2, t2);
  assert.equal((await fetch(s.base + '/collect.sh')).status, 404);
}));
