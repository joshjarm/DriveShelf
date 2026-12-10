'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { scanTrueNAS, encodeFrame, FrameParser, Rpc, ALLOWED } = require('../truenas.js');

const KEY = fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-key.pem'));
const CERT = fs.readFileSync(path.join(__dirname, 'fixtures', 'tls-cert.pem'));
const CERT_FP = new crypto.X509Certificate(CERT).fingerprint256;
const GOOD_KEY = '1-goodkey_abcdefgh';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ---- fixtures shaped like TrueNAS output ----
const DISKS = [
  { name: 'sda', serial: 'WD-WCC7K7Q2AAAA', model: 'WDC WD40EFRX-68N32N0', size: 4000787030016, type: 'HDD', bus: 'ATA', lunid: '50014ee2b0000001', pool: 'tank' },
  { name: 'sdb', serial: 'S3Z9NB0K123456', model: 'Samsung SSD 860 EVO', size: 500107862016, type: 'SSD', bus: 'SCSI', lunid: null, pool: null },
];
const POOLS = [{
  name: 'tank', status: 'ONLINE',
  topology: {
    data: [{ type: 'RAIDZ2', children: [
      { type: 'DISK', disk: 'sda', device: 'sda1', status: 'ONLINE', stats: { read_errors: 0, write_errors: 0, checksum_errors: 0 } },
    ] }],
    log: [], cache: [], spare: [], special: [], dedup: [],
  },
}];
const DATASETS = [
  { id: 'tank', name: 'tank', pool: 'tank', encrypted: false, used: { parsed: 1000 }, available: { parsed: 2000 } },
  { id: 'tank/media', name: 'tank/media', pool: 'tank', encrypted: true, used: { parsed: 500 }, available: { parsed: 2000 } },
];
const SYSTEM = { hostname: 'nas1', version: 'TrueNAS-25.04.0' };

// ---- server frames (unmasked) ----
function serverFrame(op, payload, fin = true) {
  const d = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let head;
  if (d.length < 126) head = Buffer.from([(fin ? 0x80 : 0) | op, d.length]);
  else if (d.length <= 0xffff) { head = Buffer.alloc(4); head[0] = (fin ? 0x80 : 0) | op; head[1] = 126; head.writeUInt16BE(d.length, 2); }
  else { head = Buffer.alloc(10); head[0] = (fin ? 0x80 : 0) | op; head[1] = 127; head.writeBigUInt64BE(BigInt(d.length), 2); }
  return Buffer.concat([head, d]);
}
const sendJson = (sock, obj) => sock.write(serverFrame(0x1, JSON.stringify(obj)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// In-test TLS WebSocket server. `override[method](msg, sock, log)` may return true when it handled the call.
async function startWs(opts = {}) {
  const log = { methods: [], params: [], rx: 0, pongs: [], masked: [], sockets: new Set() };
  const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    res.writeHead(opts.status || 404);
    res.end('nope');
  });
  if (!opts.status) server.on('upgrade', (req, sock) => {
    log.sockets.add(sock);
    sock.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const parser = new FrameParser();
    sock.on('data', (c) => {
      log.rx += c.length;
      log.masked.push(!!(c[1] & 0x80));
      for (const ev of parser.push(c)) {
        if (ev.type === 'pong') log.pongs.push(true);
        else if (ev.type === 'close') sock.end(serverFrame(0x8, ev.payload));
        else if (ev.type === 'message') handle(JSON.parse(ev.text), sock);
      }
    });
  });
  function handle(msg, sock) {
    log.methods.push(msg.method);
    log.params.push(msg.params);
    const ov = opts.override && opts.override[msg.method];
    if (ov && ov(msg, sock, log) === true) return;
    const ok = (result) => sendJson(sock, { jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'auth.login_with_api_key': return ok(msg.params[0] === GOOD_KEY);
      case 'system.info': return ok(SYSTEM);
      case 'disk.query': return ok(DISKS);
      case 'pool.query': return ok(opts.noPools ? [] : POOLS);
      case 'pool.dataset.query': return ok(DATASETS);
      default: return sendJson(sock, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } });
    }
  }
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const scan = (o = {}) => scanTrueNAS({ host: '127.0.0.1', port, apiKey: GOOD_KEY, ...o });
  const close = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return { port, log, scan, close };
}
async function withWs(opts, fn) {
  const s = await startWs(opts);
  try { await fn(s); } finally { await s.close(); }
}

// ---- end-to-end ----

test('happy path: result shape, pin, call order and parameters', () => withWs({}, async (s) => {
  const r = await s.scan();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.kind, 'truenas');
  assert.equal(r.pin, CERT_FP);
  assert.ok(!Number.isNaN(Date.parse(r.at)));
  assert.deepEqual(r.system, SYSTEM);
  assert.deepEqual(r.disks, DISKS);
  assert.deepEqual(r.pools, POOLS);
  assert.deepEqual(r.datasets, DATASETS);
  assert.deepEqual(s.log.methods, ['auth.login_with_api_key', 'system.info', 'disk.query', 'pool.query', 'pool.dataset.query']);
  assert.deepEqual(s.log.params[0], [GOOD_KEY]);
  assert.deepEqual(s.log.params[1], []);
  assert.deepEqual(s.log.params[2], [[], { extra: { pools: true } }]);
  assert.deepEqual(s.log.params[3], []);
  assert.deepEqual(s.log.params[4], [[['pool', 'in', ['tank']]],
    { extra: { retrieve_children: false, properties: ['used', 'available', 'encryption', 'usedbydataset', 'usedbysnapshots',
      'usedbychildren', 'usedbyrefreservation', 'compressratio', 'mountpoint'] } }]);
  assert.ok(s.log.masked.every(Boolean), 'every client write is a masked frame');
}));

test('only: space skips disk.query and marks the result', () => withWs({}, async (s) => {
  const r = await s.scan({ only: 'space' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.only, 'space');
  assert.deepEqual(r.disks, []);
  assert.deepEqual(r.datasets, DATASETS);
  assert.deepEqual(s.log.methods, ['auth.login_with_api_key', 'system.info', 'pool.query', 'pool.dataset.query']);
}));

test('a matching pin is accepted', () => withWs({}, async (s) => {
  const r = await s.scan({ pin: CERT_FP.toLowerCase() });
  assert.equal(r.ok, true);
  assert.equal(r.pin, CERT_FP);
}));

test('pin mismatch: cert-changed with the new fingerprint, and nothing was sent', () => withWs({}, async (s) => {
  const r = await s.scan({ pin: 'AA:BB:CC' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'cert-changed');
  assert.equal(r.pin, CERT_FP);
  await sleep(100);
  assert.equal(s.log.rx, 0, 'no bytes (so no API key) reached the server');
  assert.deepEqual(s.log.methods, []);
}));

test('no pools: datasets is empty and pool.dataset.query is not called', () => withWs({ noPools: true }, async (s) => {
  const r = await s.scan();
  assert.equal(r.ok, true);
  assert.deepEqual(r.datasets, []);
  assert.ok(!s.log.methods.includes('pool.dataset.query'));
}));

test('dataset query is retried once with just the filter when the extras are rejected', () => withWs({
  override: {
    'pool.dataset.query': (msg, sock, log) => {
      if (msg.params.length < 2) return false;
      sendJson(sock, { jsonrpc: '2.0', id: msg.id, error: { code: 22, message: 'bad extra' } });
      return true;
    },
  },
}, async (s) => {
  const r = await s.scan();
  assert.equal(r.ok, true);
  assert.deepEqual(r.datasets, DATASETS);
  const ds = s.log.params.filter((p, i) => s.log.methods[i] === 'pool.dataset.query');
  assert.equal(ds.length, 2);
  assert.deepEqual(ds[1], [[['pool', 'in', ['tank']]]]);
}));

test('wrong key (login returns false) gives auth', () => withWs({}, async (s) => {
  const r = await s.scan({ apiKey: '1-wrongkey_abcdefg' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'auth');
  assert.deepEqual(s.log.methods, ['auth.login_with_api_key']);
}));

test('login error gives auth', () => withWs({
  override: { 'auth.login_with_api_key': (msg, sock) => { sendJson(sock, { jsonrpc: '2.0', id: msg.id, error: { code: 13, message: 'revoked' } }); return true; } },
}, async (s) => {
  const r = await s.scan();
  assert.equal(r.error, 'auth');
  assert.match(r.detail, /revoked/);
}));

test('HTTP 404 on /api/current gives old-truenas', () => withWs({ status: 404 }, async (s) => {
  const r = await s.scan();
  assert.equal(r.ok, false);
  assert.equal(r.error, 'old-truenas');
}));

test('a plain HTTP answer that is not 404 gives not-truenas', () => withWs({ status: 200 }, async (s) => {
  assert.equal((await s.scan()).error, 'not-truenas');
}));

test('a non-TLS listener on the port gives not-truenas or unreachable', async () => {
  const srv = net.createServer((c) => { c.on('error', () => {}); c.end('HTTP/1.1 400 Bad\r\n\r\n'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await scanTrueNAS({ host: '127.0.0.1', port: srv.address().port, apiKey: GOOD_KEY, timeoutMs: 3000 });
    assert.equal(r.ok, false);
    assert.ok(['not-truenas', 'unreachable'].includes(r.error), r.error);
  } finally { srv.close(); }
});

test('connection refused gives unreachable', async () => {
  const tmp = net.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const port = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const r = await scanTrueNAS({ host: '127.0.0.1', port, apiKey: GOOD_KEY });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unreachable');
});

test('a large (>70 KB) single frame uses the 64-bit length and arrives intact', () => {
  const many = Array.from({ length: 1500 }, (_, i) => ({ name: 'sd' + i, serial: 'SER' + String(i).padStart(12, '0'), model: 'MODEL-' + 'x'.repeat(30), size: 4e12, type: 'HDD', bus: 'ATA', lunid: null, pool: null }));
  const big = JSON.stringify({ jsonrpc: '2.0', id: 3, result: many });
  assert.ok(big.length > 70000);
  return withWs({
    override: { 'disk.query': (msg, sock) => { sock.write(serverFrame(0x1, big)); return true; } },
  }, async (s) => {
    const r = await s.scan();
    assert.equal(r.ok, true);
    assert.equal(r.disks.length, 1500);
    assert.deepEqual(r.disks[1499], many[1499]);
  });
});

test('a fragmented message, with a ping between fragments, is reassembled and the ping is answered', () => withWs({
  override: {
    'disk.query': (msg, sock) => {
      const text = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: DISKS });
      const a = Buffer.from(text);
      const third = Math.floor(a.length / 3);
      (async () => {
        sock.write(serverFrame(0x1, a.subarray(0, third), false));
        await sleep(20);
        sock.write(serverFrame(0x9, 'hi'));
        await sleep(20);
        sock.write(serverFrame(0x0, a.subarray(third, 2 * third), false));
        await sleep(20);
        sock.write(serverFrame(0x0, a.subarray(2 * third), true));
      })();
      return true;
    },
  },
}, async (s) => {
  const r = await s.scan();
  assert.equal(r.ok, true);
  assert.deepEqual(r.disks, DISKS);
  assert.ok(s.log.pongs.length >= 1, 'a pong came back');
}));

test('ping is answered with a masked pong carrying the same payload', async () => {
  // raw check of the bytes: a hand-driven client against a tiny server
  const server = https.createServer({ key: KEY, cert: CERT });
  const got = new Promise((resolve) => {
    server.on('upgrade', (req, sock) => {
      sock.on('error', () => {});
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      sock.write(serverFrame(0x9, 'ping-payload'));
      let raw = Buffer.alloc(0);
      sock.on('data', (c) => {
        raw = Buffer.concat([raw, c]);
        // the client's first frame is the login request; the pong follows it
        const p = new FrameParser();
        const evs = p.push(raw);
        const pong = evs.find((e) => e.type === 'pong');
        if (pong) resolve({ raw, consumed: raw.length - p.buf.length });
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const p = scanTrueNAS({ host: '127.0.0.1', port: server.address().port, apiKey: GOOD_KEY, timeoutMs: 600 });
  try {
    const { raw } = await got;
    // walk the raw bytes to find the pong frame and check its header
    let off = 0, frame = null;
    while (off < raw.length) {
      let len = raw[off + 1] & 0x7f, hdr = 2;
      if (len === 126) { len = raw.readUInt16BE(off + 2); hdr = 4; } else if (len === 127) { len = Number(raw.readBigUInt64BE(off + 2)); hdr = 10; }
      const end = off + hdr + 4 + len;
      if ((raw[off] & 0x0f) === 0xa) { frame = raw.subarray(off, end); break; }
      off = end;
    }
    assert.ok(frame, 'pong frame present');
    assert.equal(frame[0], 0x8a, 'FIN + pong');
    assert.ok(frame[1] & 0x80, 'masked');
    const len = frame[1] & 0x7f;
    const key = frame.subarray(2, 6);
    const body = Buffer.from(frame.subarray(6, 6 + len).map((b, i) => b ^ key[i & 3]));
    assert.equal(body.toString(), 'ping-payload');
    assert.equal((await p).error, 'timeout');
  } finally { server.closeAllConnections(); server.close(); }
});

test('notifications (messages without an id) are ignored', () => withWs({
  override: {
    'system.info': (msg, sock) => {
      sendJson(sock, { jsonrpc: '2.0', method: 'collection_update', params: { collection: 'x' } });
      return false;
    },
  },
}, async (s) => {
  assert.equal((await s.scan()).ok, true);
}));

test('timeout: a server that never answers gives timeout', () => withWs({
  override: { 'auth.login_with_api_key': () => true },
}, async (s) => {
  const t0 = Date.now();
  const r = await s.scan({ timeoutMs: 300 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'timeout');
  assert.ok(Date.now() - t0 < 3000);
}));

test('the server closing the connection mid-scan gives protocol', () => withWs({
  override: { 'disk.query': (msg, sock) => { sock.write(serverFrame(0x8, Buffer.from([0x03, 0xe8]))); return true; } },
}, async (s) => {
  const r = await s.scan({ timeoutMs: 3000 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'protocol');
  assert.match(r.detail, /code 1000/);
  assert.match(r.detail, /disk\.query/);
}));

test('closing during pool.dataset.query retries per-pool with slim select', async () => {
  let attempts = 0;
  await withWs({
    override: {
      'pool.query': (msg, sock) => {
        sock.write(serverFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'tank' }, { name: 'backup' }] })));
        return true;
      },
      'pool.dataset.query': (msg, sock) => {
        attempts++;
        if (attempts === 1) {
          // Simulate TrueNAS closing WS with code 1009 (message too big) on combined query
          const reason = Buffer.from('message too big');
          const p = Buffer.alloc(2 + reason.length);
          p.writeUInt16BE(1009, 0);
          reason.copy(p, 2);
          sock.write(serverFrame(0x8, p));
          return true;
        }
        const [[filter, opts]] = [msg.params];
        assert.ok(Array.isArray(opts.select) && opts.select.includes('used'));
        assert.equal(opts.extra.flat, true);
        const poolName = filter[0][2];
        sock.write(serverFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: [{ id: poolName, name: poolName }] })));
        return true;
      },
    },
  }, async (s) => {
    const r = await s.scan({ only: 'space', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    assert.equal(attempts, 3); // 1 failed combined + 2 per-pool retries
    assert.deepEqual(r.datasets.map((d) => d.name), ['tank', 'backup']);
  });
});

test('garbage frames give protocol', () => withWs({
  override: { 'system.info': (msg, sock) => { sock.write(Buffer.from([0xf1, 0x00])); return true; } },
}, async (s) => {
  assert.equal((await s.scan({ timeoutMs: 3000 })).error, 'protocol');
}));

test('scanTrueNAS never rejects, even with nonsense input', async () => {
  assert.equal((await scanTrueNAS()).ok, false);
  assert.equal((await scanTrueNAS({ host: 'x', apiKey: '' })).ok, false);
  assert.equal((await scanTrueNAS({ host: '127.0.0.1', port: 'abc', apiKey: GOOD_KEY, timeoutMs: 500 })).ok, false);
});

// ---- units ----

test('allowlist: any other method throws before anything is written', () => {
  assert.deepEqual([...ALLOWED].sort(), ['auth.login_with_api_key', 'disk.query', 'pool.dataset.query', 'pool.query', 'system.info']);
  const writes = [];
  const rpc = new Rpc((b) => writes.push(b));
  for (const m of ['pool.dataset.delete', 'core.ping', 'disk.wipe', 'auth.logout', '', 'system.info ']) {
    assert.throws(() => rpc.call(m, []), /not allowed/, m);
  }
  assert.equal(writes.length, 0);
  rpc.call('system.info', []);
  assert.equal(writes.length, 1);
});

test('Rpc matches responses by id, rejects errors as {code, message}', async () => {
  const sent = [];
  const rpc = new Rpc((b) => sent.push(b));
  const a = rpc.call('system.info', []);
  const b = rpc.call('pool.query', []);
  rpc.handle(JSON.stringify({ jsonrpc: '2.0', method: 'note' })); // ignored
  rpc.handle('not json'); // ignored
  rpc.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: 5, message: 'boom' } }));
  rpc.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: 1 } }));
  assert.deepEqual(await a, { ok: 1 });
  await assert.rejects(b, { code: 5, message: 'boom' });
});

test('encodeFrame: masked, FIN+text, 7/16/64-bit lengths', () => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const unmask = (f, off) => Buffer.from(f.subarray(off + 4).map((b, i) => b ^ mask[i & 3]));
  let f = encodeFrame(0x1, 'abc', mask);
  assert.equal(f[0], 0x81);
  assert.equal(f[1], 0x80 | 3);
  assert.deepEqual(f.subarray(2, 6), mask);
  assert.equal(unmask(f, 2).toString(), 'abc');
  const p16 = 'x'.repeat(300);
  f = encodeFrame(0x1, p16, mask);
  assert.equal(f[1], 0x80 | 126);
  assert.equal(f.readUInt16BE(2), 300);
  assert.equal(unmask(f, 4).toString(), p16);
  const p64 = 'y'.repeat(70000);
  f = encodeFrame(0x1, p64, mask);
  assert.equal(f[1], 0x80 | 127);
  assert.equal(f.readBigUInt64BE(2), 70000n);
  assert.equal(unmask(f, 10).toString(), p64);
  assert.equal(encodeFrame(0xa, Buffer.from('p'))[0], 0x8a);
  // random mask when none is given
  assert.notDeepEqual(encodeFrame(0x1, 'a').subarray(2, 6), encodeFrame(0x1, 'a').subarray(2, 6));
});

test('FrameParser: byte-by-byte delivery, 16/64-bit lengths, continuation, control frames', () => {
  const text16 = 'é'.repeat(200); // 400 bytes
  const text64 = 'z'.repeat(70000);
  const stream = Buffer.concat([
    serverFrame(0x1, 'small'),
    serverFrame(0x1, text16),
    serverFrame(0x1, text64),
    serverFrame(0x1, 'par', false), serverFrame(0x9, 'pp'), serverFrame(0x0, 'tial', true),
    serverFrame(0xa, ''),
    serverFrame(0x8, Buffer.from([0x03, 0xe8])),
  ]);
  const p = new FrameParser();
  const ev = [];
  for (let i = 0; i < stream.length; i++) ev.push(...p.push(stream.subarray(i, i + 1)));
  assert.deepEqual(ev.map((e) => e.type), ['message', 'message', 'message', 'ping', 'message', 'pong', 'close']);
  assert.equal(ev[0].text, 'small');
  assert.equal(ev[1].text, text16);
  assert.equal(ev[2].text, text64);
  assert.equal(ev[3].payload.toString(), 'pp');
  assert.equal(ev[4].text, 'partial');
  assert.equal(ev[6].payload.readUInt16BE(0), 1000);
  // several frames in one chunk
  assert.equal(new FrameParser().push(stream).length, 7);
});

test('FrameParser rejects protocol violations', () => {
  assert.throws(() => new FrameParser().push(Buffer.from([0xc1, 0x00])), /reserved/);
  assert.throws(() => new FrameParser().push(Buffer.from([0x83, 0x00])), /unknown opcode/);
  assert.throws(() => new FrameParser().push(serverFrame(0x0, 'x')), /continuation/);
  assert.throws(() => new FrameParser().push(Buffer.concat([serverFrame(0x1, 'a', false), serverFrame(0x1, 'b')])), /fragmented/);
  assert.throws(() => new FrameParser().push(serverFrame(0x9, 'x', false)), /control/);
  assert.throws(() => new FrameParser(100).push(serverFrame(0x1, 'x'.repeat(200))), /too large/);
});
