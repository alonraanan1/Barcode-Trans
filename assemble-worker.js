'use strict';
// Puts the file together from packets the scanners found.
importScripts('fountain.js');
let dec = null, started = 0, finishing = false;
onmessage = async e => {
  const m = e.data;
  if (m.type === 'reset') { dec = null; finishing = false; return; }
  if (m.type !== 'packets' || finishing) return;
  for (const b of m.packets) {
    const p = new Uint8Array(b), h = Fountain.parseHeader(p); if (!h) continue;
    if (!dec || !dec.matches(h)) { dec = new Fountain.FileDecoder(h); started = Date.now(); dec.onGauss = () => postMessage({ type: 'solving' }); }
    dec.add(p, h);
    if (dec.done()) { finishing = true; await finish(); return; }
  }
  if (dec) postMessage({ type: 'progress', known: dec.known, K: dec.K, useful: dec.useful, received: dec.received, dataLen: dec.dataLen, colour: !!(dec.flags & 1) });
};
async function finish() {
  postMessage({ type: 'progress', known: dec.K, K: dec.K, useful: dec.useful, received: dec.received, dataLen: dec.dataLen });
  try {
    const out = await Fountain.finish(dec.result());
    const files = out.map(f => ({ name: f.name, fingerprint: f.fingerprint, bytes: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) }));
    postMessage({ type: 'files', files, seconds: (Date.now() - started) / 1000 }, files.map(f => f.bytes));
  } catch (err) {
    postMessage({ type: 'error', text: 'הקובץ הגיע פגום (' + err.message + '). מאפס ומתחיל שוב.' });
    dec = null; finishing = false;
  }
}
