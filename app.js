'use strict';
{
const $ = id => document.getElementById(id);
const video = $('video'), cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
const NSCAN = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));
const assembler = new Worker('assemble-worker.js');
const scanners = [];
let hiRes = true, streamObj = null, result = [], running = false, colourHint = false, hitFlash = 0, done = false, lastCounts = [0, 0, 0], diagAt = 0;
let hits = [];

const MIME = { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', key: 'application/x-iwork-keynote-sffkey', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', txt: 'text/plain', zip: 'application/zip', mp4: 'video/mp4' };
const fmtSize = n => n < 1024 ? n + ' בתים' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
const fmtTime = s => { if (!isFinite(s)) return '–'; s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

function netLabel() { $('net').textContent = navigator.onLine ? 'מחובר לרשת (לא חובה)' : 'עובד בלי רשת'; }
addEventListener('online', netLabel); addEventListener('offline', netLabel); netLabel();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { });
  // a new version took over: reload once so the page and its workers match
  navigator.serviceWorker.addEventListener('controllerchange', () => { try { if (!running && !sessionStorage.getItem('swr')) { sessionStorage.setItem('swr', '1'); location.reload(); } } catch (e) { } });
}

for (let i = 0; i < NSCAN; i++) {
  const w = new Worker('scan-worker.js'); const s = { w, ready: false, busy: false }; scanners.push(s);
  w.onmessage = e => {
    const m = e.data;
    if (m.type === 'ready') s.ready = true;
    else if (m.type === 'error') $('msg').textContent = m.text;
    else if (m.type === 'scan') {
      s.busy = false;
      colourHint = m.colour; lastCounts = m.counts || lastCounts;
      if (m.packets.length) { hitFlash = performance.now(); assembler.postMessage({ type: 'packets', packets: m.packets }, m.packets); }
    }
  };
}
assembler.onmessage = e => {
  const m = e.data;
  if (m.type === 'progress') show(m);
  else if (m.type === 'solving') $('msg').textContent = 'מרכיב חלקים…';
  else if (m.type === 'files') finished(m);
  else if (m.type === 'error') $('msg').textContent = m.text;
};

$('start').onclick = startCamera;
$('res').onclick = () => { hiRes = !hiRes; $('res').setAttribute('aria-pressed', hiRes); if (running) startCamera(); };
$('reset').onclick = () => { assembler.postMessage({ type: 'reset' }); show(null); $('msg').textContent = 'אופס. מחכה לברקוד…'; };
$('again').onclick = () => { $('done').classList.remove('on'); assembler.postMessage({ type: 'reset' }); result = []; done = false; show(null); $('msg').textContent = 'מחכה לברקוד…'; startCamera(); };

async function startCamera() {
  $('err').textContent = '';
  try {
    if (streamObj) streamObj.getTracks().forEach(t => t.stop());
    streamObj = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: hiRes ? 1920 : 1280 }, height: { ideal: hiRes ? 1080 : 720 }, frameRate: { ideal: 30 } } });
    video.srcObject = streamObj; await video.play();
    $('startbox').style.display = 'none'; running = true; loop();
  } catch (err) {
    $('err').textContent = window.isSecureContext ? 'אין גישה למצלמה. צריך לאשר מצלמה בהגדרות האתר ב-Safari.' : 'המצלמה עובדת רק כשהדף נפתח מכתובת https.';
  }
}

function loop() {
  if (!running) return;
  const free = scanners.find(s => s.ready && !s.busy);
  if (free && video.videoWidth) {
    const w = video.videoWidth, h = video.videoHeight;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    g.drawImage(video, 0, 0, w, h);
    const img = g.getImageData(0, 0, w, h);
    free.busy = true;
    free.w.postMessage({ w, h, buf: img.data.buffer, colour: colourHint }, [img.data.buffer]);
  }
  $('frame').classList.toggle('hit', performance.now() - hitFlash < 150);
  if (performance.now() - diagAt > 500 && video.videoWidth) {
    diagAt = performance.now();
    $('diag').textContent = `מצלמה ${video.videoWidth}×${video.videoHeight} · ${NSCAN} סורקים · בפריים האחרון: ` + (colourHint ? `אדום ${lastCounts[0]}, ירוק ${lastCounts[1]}, כחול ${lastCounts[2]}` : `${lastCounts[0]} ברקודים`);
  }
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(loop); else requestAnimationFrame(loop);
}

function show(p) {
  if (!p) { hits = []; $('fill').style.width = '0'; $('pct').textContent = '0%'; $('rate').textContent = '0'; $('eta').textContent = '–'; $('hint').textContent = ''; return; }
  // speed = new data per second over the last 3 seconds (repeats of the same barcode don't count)
  const now = performance.now(); hits.push([now, p.useful]); hits = hits.filter(h => now - h[0] < 3000);
  const span = (now - hits[0][0]) / 1000, newPk = p.useful - hits[0][1], rate = span > 0.5 ? newPk / span : 0;
  const B = p.dataLen / Math.max(1, p.K);
  const frac = p.known / p.K;
  $('fill').style.width = (frac * 100).toFixed(1) + '%';
  $('pct').textContent = Math.floor(frac * 100) + '%';
  $('rate').textContent = (rate * B / 1024).toFixed(0);
  const left = Math.max(0, p.K * 1.03 - p.useful);
  $('eta').textContent = rate > 0.5 ? fmtTime(left / rate) : '–';
  $('msg').textContent = `נקלטו ${p.known.toLocaleString()} מתוך ${p.K.toLocaleString()} חלקים · ${fmtSize(p.dataLen)}` + (p.colour ? ' · מצב צבע' : '');
  $('hint').textContent = rate > 0 ? '' : 'מכוונים את המסגרת אל כל הברקודים';
}

function finished(m) {
  if (done) return; done = true;
  running = false; if (streamObj) streamObj.getTracks().forEach(t => t.stop());
  result = m.files.map(f => { const ext = (f.name.split('.').pop() || '').toLowerCase(); const file = new File([f.bytes], f.name, { type: MIME[ext] || 'application/octet-stream' }); file.fingerprint = f.fingerprint; return file; });
  let total = 0; for (const f of result) total += f.size;
  $('dname').textContent = result.length === 1 ? result[0].name : `${result.length} קבצים`;
  $('dinfo').textContent = `${fmtSize(total)} · כל קובץ זהה בדיוק למה שנשלח (SHA-256) · ${fmtTime(m.seconds)} דקות`;
  $('flist').innerHTML = '';
  for (const f of result) {
    const row = document.createElement('div'); row.className = 'fi';
    const nm = document.createElement('bdi'); nm.dir = 'auto'; nm.textContent = f.name;
    const sz = document.createElement('small'); sz.textContent = `${fmtSize(f.size)} · טביעה ${f.fingerprint} ✓`; sz.dir = 'rtl';
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.textContent = 'פתיחה';
    row.append(nm, sz, a); $('flist').append(row);
  }
  $('share').textContent = result.length === 1 ? 'שמירה או שיתוף' : 'שמירה או שיתוף של כל הקבצים';
  $('done').classList.add('on');
  if (navigator.vibrate) navigator.vibrate(200);
}
$('share').onclick = async () => {
  if (!result.length) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: result })) await navigator.share({ files: result });
    else $('flist').querySelector('a').click();
  } catch (e) { if (e.name !== 'AbortError') $('flist').querySelector('a').click(); }
};
}
