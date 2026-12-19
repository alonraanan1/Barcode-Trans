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
  const M0 = 0x51, M1 = 0x46, VER = 4, HDR = 20, MAXDEG = 300, CHUNK = 1024;

  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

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
    const span = CHUNK * blockSize; this.chunks = [];
    for (let o = 0; o < Math.max(1, data.length); o += span) this.chunks.push(new Encoder(data.subarray(o, Math.min(data.length, o + span)), blockSize));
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
    this.nChunks = Math.max(1, Math.ceil(this.K / CHUNK)); this.chunks = new Array(this.nChunks).fill(null);
    this.known = 0; this.received = 0; this.useful = 0; this.chunksDone = 0; this.onGauss = null;
  }
  FileDecoder.prototype.matches = function (h) { return h.fileId === this.fileId && h.dataLen === this.dataLen && h.B === this.B; };
  FileDecoder.prototype.done = function () { return this.chunksDone === this.nChunks; };
  FileDecoder.prototype.add = function (p, h) {
    this.received++;
    if (h.chunk >= this.nChunks) return false;
    let d = this.chunks[h.chunk];
    if (!d) {
      const span = CHUNK * this.B, start = h.chunk * span;
      d = this.chunks[h.chunk] = new Decoder(Math.min(this.dataLen - start, span), this.B);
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
     'BQF2' | flags (bit0 = body deflate-raw) | count u16 | per file: nameLen u16, name utf8, size u32, crc32 u32 | body
     body = all files back to back */
  function pack(files, body, compressed) {
    const names = files.map(f => new TextEncoder().encode(f.name).slice(0, 400));
    let head = 7; for (const nm of names) head += 2 + nm.length + 8;
    const out = new Uint8Array(head + body.length), dv = new DataView(out.buffer);
    out.set([66, 81, 70, 50]); out[4] = compressed ? 1 : 0; dv.setUint16(5, files.length);
    let o = 7;
    files.forEach((f, i) => { const nm = names[i]; dv.setUint16(o, nm.length); out.set(nm, o + 2); o += 2 + nm.length; dv.setUint32(o, f.bytes.length); dv.setUint32(o + 4, crc32(f.bytes)); o += 8; });
    out.set(body, o); return out;
  }
  function unpack(u8) {
    if (u8[0] !== 66 || u8[1] !== 81 || u8[2] !== 70 || u8[3] !== 50) throw new Error('bad container');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), n = dv.getUint16(5), files = [];
    let o = 7;
    for (let i = 0; i < n; i++) { const nl = dv.getUint16(o); const name = new TextDecoder().decode(u8.subarray(o + 2, o + 2 + nl)); o += 2 + nl; files.push({ name, size: dv.getUint32(o), crc: dv.getUint32(o + 4) }); o += 8; }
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
  /* finished stream -> [{name, bytes}]; throws if any check fails */
  async function finish(stream) {
    const c = unpack(stream), raw = c.compressed ? await inflate(c.body) : c.body;
    const out = []; let o = 0;
    for (const f of c.files) {
      const bytes = raw.slice(o, o + f.size); o += f.size;
      if (bytes.length !== f.size || crc32(bytes) !== f.crc) throw new Error('checksum mismatch in ' + f.name);
      out.push({ name: f.name, bytes });
    }
    return out;
  }

  const api = { HDR, CHUNK, crc32, neighbors, Encoder, Decoder, FileEncoder, FileDecoder, parseHeader, pack, unpack, prepare, finish, deflate, inflate };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.Fountain = api;
})(typeof self !== 'undefined' ? self : this);
