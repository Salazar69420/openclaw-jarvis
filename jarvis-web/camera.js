'use strict';
// camera.js: the Tapo C210 on the LAN. Snapshots and live view over RTSP (ffmpeg), pan/tilt and person/motion events over ONVIF.
// Credentials live in ~/jarvis-web/.env (TAPO_HOST, TAPO_USER, TAPO_PASS; mode 0600) and are read per use, never logged.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const EventEmitter = require('events');

const ENV_FILE = path.join(__dirname, '.env');
const SUB_FILE = path.join(__dirname, '.cam-sub'); // the current ONVIF event subscription, so a restart can release it
const wait = ms => new Promise(r => setTimeout(r, ms));
const redact = s => String(s || '').replace(/rtsp:\/\/\S+/g, 'rtsp://***');

function creds() {
  const e = {};
  try { for (const l of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) { const m = l.match(/^(TAPO_\w+)=(.*)$/); if (m) e[m[1]] = m[2].trim(); } } catch (_) { /* none */ }
  return e.TAPO_HOST && e.TAPO_USER && e.TAPO_PASS ? { host: e.TAPO_HOST, user: e.TAPO_USER, pass: e.TAPO_PASS } : null;
}
const configured = () => !!creds();
const rtspUrl = (c, hd) => `rtsp://${encodeURIComponent(c.user)}:${encodeURIComponent(c.pass)}@${c.host}:554/${hd ? 'stream1' : 'stream2'}`;

// one JPEG frame (HD stream scaled to 1280 wide)
function snapshot() {
  return new Promise((resolve, reject) => {
    const c = creds(); if (!c) return reject(new Error('the camera is not set up'));
    const p = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', rtspUrl(c, true), '-frames:v', '1',
      '-vf', 'scale=1280:-2', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const bufs = []; let err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), 15000);
    p.stdout.on('data', d => bufs.push(d)); p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', () => { clearTimeout(t); const b = Buffer.concat(bufs); if (b.length > 1000) resolve(b); else reject(new Error('camera snapshot failed: ' + redact(err).trim().slice(0, 160))); });
  });
}

// live view: ONE shared camera stream fanned out to every screen (MJPEG over HTTP, SD stream, 8 fps).
// The camera only allows a few RTSP sessions, so viewers never open their own. New viewers get the latest frame at once;
// the stream restarts itself if the camera drops it, and stops 15 s after the last viewer leaves.
const hub = { proc: null, clients: new Set(), buf: Buffer.alloc(0), last: null, lastAt: 0, stopT: null, restartT: null, leaseUntil: 0, leaseT: null };
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
function hubSend(res, frame) {
  if (res.writableLength > 512 * 1024) return; // slow client: skip this frame rather than queue up
  res.write(`--jwframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`); res.write(frame); res.write('\r\n');
}
function hubStart() {
  const c = creds(); if (!c || hub.proc) return;
  const p = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', rtspUrl(c, false), '-an', '-r', '8', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  hub.proc = p; hub.buf = Buffer.alloc(0);
  p.stdout.on('data', d => {
    hub.buf = hub.buf.length ? Buffer.concat([hub.buf, d]) : d;
    for (;;) {
      const s0 = hub.buf.indexOf(SOI); if (s0 < 0) { hub.buf = Buffer.alloc(0); break; }
      const e0 = hub.buf.indexOf(EOI, s0 + 2); if (e0 < 0) { if (s0 > 0) hub.buf = hub.buf.subarray(s0); break; }
      const frame = Buffer.from(hub.buf.subarray(s0, e0 + 2)); hub.buf = hub.buf.subarray(e0 + 2);
      hub.last = frame; hub.lastAt = Date.now(); for (const res of hub.clients) hubSend(res, frame);
    }
    if (hub.buf.length > 4e6) hub.buf = Buffer.alloc(0);
  });
  p.on('error', () => {});
  p.on('close', () => {
    if (hub.proc === p) hub.proc = null;
    const wanted = () => hub.clients.size || Date.now() < hub.leaseUntil;
    if (wanted() && !hub.restartT) hub.restartT = setTimeout(() => { hub.restartT = null; if (wanted()) hubStart(); }, 2000); // camera hiccup: reconnect
  });
}
function hubStop() { if (hub.proc) { try { hub.proc.kill('SIGTERM'); } catch (_) { /* gone */ } hub.proc = null; } hub.last = null; }
function mjpeg(req, res, headers) {
  if (!creds()) { res.writeHead(404, headers).end(); return; }
  if (hub.clients.size >= 8) { res.writeHead(503, headers).end('too many viewers'); return; }
  clearTimeout(hub.stopT); hub.stopT = null;
  res.writeHead(200, { ...headers, 'Content-Type': 'multipart/x-mixed-replace;boundary=jwframe' });
  hub.clients.add(res);
  if (hub.last) hubSend(res, hub.last);
  hubStart();
  let done = false;
  const end = () => {
    if (done) return; done = true; hub.clients.delete(res);
    if (!hub.clients.size) { clearTimeout(hub.stopT); hub.stopT = setTimeout(() => { if (!hub.clients.size && Date.now() >= hub.leaseUntil) hubStop(); }, 15000); }
  };
  req.on('close', end); res.on('close', end); res.on('error', end);
}
const viewerCount = () => hub.clients.size;
// polling viewers (iPhone Safari can't show MJPEG): each request extends a 15 s lease on the shared stream
async function latestFrame(waitMs) {
  if (!creds()) return null;
  hub.leaseUntil = Date.now() + 15000; clearTimeout(hub.stopT);
  clearTimeout(hub.leaseT); hub.leaseT = setTimeout(() => { if (!hub.clients.size && Date.now() >= hub.leaseUntil) hubStop(); }, 15500);
  hubStart();
  const t0 = Date.now();
  while ((!hub.last || Date.now() - hub.lastAt > 3000) && Date.now() - t0 < (waitMs || 5000)) await wait(100);
  return hub.last && Date.now() - hub.lastAt < 5000 ? hub.last : null;
}

// ---- ONVIF (port 2020) ----
function wsse(c) {
  const nonce = crypto.randomBytes(16), created = new Date().toISOString();
  const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(c.pass)])).digest('base64');
  const user = c.user.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken><Username>${user}</Username><Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password><Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce><Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created></UsernameToken></Security>`;
}
async function soap(c, url, body, extraHeader, ms) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://www.w3.org/2005/08/addressing"><s:Header>${extraHeader || ''}${wsse(c)}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
  // plain http with a fresh connection per call: the camera's small web server drops kept-alive sockets ("fetch failed")
  const u = new URL(url.startsWith('http') ? url : `http://${c.host}:2020${url}`);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml), Connection: 'close' } }, res => {
      const bufs = []; res.on('data', d => bufs.push(d));
      res.on('end', () => { const text = Buffer.concat(bufs).toString('utf8'); if (res.statusCode !== 200) reject(new Error('camera ONVIF HTTP ' + res.statusCode)); else resolve(text); });
      res.on('error', reject);
    });
    req.setTimeout(ms || 10000, () => req.destroy(new Error('camera timeout')));
    req.on('error', reject);
    req.end(xml);
  });
}
let profileToken = null;
async function profile(c) {
  if (profileToken) return profileToken;
  const r = await soap(c, '/onvif/service', '<GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>');
  profileToken = (r.match(/<[\w:]*Profiles[^>]*token="([^"]+)"/) || [])[1] || 'profile_1';
  return profileToken;
}
// pan/tilt: direction left|right|up|down, amount small|medium|large
async function turn(direction, amount) {
  const c = creds(); if (!c) throw new Error('the camera is not set up');
  const v = { left: [-0.5, 0], right: [0.5, 0], up: [0, 0.5], down: [0, -0.5] }[String(direction).toLowerCase()];
  if (!v) throw new Error('direction must be left, right, up or down');
  const ms = { small: 450, medium: 1100, large: 2400 }[String(amount || 'medium').toLowerCase()] || 1100;
  const tok = await profile(c);
  await soap(c, '/onvif/service', `<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><Velocity><PanTilt x="${v[0]}" y="${v[1]}" xmlns="http://www.onvif.org/ver10/schema"/></Velocity></ContinuousMove>`);
  await wait(ms);
  await soap(c, '/onvif/service', `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>`);
}

// events: emits 'people' (true/false transitions), 'motion' (true/false), 'status' (text)
class CameraEvents extends EventEmitter {
  constructor() {
    super(); this.running = false; this.state = { people: null, motion: null }; this.lastPeopleAt = 0;
    this.diag = { pulls: 0, msgs: 0, errors: 0, idle: 0, lastError: '', lastMsgAt: 0, topics: {} }; // for health logging
  }
  start() { if (this.running) return; this.running = true; this.loop(); }
  // on shutdown: release the camera's subscription so a restart doesn't leave one behind
  async stop() { this.running = false; const c = creds(); if (c && this.addr) await soap(c, this.addr, '<Unsubscribe xmlns="http://docs.oasis-open.org/wsn/b-2"/>', `<a:To>${this.addr}</a:To>`, 3000).then(() => { try { fs.unlinkSync(SUB_FILE); } catch (_) { /* none */ } }).catch(() => {}); }
  // One subscription, kept alive with Renew. The camera only allows a few pull points, so creating a new one after
  // every error (the first version) piled up leftovers until every pull got "socket hang up".
  async loop() {
    let backoff = 30000;
    { // a subscription left behind by an unclean restart blocks new pulls until it expires: release it first
      const c = creds(); let old = ''; try { old = fs.readFileSync(SUB_FILE, 'utf8').trim(); } catch (_) { /* none */ }
      if (c && old) { await soap(c, old, '<Unsubscribe xmlns="http://docs.oasis-open.org/wsn/b-2"/>', `<a:To>${old}</a:To>`, 4000).catch(() => {}); try { fs.unlinkSync(SUB_FILE); } catch (_) { /* gone */ } }
    }
    while (this.running) {
      const c = creds();
      if (!c) { await wait(30000); continue; }
      let addr = null;
      try {
        const r = await soap(c, '/onvif/service', '<CreatePullPointSubscription xmlns="http://www.onvif.org/ver10/events/wsdl"><InitialTerminationTime>PT600S</InitialTerminationTime></CreatePullPointSubscription>');
        addr = (r.match(/<[\w:]*Address>([^<]+)<\/[\w:]*Address>/) || [])[1];
        if (!addr) throw new Error('no subscription address');
        this.addr = addr; try { fs.writeFileSync(SUB_FILE, addr, { mode: 0o600 }); } catch (_) { /* ignore */ }
        this.emit('status', 'connected');
        let renewed = Date.now(), pullFails = 0;
        while (this.running) {
          if (Date.now() - renewed > 240000) { // keep the same subscription alive
            await soap(c, addr, '<Renew xmlns="http://docs.oasis-open.org/wsn/b-2"><TerminationTime>PT600S</TerminationTime></Renew>', `<a:To>${addr}</a:To>`, 8000);
            renewed = Date.now();
          }
          let m; const pullStart = Date.now();
          try {
            m = await soap(c, addr, '<PullMessages xmlns="http://www.onvif.org/ver10/events/wsdl"><Timeout>PT4S</Timeout><MessageLimit>30</MessageLimit></PullMessages>',
              `<a:Action>http://www.onvif.org/ver10/events/wsdl/PullPointSubscription/PullMessagesRequest</a:Action><a:To>${addr}</a:To>`, 12000);
          } catch (e) { // retry the same subscription a few times before giving it up
            // the camera drops a long-poll that has nothing to report (quiet room at night): count those apart from real failures
            if (/hang up|ECONNRESET/.test(e.message) && Date.now() - pullStart > 3000) this.diag.idle++; else this.diag.errors++;
            this.diag.lastError = e.message;
            if (++pullFails >= 4) throw e;
            await wait(2000); continue;
          }
          pullFails = 0; backoff = 30000;
          for (const n of m.matchAll(/<[\w:]*NotificationMessage>([\s\S]*?)<\/[\w:]*NotificationMessage>/g)) {
            const topic = ((n[1].match(/<[\w:]*Topic[^>]*>([^<]+)</) || [])[1] || '').replace(/.*\//, '');
            const data = (n[1].match(/<[\w:]*Data>([\s\S]*?)<\/[\w:]*Data>/) || [])[1] || '';
            const item = data.match(/<[\w:]*SimpleItem\s+(?:Value="([^"]*)"\s+Name="(\w+)"|Name="(\w+)"\s+Value="([^"]*)")/);
            if (!item) continue;
            const value = (item[1] !== undefined ? item[1] : item[4]) === 'true';
            const key = topic === 'People' ? 'people' : topic === 'Motion' ? 'motion' : null;
            if (!key) continue;
            this.diag.msgs++; this.diag.lastMsgAt = Date.now(); this.diag.topics[topic] = (this.diag.topics[topic] || 0) + 1;
            if (key === 'people' && value) this.lastPeopleAt = Date.now();
            if (this.state[key] !== value) { const was = this.state[key]; this.state[key] = value; this.emit(key, value, was); }
          }
          this.diag.pulls++; // a pull that completed is what counts as healthy, not just subscribing
          // the camera answers at once with a repeat of the current state, so pace the loop (about 1 request/second)
          const took = Date.now() - pullStart; if (took < 1000) await wait(1000 - took);
        }
      } catch (e) {
        this.diag.lastError = e.message;
        this.emit('status', 'error: ' + e.message);
        if (addr) await soap(c, addr, '<Unsubscribe xmlns="http://docs.oasis-open.org/wsn/b-2"/>', `<a:To>${addr}</a:To>`, 5000).catch(() => {});
        await wait(backoff); backoff = Math.min(backoff * 2, 300000); // give leftover subscriptions time to expire
      }
    }
  }
}

// expressive gestures: short pan/tilt moves that read as body language. Each one ends about where it started,
// and the camera's own person tracking re-centres afterwards. One at a time, with a short cooldown, to spare the motor.
const GESTURES = {
  nod: [[0, -0.7, 280], [0, 0.7, 280], [0, -0.7, 200], [0, 0.7, 200]],
  shake: [[-0.7, 0, 240], [0.7, 0, 480], [-0.7, 0, 240]],
  tilt: [[0.4, 0, 260], [0, -0.4, 260], ['pause', 700], [0, 0.4, 260], [-0.4, 0, 260]],
  doubletake: [[0.8, 0, 380], ['pause', 200], [-0.8, 0, 380]],
  droop: [[0, -0.4, 650], ['pause', 900], [0, 0.4, 650]],
  wiggle: [[-0.8, 0, 170], [0.8, 0, 340], [-0.8, 0, 340], [0.8, 0, 170]],
  shy: [[0.6, 0, 420], [0, -0.3, 250], ['pause', 700], [0, 0.3, 250], [-0.6, 0, 420]],
  think: [[0, 0.5, 380], ['pause', 1200], [0, -0.5, 380]],
};
let gestureBusy = false, lastGestureAt = 0;
async function gesture(name, opts) {
  const steps = GESTURES[String(name || '').toLowerCase()]; if (!steps) return false;
  const c = creds(); if (!c) return false;
  if (gestureBusy || Date.now() - lastGestureAt < (opts && opts.gapMs != null ? opts.gapMs : 4000)) return false;
  gestureBusy = true;
  try {
    const tok = await profile(c);
    const stop = () => soap(c, '/onvif/service', `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>`);
    for (const [x, y, ms] of steps) {
      if (x === 'pause') { await wait(y); continue; }
      await soap(c, '/onvif/service', `<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><Velocity><PanTilt x="${x}" y="${y}" xmlns="http://www.onvif.org/ver10/schema"/></Velocity></ContinuousMove>`);
      await wait(ms); await stop();
    }
    return true;
  } catch (e) { try { const tok = await profile(c); await soap(c, '/onvif/service', `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>`); } catch (_) { /* ignore */ } throw e; }
  finally { gestureBusy = false; lastGestureAt = Date.now(); }
}
const GESTURE_NAMES = Object.keys(GESTURES);

// face tracking ("eye contact"): ~/jarvis-face/track.py finds faces in the small stream; this keeps the nearest face centred
// with short, gentle pan/tilt nudges. It waits while a gesture runs, and lets each move settle before judging the picture again
// (the stream lags about a second). Tapo's own motion tracking should be off in the Tapo app so the two don't fight.
class FaceTracker extends EventEmitter {
  constructor() { super(); this.proc = null; this.wanted = false; this.moving = false; this.lastMoveAt = 0; this.face = false; this.lastFaceAt = 0; this.paused = false; this.moves = 0; this.flip = { x: 1, y: 1 }; this.rest = {}; this.stuck = {}; this.streak = 0; this.last = null; }
  available() { const d = path.join(process.env.HOME || '', 'jarvis-face'); return fs.existsSync(path.join(d, 'venv', 'bin', 'python')) && fs.existsSync(path.join(d, 'track.py')) && fs.existsSync(path.join(d, 'yunet.onnx')); }
  start() {
    this.wanted = true; if (this.proc) return;
    const c = creds(); if (!c || !this.available()) { this.emit('status', 'not available'); return; }
    const d = path.join(process.env.HOME, 'jarvis-face');
    this.proc = spawn(path.join(d, 'venv', 'bin', 'python'), [path.join(d, 'track.py')], { env: { ...process.env, RTSP_URL: rtspUrl(c, false) }, stdio: ['ignore', 'pipe', 'ignore'] });
    this.emit('status', 'watching');
    let buf = '';
    this.proc.stdout.on('data', d2 => { buf += d2; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { this.frame(JSON.parse(line)); } catch (_) { /* skip */ } } });
    this.proc.on('close', () => { this.proc = null; this.emit('status', 'stopped'); if (this.wanted) setTimeout(() => { if (this.wanted) this.start(); }, 10000).unref(); });
  }
  stop() { this.wanted = false; if (this.proc) { try { this.proc.kill('SIGTERM'); } catch (_) { /* gone */ } } }
  async frame(m) {
    const face = (m.faces || []).filter(x => x.s >= 0.75).sort((a, b) => b.w - a.w)[0];
    const body = (m.people || []).filter(x => x.s >= 0.55).sort((a, b) => b.w * b.h - a.w * a.h)[0];
    const f = face || body; // eye contact when the face is visible, otherwise the person's head area
    const had = this.face; this.face = !!f; if (f) this.lastFaceAt = Date.now();
    if (had !== this.face) this.emit('face', this.face);
    if (!f || this.paused || this.moving || gestureBusy) return;
    const now = Date.now();
    if (now - this.lastMoveAt < 2400 || now - lastGestureAt < 2500) return; // let the last move show up in the picture first
    // safety: judge the last move. Error grew = wrong direction (flip it). Error barely changed = the camera is at its limit
    // (rest that axis for a minute so the motor never strains against the end stop).
    if (this.last && now - this.lastMoveAt < 8000) {
      for (const k of ['x', 'y']) {
        const before = this.last['e' + k], after = k === 'x' ? f.cx : f.cy;
        if (!this.last['v' + k]) continue;
        if (Math.abs(after) > Math.abs(before) + 0.03 && Math.sign(after) === Math.sign(before)) { this.flip[k] = -this.flip[k]; this.emit('status', 'flipped ' + k + ' direction'); }
        else if (Math.abs(Math.abs(after) - Math.abs(before)) < 0.015) { this.stuck[k] = (this.stuck[k] || 0) + 1; if (this.stuck[k] >= 2) { this.stuck[k] = 0; this.rest[k] = now + 60000; this.emit('status', k + ' axis at its limit, resting'); } }
        else this.stuck[k] = 0;
      }
      this.last = null;
    }
    const ex = f.cx, ey = f.cy;
    const dx = Math.abs(ex) > 0.12 && now > (this.rest.x || 0), dy = Math.abs(ey) > 0.16 && now > (this.rest.y || 0);
    if (!dx && !dy) { this.streak = 0; return; }
    if (++this.streak > 6) { this.streak = 0; this.rest.x = this.rest.y = now + 60000; this.emit('status', 'too many nudges in a row, resting a minute'); return; }
    const vx = dx ? this.flip.x * Math.sign(ex) * 0.5 : 0, vy = dy ? this.flip.y * -Math.sign(ey) * 0.45 : 0;
    const ms = Math.round(Math.min(480, 200 + Math.max(Math.abs(ex), Math.abs(ey)) * 600));
    this.moving = true;
    try { await ptMove(vx, vy, ms); this.moves++; this.last = { ex, ey, vx, vy }; this.emit('move', { ex, ey, vx, vy, ms, by: face ? 'face' : 'body' }); } catch (e) { this.emit('status', 'move failed: ' + e.message); }
    finally { this.moving = false; this.lastMoveAt = Date.now(); }
  }
}
async function ptMove(x, y, ms) {
  const c = creds(); if (!c) throw new Error('the camera is not set up');
  const tok = await profile(c);
  await soap(c, '/onvif/service', `<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><Velocity><PanTilt x="${x}" y="${y}" xmlns="http://www.onvif.org/ver10/schema"/></Velocity></ContinuousMove>`);
  await wait(ms);
  await soap(c, '/onvif/service', `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${tok}</ProfileToken><PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>`);
}

// p206: a short low-res clip for the eyes-and-ears model (1 fps, 480 wide, h264 in fragmented mp4; camera audio only if asked)
function clip(sec, withAudio) {
  return new Promise((resolve, reject) => {
    const c = creds(); if (!c) return reject(new Error('the camera is not set up'));
    const p = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', rtspUrl(c, false), '-t', String(sec || 10), '-vf', 'fps=1,scale=480:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32',
      ...(withAudio ? ['-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '24k'] : ['-an']), '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const bufs = []; let err = ''; const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, (Number(sec) || 10) * 1000 + 15000);
    p.stdout.on('data', d => bufs.push(d)); p.stderr.on('data', d => { err += d; });
    p.on('close', () => { clearTimeout(t); const b = Buffer.concat(bufs); if (b.length > 2000) resolve(b); else reject(new Error('no clip: ' + redact(err).slice(0, 120))); });
  });
}
module.exports = { clip, configured, snapshot, mjpeg, latestFrame, turn, CameraEvents, viewerCount, gesture, GESTURE_NAMES, FaceTracker };
