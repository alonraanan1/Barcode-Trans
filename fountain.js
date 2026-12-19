/* Fountain code for barcode file transfer. Shared by sender and receiver. Pure JS, no dependencies.
   The file is cut into K blocks of B bytes (B is a multiple of 4).
   Big files are split into chunks of up to 1024 blocks, each coded on its own, so decoding work stays small.
   Packet = 20-byte header + B bytes:
     'Q''F' | version | flags (bit0 = colour frame) | fileId u32 | dataLen u32 | chunk u16 | 0 u16 | seed u32
   Inside a chunk of K blocks:
   seed <  K : systematic packet, carries block #seed unchanged
   seed >= K : repair packet, XOR of a random set of blocks chosen by PRNG(seed)
   Receiver: fills blocks from systematic packets, peels repair packets that have one unknown left,
   and solves the rest with Gaussian elimination over GF(2), so any ~K+few distinct packets suffice. */
(function (root) {
  'use strict';
  const M0 = 0x51, M1 = 0x46, VER = 6, HDR = 20, MAXDEG = 300, CHUNK = 1024;

  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

  /* SHA-256 in plain JS (works on file:// pages and in workers alike) */
  const SHA_K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
  function sha256(u8) {
    const n = u8.length, total = ((n + 9 + 63) >> 6) << 6, m = new Uint8Array(total);
    m.set(u8); m[n] = 0x80; const dv = new DataView(m.buffer);
    dv.setUint32(total - 8, Math.floor(n / 0x20000000)); dv.setUint32(total - 4, (n * 8) >>> 0);
    const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]), w = new Uint32Array(64);
    for (let o = 0; o < total; o += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) { const a = w[i - 15], b = w[i - 2]; w[i] = (((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ (a >>> 3)) + w[i - 7] + ((b >>> 17 | b << 15) ^ (b >>> 19 | b << 13) ^ (b >>> 10)) + w[i - 16]) | 0; }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) | 0;
        const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    const out = new Uint8Array(32), ov = new DataView(out.buffer); for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]); return out;
  }
  /* short fingerprint people can compare by eye, e.g. "3FA2-91C0" */
  function fingerprint(hash) { const x = Array.from(hash.subarray(0, 4), b => b.toString(16).padStart(2, '0')).join('').toUpperCase(); return x.slice(0, 4) + '-' + x.slice(4); }

  /* blocks [start, end) of chunk c: the file's K blocks split into equal chunks of at most CHUNK blocks */
  function chunkRange(K, c) { const n = Math.max(1, Math.ceil(K / CHUNK)); return [Math.floor(c * K / n), Math.floor((c + 1) * K / n), n]; }

  function rng(seed) { let a = (seed ^ 0x9E3779B9) >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  function neighbors(seed, K) {
    if (seed < K) return [seed];
    const r = rng(seed);
    const d = Math.max(1, Math.min(MAXDEG, Math.ceil(K / 2)));
    if (d * 3 > K) {
      const a = new Int32Array(K); for (let i = 0; i < K; i++) a[i] = i;
      for (let i = 0; i < d; i++) { const j = i + Math.floor(r() * (K - i)); const t = a[i]; a[i] = a[j]; a[j] = t; }
      return Array.from(a.subarray(0, d));
    }
    const s = new Set(); while (s.size < d) s.add(Math.floor(r() * K));
    return Array.from(s);
  }
  function xor32(a, b) { for (let i = 0; i < a.length; i++) a[i] ^= b[i]; }

  /* ---------------- sender ---------------- */
  /* one chunk */
  function Encoder(data, blockSize) {
    this.B = blockSize; this.K = Math.max(1, Math.ceil(data.length / blockSize)); this.len = data.length;
    const padded = new Uint8Array(this.K * this.B); padded.set(data);
    this.w = new Uint32Array(padded.buffer); this.W = this.B >>> 2; this.n = 0; this.rep = this.K;
  }
  /* order: every block once, then 1 systematic for every 4 repair packets, forever */
  Encoder.prototype.nextSeed = function () {
    const n = this.n++, K = this.K;
    if (n < K) return n;
    if ((n - K) % 5 === 0) return ((n - K) / 5) % K;
    return this.rep++;
  };
  Encoder.prototype.fill = function (seed, pay) {
    const W = this.W, w = this.w;
    for (const i of neighbors(seed, this.K)) { const o = i * W; for (let j = 0; j < W; j++) pay[j] ^= w[o + j]; }
  };
  /* whole file: chunks take turns */
  function FileEncoder(data, blockSize, fileId, flags) {
    if (blockSize % 4) throw new Error('block size must be a multiple of 4');
    this.B = blockSize; this.len = data.length; this.fileId = fileId >>> 0; this.flags = flags | 0;
    this.K = Math.max(1, Math.ceil(data.length / blockSize));
    this.chunks = [];
    const n = chunkRange(this.K, 0)[2];
    for (let c = 0; c < n; c++) { const [a, b] = chunkRange(this.K, c); this.chunks.push(new Encoder(data.subarray(a * blockSize, Math.min(data.length, b * blockSize)), blockSize)); }
    this.n = 0;
  }
  FileEncoder.prototype.next = function () {
    const c = this.n++ % this.chunks.length, e = this.chunks[c], seed = e.nextSeed();
    const out = new Uint8Array(HDR + this.B), dv = new DataView(out.buffer);
    out[0] = M0; out[1] = M1; out[2] = VER; out[3] = this.flags;
    dv.setUint32(4, this.fileId); dv.setUint32(8, this.len); dv.setUint16(12, c); dv.setUint32(16, seed >>> 0);
    e.fill(seed, new Uint32Array(out.buffer, HDR, this.B >>> 2));
    return out;
  };
  /* how many times every block has been sent, on average */
  FileEncoder.prototype.loops = function () { return this.n / this.K; };

  /* ---------------- receiver ---------------- */
  function parseHeader(p) {
    if (!p || p.length <= HDR || (p.length - HDR) % 4 || p[0] !== M0 || p[1] !== M1 || p[2] !== VER) return null;
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    return { flags: p[3], fileId: dv.getUint32(4), dataLen: dv.getUint32(8), chunk: dv.getUint16(12), seed: dv.getUint32(16), B: p.length - HDR };
  }
  /* one chunk */
  function Decoder(len, B) {
    this.dataLen = len; this.B = B; this.W = B >>> 2;
    this.K = Math.max(1, Math.ceil(len / B));
    this.blocks = new Array(this.K).fill(null); this.known = 0;
    this.seen = new Set(); this.received = 0; this.useful = 0;
    this.rows = new Set(); this.byBlock = new Map(); this.nextTry = 0; this.gaussRuns = 0;
  }
  Decoder.prototype.done = function () { return this.known === this.K; };
  Decoder.prototype.missing = function () { return this.K - this.known; };
  /* returns true when the packet was new */
  Decoder.prototype.add = function (p, seed) {
    this.received++;
    if (this.done() || this.seen.has(seed)) return false;
    this.seen.add(seed); this.useful++;
    const data = new Uint32Array(this.W); data.set(new Uint32Array(p.buffer.slice(p.byteOffset + HDR, p.byteOffset + HDR + this.B)));
    const rest = [];
    for (const i of neighbors(seed, this.K)) { const b = this.blocks[i]; if (b) xor32(data, b); else rest.push(i); }
    if (rest.length === 1) this._learn(rest[0], data);
    else if (rest.length > 1) {
      const row = { nb: new Set(rest), data }; this.rows.add(row);
      for (const i of rest) { let l = this.byBlock.get(i); if (!l) this.byBlock.set(i, l = []); l.push(row); }
    }
    if (!this.done() && this.rows.size >= this.missing() + 2 && this.rows.size >= this.nextTry) {
      if (!this.gauss()) this.nextTry = this.rows.size + Math.max(2, Math.ceil(this.missing() * 0.02));
    }
    return true;
  };
  Decoder.prototype._learn = function (idx, data) {
    const q = [[idx, data]];
    while (q.length) {
      const [i, d] = q.pop();
      if (this.blocks[i]) continue;
      this.blocks[i] = d; this.known++;
      const l = this.byBlock.get(i); if (!l) continue; this.byBlock.delete(i);
      for (const row of l) {
        if (!this.rows.has(row)) continue;
        xor32(row.data, d); row.nb.delete(i);
        if (row.nb.size <= 1) { this.rows.delete(row); if (row.nb.size === 1) q.push([row.nb.values().next().value, row.data]); }
      }
    }
  };
  /* Gauss-Jordan over the unknown blocks, using every stored repair row */
  Decoder.prototype.gauss = function () {
    this.gaussRuns++; if (this.onGauss) this.onGauss(this.K - this.known);
    const unk = [], col = new Int32Array(this.K).fill(-1);
    for (let i = 0; i < this.K; i++) if (!this.blocks[i]) { col[i] = unk.length; unk.push(i); }
    const U = unk.length, rows = Array.from(this.rows), n = rows.length;
    if (U === 0) return true; if (n < U) return false;
    const WB = (U + 31) >>> 5;
    const bits = rows.map(r => { const b = new Uint32Array(WB); for (const x of r.nb) { const c = col[x]; b[c >>> 5] |= 1 << (c & 31); } return b; });
    // rank check on the bit matrix first (cheap), so payload work only runs when it will succeed
    {
      const bb = bits.map(b => b.slice()), used = new Uint8Array(n);
      for (let c = 0; c < U; c++) {
        const w = c >>> 5, m = 1 << (c & 31); let r = -1;
        for (let k = 0; k < n; k++) if (!used[k] && (bb[k][w] & m)) { r = k; break; }
        if (r < 0) return false;
        used[r] = 1; const br = bb[r];
        for (let k = 0; k < n; k++) if (!used[k] && (bb[k][w] & m)) { const bk = bb[k]; for (let q = w; q < WB; q++) bk[q] ^= br[q]; }
      }
    }
    const pay = rows.map(r => r.data), piv = new Int32Array(U), used = new Uint8Array(n);
    for (let c = 0; c < U; c++) {
      const w = c >>> 5, m = 1 << (c & 31); let r = -1;
      for (let k = 0; k < n; k++) if (!used[k] && (bits[k][w] & m)) { r = k; break; }
      used[r] = 1; piv[c] = r; const br = bits[r], pr = pay[r];
      for (let k = 0; k < n; k++) if (k !== r && (bits[k][w] & m)) { const bk = bits[k]; for (let q = 0; q < WB; q++) bk[q] ^= br[q]; xor32(pay[k], pr); }
    }
    for (let c = 0; c < U; c++) { this.blocks[unk[c]] = pay[piv[c]]; this.known++; }
    this.rows.clear(); this.byBlock.clear();
    return true;
  };
  Decoder.prototype.result = function () {
    const out = new Uint8Array(this.K * this.B);
    for (let i = 0; i < this.K; i++) out.set(new Uint8Array(this.blocks[i].buffer, this.blocks[i].byteOffset, this.B), i * this.B);
    return out.subarray(0, this.dataLen);
  };

  /* whole file */
  function FileDecoder(h) {
    this.fileId = h.fileId; this.dataLen = h.dataLen; this.B = h.B; this.flags = h.flags;
    this.K = Math.max(1, Math.ceil(h.dataLen / h.B));
    this.nChunks = chunkRange(this.K, 0)[2]; this.chunks = new Array(this.nChunks).fill(null);
    this.known = 0; this.received = 0; this.useful = 0; this.chunksDone = 0; this.onGauss = null;
  }
  FileDecoder.prototype.matches = function (h) { return h.fileId === this.fileId && h.dataLen === this.dataLen && h.B === this.B; };
  FileDecoder.prototype.done = function () { return this.chunksDone === this.nChunks; };
  FileDecoder.prototype.add = function (p, h) {
    this.received++;
    if (h.chunk >= this.nChunks) return false;
    let d = this.chunks[h.chunk];
    if (!d) {
      const [a, b] = chunkRange(this.K, h.chunk);
      d = this.chunks[h.chunk] = new Decoder(Math.min(this.dataLen, b * this.B) - a * this.B, this.B);
      d.onGauss = this.onGauss;
    }
    if (d.done()) return false;
    const before = d.known, isNew = d.add(p, h.seed);
    if (isNew) this.useful++;
    this.known += d.known - before;
    if (d.done()) this.chunksDone++;
    return isNew;
  };
  FileDecoder.prototype.result = function () {
    const out = new Uint8Array(this.dataLen); let o = 0;
    for (const d of this.chunks) { const r = d.result(); out.set(r, o); o += r.length; }
    return out;
  };

  /* ---------------- container (one or more files) ----------------
     'BQF3' | flags (bit0 = body deflate-raw) | count u16 | per file: nameLen u16, name utf8, size u32, sha256 (32 bytes) | body
     body = all files back to back */
  function pack(files, body, compressed) {
    const names = files.map(f => new TextEncoder().encode(f.name).slice(0, 400));
    let head = 7; for (const nm of names) head += 2 + nm.length + 4 + 32;
    const out = new Uint8Array(head + body.length), dv = new DataView(out.buffer);
    out.set([66, 81, 70, 51]); out[4] = compressed ? 1 : 0; dv.setUint16(5, files.length);
    let o = 7;
    files.forEach((f, i) => { const nm = names[i]; dv.setUint16(o, nm.length); out.set(nm, o + 2); o += 2 + nm.length; dv.setUint32(o, f.bytes.length); out.set(f.hash || sha256(f.bytes), o + 4); o += 36; });
    out.set(body, o); return out;
  }
  function unpack(u8) {
    if (u8[0] !== 66 || u8[1] !== 81 || u8[2] !== 70 || u8[3] !== 51) throw new Error('bad container');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), n = dv.getUint16(5), files = [];
    let o = 7;
    for (let i = 0; i < n; i++) { const nl = dv.getUint16(o); const name = new TextDecoder().decode(u8.subarray(o + 2, o + 2 + nl)); o += 2 + nl; files.push({ name, size: dv.getUint32(o), hash: u8.slice(o + 4, o + 36) }); o += 36; }
    return { compressed: !!(u8[4] & 1), files, body: u8.subarray(o) };
  }
  async function deflate(u8) { const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw')); return new Uint8Array(await new Response(s).arrayBuffer()); }
  async function inflate(u8) { const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw')); return new Uint8Array(await new Response(s).arrayBuffer()); }

  /* files: [{name, bytes}] (or name, bytes for one file). Compresses the body if that saves at least 3%. */
  async function prepare(files, maybeBytes) {
    if (typeof files === 'string') files = [{ name: files, bytes: maybeBytes }];
    let total = 0; for (const f of files) total += f.bytes.length;
    const raw = new Uint8Array(total); let o = 0; for (const f of files) { raw.set(f.bytes, o); o += f.bytes.length; }
    let body = raw, comp = false;
    if (typeof CompressionStream !== 'undefined' && total > 0) {
      try { const z = await deflate(raw); if (z.length < total * 0.97) { body = z; comp = true; } } catch (e) { }
    }
    return pack(files, body, comp);
  }
  /* finished stream -> [{name, bytes, fingerprint}]; throws unless every file's SHA-256 matches what the sender computed */
  async function finish(stream) {
    const c = unpack(stream), raw = c.compressed ? await inflate(c.body) : c.body;
    const out = []; let o = 0;
    for (const f of c.files) {
      const bytes = raw.slice(o, o + f.size); o += f.size;
      const h = sha256(bytes);
      if (bytes.length !== f.size || h.some((x, i) => x !== f.hash[i])) throw new Error('הקובץ ' + f.name + ' לא זהה למה שנשלח');
      out.push({ name: f.name, bytes, fingerprint: fingerprint(h) });
    }
    return out;
  }

  const api = { HDR, CHUNK, crc32, sha256, fingerprint, neighbors, Encoder, Decoder, FileEncoder, FileDecoder, parseHeader, pack, unpack, prepare, finish, deflate, inflate };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.Fountain = api;
})(typeof self !== 'undefined' ? self : this);
