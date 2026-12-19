'use strict';
{
const $ = id => document.getElementById(id);
const video = $('video'), cv = document.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true });
const NSCAN = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));
const assembler = new Worker('assemble-worker.js');
const scanners = [];
let hiRes = true, streamObj = null, result = null, running = false, colourHint = false, hitFlash = 0, done = false;
let hits = [];

const MIME = { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', key: 'application/x-iwork-keynote-sffkey', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', txt: 'text/plain', zip: 'application/zip', mp4: 'video/mp4' };
const fmtSize = n => n < 1024 ? n + ' בתים' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
const fmtTime = s => { if (!isFinite(s)) return '–'; s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

function netLabel() { $('net').textContent = navigator.onLine ? 'מחובר לרשת (לא חובה)' : 'עובד בלי רשת'; }
addEventListener('online', netLabel); addEventListener('offline', netLabel); netLabel();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });

for (let i = 0; i < NSCAN; i++) {
  const w = new Worker('scan-worker.js'); const s = { w, ready: false, busy: false }; scanners.push(s);
  w.onmessage = e => {
    const m = e.data;
    if (m.type === 'ready') s.ready = true;
    else if (m.type === 'error') $('msg').textContent = m.text;
    else if (m.type === 'scan') {
      s.busy = false;
      colourHint = m.colour;
      if (m.packets.length) { hits.push([performance.now(), m.packets.length]); hitFlash = performance.now(); assembler.postMessage({ type: 'packets', packets: m.packets }, m.packets); }
    }
  };
}
assembler.onmessage = e => {
  const m = e.data;
  if (m.type === 'progress') show(m);
  else if (m.type === 'solving') $('msg').textContent = 'מרכיב חלקים…';
  else if (m.type === 'file') finished(m);
  else if (m.type === 'error') $('msg').textContent = m.text;
};

$('start').onclick = startCamera;
$('res').onclick = () => { hiRes = !hiRes; $('res').setAttribute('aria-pressed', hiRes); if (running) startCamera(); };
$('reset').onclick = () => { assembler.postMessage({ type: 'reset' }); show(null); $('msg').textContent = 'אופס. מחכה לברקוד…'; };
$('again').onclick = () => { $('done').classList.remove('on'); assembler.postMessage({ type: 'reset' }); result = null; done = false; show(null); $('msg').textContent = 'מחכה לברקוד…'; startCamera(); };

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
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(loop); else requestAnimationFrame(loop);
}

function show(p) {
  if (!p) { $('fill').style.width = '0'; $('pct').textContent = '0%'; $('rate').textContent = '0'; $('eta').textContent = '–'; $('hint').textContent = ''; return; }
  const now = performance.now(); hits = hits.filter(h => now - h[0] < 3000);
  const rate = hits.reduce((a, h) => a + h[1], 0) / 3;
  const frac = p.known / p.K;
  $('fill').style.width = (frac * 100).toFixed(1) + '%';
  $('pct').textContent = Math.floor(frac * 100) + '%';
  $('rate').textContent = rate.toFixed(0);
  const newShare = p.received ? p.useful / p.received : 1, left = Math.max(0, p.K * 1.03 - p.useful);
  $('eta').textContent = rate > 0.5 ? fmtTime(left / (rate * Math.max(0.2, newShare))) : '–';
  $('msg').textContent = `נקלטו ${p.known.toLocaleString()} מתוך ${p.K.toLocaleString()} חלקים · ${fmtSize(p.dataLen)}` + (p.colour ? ' · מצב צבע' : '');
  $('hint').textContent = rate > 0 ? '' : 'מכוונים את המסגרת אל כל הברקודים';
}

function finished(m) {
  if (done) return; done = true;
  running = false; if (streamObj) streamObj.getTracks().forEach(t => t.stop());
  const ext = (m.name.split('.').pop() || '').toLowerCase();
  const file = new File([m.bytes], m.name, { type: MIME[ext] || 'application/octet-stream' });
  result = file;
  $('dname').textContent = m.name;
  $('dinfo').textContent = `${fmtSize(m.bytes.byteLength)} · בדיקת שלמות עברה · ${fmtTime(m.seconds)} דקות`;
  const url = URL.createObjectURL(file);
  $('open').href = url; $('open').download = m.name;
  $('done').classList.add('on');
  if (navigator.vibrate) navigator.vibrate(200);
}
$('share').onclick = async () => {
  if (!result) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: [result] })) await navigator.share({ files: [result], title: result.name });
    else $('open').click();
  } catch (e) { if (e.name !== 'AbortError') $('open').click(); }
};
}
