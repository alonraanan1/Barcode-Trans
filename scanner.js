/* Reads barcode-transfer packets from one camera frame (RGBA ImageData).
   Black/white frames: the red channel alone holds the code.
   Colour frames (flag bit0): red, green and blue each hold their own code. */
(function (root) {
  'use strict';
  const OPTS = { formats: ['QRCode'], tryHarder: false, tryRotate: false, tryInvert: false, tryDownscale: false, maxNumberOfSymbols: 12 };
  function makeScanner(ZX) {
    let buf = null;
    function channel(img, c) {
      const n = img.width * img.height; if (!buf || buf.length !== n * 4) buf = new Uint8ClampedArray(n * 4);
      const s = img.data, d = buf;
      for (let j = 0; j < n * 4; j += 4) { const v = s[j + c]; d[j] = d[j + 1] = d[j + 2] = v; d[j + 3] = 255; }
      return { data: d, width: img.width, height: img.height };
    }
    async function readChannel(img, c, out) {
      const res = await ZX.readBarcodes(channel(img, c), OPTS);
      let colour = false;
      for (const r of res) {
        if (!r.isValid || !r.bytes || !r.bytes.length) continue;
        const h = root.Fountain.parseHeader(r.bytes); if (!h) continue;
        if (h.flags & 1) colour = true;
        out.push(r.bytes);
      }
      return colour;
    }
    /* returns {packets: Uint8Array[], colour: bool} */
    return async function scan(img, hintColour) {
      const out = [];
      const colour = (await readChannel(img, 0, out)) || hintColour;
      if (colour) { await readChannel(img, 1, out); await readChannel(img, 2, out); }
      return { packets: out, colour };
    };
  }
  root.makeScanner = makeScanner;
})(typeof self !== 'undefined' ? self : this);
