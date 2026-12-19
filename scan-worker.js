'use strict';
// Finds barcodes in camera frames. Several of these run side by side.
importScripts('fountain.js', 'scanner.js', 'zxing-reader.js');
let scan = null;
ZXingWASM.prepareZXingModule({
  overrides: { locateFile: (p, prefix) => p.endsWith('.wasm') ? new URL('zxing_reader.wasm', self.location.href).href : prefix + p },
  fireImmediately: true
}).then(() => { scan = makeScanner(ZXingWASM); postMessage({ type: 'ready' }); }, e => postMessage({ type: 'error', text: 'טעינת קורא הברקודים נכשלה: ' + e }));
onmessage = async e => {
  const m = e.data; let packets = [], colour = false, counts = [0, 0, 0];
  try {
    const r = await scan({ data: new Uint8ClampedArray(m.buf), width: m.w, height: m.h }, m.colour);
    colour = r.colour; counts = r.counts; packets = r.packets.map(p => p.slice().buffer);
  } catch (err) { postMessage({ type: 'error', text: 'שגיאה בסריקה: ' + err.message }); }
  postMessage({ type: 'scan', packets, colour, counts }, packets);
};
