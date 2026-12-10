'use strict';
// TrueNAS JSON-RPC 2.0 client over a hand-written RFC 6455 WebSocket (wss://<host>/api/current).
// TLS only: TrueNAS revokes an API key that is ever sent over plain HTTP, so there is no non-TLS path.
const https = require('node:https');
const crypto = require('node:crypto');
const net = require('node:net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 128 * 1024 * 1024;
const ALLOWED = new Set([
  'auth.login_with_api_key', 'system.info', 'disk.query', 'pool.query', 'pool.dataset.query',
]);

// ---- framing ----

// One client frame: FIN set, always masked. `mask` (4 bytes) is only for tests.
function encodeFrame(opcode, payload, mask) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload == null ? '' : String(payload), 'utf8');
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    head = Buffer.alloc(4);
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | (opcode & 0x0f);
  const key = mask || crypto.randomBytes(4);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = data[i] ^ key[i & 3];
  return Buffer.concat([head, key, body]);
}

// Incremental parser for server frames. push(chunk) returns events:
//   {type:'message', data:Buffer, text:string} | {type:'ping', payload} | {type:'pong'} | {type:'close', payload}
// Throws on protocol violations.
class FrameParser {
  constructor(maxMessage = MAX_MESSAGE) {
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.have = 0;
    this.need = 0; // bytes that must be buffered before parsing can progress
    this.frag = null;
    this.max = maxMessage;
  }

  push(chunk) {
    this.parts.push(chunk);
    this.have += chunk.length;
    if (this.have < this.need) return []; // still waiting for the rest of a big frame; avoid re-copying
    this.buf = this.parts.length > 1 ? Buffer.concat(this.parts) : chunk;
    this.need = 0;
    const out = [];
    for (;;) {
      const b = this.buf;
      if (b.length < 2) { this.need = 0; break; }
      if (b[0] & 0x70) throw new Error('reserved bits set');
      const fin = !!(b[0] & 0x80);
      const op = b[0] & 0x0f;
      const masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) { this.need = 0; break; }
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) { this.need = 0; break; }
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.max)) throw new Error('frame too large');
        len = Number(big);
        off = 10;
      }
      if (len > this.max) throw new Error('frame too large');
      if (masked) off += 4;
      if (b.length < off + len) { this.need = off + len; break; }
      let payload = b.subarray(off, off + len);
      if (masked) {
        const key = b.subarray(off - 4, off);
        const un = Buffer.alloc(len);
        for (let i = 0; i < len; i++) un[i] = payload[i] ^ key[i & 3];
        payload = un;
      }
      this.buf = b.subarray(off + len);

      if (op >= 0x8) {
        if (!fin || len > 125) throw new Error('bad control frame');
        if (op === 0x8) out.push({ type: 'close', payload });
        else if (op === 0x9) out.push({ type: 'ping', payload });
        else if (op === 0xa) out.push({ type: 'pong' });
        else throw new Error('unknown opcode ' + op);
      } else if (op === 0x1 || op === 0x2) {
        if (this.frag) throw new Error('new data frame inside a fragmented message');
        if (fin) out.push(message(payload));
        else this.frag = { chunks: [payload], size: len };
      } else if (op === 0x0) {
        if (!this.frag) throw new Error('unexpected continuation frame');
        this.frag.chunks.push(payload);
        this.frag.size += len;
        if (this.frag.size > this.max) throw new Error('message too large');
        if (fin) {
          const all = Buffer.concat(this.frag.chunks);
          this.frag = null;
          out.push(message(all));
        }
      } else {
        throw new Error('unknown opcode ' + op);
      }
    }
    this.parts = this.buf.length ? [this.buf] : [];
    this.have = this.buf.length;
    return out;
  }
}
const message = (data) => ({ type: 'message', data, text: data.toString('utf8') });

// ---- JSON-RPC 2.0 ----

class Rpc {
  // `write(buf)` sends raw bytes to the socket.
  constructor(write) {
    this.write = write;
    this.nextId = 1;
    this.pending = new Map();
  }

  // Throws synchronously, before anything is sent, for a method outside the allowlist.
  call(method, params) {
    if (!ALLOWED.has(method)) throw new Error('method not allowed: ' + method);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write(encodeFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id, method, params })));
    });
  }

  handle(text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) return; // notification
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) {
      const e = m.error;
      p.reject({ code: e.code, message: String(e.message || 'error') });
    } else {
      p.resolve(m.result);
    }
  }

  rejectAll(reason) {
    for (const p of this.pending.values()) p.reject(reason);
    this.pending.clear();
  }
}

// ---- scan ----

const normFp = (s) => String(s || '').toUpperCase();
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EADDRNOTAVAIL']);

const DATASET_SELECT = ['id', 'name', 'type', 'pool', 'encrypted', 'used', 'available', 'encryption',
  'usedbydataset', 'usedbysnapshots', 'usedbychildren', 'usedbyrefreservation', 'compressratio', 'mountpoint'];

function closeDetail(payload, method) {
  let msg = 'connection closed by server';
  if (Buffer.isBuffer(payload) && payload.length >= 2) {
    const code = payload.readUInt16BE(0);
    const reason = payload.subarray(2).toString('utf8').replace(/[\r\n]+/g, ' ').trim();
    msg += ` (code ${code}${reason ? ': ' + reason : ''})`;
  }
  if (method) msg += ` during ${method}`;
  return msg;
}

function scanOnce(o, opts) {
  return new Promise((resolve) => {
    let settled = false, req = null, socket = null, ready = false, timer = null, pingTimer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(pingTimer);
      try {
        if (socket && !socket.destroyed) {
          if (ready) {
            socket.end(encodeFrame(0x8, Buffer.from([0x03, 0xe8])));
            setTimeout(() => socket.destroy(), 500).unref();
          } else {
            socket.destroy();
          }
        }
        if (req) req.destroy();
      } catch (e) { /* already closed */ }
      resolve(r);
    };
    const fail = (error, detail, extra) => finish({ ok: false, error, detail: String(detail), ...extra });

    try {
      const { host, apiKey } = o || {};
      const port = (o && o.port) || 443;
      const pin = (o && o.pin) || null;
      const timeoutMs = (o && o.timeoutMs) || 60000;
      if (typeof host !== 'string' || !host) return fail('unreachable', 'no host given');
      if (typeof apiKey !== 'string' || !apiKey) return fail('auth', 'no API key given');
      timer = setTimeout(() => fail('timeout', 'no complete answer within ' + timeoutMs + ' ms'), timeoutMs);

      const key = crypto.randomBytes(16).toString('base64');
      const expectAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      req = https.request({
        host, port, path: '/api/current', method: 'GET', rejectUnauthorized: false, agent: false,
        servername: net.isIP(host) ? '' : host,
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
        },
      });
      req.on('error', (e) => {
        if (UNREACHABLE.has(e.code)) return fail('unreachable', e.code + ': ' + e.message);
        if (/^(ERR_SSL|EPROTO|ERR_TLS)/.test(e.code || '') || /ssl|tls/i.test(e.message)) {
          return fail('not-truenas', 'TLS handshake failed: ' + e.message);
        }
        fail('unreachable', (e.code ? e.code + ': ' : '') + e.message);
      });
      req.on('response', (res) => {
        res.resume();
        if (res.statusCode === 404) {
          fail('old-truenas', 'HTTP 404 for /api/current: this TrueNAS is older than 25.04 and has no JSON-RPC WebSocket API');
        } else {
          fail('not-truenas', 'HTTP ' + res.statusCode + ' instead of a WebSocket upgrade');
        }
      });
      req.on('upgrade', (res, sock, head) => {
        socket = sock;
        sock.setNoDelay(true);
        sock.on('error', (e) => fail('protocol', e.message));
        if (res.headers['sec-websocket-accept'] !== expectAccept) {
          return fail('not-truenas', 'bad Sec-WebSocket-Accept');
        }
        // Pin check comes before anything is written to the socket.
        let fp = '';
        try { fp = (sock.getPeerCertificate() || {}).fingerprint256 || ''; } catch (e) { /* none */ }
        if (!fp) return fail('protocol', 'no TLS certificate presented');
        if (pin && normFp(pin) !== normFp(fp)) {
          return fail('cert-changed', 'the TLS certificate fingerprint differs from the saved pin', { pin: fp });
        }
        ready = true;
        const ctx = { phase: '' };
        const rpc = new Rpc((buf) => { if (!settled) sock.write(buf); });
        const parser = new FrameParser();
        pingTimer = setInterval(() => {
          if (!settled && !sock.destroyed) { try { sock.write(encodeFrame(0x9, 'ds')); } catch (e) { /* gone */ } }
        }, 15000);
        pingTimer.unref();
        const onChunk = (chunk) => {
          let events;
          try { events = parser.push(chunk); } catch (e) { return fail('protocol', e.message); }
          for (const ev of events) {
            if (settled) return;
            if (ev.type === 'message') rpc.handle(ev.text);
            else if (ev.type === 'ping') sock.write(encodeFrame(0xa, ev.payload));
            else if (ev.type === 'close') {
              const err = new Error(closeDetail(ev.payload, ctx.phase));
              err.phase = ctx.phase;
              rpc.rejectAll(err);
              try { sock.end(encodeFrame(0x8, ev.payload.subarray(0, 2))); } catch (e) { /* gone */ }
              return;
            }
          }
        };
        sock.on('data', onChunk);
        const gone = () => {
          const err = new Error(ctx.phase ? 'connection closed during ' + ctx.phase : 'connection closed');
          err.phase = ctx.phase;
          rpc.rejectAll(err);
        };
        sock.on('close', gone);
        sock.on('end', gone);
        if (head && head.length) onChunk(head);

        session(rpc, apiKey, o.only, ctx, opts).then((data) => {
          if (data.error) return fail(data.error, data.detail);
          finish({ ok: true, kind: 'truenas', at: new Date().toISOString(), pin: fp, ...(o.only ? { only: o.only } : {}), ...data });
        }, (e) => fail('protocol', e && e.message ? e.message : String(e), { phase: e && e.phase || ctx.phase }));
      });
      req.end();
    } catch (e) {
      fail('unreachable', e && e.message ? e.message : String(e));
    }
  });
}

async function scanTrueNAS(o) {
  const first = await scanOnce(o, { perPool: false });
  if (first.ok || first.error !== 'protocol' || first.phase !== 'pool.dataset.query') {
    if (first && 'phase' in first) delete first.phase;
    return first;
  }
  // TrueNAS can close the WS (e.g. code 1009 frame too big) when returning all datasets across all pools at once.
  // Retry once on a fresh connection, querying one pool at a time with `select` to shrink the payload ~10x.
  const retry = await scanOnce(o, { perPool: true });
  if (retry && 'phase' in retry) delete retry.phase;
  return retry;
}

// ZFS properties asked for on every dataset: what the dataset view needs to split up the space.
const DATASET_PROPS = ['used', 'available', 'encryption', 'usedbydataset', 'usedbysnapshots', 'usedbychildren',
  'usedbyrefreservation', 'compressratio', 'mountpoint'];

// only === 'space': skip the disks, for the dataset view's refresh.
async function session(rpc, apiKey, only, ctx, opts) {
  const perPool = !!(opts && opts.perPool);
  let ok;
  ctx.phase = 'auth.login_with_api_key';
  try { ok = await rpc.call('auth.login_with_api_key', [apiKey]); } catch (e) {
    if (e instanceof Error) throw e; // connection trouble, not a rejection by the server
    return { error: 'auth', detail: 'login failed: ' + e.message };
  }
  if (!ok) return { error: 'auth', detail: 'the API key was rejected' };
  ctx.phase = 'system.info';
  const system = await rpc.call('system.info', []);
  ctx.phase = 'disk.query';
  const disks = only === 'space' ? [] : await rpc.call('disk.query', [[], { extra: { pools: true } }]);
  ctx.phase = 'pool.query';
  const pools = await rpc.call('pool.query', []);
  const names = (Array.isArray(pools) ? pools : []).map((p) => p && p.name).filter(Boolean);
  let datasets = [];
  if (names.length) {
    ctx.phase = 'pool.dataset.query';
    if (perPool) {
      for (const name of names) {
        const filter = [['pool', '=', name]];
        let rows;
        try {
          rows = await rpc.call('pool.dataset.query', [filter, {
            select: DATASET_SELECT,
            extra: { flat: true, retrieve_children: false, properties: DATASET_PROPS },
          }]);
        } catch (e) {
          if (e instanceof Error) throw e;
          rows = await rpc.call('pool.dataset.query', [filter]);
        }
        if (Array.isArray(rows)) datasets.push(...rows);
      }
    } else {
      const filter = [['pool', 'in', names]];
      try {
        datasets = await rpc.call('pool.dataset.query', [filter, {
          extra: { retrieve_children: false, properties: DATASET_PROPS },
        }]);
      } catch (e) {
        if (e instanceof Error) throw e;
        datasets = await rpc.call('pool.dataset.query', [filter]);
      }
    }
  }
  return { system, disks, pools, datasets };
}

module.exports = { scanTrueNAS, encodeFrame, FrameParser, Rpc, ALLOWED, DATASET_PROPS };
