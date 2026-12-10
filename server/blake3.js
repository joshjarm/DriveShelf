'use strict';

// Pure-JS BLAKE3-256 implementation (zero dependencies) with streaming file helpers.
// Used directly when the native C helper (server/ds-hash) is not built, and as a
// reference implementation for tests.

const fs = require('fs');

const OUT_LEN = 32;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

const PARTIAL_SLICE = 16384;
const PARTIAL_THRESHOLD = 65536;

const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

// Precomputed 7-round message word schedules from the BLAKE3 permutation.
const MSG_SCHEDULE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8],
  [3, 4, 10, 12, 13, 2, 7, 14, 6, 5, 9, 0, 11, 15, 8, 1],
  [10, 7, 12, 9, 14, 3, 13, 15, 4, 0, 11, 2, 5, 8, 1, 6],
  [12, 13, 9, 11, 15, 10, 14, 8, 7, 2, 5, 3, 0, 1, 6, 4],
  [9, 14, 11, 5, 8, 12, 15, 1, 13, 3, 0, 10, 2, 6, 4, 7],
  [11, 15, 5, 0, 1, 9, 8, 6, 14, 10, 2, 12, 3, 4, 7, 13],
];

function compress(cv, m, counterLo, counterHi, blockLen, flags, outCv) {
  let s0 = cv[0], s1 = cv[1], s2 = cv[2], s3 = cv[3];
  let s4 = cv[4], s5 = cv[5], s6 = cv[6], s7 = cv[7];
  let s8 = IV[0], s9 = IV[1], s10 = IV[2], s11 = IV[3];
  let s12 = counterLo >>> 0, s13 = counterHi >>> 0, s14 = blockLen >>> 0, s15 = flags >>> 0;

  for (let r = 0; r < 7; r++) {
    const p = MSG_SCHEDULE[r];
    let x;
    // Column 0
    s0 = (s0 + s4 + m[p[0]]) | 0; x = s12 ^ s0; s12 = (x >>> 16) | (x << 16);
    s8 = (s8 + s12) | 0;          x = s4 ^ s8;  s4 = (x >>> 12) | (x << 20);
    s0 = (s0 + s4 + m[p[1]]) | 0; x = s12 ^ s0; s12 = (x >>> 8) | (x << 24);
    s8 = (s8 + s12) | 0;          x = s4 ^ s8;  s4 = (x >>> 7) | (x << 25);
    // Column 1
    s1 = (s1 + s5 + m[p[2]]) | 0; x = s13 ^ s1; s13 = (x >>> 16) | (x << 16);
    s9 = (s9 + s13) | 0;          x = s5 ^ s9;  s5 = (x >>> 12) | (x << 20);
    s1 = (s1 + s5 + m[p[3]]) | 0; x = s13 ^ s1; s13 = (x >>> 8) | (x << 24);
    s9 = (s9 + s13) | 0;          x = s5 ^ s9;  s5 = (x >>> 7) | (x << 25);
    // Column 2
    s2 = (s2 + s6 + m[p[4]]) | 0; x = s14 ^ s2; s14 = (x >>> 16) | (x << 16);
    s10 = (s10 + s14) | 0;        x = s6 ^ s10; s6 = (x >>> 12) | (x << 20);
    s2 = (s2 + s6 + m[p[5]]) | 0; x = s14 ^ s2; s14 = (x >>> 8) | (x << 24);
    s10 = (s10 + s14) | 0;        x = s6 ^ s10; s6 = (x >>> 7) | (x << 25);
    // Column 3
    s3 = (s3 + s7 + m[p[6]]) | 0; x = s15 ^ s3; s15 = (x >>> 16) | (x << 16);
    s11 = (s11 + s15) | 0;        x = s7 ^ s11; s7 = (x >>> 12) | (x << 20);
    s3 = (s3 + s7 + m[p[7]]) | 0; x = s15 ^ s3; s15 = (x >>> 8) | (x << 24);
    s11 = (s11 + s15) | 0;        x = s7 ^ s11; s7 = (x >>> 7) | (x << 25);
    // Diagonal 0
    s0 = (s0 + s5 + m[p[8]]) | 0; x = s15 ^ s0; s15 = (x >>> 16) | (x << 16);
    s10 = (s10 + s15) | 0;        x = s5 ^ s10; s5 = (x >>> 12) | (x << 20);
    s0 = (s0 + s5 + m[p[9]]) | 0; x = s15 ^ s0; s15 = (x >>> 8) | (x << 24);
    s10 = (s10 + s15) | 0;        x = s5 ^ s10; s5 = (x >>> 7) | (x << 25);
    // Diagonal 1
    s1 = (s1 + s6 + m[p[10]]) | 0; x = s12 ^ s1; s12 = (x >>> 16) | (x << 16);
    s11 = (s11 + s12) | 0;         x = s6 ^ s11; s6 = (x >>> 12) | (x << 20);
    s1 = (s1 + s6 + m[p[11]]) | 0; x = s12 ^ s1; s12 = (x >>> 8) | (x << 24);
    s11 = (s11 + s12) | 0;         x = s6 ^ s11; s6 = (x >>> 7) | (x << 25);
    // Diagonal 2
    s2 = (s2 + s7 + m[p[12]]) | 0; x = s13 ^ s2; s13 = (x >>> 16) | (x << 16);
    s8 = (s8 + s13) | 0;           x = s7 ^ s8;  s7 = (x >>> 12) | (x << 20);
    s2 = (s2 + s7 + m[p[13]]) | 0; x = s13 ^ s2; s13 = (x >>> 8) | (x << 24);
    s8 = (s8 + s13) | 0;           x = s7 ^ s8;  s7 = (x >>> 7) | (x << 25);
    // Diagonal 3
    s3 = (s3 + s4 + m[p[14]]) | 0; x = s14 ^ s3; s14 = (x >>> 16) | (x << 16);
    s9 = (s9 + s14) | 0;           x = s4 ^ s9;  s4 = (x >>> 12) | (x << 20);
    s3 = (s3 + s4 + m[p[15]]) | 0; x = s14 ^ s3; s14 = (x >>> 8) | (x << 24);
    s9 = (s9 + s14) | 0;           x = s4 ^ s9;  s4 = (x >>> 7) | (x << 25);
  }

  outCv[0] = (s0 ^ s8) >>> 0;
  outCv[1] = (s1 ^ s9) >>> 0;
  outCv[2] = (s2 ^ s10) >>> 0;
  outCv[3] = (s3 ^ s11) >>> 0;
  outCv[4] = (s4 ^ s12) >>> 0;
  outCv[5] = (s5 ^ s13) >>> 0;
  outCv[6] = (s6 ^ s14) >>> 0;
  outCv[7] = (s7 ^ s15) >>> 0;
  return outCv;
}

function bytesToWords(buf, off, words) {
  for (let i = 0; i < 16; i++) {
    const j = off + (i << 2);
    words[i] = (buf[j] | (buf[j + 1] << 8) | (buf[j + 2] << 16) | (buf[j + 3] << 24)) >>> 0;
  }
}

function wordsToHex(words) {
  const out = Buffer.allocUnsafe(OUT_LEN);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(words[i], i << 2);
  return out.toString('hex');
}

class Blake3Hasher {
  constructor() {
    this.cv = new Uint32Array(IV);
    this.chunkCounterLo = 0;
    this.chunkCounterHi = 0;
    this.block = Buffer.alloc(BLOCK_LEN);
    this.blockLen = 0;
    this.blocksCompressed = 0;
    this.cvStack = new Uint32Array(54 * 8);
    this.cvStackLen = 0;
    this._words = new Uint32Array(16);
    this._tmpCv = new Uint32Array(8);
  }

  _chunkLen() {
    return this.blocksCompressed * BLOCK_LEN + this.blockLen;
  }

  _pushStack(cv) {
    this.cvStack.set(cv, this.cvStackLen * 8);
    this.cvStackLen++;
  }

  _addChunkCv(newCv, totalLo, totalHi) {
    const parentWords = this._words;
    let lo = totalLo >>> 0;
    let hi = totalHi >>> 0;
    while ((lo & 1) === 0) {
      this.cvStackLen--;
      const off = this.cvStackLen * 8;
      for (let i = 0; i < 8; i++) parentWords[i] = this.cvStack[off + i];
      for (let i = 0; i < 8; i++) parentWords[8 + i] = newCv[i];
      compress(IV, parentWords, 0, 0, BLOCK_LEN, PARENT, newCv);
      // 64-bit unsigned right shift by 1
      lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0;
      hi = hi >>> 1;
    }
    this._pushStack(newCv);
  }

  update(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    let off = 0;
    let rem = buf.length;
    while (rem > 0) {
      if (this._chunkLen() === CHUNK_LEN) {
        bytesToWords(this.block, 0, this._words);
        const startFlag = this.blocksCompressed === 0 ? CHUNK_START : 0;
        compress(this.cv, this._words, this.chunkCounterLo, this.chunkCounterHi,
          this.blockLen, startFlag | CHUNK_END, this._tmpCv);
        let nextLo = (this.chunkCounterLo + 1) >>> 0;
        let nextHi = (this.chunkCounterHi + (nextLo === 0 ? 1 : 0)) >>> 0;
        this._addChunkCv(this._tmpCv, nextLo, nextHi);
        this.cv.set(IV);
        this.chunkCounterLo = nextLo;
        this.chunkCounterHi = nextHi;
        this.blockLen = 0;
        this.blocksCompressed = 0;
      }

      const want = CHUNK_LEN - this._chunkLen();
      const take = rem < want ? rem : want;
      let chunkOff = 0;
      while (chunkOff < take) {
        if (this.blockLen === BLOCK_LEN) {
          bytesToWords(this.block, 0, this._words);
          const startFlag = this.blocksCompressed === 0 ? CHUNK_START : 0;
          compress(this.cv, this._words, this.chunkCounterLo, this.chunkCounterHi,
            BLOCK_LEN, startFlag, this.cv);
          this.blocksCompressed++;
          this.blockLen = 0;
        }
        const bWant = BLOCK_LEN - this.blockLen;
        const bTake = (take - chunkOff) < bWant ? (take - chunkOff) : bWant;
        buf.copy(this.block, this.blockLen, off + chunkOff, off + chunkOff + bTake);
        this.blockLen += bTake;
        chunkOff += bTake;
      }
      off += take;
      rem -= take;
    }
    return this;
  }

  digestHex() {
    this.block.fill(0, this.blockLen, BLOCK_LEN);
    bytesToWords(this.block, 0, this._words);
    const startFlag = this.blocksCompressed === 0 ? CHUNK_START : 0;
    let inputCv = this.cv;
    let words = new Uint32Array(this._words);
    let cLo = this.chunkCounterLo;
    let cHi = this.chunkCounterHi;
    let bLen = this.blockLen;
    let flags = startFlag | CHUNK_END;

    let parentNodesRemaining = this.cvStackLen;
    const outCv = new Uint32Array(8);
    while (parentNodesRemaining > 0) {
      compress(inputCv, words, cLo, cHi, bLen, flags, outCv);
      parentNodesRemaining--;
      const off = parentNodesRemaining * 8;
      for (let i = 0; i < 8; i++) words[i] = this.cvStack[off + i];
      for (let i = 0; i < 8; i++) words[8 + i] = outCv[i];
      inputCv = IV;
      cLo = 0;
      cHi = 0;
      bLen = BLOCK_LEN;
      flags = PARENT;
    }
    compress(inputCv, words, cLo, cHi, bLen, flags | ROOT, outCv);
    return wordsToHex(outCv);
  }
}

function blake3Hex(input) {
  return new Blake3Hasher().update(input).digestHex();
}

function hashFilePartial(absPath, expectedSize) {
  return new Promise((resolve, reject) => {
    fs.open(absPath, 'r', (openErr, fd) => {
      if (openErr) return reject(openErr);
      fs.fstat(fd, (stErr, st) => {
        if (stErr) return fs.close(fd, () => reject(stErr));
        const size = st.size;
        if (expectedSize != null && size !== expectedSize) {
          return fs.close(fd, () => resolve({ hash: null, bytesRead: 0, sizeChanged: true, actualSize: size }));
        }
        const h = new Blake3Hasher();
        const buf = Buffer.allocUnsafe(PARTIAL_SLICE);
        if (size <= PARTIAL_THRESHOLD) {
          // Small file: read entire file.
          let pos = 0;
          const readMore = () => {
            fs.read(fd, buf, 0, PARTIAL_SLICE, pos, (rErr, n) => {
              if (rErr) return fs.close(fd, () => reject(rErr));
              if (n <= 0) return fs.close(fd, () => resolve({ hash: h.digestHex(), bytesRead: pos, actualSize: size }));
              h.update(n === buf.length ? buf : buf.subarray(0, n));
              pos += n;
              readMore();
            });
          };
          readMore();
          return;
        }
        const offsets = [0, Math.floor((size - PARTIAL_SLICE) / 2), size - PARTIAL_SLICE];
        let idx = 0;
        let total = 0;
        const nextSlice = () => {
          if (idx >= offsets.length) {
            return fs.close(fd, () => resolve({ hash: h.digestHex(), bytesRead: total, actualSize: size }));
          }
          const base = offsets[idx++];
          let got = 0;
          const readSlice = () => {
            fs.read(fd, buf, got, PARTIAL_SLICE - got, base + got, (rErr, n) => {
              if (rErr) return fs.close(fd, () => reject(rErr));
              if (n <= 0) {
                if (got > 0) h.update(buf.subarray(0, got));
                total += got;
                return nextSlice();
              }
              got += n;
              if (got < PARTIAL_SLICE) return readSlice();
              h.update(buf);
              total += got;
              nextSlice();
            });
          };
          readSlice();
        };
        nextSlice();
      });
    });
  });
}

function hashFileFull(absPath, opts) {
  const signal = opts && opts.signal;
  return new Promise((resolve, reject) => {
    fs.open(absPath, 'r', (openErr, fd) => {
      if (openErr) return reject(openErr);
      const h = new Blake3Hasher();
      const buf = Buffer.allocUnsafe(262144); // 256 KiB sequential read buffer
      let total = 0;
      const step = () => {
        if (signal && signal.aborted) {
          return fs.close(fd, () => reject(new Error('aborted')));
        }
        fs.read(fd, buf, 0, buf.length, null, (rErr, n) => {
          if (rErr) return fs.close(fd, () => reject(rErr));
          if (n <= 0) {
            return fs.close(fd, () => resolve({ hash: h.digestHex(), bytesRead: total }));
          }
          h.update(n === buf.length ? buf : buf.subarray(0, n));
          total += n;
          step();
        });
      };
      step();
    });
  });
}

module.exports = {
  Blake3Hasher,
  blake3Hex,
  hashFilePartial,
  hashFileFull,
  PARTIAL_SLICE,
  PARTIAL_THRESHOLD,
};
