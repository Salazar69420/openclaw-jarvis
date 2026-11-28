'use strict';
// device.js: the laptop's own hardware for Jarvis, all without root.
// Screen brightness (logind SetBrightness on the seat session), keyboard light (sysfs), media (MPRIS over the user bus),
// Wi-Fi + internet health, devices on the home network, battery/thermals, desktop notifications, clipboard,
// screenshots, the built-in webcam, and Bluetooth (needs bluetooth.service running; enabling it needs root once).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const UID = os.userInfo().uid;
const ENV = { ...process.env, DISPLAY: ':0', XAUTHORITY: path.join(os.homedir(), '.Xauthority'),
  DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${UID}/bus`, XDG_RUNTIME_DIR: `/run/user/${UID}`, PATH: (process.env.PATH || '') + ':/usr/sbin:/sbin' };
const run = (cmd, args, ms, input) => new Promise(res => {
  const p = execFile(cmd, args, { timeout: ms || 8000, env: ENV, maxBuffer: 8e6, encoding: 'buffer' }, (e, out, err) => res({ ok: !e, out: out ? out.toString() : '', err: err ? err.toString() : '', buf: out }));
  if (input !== undefined) { p.stdin.end(input); }
});
const readNum = f => { try { return parseFloat(fs.readFileSync(f, 'utf8')); } catch (_) { return NaN; } };
const firstDir = d => { try { return fs.readdirSync(d)[0] || ''; } catch (_) { return ''; } };

// ---------- screen brightness ----------
const BL = firstDir('/sys/class/backlight');
async function seatSession() {
  const r = await run('busctl', ['get-property', 'org.freedesktop.login1', `/org/freedesktop/login1/user/_${UID}`, 'org.freedesktop.login1.User', 'Display']);
  const m = r.out.match(/"(\/org\/freedesktop\/login1\/session\/[^"]+)"/); return m ? m[1] : null;
}
function getBrightness() { if (!BL) return null; const v = readNum(`/sys/class/backlight/${BL}/brightness`), mx = readNum(`/sys/class/backlight/${BL}/max_brightness`); return mx > 0 ? Math.round(100 * v / mx) : null; }
async function setBrightness(pct) {
  if (!BL) throw new Error('no backlight on this machine');
  const mx = readNum(`/sys/class/backlight/${BL}/max_brightness`), p = Math.max(5, Math.min(100, Math.round(Number(pct)))); // never fully black
  const s = await seatSession(); if (!s) throw new Error('no graphical session to adjust');
  const r = await run('busctl', ['call', 'org.freedesktop.login1', s, 'org.freedesktop.login1.Session', 'SetBrightness', 'ssu', 'backlight', BL, String(Math.round(mx * p / 100))]);
  if (!r.ok) throw new Error('brightness change refused'); return p;
}

// ---------- keyboard backlight ----------
const KBD = (() => { try { return fs.readdirSync('/sys/class/leds').find(n => /kbd_backlight/.test(n)) || ''; } catch (_) { return ''; } })();
function getKbd() { if (!KBD) return null; return { level: readNum(`/sys/class/leds/${KBD}/brightness`), max: readNum(`/sys/class/leds/${KBD}/max_brightness`) }; }
function setKbd(level) {
  if (!KBD) throw new Error('no keyboard backlight'); const mx = readNum(`/sys/class/leds/${KBD}/max_brightness`) || 3;
  const l = Math.max(0, Math.min(mx, Math.round(Number(level)))); fs.writeFileSync(`/sys/class/leds/${KBD}/brightness`, String(l)); return l;
}

// ---------- media (MPRIS) ----------
async function mprisPlayers() {
  const r = await run('busctl', ['--user', 'list', '--no-legend']);
  return r.out.split('\n').map(l => l.split(/\s+/)[0]).filter(n => /^org\.mpris\.MediaPlayer2\./.test(n) && !/mpris-proxy/.test(n));
}
async function mprisProp(name, prop) {
  const r = await run('busctl', ['--user', '--json=short', 'get-property', name, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', prop]);
  try { return JSON.parse(r.out).data; } catch (_) { return null; }
}
async function mediaStatus() {
  const out = [];
  for (const n of await mprisPlayers()) {
    const st = await mprisProp(n, 'PlaybackStatus'), md = await mprisProp(n, 'Metadata') || {};
    const t = md['xesam:title'] && md['xesam:title'].data, a = md['xesam:artist'] && md['xesam:artist'].data;
    out.push({ name: n, app: n.replace('org.mpris.MediaPlayer2.', '').replace(/\.instance\d+$/, ''), status: st || 'Unknown', title: t || '', artist: Array.isArray(a) ? a.join(', ') : (a || '') });
  }
  return out;
}
async function mediaControl(action) {
  const map = { play: 'Play', pause: 'Pause', toggle: 'PlayPause', next: 'Next', previous: 'Previous', stop: 'Stop' };
  const m = map[String(action || '').toLowerCase()]; if (!m) throw new Error('action must be play, pause, toggle, next, previous or stop');
  const players = await mediaStatus(); if (!players.length) return 'Nothing is playing on the laptop.';
  const p = players.find(x => x.status === 'Playing') || players[0];
  const r = await run('busctl', ['--user', 'call', p.name, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', m]);
  return r.ok ? `${m === 'PlayPause' ? 'Toggled' : m + 'd'} ${p.title ? '"' + p.title + '"' : p.app}.`.replace('Played', 'Playing').replace('Paused', 'Paused') : 'That player refused.';
}

// ---------- Wi-Fi, internet, home network ----------
async function wifi() {
  const r = await run('nmcli', ['-t', '-e', 'yes', '-f', 'ACTIVE,SSID,SIGNAL,CHAN,RATE', 'dev', 'wifi', 'list', '--rescan', 'no']);
  const line = r.out.split('\n').find(l => l.startsWith('yes:')); if (!line) return { connected: false };
  const f = line.split(/(?<!\\):/).map(x => x.replace(/\\:/g, ':'));
  return { connected: true, ssid: f[1], signal: +f[2], channel: f[3], rate: f[4] };
}
async function pingAvg(host) { const r = await run('ping', ['-c', '3', '-q', '-W', '2', host], 9000); const m = r.out.match(/= [\d.]+\/([\d.]+)\//); const loss = (r.out.match(/(\d+)% packet loss/) || [])[1]; return { ms: m ? +(+m[1]).toFixed(1) : null, loss: loss !== undefined ? +loss : 100 }; }
async function gateway() { const r = await run('ip', ['-4', 'route', 'show', 'default']); return (r.out.match(/via ([\d.]+)/) || [])[1] || ''; }
async function internetCheck(speed) {
  const gw = await gateway();
  const [g, i, w] = await Promise.all([gw ? pingAvg(gw) : Promise.resolve({ ms: null, loss: 100 }), pingAvg('1.1.1.1'), wifi()]);
  let dns = false; try { await require('dns').promises.lookup('www.google.com'); dns = true; } catch (_) { dns = false; }
  const res = { wifi: w, router: g, internet: i, dns };
  if (speed) { // ~25 MB download from Cloudflare's speed test endpoint
    const t0 = Date.now(); let bytes = 0;
    try { const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 20000); const r = await fetch('https://speed.cloudflare.com/__down?bytes=25000000', { signal: ac.signal }); const rd = r.body.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; bytes += value.length; } clearTimeout(to); } catch (_) { /* partial */ }
    const s = (Date.now() - t0) / 1000; res.downMbps = s > 0 ? +(bytes * 8 / s / 1e6).toFixed(0) : null;
  }
  return res;
}
let OUI = null;
function vendor(mac) {
  const first = parseInt(mac.slice(0, 2), 16); if (first & 2) return 'private address (likely a phone or tablet)';
  if (!OUI) { OUI = new Map(); try { for (const l of fs.readFileSync('/usr/share/nmap/nmap-mac-prefixes', 'utf8').split('\n')) { const m = l.match(/^([0-9A-F]{6})\s+(.+)$/); if (m) OUI.set(m[1], m[2]); } } catch (_) { /* no db */ } }
  return OUI.get(mac.replace(/:/g, '').slice(0, 6).toUpperCase()) || '';
}
async function lanDevices(known) {
  const gw = await gateway(); const prefix = gw ? gw.split('.').slice(0, 3).join('.') : '192.168.1';
  await run('fping', ['-a', '-q', '-g', '-r', '0', '-t', '150', `${prefix}.0/24`], 15000); // wakes the neighbour table; fine if it isn't allowed
  const n = await run('ip', ['-4', 'neigh', 'show']);
  const self = Object.values(os.networkInterfaces()).flat().filter(Boolean).map(x => x.address);
  const out = [];
  for (const l of n.out.split('\n')) {
    const m = l.match(/^([\d.]+) dev (\S+) lladdr ([0-9a-f:]{17}) (\S+)/); if (!m || !m[1].startsWith(prefix + '.') || /FAILED|INCOMPLETE/.test(m[4])) continue;
    out.push({ ip: m[1], mac: m[3], state: m[4], label: (known && known[m[1]]) || (m[1] === gw ? 'Router' : ''), vendor: vendor(m[3]) });
  }
  out.push({ ip: self.find(a => a.startsWith(prefix + '.')) || '', mac: '', state: 'SELF', label: 'This laptop (Jarvis)', vendor: '' });
  return out.sort((a, b) => +a.ip.split('.')[3] - +b.ip.split('.')[3]);
}

// ---------- battery, thermals ----------
function power() {
  const out = { battery: null, health: null, ac: null, cpuTemp: null, gpuTemp: null, fans: [], lid: '' };
  try { const b = fs.readdirSync('/sys/class/power_supply').find(n => n.startsWith('BAT'));
    if (b) { const d = `/sys/class/power_supply/${b}`; out.battery = readNum(`${d}/capacity`); out.status = fs.readFileSync(`${d}/status`, 'utf8').trim();
      const full = readNum(`${d}/energy_full`) || readNum(`${d}/charge_full`), design = readNum(`${d}/energy_full_design`) || readNum(`${d}/charge_full_design`);
      if (full > 0 && design > 0) out.health = Math.round(100 * full / design); } } catch (_) { /* none */ }
  try { for (const n of fs.readdirSync('/sys/class/power_supply')) if (/^(AC|ADP|ACAD)/.test(n)) out.ac = readNum(`/sys/class/power_supply/${n}/online`) === 1; } catch (_) { /* none */ }
  try { for (const h of fs.readdirSync('/sys/class/hwmon')) { const nm = fs.readFileSync(`/sys/class/hwmon/${h}/name`, 'utf8').trim(); const d = `/sys/class/hwmon/${h}`;
      if (nm === 'k10temp') out.cpuTemp = Math.round(readNum(`${d}/temp1_input`) / 1000);
      if (nm === 'amdgpu' && out.gpuTemp === null) out.gpuTemp = Math.round(readNum(`${d}/temp1_input`) / 1000);
      for (const f of fs.readdirSync(d)) if (/^fan\d+_input$/.test(f)) { const v = readNum(`${d}/${f}`); if (v >= 0) out.fans.push(Math.round(v)); } } } catch (_) { /* none */ }
  try { out.lid = (fs.readFileSync(fs.readdirSync('/proc/acpi/button/lid').map(x => `/proc/acpi/button/lid/${x}/state`)[0], 'utf8').match(/(open|closed)/) || [])[1] || ''; } catch (_) { /* none */ }
  return out;
}

// ---------- desktop ----------
async function notify(title, body) { const r = await run('notify-send', ['-a', 'Jarvis', String(title || 'Jarvis').slice(0, 80), String(body || '').slice(0, 400)]); return r.ok; }
async function clipboardGet() { const r = await run('xclip', ['-selection', 'clipboard', '-o'], 4000); return r.ok ? r.out.slice(0, 4000) : ''; }
async function clipboardSet(text) { const r = await run('xclip', ['-selection', 'clipboard', '-i'], 4000, String(text).slice(0, 20000)); return r.ok; }
async function screenshot() { // laptop screen as a JPEG data URL
  const r = await run('import', ['-window', 'root', '-resize', '1280x', '-quality', '75', 'jpg:-'], 15000);
  if (!r.ok || !r.buf || r.buf.length < 1000) throw new Error('screenshot failed'); return 'data:image/jpeg;base64,' + r.buf.toString('base64');
}
async function webcamShot() { // built-in laptop webcam (/dev/video0); its light turns on for about a second
  const r = await run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'v4l2', '-video_size', '1280x720', '-i', '/dev/video0', '-vf', "select=gte(n\\,10)", '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], 15000);
  if (!r.ok || !r.buf || r.buf.length < 1000) throw new Error('the laptop webcam did not return a picture'); return 'data:image/jpeg;base64,' + r.buf.toString('base64');
}

// ---------- Bluetooth (works once bluetooth.service is enabled) ----------
async function bluetooth(action, nameOrMac) {
  const show = await run('bluetoothctl', ['show'], 5000);
  if (!/Controller/.test(show.out)) return { ok: false, text: 'Bluetooth is switched off at the system level. Run enable-bluetooth.cmd on the PC once (it needs the laptop password), then I can use it.' };
  const powered = /Powered: yes/.test(show.out);
  const devs = (await run('bluetoothctl', ['devices', 'Paired'], 5000)).out.split('\n').map(l => l.match(/^Device ([0-9A-F:]{17}) (.+)$/)).filter(Boolean).map(m => ({ mac: m[1], name: m[2] }));
  for (const d of devs) d.connected = /Connected: yes/.test((await run('bluetoothctl', ['info', d.mac], 5000)).out);
  const a = String(action || 'list').toLowerCase();
  if (a === 'list') return { ok: true, powered, devices: devs, text: `Bluetooth ${powered ? 'on' : 'off'}. Paired: ${devs.map(d => d.name + (d.connected ? ' (connected)' : '')).join(', ') || 'none'}.` };
  if (a === 'on' || a === 'off') { const r = await run('bluetoothctl', ['power', a], 8000); return { ok: r.ok, text: r.ok ? `Bluetooth ${a}.` : 'Could not change Bluetooth power.' }; }
  if (a === 'pair') { // p181: first-time pairing (headphones in pairing mode), then trust and connect
    const q0 = String(nameOrMac || '').toLowerCase(); if (!q0) return { ok: false, text: 'Say which device to pair, by name.' };
    if (!powered) await run('bluetoothctl', ['power', 'on'], 8000);
    await run('bluetoothctl', ['--timeout', '20', 'scan', 'on'], 26000);
    const all = (await run('bluetoothctl', ['devices'], 5000)).out.split('\n').map(l => l.match(/^Device ([0-9A-F:]{17}) (.+)$/)).filter(Boolean).map(m => ({ mac: m[1], name: m[2] }));
    const words = q0.split(/\s+/).filter(w => w.length > 2), hit = all.find(x => x.mac.toLowerCase() === q0 || words.every(w => x.name.toLowerCase().includes(w))) || all.find(x => words.some(w => x.name.toLowerCase().includes(w)));
    if (!hit) return { ok: false, text: `I could not find "${nameOrMac}" nearby. Put it in pairing mode (usually hold the button on the case until the light flashes) and ask me again.` };
    const pr = await run('bluetoothctl', ['--agent', 'NoInputNoOutput', 'pair', hit.mac], 25000); await run('bluetoothctl', ['trust', hit.mac], 8000);
    const cn = await run('bluetoothctl', ['connect', hit.mac], 20000);
    return { ok: /successful/i.test(cn.out), text: /successful/i.test(cn.out) ? `Paired and connected to ${hit.name}.` : `Found ${hit.name} but pairing did not finish (${(pr.out + cn.out).split('\n').filter(Boolean).slice(-1)[0] || 'no answer'}). Make sure it is in pairing mode and try again.` };
  }
  const q = String(nameOrMac || '').toLowerCase(); const d = devs.find(x => x.mac.toLowerCase() === q || x.name.toLowerCase().includes(q));
  if (!d) return { ok: false, text: 'No paired device by that name. Pair it once in the laptop’s Bluetooth settings first.' };
  if (!powered) await run('bluetoothctl', ['power', 'on'], 8000);
  if (a === 'connect' || a === 'disconnect') { const r = await run('bluetoothctl', [a, d.mac], 20000); return { ok: /successful|Successful/.test(r.out), text: /successful/i.test(r.out) ? `${a === 'connect' ? 'Connected to' : 'Disconnected'} ${d.name}.` : `Couldn't ${a} ${d.name}.` }; }
  return { ok: false, text: 'Use list, on, off, pair, connect or disconnect.' };
}

async function snapshotState() {
  const [w, media] = await Promise.all([wifi().catch(() => ({})), mediaStatus().catch(() => [])]);
  const k = getKbd();
  return { brightness: getBrightness(), kbd: k ? k.level : null, kbdMax: k ? k.max : null, wifi: w, media: media.find(m => m.status === 'Playing') || media[0] || null, power: power() };
}

module.exports = { getBrightness, setBrightness, getKbd, setKbd, mediaStatus, mediaControl, wifi, internetCheck, lanDevices, power,
  notify, clipboardGet, clipboardSet, screenshot, webcamShot, bluetooth, snapshotState };
