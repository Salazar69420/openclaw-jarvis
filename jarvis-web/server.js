'use strict';
// jarvis-web v3: voice + screen front-end for OpenClaw.
// Mic -> Whisper large-v3-turbo (OpenRouter; local Whisper fallback) -> OpenClaw (streaming chat-completions API,
// with client tools for the laptop screen) -> Gemini TTS (OpenRouter; local Piper fallback), spoken while the reply streams.
// Listens on 127.0.0.1 only. Auth: token link or one-time pairing code -> HttpOnly cookie.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const S = require('./speech.js');
const CAM = require('./camera.js');
const DEV = require('./device.js');
const WAKE = require('./wake.js');
const SH = require('./sheets.js');
const LIVE = require('./live.js');
const BOOT_AT = Date.now();
const dgram = require('dgram');

const PORT = parseInt(process.env.JW_PORT || '8787', 10);
const HOST = '127.0.0.1';
// Your own settings live in .env next to this file (copy .env.example). Environment variables win over .env.
const CFG = (() => { const o = {}; try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(l); if (m) o[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch (_) { /* no .env yet */ } return o; })();
const cfg = (k, d) => process.env[k] || CFG[k] || d;
const OWNER = cfg('OWNER_NAME', 'the owner'); // what Jarvis calls you
const PUBLIC_URL = cfg('JW_PUBLIC_URL', 'http://127.0.0.1:' + PORT).replace(/\/+$/, ''); // how your phone reaches Jarvis (Tailscale serve URL)
function ownerGoals() { // your goals, from GOALS.md in the OpenClaw workspace (one "- " line each)
  try { const t = fs.readFileSync(path.join(os.homedir(), '.openclaw', 'workspace', 'GOALS.md'), 'utf8').split('\n').filter(l => /^\s*[-*] /.test(l)).map(l => l.replace(/^\s*[-*] /, '').trim()).filter(Boolean).slice(0, 8); if (t.length) return t.join('; ') + '.'; } catch (_) { /* not written yet */ }
  return 'not written down yet (they go in GOALS.md in the workspace).';
}
const GATEWAY = process.env.JW_GATEWAY || 'http://127.0.0.1:18789';
const OPENCLAW = process.env.OPENCLAW_BIN || 'openclaw';
// Always DeepSeek V4.1 Flash (owner's choice, 2026-11-14); the Brain setting picks the reasoning effort instead.
const FLASH = 'deepseek/deepseek-flash';
const MODELS = { auto: FLASH, quick: FLASH, deep: FLASH, fast: FLASH, smart: FLASH }; // fast/smart: old clients
// DeepSeek V4 thinking levels as OpenClaw maps them: off; low/medium/high -> high; xhigh/max -> max
const SHORT_TASK_RE = /\b(text|texts|send|call|email|remind|reminder|alarm|timer|schedule|book|forward|share|delete|cancel|sheet|spreadsheet|tracker|file|make|create|build)\b/; /* R1-02: short asks that still think */
function thinkLevel(text, mode) {
  if (mode === 'deep' || mode === 'smart') return 'max';
  if (mode === 'quick') return 'off';
  const t = String(text || '').toLowerCase();
  if (/\b(think (hard|harder|deeply|carefully|it through)|take your time|in depth|deep dive|really think)\b/.test(t)) return 'max';
  const words = t.split(/\s+/).filter(Boolean).length;
  if (/^(why|wtf|what) (the fuck |tf )?(did|do|are|is) (you|u)\b/.test(t)) return 'off'; /* R1-02: frustration gets an answer now, not a think */
  if (words <= 15 && /\b(weather|forecast|temperature|wear|jacket|coat|umbrella|cold|rain|snow)\b/.test(t) && !SHORT_TASK_RE.test(t)) return 'off'; /* R1-02: what to wear is a lookup, not a decision */
  if (words > 40 || /\b(why|explain|plan|compare|analy[sz]e|debug|fix|code|script|program|write|draft|research|calculate|math|step[- ]by[- ]step|pros and cons|trade-?offs?|strategy|design|summari[sz]e|review|figure out|solve|recommend|decide|should i)\b/.test(t)) return 'high';
  if (words <= 4 && /^(thanks|thank you|cheers|ok|okay|cool|nice|great|perfect|yes|no|yeah|yep|nope|sure|good ?night|morning|hi|hello|hey|stop|never mind)\b/.test(t)) return 'off'; // tiny acknowledgements stay instant
  if (words <= 15) return SHORT_TASK_RE.test(t) ? 'low' : 'off'; /* R1-02 */ // p164: small talk answers in a couple of seconds; tasks and real questions above stay 'high'
  return 'high'; // the owner: accuracy over speed (2026-11-21)
}
const STT_MODEL = 'openai/whisper-large-v3-turbo';
const TTS_MODEL = 'google/gemini-3.8-flash-lite-tts';
const MAX_REC_SECONDS = 60;
const MAX_TEXT = 2000;
const MAX_SPOKEN_CHARS = 1400;

const dir = __dirname;
const TOKEN_FILE = path.join(dir, '.token');
const SESSION_FILE = path.join(dir, '.session');
const ENV_FILE = path.join(dir, '.env');
const OC_ENV = path.join(os.homedir(), '.openclaw', '.env');

function loadToken() {
  try { const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); if (t.length >= 32) return t; } catch (_) { /* create */ }
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
const COOKIE_VALUE = crypto.createHash('sha256').update('jw-cookie:' + TOKEN).digest('hex');
// Lax (not Strict): iOS drops Strict cookies after opening from the camera/another app. Every cookie-gated action is on
// the WebSocket, which also requires a same-origin Origin header, so Lax adds no cross-site exposure here.
const COOKIE = `jw=${COOKIE_VALUE}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`;

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function getCookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function authed(req) { return safeEq(getCookie(req, 'jw'), COOKIE_VALUE); }
function envFrom(file, name) {
  try { for (const l of fs.readFileSync(file, 'utf8').split('\n')) { const m = l.match(new RegExp('^' + name + '=(.+)$')); if (m) return m[1].trim().replace(/^["']|["']$/g, ''); } } catch (_) { /* none */ }
  return '';
}
const orKey = () => envFrom(ENV_FILE, 'OPENROUTER_API_KEY');
const gwToken = () => envFrom(OC_ENV, 'OPENCLAW_GATEWAY_TOKEN');

let sessionN = 1;
try { sessionN = parseInt(fs.readFileSync(SESSION_FILE, 'utf8'), 10) || 1; } catch (_) { /* default */ }
const sessionId = () => 'jarvis-web-' + sessionN;

// ---- pages ----
const INDEX = fs.readFileSync(path.join(dir, 'index.html'));
const SW = fs.readFileSync(path.join(dir, 'sw.js'));
const HUD = fs.readFileSync(path.join(dir, 'hud.html'));
let MIND = null; try { MIND = fs.readFileSync(path.join(dir, 'mind.html')); } catch (_) { /* not installed */ }
let APP = null; try { APP = fs.readFileSync(path.join(dir, 'app.html')); } catch (_) { /* not installed */ } // p174: the new phone app
const BUILD = crypto.createHash('sha256').update(HUD).update(INDEX).update(fs.readFileSync(__filename)).digest('hex').slice(0, 12);
const SEC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob: https:; connect-src 'self' ws: wss:; media-src 'self' data: blob:; worker-src 'self' blob:; manifest-src 'self'; frame-src 'self' https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const APP_HEAD = '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover"><meta name="theme-color" content="#05070b"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="Jarvis">';
const PAIR_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Jarvis</title>${APP_HEAD}
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%;margin:0}
body{background:radial-gradient(700px 500px at 50% 30%,rgba(94,220,255,.14),transparent 60%),linear-gradient(180deg,#0b111b,#05070b);color:#f3f6fa;
  font:16px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;
  padding:calc(env(safe-area-inset-top) + 24px) 24px calc(env(safe-area-inset-bottom) + 24px);-webkit-font-smoothing:antialiased;user-select:none;-webkit-user-select:none}
main{width:100%;max-width:380px;text-align:center;animation:in .7s cubic-bezier(.16,1,.3,1) both}
@keyframes in{from{opacity:0;transform:translateY(14px)}}
.ic{width:84px;height:84px;border-radius:20px;box-shadow:0 14px 40px rgba(94,220,255,.28)}
h1{font-size:28px;font-weight:700;letter-spacing:-.02em;margin:18px 0 6px}
p{color:rgba(243,246,250,.6);margin:0 0 26px;font-size:15px}
.boxes{display:flex;gap:8px;justify-content:center;margin-bottom:16px}
.boxes span{width:46px;height:58px;border-radius:14px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);display:flex;align-items:center;justify-content:center;
  font:600 26px ui-monospace,"SF Mono",Menlo,monospace;transition:border-color .2s,transform .3s cubic-bezier(.34,1.45,.64,1)}
.boxes span.on{border-color:#5edcff;transform:translateY(-2px)}
#c{position:absolute;opacity:0;pointer-events:none}
button{width:100%;height:52px;border:0;border-radius:16px;background:#5edcff;color:#03111a;font:600 17px inherit;font-family:inherit;transition:transform .15s,opacity .2s}
button:active{transform:scale(.97)} button:disabled{opacity:.4}
#m{min-height:1.4em;margin-top:12px;color:#ff8a97;font-size:14px}
.how{margin-top:22px;font-size:13px;color:rgba(243,246,250,.42)}
.shake{animation:shake .4s}@keyframes shake{25%{transform:translateX(-8px)}75%{transform:translateX(8px)}}
</style></head>
<body><main>
<img class="ic" src="/apple-touch-icon.png" alt="">
<h1>Welcome to Jarvis</h1>
<p>Enter the 6-digit code from a device that's already signed in.</p>
<form id="f" autocomplete="off"><label class="boxes" id="bx" for="c"><span></span><span></span><span></span><span></span><span></span><span></span></label>
<input id="c" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" aria-label="Pairing code">
<button id="go" disabled>Continue</button></form>
<div id="m"></div>
<div class="how">Get a code on the laptop or your PC: Settings → Pair another device.</div>
</main>
<script>
const c=document.getElementById('c'),bx=[...document.querySelectorAll('.boxes span')],go=document.getElementById('go'),m=document.getElementById('m');
const draw=()=>{const v=c.value.replace(/\\D/g,'').slice(0,6);c.value=v;bx.forEach((b,i)=>{b.textContent=v[i]||'';b.classList.toggle('on',i===v.length)});go.disabled=v.length!==6;};
c.addEventListener('input',()=>{draw();if(c.value.length===6)submit();});document.getElementById('bx').addEventListener('click',()=>c.focus());setTimeout(()=>c.focus(),300);draw();
async function submit(){go.disabled=true;m.textContent='';
  try{const r=await fetch('/pair?code='+c.value,{credentials:'same-origin'});
    if(r.ok){location.replace('/?app=1');return;}
    m.textContent=r.status===429?'Too many tries. Wait 10 minutes.':'That code is wrong or expired.';}catch(_){m.textContent='Could not reach Jarvis.';}
  document.querySelector('main').classList.remove('shake');void document.body.offsetWidth;document.querySelector('main').classList.add('shake');c.value='';draw();c.focus();}
document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();if(c.value.length===6)submit();});
</script></body></html>`;

// ---- app icon (drawn here, no image files needed) ----
const CRC_T = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(b) { let c = 0xffffffff; for (const x of b) c = CRC_T[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); }
function iconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size), c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c) / (size / 2);
      let r = 3, g = 7, b = 13;
      const glow = Math.exp(-((d / 0.30) ** 2));
      const ring = Math.max(0, 1 - Math.abs(d - 0.66) / 0.035) + 0.55 * Math.max(0, 1 - Math.abs(d - 0.50) / 0.02);
      const core = d < 0.17 ? 1 : 0;
      const a = Math.min(1, glow * 0.85 + ring);
      r += (94 - r) * a; g += (220 - g) * a; b += (255 - b) * a;
      if (core) { const w = 1 - d / 0.17; r += (255 - r) * w; g += (255 - g) * w; b += (255 - b) * w; }
      const o = y * (size * 4 + 1) + 1 + x * 4; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
const ICONS = { '/icon-192.png': iconPng(192), '/icon-512.png': iconPng(512), '/apple-touch-icon.png': iconPng(180) };
const MANIFEST = JSON.stringify({
  id: '/', name: 'Jarvis', short_name: 'Jarvis', description: 'Your personal assistant', start_url: '/?app=1', scope: '/', display: 'standalone', display_override: ['standalone'], orientation: 'portrait',
  background_color: '#05070b', theme_color: '#05070b',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
});

// ---- install codes: one-time, 24 h, only ever handed to an already signed-in browser (inside its manifest) ----
let installCode = null;
function currentInstallCode() { if (!installCode || installCode.exp < Date.now()) installCode = { code: crypto.randomBytes(12).toString('base64url'), exp: Date.now() + 24 * 3600e3 }; return installCode.code; }
function useInstallCode(c) { if (installCode && installCode.exp > Date.now() && safeEq(String(c), installCode.code)) { installCode = null; return true; } return false; }

// ---- pairing codes (one-time, 10 minutes) ----
const pairCodes = new Map();
let pairFails = [];
function newPairCode() {
  const now = Date.now();
  for (const [k, v] of pairCodes) if (v < now) pairCodes.delete(k);
  let code; do { code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); } while (pairCodes.has(code));
  pairCodes.set(code, now + 10 * 60e3);
  return code;
}
function tryPair(code) {
  const now = Date.now();
  pairFails = pairFails.filter(t => now - t < 10 * 60e3);
  if (pairFails.length >= 10) return 'locked';
  const exp = pairCodes.get(code);
  if (exp && exp > now) { pairCodes.delete(code); return 'ok'; }
  pairFails.push(now); return 'bad';
}
function qrSvg(text) {
  return new Promise(res => execFile('qrencode', ['-t', 'SVG', '-m', '1', '-l', 'M', '-o', '-', text], { timeout: 5000 }, (e, out) => res(e ? '' : String(out).replace(/<\?xml[^>]*>/, '').replace(/<!DOCTYPE[^>]*>/i, ''))));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/internal/')) { handleInternal(req, res, u); return; }
  if (req.method === 'GET' && u.pathname === '/api/sheet') { serveSheet(req, res, u); return; }
  if (req.method === 'POST' && u.pathname === '/api/upload') { handleUpload(req, res, u); return; }
  if (req.method === 'POST' && u.pathname === '/api/share') { handleShare(req, res, u); return; }
  if (req.method === 'POST' && u.pathname === '/api/ask') { handleAsk(req, res, u); return; }
  if (u.pathname === '/api/claude-page') { const t = String(u.searchParams.get('t') || ''); let html = null; // p151: Claude's visual checkpoint pages
    if (/^[0-9a-f]{32}$/.test(t)) { try { html = fs.readFileSync(path.join(PAGES_DIR, t + '.html')); } catch (_) { /* gone */ } }
    if (!html) { res.writeHead(404, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('This page has expired.'); return; }
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }).end(html); return; }
  if (u.pathname === '/api/ask-card') { const c = askCards.get(String(u.searchParams.get('t') || '')); if (!c) { res.writeHead(404, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('This answer card has expired.'); return; }
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8' }).end(c.html); return; }
  if (u.pathname === '/api/ask-audio') { const a = askAudio.get(String(u.searchParams.get('t') || '')); if (!a) { res.writeHead(404, SEC_HEADERS).end(); return; } askAudio.delete(String(u.searchParams.get('t')));
    Promise.resolve(a.wav || a.p).then(w => { if (!w) throw new Error('no audio'); res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' }).end(w); }).catch(() => { res.writeHead(404, SEC_HEADERS).end(); }); return; }
  if (req.method !== 'GET') { res.writeHead(405, SEC_HEADERS).end(); return; }
  if (u.pathname === '/api/status-line') { /* Q-B: same key and lockout as the ask hook; read only */ const now = Date.now(); if (now - askFails.since > 10 * 60e3) { askFails.n = 0; askFails.since = now; }
    const hd = { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
    if (askFails.n >= 10) { res.writeHead(429, hd).end('Too many tries'); return; }
    if (!safeEq(String(u.searchParams.get('key') || ''), ASK_KEY)) { askFails.n++; res.writeHead(403, hd).end('Wrong key'); return; }
    let line = ''; try { line = statusLine(); } catch (e) { line = 'Status is not ready yet.'; } console.log('status line: read (' + line.length + 'ch)'); res.writeHead(200, hd).end(line); return; }
  if (u.pathname === '/oauth/google') { /* p197: Google sends him back here after he allows Jarvis */ const hd = { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
    const st = String(u.searchParams.get('state') || ''), code = String(u.searchParams.get('code') || ''), page = m => `<!doctype html><meta name=viewport content="width=device-width"><body style="font:18px system-ui;background:#0b0c0b;color:#eef;padding:32px">${m}</body>`;
    if (!gcStates.has(st) || Date.now() - gcStates.get(st) > 15 * 60e3 || !code) { res.writeHead(400, hd).end(page('This sign-in link expired. Ask Claude for a fresh one.')); return; } gcStates.delete(st);
    gcTokenPost({ grant_type: 'authorization_code', code, redirect_uri: GC_REDIRECT }).then(j => { if (!j.refresh_token) throw new Error('Google gave no refresh token'); gcSave({ refresh_token: j.refresh_token, access_token: j.access_token, expires_at: Date.now() + (j.expires_in || 3000) * 1000 }); console.log('calendar: Google Calendar connected');
      res.writeHead(200, hd).end(page('Jarvis is connected to your Google Calendar. You can close this tab.')); }).catch(e => { console.log('calendar: connect failed: ' + e.message); res.writeHead(500, hd).end(page('Connecting failed: ' + String(e.message).replace(/[<>]/g, '') + '. Ask Claude.')); }); return; }
  if (u.pathname === '/api/presence') { const [code, msg] = presenceHook(u); console.log(`presence hook: ${code} ${msg}`); res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(msg); return; }
  if (ICONS[u.pathname]) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }).end(ICONS[u.pathname]); return; }
  if (u.pathname === '/run') {
    const nm = String(u.searchParams.get('s') || '').replace(/[^\w .'&()-]/g, '').trim().slice(0, 60), inp = String(u.searchParams.get('i') || '').slice(0, 200);
    const esc = t => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const link = 'shortcuts://run-shortcut?name=' + encodeURIComponent(nm) + (inp ? '&input=text&text=' + encodeURIComponent(inp) : '');
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jarvis</title>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;background:#0b0d10;color:#e8eaed;font:17px -apple-system,system-ui,sans-serif;padding:16px;box-sizing:border-box;text-align:center}
a.go{display:block;width:100%;max-width:360px;padding:22px;border-radius:18px;background:#e2a23b;color:#111;font-weight:700;font-size:20px;text-decoration:none}a.back{color:#9aa0a6}</style></head>
<body><div>Jarvis wants a word</div><a class="go" id="go" href="${esc(link)}">Talk to Jarvis</a><a class="back" href="/?tab=chat">Not now</a>
<script>setTimeout(function(){location.href=document.getElementById('go').getAttribute('href')},250)</script></body></html>`;
    res.writeHead(nm ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'" }).end(html); return;
  }
  if (u.pathname === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).end(SW); return; }
  if (u.pathname === '/manifest.webmanifest') {
    const man = JSON.parse(MANIFEST);
    if (authed(req)) man.start_url = '/?app=1&install=' + currentInstallCode(); // the Home Screen app opens already signed in
    res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' }).end(JSON.stringify(man)); return;
  }
  if (u.pathname === '/pair') {
    const r = tryPair(String(u.searchParams.get('code') || '').replace(/\D/g, ''));
    if (r === 'ok') { console.log('paired a device'); res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': COOKIE }).end('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><body style="background:#03070d;color:#5edcff;font:14px monospace;padding:24px">Paired. Opening Jarvis…'); }
    else res.writeHead(r === 'locked' ? 429 : 403, { ...SEC_HEADERS, 'Content-Type': 'text/plain' }).end(r === 'locked' ? 'Too many tries' : 'Wrong or expired code');
    return;
  }
  if (u.pathname === '/cam.jpg') {
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    CAM.latestFrame(5000).then(f => { if (f) res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(f); else res.writeHead(503, SEC_HEADERS).end(); })
      .catch(() => res.writeHead(503, SEC_HEADERS).end());
    return;
  }
  if (u.pathname === '/api/win/att') { // a prompt's attachment (thumbnail) or a file Claude sent back
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    const wid = String(u.searchParams.get('id') || ''), i = Number(u.searchParams.get('i')) || 0, cf = composeFiles.get(wid);
    const list = u.searchParams.get('back') === '1' ? (cf && cf.back) : (compose && compose.winId === wid ? compose.attach : cf && cf.attach);
    const it = list && list[i]; const f = it && (it.file || it.path);
    if (!f || !fs.existsSync(f)) { res.writeHead(404, SEC_HEADERS).end(); return; }
    const ext = path.extname(f).slice(1).toLowerCase(), type = /^(png|jpe?g|gif|webp)$/.test(ext) ? WIN_MIME[ext] : '';
    res.writeHead(200, { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(type ? {} : { 'Content-Disposition': `attachment; filename="${String(it.name).replace(/[^\w. -]/g, '_')}"` }) });
    fs.createReadStream(f).pipe(res); return;
  }
  if (u.pathname === '/api/win/file' || u.pathname === '/api/win/data') {
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    const w = wins.find(x => x.id === String(u.searchParams.get('id') || ''));
    if (!w) { res.writeHead(404, SEC_HEADERS).end(); return; }
    if (u.pathname === '/api/win/file') { winServeFile(req, res, w); return; }
    const J = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    winData(w).then(d => res.writeHead(200, J).end(JSON.stringify(d || {}))).catch(e => res.writeHead(200, J).end(JSON.stringify({ error: String(e.message || e).slice(0, 200) })));
    return;
  }
  if (u.pathname.startsWith('/files/')) { serveFile(req, res, u); return; }
  if (u.pathname.startsWith('/sfx/')) {
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    const f = /^\/sfx\/([a-z_]{2,24})\.wav$/.exec(u.pathname), so = f && Object.prototype.hasOwnProperty.call(SFX.sounds, f[1]) ? SFX.sounds[f[1]] : null;
    let b = null; if (so) { try { b = fs.readFileSync(path.join(SFX_DIR, path.basename(String(so.file)))); } catch (_) { b = null; } }
    if (!b) { res.writeHead(404, SEC_HEADERS).end(); return; }
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': b.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }).end(b); return;
  }
  if (u.pathname.startsWith('/look/')) {
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    const f = /^\/look\/([a-z0-9]{8,40})\.jpg$/.exec(u.pathname), p = f && path.join(LOOKS, f[1] + '.jpg');
    if (!p || !fs.existsSync(p)) { res.writeHead(404, SEC_HEADERS).end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }).end(fs.readFileSync(p)); return;
  }
  if (u.pathname === '/cam.mjpg') {
    if (!authed(req)) { res.writeHead(401, SEC_HEADERS).end(); return; }
    CAM.mjpeg(req, res, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); return;
  }
  if (u.pathname !== '/' && u.pathname !== '/classic' && u.pathname !== '/mind') { res.writeHead(404, SEC_HEADERS).end('not found'); return; }
  const tok = u.searchParams.get('token');
  if (tok !== null) {
    if (safeEq(tok, TOKEN)) {
      // 200 + same-origin refresh (not a 303), so the cookie is set before the app page is requested.
      const loc = u.searchParams.has('kiosk') ? '/?kiosk=1' : '/';
      res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': COOKIE })
        .end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="0;url=${loc}"><body style="background:#03070d;color:#5edcff;font:14px monospace;padding:24px">Signing in…`);
    } else res.writeHead(401, { ...SEC_HEADERS, 'Content-Type': 'text/plain' }).end('Unauthorized');
    return;
  }
  const ic = u.searchParams.get('install');
  if (ic !== null && !authed(req) && useInstallCode(ic)) {
    console.log('home screen app signed in with its install code');
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': COOKIE })
      .end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="theme-color" content="#05070b"><meta http-equiv="refresh" content="0;url=/?app=1"><body style="background:#05070b">');
    return;
  }
  if (!authed(req)) {
    console.log(`not signed in: path=${u.pathname} cookie=${getCookie(req, 'jw') ? 'wrong' : 'none'}`);
    res.writeHead(401, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8' }).end(PAIR_PAGE);
    return;
  }
  // sliding renewal: a device that keeps using Jarvis stays signed in
  const viaProxy = !!(req.headers['x-forwarded-for'] || req.headers['tailscale-user-login'] || req.headers['x-forwarded-proto']);
  const localKiosk = u.searchParams.has('kiosk') || (!viaProxy && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(req.headers.host || ''))); // the laptop's own screen keeps the full display
  const useMind = MIND && (u.pathname === '/mind' || (!localKiosk && settings.phoneUi === 'mind' && u.searchParams.get('ui') !== 'classic' && !u.searchParams.has('token'))); // the owner preferred the orb app: Mind only at /mind
  const useApp = APP && (u.pathname === '/app' || (!localKiosk && settings.phoneUi !== 'classic' && settings.phoneUi !== 'mind' && u.searchParams.get('ui') !== 'classic' && !u.searchParams.has('token') && !u.searchParams.has('cam'))); // p174
  res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': COOKIE }).end(u.pathname === '/classic' ? INDEX : useApp ? (() => { try { return fs.readFileSync(path.join(dir, 'app.html')); } catch (_) { return APP; } })() : useMind ? MIND : HUD); /* the app file is read fresh: app updates need no restart */
});

// ---- file import (phone app and HUD): saved to the agent's workspace inbox, read here, attached to the next message ----
// audio/video -> Whisper transcript (+ a few frames), images -> picture for the model, PDF/Office/text -> text.
const INBOX = path.join(os.homedir(), '.openclaw', 'workspace', 'inbox');
const MAX_UPLOAD = 300 * 1024 * 1024, MAX_MEDIA_SEC = 45 * 60, MAX_ATTACH_CH = 30000;
const uploads = new Map(); // id -> { id, name, type, size, file, ts, ready: Promise<{ kind, text, images, note }> }
const safeName = n => (String(n || 'file').normalize('NFKC').replace(/[\/\\\x00-\x1f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').slice(-120) || 'file');
function runBuf(cmd, args, o) {
  return new Promise((res, rej) => execFile(cmd, args, { encoding: 'buffer', maxBuffer: (o && o.max) || 64e6, timeout: (o && o.timeout) || 60000 }, (e, out, err) => {
    if (e) rej(new Error(String(err || e.message).replace(/\s+/g, ' ').trim().slice(0, 160) || e.message)); else res(out);
  }));
}
const xmlText = x => unxml(String(x).replace(/<w:tab\/>/g, '\t').replace(/<\/(w:p|a:p|text:p)>/g, '\n').replace(/<[^>]+>/g, '')).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const fmtSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const fmtDur = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
async function jpegOf(file, args, width) {
  const out = await runBuf('ffmpeg', ['-v', 'error', ...(args || []), '-i', file, '-frames:v', '1', '-vf', `scale='min(${width || 1600},iw)':-2`, '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'], { timeout: 40000, max: 20e6 });
  if (out.length < 500) throw new Error('no picture'); return 'data:image/jpeg;base64,' + out.toString('base64');
}
async function transcribeFile(file, up) {
  const pcm = await runBuf('ffmpeg', ['-v', 'error', '-i', file, '-t', String(MAX_MEDIA_SEC), '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { timeout: 240000, max: MAX_MEDIA_SEC * 32000 + 2e6 }).catch(() => Buffer.alloc(0));
  const n = pcm.length >> 1; if (n < 16000 * 0.5) return '';
  const all = new Float32Array(n); for (let i = 0; i < n; i++) all[i] = pcm.readInt16LE(i * 2) / 32768;
  const CH = 16000 * 90, parts = [];
  for (let i = 0; i < n; i += CH) parts.push(all.subarray(i, Math.min(n, i + CH)));
  const out = new Array(parts.length).fill(''); let next = 0;
  const worker = async () => {
    for (let k; (k = next++) < parts.length;) {
      const p = parts[k]; let sum = 0; for (let i = 0; i < p.length; i += 4) sum += p[i] * p[i];
      if (Math.sqrt(sum / (p.length / 4)) < 0.003) continue; // silence: Whisper would invent words
      try { const r = await transcribeCloud(p, null); out[k] = r.text; if (typeof r.cost === 'number') tally.spend += r.cost; }
      catch (e) { try { out[k] = await S.transcribe(p); } catch (_) { out[k] = '[unclear]'; } }
      up.progress = Math.round(100 * (k + 1) / parts.length);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}
async function readUpload(up) {
  const t = up.type.toLowerCase(), e = path.extname(up.name).toLowerCase(), f = up.file;
  if (/^image\//.test(t) || /^\.(jpe?g|png|webp|gif|bmp|heic|heif|avif|tiff?)$/.test(e)) {
    try { return { kind: 'image', text: '', images: [await jpegOf(f)], note: 'picture' }; }
    catch (err) { if (/^\.(jpe?g|png|webp)$/.test(e) && up.size < 6e6) return { kind: 'image', text: '', images: [`data:${t || 'image/jpeg'};base64,` + fs.readFileSync(f).toString('base64')], note: 'picture' }; throw err; }
  }
  if (/^(audio|video)\//.test(t) || /^\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm|mp4|m4v|mov|mkv|avi|3gp|amr|wma|caf)$/.test(e)) {
    const probe = String(await runBuf('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', f], { timeout: 20000 }).catch(() => '{}'));
    let j = {}; try { j = JSON.parse(probe); } catch (_) { /* unreadable */ }
    const dur = parseFloat(j.format && j.format.duration) || 0, types = (j.streams || []).map(s => s.codec_type);
    const video = types.includes('video') && !/^audio\//.test(t) && !/^\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|amr|wma|caf)$/.test(e);
    const [txt, frames] = await Promise.all([
      types.includes('audio') ? transcribeFile(f, up) : Promise.resolve(''),
      video ? Promise.all([0.1, 0.5, 0.9].map(p => jpegOf(f, ['-ss', String(Math.max(0, dur * p).toFixed(1))], 960).catch(() => null))).then(a => a.filter(Boolean)) : Promise.resolve([]),
    ]);
    const kind = video ? 'video' : 'audio';
    const note = `${kind}, ${fmtDur(dur)} long` + (dur > MAX_MEDIA_SEC ? `, only the first ${MAX_MEDIA_SEC / 60} minutes transcribed` : '') + (video ? `, ${frames.length} still frames attached` : '') + (txt ? '' : ', no speech found');
    return { kind, text: txt ? 'Transcript: ' + txt : '', images: frames, note };
  }
  if (t === 'application/pdf' || e === '.pdf') {
    const txt = String(await runBuf('pdftotext', ['-layout', '-enc', 'UTF-8', f, '-'], { timeout: 60000 })).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (txt.length > 40) return { kind: 'pdf', text: txt, images: [], note: 'PDF' };
    const pngs = []; // scanned PDF: look at the first pages instead
    for (let p = 1; p <= 3; p++) { const b = await runBuf('pdftoppm', ['-f', String(p), '-l', String(p), '-r', '110', '-jpeg', f], { timeout: 30000, max: 20e6 }).catch(() => null); if (b && b.length > 500) pngs.push('data:image/jpeg;base64,' + b.toString('base64')); }
    return { kind: 'pdf', text: '', images: pngs, note: `scanned PDF, first ${pngs.length} page(s) attached as pictures` };
  }
  if (up.id && /^\.(xlsx|xlsm|csv|tsv)$/.test(e) && up.size <= 30e6) { // // spreadsheets open live on the screen; the agent gets the layout, not a wall of cells
    try { const b = noteBook(await SH.open(f, up.name, up.id)); return { kind: 'spreadsheet', text: sheetIntro(b), images: [], note: `${/sv$/.test(e) ? 'CSV table' : 'Excel workbook'}, ${SH.sheetNames(b).length} sheet(s)${b.macros ? ', with macros' : ''}`, book: b.id }; }
    catch (err) { console.log('sheet open failed:', err.message); } // fall through to the plain readers below
  }
  if (/^\.(docx|pptx|xlsx|xlsm|odt|odp|ods)$/.test(e)) {
    const names = String(await runBuf('unzip', ['-Z1', f], { timeout: 20000 })).split('\n').map(s => s.trim()).filter(Boolean);
    const part = n => runBuf('unzip', ['-p', f, n], { timeout: 20000, max: 64e6 }).then(String);
    if (e === '.docx') return { kind: 'document', text: xmlText(await part('word/document.xml')), images: [], note: 'Word document' };
    if (/^\.(odt|odp|ods)$/.test(e)) return { kind: 'document', text: xmlText(await part('content.xml')), images: [], note: 'OpenDocument file' };
    if (e === '.pptx') {
      const slides = names.filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
      const out = []; for (const [i, s] of slides.entries()) out.push(`Slide ${i + 1}:\n` + xmlText(await part(s)));
      return { kind: 'slides', text: out.join('\n\n'), images: [], note: `PowerPoint, ${slides.length} slides` };
    }
    // xlsx: every sheet as tab-separated rows (values, not formulas)
    const ss = names.includes('xl/sharedStrings.xml') ? (await part('xl/sharedStrings.xml')).split('<si>').slice(1).map(x => xmlText(x.split('</si>')[0])) : [];
    const wb = names.includes('xl/workbook.xml') ? await part('xl/workbook.xml') : '';
    const sheetNames = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"/g)].map(m => unxml(m[1]));
    const sheets = names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
    const col = r => { let c = 0; for (const ch of r.replace(/\d+/g, '')) c = c * 26 + ch.charCodeAt(0) - 64; return c - 1; };
    const out = [];
    for (const [i, s] of sheets.entries()) {
      const x = await part(s), rows = [];
      for (const rm of x.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        if (rows.length >= 3000) { rows.push('(more rows not shown)'); break; }
        const cells = [];
        for (const cm of rm[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const ref = (cm[1].match(/r="([A-Z]+\d+)"/) || [])[1], ty = (cm[1].match(/t="(\w+)"/) || [])[1], body = cm[2] || '';
          const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          const val = ty === 's' ? (ss[+v] || '') : ty === 'inlineStr' ? xmlText(body) : unxml(v || '');
          if (ref) cells[col(ref)] = val.replace(/[\t\n]+/g, ' ');
        }
        if (cells.some(c => c)) rows.push(Array.from(cells, c => c || '').join('\t'));
      }
      out.push(`Sheet "${sheetNames[i] || 'Sheet' + (i + 1)}" (${rows.length} rows):\n` + rows.join('\n'));
    }
    return { kind: 'spreadsheet', text: out.join('\n\n'), images: [], note: `Excel workbook, ${sheets.length} sheet(s)` };
  }
  if (e === '.zip') return { kind: 'archive', text: 'Contents:\n' + String(await runBuf('unzip', ['-Z1', f], { timeout: 20000 })).split('\n').slice(0, 300).join('\n'), images: [], note: 'zip archive (listing only)' };
  const head = fs.readFileSync(f).subarray(0, 65536);
  if (/^text\/|json|xml|javascript|csv|yaml|x-sh/.test(t) || !head.includes(0)) {
    if (up.size > 20e6) return { kind: 'text', text: '', images: [], note: 'large text file, too big to read in one go; read it from the inbox with your file tools' };
    return { kind: 'text', text: fs.readFileSync(f, 'utf8'), images: [], note: 'text file' };
  }
  return { kind: 'file', text: '', images: [], note: 'a binary file this app cannot read directly' };
}
function registerUpload(up) { // start reading it now, so it's ready by the time it's sent
  up.ready = readUpload(up).catch(e => ({ kind: 'file', text: '', images: [], note: 'could not read it (' + e.message + ')' }))
    .then(r => /\.csv$/i.test(up.name) ? bankImport(up.file).then(b => { // p214: a CIBC export goes straight into the money files
      if (b && b.bank) { const acc = b.account === 'visa' ? 'Visa credit card' : 'chequing (debit)';
        const note = b.error ? `[This is a CIBC ${acc} statement. Importing it failed: ${b.error}. Tell him it did not go in.]`
          : `[This is a CIBC ${acc} statement. Jarvis already imported it into finance/ (raw copy kept in finance/statements/): ${b.new} new transactions, data up to ${b.through}${b.dup ? ', the same file was already in' : ''}. Confirm it in one short line, then give one line of money progress against his goals (finance/goals.md, budget.md, summary.md). Do not list the transactions.]`;
        r.text = note + '\n' + (r.text || ''); console.log(`bank import: ${b.account} ${b.error ? 'failed' : b.new + ' new'}`); }
      return r; }) : r)
    .then(r => { up.done = true; if (r.text) fs.writeFile(up.file + '.txt', r.text, { mode: 0o600 }, () => {}); return r; });
  uploads.set(up.id, up);
  for (const [k, v] of uploads) if (Date.now() - v.ts > 12 * 3600e3) uploads.delete(k);
  return up;
}
function handleUpload(req, res, u) {
  const j = (code, o) => { if (!res.headersSent) res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(o)); };
  if (!authed(req) || req.headers['x-jarvis-upload'] !== '1') { req.resume(); j(401, { error: 'Not signed in.' }); return; }
  if (Number(req.headers['content-length'] || 0) > MAX_UPLOAD) { req.resume(); j(413, { error: 'That file is over 300 MB.' }); return; }
  let name; try { name = safeName(decodeURIComponent(String(u.searchParams.get('name') || 'file'))); } catch (_) { name = 'file'; }
  const type = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().slice(0, 100);
  try { fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
  const id = crypto.randomBytes(6).toString('hex');
  const file = path.join(INBOX, `${new Date().toISOString().slice(0, 10)}-${id}-${name}`);
  const out = fs.createWriteStream(file, { mode: 0o600 });
  let size = 0, dead = false;
  const fail = (code, msg) => { if (dead) return; dead = true; out.destroy(); fs.rm(file, { force: true }, () => {}); j(code, { error: msg }); };
  req.on('data', d => { size += d.length; if (size > MAX_UPLOAD) { fail(413, 'That file is over 300 MB.'); req.destroy(); } });
  req.on('aborted', () => fail(400, 'Upload interrupted.'));
  req.pipe(out);
  out.on('error', e => fail(500, e.message));
  out.on('finish', () => {
    if (dead) return;
    if (!size) { fail(400, 'That file is empty.'); return; }
    registerUpload({ id, name, type, size, file, ts: Date.now(), progress: 0 });
    console.log(`upload ${name} ${fmtSize(size)} ${type}`);
    j(200, { id, name, size });
  });
}
// ---- iPhone share sheet: a Shortcut with "Show in Share Sheet" posts whatever was shared here, with a private key.
// Jarvis answers in the background (no sound on the laptop); the reply lands in the chat and as a push notification.
const SHARE_FILE = path.join(dir, '.share-key');
let SHARE_KEY = ''; try { SHARE_KEY = fs.readFileSync(SHARE_FILE, 'utf8').trim(); } catch (_) { /* new */ }
if (!SHARE_KEY) { SHARE_KEY = crypto.randomBytes(18).toString('base64url'); try { fs.writeFileSync(SHARE_FILE, SHARE_KEY, { mode: 0o600 }); } catch (_) { /* ignore */ } }
const shareFails = { n: 0, since: 0 }, MAX_SHARE = 200 * 1024 * 1024;
const EXT_FOR = { 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'video/quicktime': '.mov', 'video/mp4': '.mp4', 'image/jpeg': '.jpg', 'image/png': '.png',
  'image/heic': '.heic', 'image/gif': '.gif', 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv', 'application/zip': '.zip' };
function parseMultipart(buf, ctype) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ctype || ''); if (!m) return [];
  const b = Buffer.from('--' + (m[1] || m[2])), parts = [];
  for (let i = buf.indexOf(b); i >= 0;) {
    let s = i + b.length; if (buf[s] === 45 && buf[s + 1] === 45) break; // closing --boundary--
    if (buf[s] === 13) s += 2;
    const he = buf.indexOf('\r\n\r\n', s); if (he < 0) break;
    const next = buf.indexOf(b, he + 4); if (next < 0) break;
    const head = buf.subarray(s, he).toString('utf8');
    const fn = /filename\*=(?:UTF-8'')?([^;\r\n]+)/i.exec(head) || /filename="([^"]*)"/i.exec(head);
    let filename = null; if (fn) { try { filename = decodeURIComponent(fn[1].replace(/^"|"$/g, '')); } catch (_) { filename = fn[1]; } }
    parts.push({ name: (/(?:^|;)\s*name="([^"]*)"/i.exec(head) || [])[1] || '', filename, type: ((/content-type:\s*([^\r\n;]+)/i.exec(head) || [])[1] || '').trim().toLowerCase(), body: buf.subarray(he + 4, next - 2) });
    i = next;
  }
  return parts;
}
function storeUpload(name, type, buf) {
  try { fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
  if (!path.extname(name || '') && EXT_FOR[type]) name = (name || 'shared') + EXT_FOR[type];
  const id = crypto.randomBytes(6).toString('hex'); name = safeName(name || 'shared');
  const file = path.join(INBOX, `${new Date().toISOString().slice(0, 10)}-${id}-${name}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return registerUpload({ id, name, type: type || 'application/octet-stream', size: buf.length, file, ts: Date.now(), progress: 0 });
}
// ---- phone calls through ElevenLabs: Jarvis's agent on your Twilio number. the owner any time he asks; anyone else only after he taps Approve ----
const CALLS_DIR = path.join(os.homedir(), 'jarvis-calls');
function elConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(CALLS_DIR, 'config.json'), 'utf8'));
    const k = (fs.readFileSync(path.join(CALLS_DIR, '.env.local'), 'utf8').match(/^ELEVENLABS_API_KEY=(.*)$/m) || [])[1];
    return k && c.agent_id && c.phone_number_id && c.owner_number ? { ...c, key: k.trim() } : null;
  } catch (_) { return null; }
}
const normNum = n => { let d = String(n || '').replace(/[^\d+]/g, ''); if (/^\d{10}$/.test(d)) d = '+1' + d; else if (/^1\d{10}$/.test(d)) d = '+' + d; return /^\+\d{8,15}$/.test(d) ? d : ''; };
const pendingCalls = new Map(); let lastCallAt = 0;
// ---- live call screen (HUD call stage): call_live / call_turn / call_end. Only the signed-in app gets these; nothing here dials ----
const liveCalls = new Map(), endedCalls = new Map(); // id (ElevenLabs conversation_id, or in-<hash> for a call to his line) -> call
const CALL_CAPS = { listen: 'Not set up yet', transfer: 'Not set up yet', whisper: true, end: 'Not set up yet' }; // listen, transfer and end: daytime test first (SERVER-PLAN.md)
const ASK_RE = /\[ask:[^\]]*\]\s*/gi; // Jarvis's private "check with the owner first" marker, never spoken
function callPublic(c) {
  return { type: 'call_live', id: c.id, who: c.who, number: c.to, direction: c.direction, state: c.state, reason: c.reason, details: c.details,
    startedAt: c.startedAt || 0, createdAt: c.createdAt, caps: Object.assign({}, CALL_CAPS, c.callSid ? {} : { end: 'Not available on this call' }) };
}
function callLive(c, patch) { const was = c.state; if (patch) Object.assign(c, patch); if (was !== c.state && (c.state === 'connected' || c.state === 'transferred')) sfxHome('call_connected', 'call ' + c.state); broadcast(callPublic(c)); }
function callStart(o) {
  const c = { id: String(o.id), who: noDashes(String(o.who || 'Someone')).slice(0, 60), to: o.to || '', direction: o.direction === 'in' ? 'in' : 'out',
    reason: noDashes(String(o.reason || '')).slice(0, 300), details: o.details && o.details !== 'none' ? noDashes(String(o.details)).slice(0, 400) : '',
    state: o.state || 'ringing', createdAt: Date.now(), startedAt: o.state === 'connected' ? Date.now() : 0, callSid: /^CA[0-9a-f]{32}$/.test(o.callSid || '') ? o.callSid : '',
    sk: '', n: 0, turns: [], whispers: [], promise: null, openJ: null, seenAt: 0, watch: false };
  liveCalls.set(c.id, c); callLive(c); if (c.state === 'connected') sfxHome('call_connected', 'call in'); if (c.callSid) watchCall(c);
  console.log('call screen: ' + (c.direction === 'in' ? 'incoming' : 'outgoing') + ' call is live');
  return c;
}
function callTurn(c, who, text, partial, n) {
  text = noDashes(String(text || '')).replace(/\s+/g, ' ').trim().slice(0, 1200); if (!text) return;
  if (n == null) n = ++c.n;
  if (!partial) { const i = c.turns.findIndex(t => t.n === n); if (i >= 0) c.turns[i] = { n, who, text }; else c.turns.push({ n, who, text }); if (c.turns.length > 40) c.turns.shift(); }
  broadcast({ type: 'call_turn', id: c.id, turn: { n, who, text, partial: !!partial } });
}
function callJarvisSaid(c, n, clean, done) { // what the brain has spoken so far, about 3 times a second, then the final line
  const now = Date.now(); if (!done && now - (c.jAt || 0) < 300) return; c.jAt = now;
  const t = String(clean || '').trim(); if (!t) return;
  c.openJ = done ? null : { n, text: t }; callTurn(c, 'jarvis', t, !done, n);
}
function callFor(sys, sk, owner, inbound, caller, greet, said) { // which live call this brain request belongs to
  if (owner) return null;
  let c = [...liveCalls.values()].find(x => x.sk === sk);
  if (!c) {
    const conv = (sys.match(/\bconv_[A-Za-z0-9]{8,}\b/) || [])[0], csid = (sys.match(/\bCA[0-9a-f]{32}\b/) || [])[0];
    c = (conv && liveCalls.get(conv)) || (!inbound && [...liveCalls.values()].filter(x => x.direction === 'out' && !x.sk && Date.now() - x.createdAt < 15 * 60e3).sort((a, b) => b.createdAt - a.createdAt)[0]) || null;
    if (!c && inbound) c = callStart({ id: 'in-' + sk.slice(0, 12), who: 'Unknown caller', to: caller, direction: 'in', state: 'connected', callSid: csid || '' });
    if (!c) return null;
    c.sk = sk; if (!c.callSid && csid) { c.callSid = csid; watchCall(c); }
  }
  c.seenAt = Date.now();
  if (c.state === 'ringing') callLive(c, { state: 'connected', startedAt: Date.now() });
  if (c.openJ) { callTurn(c, 'jarvis', c.openJ.text, false, c.openJ.n); c.openJ = null; } // they talked over him: close his line where it stopped
  const g = typeof greet === 'string' ? greet : Array.isArray(greet) ? greet.map(p => (p && p.text) || '').join(' ') : '';
  if (!c.turns.length && g) callTurn(c, 'jarvis', g, false);
  if (said && !(c.lastSaid === said && Date.now() - (c.lastSaidAt || 0) < 8000)) { c.lastSaid = said; c.lastSaidAt = Date.now(); callTurn(c, 'them', said, false); }
  return c;
}
function callExtra(c) { // added to the guest call rules: ask before agreeing, plus anything the owner whispered
  if (!c) return '';
  let x = ("\nIf they ask you to agree to anything not already covered above (a time, a price, a fee, a payment, a commitment), do not agree yet: say you will quickly check with " + OWNER + ", and put [ask: the exact thing in a few words] at the very end of your reply.");
  if (c.whispers.length) { x += ("\n" + OWNER + " just told you privately (never say he told you, just act on it): ") + c.whispers.join(' / '); c.whispers = []; }
  return x;
}
function callAsk(c, text) {
  const pid = crypto.randomBytes(4).toString('hex'), ms = 25000, t = noDashes(String(text).trim()).slice(0, 300);
  c.promise = { pid, text: t, until: Date.now() + ms };
  broadcast({ type: 'call_promise', id: c.id, pid, text: t, ms });
  pushAll({ title: 'Jarvis · needs your OK on the call', body: t.slice(0, 160), tag: 'callask-' + c.id.slice(-8), url: '/?tab=home', urgent: true });
  console.log('call screen: Jarvis asked for an OK');
  setTimeout(() => { if (c.promise && c.promise.pid === pid) { c.promise = null; c.whispers.push((OWNER + " did not answer about: ") + t + (". Say you will confirm with " + OWNER + " later; do not agree to it now.")); broadcast({ type: 'call_promise_done', id: c.id, pid }); } }, ms + 500).unref();
}
function callEnd(c, outcome, summary, dur) {
  if (!liveCalls.has(c.id)) return; liveCalls.delete(c.id); c.promise = null;
  endedCalls.set(c.id, { at: Date.now(), outcome });
  if (outcome === 'completed') sfxHome('call_ended', 'call ended'); else if (outcome !== 'canceled') sfxHome('error', 'call ' + outcome); // cancelled before it started: silent
  broadcast({ type: 'call_end', id: c.id, outcome, duration: dur || (c.startedAt ? Math.round((Date.now() - c.startedAt) / 1000) : 0), summary: summary || '' });
  console.log('call screen: call ended (' + outcome + ')');
}
function callSummary(id, failed, summary) { // followCall found the summary: close the screen if still open, or add the summary to the ended one
  const c = liveCalls.get(id); if (c) { callEnd(c, failed ? 'failed' : (c.startedAt ? 'completed' : 'no_answer'), summary); return; }
  const e = endedCalls.get(id); if (e && Date.now() - e.at < 30 * 60e3) broadcast({ type: 'call_end', id, outcome: e.outcome, summary });
}
function twilioCallUrl(t, sid) { return `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(t.sid)}/Calls/${encodeURIComponent(sid)}.json`; }
function watchCall(c) { // read-only: Twilio's own status for this call (ringing, in-progress, completed, busy, no-answer, failed, canceled)
  const t = twilioConfig(); if (!t || !c.callSid || c.watch) return; c.watch = true; let n = 0, misses = 0;
  const tick = async () => {
    if (!liveCalls.has(c.id) || ++n > 1200) return;
    try {
      const r = await fetch(twilioCallUrl(t, c.callSid), { headers: { Authorization: 'Basic ' + Buffer.from(t.sid + ':' + t.tok).toString('base64') } });
      if (r.status === 404 || r.status === 401) { if (++misses > 2) { c.watch = false; console.log('call screen: the call is not on this Twilio account, status from the call brain only'); return; } }
      const j = await r.json().catch(() => ({})), st = String(j.status || '');
      if (st === 'in-progress' && c.state === 'ringing') callLive(c, { state: 'connected', startedAt: Date.now() });
      const out = { completed: c.startedAt ? 'completed' : 'no_answer', busy: 'busy', 'no-answer': 'no_answer', failed: 'failed', canceled: 'canceled' }[st];
      if (out) { callEnd(c, out, '', +j.duration || 0); return; }
    } catch (_) { /* next time */ }
    setTimeout(tick, c.state === 'ringing' ? 2000 : 4000).unref();
  };
  setTimeout(tick, 1500).unref();
}
async function endLiveCall(c) { // only from the owner's tap in his signed-in app
  const t = twilioConfig(); if (!t) throw new Error('Twilio is not set up'); if (!c.callSid) throw new Error('no call id for this call');
  const r = await fetch(twilioCallUrl(t, c.callSid), { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(t.sid + ':' + t.tok).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ Status: 'completed' }).toString() });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Twilio: ' + String(j.message || r.status).slice(0, 160));
  console.log(("call screen: " + OWNER + " ended the call"));
}
function callReplay(ws) { // a screen that reconnects mid-call gets the call back
  for (const c of liveCalls.values()) {
    send(ws, callPublic(c)); for (const t of c.turns.slice(-20)) send(ws, { type: 'call_turn', id: c.id, turn: t });
    if (c.promise && c.promise.until > Date.now()) send(ws, { type: 'call_promise', id: c.id, pid: c.promise.pid, text: c.promise.text, ms: c.promise.until - Date.now() });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const c of [...liveCalls.values()]) {
    if (now - c.createdAt > 2 * 3600e3) callEnd(c, c.startedAt ? 'completed' : 'no_answer', '');
    else if (!c.watch && c.seenAt && now - c.seenAt > 150e3) callEnd(c, 'completed', ''); // no Twilio status and no words for 2.5 minutes
    else if (!c.watch && !c.sk && c.state === 'ringing' && now - c.createdAt > 120e3) callEnd(c, 'no_answer', '');
  }
  for (const [id, e] of endedCalls) if (now - e.at > 3600e3) endedCalls.delete(id);
}, 15e3).unref();
setInterval(() => { for (const [id, p] of pendingCalls) if (p.kind !== 'advice' && Date.now() - p.at > 30 * 60e3) { pendingCalls.delete(id); broadcast({ type: 'call_done', id, text: `The call request for ${p.who} expired.` }); } }, 60e3).unref();
// ---- advice from Claude: requests to advice/inbox, answers from advice/outbox (written by the owner's Claude Code session) ----
const ADVICE_DIR = path.join(dir, 'advice'), ADV_IN = path.join(ADVICE_DIR, 'inbox'), ADV_OUT = path.join(ADVICE_DIR, 'outbox'), ADV_DONE = path.join(ADVICE_DIR, 'done');
for (const d of [ADV_IN, ADV_OUT, ADV_DONE]) { try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ } }
const adviceAsked = new Map(); // id -> { question, at }
let claudeReport = null; // p141: Claude's latest report or reply, read out first when the owner next opens the Jarvis Shortcut
function claudePre() { const c = claudeReport; if (!c || !c.heardAt || Date.now() - c.heardAt > 10 * 60e3) return '';
  return `(You just read ${OWNER} this from Claude: "${c.text.replace(/"/g, "'")}".${c.full ? ' Claude\'s full report, for his questions about what was done and how: "' + c.full.replace(/"/g, "'") + '".' : ''} If what he says now is meant for Claude (an answer, a yes or no, a new instruction), call ask_claude with owner_said set to his exact words, then tell him in one line that it is on its way to Claude.) `; }
function askClaude(a) {
  const said = String(a.owner_said || '').trim().slice(0, 4000); // p141: the owner's own words for Claude go as his prompt
  const question = String(a.question || said || '').trim().slice(0, 4000); if (!question) return 'I need the question for Claude.';
  const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12) + '-' + crypto.randomBytes(3).toString('hex');
  const recent = history.slice(-16).map(x => `${x.role === 'me' ? (OWNER) : 'Jarvis'}: ${String(x.text || '').slice(0, 600)}`).join('\n');
  const req = { id, asked: new Date().toISOString(), ...(said ? { kind: 'prompt', from: (OWNER + ", by voice or chat through Jarvis (his exact words)"), prompt: said } : {}), question: said || question, context: (said && question !== said ? 'Jarvis adds: ' + question + ' || ' : '') + String(a.context || '').slice(0, 6000), files: Array.isArray(a.files) ? a.files.slice(0, 20).map(String) : [], recent_conversation: recent };
  fs.writeFileSync(path.join(ADV_IN, id + '.json'), JSON.stringify(req, null, 1), { mode: 0o600 });
  adviceAsked.set(id, { question, at: Date.now(), approve: a.needs_approval !== false, prompt: !!said });
  if (said) { console.log('advice: sent his words to Claude (' + id + ')'); return ("Sent to Claude, word for word. His reply comes back to " + OWNER + " on his phone when he is done; tell " + OWNER + " that in one short line."); }
  console.log('advice: asked Claude (' + id + ')');
  return 'I have asked Claude. If his session is open on your PC, the advice usually comes back within a few minutes, and I will bring it to you to approve.';
}
const PAGES_DIR = path.join(ADVICE_DIR, 'pages'); try { fs.mkdirSync(PAGES_DIR, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
function claudePage(html) { // p151: Claude's visual checkpoint page; the link token is the only key
  const t = crypto.randomBytes(16).toString('hex'); fs.writeFileSync(path.join(PAGES_DIR, t + '.html'), String(html).slice(0, 4e6), { mode: 0o600 });
  return PUBLIC_URL ? `${PUBLIC_URL}/api/claude-page?t=${t}` : `/api/claude-page?t=${t}`;
}
setInterval(() => { try { for (const f of fs.readdirSync(PAGES_DIR)) { const p = path.join(PAGES_DIR, f); if (Date.now() - fs.statSync(p).mtimeMs > 14 * 864e5) fs.unlinkSync(p); } } catch (_) { /* none */ } }, 6 * 3600e3).unref();
const adviceOutCheck = async () => { // advice that has come back: explain it, then ask the owner to approve
  let files = []; try { files = fs.readdirSync(ADV_OUT).filter(f => f.endsWith('.json')); } catch (_) { return; }
  for (const f of files) {
    let ans; try { ans = JSON.parse(fs.readFileSync(path.join(ADV_OUT, f), 'utf8')); } catch (_) { continue; }
    try { fs.renameSync(path.join(ADV_OUT, f), path.join(ADV_DONE, f)); } catch (_) { continue; }
    let asked = adviceAsked.get(ans.id); adviceAsked.delete(ans.id);
    if (!asked && /^[A-Za-z0-9_-]{1,80}$/.test(String(ans.id || ''))) for (const p of [path.join(ADV_IN, ans.id + '.json'), path.join(ADV_DONE, ans.id + '.request.json')]) { try { const r = JSON.parse(fs.readFileSync(p, 'utf8')); asked = { question: r.question, at: Date.now(), approve: true, prompt: r.kind === 'prompt' }; break; } catch (_) { /* not there */ } } // p144: survives a restart
    asked = asked || {}; const isPrompt = !!asked.prompt;
    const advice = noDashes(String(ans.advice || '').trim()).slice(0, 8000); if (!advice) continue;
    let page = ''; if (ans.html) { try { page = claudePage(ans.html); } catch (e) { console.log('claude page failed: ' + e.message); } } const seeIt = page ? ' (Visual: ' + page + ')' : ''; // p151
    if (ans.kind === 'report') { // p141: Claude finished something: chat line, phone notification, read out first on the next Shortcut run
      const gist = cutAt(plainLine(displayText(advice)), 320); claudeReport = { id: ans.id, text: gist, full: plainLine(displayText(advice)).slice(0, 1800), at: Date.now(), heardAt: 0 };
      remember('jarvis', `Claude reports: ${advice.slice(0, 2000)}${seeIt}`, 'claude · ' + clock()); broadcast({ type: 'reply', text: `Claude reports: ${advice.slice(0, 2000)}${seeIt}`, meta: 'claude · ' + clock() });
      pushAll({ title: 'Jarvis · Claude is done', body: gist.slice(0, 160) + (page ? ' · tap to see it' : ' · tap to answer'), tag: 'claude-' + ans.id, url: page || '/app?ear=1&report=' + encodeURIComponent(ans.id), urgent: false }); console.log('claude: report shown'); continue; } /* p201: tap opens earphones mode */
    { const cs = composeSent.get(ans.id); if (cs) { composeSent.delete(ans.id); /* his reply lands in that prompt's window, reopened if it was closed */
      let w = wins.find(x => x.id === cs.winId); if (!w) { winAdd({ kind: 'compose', title: CTITLE.answered, mode: 'big' }); w = wins[wins.length - 1]; }
      const back = []; for (const f of Array.isArray(ans.files) ? ans.files.slice(0, 10) : []) { try { const real = fs.realpathSync(String(f)); if (!(real.startsWith(fs.realpathSync(ADVICE_DIR) + path.sep) || winRel(real)) || !fs.statSync(real).isFile()) continue; const fid = crypto.randomBytes(6).toString('hex'); publishFile(real, path.basename(real).replace(/^\d+-/, ''), fid, null); back.push({ id: fid, name: path.basename(real).replace(/^\d+-/, ''), size: fs.statSync(real).size, path: real }); } catch (_) { /* skip */ } }
      cs.back = back; composeFiles.set(w.id, { attach: (cs.attach || []).slice(), back });
      Object.assign(w, { kind: 'compose', text: cs.text, status: 'answered', reply: advice, answeredAt: Date.now(), title: CTITLE.answered, attach: attPublic(cs.attach), files: back.map(b => ({ id: b.id, name: b.name, size: b.size })) }); if (w.mode === 'min') w.mode = 'big'; winFocus = w.id; w.z = ++winZ;
      if (compose && compose.advId === ans.id) { compose.status = 'answered'; compose.reply = advice; } pushWins(); console.log('compose: Claude replied'); } }
    let summary = advice.slice(0, 300);
    if (isPrompt) { // his own prompt: the full reply is in the window; say one plain line
      const gist = (advice.match(/^[\s\S]{20,220}?[.!?](\s|$)/) || [advice.slice(0, 200)])[0].trim();
      claudeReport = { id: ans.id, text: cutAt(plainLine(displayText(advice)), 320), at: Date.now(), heardAt: 0 }; remember('jarvis', `Claude replied: ${gist}${seeIt}`, 'claude prompt · ' + clock()); broadcast({ type: 'reply', text: `Claude replied: ${gist}${seeIt}`, meta: 'claude prompt · ' + clock() });
      pushAll({ title: 'Jarvis · Claude replied', body: gist.slice(0, 180) + (page ? ' · tap to see it' : ''), tag: 'prompt-' + ans.id, url: page || '/', urgent: false }); console.log('prompt: reply shown'); continue;
    }
    try {
      const r = await streamChat([{ role: 'user', content: `You are Jarvis, ${OWNER}'s assistant (dry British butler, warm). Claude, another AI, gave this advice on ${OWNER}'s question "${asked.question || ans.question || ''}". Explain it to ${OWNER} in two or three short plain sentences: what Claude recommends and why. No preamble, no lists.\n\nCLAUDE'S ADVICE:\n${advice}` }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-advice-' + String(ans.id).slice(-6) }, () => {});
      if (r && r.text) summary = displayText(String(r.text).trim()).slice(0, 600);
    } catch (e) { console.log('advice summary failed:', e.message); }
    helperReports.push({ title: 'Claude replied', status: 'done', report: summary }); // told to the owner first on his next turn
    if (asked.approve === false) { remember('jarvis', `Claude says: ${summary}`, 'advice · ' + clock()); broadcast({ type: 'reply', text: `Claude says: ${summary}`, meta: 'advice · ' + clock() }); pushAll({ title: 'Jarvis · Claude replied', body: summary.slice(0, 180), tag: 'advice-' + ans.id, url: '/?tab=chat' }); console.log('advice: came back (no approval needed)'); continue; }
    const id = 'adv' + crypto.randomBytes(4).toString('hex');
    pendingCalls.set(id, { id, kind: 'advice', who: 'Claude', to: '', reason: summary, details: advice, question: asked.question || ans.question || '', at: Date.now() });
    remember('jarvis', `Advice from Claude: ${summary}`, 'advice · ' + clock(), undefined);
    broadcast({ type: 'reply', text: `Advice from Claude: ${summary}`, meta: 'advice · ' + clock() });
    broadcast({ type: 'call_pending', call: { id, kind: 'advice', who: 'Claude', to: '', reason: summary } }); sfxHome('notify', 'advice approval');
    pushAll({ title: 'Jarvis · advice from Claude', body: summary.slice(0, 180), tag: 'advice-' + id, url: '/?tab=chat', urgent: true });
    console.log('advice: came back, waiting for approval');
  }
};
setInterval(adviceOutCheck, 5000).unref();
let adviceOutT = null; try { fs.watch(ADV_OUT, { persistent: false }, () => { if (!adviceOutT) adviceOutT = setTimeout(() => { adviceOutT = null; adviceOutCheck().catch(e => console.log('advice: check failed: ' + e.message)); }, 150); }).on('error', () => {}); } catch (e) { console.log('advice: outbox watch off (' + e.message + '), polling'); }
async function decideAdvice(p, ok) {
  if (!ok) { remember('jarvis', `${OWNER} rejected Claude's advice: ${p.reason}`, 'advice · ' + clock()); broadcast({ type: 'call_done', id: p.id, text: 'Advice rejected.' }); return 'Rejected. I will not use that advice.'; }
  remember('jarvis', `${OWNER} approved Claude's advice on "${p.question}": ${p.details}`, 'advice · ' + clock());
  broadcast({ type: 'call_done', id: p.id, text: 'Advice approved.' });
  if (!busy) runTurn(null, { cancelled: false, player: null, agent: null, abort: null, shownAs: "Approved Claude's advice" }, { text: `[${OWNER} approved Claude's advice on "${p.question}". The advice: ${p.details.slice(0, 4000)}] In two or three short sentences, tell ${OWNER} what you will do next with it.`, model: 'quick', speakLocal: false, playHere: false, voice: settings.voice, ack: false }).catch(() => {});
  return 'Approved. I will work with that advice.';
}
// ---- background helpers: separate agent sessions doing slow jobs while the main conversation carries on ----
const helpers = new Map(); // id -> { id, title, task, status, started, ended, report, files }
const helperReports = [];  // finished reports not yet told to the owner
const HELPER_MAX = 3;
function startHelper(a) {
  const title = noDashes(String(a.title || '').trim()).slice(0, 60) || 'Task', task = String(a.task || '').trim().slice(0, 6000);
  if (!task) return 'I need the task for the helper.';
  const running = [...helpers.values()].filter(h => h.status === 'working');
  if (running.length >= HELPER_MAX) return `All ${HELPER_MAX} helpers are busy (${running.map(h => h.title).join(', ')}). Tell ${OWNER} it will start when one finishes, or do it yourself.`;
  const id = crypto.randomBytes(3).toString('hex');
  const h = { id, title, task, status: 'working', started: Date.now(), ended: 0, report: '', files: [] }; helpers.set(id, h);
  const ctx = { cancelled: false, player: null, agent: null, abort: null, user: 'jarvis-helper-' + id, files: [], pre: '' };
  const prompt = `You are a background helper working for Jarvis, ${OWNER}'s assistant. Do this task completely, using your tools as needed (web, files, spreadsheets, anything you have). Do not ask questions; make sensible choices and say what you assumed. When finished, reply with a short report for ${OWNER}: what you did or found, the key facts and numbers, and any files you made. Plain sentences, no dashes.\n\nTASK (${title}): ${task}`;
  console.log(`helper ${id} started: ${title}`);
  broadcast({ type: 'reply', text: `Helper started: ${title}`, meta: 'helper · ' + clock() });
  askAgent(prompt, 'auto', ctx, () => {}).then(r => {
    h.status = 'done'; h.report = noDashes(displayText(r.reply || '')).slice(0, 3000) || 'Finished, nothing to report.'; h.files = ctx.files || [];
  }).catch(e => { h.status = 'failed'; h.report = 'It did not finish: ' + String(e.message || e).slice(0, 200); }).finally(() => {
    h.ended = Date.now();
    const line = `Helper ${h.status === 'done' ? 'finished' : 'failed'}: ${h.title}. ${h.report}`;
    remember('jarvis', line, 'helper · ' + clock(), h.files);
    broadcast({ type: 'reply', text: line, meta: 'helper · ' + clock(), files: h.files.length ? h.files : undefined });
    pushAll({ title: 'Jarvis · ' + (h.status === 'done' ? 'done: ' : 'failed: ') + h.title, body: h.report.slice(0, 180), tag: 'helper-' + id, url: '/?tab=chat' });
    helperReports.push(h);
    console.log(`helper ${id} ${h.status} in ${Math.round((h.ended - h.started) / 1000)}s`);
  });
  return `Helper started on "${title}". Tell ${OWNER} in a few words that it is underway, then carry on the conversation. You will get the report when it is done.`;
}
function helperStatus() {
  const list = [...helpers.values()].sort((x, y) => y.started - x.started).slice(0, 8);
  if (!list.length) return 'No helpers have been started.';
  return list.map(h => `${h.title}: ${h.status === 'working' ? 'working for ' + Math.round((Date.now() - h.started) / 1000) + 's' : h.status + (h.report ? ' (' + h.report.slice(0, 160) + ')' : '')}`).join('\n');
}
function twilioConfig() {
  try {
    const env = fs.readFileSync(path.join(CALLS_DIR, '.env.local'), 'utf8'), g = k => ((env.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1] || '').trim();
    const c = JSON.parse(fs.readFileSync(path.join(CALLS_DIR, 'config.json'), 'utf8'));
    const sid = g('TWILIO_ACCOUNT_SID'), tok = g('TWILIO_AUTH_TOKEN');
    return sid && tok ? { sid, tok, from: c.sms_from || cfg('TWILIO_FROM', ''), owner: c.owner_number } : null;
  } catch (_) { return null; }
}
let lastSmsAt = 0;
function outboxFind(ref) { // a file Jarvis made or was sent, by id, name words, or 'latest'
  const all = Object.values(outbox).filter(f => f && f.file && fs.existsSync(f.file)).sort((a, b) => b.ts - a.ts);
  const q = String(ref || '').toLowerCase().trim(); if (!all.length || !q) return null;
  if (/^(latest|last|newest|the latest|that|it|this)( one| file| document)?$/.test(q)) return all[0];
  const exact = all.find(f => f.id === q || f.name.toLowerCase() === q); if (exact) return exact;
  const words = q.split(/[^a-z0-9]+/).filter(w => w.length > 1 && !/^(the|my|a|file|document|doc|pdf|copy|of)$/.test(w));
  return all.find(f => words.length && words.every(w => f.name.toLowerCase().includes(w))) || null;
}
async function sendSms(to, body) {
  const t = twilioConfig(); if (!t) throw new Error('texting is not set up yet (Twilio keys missing)');
  if (Date.now() - lastSmsAt < 5000) throw new Error('one text every few seconds at most');
  lastSmsAt = Date.now();
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(t.sid)}/Messages.json`, { method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(t.sid + ':' + t.tok).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: t.from, Body: String(body).slice(0, 1500) }).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Twilio: ' + String(j.message || r.status).slice(0, 200));
  console.log('text sent (' + (to === t.owner ? 'owner' : 'approved contact') + ')');
  return j;
}
async function placeCall(to, v) {
  const c = elConfig(); if (!c) throw new Error('phone calling is not set up');
  if (Date.now() - lastCallAt < 60e3) throw new Error('one call a minute at most, try again shortly');
  lastCallAt = Date.now();
  const r = await fetch('https://api.elevenlabs.io/v1/convai/twilio/outbound-call', { method: 'POST', headers: { 'xi-api-key': c.key, 'content-type': 'application/json' },
    body: JSON.stringify({ agent_id: c.agent_id, agent_phone_number_id: c.phone_number_id, to_number: to, conversation_initiation_client_data: { dynamic_variables: v } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error('ElevenLabs: ' + String(j.message || (j.detail && (j.detail.message || JSON.stringify(j.detail))) || r.status).slice(0, 200));
  console.log('phone call placed (' + (v.is_owner === 'yes' ? 'owner' : 'approved contact') + ')');
  if (j.conversation_id && v.is_owner !== 'yes') { try { callStart({ id: j.conversation_id, callSid: j.callSid || j.call_sid || '', who: v.callee, to, reason: v.reason, details: v.details }); } catch (e) { console.log('call screen: ' + e.message); } }
  if (j.conversation_id) followCall(j.conversation_id, v.callee);
  return j;
}
function followCall(id, who) { // when the call ends, its summary goes to Chat
  let tries = 0;
  const t = setInterval(async () => {
    if (++tries > 40) { clearInterval(t); return; }
    try {
      const c = elConfig(); if (!c) return;
      const r = await fetch('https://api.elevenlabs.io/v1/convai/conversations/' + encodeURIComponent(id), { headers: { 'xi-api-key': c.key } });
      const j = await r.json(); if (!/^(done|failed)$/.test(j.status || '')) return;
      clearInterval(t);
      const sum = (j.analysis && j.analysis.transcript_summary) || (j.status === 'failed' ? 'the call did not go through.' : 'the call finished.');
      const line = `Phone call with ${who}: ${noDashes(String(sum)).slice(0, 700)}`;
      remember('jarvis', line, 'phone call · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'phone call · ' + clock() });
      try { callSummary(id, j.status === 'failed', noDashes(String(sum)).slice(0, 700)); } catch (_) { /* screen only */ }
    } catch (_) { /* next time */ }
  }, 30e3);
  t.unref();
}
// ---- Jarvis as the brain of phone calls (ElevenLabs custom LLM). Own local port; only this is published, and only with the secret ----
const LLM_KEY_FILE = path.join(CALLS_DIR, '.llm-key');
const llmKey = () => { try { return fs.readFileSync(LLM_KEY_FILE, 'utf8').trim(); } catch (_) { return ''; } };
const callSeen = new Map(), inboundMsgs = new Map();
// ---- texting Jarvis: incoming texts from the owner become turns; the answer goes back by text ----
const SMS_PUBLIC_URL = cfg('JW_SMS_URL', PUBLIC_URL.replace(/:\d+$/, '') + ':10000/twilio/sms'); // Tailscale funnel port for Twilio webhooks
function twilioSigOk(params, sig, tok) {
  const data = SMS_PUBLIC_URL + Object.keys(params).sort().map(k => k + params[k]).join('');
  const want = crypto.createHmac('sha1', tok).update(Buffer.from(data, 'utf8')).digest('base64');
  return !!sig && safeEq(String(sig), want);
}
let smsChain = Promise.resolve();
function handleSms(req, res) {
  const chunks = []; let size = 0;
  req.on('data', d => { size += d.length; if (size < 64e3) chunks.push(d); });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/xml' }).end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>'); // answered by a separate text
    const t = twilioConfig(), p = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    if (!t || !twilioSigOk(p, req.headers['x-twilio-signature'], t.tok)) { console.log('sms: refused a request without a valid Twilio signature'); return; }
    const from = normNum(p.From); if (from !== t.owner) { console.log(("sms: ignored a text from a number that is not " + OWNER)); return; }
    const body = String(p.Body || '').trim().slice(0, 1500), media = [];
    for (let i = 0; i < Math.min(3, Number(p.NumMedia) || 0); i++) if (/^image\//.test(p['MediaContentType' + i] || '') && /^https:\/\/api\.twilio\.com\//.test(p['MediaUrl' + i] || '')) media.push({ url: p['MediaUrl' + i], type: p['MediaContentType' + i] });
    console.log(`sms: from ${OWNER} (${body.length} chars${media.length ? ', ' + media.length + ' photo' + (media.length > 1 ? 's' : '') : ''})`);
    smsChain = smsChain.then(() => smsTurn(body, media, t)).catch(e => console.log('sms: turn failed: ' + e.message));
  });
}
async function smsTurn(text, media, t) {
  const files = [];
  for (const m of media) { // his photos: fetched from Twilio (signed in with the account keys), attached to the turn
    try { const r = await fetch(m.url, { headers: { Authorization: 'Basic ' + Buffer.from(t.sid + ':' + t.tok).toString('base64') } }); if (!r.ok) continue;
      const up = storeUpload('texted-photo' + ({ 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[m.type] || '.jpg'), m.type, Buffer.from(await r.arrayBuffer())); if (up && up.id) files.push(up.id); } catch (_) { /* skip */ }
  }
  if (!text && !files.length) return;
  for (let i = 0; (busy || Date.now() - BOOT_AT < 8000) && i < 90; i++) await new Promise(r => setTimeout(r, 500));
  const sendBack = async msg => { const wait = 5200 - (Date.now() - lastSmsAt); if (wait > 0) await new Promise(r => setTimeout(r, wait)); await sendSms(t.owner, msg); };
  if (busy) { await sendBack('I am in the middle of something on the laptop. Text me again in a minute.'); return; }
  const t0 = Date.now(), ctx = { cancelled: false, player: null, agent: null, abort: null, brief: true, sms: true,
    followup: ("(" + OWNER + " is texting you; your answer goes back as a text message. Plain text, short, no markdown, no emoji lists. If you made a file, just say so; the link is added for you.)") };
  await runTurn(null, ctx, { text: text || 'Here is a photo.', files, model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, ack: false });
  const last = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0);
  if (!last || /^Typed\.$/.test(last.text)) return;
  let msg = displayText(last.text).replace(/\*\*?|__|`/g, '').trim();
  if (msg.length > 1100) msg = msg.slice(0, 1050).replace(/\s+\S*$/, '') + '... (the rest is in the Jarvis app)';
  for (const card of (last.files || []).slice(0, 3)) { const f = outbox[card.id]; if (f) msg += `\n${f.name}: ${fileLink(f, 7)}`; }
  await sendBack(msg);
  console.log('sms: answered by text');
}
const callBrain = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'POST' && u.pathname === '/twilio/sms') { handleSms(req, res); return; }
  if (req.method !== 'POST' || !/\/chat\/completions\/?$/.test(u.pathname)) { console.log(`call brain: no route for ${req.method} ${u.pathname.slice(0, 80)}`); req.resume(); res.writeHead(404).end(); return; }
  const k = llmKey(), got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!k || !got || !safeEq(got, k)) { req.resume(); res.writeHead(401).end(); console.log('call brain: refused a request without the key'); return; }
  const chunks = []; let size = 0;
  req.on('data', d => { size += d.length; if (size < 512e3) chunks.push(d); });
  req.on('end', async () => {
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { res.writeHead(400).end(); return; }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const txt = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (p && p.text) || '').join(' ') : '';
    const sys = msgs.filter(m => m.role === 'system').map(m => txt(m.content)).join('\n');
    const lastUser = [...msgs].reverse().find(m => m.role === 'user'), said = lastUser ? txt(lastUser.content) : '';
    const sk = crypto.createHash('sha1').update(sys).digest('hex'), first = !callSeen.has(sk); callSeen.set(sk, Date.now());
    for (const [x, t] of callSeen) if (Date.now() - t > 3600e3) callSeen.delete(x);
    const setup = first ? `[Phone call on your phone line. Call setup: ${sys.replace(/\s+/g, ' ').slice(0, 1500)}] ` : '[Phone call, continued] ';
    const prompt = `${setup}Reply as Jarvis speaking on the phone: lead with the answer, one or two short spoken sentences, no lists, no markdown, no emoji, no gesture tags. They said: "${String(said).slice(0, 2000)}"`;
    const stream = body.stream !== false, id = 'chatcmpl-' + crypto.randomBytes(6).toString('hex'), created = Math.floor(Date.now() / 1000);
    const chunk = (content, fin) => 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'jarvis', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: fin ? 'stop' : null }] }) + '\n\n';
    if (stream) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let full = '', sent = 0, text = '', lc = null, lcN = 0;
    const flush = done => { // speak what is safe to speak: never half a [tag] or {gesture}
      let raw = full; if (!done) { const cut = Math.max(raw.lastIndexOf('['), raw.lastIndexOf('{')); if (cut >= 0 && raw.indexOf(']', cut) < 0 && raw.indexOf('}', cut) < 0) raw = raw.slice(0, cut); }
      const clean = noDashes(stripTags(raw.replace(ASK_RE, '').replace(GEST_RE, ''))).replace(/[*_#`]/g, '');
      if (clean.length > sent) { const piece = clean.slice(sent); sent = clean.length; if (stream) { try { res.write(chunk(piece)); } catch (_) { /* hung up */ } } }
      if (lc) { try { callJarvisSaid(lc, lcN, clean, done); } catch (_) { /* screen only */ } }
    };
    const cfgC = elConfig(), caller = normNum(((sys.match(/Caller number:\s*([+\d][\d\s()-]{6,})/i) || [])[1]) || '');
    const owner = /Is this .{1,40} himself:\s*yes/i.test(sys) || !!(cfgC && caller && caller === cfgC.owner_number);
    const inbound = /Why you are calling:\s*they called .{1,40}'s line/i.test(sys);
    try { lc = callFor(sys, sk, owner, inbound, caller, (msgs.find(m => m.role === 'assistant') || {}).content, said); if (lc) lcN = ++lc.n; } catch (e) { lc = null; console.log('call screen: ' + e.message); }
    if (!owner) { // someone else: no tools, no memory, a fresh session per call
      try {
        const conv = msgs.filter(m => m.role === 'user' || m.role === 'assistant').map(m => ({ role: m.role, content: txt(m.content) })).filter(m => m.content);
        const rules = inbound
          ? `You are Jarvis, an AI assistant answering ${OWNER}'s phone line. ${OWNER} is not available. Be polite and brief: one or two short spoken sentences. Get the caller's name and their message, and a good number or time to reach them. Never share anything about ${OWNER} (where he is, his plans, anything personal), never agree to anything, never take payment details. If asked, say you are an AI assistant. Once you have their name and message, thank them and say ${OWNER} will get it.`
          : `${sys}\nYou are on the call now. Speak in one or two short sentences. Never share anything beyond the details above, never agree to payments or commitments, and you cannot take actions during this call.`;
        await streamChat([{ role: 'system', content: rules + callExtra(lc) }, ...conv], 'fast', { cancelled: false, noTools: true, user: 'jarvis-phone-' + sk.slice(0, 10) }, d => { full += d; flush(false); });
        flush(true);
        { const ask = lc && /\[ask:\s*([^\]]{3,300})\]/i.exec(full); if (ask) callAsk(lc, ask[1]); }
      } catch (e) { console.log('call brain (guest) failed:', e.message); if (!sent) { full = 'Sorry, I could not catch that. Could you say it again?'; flush(true); } }
      if (inbound) { // pass the message on once the caller has gone quiet for a minute and a half
        const rec = inboundMsgs.get(sk) || { caller: caller || 'an unknown number', lines: [], t: null };
        if (said) rec.lines.push(String(said).slice(0, 400));
        clearTimeout(rec.t); inboundMsgs.set(sk, rec);
        rec.t = setTimeout(() => {
          inboundMsgs.delete(sk); if (!rec.lines.length) return;
          const line = `Missed call from ${rec.caller}. They said: ${rec.lines.join(' / ')}`.slice(0, 900);
          remember('jarvis', line, 'phone message · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'phone message · ' + clock() });
          pushAll({ title: 'Jarvis · phone message', body: line.slice(0, 180), tag: 'phone-' + sk.slice(0, 8), url: '/?tab=chat', urgent: true });
        }, 90e3);
        rec.t.unref();
      }
      console.log(`call brain: guest turn (${inbound ? 'inbound message' : 'outbound to someone else'})`);
    } else try {
      for (let i = 0; i < 16 && busy; i++) await new Promise(r => setTimeout(r, 500));
      if (busy) { full = 'Sorry, I am tied up with something at home. Ask me again in a moment.'; flush(true); }
      else {
        const t0 = Date.now(); let firstAt = 0;
        await runTurn(null, { cancelled: false, player: null, agent: null, abort: null, onDelta: d => { if (!firstAt) firstAt = Date.now() - t0; full += d; flush(false); } },
          { text: prompt, model: 'quick', speakLocal: false, playHere: false, voice: settings.voice, ack: false });
        if (!full) { const last = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0); full = last ? last.text : 'Sorry, could you say that again?'; }
        flush(true);
        console.log(`call brain: ${String(said).length}ch heard, first words ${firstAt}ms, done ${Date.now() - t0}ms`);
      }
    } catch (e) { console.log('call brain failed:', e.message); if (!sent) { full = 'Sorry, something went wrong on my end.'; flush(true); } }
    text = noDashes(stripTags(full.replace(ASK_RE, '').replace(GEST_RE, ''))).slice(0, 1200);
    if (stream) { try { res.write(chunk('', true)); res.end('data: [DONE]\n\n'); } catch (_) { /* hung up */ } }
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, object: 'chat.completion', created, model: 'jarvis', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
  });
});
callBrain.on('error', e => console.log('call brain error:', e.message));
callBrain.listen(8790, '127.0.0.1', () => console.log('call brain listening on 127.0.0.1:8790'));
// ---- quick talk from the iPhone Action Button: dictated text in, Jarvis's spoken answer out ----
const ASK_FILE = path.join(dir, '.ask-key');
let ASK_KEY = ''; try { ASK_KEY = fs.readFileSync(ASK_FILE, 'utf8').trim(); } catch (_) { /* new */ }
if (!ASK_KEY) { ASK_KEY = crypto.randomBytes(18).toString('base64url'); try { fs.writeFileSync(ASK_FILE, ASK_KEY, { mode: 0o600 }); } catch (_) { /* ignore */ } }
const askFails = { n: 0, since: Date.now() };
// "Jarvis record": audio from the phone becomes a transcript (Whisper large-v3-turbo) plus a short summary, filed in the
// workspace under recordings/ so Jarvis can look it up later. The phone gets an answer right away; the work runs after.
const recDir = () => path.join(WORKSPACE, 'recordings'); // looked up when used: WORKSPACE is defined further down
function takeRecording(buf, ctype, u, reply) {
  if (buf.length < 2000) { reply(400, 'That recording was empty.'); return; }
  let body = buf, type = (ctype.split(';')[0] || '').trim();
  if (/multipart/i.test(ctype)) { const p = parseMultipart(buf, ctype).find(x => x.filename != null || /audio|video/.test(x.type || '')); if (!p) { reply(400, 'No audio in that.'); return; } body = p.body; type = p.type || type; }
  let title = String(u.searchParams.get('title') || '').replace(/[^\w ,.'-]/g, '').trim().slice(0, 60); // empty: Jarvis names it from what was said
  const ext = /mp4|m4a|aac/i.test(type) ? '.m4a' : /mpeg|mp3/i.test(type) ? '.mp3' : /wav/i.test(type) ? '.wav' : /ogg/i.test(type) ? '.ogg' : '.m4a';
  const up = storeUpload('recording' + ext, type || 'audio/mp4', body);
  reply(200, 'Got it. I am transcribing it now and will let you know when it is filed.');
  console.log(`recording: ${fmtSize(body.length)} received`);
  (async () => {
    const got = await up.ready, text = String(got.text || '').replace(/^Transcript:\s*/, '').trim();
    const words = text.split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w)).length;
    if (words < 3) { pushAll({ title: 'Jarvis · recording', body: 'That recording had no real speech in it, so I did not file it.', tag: 'rec' }); console.log('recording: no real speech, not filed'); return; }
    let summary = '';
    try {
      const ask = 'Summarise this recording for the owner\'s notes. First line: TITLE: a 3 to 7 word title for it. Then give: one line on what it was, then the key points, decisions, names, numbers, dates and any follow-ups, as short lines. No preamble.\n\nRECORDING:\n' + text.slice(0, 60000);
      const r = await streamChat([{ role: 'user', content: ask }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-rec-' + up.id }, () => {});
      summary = noDashes(String(r.text || '').trim());
      const tm = /^\s*\**\s*TITLE:?\s*\**\s*(.+)$/im.exec(summary); if (tm) { if (!title) title = tm[1].replace(/[*"]/g, '').trim(); summary = summary.replace(tm[0], '').trim(); }
    } catch (e) { console.log('recording summary failed:', e.message); }
    title = String(title || '').replace(/[^\w ,.'-]/g, '').trim().slice(0, 60) || 'Recording';
    const when = new Date(), stamp = when.toLocaleString('sv-SE').slice(0, 16).replace(':', ''), file = path.join(recDir(), `${stamp} ${title}.md`);
    fs.mkdirSync(recDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `# ${title}\nRecorded ${when.toLocaleString('en-CA', { dateStyle: 'full', timeStyle: 'short' })}\n\n## Summary\n${summary || '(no summary)'}\n\n## Transcript\n${text}\n`, { mode: 0o600 });
    const first = (summary.split('\n').find(l => l.trim()) || text.slice(0, 160)).replace(/[*_#`]+/g, '').replace(/^[\-\s]+/, '').replace(/^What it was:\s*/i, '');
    const mins = Math.round(words / 150);
    const line = `Recording filed: "${title}"${mins >= 1 ? ` (about ${mins} min of talk)` : ''}. ${first}`.slice(0, 400);
    remember('jarvis', line, 'recording · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'recording · ' + clock() });
    pushAll({ title: 'Jarvis · recording filed', body: line.slice(0, 180), tag: 'rec-' + up.id, url: '/?tab=chat' });
    console.log(`recording filed: ${text.length}ch transcript`);
  })().catch(e => console.log('recording failed:', e.message));
}
// ---- videos from a shared link (yt-dlp, user install in ~/.local/bin) ----
const YTDLP = path.join(os.homedir(), '.local', 'bin', 'yt-dlp');
const vttText = v => { const out = []; let last = ''; for (const l of String(v).split(/\r?\n/)) { const t = l.replace(/<[^>]+>/g, '').trim(); if (!t || /^(WEBVTT|Kind:|Language:|NOTE)/.test(t) || /-->/.test(t) || /^\d+$/.test(t)) continue; if (t !== last) out.push(t); last = t; } return out.join(' ').replace(/\s+/g, ' ').trim(); };
async function videoJob(url, how, ask, opts) {
  opts = opts || {};
  if (rest.on && !opts.quiet) exitRest('a video task came in'); // p169: background reading never wakes him
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jw-vid-'));
  const yd = (args, ms) => runBuf(YTDLP, ['--no-playlist', '--no-warnings', ...args, url], { timeout: ms || 120000, max: 64e6 });
  try {
    let info = {}; try { info = JSON.parse((await yd(['-J'], 60000)).toString('utf8')); } catch (e) { throw new Error('the link did not open (' + e.message.slice(0, 80) + ')'); }
    const title = String(info.title || info.description || 'Video').replace(/\s+/g, ' ').slice(0, 120), dur = Number(info.duration) || 0, who = info.uploader || info.channel || '';
    let transcript = '', source = '';
    await yd(['--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en.*,en', '--sub-format', 'vtt', '-o', path.join(work, 's.%(ext)s')]).catch(() => null);
    const vtt = fs.readdirSync(work).find(f => f.endsWith('.vtt'));
    if (vtt) { transcript = vttText(fs.readFileSync(path.join(work, vtt), 'utf8')); source = 'captions'; }
    let frames = [];
    if (how === 'watch') {
      await yd(['-f', 'bv*[height<=480]+ba/b[height<=480]/b', '--merge-output-format', 'mp4', '-o', path.join(work, 'v.%(ext)s')], 600000);
      const vf = fs.readdirSync(work).find(f => /^v\./.test(f)); if (!vf) throw new Error('the video did not download');
      const file = path.join(work, vf);
      if (!transcript) { transcript = await transcribeFile(file, {}).catch(() => ''); source = 'audio'; }
      const span = Math.min(dur || 60, 3600), n = Math.max(4, Math.min(12, Math.round(span / 15)));
      for (let i = 0; i < n; i++) { try { frames.push(await jpegOf(file, ['-ss', String((span * (i + 0.5) / n).toFixed(1))], 768)); } catch (_) { /* skip */ } }
    } else if (!transcript) {
      await yd(['-f', 'bestaudio/b', '-x', '--audio-format', 'm4a', '-o', path.join(work, 'a.%(ext)s')], 600000);
      const af = fs.readdirSync(work).find(f => /^a\./.test(f)); if (!af) throw new Error('no audio came down');
      transcript = await transcribeFile(path.join(work, af), {}).catch(() => ''); source = 'audio';
    }
    const brief = `A video ${OWNER} shared: "${title}"${who ? ' by ' + who : ''}${dur ? ', ' + fmtDur(dur) + ' long' : ''}. ${how === 'watch' ? frames.length + ' still frames from across the video are attached, in order. ' : ''}${ask ? 'He asks: ' + ask + ' ' : ''}Give him: one line on what it is, then the key points and anything useful or actionable, as short lines${how === 'watch' ? ', and what is shown on screen where it matters' : ''}. Plain words, no dashes. Last line exactly: TOPIC: two to four words naming the subject (reuse one of these if it fits: ${growthTopics().join('; ') || 'none yet'}).\n\nTRANSCRIPT (${source || 'none'}):\n${(transcript || '(no speech found)').slice(0, 40000)}`;
    let summary = '';
    try {
      const content = frames.length ? [{ type: 'text', text: brief }, ...frames.map(imagePart)] : brief;
      const r = await streamChat([{ role: 'user', content }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-video-' + crypto.randomBytes(3).toString('hex') }, () => {});
      summary = noDashes(String(r.text || '').trim());
    } catch (e) { summary = '(summary failed: ' + e.message.slice(0, 100) + ')'; }
    const tm = /^\s*\**TOPIC:?\**\s*(.+)$/im.exec(summary); let topic = '';
    if (tm) { topic = tm[1].replace(/[*.]+$/g, '').trim().slice(0, 60); summary = summary.replace(tm[0], '').trim(); }
    growthLog(title, topic, opts.quiet);
    const dirV = path.join(WORKSPACE, 'videos'); fs.mkdirSync(dirV, { recursive: true, mode: 0o700 });
    const safe = title.replace(/[^\w ,.'-]/g, '').trim().slice(0, 60) || 'Video';
    fs.writeFileSync(path.join(dirV, `${new Date().toLocaleString('sv-SE').slice(0, 16).replace(':', '')} ${safe}.md`), `# ${title}\n${url}\n${opts.quiet ? 'From YouTube watch history. ' : ("Shared by " + OWNER + ". ")}${who ? 'By ' + who + '. ' : ''}${dur ? fmtDur(dur) + ' long. ' : ''}Read by ${how === 'watch' ? 'watching (frames + transcript)' : 'transcript'}.\n\n## Summary\n${summary}\n\n## Transcript (${source || 'none'})\n${transcript || '(no speech found)'}\n`, { mode: 0o600 });
    const line = `Video: "${title}". ${summary}`.slice(0, 2500);
    if (!opts.quiet) {
      remember('jarvis', line, 'video · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'video · ' + clock() });
      pushAll({ title: 'Jarvis · ' + title.slice(0, 50), body: (summary.split('\n').find(l => l.trim()) || 'Summary is in Chat.').slice(0, 180), tag: 'video-' + Date.now(), url: '/?tab=chat' });
    }
    console.log(`video ${how}: ${dur}s, ${source || 'no'} transcript ${transcript.length}ch, ${frames.length} frames`);
    if (!opts.quiet) { const gist = noDashes(String(summary || '').split('\n').map(l => l.replace(/^[\s*#-]+/, '').trim()).filter(Boolean).slice(0, 3).join(' ')).slice(0, 420); setSettings({ news: [...(settings.news || []).filter(n => Date.now() - n.at < 3 * 864e5 && n.url !== url), { at: Date.now(), title, who, url, gist, shared: true }].slice(-10) }); } // p173: shared videos get discussed too
    return { title, who, summary, url }; // p169
  } finally { fs.rm(work, { recursive: true, force: true }, () => {}); }
}
// ---- curriculum (GROWTH.md in the workspace): topics of what the owner watches, weekly plan ----
const GROWTH = () => path.join(WORKSPACE, 'GROWTH.md');
function growthTopics() { try { const t = fs.readFileSync(GROWTH(), 'utf8').split('## Videos log')[1] || ''; return [...new Set(t.split('\n').map(l => (l.split(' | ')[2] || '').trim()).filter(Boolean))].slice(-30); } catch (_) { return []; } }
function growthLog(title, topic, fromHistory) {
  try { const f = GROWTH(); if (!fs.existsSync(f)) return; const line = `- ${new Date().toLocaleDateString('sv-SE')} | ${String(title).replace(/\|/g, '/').slice(0, 90)} | ${topic || 'untagged'}${fromHistory ? ' | history' : ''}\n`;
    let t = fs.readFileSync(f, 'utf8'); if (!/## Videos log/.test(t)) t += '\n## Videos log\n'; fs.writeFileSync(f, t.replace(/\s*$/, '\n') + line); } catch (e) { console.log('growth log failed:', e.message); }
}
async function weeklyPlan() {
  let g = ''; try { g = fs.readFileSync(GROWTH(), 'utf8'); } catch (_) { return 'no GROWTH.md'; }
  const dirV = path.join(WORKSPACE, 'videos'), weekAgo = Date.now() - 7 * 864e5;
  let notes = ''; try { notes = fs.readdirSync(dirV).filter(f => fs.statSync(path.join(dirV, f)).mtimeMs > weekAgo).map(f => fs.readFileSync(path.join(dirV, f), 'utf8').split('## Transcript')[0].slice(0, 1500)).join('\n---\n').slice(0, 20000); } catch (_) { /* none */ }
  const r = await streamChat([{ role: 'user', content: `You are Jarvis, ${OWNER}'s coach. Using his curriculum file and this week's video notes, write his plan for the coming week. Exactly three short lines: "Finish:" one module or topic to go deeper on (create the first track if there is a clear candidate), "Watch:" one specific thing to watch or read, "Do:" one small practical thing to do or build. Then one line naming any topic that has earned its own track. Plain words, no dashes, under 80 words.\n\nGROWTH.md:\n${g.slice(0, 8000)}\n\nTHIS WEEK'S VIDEOS:\n${notes || '(none shared this week)'}` }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-weekly-' + new Date().toLocaleDateString('sv-SE') }, () => {});
  const plan = noDashes(String(r.text || '').trim()); if (!plan) return 'empty';
  fs.appendFileSync(GROWTH(), `\n## Weekly plan ${new Date().toLocaleDateString('sv-SE')}\n${plan}\n`);
  remember('jarvis', 'Your plan for the week: ' + plan, 'weekly plan · ' + clock()); broadcast({ type: 'reply', text: 'Your plan for the week: ' + plan, meta: 'weekly plan · ' + clock() });
  pushAll({ title: 'Jarvis · your week', body: plan.split('\n')[0].slice(0, 180), tag: 'weekly', url: '/?tab=chat' });
  console.log('weekly plan written'); return 'ok';
}
setInterval(() => { const d = new Date(), today = d.toLocaleDateString('sv-SE'); if (d.getDay() === 0 && d.getHours() >= 19 && d.getHours() < 23 && settings.lastWeekly !== today) { setSettings({ lastWeekly: today }); weeklyPlan().catch(e => console.log('weekly plan failed:', e.message.slice(0, 120))); } }, 10 * 60e3).unref();
// ---- p169: news from channels he follows (default Atrioc Clips): new uploads are read, remembered, and kept to tell him ----
const NEWS_SEEN = path.join(dir, '.news-seen.json');
async function newsPull() {
  const chans = settings.newsChannels || ['https://www.youtube.com/@AtriocClips/videos', 'https://www.youtube.com/@theAIsearch/videos', 'https://www.youtube.com/@HowMoneyWorks/videos', 'https://www.youtube.com/@curiousrefuge/videos']; // p170: Atrioc (geopolitics, marketing, finance) + AI Search (AI news)
  let seen = {}; try { seen = JSON.parse(fs.readFileSync(NEWS_SEEN, 'utf8')); } catch (_) { /* first run */ }
  for (const ch of chans) {
    let entries = [];
    try { entries = (JSON.parse((await runBuf(YTDLP, ['--flat-playlist', '-J', '--playlist-end', '8', '--no-warnings', ch], { timeout: 120000, max: 32e6 })).toString('utf8')).entries || []).filter(e => e && e.id); }
    catch (e) { console.log('news: could not list ' + ch + ' (' + e.message.slice(0, 60) + ')'); continue; }
    const known = seen[ch] || null;
    if (!known) { seen[ch] = entries.map(e => e.id); console.log(`news: watching ${ch}, ${entries.length} existing videos marked as seen`); continue; }
    const fresh = entries.filter(e => !known.includes(e.id) && !/\/shorts\//.test(String(e.url || '')) && !(Number(e.duration) > 0 && Number(e.duration) < 90)).reverse();
    seen[ch] = [...new Set([...entries.map(e => e.id), ...known])].slice(0, 300);
    for (const e of fresh.slice(0, 4)) {
      try {
        const r = await videoJob('https://www.youtube.com/watch?v=' + e.id, 'transcript', '', { quiet: true });
        const gist = noDashes(String((r && r.summary) || '').split('\n').map(l => l.replace(/^[\s*#-]+/, '').trim()).filter(Boolean).slice(0, 3).join(' ')).slice(0, 420);
        const item = { at: Date.now(), title: (r && r.title) || e.title || 'New video', who: (r && r.who) || '', url: 'https://www.youtube.com/watch?v=' + e.id, gist };
        setSettings({ news: [...(settings.news || []).filter(n => Date.now() - n.at < 3 * 864e5), item].slice(-10) });
        console.log(`news: new video read and remembered: "${item.title.slice(0, 60)}"`); try { mindEvent(`a new video came out: "${item.title}"${item.who ? ' by ' + item.who : ''}`); } catch (_) {}
      } catch (err) { console.log('news: reading a new video failed (' + err.message.slice(0, 60) + ')'); }
    }
  }
  fs.writeFileSync(NEWS_SEEN, JSON.stringify(seen), { mode: 0o600 });
}
function newsContext() {
  const n = (settings.news || []).filter(x => Date.now() - x.at < 3 * 864e5); if (!n.length) return '';
  const line = x => `- "${x.title}"${x.who ? ' by ' + x.who : ''} (${new Date(x.at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}${x.offered ? ', already offered' : ''}): ${x.gist}`;
  return ("NEW VIDEOS FROM HIS CHANNELS AND ONES HE SHARED WITH YOU (reels, links from his video shortcut; already read and in your video notes). " + OWNER + " wants to discuss each new one with you to build his OWN knowledge. For one not yet offered, at a good moment (he is free, not gaming hard, not on a call): give the gist in one line, then ask one question that makes him think (what he makes of it, how it connects to something he knows). Listen, push back a little, add one thing he missed. Then add one line to GROWTH.md with what he took from it. Never offer the same one twice; one per conversation at most:\n") + n.map(line).join('\n');
}
function newsOffered(text) { // p173: a video counts as offered once its title words are said out loud
  const t = String(text || '').toLowerCase(); let changed = false;
  const news = (settings.news || []).map(x => { if (x.offered) return x; const w = String(x.title || '').toLowerCase().match(/[a-z0-9']{4,}/g) || []; const hit = w.filter(k => t.includes(k)).length;
    if (w.length && hit >= Math.min(2, w.length)) { changed = true; console.log(`news: offered "${x.title.slice(0, 50)}"`); return { ...x, offered: Date.now() }; } return x; });
  if (changed) setSettings({ news });
}
setTimeout(() => newsPull().catch(e => console.log('news failed: ' + e.message)), 90e3).unref();
setInterval(() => { if (settings.newsOn !== false) newsPull().catch(e => console.log('news failed: ' + e.message)); }, 30 * 60e3).unref();
// ---- watch memory: YouTube history (long-form only) every evening, then a digest into that day's memory file ----
const YT_COOKIES = path.join(dir, '.yt-cookies.txt'), YT_SEEN = path.join(dir, '.yt-seen.json');
async function ytHistoryPull() {
  if (!fs.existsSync(YT_COOKIES)) return 'no cookies';
  let seen = []; try { seen = JSON.parse(fs.readFileSync(YT_SEEN, 'utf8')); } catch (_) { /* first run */ }
  const out = await runBuf(YTDLP, ['--cookies', YT_COOKIES, '--flat-playlist', '-J', '--playlist-end', '50', '--no-warnings', ':ythistory'], { timeout: 180000, max: 64e6 });
  const entries = (JSON.parse(out.toString('utf8')).entries || []);
  const first = !seen.length;
  const fresh = entries.filter(e => e && e.id && !seen.includes(e.id) && !/\/shorts\//.test(String(e.url || '')) && !(Number(e.duration) > 0 && Number(e.duration) < 180));
  seen = [...new Set([...entries.map(e => e.id).filter(Boolean), ...seen])].slice(0, 3000);
  fs.writeFileSync(YT_SEEN, JSON.stringify(seen), { mode: 0o600 });
  if (first) { console.log('youtube history: first run, ' + entries.length + ' marked as already seen'); return 'baseline'; } // start from today, not years back
  let n = 0;
  for (const e of fresh.slice(0, 10)) { try { await videoJob('https://www.youtube.com/watch?v=' + e.id, 'transcript', '', { quiet: true }); n++; } catch (err) { console.log('youtube history item failed:', err.message.slice(0, 80)); } }
  console.log(`youtube history: ${entries.length} recent, ${fresh.length} new long-form, ${n} read`); return n + ' read';
}
async function watchDigest() {
  const dirV = path.join(WORKSPACE, 'videos'), today = new Date().toLocaleDateString('sv-SE');
  let files = []; try { files = fs.readdirSync(dirV).filter(f => f.startsWith(today) && f.endsWith('.md')); } catch (_) { return 'none'; }
  if (!files.length) return 'none';
  const parts = files.map(f => { const t = fs.readFileSync(path.join(dirV, f), 'utf8'); return t.split('## Transcript')[0].slice(0, 2500); }).join('\n\n---\n\n').slice(0, 30000);
  const r = await streamChat([{ role: 'user', content: `Write ${OWNER}'s memory entry for today about what he watched. These are summaries of the videos he shared or watched (YouTube history is long-form only). Give: the themes, the specific ideas or facts worth remembering, and anything he might act on. Short lines, plain words, no dashes, under 250 words.\n\n${parts}` }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-digest-' + today }, () => {});
  const text = noDashes(String(r.text || '').trim()); if (!text) return 'empty';
  const memDir = path.join(WORKSPACE, 'memory'); fs.mkdirSync(memDir, { recursive: true });
  fs.appendFileSync(path.join(memDir, today + '.md'), `\n\n## What ${OWNER} watched today (${files.length} video${files.length === 1 ? '' : 's'})\n${text}\n`);
  remember('jarvis', `Today's watch digest (${files.length} videos) is in my memory. ${text.split('\n')[0]}`.slice(0, 600), 'watch digest · ' + clock());
  pushAll({ title: 'Jarvis · today\'s watch digest', body: `${files.length} video${files.length === 1 ? '' : 's'} remembered. ${text.split('\n')[0]}`.slice(0, 180), tag: 'digest-' + today, url: '/?tab=chat' });
  console.log('watch digest: ' + files.length + ' videos'); return files.length + ' videos';
}
setInterval(() => { // 8 pm history pull, 9:30 pm digest, once a day each
  const d = new Date(), today = d.toLocaleDateString('sv-SE'), mins = d.getHours() * 60 + d.getMinutes();
  if (mins >= 20 * 60 && mins < 23 * 60 && settings.lastYtPull !== today) { setSettings({ lastYtPull: today }); ytHistoryPull().catch(e => console.log('youtube history failed:', e.message.slice(0, 120))); }
  if (mins >= 21 * 60 + 30 && mins < 23 * 60 && settings.lastDigest !== today) { setSettings({ lastDigest: today }); watchDigest().catch(e => console.log('watch digest failed:', e.message.slice(0, 120))); }
}, 5 * 60e3).unref();
const askAudio = new Map(); setInterval(() => { for (const [k, v] of askAudio) if (Date.now() - v.at > 300000) askAudio.delete(k); }, 60000).unref();
let lastAskQ = { q: '', at: 0 };
/* R1-07 repeat guard start */
const ASK_REPEAT_MS = 90000, ASK_AGAIN_MS = 300000;
const ASK_HEAR = "i (?:couldnt|didnt|cant|could not|did not|cannot) (?:hear|catch)(?: (?:that|you|it|what you said))?";
const ASK_AGAIN_RE = new RegExp('^(?:(?:wait|sorry|jarvis|hey|um|uh|ok|okay|yo)\\s+)*(?:say (?:that|it) again|repeat(?: that| it| yourself)?|come again|what did you (?:just )?say|again|pardon|one more time|' + ASK_HEAR + ')(?:\\s+(?:please|jarvis|sorry|' + ASK_HEAR + '))*$');
function askNorm(q) { return String(q || '').toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
function askRepeatKind(q, L, now) { /* 'again' = he asked to hear the last answer, 'resend' = the Shortcut sent the same words again, 'loop' = it did it twice, 'wait' = the first answer is still being made, '' = a new turn */
  const n = askNorm(q), words = n ? n.split(' ').length : 0;
  if (words && words <= 8 && ASK_AGAIN_RE.test(n) && L.answer && now - (L.doneAt || 0) < ASK_AGAIN_MS) return (L.agains || 0) >= 3 && now - (L.againAt || 0) < ASK_REPEAT_MS ? 'loop' : 'again';
  if (words < 4 || n !== L.n || now - (L.last || L.at || 0) > ASK_REPEAT_MS) return '';
  if (!L.ok) return 'wait';
  return L.reps >= 1 ? 'loop' : 'resend';
}
/* R1-07 repeat guard end */
const ASK_BYE = /^\s*(ok(ay)?[, ]+)?(thanks?( you)?[, ]*)?((that'?s|that is) (all|it)( for now)?|bye( bye)?|good ?bye|good ?night|see (you|ya)|never ?mind|nevermind|stop|cancel|no thanks?|nothing|i'?m good|all good|done|exit|quit)( jarvis)?[.! ]*$/i; // the iPhone re-sends the last dictation when nothing is said
const shortVoice = new Map(); // short spoken lines, voiced once
let askQuietAt = 0, askQuietN = 0;
// ---- p136 phone actions: what the Jarvis Shortcut does on the iPhone after a reply (the helper shortcut "Jarvis Actions" runs each) ----
const PHONE_TYPES = { alarm: 'set', alarm_off: 'set', timer: 'set', stopwatch: 'set', reminder: 'set', calendar_add: 'set', calendar_find: 'read', open_url: 'look', web_search: 'look', safari: 'look', directions: 'nav', travel_time: 'read', music: 'set', now_playing: 'read', home: 'set', focus: 'set', clipboard: 'set', notify: 'look', screenshot_to_jarvis: 'look', screen_to_jarvis: 'look', location: 'read', create_image: 'look', find_contact: 'read', imessage: 'contact', whatsapp_message: 'contact', whatsapp_photo: 'contact', call: 'contact', facetime: 'contact' };
const PHONE_TALK = new Set(['calendar_find', 'travel_time', 'now_playing', 'location', 'find_contact', 'screenshot_to_jarvis', 'screen_to_jarvis']); // results Jarvis should say out loud
const PHONE_END = new Set(['call', 'facetime', 'directions', 'open_url', 'web_search']); // these take him out of the voice loop
const PHONE_FIELDS = ['to', 'phone', 'text', 'time', 'label', 'minutes', 'op', 'value', 'query', 'url', 'title', 'start', 'end', 'location', 'notes', 'list', 'when', 'mode', 'app', 'scene', 'focus', 'on', 'prompt', 'style', 'source', 'video', 'count', 'ask'];
const PHONE_OWNER = /^(me|myself|the owner|owner)$/i;
let phonePending = null, phoneEndAfter = 0; const phoneIssued = new Map(), phoneNotes = [], phoneSent = [];
const PHONE_YES_RE = /^\s*(?:(?:yes|yeah|yep|yup|ya|sure|ok|okay|do it|send it|send|go ahead|go for it|confirm|confirmed|please do|please|correct|that'?s right|right|absolutely|definitely|call (?:him|her|them)|call|to (?:him|her|them)|now|thanks|thank you|jarvis|sounds good|perfect)[\s,.!]*)+$/i; // the WHOLE reply must be a yes: "Okay, what's the weather" is not
function phoneYes(q) { const t = String(q || '').trim(); return t.length <= 60 && PHONE_YES_RE.test(t) && !/^\s*(?:(?:please|thanks|thank you|jarvis|now|right)[\s,.!]*)+$/i.test(t); }
function phoneTime(x) { const m = /^\s*(\d{1,2})(?:[:.h](\d{2}))?\s*(?:([ap])\.?\s*m?\.?)?\s*$/i.exec(String(x || '')); if (!m) return ''; let h = +m[1]; const mi = +(m[2] || 0); if (m[3]) h = h % 12 + (/p/i.test(m[3]) ? 12 : 0); if (h > 23 || mi > 59) return ''; return `${h % 12 || 12}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; }
function phoneWhen(x) { const d = new Date(String(x || '').trim().replace(/^(\d{4}-\d\d-\d\d)T/, '$1 ')); return isNaN(d) ? null : d; }
function phoneFmt(d) { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; }
function phoneLabel(a) { const to = a.to || 'someone', t = a.text ? ` "${cutAt(a.text, 80)}"` : '';
  switch (a.type) {
    case 'imessage': return `text${t} to ${to}`; case 'whatsapp_message': return `WhatsApp${t} to ${to}`; case 'whatsapp_photo': return `WhatsApp photo to ${to}`;
    case 'call': return `call to ${to}`; case 'facetime': return `FaceTime to ${to}`; case 'alarm': return `alarm for ${a.time}${a.label ? ' (' + a.label + ')' : ''}`;
    case 'timer': return `${a.minutes} minute timer`; case 'directions': return `directions to ${to}`; case 'travel_time': return `travel time to ${to}`;
    case 'calendar_add': return `calendar event "${a.title}" at ${a.start}`; case 'calendar_find': return 'his upcoming calendar events'; case 'find_contact': return `contact card for ${to}`;
    case 'safari': return `Safari ${String(a.op || '').replace(/_/g, ' ')}${a.url ? ' ' + a.url : a.query ? ' ' + a.query : a.text ? ' ' + a.text : ''}`;
    default: return a.type.replace(/_/g, ' ') + (a.query ? ' ' + a.query : a.url ? ' ' + a.url : t); } }
function phoneAsk(a) { const to = a.to, t = a.text;
  if (a.type === 'imessage') return `Send "${t}" to ${to} by text?`;
  if (a.type === 'whatsapp_message') return `Send "${t}" to ${to} on WhatsApp?`;
  if (a.type === 'whatsapp_photo') return `Send ${a.source === 'screenshot' ? 'a screenshot of your screen' : 'your latest photo'} to ${to} on WhatsApp${t ? ` with "${t}"` : ''}?`;
  return a.type === 'call' ? `Call ${to} now?` : `FaceTime ${to} now?`; }
function phoneSame(a, b) { const n = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim(); return !!(a && b) && a.type === b.type && n(a.to) === n(b.to) && n(a.text) === n(b.text) && n(a.source) === n(b.source); }
const PHONE_OK_DEFAULT = ['alarm', 'timer', 'reminder', 'calendar_add', 'calendar_find', 'music', 'now_playing', 'travel_time', 'location', 'clipboard', 'safari', 'focus', 'screen_to_jarvis', 'find_contact', 'imessage', 'call']; // whatsapp_message is added (settings.phoneTypes) once his shortcut uses the real WhatsApp action, not Messages
const phoneOk = type => new Set(Array.isArray(settings.phoneTypes) && settings.phoneTypes.length ? settings.phoneTypes : PHONE_OK_DEFAULT).has(type); // what his Jarvis Shortcut can actually run
function phoneQueue(ph, act) { act.id = crypto.randomBytes(4).toString('hex'); if (PHONE_END.has(act.type) || (act.type === 'safari' && !/^(list_tabs|close_tab)$/.test(act.op || ''))) act.end = '1'; /* p143: Safari in front ends the voice chat */ ph.actions.push(act); phoneIssued.set(act.id, { a: act, at: Date.now() }); while (phoneIssued.size > 40) phoneIssued.delete(phoneIssued.keys().next().value); return act; }
function phoneDo(a, ctx) {
  const ph = ctx && ctx.phone, type = (t => t === 'screenshot_to_jarvis' ? 'screen_to_jarvis' : t)(String(a.type || '').toLowerCase().trim()), kind = PHONE_TYPES[type]; // one screenshot action in his shortcut
  if (!ph) return ("phone_do only works while " + OWNER + " is talking to you through the Jarvis Shortcut on his iPhone. Use send_to_phone, send_text or reminder_set instead.");
  if (!kind) return `Unknown phone action "${type}". Use one of: ${Object.keys(PHONE_TYPES).join(', ')}.`;
  if (!phoneOk(type)) return `His Jarvis Shortcut cannot do "${type}" yet. Tell him so plainly and offer another way if there is one (send_text, reminder_set, the laptop screen).`;
  if (ph.actions.length >= 1) return 'One phone action per reply: this one has to wait. Finish this reply, then do it on the next turn.';
  if (ph.drive && (kind === 'look' || type === 'whatsapp_photo')) return 'Not while he is driving: that needs his eyes on the phone. Offer to do it when he has parked, or send it to his phone for later with send_to_phone.';
  const act = { type };
  for (const k of PHONE_FIELDS) if (a[k] !== undefined && a[k] !== null && String(a[k]).trim() !== '') act[k] = (k === 'url' ? String(a[k]).trim() : noDashes(String(a[k]).trim())).slice(0, k === 'text' || k === 'prompt' ? 1000 : 300);
  if (type === 'alarm') { act.time = phoneTime(act.time); if (!act.time) return 'I need the alarm time, like 7:00 AM.'; }
  if (type === 'timer') { const m = Number(act.minutes); if (!(m > 0 && m <= 1440)) return 'I need the timer length in minutes.'; act.minutes = String(Math.round(m * 100) / 100); }
  if (type === 'stopwatch' && !/^(start|stop|lap|reset)$/i.test(act.op || '')) return 'Stopwatch op must be start, stop, lap or reset.';
  if (type === 'music' && !/^(play|pause|next|previous|volume)$/i.test(act.op || '')) return 'Music op must be play, pause, next, previous or volume (value 0 to 100).';
  if ((type === 'reminder' || type === 'clipboard' || type === 'notify') && !act.text) return 'I need the text.';
  if (type === 'reminder' && act.when) { const d = phoneWhen(act.when); if (!d) return 'I need the reminder time as a date and time, like 2026-11-21 15:00.'; act.when = phoneFmt(d); }
  if (type === 'calendar_add') { const d = phoneWhen(act.start); if (!act.title || !d) return 'I need the event title and its start as a date and time, like 2026-11-21 15:00.';
    const e = phoneWhen(act.end), mins = Number(act.minutes) > 0 ? Number(act.minutes) : 60; act.start = phoneFmt(d); act.end = phoneFmt(e && e > d ? e : new Date(d.getTime() + mins * 60000)); delete act.minutes; }
  if (type === 'calendar_find') act.count = String(Math.min(20, Math.max(1, Math.round(Number(act.count) || 8))));
  if ((type === 'open_url') && !/^https?:\/\/\S+$/i.test(act.url || '')) return 'I need a full https link.';
  if ((type === 'web_search') && !act.query) return 'I need what to search for.';
  if (type === 'safari') { act.op = String(act.op || '').toLowerCase().trim().replace(/[ -]+/g, '_'); if (!/^(open|search|new_tab|private_tab|list_tabs|switch_tab|close_tab|read_page|reader)$/.test(act.op)) return 'Safari op must be one of: open, search, new_tab, private_tab, list_tabs, switch_tab, close_tab, read_page, reader'.replace(/[|]/g, ', ');
    if (act.op === 'open' && !/^https?:[/][/][^ ]+$/i.test(act.url || '')) return 'I need a full https link.'; if (act.op === 'search' && !act.query) return 'I need what to search for.'; if ((act.op === 'switch_tab' || act.op === 'close_tab') && !act.text) return 'I need a word from the tab title.'; }
  if ((type === 'directions' || type === 'travel_time') && !act.to) return 'I need where to.';
  if (type === 'directions') { act.mode = /^(walking|transit|cycling)$/i.test(act.mode || '') ? act.mode.toLowerCase() : 'driving'; act.app = /^(google|waze)$/i.test(act.app || '') ? act.app.toLowerCase() : 'maps'; }
  if (type === 'create_image' && !act.prompt) return 'I need what the picture should show.';
  if ((type === 'find_contact' || kind === 'contact') && !act.to) return 'I need who.';
  if ((type === 'imessage' || type === 'whatsapp_message') && !act.text) return 'I need the message text.';
  if (type === 'whatsapp_photo') act.source = act.source === 'screenshot' ? 'screenshot' : 'latest';
  if (type === 'facetime') act.video = /^(false|0|no|audio)$/i.test(act.video || '') ? '0' : '1';
  if (kind === 'contact' && !PHONE_OWNER.test(act.to)) { // anyone but the owner: held until he says yes to the exact words
    if (phoneSent.some(x => phoneSame(x.a, act) && Date.now() - x.at < 180000)) return 'That exact one already went out a moment ago. Not doing it twice.';
    const ok = a.confirmed === true && phonePending && phoneSame(phonePending.a, act) && Date.now() - phonePending.at < 180000 && phoneYes(ph.q);
    if (!ok) { phonePending = { a: act, at: Date.now() }; console.log('phone: holding ' + type + ' for a yes'); return `Not done. Nothing goes to ${act.to} until ${OWNER} says yes. Ask him exactly this and stop: "${phoneAsk(act)}"`; }
    phonePending = null; act.confirmed = '1'; phoneSent.push({ a: act, at: Date.now() }); if (phoneSent.length > 20) phoneSent.shift();
  }
  phoneQueue(ph, act); console.log('phone: queued ' + type);
  if (PHONE_TALK.has(type)) return `Queued on his iPhone (${phoneLabel(act)}). The phone sends the answer back in a moment and you will get it as [phone results]. For now say one short line like "Let me check."`;
  if (act.confirmed) return `${OWNER} said yes: the ${phoneLabel(act)} goes out right after your reply. Say only "Sending it." or "Calling now."`;
  return `Queued on his iPhone: ${phoneLabel(act)}. It runs right after your reply and the phone reports back, so say one short line like "Setting that now." (not that it is done; you will hear the result).`;
}
function phoneOut(ph, bye) { if (!ph || !ph.actions.length) return {}; const actions = ph.actions.splice(0); if (bye || actions.some(x => x.end)) phoneEndAfter = Date.now();
  console.log('ask hook: phone actions ' + actions.map(x => x.type).join(', '));
  const a0 = actions[0], flat = { act: a0.type, act_id: a0.id, act_confirmed: a0.confirmed ? '1' : '0', act_stop: a0.end ? '1' : '0' }; // flat keys: easy for the Shortcut to read
  for (const k of PHONE_FIELDS) if (a0[k] !== undefined && a0[k] !== null && String(a0[k]) !== '') flat['act_' + k] = String(a0[k]);
  return { actions, ...flat, end: undefined }; } // the loop ends after the result post instead
function phoneFollow(mode) { const now = Date.now(), notes = phoneNotes.splice(0).filter(n => now - n.at < 30 * 60e3).map(n => n.t);
  return (notes.length ? `(Phone updates since last time: ${notes.join(' ')}) ` : '') + (mode === 'result' ? ("(This is the result of the phone actions you queued, not " + OWNER + " talking. Tell him what matters in one or two short spoken sentences. Do not queue the same action again.) ") : ''); }
function phoneResults(extra, pic) { // the Shortcut's report: an array of {id, type, ok, detail}, or text lines "id|type|ok|detail"
  let rows = extra.results;
  if (typeof rows === 'string') { let t = rows.trim(); if ((t.match(/(^|[|])[ ]*[0-9a-f]{8}[ ]*([|]|$)/gim) || []).length === 1 && !/^[[{]/.test(t)) t = t.split(String.fromCharCode(10)).map(x => x.trim()).filter(Boolean).join(', '); /* p146: one action, multi-line detail */ try { rows = JSON.parse(t); } catch (_) { rows = t.split(/\r?\n/).filter(l => l.includes('|')).map(l => { let f = l.split('|').map(x => x.trim()); const k = f.findIndex(x => /^[0-9a-f]{8}$/i.test(x)); if (k > 0) f = [f[k], ...f.slice(0, k), ...f.slice(k + 1)]; const [id, type, ok, ...d] = f; return { id, type, ok, detail: d.join('|') }; }); /* any field order: the Shortcut builder may shuffle them */ } }
  if (!Array.isArray(rows)) rows = rows && typeof rows === 'object' ? [rows] : [];
  const talk = [];
  for (const r of rows.slice(0, 6)) {
    const id = String(r.id || '').trim(), it = phoneIssued.get(id), a = it ? it.a : { type: String(r.type || '').trim() }, good = /^(1|yes|true|ok|done)$/i.test(String(r.ok || '').trim());
    const detail = String(r.detail || '').replace(/\s+/g, ' ').trim().slice(0, 2500), what = phoneLabel(a);
    console.log(`phone result: ${a.type} ${good ? 'ok' : 'FAILED'}${detail ? ' (' + detail.slice(0, 60) + ')' : ''}`);
    if (good) alarmRecord(a); /* R2-08 */
    if (!good) talk.push(`The ${what} did NOT work${detail ? ': ' + detail : ''}.`);
    else if (a.type === 'safari' && a.op === 'list_tabs') talk.push(`His open Safari tabs: ${detail || 'none came back'}. Tell him briefly.`);
    else if (a.type === 'screen_to_jarvis' || a.type === 'screenshot_to_jarvis') talk.push(pic ? `Here is a screenshot of his phone screen (attached, with where it is saved)${a.ask ? '. He wants: ' + a.ask : ''}.` : `His phone screenshot did not come through, so you cannot see his screen. Say so plainly${a.ask ? ' (he wanted: ' + a.ask + ')' : ''}.`);
    else if (PHONE_TALK.has(a.type)) talk.push(a.type === 'screenshot_to_jarvis' ? `Here is a screenshot of his screen${a.ask ? '. He wants: ' + a.ask : ''}.` : `${what}: ${detail || 'nothing came back'}${a.ask ? ' (he wants: ' + a.ask + ')' : ''}.`);
    else phoneNotes.push({ t: `The ${what} is done.`, at: Date.now() });
    if (it) phoneIssued.delete(id);
  }
  const end = Date.now() - phoneEndAfter < 180000; if (end) phoneEndAfter = 0;
  return { talk: talk.length ? '[phone results] ' + talk.join(' ') : '', end };
} // the shortcut's silent rounds: the first keeps listening, a second in a row ends the chat
function safeMeta(t, l, qq) { try { return shortcutMeta(t, l, qq); } catch (_) { return { title: 'Jarvis', brief: cutAt(plainLine(displayText(t)), 180) }; } }
const askCards = new Map(); setInterval(() => { for (const [k, v] of askCards) if (Date.now() - v.at > 24 * 3600e3) askCards.delete(k); }, 600000).unref();
function plainLine(t) { return String(t || '').replace(/\*\*?|__|`/g, '').replace(/^\s*(#+|[-*•]|\d+[.)])\s+/gm, '').replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1').replace(/\s+/g, ' ').trim(); }
function cutAt(t, n) { if (t.length <= n) return t; return t.slice(0, n).replace(/\s+\S*$/, '').replace(/[,;:]$/, '') + '...'; }
function mdLite(t) { // the answer as simple HTML: headings, lists, bold, code, links
  const e = x => x.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inl = x => e(x).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\[([^\]]+)\]\((https:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  const out = []; let list = null, para = [];
  const flush = () => { if (para.length) { out.push('<p>' + para.map(inl).join(' ') + '</p>'); para = []; } if (list) { out.push(`<${list.tag}>` + list.items.map(i => '<li>' + inl(i) + '</li>').join('') + `</${list.tag}>`); list = null; } };
  for (const line of String(t || '').split('\n')) {
    const h = /^\s*#{1,4}\s+(.*)$/.exec(line), ul = /^\s*[-*•]\s+(.*)$/.exec(line), ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) { flush(); continue; }
    if (h) { flush(); out.push('<h2>' + inl(h[1]) + '</h2>'); continue; }
    if (ul || ol) { const tag = ul ? 'ul' : 'ol'; if (para.length || (list && list.tag !== tag)) flush(); if (!list) list = { tag, items: [] }; list.items.push((ul || ol)[1]); continue; }
    if (list) flush(); para.push(line.trim());
  }
  flush(); return out.join('\n');
}
const IMG_EXT = /\.(png|jpe?g|webp|gif|heic)$/i;
function shortcutMeta(text, last, q) { // what the shortcut shows: headline, body, picture, files, and a card for long answers
  const shown = displayText(text), flat = plainLine(shown);
  const m = /^(.{8,140}?[.!?])(\s+|$)([\s\S]*)$/.exec(flat), rest = m ? m[3].trim() : '';
  let title = 'Jarvis', brief = cutAt(flat, 180);
  if (m && rest) { const c = /^([^:]{6,60}):\s/.exec(m[1]); title = c ? c[1] : cutAt(m[1].replace(/[.]$/, ''), 64); brief = cutAt(c ? m[1].slice(c[0].length) + ' ' + rest : rest, 180); }
  brief = brief.charAt(0).toUpperCase() + brief.slice(1);
  const files = [], cards = (last && last.files) || [];
  for (const c of cards.slice(0, 4)) { const f = outbox[c.id]; if (f && PUBLIC_URL) files.push({ name: f.name, url: fileLink(f, 7), image: IMG_EXT.test(f.name) }); }
  const img = files.find(f => f.image), meta = { title, brief, image: img ? img.url : '', files: files.map(f => ({ name: f.name, url: f.url })) };
  const long = shown.length > 260 || /\n\s*([-*•]|\d+[.)])\s/.test(shown) || files.length > 0;
  if (long && PUBLIC_URL) {
    const tk = crypto.randomBytes(16).toString('hex'), e = x => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const when = new Date().toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
    const fileRows = files.map(f => f.image ? `<a class="pic" href="${e(f.url)}"><img src="${e(f.url)}" alt="${e(f.name)}"></a>` : `<a class="file" href="${e(f.url)}"><span class="fi">${e((f.name.split('.').pop() || 'file').slice(0, 4).toUpperCase())}</span><span class="fn">${e(f.name)}</span><span class="go">Open</span></a>`).join('');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${e(title === 'Jarvis' ? 'Jarvis' : title)}</title><style>
:root{--bg:#f6f6f3;--card:#fff;--tx:#1d1d1b;--mu:#6b6a65;--ln:rgba(0,0,0,.09);--ac:#2f6fdb;--chip:#eef3fc}
@media (prefers-color-scheme:dark){:root{--bg:#0b0c0e;--card:#16181b;--tx:#ecebe6;--mu:#9a9993;--ln:rgba(255,255,255,.1);--ac:#7fb0ff;--chip:#1c2636}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:17px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;padding:max(18px,env(safe-area-inset-top)) 16px 40px}
.top{display:flex;align-items:center;gap:10px;margin:4px 2px 14px}.jv{width:30px;height:30px;border-radius:9px;background:var(--chip);color:var(--ac);display:flex;align-items:center;justify-content:center;font-weight:600;font-size:15px}
.who{font-weight:600}.when{color:var(--mu);font-size:14px;margin-left:auto}
.q{color:var(--mu);font-size:15px;margin:0 2px 12px}
.card{background:var(--card);border:1px solid var(--ln);border-radius:18px;padding:16px 18px}
h1{font-size:22px;line-height:1.3;margin:0 0 8px;font-weight:600}h2{font-size:17px;margin:18px 0 6px;font-weight:600}
p{margin:0 0 10px}ul,ol{margin:0 0 10px;padding-left:22px}li{margin:4px 0}code{font:15px ui-monospace,Menlo,monospace;background:var(--chip);padding:1px 5px;border-radius:5px}a{color:var(--ac)}
.files{display:flex;flex-direction:column;gap:8px;margin-top:14px}.file{display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid var(--ln);border-radius:12px;text-decoration:none;color:var(--tx);background:var(--card)}
.fi{font-size:11px;font-weight:600;color:var(--ac);background:var(--chip);border-radius:6px;padding:4px 6px;min-width:38px;text-align:center}.fn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.go{color:var(--ac);font-size:15px}
.pic img{width:100%;border-radius:14px;display:block;border:1px solid var(--ln)}
</style></head><body><div class="top"><div class="jv">J</div><span class="who">Jarvis</span><span class="when">${e(when)}</span></div>
${q ? `<div class="q">You asked: ${e(cutAt(plainLine(q), 140))}</div>` : ''}<div class="card">${title !== 'Jarvis' ? `<h1>${e(title)}</h1>` : ''}${mdLite(m && rest && title !== 'Jarvis' ? shown.replace(/^[^.!?\n]{8,140}[.!?]\s*/, '') : shown)}</div>
${fileRows ? `<div class="files">${fileRows}</div>` : ''}</body></html>`;
    askCards.set(tk, { html, at: Date.now() }); if (askCards.size > 60) askCards.delete(askCards.keys().next().value);
    meta.card = `${PUBLIC_URL}/api/ask-card?t=${tk}`;
  }
  return meta;
}
function handleAsk(req, res, u) {
  const reply = (code, body, type, extra) => { if (!res.headersSent) res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...(extra || {}) }).end(body); };
  const now = Date.now(); if (now - askFails.since > 10 * 60e3) { askFails.n = 0; askFails.since = now; }
  if (askFails.n >= 10) { req.resume(); reply(429, 'Too many tries'); return; }
  if (!safeEq(String(u.searchParams.get('key') || ''), ASK_KEY)) { askFails.n++; req.resume(); reply(403, 'Wrong key'); return; }
  const chunks = []; let size = 0, dead = false;
  req.on('data', d => { if (dead) return; size += d.length; if (size > (/^(record)$/.test(u.searchParams.get('mode') || '') ? MAX_UPLOAD : 15e6)) { dead = true; reply(413, 'That is too big.'); req.destroy(); } else chunks.push(d); });
  req.on('aborted', () => { dead = true; });
  req.on('end', async () => {
    if (dead) return;
    if (u.searchParams.get('mode') === 'record') { takeRecording(Buffer.concat(chunks), String(req.headers['content-type'] || ''), u, reply); return; }
    const raw = Buffer.concat(chunks).toString('utf8'), ct = String(req.headers['content-type'] || '');
    let q = u.searchParams.get('q') || '', extra = {};
    try {
      if (/json/i.test(ct)) { const j = JSON.parse(raw || '{}'); q = j.q || j.text || q; extra = j; }
      else if (/urlencoded/i.test(ct)) q = new URLSearchParams(raw).get('q') || q;
      else if (/multipart/i.test(ct)) { const m = /name="q"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)\r?\n--/i.exec(raw); if (m) q = m[1]; }
      else if (raw.trim()) q = raw;
    } catch (_) { /* keep what we have */ }
    q = String(q || '').trim().slice(0, 4000);
    const mode = String(u.searchParams.get('mode') || extra.mode || '').toLowerCase();
    if (mode === 'video') { // a shared YouTube / Instagram link
      const link = String(extra.url || q || '').match(/https?:\/\/\S+/); const how = String(extra.how || u.searchParams.get('how') || 'transcript').toLowerCase().startsWith('w') ? 'watch' : 'transcript';
      if (!link) { reply(400, 'Share a video link.'); return; }
      reply(200, how === 'watch' ? 'Got it. Watching the video now; I will send you the rundown.' : 'Got it. Getting the transcript now; I will send you the summary.');
      videoJob(link[0], how, String(extra.ask || '').slice(0, 1000)).catch(e => { console.log('video job failed:', e.message); pushAll({ title: 'Jarvis · video', body: 'Could not read that video: ' + String(e.message).slice(0, 140), tag: 'video' }); });
      return;
    }
    if (mode === 'claude') { // p142: straight to Claude's session, word for word (Claude Check / Tell Claude Shortcuts)
      const t = noDashes(String(q || '').trim()).slice(0, 4000), fj = u.searchParams.get('fmt') === 'json';
      if (!t) { reply(400, 'Nothing to send to Claude.'); return; }
      askClaude({ question: t, owner_said: t, needs_approval: false, context: 'Sent straight from his iPhone with a Shortcut (not through Jarvis). Reply with claude-report.sh when done.' });
      console.log('ask hook: sent straight to Claude'); reply(200, fj ? JSON.stringify({ text: 'Sent to Claude.' }) : 'Sent to Claude.', fj ? 'application/json' : undefined); return;
    }
    if (mode === 'snap') { // a fresh room-camera picture for the phone
      try { const jpg = await CAM.snapshot(); console.log('ask hook: camera snapshot sent'); reply(200, jpg, 'image/jpeg'); } catch (e) { reply(500, 'The camera did not answer.'); }
      return;
    }
    if (mode === 'result' && extra.clip && !/screen(shot)?_to_jarvis/.test(JSON.stringify(extra.results || ''))) delete extra.clip; // p145: an old screenshot rides along with other results
    if (extra.clip && !extra.image) { // the shortcut's screen picture arrives in clip as base64: use it as a picture, not as text
      const c = String(extra.clip).trim().replace(/^data:image\/[a-z+]+;base64,/i, '');
      if (/^(iVBORw0KGgo|\/9j\/|UklGR|R0lGOD|AAAA)/.test(c) && /^[A-Za-z0-9+\/=\s]+$/.test(c.slice(0, 4000))) { if (c.length * 0.75 < 1500) { delete extra.clip; console.log('ask hook: screen picture was empty, ignored'); } else { extra.image = c; delete extra.clip; console.log('ask hook: screen picture received (' + Math.round(c.length * 0.75 / 1024) + ' KB)'); } } }
    if (extra.clip) q = `${q || 'Help me with this.'}

Text I copied:
"""${String(extra.clip).slice(0, 12000)}"""`;
    const files = [];
    if (extra.image) { try { const up = storeUpload('screenshot.png', 'image/png', Buffer.from(String(extra.image).replace(/^data:[^,]*,/, ''), 'base64')); if (up && up.id) files.push(up.id); if (!q) q = 'What is this, and what should I do about it?'; } catch (_) { /* skip the picture */ } }
    const audio = u.searchParams.get('voice') === '1';
    const laptop = u.searchParams.get('where') === 'laptop' && !inQuietHours(); // answer out loud on the laptop at home (never in quiet hours)
    const json = u.searchParams.get('fmt') === 'json';
    const phone = { actions: [], q: '', drive: u.searchParams.get('drive') === '1', forceEnd: false }; // p136: what the iPhone does after this reply
    const speak = async (text, last) => {
      if (json) { // the words for the screen now, and a one-time link for the voice (made in parallel; the link waits for it)
        let link = '';
        if (/^Typed\.$/.test(text)) { reply(200, JSON.stringify({ text, audio: '', title: 'Jarvis', brief: '' }), 'application/json'); return; }
        try { const tk = crypto.randomBytes(16).toString('hex'); const ck = text.length <= 40 ? settings.voice + '|' + text : '', p = (ck && shortVoice.get(ck)) || (lastAskQ.audio && text === lastAskQ.answer && (console.log('ask hook: replaying cached audio'), lastAskQ.audio)) || remoteTTS(text.slice(0, 700), settings.voice).then(v => wav16(v.samples, v.sampleRate)); if (ck && !shortVoice.has(ck)) { shortVoice.set(ck, p); p.catch(() => shortVoice.delete(ck)); } p.catch(e => console.log('ask hook voice failed:', e.message)); askAudio.set(tk, { p, at: Date.now() }); if (lastAskQ.answer && text === lastAskQ.answer && !lastAskQ.audio) { const L = lastAskQ; L.audio = p; p.catch(() => { if (L.audio === p) L.audio = null; }); } /* R2-07: keep the last answer's clip */ link = `${PUBLIC_URL}/api/ask-audio?t=${tk}`;
          const bye = phone.forceEnd || ASK_BYE.test(q || '') || (/\b(good ?night|goodbye|bye|talk (to you )?(later|soon)|take care)\b/i.test(text) && !/\?\s*$/.test(text));
          let meta = {}; try { meta = shortcutMeta(text, last, mode ? '' : q); } catch (e) { console.log('ask hook: no card (' + e.message + ')'); }
          if (phone.drive) { meta.card = ''; meta.image = ''; } // driving: nothing to look at (phone.drive: speak() also runs before `drive` exists)
          reply(200, JSON.stringify({ text, audio: link, ...(bye ? { end: true } : {}), ask: /\?\s*$/.test(text), ...meta, ...phoneOut(phone, bye) }), 'application/json'); return; } catch (e) { console.log('ask hook voice failed:', e.message); }
        reply(200, JSON.stringify({ text, audio: link, title: 'Jarvis', brief: cutAt(plainLine(displayText(text)), 180), ...phoneOut(phone, false) }), 'application/json'); return;
      }
      if (!audio) { reply(200, text); return; }
      try { const v = await remoteTTS(text.slice(0, 700), settings.voice); reply(200, wav16(v.samples, v.sampleRate), 'audio/wav'); }
      catch (e) { console.log('ask hook voice failed:', e.message); reply(200, text); }
    };
    if (mode === 'briefing') {
      if (busy) { await speak('One moment, I am busy with something else.'); return; }
      const t0 = Date.now();
      try { await briefingTurn('asked', null, { speak: laptop, playHere: false, voice: settings.voice, test: false }, 'briefing'); } catch (e) { console.log('ask hook briefing failed:', e.message); }
      const b = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0);
      console.log('ask hook: briefing (' + (laptop ? 'laptop' : 'phone') + ')');
      if (laptop && json) { reply(200, JSON.stringify({ text: b ? b.text : '', audio: '', ...safeMeta(b ? b.text : '', b, '') }), 'application/json'); return; }
      if (laptop && audio) { reply(200, wav16(new Float32Array(3600), 24000), 'audio/wav'); return; }
      await speak(b ? b.text : 'Sorry, the briefing did not come together.', b); return;
    }
    if (mode === 'ready') { // the shortcut's greeting, in Jarvis's voice (cached, instant)
      { const cr = claudeReport; if (cr && !cr.heardAt && Date.now() - cr.at < 6 * 3600e3) { cr.heardAt = Date.now(); console.log('ask hook: read Claude first'); await speak(`Claude says: ${cr.text} Anything to tell him?`); return; } } // p141
      const h = new Date().getHours(), g = ['Yes?', 'Go ahead.', 'I\'m listening.']; await speak(h < 5 ? 'Yes?' : g[Math.floor(Date.now() / 60000) % g.length]); return;
    }
    if (mode === 'opener') { // the Jarvis Shortcut was started from a chat notification: Jarvis speaks first
      const o = phoneOpener && Date.now() - phoneOpener.at < 3 * 3600e3 ? phoneOpener : null;
      if (o) { o.usedAt = Date.now(); initLanded('tapped the notification'); console.log('phone chat: opener delivered'); }
      await speak(o ? o.text : 'Hello. What can I do for you?'); return;
    }
    if (mode === 'result') { // p136: the Shortcut reports what its phone actions did; answers and failures become a short turn, the rest a note
      const r = phoneResults(extra, files.length > 0); phone.forceEnd = r.end;
      if (!r.talk && !files.length) { reply(200, JSON.stringify({ text: '', audio: '', title: 'Jarvis', brief: '', ...(r.end ? { end: true } : {}) }), 'application/json'); return; }
      q = (r.talk || '[phone results] Here is a screenshot of his screen.').slice(0, 4000); }
    phone.q = mode ? '' : q;
    const drive = u.searchParams.get('drive') === '1';
    if (!q && json) { askQuietN = Date.now() - askQuietAt < 75000 ? askQuietN + 1 : 1; askQuietAt = Date.now(); const again = askQuietN >= (drive ? 4 : 2); if (again) { askQuietN = 0; askQuietAt = 0; } // driving: four quiet rounds before ending
      reply(200, JSON.stringify({ text: '', audio: '', ...(again ? { end: true } : {}), ask: false, title: 'Jarvis', brief: '' }), 'application/json'); console.log(again ? 'ask hook: quiet twice, ending the chat' : 'ask hook: quiet once, listening again'); return; }
    if (q) { askQuietAt = 0; askQuietN = 0; }
    if (!q) { await speak('Sorry, I did not catch anything.'); return; }
    if (u.searchParams.get('lab') === '1' || extra.lab === true || isLabText(q)) { /* R1-01: lab ask, before pending texts and retries; nothing reaches history, the mind or the speaker */
      for (let i = 0; busy && i < 50; i++) await new Promise(r => setTimeout(r, 500)); if (busy) { await speak('Busy, try again.'); return; }
      let full = ''; try { await runTurn(null, { cancelled: false, player: null, agent: null, abort: null, lab: true, onDelta: d => { full += d; } }, { text: q, model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, ack: false }); } catch (e) { console.log('lab ask failed: ' + e.message); }
      console.log('ask hook: lab turn (' + q.length + 'ch in, ' + full.length + 'ch out)'); await speak(full.trim() || 'Sorry, I could not answer that one.'); return; }
    if (!mode && json && phonePending && Date.now() - phonePending.at < 180000) { // his answer to "Send X to Mom?": a plain yes sends it, a plain no drops it, anything else goes to the agent
      const p = phonePending;
      if (phoneYes(q)) { phonePending = null; const act = phoneQueue(phone, { ...p.a, confirmed: '1' }); phoneSent.push({ a: act, at: Date.now() }); if (phoneSent.length > 20) phoneSent.shift();
        phoneNotes.push({ t: `${OWNER} said yes, so his phone sent the ${phoneLabel(act)}.`, at: Date.now() }); console.log('phone: confirmed ' + act.type); await speak(act.type === 'call' || act.type === 'facetime' ? 'Calling now.' : 'Sending it.'); return; }
      if (/^\s*(no|nope|nah|don'?t|do not|cancel|never ?mind|forget it)\b/i.test(q) && q.split(/\s+/).length <= 5) { phonePending = null; phoneNotes.push({ t: `${OWNER} said no, so the ${phoneLabel(p.a)} was NOT sent.`, at: Date.now() }); await speak('Okay, I won\'t.'); return; }
    }
    if (!mode) { /* R1-07: say that again, Shortcut resends and the silent resend loop */
      const L = lastAskQ; let kind = askRepeatKind(q, L, Date.now());
      if (kind === 'wait') { for (let i = 0; !L.ok && i < 120; i++) await new Promise(r => setTimeout(r, 500)); kind = L.ok && L.answer ? (L.reps >= 1 ? 'loop' : 'resend') : ''; if (kind) console.log('ask hook: the resend waited for the first answer'); }
      if (kind === 'again') { L.agains = (Date.now() - (L.againAt || 0) < ASK_REPEAT_MS ? L.agains || 0 : 0) + 1; L.againAt = Date.now(); console.log('ask hook: say that again, replaying the last answer (no new turn)'); await speak(L.answer, L.entry); return; }
      if (kind === 'resend') { L.reps = 1; L.last = Date.now(); console.log('ask hook: same words again within ' + ASK_REPEAT_MS / 1000 + ' s (shortcut resend), resending the answer'); await speak(L.answer, L.entry); return; }
      if (kind === 'loop') { lastAskQ = { q: '', at: 0 }; phone.forceEnd = true; console.log('ask hook: resend loop (same words again), ending the chat'); await speak('I\'ll be here.'); return; }
    }
    if (!mode) lastAskQ = { q, n: askNorm(q), at: Date.now(), last: Date.now(), reps: 0, ok: false };
    for (let i = 0; (busy || Date.now() - BOOT_AT < 8000) && i < 50; i++) await new Promise(r => setTimeout(r, 500)); // busy or just restarted: wait, do not refuse
    if (busy) { await speak('Sorry, I am still busy with something else. Ask me again in a moment.'); return; }
    const t0 = Date.now();
    try {
      for (let attempt = 0; attempt < 2; attempt++) { // a turn that comes back empty (a hiccup in the agent) is tried once more
        if (attempt) { console.log('ask hook: empty answer, trying once more'); await new Promise(r => setTimeout(r, 2500)); for (let i = 0; busy && i < 30; i++) await new Promise(r => setTimeout(r, 500)); }
      await runTurn(null, { cancelled: false, player: null, agent: null, abort: null, phone: json && u.searchParams.get('acts') === '1' ? phone : null, brief: mode !== 'file', followup: phoneFollow(mode) + (drive ? ("(" + OWNER + " is driving and hears you over his car speakers. Keep every reply short and spoken only, one to three sentences. Never ask him to look at or tap his phone; for anything visual, offer to text it to him for later. Confirm actions out loud.) ") : '') + (!mode ? openerPre() + claudePre() : '') }, { text: mode === 'file' ? q + ' (Make it or find it as a file I can download.)' : q, model: 'auto', speakLocal: laptop, playHere: false, voice: settings.voice, ack: false, files: files.length ? files : undefined });
        if ([...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0)) break;
      }
      const last = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0);
      if (last && !mode && lastAskQ.q === q) { lastAskQ.ok = true; lastAskQ.answer = last.text; lastAskQ.entry = last; lastAskQ.doneAt = Date.now(); }
      console.log(`ask hook (${laptop ? 'laptop' : 'phone'}): ${q.length}ch in, ${last ? last.text.length : 0}ch out`);
      if (mode === 'file') { // hand the newest file from this answer straight to the phone
        const card = last && last.files && last.files[0], ob = card && outbox[card.id];
        if (ob && fs.existsSync(ob.file)) { const ext = path.extname(ob.name).toLowerCase(); const types = { '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv', '.txt': 'text/plain', '.md': 'text/markdown', '.html': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ics': 'text/calendar', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' };
          res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': types[ext] || 'application/octet-stream', 'Content-Disposition': `attachment; filename="${ob.name.replace(/[^\w. -]/g, '_')}"`, 'Cache-Control': 'no-store' });
          fs.createReadStream(ob.file).pipe(res); console.log('ask hook: sent file ' + ext); return; }
      }
      if (laptop && json) { reply(200, JSON.stringify({ text: last ? last.text : '', audio: '', ...safeMeta(last ? last.text : '', last, q), ...phoneOut(phone, false) }), 'application/json'); return; } // said out loud at home: words only
      if (laptop && audio) { reply(200, wav16(new Float32Array(3600), 24000), 'audio/wav'); return; } // already said out loud at home: the phone plays a blink of silence and listens again
      await speak(last ? last.text : 'Sorry, I could not answer that one.', last);
    } catch (e) { console.log('ask hook failed:', e.message); reply(500, 'Sorry, something went wrong.'); }
  });
}
function handleShare(req, res, u) {
  const reply = (code, msg) => { if (!res.headersSent) res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end(msg); };
  const now = Date.now(); if (now - shareFails.since > 10 * 60e3) { shareFails.n = 0; shareFails.since = now; }
  if (shareFails.n >= 10) { req.resume(); reply(429, 'Too many tries'); return; }
  if (!safeEq(String(u.searchParams.get('key') || ''), SHARE_KEY)) { shareFails.n++; req.resume(); reply(403, 'Wrong key'); return; }
  if (Number(req.headers['content-length'] || 0) > MAX_SHARE) { req.resume(); reply(413, 'That is over 200 MB.'); return; }
  const chunks = []; let size = 0, dead = false;
  req.on('data', d => { if (dead) return; size += d.length; if (size > MAX_SHARE) { dead = true; reply(413, 'That is over 200 MB.'); req.destroy(); } else chunks.push(d); });
  req.on('aborted', () => { dead = true; });
  req.on('end', () => {
    if (dead) return;
    try {
      const buf = Buffer.concat(chunks), ctype = String(req.headers['content-type'] || ''), base = ctype.split(';')[0].trim().toLowerCase(); // the boundary is case-sensitive
      let q = String(u.searchParams.get('q') || '').trim(); const ups = [], texts = [];
      const take = (name, type, body) => {
        if (!body || !body.length) return;
        const small = body.length < 200000, str = small ? body.toString('utf8').trim() : '';
        if (small && (/^https?:\/\/\S+$/.test(str) || (!name && (!type || /^text\//.test(type))))) { texts.push(str); return; } // a link or plain text
        ups.push(storeUpload(name || '', type, body));
      };
      if (base === 'multipart/form-data') { for (const p of parseMultipart(buf, ctype)) { if (p.name === 'q' && p.filename == null) q = q || p.body.toString('utf8').trim(); else take(p.filename, p.type, p.body); } }
      else if (base === 'application/x-www-form-urlencoded') { const f = new URLSearchParams(buf.toString('utf8')); q = q || String(f.get('q') || '').trim(); for (const k of ['file', 'text', 'url']) for (const v of f.getAll(k)) if (v.trim()) texts.push(v.trim()); }
      else take(String(u.searchParams.get('name') || ''), base, buf);
      if (!ups.length && !texts.length) { reply(400, 'Nothing came through. Share a file, photo, text or link.'); return; }
      console.log(`share: ${ups.length} file(s) ${ups.map(x => x.name + ' ' + fmtSize(x.size)).join(', ')}${texts.length ? `, ${texts.length} text/link` : ''}${q ? ', with a question' : ''}`);
      reply(200, 'Sent to Jarvis. The answer will pop up in a moment.');
      shareTurn(ups, texts, q, u.searchParams.get('test') === '1').catch(e => console.log('share turn error:', e.message));
    } catch (e) { console.log('share error:', e.message); reply(500, 'Jarvis could not take that: ' + e.message); }
  });
}
async function shareTurn(ups, texts, q, test) {
  const links = texts.filter(t => /^https?:\/\/\S+$/.test(t)), plain = texts.filter(t => !links.includes(t));
  const extra = [...links.map(l => `(The owner shared a link from their phone: ${l})`), ...plain.map(t => '(The owner shared this text from their phone:)\n' + t.slice(0, 20000))].join('\n\n');
  const ask = q || (ups.length || links.length ? 'Take a look and give me the gist.' : 'What do you make of this?');
  for (let i = 0; busy && i < 900; i++) await new Promise(r => setTimeout(r, 1000)); // wait for any turn in progress
  const t0 = Date.now();
  // test=1 (self-tests): private, nothing in the chat, no push; the reply is only logged
  const tw = test ? { readyState: 1, send: s => { const m = JSON.parse(s); if (m.type === 'reply' || m.type === 'error') console.log('share test reply: ' + String(m.text || m.message).slice(0, 300)); } } : null;
  await runTurn(tw, { cancelled: false, player: null, agent: null, abort: null, shared: true, test }, { text: extra ? ask + '\n\n' + extra : ask, files: ups.map(x => x.id), model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, ack: false });
  const last = history[history.length - 1];
  if (!test && last && last.role === 'jarvis' && last.ts >= t0) {
    const f = last.files && last.files.length ? ` (${last.files.length > 1 ? last.files.length + ' files' : 'file'} ready in the chat)` : '';
    pushAll({ title: 'Jarvis', body: (last.text.length > 220 ? last.text.slice(0, 217).replace(/\s+\S*$/, '') + '…' : last.text) + f, tag: 'share', url: '/?app=1' }).catch(() => {});
  }
}
// the text the agent gets for attached files (content capped; the full file and its text stay in the inbox)
function attachmentText(ups, got) {
  return ups.map((u, i) => {
    const g = got[i], rel = '~/.openclaw/workspace/inbox/' + path.basename(u.file);
    const head = `(The owner attached a file: "${u.name}", ${g.note}, ${fmtSize(u.size)}. Saved at ${rel}${g.text ? `; extracted text at ${rel}.txt` : ''}.${g.images.length ? ' Pictures from it are attached.' : ''})`;
    if (g.book) return `(The owner attached a spreadsheet: "${u.name}", ${g.note}, ${fmtSize(u.size)}. Saved at ${rel}. It is open on the screen as the current spreadsheet. Work on it with the sheet_ tools: sheet_look to read cells while the owner watches, sheet_point to point at the cells you talk about, sheet_query for exact filters and totals, sheet_edit to change it, sheet_save to hand back the finished file. Never state a figure you have not read or computed with these tools.)\n${g.text}`;
    if (!g.text) return head;
    const body = g.text.length > MAX_ATTACH_CH ? g.text.slice(0, MAX_ATTACH_CH) + `\n[... cut here, ${g.text.length - MAX_ATTACH_CH} more characters in the .txt]` : g.text;
    return `${head}\n--- ${u.name} ---\n${body}\n--- end of ${u.name} ---`;
  }).join('\n\n');
}

// ---- Jarvis makes files for the owner to download: PDF, Word, Excel, CSV, Markdown, text, code ----
const WORKSPACE = path.join(os.homedir(), '.openclaw', 'workspace');
const OUTBOX = path.join(WORKSPACE, 'outbox');
const OUTBOX_DB = path.join(dir, '.outbox.json');
let outbox = {}; try { outbox = JSON.parse(fs.readFileSync(OUTBOX_DB, 'utf8')) || {}; } catch (_) { /* first run */ }
const saveOutbox = () => { try { fs.writeFileSync(OUTBOX_DB, JSON.stringify(outbox), { mode: 0o600 }); } catch (_) { /* ignore */ } };
const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8', txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8', json: 'application/json; charset=utf-8', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', svg: 'image/svg+xml', xml: 'application/xml',
  ics: 'text/calendar; charset=utf-8', vcf: 'text/vcard; charset=utf-8', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', zip: 'application/zip',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime' };
const mimeOf = n => { const e = path.extname(n).slice(1).toLowerCase(); return MIME[e] || (/^(py|js|ts|sh|css|ya?ml|toml|ini|log|sql|java|c|cpp|h|go|rs|rb|php|swift|kt|bas|vba|ps1|bat|srt|vtt|tex)$/.test(e) ? 'text/plain; charset=utf-8' : 'application/octet-stream'); };
const xesc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

// Markdown, the small subset Jarvis writes: headings, paragraphs, lists, tables, quotes, code, rules
function mdBlocks(md) {
  const L = String(md || '').replace(/\r\n?/g, '\n').split('\n'), out = [];
  for (let i = 0; i < L.length; i++) {
    const l = L[i]; let m;
    if (/^\s*```/.test(l)) { const b = []; while (++i < L.length && !/^\s*```/.test(L[i])) b.push(L[i]); out.push({ t: 'code', text: b.join('\n') }); continue; }
    if (!l.trim()) continue;
    if ((m = l.match(/^(#{1,6})\s+(.*)/))) { out.push({ t: 'h', lv: Math.min(4, m[1].length), text: m[2].replace(/\s*#+\s*$/, '').trim() }); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push({ t: 'hr' }); continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows = [];
      for (; i < L.length && /^\s*\|.*\|\s*$/.test(L[i]); i++) { if (/^\s*\|[\s:|-]+\|\s*$/.test(L[i])) continue; rows.push(L[i].trim().slice(1, -1).split('|').map(c => c.trim())); }
      i--; if (rows.length) out.push({ t: 'table', rows }); continue;
    }
    if ((m = l.match(/^(\s*)[-*+•]\s+(.*)/))) { out.push({ t: 'li', ord: 0, lv: m[1].length >= 2 ? 1 : 0, text: m[2] }); continue; }
    if ((m = l.match(/^(\s*)(\d+)[.)]\s+(.*)/))) { out.push({ t: 'li', ord: +m[2], lv: m[1].length >= 2 ? 1 : 0, text: m[3] }); continue; }
    if ((m = l.match(/^\s*>\s?(.*)/))) { out.push({ t: 'quote', text: m[1] }); continue; }
    const p = [l.trim()];
    while (i + 1 < L.length && L[i + 1].trim() && !/^(#{1,6}\s|\s*```|\s*[-*+•]\s|\s*\d+[.)]\s|\s*>|\s*\|)/.test(L[i + 1])) p.push(L[++i].trim());
    out.push({ t: 'p', text: p.join(' ') });
  }
  return out;
}
function inl(s) {
  const r = [], re = /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|`([^`]+)`/g; let k = 0, m;
  while ((m = re.exec(s))) { if (m.index > k) r.push({ text: s.slice(k, m.index) }); if (m[1] || m[2]) r.push({ text: m[1] || m[2], b: 1 }); else if (m[3]) r.push({ text: m[3], i: 1 }); else r.push({ text: m[4], code: 1 }); k = re.lastIndex; }
  if (k < s.length) r.push({ text: s.slice(k) }); return r;
}
const DOC_CSS = `@page { size: Letter; margin: 18mm 18mm 20mm; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font: 10.5pt/1.55 "Cantarell","Liberation Sans","DejaVu Sans",sans-serif; color: #1b2330; margin: 0; }
h1 { font-size: 22pt; line-height: 1.2; margin: 0 0 12pt; letter-spacing: -.01em; color: #0b1220; padding-bottom: 8pt; border-bottom: 3px solid #2fb6e8; }
h2 { font-size: 14pt; margin: 18pt 0 6pt; color: #0b1220; }
h3 { font-size: 11.5pt; margin: 14pt 0 4pt; color: #0e5a78; }
h4 { font-size: 10.5pt; margin: 12pt 0 4pt; color: #334155; }
h2, h3, h4 { page-break-after: avoid; }
p { margin: 0 0 8pt; } ul, ol { margin: 0 0 8pt; padding-left: 18pt; } li { margin: 2pt 0; } li.sub { margin-left: 16pt; }
strong { color: #0b1220; } code { font: 9.5pt "Liberation Mono","DejaVu Sans Mono",monospace; background: #eef3f7; padding: 1px 4px; border-radius: 3px; }
pre { font: 9pt/1.45 "Liberation Mono","DejaVu Sans Mono",monospace; background: #f3f6f9; border: 1px solid #dfe6ed; border-radius: 6px; padding: 10pt; white-space: pre-wrap; }
blockquote { margin: 0 0 8pt; padding: 6pt 12pt; border-left: 3px solid #2fb6e8; background: #f2fafd; color: #334155; }
hr { border: 0; border-top: 1px solid #dfe6ed; margin: 14pt 0; }
table { border-collapse: collapse; width: 100%; margin: 4pt 0 12pt; font-size: 9.5pt; }
th { background: #0b1220; color: #fff; text-align: left; font-weight: bold; padding: 6pt 8pt; }
td { padding: 5pt 8pt; border-bottom: 1px solid #e3e9ef; vertical-align: top; } tr:nth-child(even) td { background: #f6f9fb; } tr { page-break-inside: avoid; }`;
function mdHtml(md, title) {
  const runs = s => inl(s).map(r => r.b ? `<strong>${xesc(r.text)}</strong>` : r.i ? `<em>${xesc(r.text)}</em>` : r.code ? `<code>${xesc(r.text)}</code>` : xesc(r.text)).join('');
  let h = '', list = null;
  const close = () => { if (list) { h += `</${list}>`; list = null; } };
  for (const b of mdBlocks(md)) {
    if (b.t === 'li') { const tag = b.ord ? 'ol' : 'ul'; if (list !== tag) { close(); h += `<${tag}${b.ord > 1 ? ` start="${b.ord}"` : ''}>`; list = tag; } h += `<li${b.lv ? ' class="sub"' : ''}>${runs(b.text)}</li>`; continue; }
    close();
    if (b.t === 'h') h += `<h${b.lv}>${runs(b.text)}</h${b.lv}>`;
    else if (b.t === 'p') h += `<p>${runs(b.text)}</p>`;
    else if (b.t === 'quote') h += `<blockquote>${runs(b.text)}</blockquote>`;
    else if (b.t === 'hr') h += '<hr>';
    else if (b.t === 'code') h += `<pre>${xesc(b.text)}</pre>`;
    else if (b.t === 'table') h += '<table>' + b.rows.map((r, i) => '<tr>' + r.map(c => i ? `<td>${runs(c)}</td>` : `<th>${runs(c)}</th>`).join('') + '</tr>').join('') + '</table>';
  }
  close();
  return `<!doctype html><html><head><meta charset="utf-8"><title>${xesc(title)}</title><style>${DOC_CSS}</style></head><body>${h}</body></html>`;
}
const looksHtml = s => /^\s*(<!doctype html|<html[\s>])/i.test(s);
async function htmlToPdf(html, out) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jpdf-'));
  try {
    // no scripts in documents (a --blink-settings switch would do it, but it stops print-to-pdf from writing anything)
    const csp = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`;
    fs.writeFileSync(path.join(tmp, 'doc.html'), /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + csp) : csp + html);
    await runBuf(fs.existsSync('/usr/lib/chromium/chromium') ? '/usr/lib/chromium/chromium' : 'chromium', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + path.join(tmp, 'prof'),
      '--no-pdf-header-footer', '--print-to-pdf=' + out, 'file://' + path.join(tmp, 'doc.html')], { timeout: 60000 }).catch(e => { if (!fs.existsSync(out)) throw e; });
    if (!fs.existsSync(out) || fs.statSync(out).size < 400) throw new Error('the PDF did not render');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
function zipParts(parts, out) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jzip-'));
  for (const [n, c] of Object.entries(parts)) { const p = path.join(tmp, n); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
  return new Promise((res, rej) => execFile('zip', ['-X', '-D', '-q', '-r', out, '.'], { cwd: tmp, timeout: 30000 }, e => { fs.rmSync(tmp, { recursive: true, force: true }); if (e) rej(new Error('zip: ' + e.message)); else res(); }));
}
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
function docxParts(md) {
  const runs = (s, hdr) => inl(s).map(r => `<w:r><w:rPr>${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : ''}${r.b || hdr ? '<w:b/>' : ''}${r.i ? '<w:i/>' : ''}${hdr ? '<w:color w:val="FFFFFF"/>' : ''}${r.code ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF3F7"/>' : ''}</w:rPr><w:t xml:space="preserve">${xesc(r.text)}</w:t></w:r>`).join('');
  const para = (style, inner, extra) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extra || ''}</w:pPr>${inner}</w:p>`;
  let body = '';
  for (const b of mdBlocks(md)) {
    if (b.t === 'h') body += para('Heading' + Math.min(3, b.lv), runs(b.text));
    else if (b.t === 'p') body += para('', runs(b.text));
    else if (b.t === 'li') { const ind = b.lv ? 1080 : 720; body += para('ListParagraph', `<w:r><w:t xml:space="preserve">${b.ord ? b.ord + '.' : '\u2022'}</w:t></w:r><w:r><w:tab/></w:r>` + runs(b.text), `<w:tabs><w:tab w:val="left" w:pos="${ind}"/></w:tabs><w:ind w:left="${ind}" w:hanging="360"/>`); }
    else if (b.t === 'quote') body += para('Quote', runs(b.text));
    else if (b.t === 'hr') body += para('', '', '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="DFE6ED"/></w:pBdr>');
    else if (b.t === 'code') body += b.text.split('\n').map(l => para('Code', `<w:r><w:t xml:space="preserve">${xesc(l)}</w:t></w:r>`)).join('');
    else if (b.t === 'table') {
      const n = Math.max(...b.rows.map(r => r.length)), cw = Math.floor(9840 / n);
      body += `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders><w:bottom w:val="single" w:sz="4" w:space="0" w:color="E3E9EF"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E3E9EF"/></w:tblBorders><w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${cw}"/>`.repeat(n)}</w:tblGrid>` +
        b.rows.map((r, i) => `<w:tr>${i ? '' : '<w:trPr><w:tblHeader/></w:trPr>'}` + Array.from({ length: n }, (_, k) => `<w:tc><w:tcPr><w:tcW w:w="${cw}" w:type="dxa"/>${i === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="0B1220"/>' : i % 2 === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="F6F9FB"/>' : ''}</w:tcPr>${para('TableText', runs(r[k] || '', i === 0))}</w:tc>`).join('') + '</w:tr>').join('') + '</w:tbl>' + para('', '');
    }
  }
  const style = (id, name, ppr, rpr, extra) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>${extra || ''}<w:qFormat/>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}</w:style>`;
  const styles = XML_HEAD + `<w:styles ${W_NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:color w:val="1B2330"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-CA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    style('Heading1', 'heading 1', '<w:keepNext/><w:pBdr><w:bottom w:val="single" w:sz="18" w:space="4" w:color="2FB6E8"/></w:pBdr><w:spacing w:before="120" w:after="200"/><w:outlineLvl w:val="0"/>', '<w:b/><w:color w:val="0B1220"/><w:sz w:val="40"/><w:szCs w:val="40"/>') +
    style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="320" w:after="100"/><w:outlineLvl w:val="1"/>', '<w:b/><w:color w:val="0B1220"/><w:sz w:val="30"/><w:szCs w:val="30"/>') +
    style('Heading3', 'heading 3', '<w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="2"/>', '<w:b/><w:color w:val="0E5A78"/><w:sz w:val="24"/><w:szCs w:val="24"/>') +
    style('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/>', '') +
    style('Quote', 'Quote', '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="2FB6E8"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F2FAFD"/><w:ind w:left="240"/>', '<w:i/><w:color w:val="334155"/>') +
    style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F3F6F9"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/><w:szCs w:val="19"/>') +
    style('TableText', 'Table Text', '<w:spacing w:after="0"/>', '<w:sz w:val="20"/><w:szCs w:val="20"/>') + '</w:styles>';
  return {
    '[Content_Types].xml': XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels': XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'word/styles.xml': styles,
    'word/document.xml': XML_HEAD + `<w:document ${W_NS}><w:body>${body || para('', '')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1200" w:right="1200" w:bottom="1200" w:left="1200" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  };
}
function parseTable(text) { // CSV, TSV or a Markdown table -> rows of cells
  const s = String(text || '').replace(/\r\n?/g, '\n').replace(/^\s*```\w*\n|\n```\s*$/g, '').trim();
  if (/^\s*\|/.test(s)) return mdBlocks(s).filter(b => b.t === 'table').flatMap(b => b.rows);
  const first = s.split('\n')[0], delim = (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? '\t' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"' && !cell.trim()) { q = true; cell = ''; } else if (c === delim) { row.push(cell.trim()); cell = ''; } else if (c === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  row.push(cell.trim()); rows.push(row);
  return rows.filter(r => r.some(c => c !== ''));
}
function xlsxParts(rows, title) {
  const colL = k => { let s = ''; for (k++; k; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(65 + (k - 1) % 26) + s; return s; };
  const n = Math.max(1, ...rows.map(r => r.length));
  const widths = Array.from({ length: n }, (_, k) => Math.min(60, Math.max(9, ...rows.slice(0, 500).map(r => String(r[k] || '').length + 3))));
  const NUM = /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/, MONEY = /^-?\$\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/, PCT = /^-?\d+(\.\d+)?%$/;
  const cell = (v, r, k) => {
    const ref = colL(k) + (r + 1); v = String(v == null ? '' : v); if (v === '') return '';
    if (r > 0 && NUM.test(v) && !/^-?0\d/.test(v)) return `<c r="${ref}"><v>${v.replace(/,/g, '')}</v></c>`;
    if (r > 0 && MONEY.test(v)) return `<c r="${ref}" s="2"><v>${v.replace(/[$,\s]/g, '')}</v></c>`;
    if (r > 0 && PCT.test(v)) return `<c r="${ref}" s="3"><v>${parseFloat(v) / 100}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${xesc(v)}</t></is></c>`;
  };
  const sheet = String(title || 'Sheet1').replace(/[\[\]:*?\/\\]/g, ' ').trim().slice(0, 31) || 'Sheet1';
  const last = colL(n - 1) + Math.max(1, rows.length);
  return {
    '[Content_Types].xml': XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    '_rels/.rels': XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/_rels/workbook.xml.rels': XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'xl/workbook.xml': XML_HEAD + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xesc(sheet)}" sheetId="1" r:id="rId1"/></sheets>${rows.length > 1 ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${xesc(sheet.replace(/'/g, "''"))}'!$A$1:$${colL(n - 1)}$${rows.length}</definedName></definedNames>` : ''}</workbook>`,
    'xl/styles.xml': XML_HEAD + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><color rgb="FF1B2330"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B1220"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
    'xl/worksheets/sheet1.xml': XML_HEAD + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${last}"/><sheetViews><sheetView workbookViewId="0">${rows.length > 1 ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${widths.map((w, k) => `<col min="${k + 1}" max="${k + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>` +
      rows.map((r, i) => `<row r="${i + 1}"${i === 0 ? ' ht="20" customHeight="1"' : ''}>${r.map((v, k) => cell(v, i, k)).join('')}</row>`).join('') + `</sheetData>${rows.length > 1 ? `<autoFilter ref="A1:${last}"/>` : ''}</worksheet>`,
  };
}
function publishFile(file, name, id, ctx) {
  const st = fs.statSync(file);
  outbox[id] = { id, name, file, size: st.size, ts: Date.now() };
  const ids = Object.keys(outbox); if (ids.length > 300) for (const k of ids.sort((a, b) => outbox[a].ts - outbox[b].ts).slice(0, ids.length - 300)) delete outbox[k];
  saveOutbox();
  const card = { id, name, size: st.size };
  if (ctx && Array.isArray(ctx.files)) ctx.files.push(card); // shown under this reply
  else broadcast({ type: 'file', file: card });            // made from another chat (dashboard, CLI)
  console.log(`made file ${name} ${fmtSize(st.size)}`);
  return `Made "${name}" (${fmtSize(st.size)}). It is in the Jarvis chat as a download card on the phone and laptop` + (PUBLIC_URL ? `; private link: ${PUBLIC_URL}/files/${id}/${encodeURIComponent(name)}` : '') + '. Do not read the link aloud; just say it is ready in the chat.';
}
async function makeChart(a, ctx) { // chart.py draws it; published like make_file so it shows in chat and in the Shortcut's card
  const labels = (Array.isArray(a.labels) ? a.labels : []).slice(0, 200).map(x => noDashes(String(x)).slice(0, 24));
  let series = Array.isArray(a.series) && a.series.length ? a.series : [{ name: String(a.title || ''), values: a.values }];
  series = series.slice(0, 3).map(x => ({ name: noDashes(String((x && x.name) || '')).slice(0, 20), values: (Array.isArray(x && x.values) ? x.values : []).slice(0, 200).map(Number) }));
  if (labels.length < 2) return 'I need at least two labels (points or bars) to draw a chart.';
  for (const x of series) { if (x.values.length !== labels.length) return `Each series needs exactly one number per label (${labels.length}); "${x.name || 'values'}" has ${x.values.length}.`; if (x.values.some(v => !Number.isFinite(v))) return 'Every value must be a plain number.'; }
  const title = noDashes(String(a.title || 'Chart')).slice(0, 80), id = crypto.randomBytes(6).toString('hex');
  try { fs.mkdirSync(OUTBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
  const job = path.join(os.tmpdir(), `jw-chart-${id}.json`), out = path.join(OUTBOX, `${new Date().toISOString().slice(0, 10)}-${id}-chart.png`);
  fs.writeFileSync(job, JSON.stringify({ title, type: a.type === 'bar' ? 'bar' : 'line', labels, series, unit: String(a.unit || '').slice(0, 16), subtitle: noDashes(String(a.subtitle || '')).slice(0, 110) }), { mode: 0o600 });
  try { await new Promise((ok, no) => execFile('python3', [path.join(dir, 'chart.py'), job, out], { timeout: 40000, maxBuffer: 1e6 }, (e, so, se) => e ? no(new Error(String(se || e.message).trim().split('\n').pop().slice(0, 200))) : ok())); }
  catch (e) { return 'The chart did not render: ' + e.message; } finally { try { fs.unlinkSync(job); } catch (_) { /* gone */ } }
  publishFile(out, safeName(title) + '.png', id, ctx);
  if (!(ctx && ctx.test) && presence.home !== false) { try { setScreen({ kind: 'livechart', title, chart: { type: a.type === 'bar' ? 'bar' : 'line', labels, series, unit: String(a.unit || '').slice(0, 16), subtitle: noDashes(String(a.subtitle || '')).slice(0, 110), takeaway: noDashes(String(a.takeaway || '')).slice(0, 160) } }); } catch (_) { /* the chat card still has it */ } } // p230: a live chart that draws itself (p225: no extra model round)
  return `Chart "${title}" is drawn, showing under your reply (and in his phone's answer card) and drawing itself live on the laptop screen (a new make_chart while it is showing morphs it in place, so for "add AMD" or "only November" just call make_chart again with the new data). Do not call laptop_screen_show for it. Now say the one-line takeaway in plain words; do not read the numbers out one by one.`;
}
async function makeFile(a, ctx) {
  const id = crypto.randomBytes(6).toString('hex');
  try { fs.mkdirSync(OUTBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
  if (a.path) { // share a file that is already in the workspace (something Jarvis wrote, or an imported file)
    const raw = String(a.path).replace(/^~\/\.openclaw\/workspace\/?/, '').replace(/^~\//, os.homedir() + '/');
    let real; try { real = fs.realpathSync(path.resolve(WORKSPACE, raw)); } catch (_) { return 'No such file in the workspace.'; }
    if (!real.startsWith(fs.realpathSync(WORKSPACE) + path.sep) || !fs.statSync(real).isFile() || /(^|\/)\.[^/]*$|secret|credential|token/i.test(real)) return 'I can only share ordinary files from my workspace.';
    return publishFile(real, safeName(a.name || path.basename(real).replace(/^\d{4}-\d\d-\d\d-[0-9a-f]{12}-/, '')), id, ctx);
  }
  let name = safeName(a.name || a.filename || 'note.txt');
  if (!path.extname(name)) name += '.' + String(a.format || 'txt').replace(/^\./, '').toLowerCase();
  const ext = path.extname(name).slice(1).toLowerCase(), content = String(a.content == null ? '' : a.content);
  if (!content.trim()) return 'Give the file some content.';
  if (/^(pptx?|doc|xls|odt|ods|odp|png|jpe?g|gif|webp|mp3|mp4|wav|zip|exe)$/.test(ext)) return `I can't build .${ext} files. Use pdf, docx, xlsx, csv, html, md, txt, json, ics or a code file.`;
  const file = path.join(OUTBOX, `${id}-${name}`), title = path.basename(name, path.extname(name)).replace(/[-_]+/g, ' ').trim();
  if (ext === 'pdf') await htmlToPdf(looksHtml(content) ? content : mdHtml(content, title), file);
  else if (ext === 'docx') await zipParts(docxParts(content), file);
  else if (ext === 'xlsx') { const rows = parseTable(content); if (!rows.length) return 'No rows found: give CSV with a header row.'; await zipParts(xlsxParts(rows, title), file); }
  else if (ext === 'html' || ext === 'htm') fs.writeFileSync(file, looksHtml(content) ? content : mdHtml(content, title), { mode: 0o600 });
  else fs.writeFileSync(file, content.endsWith('\n') ? content : content + '\n', { mode: 0o600 });
  return publishFile(file, name, id, ctx);
}
function fileKey(id, exp) { return crypto.createHmac('sha256', INTERNAL).update('file:' + id + ':' + exp).digest('base64url').slice(0, 24); }
function ownFileOf(u) { // a link to one of our own shared files (/files/<id>/name), on this server's own address
  try { const x = new URL(u), m = /^[/]files[/]([0-9a-f]{6,40})[/]/.exec(x.pathname); if (!m || !Object.prototype.hasOwnProperty.call(outbox, m[1])) return null;
    const pub = PUBLIC_URL ? new URL(PUBLIC_URL).host : ''; if (x.host !== pub && !/^(127[.]0[.]0[.]1|localhost)(:[0-9]+)?$/.test(x.host)) return null; return outbox[m[1]]; } catch (_) { return null; }
}
const OWN_HTML_NO = 'That is one of our own HTML files. They never open as live pages on the laptop (they could run code), which is why it showed an error. Show the content as a note instead: laptop_screen_show kind note, size large (or huge), markdown allowed, then full screen.';
const ownLink = f => fileLink(f, 1) + '&view=1'; // signed: the laptop browser needs no sign-in; view=1 shows it inline
function fileLink(f, days) { const exp = Math.floor(Date.now() / 1000) + (days || 7) * 86400; return `${PUBLIC_URL}/files/${f.id}/${encodeURIComponent(f.name)}?e=${exp}&k=${fileKey(f.id, exp)}`; }
function serveFile(req, res, u) {
  const id0 = u.pathname.split('/')[2] || '', e0 = Number(u.searchParams.get('e')) || 0, k0 = String(u.searchParams.get('k') || '');
  const keyOk = !!k0 && e0 > Date.now() / 1000 && safeEq(k0, fileKey(id0, e0)); // a texted link: its own key, no app sign-in needed
  if (!authed(req) && !keyOk) { res.writeHead(401, SEC_HEADERS).end(); return; }
  const id = id0, f = Object.prototype.hasOwnProperty.call(outbox, id) ? outbox[id] : null;
  let st = null; try { st = f && fs.statSync(f.file); } catch (_) { /* gone */ }
  if (!st) { res.writeHead(404, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('That file is no longer here.'); return; }
  const view = u.searchParams.has('view'), type = mimeOf(f.name), risky = /html|svg|xml/.test(type);
  if (view && u.searchParams.has('live') && /html|svg/.test(type)) { // p177: our own page, live but sandboxed (opaque origin, no local network)
    res.writeHead(200, { 'Content-Type': type + (/html/.test(type) ? '; charset=utf-8' : ''), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "sandbox allow-scripts allow-popups allow-forms; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: blob: data:; style-src 'unsafe-inline' https:; img-src https: data: blob:; font-src https: data:; connect-src https:; media-src https: data: blob:; frame-src https:" });
    fs.createReadStream(f.file).pipe(res); return; }
  // in-app viewer helpers: text of any readable file, and PDF pages as pictures (iPhone shows only page 1 of a framed PDF)
  const ext = path.extname(f.name).slice(1).toLowerCase(), H = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const fail = (code, msg) => { if (!res.headersSent) res.writeHead(code, { ...H, 'Content-Type': 'text/plain; charset=utf-8' }).end(msg); };
  if (u.searchParams.has('text')) {
    const out = t => res.writeHead(200, { ...H, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': 'sandbox' }).end(t.length > 2e6 ? t.slice(0, 2e6) + '\n[...]' : t);
    if (/^(docx|xlsx|xlsm|pptx|odt|ods|odp)$/.test(ext)) readUpload({ name: f.name, type: '', file: f.file, size: st.size }).then(r => out(r.text || '(no text in this file)')).catch(e => fail(500, e.message));
    else if (st.size <= 5e6) out(fs.readFileSync(f.file, 'utf8'));
    else fail(413, 'Too big to preview');
    return;
  }
  if (ext === 'pdf' && u.searchParams.has('pdfinfo')) {
    runBuf('pdfinfo', [f.file], { timeout: 15000 }).then(b => res.writeHead(200, { ...H, 'Content-Type': 'application/json' }).end(JSON.stringify({ pages: +((String(b).match(/Pages:\s*(\d+)/) || [])[1]) || 1 }))).catch(e => fail(500, e.message));
    return;
  }
  if (ext === 'pdf' && u.searchParams.has('page')) {
    const k = String(Math.max(1, Math.min(2000, parseInt(u.searchParams.get('page'), 10) || 1)));
    runBuf('pdftoppm', ['-f', k, '-l', k, '-r', '130', '-jpeg', '-jpegopt', 'quality=84', f.file], { timeout: 30000, max: 40e6 })
      .then(b => res.writeHead(200, { ...H, 'Cache-Control': 'private, max-age=3600', 'Content-Type': 'image/jpeg' }).end(b)).catch(e => fail(500, e.message));
    return;
  }
  const ascii = f.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.writeHead(200, { 'Content-Type': view && risky ? 'text/plain; charset=utf-8' : type, 'Content-Length': st.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Disposition': `${view ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`, ...(risky ? { 'Content-Security-Policy': 'sandbox' } : {}) });
  fs.createReadStream(f.file).pipe(res);
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  let originOk = false;
  try { originOk = new URL(req.headers.origin || '').host === req.headers.host; } catch (_) { originOk = false; }
  if (u.pathname !== '/ws' || !authed(req) || !originOk) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

// ---- helpers ----
function wav16(samples, rate) {
  const n = samples.length, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return b;
}
const TAG_RE = /\[(?:[a-z][a-z ,'-]{1,28})\]\s*/gi; // delivery tags like [warmly], [soft laugh]
const GEST_RE = /\{\s*(nod|shake|tilt|doubletake|double take|droop|wiggle|shy|think)\s*\}\s*/gi; // camera body-language tags like {nod}
const BRACE_CUE = /\{\s*([a-z][a-z ,'-]{1,28}?)\s*\}/gi; // {warmly} written by mistake: becomes [warmly]
// M2 orb gestures (HUD only, additive): the first body-language {nod} or delivery [cheerfully] tag in a spoken piece
const ORB_BODY = { nod: 'nod', shake: 'shake', tilt: 'glance', doubletake: 'lift', droop: 'settle', wiggle: 'lift', shy: 'settle', think: 'swirl' };
const ORB_CUES = [[/cheer|excit|laugh|chuckl|happ|bright|enthus|delight|gasp|surpris|giggl|playful|proud/i, 'lift'], [/sigh|sad|apolog|regret|sorry|tired|wear/i, 'settle'],
  [/calm|quiet|soft|gentl|sooth|whisper/i, 'settle'], [/thought|curious|ponder|hmm|wonder|consider|think/i, 'swirl'], [/serious|firm|urgent|alert|careful|warn|concern/i, 'attention'], [/warm|kind|reassur|agree|friendly|smil/i, 'nod']];
function orbGestureFor(raw) {
  const s = String(raw || ''), b = /\{\s*(nod|shake|tilt|doubletake|double take|droop|wiggle|shy|think)\s*\}/i.exec(s);
  if (b) return ORB_BODY[b[1].toLowerCase().replace(' ', '')] || '';
  const t = /\[([a-z][a-z ,'-]{1,28})\]/i.exec(s) || /\{\s*([a-z][a-z ,'-]{1,28}?)\s*\}/i.exec(s); if (!t) return '';
  for (const [re, g] of ORB_CUES) if (re.test(t[1])) return g;
  return '';
}
const stripTags = t => t.replace(/<feel:[a-z]+>\s*/gi, '').replace(BRACE_CUE, '[$1]').replace(TAG_RE, '');
function displayText(t) { return noDashes(stripTags(String(t || '').replace(GEST_RE, '')).replace(/^\s*⚠️[^\n]*\n?/gm, '')).trim(); }
// the owner never wants em/en dashes in anything he reads: number ranges become "to", the rest commas
function noDashes(t) { return String(t).replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1 to $2').replace(/\s*[\u2013\u2014]+\s*/g, ', ').replace(/,\s*([.!?,;:])/g, '$1').replace(/^,\s*/gm, ''); }
function cleanForSpeech(t, keepTags) {
  let s = t
    .replace(/^\s*⚠️[^\n]*$/gm, '')
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\((?:[^)]*)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ')
    .replace(/[*_#>~|]+/g, ' ')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ').trim();
  if (!keepTags) s = stripTags(s);
  return s;
}

// ---- speech to text: Whisper large-v3-turbo on OpenRouter (local Whisper fallback) ----
// cleaner input for the ears: remove DC and low rumble (80 Hz high-pass), then bring quiet speech up to a good level (max 8x)
function cleanAudio(x, rate) {
  rate = rate || 16000; const out = new Float32Array(x.length); const a = Math.exp(-2 * Math.PI * 80 / rate);
  let px = 0, py = 0, peak = 0; for (let i = 0; i < x.length; i++) { const y = a * (py + x[i] - px); px = x[i]; py = y; out[i] = y; const v = Math.abs(y); if (v > peak) peak = v; }
  const g = peak > 0 ? Math.min(8, 0.9 / peak) : 1; if (g > 1.05) for (let i = 0; i < out.length; i++) out[i] *= g;
  return out;
}
// words the ears should expect: a fixed vocabulary plus your own words (VOCAB in .env)
let sttTermsCache = { at: 0, terms: [] };
async function sttTerms() {
  if (Date.now() - sttTermsCache.at < 10 * 60e3 && sttTermsCache.terms.length) return sttTermsCache.terms;
  const base = ['Jarvis', OWNER, 'OpenClaw', 'Claude', 'NotebookLM', 'Tapo', 'lo-fi', ...String(cfg('VOCAB', '')).split(',').map(x => x.trim()).filter(Boolean)]; // VOCAB in .env: names and words you use a lot
  const extra = [];
  const five = x => { let w = String(x || '').replace(/\s+/g, ' ').trim().split(' '); if (w.length > 5) w = w.filter(t => !/^(apartments?|and|&|the)$/i.test(t)); return w.slice(0, 5).join(' '); }; // Scribe: at most 5 words a term
  const terms = [...new Set([...base, ...extra].map(five).filter(x => x.length >= 2 && x.length <= 50))].slice(0, 100);
  sttTermsCache = { at: Date.now(), terms }; return terms;
}
function sttSpend(usd, secs) { // month-to-date transcription spend (OpenRouter's own reported cost per call)
  const m = new Date().toLocaleDateString('sv-SE').slice(0, 7), c = settings.sttCost && settings.sttCost.month === m ? settings.sttCost : { month: m, usd: 0, calls: 0, secs: 0 };
  setSettings({ sttCost: { month: m, usd: +(c.usd + (Number(usd) || 0)).toFixed(6), calls: c.calls + 1, secs: Math.round(c.secs + (secs || 0)) } });
}
function elKeyOnly() { try { return ((fs.readFileSync(path.join(CALLS_DIR, '.env.local'), 'utf8').match(/^ELEVENLABS_API_KEY=(.*)$/m) || [])[1] || '').trim(); } catch (_) { return ''; } }
async function scribeSTT(wav, lang, key, model, terms) {
  const fd = new FormData(); fd.append('model_id', model); if (lang !== null) fd.append('language_code', lang || 'en'); fd.append('tag_audio_events', 'false');
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav'); for (const k of terms || []) fd.append('keyterms', k);
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 25000);
  try {
    const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', signal: ac.signal, headers: { 'xi-api-key': key }, body: fd });
    if (!r.ok) throw new Error('Scribe HTTP ' + r.status + ': ' + (await r.text()).replace(/\s+/g, ' ').slice(0, 120));
    return { text: String((await r.json()).text || '').trim() };
  } finally { clearTimeout(timer); }
}
async function transcribeCloud(samples, lang) {
  const wav = wav16(cleanAudio(samples, 16000), 16000), el = elKeyOnly();
  if (el && settings.stt === 'scribe') {
    const terms = await sttTerms();
    try { return await scribeSTT(wav, lang, el, 'scribe_v2', terms); }
    catch (e) { console.log('hearing: scribe v2 failed, trying v1:', e.message.slice(0, 300)); try { return await scribeSTT(wav, lang, el, 'scribe_v1', []); } catch (e2) { console.log('hearing: scribe v1 failed:', e2.message.slice(0, 100)); } }
  }
  const key = orKey();
  if (!key) throw new Error('no OpenRouter key saved');
  if (!settings.stt || settings.stt === 'mai') { // p221: default is Microsoft MAI Transcribe 2 (about 0.5 s, $0.10 an hour, got the names right); on any failure the gpt-4o mini path below runs
    try {
      const ac3 = new AbortController(), t3 = setTimeout(() => ac3.abort(), 12000);
      try { const r3 = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', { method: 'POST', signal: ac3.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'microsoft/mai-transcribe-2', input_audio: { data: wav.toString('base64'), format: 'wav' }, temperature: 0 }) });
        if (r3.ok) { const j3 = await r3.json(); if (j3.text !== undefined) { sttSpend(j3.usage && j3.usage.cost, samples.length / 16000); return { text: String(j3.text || '').trim(), cost: j3.usage && j3.usage.cost }; } }
        else console.log('hearing: mai-transcribe-2 HTTP ' + r3.status + ', using gpt-4o mini');
      } finally { clearTimeout(t3); }
    } catch (e) { console.log('hearing: mai-transcribe-2 failed (' + String(e.message || e).slice(0, 80) + '), using gpt-4o mini'); }
  }
  if (settings.stt !== 'whisper') { // default: gpt-4o mini transcribe with the vocabulary (6% errors, about $0.15 an hour; settings.stt 'gpt4o' = full model, 'scribe' = ElevenLabs credits)
    try {
      const ac2 = new AbortController(); const t2 = setTimeout(() => ac2.abort(), 20000);
      const r2 = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', { method: 'POST', signal: ac2.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: settings.stt === 'gpt4o' ? 'openai/gpt-4o-transcribe' : 'openai/gpt-4o-mini-transcribe', input_audio: { data: wav.toString('base64'), format: 'wav' }, language: lang === undefined ? (settings.sttLang === 'auto' ? undefined : (settings.sttLang || 'en')) : (lang || undefined), prompt: (OWNER + " often mixes Hindi and English (Hinglish). Write English words in English and Hindi words in Roman letters, never in Devanagari. Names: ") + (await sttTerms()).join(', ') }) /* p168: no forced English */ }).finally(() => clearTimeout(t2));
      if (r2.ok) { const j2 = await r2.json(); if (j2.text !== undefined) { sttSpend(j2.usage && j2.usage.cost, samples.length / 16000); let tx = String(j2.text || '').trim();
        if (/Hinglish|Roman letters|Devanagari|mixes Hindi and English/i.test(tx)) { console.log('hearing: dropped an echo of the hearing hint (' + tx.length + ' chars)'); tx = ''; } // p185 (U6)
        return { text: tx, cost: j2.usage && j2.usage.cost }; } }
      else console.log('hearing: gpt-4o-transcribe HTTP ' + r2.status);
    } catch (e) { console.log('hearing: gpt-4o-transcribe failed:', e.message.slice(0, 100)); }
  }
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 20000);
  try {
    const r = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
      method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: STT_MODEL, input_audio: { data: wav.toString('base64'), format: 'wav' }, language: lang === undefined ? 'en' : (lang || undefined), temperature: 0 }),
    });
    if (!r.ok) throw new Error('STT HTTP ' + r.status + ': ' + (await r.text()).replace(/\s+/g, ' ').slice(0, 120));
    const j = await r.json();
    return { text: String(j.text || '').trim(), cost: j.usage && j.usage.cost };
  } finally { clearTimeout(timer); }
}

// ---- text to speech: Gemini on OpenRouter, expressive via inline tags (local Piper fallback) ----
const OR_VOICES = new Set(['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']);
// Tested 2026-11-14: OpenRouter passes `input` to Gemini as the transcript, so direction text gets read aloud.
// Inline delivery tags ([warmly], [thoughtfully], [soft laugh]...) are performed and never spoken.
async function remoteTTS(text, voice, plain) {
  const key = orKey();
  if (!key) throw new Error('no OpenRouter key saved (run add-openrouter-key.cmd)');
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch('https://openrouter.ai/api/v1/audio/speech', {
      method: 'POST', signal: ac.signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: TTS_MODEL, input: text, voice, response_format: 'pcm' }),
    });
    if (!r.ok) throw new Error('TTS HTTP ' + r.status + ': ' + (await r.text()).replace(/\s+/g, ' ').slice(0, 160));
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 2000) throw new Error('TTS returned too little audio');
    // far longer than the words need = it read the direction aloud; redo without it
    if (!plain && buf.length / 48000 > stripTags(text).length / 4 + 6) { console.log('tts: overlong audio, retrying once'); return remoteTTS(text, voice, true); }
    const n = buf.length >> 1, f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = buf.readInt16LE(i * 2) / 32768;
    return { samples: f, sampleRate: 24000 };
  } finally { clearTimeout(timer); }
}
async function localSynthText(text) {
  const parts = [];
  for (const s of S.sentences(stripTags(text))) parts.push(await S.synth(s));
  if (!parts.length) return { samples: new Float32Array(0), sampleRate: 22050 };
  const n = parts.reduce((x, a) => x + a.samples.length, 0), out = new Float32Array(n); let o = 0;
  for (const a of parts) { out.set(a.samples, o); o += a.samples.length; }
  return { samples: out, sampleRate: parts[0].sampleRate };
}

// ---- short spoken acknowledgements while Jarvis thinks (pre-made once per voice, cached on disk) ----
const ACKS = ['[warmly] Mm, one moment.', 'Right... let me see.', '[thoughtfully] Hmm, good question.', 'On it.', 'Give me a second.', 'Let me check.', 'Sure... one sec.'];
const ACK_DIR = path.join(dir, 'cache');
const ackCache = new Map();
let lastAck = -1;
const warming = new Set();
function ackFile(voice, i) { return path.join(ACK_DIR, `ack-${voice}-${i}.pcm`); }
function loadAckDisk(voice, i) {
  try { const b = fs.readFileSync(ackFile(voice, i)); const n = b.length >> 1, f = new Float32Array(n); for (let k = 0; k < n; k++) f[k] = b.readInt16LE(k * 2) / 32768; return { samples: f, sampleRate: 24000 }; } catch (_) { return null; }
}
async function warmAcks(voice) {
  if (warming.has(voice)) return; warming.add(voice);
  for (let i = 0; i < ACKS.length; i++) {
    const k = voice + '|' + i; if (ackCache.has(k)) continue;
    let a = OR_VOICES.has(voice) ? loadAckDisk(voice, i) : null;
    if (!a) {
      try {
        if (OR_VOICES.has(voice)) {
          a = await remoteTTS(ACKS[i], voice);
          const b = Buffer.alloc(a.samples.length * 2); for (let j = 0; j < a.samples.length; j++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a.samples[j])) * 32767), j * 2);
          fs.mkdirSync(ACK_DIR, { recursive: true }); fs.writeFileSync(ackFile(voice, i), b);
        } else a = await localSynthText(ACKS[i]);
      } catch (_) { continue; }
    }
    ackCache.set(k, a);
  }
  warming.delete(voice);
}
function pickAck(voice) {
  if (settings.acks !== true) return null; /* p187: no canned instant ack, it sounded out of place */
  const ready = []; for (let i = 0; i < ACKS.length; i++) if (ackCache.has(voice + '|' + i) && i !== lastAck) ready.push(i);
  if (ready.length < ACKS.length - 1) warmAcks(voice).catch(() => {});
  if (!ready.length) return null;
  const i = ready[Math.floor(Math.random() * ready.length)]; lastAck = i;
  return ackCache.get(voice + '|' + i);
}

let busy = false;
let curState = 'idle';
let activeCtx = null; // the turn currently running (any client may stop it)
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
// Every open screen (laptop HUD, phone) sees the same conversation and state.
function broadcast(obj) { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === 1) c.send(s); }
function nowLine() { // what Jarvis is up to, for the app's status chip when idle
  const d = new Date(), h = d.getHours(), m = d.getMinutes();
  if (typeof ownTimeActive !== 'undefined' && ownTimeActive) return 'On his own time';
  if (h === 3 && m < 45) return 'Dreaming';
  if (h === 20 && m < 15) return 'Reading your YouTube';
  if (inQuietHours()) return 'Quiet for the night';
  if (settings.away || presence.home === false) return 'Minding the flat';
  if (camState.people) return 'Keeping you company';
  return 'Around';
}
let lastNow = '';
setInterval(() => { const n = nowLine(); if (n !== lastNow) { lastNow = n; broadcast({ type: 'now', text: n }); } }, 30e3).unref();
function setStatus(state) { if (state !== 'idle' && activeCtx && activeCtx.lab) return; /* R2-06: lab turns never light the kiosk */ if (curState !== state) { curState = state; broadcast({ type: 'status', state }); } }
const history = []; // recent exchange, in memory only (cleared on restart / new chat)
let memDirty = 0, lastTurnAt = 0;
const INIT_LOG = path.join(os.homedir(), 'jarvis-lab', 'initiative.jsonl'); let lastInit = null;
function initLog(o) { try { fs.mkdirSync(path.dirname(INIT_LOG), { recursive: true }); fs.appendFileSync(INIT_LOG, JSON.stringify({ t: new Date().toLocaleString('sv-SE').replace(' ', 'T'), ...o }) + '\n', { mode: 0o600 }); } catch (_) { /* best effort */ } }
const NAG_STOP = new Set('that this with what your about have just still going been they them then than there here were will would could should into from okay yeah really maybe right actually want need know like some more much very also only even well'.split(' '));
const nagWords = t => [...new Set(String(t || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(w => w.length > 3 && !NAG_STOP.has(w)))];
const proLog = []; /* p211: lines he said on his own, for the no-nagging rule */
function naggy(text, who) { const now = Date.now(), mine = nagWords(text); if (mine.length < 2) return false;
  while (proLog.length && now - proLog[0].at > 3 * 3600e3) proLog.shift();
  for (const p of proLog) { const win = p.brushed ? 3 * 3600e3 : 60 * 60e3; if (now - p.at > win) continue;
    const shared = mine.filter(w => p.words.includes(w)).length; if (shared / Math.min(mine.length, p.words.length) >= 0.4) { console.log(`${who || 'nudge'}: skipped, same topic as ${Math.round((now - p.at) / 60e3)} min ago${p.brushed ? ' (he brushed it off)' : ''}`); return true; } }
  return false; }
const BRUSH_RE = /\b(later|not now|stop|go away|leave it|i know|chill|relax|shut up|enough|okay okay|i'?m (?:doing|going|on) it|give me (?:a )?(?:moment|minute|sec)|fine,? go|not again)\b/i;
function initiative(kind, text) { proLog.push({ at: Date.now(), words: nagWords(text), brushed: false }); while (proLog.length > 40) proLog.shift(); /* p211 */ lastInit = { at: Date.now(), kind, landed: false }; initLog({ kind, text: String(text || '').replace(/\s+/g, ' ').slice(0, 160) }); setTimeout(() => { try { lifeChanged(); } catch (_) {} }, 0); }
function initLanded(how) { if (lastInit && !lastInit.landed && Date.now() - lastInit.at < 10 * 60e3) { lastInit.landed = true; initLog({ kind: 'landed', of: lastInit.kind, how, after_s: Math.round((Date.now() - lastInit.at) / 1000) }); } }
const LAB_TEXT_RE = /^\s*(\[lab\]|\(lab rehearsal|\[voice\]\s*\(lab rehearsal)/i, LAB_USER_RE = /claude-lab|^bench-/; /* R1-01 */
const isLabText = t => LAB_TEXT_RE.test(String(t || '')); const labLog = []; /* R1-01: lab and bench lines, never in history */
function convoLog(role, text, meta) { /* p235: the day's conversations, kept for recall (workspace/convo, 0600) */
  try { if (role !== 'me' && role !== 'jarvis') return; if (activeCtx && (activeCtx.lab || activeCtx.test)) return; if (isLabText(text)) return;
    const t0 = String(text || '').replace(/\s+/g, ' ').trim(); if (!t0) return;
    const d = localDay(Date.now()), f = path.join(os.homedir(), '.openclaw', 'workspace', 'convo', d + '.md'); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(f)) fs.writeFileSync(f, `# Conversations ${d}\n\n`, { mode: 0o600 });
    const kind = meta && /thought|reminder|coach|camera|after the call/.test(String(meta)) ? ' (' + String(meta).split(' ·')[0] + ')' : '';
    fs.appendFileSync(f, `- ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} ${role === 'me' ? (OWNER) : 'Jarvis'}${kind}: ${t0.slice(0, 600)}\n`);
  } catch (_) { /* best effort */ } }
function remember(role, text, meta, files) { convoLog(role, text, meta); if (role === 'me' && proLog.length && Date.now() - proLog[proLog.length - 1].at < 3 * 60e3 && BRUSH_RE.test(String(text || ''))) { proLog[proLog.length - 1].brushed = true; console.log('nudge: he brushed it off, that topic waits 3 h'); } /* p211 */ if (role === 'me' && (isLabText(text) || (activeCtx && activeCtx.lab))) { labLog.push({ role: 'lab', text: String(text || '').slice(0, 2000), meta: meta || '', ts: Date.now() }); while (labLog.length > 40) labLog.shift(); console.log('lab: a lab line kept out of history'); return; } if (role === 'me') { memDirty++; lastTurnAt = Date.now(); initLanded('he answered'); } history.push({ role, text, meta: meta || '', ...(files && files.length ? { files } : {}), ts: Date.now() }); while (history.length > 40) history.shift(); saveHistorySoon(); }
const tally = { since: Date.now(), turns: 0, spend: 0 };

// ---- system stats for the HUD (read from /proc and /sys; nothing leaves the laptop) ----
let lastCpu = null;
function cpuPct() {
  const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = f[3] + (f[4] || 0), total = f.reduce((a, b) => a + b, 0);
  const prev = lastCpu; lastCpu = { idle, total };
  if (!prev || total === prev.total) return 0;
  return Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total)));
}
function memInfo() {
  const m = {}; for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) { const x = l.match(/^(\w+):\s+(\d+)/); if (x) m[x[1]] = +x[2]; }
  return { used: Math.round((m.MemTotal - m.MemAvailable) / 1024), total: Math.round(m.MemTotal / 1024) };
}
const readNum = f => { try { return parseFloat(fs.readFileSync(f, 'utf8')); } catch (_) { return NaN; } };
function cpuTemp() {
  try {
    for (const h of fs.readdirSync('/sys/class/hwmon')) {
      const name = fs.readFileSync(`/sys/class/hwmon/${h}/name`, 'utf8').trim();
      if (name === 'k10temp' || name === 'coretemp' || name === 'zenpower') { const t = readNum(`/sys/class/hwmon/${h}/temp1_input`); if (t > 0) return Math.round(t / 1000); }
    }
    let best = NaN; for (const z of fs.readdirSync('/sys/class/thermal')) if (z.startsWith('thermal_zone')) { const t = readNum(`/sys/class/thermal/${z}/temp`); if (t > 0 && !(t <= best * 1000)) best = t / 1000; }
    return Number.isNaN(best) ? null : Math.round(best);
  } catch (_) { return null; }
}
function battery() {
  try {
    for (const b of fs.readdirSync('/sys/class/power_supply')) if (b.startsWith('BAT')) {
      return { pct: readNum(`/sys/class/power_supply/${b}/capacity`), status: fs.readFileSync(`/sys/class/power_supply/${b}/status`, 'utf8').trim() };
    }
  } catch (_) { /* none */ }
  return null;
}
function disk() {
  try { const s = fs.statfsSync('/'); const gb = x => x * s.bsize / 1073741824; return { used: gb(s.blocks - s.bfree), total: gb(s.blocks) }; } catch (_) { return null; }
}
let gwUp = null, gpu = null;
function probeGateway() {
  const s = net.connect({ host: '127.0.0.1', port: 18789 });
  const done = ok => { gwUp = ok; s.destroy(); };
  s.setTimeout(800, () => done(false)); s.on('connect', () => done(true)); s.on('error', () => done(false));
}
function probeGpu() {
  const p = spawn('nvidia-smi', ['--query-gpu=utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let o = ''; p.stdout.on('data', d => o += d); p.on('error', () => { gpu = null; });
  p.on('close', code => { const m = o.trim().split(/\s*,\s*/).map(Number); gpu = code === 0 && m.length >= 2 && !m.some(Number.isNaN) ? { util: m[0], temp: m[1] } : null; });
}
let statTick = 0;
setInterval(() => {
  if (!wss.clients.size) return;
  try {
    if (statTick % 5 === 0) { probeGateway(); probeGpu(); readVolume(); }
    statTick++;
    broadcast({ type: 'stats', cpu: cpuPct(), mem: memInfo(), disk: disk(), temp: cpuTemp(), bat: battery(), gpu, gw: gwUp,
      up: Math.round(os.uptime()), load: os.loadavg()[0], session: sessionId(), turns: tally.turns, spend: tally.spend, volume });
  } catch (e) { /* stats are best effort */ }
}, 2000).unref();
// loudness envelope (0..1 per 40 ms) so screens can animate while the laptop speaks
function envelope(samples, rate) {
  const step = Math.max(1, Math.round(rate * 0.04)), out = [];
  for (let i = 0; i < samples.length; i += step) {
    let s = 0; const e = Math.min(samples.length, i + step);
    for (let j = i; j < e; j++) s += samples[j] * samples[j];
    out.push(Math.round(Math.min(1, Math.sqrt(s / (e - i)) * 4) * 100) / 100);
  }
  return out;
}

// ---- the laptop screen: what Jarvis can pull up and close ----
const X_ENV = { ...process.env, DISPLAY: ':0', XAUTHORITY: path.join(os.homedir(), '.Xauthority') };
let screen = null;   // {kind:'youtube'|'web'|'image'|'note'|'choices', ...}
let lastPick = '';   // option the user tapped; passed to the agent with the next message
let pulled = null;   // browser window opened for web pages
let volume = null;
function killPulled() {
  if (!pulled) return;
  const p = pulled; pulled = null;
  try { process.kill(-p.pid, 'SIGTERM'); } catch (_) { try { p.kill('SIGTERM'); } catch (__) { /* gone */ } }
}
// what's on the laptop screen survives restarts (kept in .screen.json; browser windows can't be restored)
const SCREEN_FILE = path.join(dir, '.screen.json');
function saveScreen() { try { if (screen && screen.kind !== 'web') fs.writeFileSync(SCREEN_FILE, JSON.stringify(screen), { mode: 0o600 }); else fs.rmSync(SCREEN_FILE, { force: true }); } catch (_) { /* ignore */ } }
try { const s0 = JSON.parse(fs.readFileSync(SCREEN_FILE, 'utf8')); if (s0 && s0.kind && Date.now() - (s0.ts || 0) < 12 * 3600e3) screen = s0; } catch (_) { /* nothing saved */ }
setTimeout(() => { try { if (screen && screen.alert && Date.now() - (screen.ts || 0) > 3 * 60e3) { setScreen(null); console.log('screen: cleared a camera alert left from before'); } } catch (_) { /* fine */ } }, 5000).unref();
function setScreen(item) {
  if (!item || item.kind !== 'web') killPulled();
  if (item && item.kind === 'youtube' && item.id) noteWatched(item.id, item.title);
  screen = item ? { ...item, ts: Date.now(), full: item.full != null ? !!item.full : !!(screen && screen.full) } : null;
  saveScreen();
  broadcast({ type: 'screen', item: screen });
}
function openPulled(url) {
  killPulled();
  const p = spawn('chromium', ['--user-data-dir=' + path.join(os.homedir(), '.config', 'jarvis-pull-browser'), '--class=JarvisPull',
    '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--start-maximized', '--autoplay-policy=no-user-gesture-required', '--app=' + url],
    { env: X_ENV, stdio: 'ignore', detached: true });
  p.on('error', () => { /* reported below via exit */ });
  p.unref(); pulled = p;
  p.on('exit', () => { if (pulled === p) { pulled = null; if (screen && screen.kind === 'web') { screen = null; broadcast({ type: 'screen', item: null }); } } });
  setTimeout(() => execFile('xdotool', ['search', '--sync', '--limit', '1', '--class', 'JarvisPull', 'windowactivate'], { env: X_ENV, timeout: 15000 }, () => {}), 400);
}
function safeUrl(u) { try { const x = new URL(String(u || '').trim()); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch (_) { return ''; } }
function ytId(u) { const m = String(u || '').match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/); return m ? m[1] : ''; }
const YT_UA = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.8' };
async function ytGet(u) {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 8000);
  try { const r = await fetch(u, { signal: ac.signal, headers: YT_UA }); return await r.text(); } finally { clearTimeout(timer); }
}
const jstr = m => { if (!m) return ''; try { return JSON.parse('"' + m[1] + '"'); } catch (_) { return m[1]; } };
const YT_STR = '((?:[^"\\\\]|\\\\.)*)';
const RE_TITLE = new RegExp('"title":\\{"runs":\\[\\{"text":"' + YT_STR + '"');
const RE_OWNER = new RegExp('"(?:ownerText|longBylineText)":\\{"runs":\\[\\{"text":"' + YT_STR + '"');
const RE_AGE = new RegExp('"publishedTimeText":\\{"simpleText":"' + YT_STR + '"');
const RE_LEN = new RegExp('"lengthText":\\{[\\s\\S]{0,400}?"simpleText":"' + YT_STR + '"');
function parseVideos(html, limit) {
  const out = [], seen = new Set(), parts = html.split('"videoRenderer":{"videoId":"');
  for (let k = 1; k < parts.length && out.length < limit; k++) {
    const seg = parts[k].slice(0, 8000), id = seg.slice(0, 11);
    if (!/^[\w-]{11}$/.test(id) || seen.has(id)) continue; seen.add(id);
    out.push({ id, title: jstr(seg.match(RE_TITLE)), channel: jstr(seg.match(RE_OWNER)), age: jstr(seg.match(RE_AGE)), duration: jstr(seg.match(RE_LEN)) });
  }
  return out;
}
async function ytSearch(q, limit) {
  return parseVideos(await ytGet('https://www.youtube.com/results?hl=en&search_query=' + encodeURIComponent(q)), limit || 1);
}
function agoText(iso) {
  const d = (Date.now() - Date.parse(iso)) / 1000; if (!(d >= 0)) return '';
  const u = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [n, w] of u) if (d >= n) { const v = Math.floor(d / n); return `${v} ${w}${v > 1 ? 's' : ''} ago`; }
  return 'just now';
}
const unxml = t => String(t || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
async function ytChannelUploads(name, limit) {
  let cid = /^UC[\w-]{22}$/.test(name) ? name : '';
  if (!cid) { // @handle page first (exact channel), then a channel search
    const h = await ytGet('https://www.youtube.com/@' + encodeURIComponent(name.replace(/^@/, '').replace(/\s+/g, ''))).catch(() => '');
    const m = h.match(/"externalId":"(UC[\w-]{22})"/) || h.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/);
    if (m) cid = m[1];
  }
  if (!cid) {
    const h = await ytGet('https://www.youtube.com/results?hl=en&sp=EgIQAg%253D%253D&search_query=' + encodeURIComponent(name));
    const m = h.match(/"channelRenderer":\{"channelId":"(UC[\w-]{22})"/); if (m) cid = m[1];
  }
  if (!cid) return [];
  const x = await ytGet('https://www.youtube.com/feeds/videos.xml?channel_id=' + cid);
  const author = unxml((x.match(/<author>\s*<name>([^<]*)/) || [])[1]);
  return x.split('<entry>').slice(1, 1 + limit).map(e => ({ id: (e.match(/<yt:videoId>([^<]+)/) || [])[1], title: unxml((e.match(/<title>([^<]*)/) || [])[1]), channel: author, age: agoText((e.match(/<published>([^<]+)/) || [])[1]), duration: '' })).filter(v => v.id);
}
const ytKnown = new Map(); // id -> title, from recent searches
const ytChan = new Map();  // id -> channel name, from recent searches
// what the owner watched (id, title, channel), newest first: feeds the HUD's own YouTube home
const YT_RECENT_FILE = path.join(dir, '.yt-recent.json');
let ytRecent = []; try { ytRecent = JSON.parse(fs.readFileSync(YT_RECENT_FILE, 'utf8')); if (!Array.isArray(ytRecent)) ytRecent = []; } catch (_) { /* first run */ }
function noteWatched(id, title) {
  const old = ytRecent.find(v => v.id === id);
  ytRecent = [{ id, title: title || (old && old.title) || '', channel: ytChan.get(id) || (old && old.channel) || '', ts: Date.now() }, ...ytRecent.filter(v => v.id !== id)].slice(0, 30);
  try { fs.writeFileSync(YT_RECENT_FILE, JSON.stringify(ytRecent), { mode: 0o600 }); } catch (_) { /* ignore */ }
}
// "open YouTube": a YouTube home inside the HUD (search bar, watch again, new from your channels), never a browser window.
// Logged-out youtube.com has no home feed and won't load in a frame, so we build it from what the owner actually watches.
async function youtubeHome() {
  const chans = [...new Set(ytRecent.map(v => v.channel).filter(Boolean))].slice(0, 4);
  const lists = await Promise.allSettled(chans.map(c => ytChannelUploads(c, 3)));
  const items = [], seen = new Set();
  const add = (v, sec) => { if (v && v.id && !seen.has(v.id) && items.length < 16) { seen.add(v.id); items.push({ id: v.id, title: v.title || '', channel: v.channel || '', age: v.age || '', duration: v.duration || '', sec }); } };
  lists.forEach(r => { if (r.status === 'fulfilled') r.value.forEach(v => add(v, 'New from your channels')); });
  ytRecent.slice(0, 4).forEach(v => add(v, 'Watch again'));
  for (const v of items) { ytKnown.set(v.id, v.title); if (v.channel) ytChan.set(v.id, v.channel); }
  setScreen({ kind: 'choices', title: 'Home', search: true, items });
  return 'YouTube is open on the laptop screen, inside the Jarvis HUD (not a browser), with a search bar' +
    (items.length ? ` and ${items.length} videos: ` + items.slice(0, 8).map((v, i) => `${i + 1}. ${v.title} | ${v.channel || '?'}`).join('; ') + '.' : '; nothing watched yet to suggest.') + ' Ask what they want to watch.';
}
// youtube.com addresses with no single video (home, search results, a channel): handle them in the HUD too
async function ytUrlRoute(u) {
  let x; try { x = new URL(u); } catch (_) { return null; }
  if (!/(^|\.)youtube\.com$/i.test(x.hostname) || ytId(u)) return null;
  const p = x.pathname.replace(/\/+$/, ''), q = x.searchParams.get('search_query') || x.searchParams.get('q');
  if (p === '/results' && q) return youtubeFind({ query: q, limit: 8 });
  const ch = p.match(/^\/(@[\w.-]+)/) || p.match(/^\/(?:c|user)\/([\w.-]+)/) || p.match(/^\/channel\/(UC[\w-]{22})/);
  if (ch) return youtubeFind({ channel: ch[1], limit: 8 });
  return youtubeHome();
}
async function youtubeFind(a) {
  const limit = Math.max(1, Math.min(8, Math.round(Number(a.limit) || 6)));
  let items = [];
  if (a.channel) items = await ytChannelUploads(String(a.channel), limit);
  if (a.query || !items.length) {
    const q = String(a.query || a.channel || '').trim();
    if (q) { const more = await ytSearch(q, limit); for (const v of more) if (!items.some(x => x.id === v.id) && items.length < limit) items.push(v); }
  }
  if (!items.length) return 'No videos found.';
  for (const v of items) { ytKnown.set(v.id, v.title); if (v.channel) ytChan.set(v.id, v.channel); }
  if (a.show_options !== false && items.length > 1) {
    setScreen({ kind: 'choices', title: String(a.title || (a.channel ? `Latest from ${items[0].channel || a.channel}` : `YouTube: ${a.query}`)).slice(0, 120), search: true, items });
  }
  return (a.show_options !== false && items.length > 1 ? 'These options are now on the laptop screen (numbered). ' : '') + 'Results:\n' +
    items.map((v, i) => `${i + 1}. ${v.title} | ${v.channel || '?'} | ${v.age || '?'}${v.duration ? ' | ' + v.duration : ''} | https://www.youtube.com/watch?v=${v.id}`).join('\n');
}
function readVolume() {
  execFile('wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@'], { timeout: 3000 }, (e, out) => { const m = /Volume:\s*([\d.]+)/.exec(String(out || '')); if (m) volume = Math.round(parseFloat(m[1]) * 100); });
}
function setVolume(p) {
  p = Math.max(0, Math.min(100, Math.round(Number(p) || 0)));
  return new Promise(res => execFile('wpctl', ['set-volume', '@DEFAULT_AUDIO_SINK@', (p / 100).toFixed(2)], { timeout: 3000 }, e => {
    if (!e) { volume = p; broadcast({ type: 'volume', percent: p }); } res(e ? 'Could not change the volume.' : `Volume set to ${p}%.`);
  }));
}
function setFull(on, ctx) { // full screen for whatever is showing: video, spreadsheet, image, note, camera
  const priv = !!(ctx && ctx.test), scr = priv ? ctx.sheetScr : screen;
  if (!scr) return 'Nothing is on the screen to make full screen.';
  if (scr.kind === 'web') return 'That is a separate browser window; press F11 in it for full screen. Videos, spreadsheets, pictures, notes and the camera can go full screen here.';
  on = on == null ? !scr.full : !!on;
  if (priv) { ctx.sheetScr = { ...scr, full: on }; if (ctx.ws) send(ctx.ws, { type: 'screen', item: ctx.sheetScr }); }
  else { screen = { ...screen, full: on }; saveScreen(); broadcast({ type: 'screen', item: screen }); }
  return on ? 'It fills the whole screen now.' : 'Back to the normal view.';
}
async function showOnScreen(a) {
  const kind = String(a.kind || '');
  if (kind === 'youtube') {
    let id = ytId(a.url), title = String(a.title || '');
    if (!id && (a.query || a.title)) { const f = (await ytSearch(String(a.query || a.title), 1).catch(() => []))[0]; if (f) { id = f.id; if (!title) title = f.title; } }
    if (!id && !a.query && !a.title && !a.url) return youtubeHome();
    if (!id && a.url) { const r = await ytUrlRoute(String(a.url)); if (r) return r; }
    if (!id) return 'Could not find that video on YouTube.';
    if (!title) title = ytKnown.get(id) || '';
    setScreen({ kind: 'youtube', id, title: (title || 'YouTube video').slice(0, 160) });
    return `Now playing "${title || id}" on the laptop screen.`;
  }
  if (kind === 'web') {
    let u = safeUrl(a.url); if (!u) return 'I need a full http(s) URL for a web page.';
    { const of = ownFileOf(u); if (of) { if (/[.]xml$/i.test(of.name)) return OWN_HTML_NO; u = ownLink(of) + (/[.](html?|svg)$/i.test(of.name) ? '&live=1' : ''); } } // p149, p177: our own pages open live, sandboxed
    if (ytId(u)) return showOnScreen({ kind: 'youtube', url: u, title: a.title });
    { const r = await ytUrlRoute(u); if (r) return r; } // youtube.com home/search/channel: the HUD, not a browser
    if (!a.browser) return winOpen({ what: 'web', url: u, title: a.title });
    openPulled(u); setScreen({ kind: 'web', url: u, title: String(a.title || new URL(u).hostname).slice(0, 160) });
    return `Opened ${u} in a browser window on the laptop.`;
  }
  if (kind === 'image') {
    const u = safeUrl(a.url); if (!u) return 'I need a full http(s) image URL.';
    setScreen({ kind: 'image', url: u, title: String(a.title || '').slice(0, 160) });
    return 'The image is on the laptop screen.';
  }
  if (kind === 'note') {
    setScreen({ kind: 'note', title: String(a.title || 'Note').slice(0, 160), text: String(a.text || '').slice(0, 6000), ...(/^(large|huge)$/.test(String(a.size || '')) ? { size: String(a.size) } : {}) });
    return 'The note is on the laptop screen.';
  }
  return 'Unknown kind; use youtube, web, image or note.';
}
// ---- windows: whatever Jarvis pulls up opens as a small window over his screen; voice (or a tap) moves, sizes, focuses and closes them ----
const WINS_FILE = path.join(dir, '.wins.json'), WIN_MAX = 6, HOME = os.homedir();
const WIN_MODES = new Set(['small', 'big', 'left', 'right', 'top', 'bottom', 'full', 'min', 'tile', 'free']);
const KIND_NAME = { web: 'Web', youtube: 'YouTube', file: 'File', folder: 'Folder', term: 'Terminal', chat: 'Chat', note: 'Note', image: 'Image', compose: 'Claude' };
let wins = [], winFocus = '', winZ = 1;
try { const w0 = JSON.parse(fs.readFileSync(WINS_FILE, 'utf8')); if (w0 && Array.isArray(w0.items) && Date.now() - (w0.ts || 0) < 12 * 3600e3) { wins = w0.items.filter(w => w && w.id && KIND_NAME[w.kind]).slice(0, WIN_MAX); winFocus = w0.focus || ''; winZ = Math.max(1, ...wins.map(w => w.z || 1)); } } catch (_) { /* none yet */ }
const winPublic = w => { const { path: _p, src: _s, ...rest } = w; return rest; };
let liveSubs = new Set(), pushT = null;
const liveCount = () => wins.filter(w => w.live).length;
function liveSync() {
  for (const id of [...LIVE.tabs.keys()]) { const w = wins.find(x => x.id === id && x.live); if (!w) LIVE.close(id).catch(() => {}); else LIVE.pause(id, w.mode === 'min').catch(() => {}); }
}
function pushWinsSoon() { clearTimeout(pushT); pushT = setTimeout(pushWins, 300); }
function pushWins() {
  clearTimeout(pushT); try { liveSync(); } catch (_) { /* fine */ }
  try { fs.writeFileSync(WINS_FILE, JSON.stringify({ items: wins, focus: winFocus, ts: Date.now() }), { mode: 0o600 }); } catch (_) { /* ignore */ }
  broadcast({ type: 'wins', items: wins.map(winPublic), focus: winFocus });
}
LIVE.on('frame', (id, data) => { if (!liveSubs.size) return; const msg = JSON.stringify({ type: 'live_frame', id, data }); for (const c of liveSubs) if (c.readyState === 1 && c.bufferedAmount < 3e6) c.send(msg); });
LIVE.on('info', (id, url, title) => {
  const w = wins.find(x => x.id === id); if (!w) return;
  if (/^https?:/.test(url || '')) w.url = url;
  const t = String(title || '').trim(), looksLikeUrl = !t || /^(https?:\/\/|about:)/.test(t) || (!/\s/.test(t) && /[./]/.test(t));
  w.title = (!looksLikeUrl ? t : /^https?:/.test(url || '') ? new URL(url).hostname.replace(/^www\./, '') : w.title).slice(0, 120);
  pushWinsSoon();
});
LIVE.on('gone', ids => { if (ids.length) broadcast({ type: 'live_gone', ids }); });
const winLabel = w => `${w.n} ${KIND_NAME[w.kind] || 'Window'}${w.title ? ': ' + w.title : ''}`;
const winBack = w => (w.prev && w.prev !== 'full' && w.prev !== 'min' ? w.prev : 'small');
function winFree() { for (let n = 1; ; n++) if (!wins.some(w => w.n === n)) return n; }
function winAdd(w, extra) {
  let dropped = '';
  if (wins.length >= WIN_MAX) {
    const old = wins.filter(x => x.id !== winFocus).sort((a, b) => (a.mode === 'min' ? 0 : 1) - (b.mode === 'min' ? 0 : 1) || (a.z || 0) - (b.z || 0))[0];
    if (old) { wins = wins.filter(x => x !== old); dropped = ` (I closed ${old.title || 'an old window'} to make room.)`; }
  }
  const mode = WIN_MODES.has(w.mode) && w.mode !== 'min' && w.mode !== 'tile' ? w.mode : 'small';
  Object.assign(w, { id: crypto.randomBytes(5).toString('hex'), n: winFree(), mode, ts: Date.now(), z: ++winZ });
  w.title = String(w.title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (mode === 'full') for (const x of wins) if (x.mode === 'full') x.mode = winBack(x);
  if (mode === 'left' || mode === 'right') for (const x of wins) if (x.mode === mode) x.mode = 'small';
  wins.push(w); winFocus = w.id; pushWins();
  console.log(`window: opened ${winLabel(w)} (${mode})`);
  return `Opened window ${w.n} (${(KIND_NAME[w.kind] || 'window').toLowerCase()}${w.title ? ': ' + w.title : ''}).${dropped}${extra || ''}`;
}

// what Jarvis may show from the laptop: the owner's own files, never hidden files, keys or the dsh setup
const WIN_SECRET = /(^|\/)\.|secret|credential|token|passw|\.env$|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$|vapid|cookie|(^|\/)dsh/i;
let wsReal = WORKSPACE; try { wsReal = fs.realpathSync(WORKSPACE); } catch (_) { /* not there yet */ }
function winRel(real) {
  if (real === HOME) return '~';
  if (real === wsReal || real.startsWith(wsReal + path.sep)) { const r = path.relative(wsReal, real); return r && WIN_SECRET.test(r) ? '' : 'jarvis' + (r ? '/' + r : ''); }
  if (real.startsWith(HOME + path.sep)) { const r = path.relative(HOME, real); return WIN_SECRET.test(r) ? '' : r; }
  return '';
}
function winPath(p) { // an explicit path (absolute, ~/..., jarvis/..., or relative to home) that may be shown, or ''
  let s = String(p || '').trim(); if (!s) return '';
  s = s.replace(/^~\/\.openclaw\/workspace(?=\/|$)/, WORKSPACE).replace(/^jarvis(?=\/|$)/i, WORKSPACE).replace(/^~(?=\/|$)/, HOME);
  if (!path.isAbsolute(s)) s = path.join(HOME, s);
  try { const real = fs.realpathSync(s); return winRel(real) ? real : ''; } catch (_) { return ''; }
}
const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i, VID_RE = /\.(mp4|webm|mov|m4v|mkv|ogv)$/i, AUD_RE = /\.(mp3|wav|ogg|m4a|flac|opus|aac)$/i, SHEET_RE = /\.(xlsx|xlsm|csv|tsv)$/i;
function fileType(p) { if (/\.pdf$/i.test(p)) return 'pdf'; if (IMG_RE.test(p)) return 'image'; if (VID_RE.test(p)) return 'video'; if (AUD_RE.test(p)) return 'audio'; if (SHEET_RE.test(p)) return 'sheet'; if (/\.(docx|odt)$/i.test(p)) return 'doc'; if (/\.(zip|gz|tgz|xz|7z|rar|exe|bin|so|o|onnx|iso|deb|xls|ppt|pptx|db|sqlite)$/i.test(p)) return 'other'; return 'text'; }
const WIN_MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', mkv: 'video/x-matroska', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', opus: 'audio/ogg', aac: 'audio/aac' };
const winRedact = s => String(s)
  .replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{6,}/g, '[hidden]')
  .replace(/\b[0-9a-f]{40,}\b/gi, '[hidden]')
  .replace(/\b(sk|pk|rk|ghp|gho|github_pat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, '[hidden]')
  .replace(/\b(Bearer|Basic)\s+[\w.~+/-]{12,}=*/gi, '$1 [hidden]')
  .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization|cookie|auth)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[hidden]');

// finding files by name words ("resume pdf", "latest lease"): a light index of the home folder, rebuilt at most every 3 minutes
let fileIdx = null, fileIdxAt = 0, fileIdxP = null;
const IDX_SKIP = /^(node_modules|__pycache__|site-packages|venv|models|cache|snap|dist|build|target|soul-history|looks|go|bench-.*)$/i;
function buildFileIdx() {
  if (fileIdx && Date.now() - fileIdxAt < 180e3) return Promise.resolve(fileIdx);
  if (fileIdxP) return fileIdxP;
  fileIdxP = (async () => {
    const out = [];
    const walk = async (d, depth) => {
      if (out.length > 40000 || depth > 6) return;
      let ents; try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (e.name.startsWith('.') || IDX_SKIP.test(e.name)) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) { out.push({ p, dir: true }); await walk(p, depth + 1); } else if (e.isFile()) out.push({ p });
      }
    };
    await walk(HOME, 0); await walk(WORKSPACE, 0);
    fileIdx = out; fileIdxAt = Date.now(); fileIdxP = null; return out;
  })();
  return fileIdxP;
}
const FILE_STOP = new Set('a an the my me of for to on in up file files document documents doc please pull open show bring find get that this latest last newest recent most called named from with and folder directory'.split(' '));
const TYPE_WORDS = { pdf: /\.pdf$/i, pdfs: /\.pdf$/i, image: IMG_RE, images: IMG_RE, picture: IMG_RE, pictures: IMG_RE, photo: IMG_RE, photos: IMG_RE, screenshot: IMG_RE, video: VID_RE, videos: VID_RE, song: AUD_RE, audio: AUD_RE, recording: AUD_RE, spreadsheet: SHEET_RE, excel: SHEET_RE, sheet: SHEET_RE, csv: /\.csv$/i, word: /\.(docx|odt)$/i, docx: /\.docx$/i, text: /\.(txt|md)$/i, markdown: /\.md$/i, log: /\.log$/i, script: /\.(sh|py|js)$/i, python: /\.py$/i };
async function findFiles(q, wantDir) {
  const raw = String(q || '').toLowerCase();
  const words = raw.split(/[^a-z0-9]+/).filter(w => w && !FILE_STOP.has(w));
  const types = words.filter(w => TYPE_WORDS[w]).map(w => TYPE_WORDS[w]), names = words.filter(w => !TYPE_WORDS[w]);
  const newest = /\b(latest|last|newest|recent)\b/.test(raw);
  if (!names.length && !types.length) return [];
  const hits = [];
  for (const f of await buildFileIdx()) {
    if (!!f.dir !== !!wantDir) continue;
    if (types.length && !types.some(r => r.test(f.p))) continue;
    const base = path.basename(f.p).toLowerCase(), rel = f.p.toLowerCase();
    let s = 0, ok = true;
    for (const w of names) { if (base === w || base.replace(/\.[^.]+$/, '') === w) s += 6; else if (base.includes(w)) s += base.startsWith(w) ? 4 : 3; else if (rel.includes(w)) s += 1; else { ok = false; break; } }
    if (ok) hits.push({ p: f.p, s });
  }
  hits.sort((a, b) => b.s - a.s);
  const top = hits.slice(0, 80), now = Date.now();
  for (const h of top) { try { h.m = (await fs.promises.stat(h.p)).mtimeMs; } catch (_) { h.m = 0; } }
  const maxS = top.length ? top[0].s : 0;
  const rank = h => newest ? (h.s >= maxS - 1 ? 1e15 : 0) + h.m : h.s * 1e13 + (now - h.m < 7 * 864e5 ? 5e12 : 0) + h.m / 1e3;
  top.sort((a, b) => rank(b) - rank(a));
  return top.filter(h => { try { return !!winRel(fs.realpathSync(h.p)); } catch (_) { return false; } }).slice(0, 8);
}
async function fileText(p, t) {
  if (t === 'doc') {
    const entry = /\.odt$/i.test(p) ? 'content.xml' : 'word/document.xml';
    const xml = await new Promise((res, rej) => execFile('unzip', ['-p', p, entry], { maxBuffer: 30e6, timeout: 10000 }, (e, o) => e ? rej(e) : res(String(o))));
    return deEnt(xml.replace(/<\/w:p>|<\/text:p>|<\/text:h>|<text:line-break\/>|<w:br\/>/g, '\n').replace(/<w:tab\/>|<text:tab\/>/g, '\t').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim();
  }
  const fd = await fs.promises.open(p, 'r');
  try {
    const size = (await fd.stat()).size, buf = Buffer.alloc(Math.min(2e6, size)); await fd.read(buf, 0, buf.length, 0);
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString('utf8') + (size > buf.length ? '\n\n[... the rest of the file is not shown]' : '');
  } finally { await fd.close(); }
}
async function folderFeed(w) {
  let ents = []; try { ents = await fs.promises.readdir(w.path, { withFileTypes: true }); } catch (_) { return { error: 'That folder is gone.' }; }
  const items = [];
  for (const e of ents) {
    if (e.name.startsWith('.') || items.length >= 300) continue;
    const p = path.join(w.path, e.name); if (!winRel(p)) continue;
    let st = null; try { st = await fs.promises.stat(p); } catch (_) { continue; }
    items.push({ name: e.name, dir: st.isDirectory(), size: st.size, at: st.mtimeMs });
  }
  items.sort((a, b) => (b.dir - a.dir) || b.at - a.at);
  return { items, where: winRel(w.path) };
}

// terminals: live logs of Jarvis, OpenClaw and other services, the system monitor, tmux panes (never dsh)
const winRun = (cmd, args, opt) => new Promise(r => execFile(cmd, args, { timeout: 6000, maxBuffer: 6e6, ...(opt || {}) }, (e, o, er) => r(String(o || '') || String(er || ''))));
let unitCache = { at: 0, list: [] };
async function userUnits() {
  if (Date.now() - unitCache.at < 60e3) return unitCache.list;
  const o = await winRun('systemctl', ['--user', 'list-units', '--type=service', '--all', '--no-legend', '--plain']);
  const list = o.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(n => n && n.endsWith('.service') && !/dsh/i.test(n)).map(n => n.replace(/\.service$/, ''));
  unitCache = { at: Date.now(), list }; return list;
}
async function tmuxPanes() {
  const o = await winRun('tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{session_name}:#{window_index}.#{pane_index}\t#{pane_current_command}']);
  return o.split('\n').map(l => l.split('\t')).filter(x => x.length === 3 && x[1]).map(([session, target, cmd]) => ({ session, target, cmd }));
}
async function termSource(q) {
  const t = String(q || '').toLowerCase().trim();
  if (/\bdsh\b/.test(t)) return null;
  if (!t || /\b(jarvis|server|web|you|your|yours)\b/.test(t)) return { src: 'unit:jarvis-web', title: 'Jarvis server log' };
  if (/openclaw|gateway|brain|agent|model/.test(t)) return { src: 'unit:openclaw-gateway', title: 'OpenClaw gateway log' };
  if (/\b(system|top|process|processes|cpu|memory|ram|load|htop|monitor)\b/.test(t)) return { src: 'top', title: 'System monitor' };
  if (/reflect|nightly|dream/.test(t)) return { src: 'log:' + path.join(HOME, 'jarvis-lab', 'reflect.log'), title: 'Nightly reflection log' };
  if (/guard/.test(t)) return { src: 'unit:jarvis-memguard', title: 'Memory guard log' };
  for (const p of await tmuxPanes()) if (t.includes(p.session.toLowerCase()) || t.includes(p.target)) return { src: 'tmux:' + p.target, title: 'tmux ' + p.target + ' (' + p.cmd + ')' };
  const words = t.split(/[^a-z0-9]+/).filter(w => w.length > 2 && !/^(the|log|logs|terminal|output|service|show|for|and|live)$/.test(w));
  const u = (await userUnits()).find(n => words.some(w => n.toLowerCase().includes(w)));
  return u ? { src: 'unit:' + u, title: u + ' log' } : null;
}
async function termFeed(w) {
  const s = String(w.src || ''); let text = '';
  if (s.startsWith('unit:')) {
    const unit = s.slice(5); if (/dsh/i.test(unit)) return { lines: ['Not available.'] };
    text = (await winRun('journalctl', ['--user', '-u', unit, '-n', '220', '--no-pager', '-o', 'short'])).replace(/^\w{3} \d+ (\d\d:\d\d:\d\d) \S+ [^:\n]+: /gm, '$1  ');
  } else if (s === 'top') text = (await winRun('top', ['-b', '-n', '1', '-w', '150'])).split('\n').slice(0, 40).join('\n');
  else if (s.startsWith('log:')) { try { const p = s.slice(4), st = await fs.promises.stat(p), fd = await fs.promises.open(p, 'r'); try { const n = Math.min(65536, st.size), b = Buffer.alloc(n); await fd.read(b, 0, n, st.size - n); text = b.toString('utf8'); } finally { await fd.close(); } } catch (_) { text = '(no log yet)'; } }
  else if (s.startsWith('tmux:')) text = await winRun('tmux', ['capture-pane', '-p', '-J', '-t', s.slice(5), '-S', '-200']);
  return { lines: winRedact(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+$/, '').split('\n').slice(-220).map(l => l.slice(0, 400)), live: true };
}

// chats: this conversation, Jarvis's chats with Claude, his own time, OpenClaw's main chat (read-only from the agent store)
const AGENT_DB = path.join(HOME, '.openclaw', 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
const CHAT_PY = 'import sqlite3,sys,json\nc=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True)\nr=c.execute("select f.c3,f.c0,f.c4,w.session_key from session_transcript_fts_content f join session_windows w on w.session_id=f.c1 where w.session_key like ? order by f.c4 desc limit ?",(sys.argv[2],int(sys.argv[3]))).fetchall()\nprint(json.dumps(r))';
function chatClean(t, role, key) {
  let s = String(t || '').replace(/<feel:[a-z]+>\s*/gi, '');
  if (role === 'user') {
    for (let i = 0; i < 14; i++) {
      const s0 = s;
      s = s.replace(/^\s*\/think \w+\s*/i, '').replace(/^\s*\[[^\]\n]{0,90}\]\s*/, '');
      if (/^\s*\(/.test(s)) { let d = 0, j = s.indexOf('('); for (; j < s.length && j < 6000; j++) { if (s[j] === '(') d++; else if (s[j] === ')' && --d === 0) break; } if (j < s.length && j < 6000) s = s.slice(j + 1); }
      if (s === s0) break;
    }
    if (/claude-lab/.test(key || '')) s = s.replace(/^This is Claude, the AI who helps build you[\s\S]*?Answer as yourself\.\s*/, '');
  }
  return winRedact(s.trim()).slice(0, 3000);
}
async function chatFeed(w) {
  const s = String(w.src || '');
  if (s === 'jarvis') return { msgs: history.slice(-40).map(h => ({ who: h.role === 'me' ? (OWNER) : 'Jarvis', text: winRedact(String(h.text || '')).slice(0, 3000), at: h.ts || 0 })) };
  if (s === 'claude') {
    const msgs = []; let names = []; try { names = (await fs.promises.readdir(ADV_DONE)).filter(n => n.endsWith('.json')).sort(); } catch (_) { /* none */ }
    for (const n of names.slice(-12)) {
      try {
        const f = path.join(ADV_DONE, n), q = JSON.parse(await fs.promises.readFile(f, 'utf8')), at = q.ts || (await fs.promises.stat(f)).mtimeMs;
        let adv = q.advice; if (!adv) { try { adv = JSON.parse(await fs.promises.readFile(path.join(ADV_OUT, n), 'utf8')).advice; } catch (_) { /* unanswered */ } }
        msgs.push({ who: 'Jarvis asked Claude', text: winRedact(String(q.question || '')).slice(0, 2000), at });
        if (adv) msgs.push({ who: 'Claude', text: winRedact(String(adv)).slice(0, 3000), at: at + 1 });
      } catch (_) { /* skip a broken one */ }
    }
    const lab = await chatFeed({ src: 'oc:%claude-lab-%' });
    return { msgs: [...msgs, ...(lab.msgs || [])].sort((a, b) => a.at - b.at).slice(-80) };
  }
  if (s.startsWith('oc:')) {
    let rows = []; try { rows = JSON.parse(await winRun('python3', ['-I', '-c', CHAT_PY, AGENT_DB, s.slice(3), '90'], { timeout: 8000 })); } catch (_) { return { error: 'Could not read that chat.' }; }
    return { msgs: rows.reverse().map(([role, text, at, key]) => ({ who: role === 'user' ? (/claude-lab/.test(key) ? 'Claude' : /bench-/.test(key) ? 'Lab' : /jarvis-own/.test(key) ? 'Own time' : (OWNER)) : 'Jarvis', text: chatClean(text, role, key), at: Number(at) || 0 })).filter(m => m.text && !/^\W*NOTHING\W*$/.test(m.text)) };
  }
  return { msgs: [] };
}
function chatSource(q) {
  const t = String(q || '').toLowerCase();
  if (/claude|lab|advice/.test(t)) return { src: 'claude', title: 'Jarvis and Claude' };
  if (/\bown\b|thinking|himself|yourself|alone|diary|agenda|free time/.test(t)) return { src: 'oc:%jarvis-own-%', title: 'His own time' };
  if (/openclaw|main session|telegram|whatsapp|other/.test(t)) return { src: 'oc:agent:main:main', title: 'OpenClaw main chat' };
  return { src: 'jarvis', title: 'Our conversation' };
}

// web pages: the laptop shows the real page; phones (and the laptop without its frame helper) get a clean reading view
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: ', ', ndash: '-', hellip: '...', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', copy: '(c)', middot: '·', bull: '·' };
function deEnt(s) { return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => { if (e[0] !== '#') return ENT[e.toLowerCase()] !== undefined ? ENT[e.toLowerCase()] : m; try { return String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1)); } catch (_) { return ''; } }); }
const PRIV_IP = a => /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(a) || /^(::1?$|f[cd]|fe80|::ffff:)/i.test(a);
async function publicFetch(u, n) {
  const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error('not a web page');
  const addrs = await require('dns').promises.lookup(x.hostname, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some(a => PRIV_IP(a.address))) throw new Error('not a public web page');
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 9000);
  try {
    const r = await fetch(u, { redirect: 'manual', signal: ac.signal, headers: YT_UA });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) { if ((n || 0) >= 4) throw new Error('too many redirects'); return publicFetch(new URL(loc, u).href, (n || 0) + 1); }
    const ct = r.headers.get('content-type') || '';
    if (!/html|text\/plain|xml/i.test(ct)) throw new Error('not a readable page (' + (ct.split(';')[0] || 'unknown') + ')');
    const rd = r.body.getReader(), chunks = []; let size = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; size += value.length; chunks.push(value); if (size > 3e6) { try { rd.cancel(); } catch (_) { /* fine */ } break; } }
    return { url: u, html: Buffer.concat(chunks).toString('utf8') };
  } finally { clearTimeout(tm); }
}
function readable(html, base) {
  const title = deEnt(((/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i.exec(html) || /<title[^>]*>([^<]{1,300})/i.exec(html) || [])[1] || '').trim());
  let h = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|template|iframe|form|nav|footer|header|aside|button|select)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = /<(article|main)\b[\s\S]*?<\/\1>/i.exec(h); if (main && main[0].length > 1500) h = main[0];
  const blocks = [], re = /<(h[1-4]|p|li|pre|blockquote|dd)\b[^>]*>([\s\S]*?)<\/\1>/gi; let m;
  while ((m = re.exec(h)) && blocks.length < 400) {
    const tag = m[1].toLowerCase(), t = deEnt(m[2].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t\f\r]+/g, ' ').replace(/ *\n */g, '\n').trim();
    if (!t || (t.length < 25 && (tag === 'p' || tag === 'dd' || tag === 'blockquote'))) continue;
    blocks.push({ t: tag[0] === 'h' ? 'h' : tag === 'li' ? 'li' : tag === 'pre' ? 'pre' : 'p', s: t.slice(0, 2400) });
  }
  let image = ''; const og = (/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i.exec(html) || [])[1]; if (og) { try { image = safeUrl(new URL(deEnt(og), base).href); } catch (_) { /* bad url */ } }
  return { title, blocks, image };
}
function ddgResults(html) {
  const results = [];
  for (const part of html.split(/class="result__a"/).slice(1)) {
    const href = (/href="([^"]+)"/.exec(part) || [])[1]; if (!href) continue;
    const title = deEnt(((/>([\s\S]*?)<\/a>/.exec(part) || [])[1] || '').replace(/<[^>]+>/g, '')).trim();
    const snippet = deEnt(((/class="result__snippet"[^>]*>([\s\S]*?)<\/(a|td|div)>/.exec(part) || [])[1] || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    let url = ''; try { const x = new URL(deEnt(href), 'https://duckduckgo.com'); url = safeUrl(x.searchParams.get('uddg') || x.href); } catch (_) { /* skip */ }
    if (url && title && !/duckduckgo\.com\/y\.js/.test(url)) results.push({ title: title.slice(0, 200), url, snippet: snippet.slice(0, 400) });
    if (results.length >= 15) break;
  }
  return { title: 'Search', results };
}
const readerCache = new Map();
async function webReader(w) {
  const c = readerCache.get(w.url); if (c && Date.now() - c.at < 10 * 60e3) return c.d;
  const r = await publicFetch(w.url);
  const d = /duckduckgo\.com\/html/.test(w.url) ? ddgResults(r.html) : readable(r.html, r.url);
  readerCache.set(w.url, { at: Date.now(), d }); if (readerCache.size > 30) readerCache.delete(readerCache.keys().next().value);
  return d;
}
async function winData(w) {
  if (w.kind === 'term') return termFeed(w);
  if (w.kind === 'chat') return chatFeed(w);
  if (w.kind === 'folder') return folderFeed(w);
  if (w.kind === 'file') { const t = await fileText(w.path, w.ftype).catch(() => null); return t == null ? { error: "This kind of file can't be shown here." } : { text: winRedact(t) }; }
  if (w.kind === 'web') { try { return await webReader(w); } catch (e) { return { error: 'Could not read this page here (' + e.message + '). It opens fully on the laptop.' }; } }
  return {};
}
function winServeFile(req, res, w) {
  let st = null, real = '';
  try { real = fs.realpathSync(w.path || ''); if (w.kind !== 'file' || !winRel(real)) throw new Error('no'); st = fs.statSync(real); } catch (_) { res.writeHead(404, SEC_HEADERS).end(); return; }
  const ext = path.extname(real).slice(1).toLowerCase(), type = WIN_MIME[ext]; if (!type) { res.writeHead(415, SEC_HEADERS).end(); return; }
  const H = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', ...(ext === 'svg' ? { 'Content-Security-Policy': 'sandbox' } : {}) };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (m && (m[1] || m[2])) {
    const s = m[1] ? +m[1] : Math.max(0, st.size - +m[2]), e = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (s > e || s >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return; }
    res.writeHead(206, { ...H, 'Content-Range': `bytes ${s}-${e}/${st.size}`, 'Content-Length': e - s + 1 }); fs.createReadStream(real, { start: s, end: e }).pipe(res); return;
  }
  res.writeHead(200, { ...H, 'Content-Length': st.size }); fs.createReadStream(real).pipe(res);
}

const winByJarvis = ctx => !!(ctx && (ctx.ownTime || ctx.initiative || /^jarvis-(own|helper)-/.test(String(ctx.user || '')))); // not asked for in this turn
async function winOpen(a, ctx) { // M5: marks windows Jarvis opened on his own (by:'jarvis'); the opening itself is unchanged
  const before = new Set(wins.map(w => w.id)), out = await winOpenRaw(a, ctx);
  if (winByJarvis(ctx)) { let n = 0; for (const w of wins) if (!before.has(w.id) && !w.by) { w.by = 'jarvis'; n++; } if (n) pushWins(); }
  return out;
}
async function winOpenRaw(a, ctx) {
  const what = String(a.what || a.kind || '').toLowerCase().trim(), title = String(a.title || '').trim();
  if (/^(web|website|page|site|search|google|browser|url|link)$/.test(what)) {
    let u = safeUrl(a.url); const raw = String(a.url || '').trim();
    if (!u && /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/i.test(raw)) u = safeUrl('https://' + raw);
    const q = String(a.query || '').trim() || (!u && raw ? raw : '') || (!u ? title : '');
    if (u && ytId(u)) return winOpen({ ...a, what: 'youtube', url: u });
    if (!u && q) return winAdd({ kind: 'web', url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), title: 'Search: ' + q, search: true, mode: a.mode });
    if (!u) return 'Tell me a web address or what to search for.';
    let ownPage = null; { const of = ownFileOf(u); if (of) { if (/[.]xml$/i.test(of.name)) return OWN_HTML_NO; u = ownLink(of) + (/[.](html?|svg)$/i.test(of.name) ? '&live=1' : ''); if (/[.](html?|svg)$/i.test(of.name)) ownPage = of; } } /* p191 */ // p149, p177: our own pages open live, sandboxed
    return winAdd({ kind: 'web', url: u, title: title || (ownPage ? String(ownPage.name).replace(/[.](html?|svg)$/i, '').replace(/[-_]+/g, ' ') : new URL(u).hostname.replace(/^www\./, '')), mode: a.mode || (ownPage ? 'full' : undefined), live: liveCount() < LIVE.max }); /* p191: his charts and pages open full screen */
  }
  if (/^(youtube|video)$/.test(what)) {
    let id = ytId(a.url), t = title;
    if (!id) { const f = (await ytSearch(String(a.query || title || ''), 1).catch(() => []))[0]; if (f) { id = f.id; if (!t) t = f.title; } }
    if (!id) return 'I could not find that video on YouTube.';
    noteWatched(id, t || ytKnown.get(id) || '');
    return winAdd({ kind: 'youtube', vid: id, title: t || ytKnown.get(id) || 'YouTube video', mode: a.mode });
  }
  if (/^(file|document|pdf|picture|photo|folder|directory|files)$/.test(what)) {
    const wantDir = /^(folder|directory|files)$/.test(what);
    let real = a.path ? winPath(a.path) : '', more = [];
    if (!real && /^(home|my home|home folder)$/i.test(String(a.query || '').trim())) real = HOME;
    if (!real && wantDir && /^(jarvis|workspace|your files|your workspace)$/i.test(String(a.query || '').trim())) real = wsReal;
    if (!real) {
      const q = String(a.query || a.path || title || '');
      let hits = await findFiles(q, wantDir);
      if (!hits.length && !wantDir) { const d = await findFiles(q, true); if (d.length) hits = d; }
      if (!hits.length) return `I couldn't find ${wantDir ? 'a folder' : 'a file'} matching "${q}" in your folders.`;
      real = fs.realpathSync(hits[0].p); more = hits.slice(1, 5).map(h => winRel(fs.realpathSync(h.p)));
    }
    if (!real) return 'I can only open your own files (not hidden files or keys).';
    const st = fs.statSync(real), also = more.length ? ` Other matches: ${more.join('; ')}.` : '';
    if (st.isDirectory()) return winAdd({ kind: 'folder', path: real, title: winRel(real), mode: a.mode }, also);
    const ft = fileType(real);
    if (ft === 'sheet') { // spreadsheets keep their own viewer on the main screen
      let f = real;
      if (!(real === wsReal || real.startsWith(wsReal + path.sep))) { try { fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ } f = path.join(INBOX, path.basename(real)); if (fs.existsSync(f) && fs.statSync(f).size !== st.size) f = path.join(INBOX, Date.now().toString(36) + '-' + path.basename(real)); if (!fs.existsSync(f)) fs.copyFileSync(real, f); }
      const r = await sheetOpen({ file: f }, ctx); return (typeof r === 'string' ? r : JSON.stringify(r)).slice(0, 1500) + ' (Spreadsheets open on the main screen, not in a window.)';
    }
    return winAdd({ kind: 'file', path: real, ftype: ft, title: path.basename(real), where: path.dirname(winRel(real)), size: st.size, mode: a.mode }, also);
  }
  if (/^(terminal|log|logs|console|shell|service)$/.test(what)) {
    const s = await termSource(a.source || a.query || title);
    if (!s) return 'I do not know that terminal. I can show: jarvis, openclaw, system, reflection, memory guard, or a running service by name.';
    return winAdd({ kind: 'term', src: s.src, title: s.title, mode: a.mode });
  }
  if (/^(chat|conversation|messages|transcript)$/.test(what)) { const s = chatSource(a.source || a.query || title); return winAdd({ kind: 'chat', src: s.src, title: s.title, mode: a.mode }); }
  if (what === 'note') { const text = String(a.text || '').slice(0, 8000); if (!text.trim()) return 'Give the note some text.'; return winAdd({ kind: 'note', title: title || 'Note', text, mode: a.mode }); }
  if (what === 'image') { const u = safeUrl(a.url); if (!u) return 'I need a full http(s) image address.'; return winAdd({ kind: 'image', url: u, title: title || 'Image', mode: a.mode }); }
  return 'Say what to open: web, search, youtube, file, folder, terminal, chat, note or image.';
}

// ---- a prompt for Claude, dictated: the owner talks, the words build up in a window he can read, then he sends it ----
let compose = null; // { winId, chunks, text, status: typing|review|sent|answered|cancelled, advId, sentAt, reply, answeredAt }
const composeSent = new Map(); // Claude request id -> { winId, text } for prompts waiting on his reply
const composeFiles = new Map(); // window id -> { attach, back } (server paths stay here, never sent to the page)
const CTITLE = { typing: 'Prompt for Claude, listening', review: 'Prompt for Claude, ready to send', sent: 'Sent to Claude', answered: 'Claude replied', cancelled: 'Prompt cancelled' };
function composeWin() { return compose ? wins.find(w => w.id === compose.winId) : null; }
function composeShow() {
  let w = composeWin();
  if (!w && compose && compose.status !== 'cancelled') { winAdd({ kind: 'compose', title: CTITLE[compose.status], mode: 'big' }); w = wins[wins.length - 1]; compose.winId = w.id; }
  if (!w) return;
  Object.assign(w, { text: compose.text, status: compose.status, reply: compose.reply || '', sentAt: compose.sentAt || 0, answeredAt: compose.answeredAt || 0, title: CTITLE[compose.status], attach: attPublic(compose.attach), err: compose.err || '' });
  if (w.mode === 'min') w.mode = 'big'; winFocus = w.id; w.z = ++winZ; pushWins();
}
const cjoin = cs => cs.join(' ').replace(/ ?\n ?/g, '\n').replace(/[ \t]+/g, ' ').trim();
function sendPrompt(text, attach) { // the owner's own dictated prompt for the Claude Code session that builds Jarvis
  const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12) + '-' + crypto.randomBytes(3).toString('hex');
  const dir = path.join(ADV_FILES, id); const files = [];
  for (const a of attach || []) { try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); const f = path.join(dir, String(files.length + 1) + '-' + safeName(a.name)); fs.copyFileSync(a.file, f); fs.chmodSync(f, 0o600); files.push({ kind: a.kind, name: a.name, path: f }); } catch (e) { console.log('prompt: could not attach ' + a.name + ': ' + e.message); } }
  const recent = history.slice(-12).map(x => `${x.role === 'me' ? (OWNER) : 'Jarvis'}: ${String(x.text || '').slice(0, 500)}`).join('\n');
  const req = { id, kind: 'prompt', from: (OWNER + ", dictated to Jarvis, reviewed on screen, sent by voice"), asked: new Date().toISOString(), question: text, prompt: text, attachments: files, files: files.map(f => f.path),
    context: ("A prompt " + OWNER + " dictated for the Claude Code session that builds Jarvis. Progress: advice/status/<id>.json {status: received|working|done, note, at}. Reply: advice/outbox/<id>.json {id, advice}."), recent_conversation: recent };
  fs.writeFileSync(path.join(ADV_IN, id + '.json'), JSON.stringify(req, null, 1), { mode: 0o600 });
  adviceAsked.set(id, { question: text, at: Date.now(), approve: false, prompt: true });
  console.log('prompt: sent to Claude (' + id + ')'); return id;
}
const ADV_STATUS = path.join(ADVICE_DIR, 'status'); try { fs.mkdirSync(ADV_STATUS, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
const CSTEP_TITLE = { received: 'Claude has it', working: 'Claude is working on it', done: 'Claude is done' };
function composeStatusCheck() { // Claude's progress on a sent prompt shows in its window
  if (!composeSent.size) return;
  for (const [id, cs] of composeSent) {
    let st; try { st = JSON.parse(fs.readFileSync(path.join(ADV_STATUS, id + '.json'), 'utf8')); } catch (_) { continue; }
    if (!st || st.at === cs.stAt) continue; cs.stAt = st.at;
    const w = wins.find(x => x.id === cs.winId); if (!w) continue;
    w.claude = String(st.status || '').slice(0, 20); w.claudeNote = noDashes(String(st.note || '')).slice(0, 400); w.claudeAt = Date.now();
    { const t = Number(st.at) > 1e9 ? Math.round(Number(st.at) * 1000) : Date.now(); if (/^(received|working|done)$/.test(w.claude)) w.claudeTimes = Object.assign({}, w.claudeTimes, { [w.claude]: Math.min(t, Date.now()) }); } // when each step happened (P)
    if (CSTEP_TITLE[w.claude] && w.status === 'sent') w.title = CSTEP_TITLE[w.claude];
    pushWins(); console.log('prompt: Claude ' + w.claude + (w.claudeNote ? ' (' + w.claudeNote.slice(0, 60) + ')' : ''));
  }
}
setInterval(composeStatusCheck, 10000).unref(); // fallback; the watch below makes a step show at once
let composeStatusT = null; try { fs.watch(ADV_STATUS, { persistent: false }, () => { if (composeSent.size && !composeStatusT) composeStatusT = setTimeout(() => { composeStatusT = null; composeStatusCheck(); }, 60); }).on('error', () => {}); } catch (e) { console.log('prompt: status watch off (' + e.message + '), polling'); }
/* ---- R1-06 (QOL): Claude status for the HUD pill and the app card, read from advice/inbox, advice/status and advice/done ---- */
let claudeSt = { type: 'claude', state: 'idle', title: '', at: 0, n: 0, note: '' }, claudeStSig = '';
function claudeTitle(q) { const t = noDashes(String((q && (q.prompt || q.question || q.advice)) || '')).replace(/\s+/g, ' ').trim(); return t.length > 70 ? t.slice(0, 70).replace(/\s+\S*$/, '') + '…' : t; }
function claudeStatusRead() {
  const now = Date.now(), ls = d => { try { return fs.readdirSync(d).filter(f => f.endsWith('.json')); } catch (_) { return []; } };
  const rj = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } };
  const mt = p => { try { return fs.statSync(p).mtimeMs; } catch (_) { return 0; } };
  const hb = mt(path.join(ADVICE_DIR, '.bridge')), live = now - hb < 60e3 /* R3-01: the watcher touches it every 15 s */; /* optional heartbeat: advice-watch.sh may touch advice/.bridge */
  const pend = ls(ADV_IN).map(f => ({ f, at: mt(path.join(ADV_IN, f)) })).filter(x => x.at).sort((a, b) => b.at - a.at);
  if (pend.length) {
    const q = rj(path.join(ADV_IN, pend[0].f)) || {}; let stAt = 0, note = '';
    for (const p of pend) { const i = p.f.slice(0, -5); if (!/^[\w-]{1,80}$/.test(i)) continue; const st = rj(path.join(ADV_STATUS, i + '.json')); const t = st && Number(st.at) > 1e9 ? Number(st.at) * 1000 : 0; if (t > stAt) { stAt = t; note = noDashes(String(st.note || '')).slice(0, 120); } }
    const stale = now - pend[pend.length - 1].at > 10 * 60e3 && now - Math.max(stAt, hb) > 10 * 60e3;
    return { type: 'claude', state: stale ? 'unreachable' : 'working', title: claudeTitle(q), at: pend[0].at, n: pend.length, note };
  }
  let ans = '', ansAt = 0, req = '', reqAt = 0;
  for (const f of ls(ADV_DONE)) { const t = mt(path.join(ADV_DONE, f)); if (/\.request\.json$/.test(f)) { if (t > reqAt) { reqAt = t; req = f; } } else if (t > ansAt) { ansAt = t; ans = f; } }
  if (ans && now - ansAt < 30 * 60e3) {
    const a = rj(path.join(ADV_DONE, ans)) || {}, id = String(a.id || ''), r = /^[\w-]{1,80}$/.test(id) ? rj(path.join(ADV_DONE, id + '.request.json')) : null;
    return { type: 'claude', state: 'replied', title: claudeTitle(r || a), at: ansAt, n: 0, note: '' };
  }
  return { type: 'claude', state: live ? 'live' : now - hb > 10 * 60e3 ? 'away' : 'idle', /* R3-01: away = no watcher for 10 min */ title: req ? claudeTitle(rj(path.join(ADV_DONE, req))) : '', at: reqAt, n: 0, note: '' };
}
function claudeStatusPush() { let c; try { c = claudeStatusRead(); } catch (e) { return; } const sig = JSON.stringify(c); if (sig === claudeStSig) return; claudeStSig = sig; claudeSt = c; try { broadcast(c); } catch (_) { /* not up yet */ } }
let claudeStT = null; const claudeStSoon = () => { if (!claudeStT) claudeStT = setTimeout(() => { claudeStT = null; claudeStatusPush(); }, 500); };
for (const d of [ADV_IN, ADV_DONE, ADV_STATUS, ADVICE_DIR]) { try { fs.watch(d, { persistent: false }, (ev, f) => { if (f === '.bridge' && claudeSt.state === 'live') return; claudeStSoon(); }) /* R3-01 */.on('error', () => {}); } catch (_) { /* polling below */ } }
setInterval(claudeStatusPush, 60e3).unref(); setTimeout(claudeStatusPush, 1500).unref();
/* ---- R2-03 (QOL): quick routes answered from what the server already knows, before any model turn ---- */
const QUICK_ROUTES = [];
function quickStatus(text) { for (const f of QUICK_ROUTES) { try { const r = f(text); if (r) return r; } catch (e) { console.log('quick: ' + e.message); } } return ''; }
const agoWords = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? 'under a minute' : m < 60 ? m + ' min' : m < 2880 ? Math.round(m / 60) + ' h' : Math.round(m / 1440) + ' days'; };
const CLAUDE_Q_WORD = /\b(?:claude|claud|clawed)\b/i;
const CLAUDE_Q_STATE = /\b(?:repl(?:y|ied|ies)|respond(?:ed)?|back|done|finish(?:ed)?|answer(?:ed)?|updates?|word|news|working|doing|status|progress|yet|reach|live|there|busy|session|up to|picked (?:it )?up|get (?:it|my|the))\b/i;
const CLAUDE_Q_NOT = /\b(?:tell|ask|send|write|type|paste|forward|remind|say|said|says|wrote|read|open|close)\b|\bprompt (?:for|to)\b/i;
const CLAUDE_Q_HEAD = /^(?:(?:hey|ok|okay|so|and|yo|jarvis)[\s,]+)*(?:is|are|did|does|do|has|have|any|anything|what'?s|whats|what|how'?s|hows|how|where'?s|wheres|can you|could you|still|claude|claud)\b/i;
function claudeQuick(text) {
  const t = String(text || '').trim(); if (!t || t.split(/\s+/).length > 12 || !CLAUDE_Q_WORD.test(t) || !CLAUDE_Q_STATE.test(t) || CLAUDE_Q_NOT.test(t)) return '';
  if (!/\?\s*$/.test(t) && !CLAUDE_Q_HEAD.test(t) && !/\byet\b/i.test(t)) return '';
  let c = claudeSt; try { c = claudeStatusRead(); } catch (_) { /* last known */ }
  const now = Date.now(), ti = c.title ? "'" + c.title + "'" : '';
  if (c.state === 'working') { const m = Math.round((now - c.at) / 60000); return `Claude's on ${ti || 'it'}, ${m < 1 ? 'just started' : m + ' min in'}.` + (c.n > 1 ? ` ${c.n} asks waiting.` : ''); }
  if (c.state === 'replied') return `Claude replied ${agoWords(now - c.at)} ago${ti ? ' on ' + ti : ''}. It's in the chat.`;
  if (c.state === 'unreachable') return `Claude hasn't picked it up in ${agoWords(now - c.at)}. The Claude session on your PC looks closed, so it waits until that's open.`;
  if (c.state === 'away') return "Nothing waiting. Your Claude session isn't open, so a new ask would sit until it is."; /* R3-01 */
  return 'Nothing waiting on Claude.' + (c.state === 'live' ? ' Your session is open.' : '');
}
QUICK_ROUTES.push(claudeQuick);
/* ---- R3-11 (QOL): wish list. Things he asked for that Jarvis cannot do go into workspace wishes.md, one line each with a count. Workspace only, nothing outward ---- */
const WISHES = () => path.join(WORKSPACE, 'wishes.md');
const WISH_RE = /^- (\d{4}-\d{2}-\d{2}) (.+?) \(asked (\d+)x\)\s*$/;
const WISH_STOP = new Set('a an the my me i please can could would you your to for of in on at and or it is be just jarvis turn switch make get put set some'.split(' '));
const wishWords = t => new Set(String(t || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w && !WISH_STOP.has(w)).map(w => w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w));
function wishAdd(text, file, now) {
  file = file || WISHES();
  const t = noDashes(String(text || '')).replace(/\(asked \d+x\)/gi, '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').slice(0, 90);
  if (!t || !wishWords(t).size) return { ok: false };
  let s = ''; try { s = fs.readFileSync(file, 'utf8'); } catch (_) { s = ("# Wishes\n\nThings " + OWNER + " asked for that I cannot do yet. One line each; the count goes up when he asks again.\n\n"); }
  const lines = s.split('\n'), want = wishWords(t); let hit = -1, best = 0;
  lines.forEach((l, i) => { const m = WISH_RE.exec(l); if (!m) return; const have = wishWords(m[2]); let n = 0; for (const w of want) if (have.has(w)) n++;
    const sc = n >= 2 && n === Math.min(want.size, have.size) ? 0.99 : n / (want.size + have.size - n || 1); if (sc >= 0.6 && sc > best) { best = sc; hit = i; } });
  let n = 1, line;
  if (hit >= 0) { const m = WISH_RE.exec(lines[hit]); n = Number(m[3]) + 1; line = `- ${m[1]} ${m[2]} (asked ${n}x)`; lines[hit] = line; s = lines.join('\n'); }
  else { if (lines.filter(l => WISH_RE.test(l)).length >= 80) return { ok: false, full: true };
    line = `- ${new Date(now || Date.now()).toLocaleDateString('sv-SE')} ${t} (asked 1x)`; s = s.replace(/\n*$/, '\n') + line + '\n'; }
  fs.writeFileSync(file + '.tmp', s, { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
  return { ok: true, n, line, bumped: hit >= 0 };
}
function wishList(file) { let s = ''; try { s = fs.readFileSync(file || WISHES(), 'utf8'); } catch (_) { return []; }
  return s.split('\n').map(l => WISH_RE.exec(l)).filter(Boolean).map(m => ({ day: m[1], text: m[2], n: Number(m[3]) })).sort((a, b) => b.n - a.n || b.day.localeCompare(a.day)).slice(0, 12); }
/* ---- R2-08 (QOL): alarms Jarvis set on his iPhone (phone_do), so the rest line, the app and "is my alarm set?" know them ---- */
function alarmWhen(t, from) { const m = /^(\d{1,2}):(\d{2}) ([AP]M)$/.exec(String(t || '')); if (!m) return 0; const now = from || Date.now(), d = new Date(now); d.setSeconds(0, 0); d.setHours(+m[1] % 12 + (m[3] === 'PM' ? 12 : 0), +m[2]); if (d.getTime() <= now) d.setDate(d.getDate() + 1); return d.getTime(); }
const alarmList = () => (Array.isArray(settings.alarms) ? settings.alarms : []).filter(a => a && a.when > Date.now() - 60e3).sort((a, b) => a.when - b.when);
function alarmPublic() { const a = alarmList()[0]; return { type: 'alarm', alarm: a ? { time: a.time, label: a.label || '', src: a.src, when: a.when } : null }; }
function alarmRecord(a) {
  if (!a || (a.type !== 'alarm' && a.type !== 'alarm_off')) return;
  let list = alarmList();
  if (a.type === 'alarm') { const when = alarmWhen(a.time); if (!when) return; list = list.filter(x => x.time !== a.time); list.push({ time: a.time, label: String(a.label || '').slice(0, 60), src: 'iphone', at: Date.now(), when }); console.log('alarm: ' + a.time + ' on his iPhone, noted'); }
  else { const t = a.time ? phoneTime(a.time) : '', l = String(a.label || '').toLowerCase().trim(), n = list.length;
    list = !t && !l ? [] : list.filter(x => !((t && x.time === t) || (l && String(x.label || '').toLowerCase() === l))); if (list.length === n) return; console.log('alarm: turned off on his iPhone'); }
  setSettings({ alarms: list.sort((x, y) => x.when - y.when).slice(0, 4) }); try { broadcast(alarmPublic()); } catch (_) { /* not up yet */ }
}
const ALARM_Q_RE = /\b(?:is|was|are) (?:my |the |an? |any )?alarms? (?:set|on|still|going|ready|there)\b|\b(?:did|have|has) (?:you|it|jarvis) (?:set|put|made|make) (?:my |the |an? )?alarm\b|\b(?:do i have|have i got|is there|are there|any) (?:an? |my |any )?alarms?\b|\b(?:what(?:'s| is)?|when(?:'s| is)?|what time(?:'s| is)?) (?:my |the )?(?:next )?alarm\b|\balarm (?:set|on)\s*\?/i;
const ALARM_Q_NOT = /\b(?:set (?:an? |my |the )?alarm (?:for|at)|wake me|cancel|turn (?:it )?off|delete|remove|change|move|snooze)\b/i;
function alarmQuick(text) {
  const t = String(text || '').trim(); if (!t || t.split(/\s+/).length > 12 || !ALARM_Q_RE.test(t) || ALARM_Q_NOT.test(t)) return '';
  const now = Date.now(), a = alarmList()[0] || null, hm = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([AP])M$/i, (_, p) => ' ' + p.toLowerCase() + 'm');
  let r = null; try { r = reminders.filter(x => x && x.at > now && x.at - now < 24 * 3600e3 && /\b(?:alarm|wake ?up|wake me)\b/i.test(String(x.text || ''))).sort((x, y) => x.at - y.at)[0] || null; } catch (_) { /* none */ }
  if (a && a.when - now < 36 * 3600e3 && (!r || a.when <= r.at)) return `Yes, ${hm(a.when)} on your iPhone${a.label ? ', ' + a.label : ''}.`;
  if (r) return `Yes, ${hm(r.at)}, a reminder here.`;
  return 'No alarm from me. Want one?';
}
QUICK_ROUTES.push(alarmQuick);
function seekQuick(text) { /* p195: skip around in the video on screen, no model call */
  if (!screen || screen.kind !== 'youtube' || (activeCtx && activeCtx.lab)) return '';
  const t = String(text || '').toLowerCase().replace(/[.!?,]/g, ' ').replace(/\s+/g, ' ').trim(); if (!t || t.split(' ').length > 12) return '';
  const num = s => { const w = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90 }; return /^\d+(\.\d+)?$/.test(s) ? Number(s) : (w[s] || 0); };
  const amt = m => { if (!m) return 0; const n = num(m[1]); const u = m[2] || 's'; return /^m/.test(u) ? n * 60 : /^h/.test(u) ? n * 3600 : n; };
  const U = '\\b(\\d+(?:\\.\\d+)?|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|fifty|sixty|ninety)\\b\\s*(?:more\\s+|extra\\s+|whole\\s+)?(sec(?:ond)?s?|s|min(?:ute)?s?|m|hours?|h)?\\b'; /* p207: 'two more minutes' */
  let m;
  if (/\b(restart|start over|from the (start|beginning))\b/.test(t)) { broadcast({ type: 'yt', func: 'seekAt', args: [0] }); return 'From the top.'; }
  if ((m = /\b(?:skip|jump|go|fast forward|move)\s+(?:to\s+)?(?:the\s+)?(half(?:way)?|middle|end|(\d{1,3})\s*(?:%|percent))\b/.exec(t))) { const p = /half|middle/.test(m[1]) ? 50 : m[1] === 'end' ? 97 : Math.min(99, Number(m[2])); broadcast({ type: 'yt', func: 'seekPct', args: [p] }); return p >= 97 ? 'Near the end.' : p + ' percent in.'; }
  if ((m = new RegExp('\\b(?:go|jump|skip)\\s+to\\s+' + U + '\\b').exec(t)) && (m[2] || '').length && !/\b(more|ahead|forward|extra|further)\b/.test(t)) { const s = amt(m); broadcast({ type: 'yt', func: 'seekAt', args: [s] }); return 'Done.'; } /* p207b: "skip to two more minutes" is relative */
  if ((m = /\b(skip|forward|fast forward|ahead|go forward|skip ahead)\b/.exec(t)) && !/\b(back|rewind|ad|ads|song|track|next video)\b/.test(t)) { const a = amt(new RegExp(U).exec(t.slice(m.index))); const s = a || 30; broadcast({ type: 'yt', func: 'seekBy', args: [s] }); return 'Ahead ' + (s % 60 === 0 && s >= 60 ? s / 60 + (s === 60 ? ' minute.' : ' minutes.') : s + ' seconds.'); }
  if ((m = /\b(rewind|go back|back up|skip back|back)\b/.exec(t)) && /\b(rewind|seconds?|secs?|minutes?|mins?|back\s+\d|go back|skip back|back up)\b/.test(t) && !/\b(go back to (sleep|bed|work)|come back|call back)\b/.test(t)) { const a = amt(new RegExp(U).exec(t.slice(m.index))); const s = a || 10; broadcast({ type: 'yt', func: 'seekBy', args: [-s] }); return 'Back ' + (s % 60 === 0 && s >= 60 ? s / 60 + (s === 60 ? ' minute.' : ' minutes.') : s + ' seconds.'); }
  return '';
}
QUICK_ROUTES.push(seekQuick);
/* Q-B: one read only line for the "Jarvis status" Siri phrase: Claude, the alarm and away, no model call */
function statusLine() { let cl = '', al = '', aw = '';
  try { cl = claudeQuick('did claude reply yet?').replace(/\s*It's in the chat\.$/, '').trim(); } catch (_) { cl = ''; }
  try { const r = alarmQuick('is my alarm set?'); al = /^Yes, /.test(r) ? 'Alarm ' + r.replace(/^Yes, /, '').replace(/,? a reminder here\.$/, ' (a reminder).').replace(/ on your iPhone/, '') : 'No alarm set.'; } catch (_) { al = ''; }
  try { const st = awayArmState(); aw = st === 'armed' ? 'Away is armed.' : st === 'arming' ? 'Away is arming.' : 'Away is off.'; } catch (_) { aw = ''; }
  const tail = [al, aw].filter(Boolean).join(' '), room = 140 - tail.length - 1;
  if (cl.length > room) cl = cl.slice(0, Math.max(0, room - 1)).replace(/\s+\S*$/, '') + '.';
  return noDashes([cl, tail].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim().slice(0, 140); }
function claudeStateNote(text) { const c = claudeSt; if (!c || (!/^(working|replied|unreachable)$/.test(c.state) && !CLAUDE_Q_WORD.test(String(text || '')))) return '';
  return `(Claude: ${c.state === 'away' ? 'offline, his Claude session on the PC is not open, so a new ask waits until it is' : c.state}${c.title ? ", '" + c.title + "'" : ''}${c.at ? ', ' + agoWords(Date.now() - c.at) + ' ago' : ''}. This is current, so never read files to check on Claude.) `; }
// ---- attachments for a prompt: screenshots, the camera, windows, files; and files Claude sends back ----
const ADV_FILES = path.join(ADVICE_DIR, 'files'); try { fs.mkdirSync(ADV_FILES, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
function draftDir() { const d = path.join(ADV_FILES, 'draft-' + (compose && compose.at || Date.now())); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }
function composeAttach(item) {
  if (!compose) return 'Start a prompt first.'; compose.attach = compose.attach || [];
  if (compose.attach.length >= 8) return 'That is the limit, 8 attachments.';
  compose.attach.push(item); composeShow(); console.log(`prompt: attached ${item.kind} ${item.name}`); return '';
}
const saveDraft = (name, buf) => { const f = path.join(draftDir(), Date.now().toString(36) + '-' + safeName(name)); fs.writeFileSync(f, buf, { mode: 0o600 }); return f; };
async function composeAttachVoice(t) { // "attach a screenshot", "attach the camera", "attach the terminal", "attach the file lease pdf"
  let m;
  if (/^(?:attach|add|include|grab|take|put in)(?: a| the| me a)? (?:screen ?shot|screen grab|shot of (?:the|my) screen|picture of (?:the|my) screen|what'?s on (?:the|my) screen)$/.test(t)) {
    const cw = composeWin(), was = cw && cw.mode; if (cw) { cw.mode = 'min'; pushWins(); await new Promise(r => setTimeout(r, 650)); } // step aside so the picture shows what is behind
    let d; try { d = await DEV.screenshot(); } finally { if (cw) { cw.mode = was && was !== 'min' ? was : 'big'; pushWins(); } }
    const e = composeAttach({ kind: 'image', name: 'Laptop screenshot.jpg', file: saveDraft('screenshot.jpg', Buffer.from(d.replace(/^data:[^,]*,/, ''), 'base64')) });
    return { say: e || 'Screenshot attached.', listen: true };
  }
  if (/^(?:attach|add|include|take|grab)(?: a| the| me a)? (?:photo|picture|pic|camera|camera picture|camera photo|room picture|picture of the room|snapshot)$/.test(t)) {
    const b = await CAM.snapshot(); const e = composeAttach({ kind: 'image', name: 'Room camera.jpg', file: saveDraft('camera.jpg', b) });
    return { say: e || 'Camera picture attached.', listen: true };
  }
  if ((m = /^(?:attach|add|include|share)(?: the| this| that| my)? (window|page|website|site|terminal|log|logs|chat|search|note)(?: (?:number )?(.+))?$/.exec(t))) {
    const w = winFind(m[2] || (/^(window|page|website|site)$/.test(m[1]) ? 'it' : m[1]));
    if (!w || w.kind === 'compose') return { say: 'I could not tell which window. Say attach window and its number.', listen: true };
    if (w.live && LIVE.has(w.id)) { const tab = LIVE.tabs.get(w.id); if (tab && tab.last) composeAttach({ kind: 'image', name: (w.title || 'page') + '.jpg', file: saveDraft('page.jpg', Buffer.from(tab.last, 'base64')) }); }
    const txt = await winRead({ target: '#' + w.id }).catch(() => '');
    const e = composeAttach({ kind: 'file', name: (w.title || 'window').slice(0, 60) + '.txt', file: saveDraft('window.txt', Buffer.from(String(txt))) });
    return { say: e || `Window ${w.n} attached.`, listen: true };
  }
  if ((m = /^(?:attach|add|include|share|send)(?: the| my)? (?:file|document|pdf|spreadsheet|sheet|image) (?:called |named )?(.{2,80})$/.exec(t)) || (m = /^(?:attach|add|include|share)(?: the| my)? (.{2,60}?) (?:file|pdf|spreadsheet|document|doc)$/.exec(t))) {
    const hits = await findFiles(m[1], false); if (!hits.length) return { say: `I could not find a file like ${m[1]}.`, listen: true };
    const real = fs.realpathSync(hits[0].p); const e = composeAttach({ kind: fileType(real) === 'image' ? 'image' : 'file', name: path.basename(real), file: real });
    return { say: e || `Attached ${path.basename(real)}.`, listen: true };
  }
  if (/^(?:remove|delete|drop|undo) (?:the )?last attachment$/.test(t)) { (compose.attach || []).pop(); composeShow(); return { say: 'Removed it.', listen: true }; }
  if (/^(?:remove|delete|drop|clear) (?:all )?(?:the )?attachments$/.test(t)) { compose.attach = []; composeShow(); return { say: 'Attachments cleared.', listen: true }; }
  return null;
}
async function composeTurn(text) { // attachments first, then the words
  if (compose && (compose.status === 'typing' || compose.status === 'review')) {
    const t = String(text || '').toLowerCase().replace(/[.,!?;:"“”]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:hey |ok |okay )?jarvis /, '').replace(/^(?:can you |could you |please |also |and )+/, '');
    const a = await composeAttachVoice(t).catch(e => ({ say: 'That did not attach: ' + e.message, listen: true })); if (a) return a;
  }
  return composeTurnWords(text);
}
const attPublic = list => (list || []).map(a => ({ kind: a.kind, name: a.name }));
function composeTurnWords(text) { // -> { say, listen } when the words belonged to the prompt, else null
  const raw = String(text || '').trim(), t = raw.toLowerCase().replace(/[.,!?;:"“”]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:hey |ok |okay )?jarvis /, '');
  const START = /^(?:(?:so |ok |okay )?(?:i (?:have|got|want to (?:write|send)|wanna (?:write|send)|need to (?:write|send)) (?:a |another )?(?:(?:prompt|prompts|pront|promt|prom|prompter|romp)|message|question|note) (?:for|to|por|pour|4) (?:claude|claud|cloud|clod|clyde|clawed|cloth|klaud|claudia)|(?:a |new |write a |start a |open (?:the |a )?)?(?:prompt|prompts|pront|promt|prom|prompter|romp) (?:for|to|por|pour|4|window for)? ?(?:claude|claud|cloud|clod|clyde|clawed|cloth|klaud|claudia)|(?:start|begin) (?:typing|dictation|dictating)|take (?:a )?dictation|let'?s write (?:a )?(?:prompt|prompts|pront|promt|prom|prompter|romp)(?: (?:for|to) (?:claude|claud|cloud|clod|clyde|clawed|cloth|klaud|claudia))?|write to (?:claude|claud|cloud|clod|clyde|clawed|cloth|klaud|claudia)|message (?:claude|claud|cloud|clod|clyde|clawed|cloth|klaud|claudia)))\b ?(.*)$/;
  const busyCompose = compose && (compose.status === 'typing' || compose.status === 'review');
  let m = START.exec(t);
  if (m && !(busyCompose && /^start typing/.test(t) && compose.status === 'typing')) {
    if (busyCompose && compose.status === 'review' && /^start typing/.test(t)) { compose.status = 'typing'; composeShow(); return { say: 'Go on.', listen: true }; }
    compose = { chunks: [], text: '', status: 'typing', at: Date.now() };
    const rest = raw.split(/claude|claud|cloud|clod|clyde|typing|dictation|dictating/i).slice(1).join(' ').replace(/^[\s,.:;-]+/, '').trim();
    if (rest.split(/\s+/).length >= 3) { compose.chunks.push(rest); compose.text = cjoin(compose.chunks); }
    composeShow(); console.log('compose: started');
    return { say: 'Go ahead, I am typing. Say done with the prompt when you finish.', listen: true };
  }
  if (!busyCompose) return null;
  const isSend = /^(?:yes |yeah |ok |okay )?(?:(?:done|that'?s it|finished)[, ]*)?(?:send(?: it| that| this| the prompt)?(?: to claude)?(?: now)?|go ahead(?: and send it)?|ship it|submit(?: it)?)$/.test(t);
  if (compose.status === 'typing' && isSend && (compose.text || (compose.attach || []).length)) compose.status = 'review';
  if (compose.status === 'typing') {
    if (/^(?:ok |okay |alright )?(?:i'?m |i am |we'?re )?(?:done|finished)(?: (?:with )?(?:the |my |this )?(?:prompt|message|typing|dictation))?(?: now)?$|^(?:that'?s (?:it|all|the prompt)|end (?:of )?(?:the )?prompt|stop typing|end prompt)$/.test(t)) {
      compose.status = compose.text || (compose.attach || []).length ? 'review' : 'typing'; composeShow();
      return compose.text || (compose.attach || []).length ? { say: 'Here it is on the screen. Say send it, keep typing, read it back, or cancel.', listen: true } : { say: 'Nothing typed yet. Go ahead.', listen: true };
    }
  }
  if (/^(?:cancel|scrap|discard|forget|delete)(?: (?:it|that|this|the prompt|the message|all of it))?$/.test(t)) { compose.status = 'cancelled'; const w = composeWin(); if (w) { wins = wins.filter(x => x !== w); if (winFocus === w.id) winFocus = ''; pushWins(); } compose = null; console.log('compose: cancelled'); return { say: 'Cancelled.' }; }
  if (/^(?:start over|clear (?:it|that|the prompt|everything)|erase (?:it|everything))$/.test(t)) { compose.chunks = []; compose.text = ''; compose.status = 'typing'; composeShow(); return { say: 'Cleared. Go ahead.', listen: true }; }
  if (/^(?:scratch that|undo(?: that)?|(?:delete|remove|scratch|undo) (?:the |that )?last (?:part|bit|sentence|line|thing|one))$/.test(t)) { compose.chunks.pop(); compose.text = cjoin(compose.chunks); compose.status = 'typing'; composeShow(); return { say: 'Removed the last part.', listen: true }; }
  if (/^read (?:it|that|the prompt|it back|me the prompt)(?: back)?$/.test(t)) return { say: compose.text ? compose.text.slice(0, 1500) : 'Nothing typed yet.', listen: true };
  if (compose.status === 'review') {
    if (isSend) {
      try { compose.advId = sendPrompt(compose.text, compose.attach); } catch (e) { compose.err = 'It did not send: ' + String(e.message || e).slice(0, 160); composeShow(); console.log('compose: send failed: ' + e.message); return { say: 'That did not send. ' + compose.err, listen: true }; }
      compose.err = ''; composeSent.set(compose.advId, { winId: compose.winId, text: compose.text, attach: (compose.attach || []).slice() }); composeFiles.set(compose.winId, { attach: (compose.attach || []).slice(), back: [] }); compose.status = 'sent'; compose.sentAt = Date.now(); composeShow(); console.log('compose: sent to Claude (' + compose.advId + ')');
      return { say: 'Sent to Claude. You will see him pick it up right here.' };
    }
    if (/^(?:keep (?:typing|going|talking)|continue|add (?:more|to it|something)|one more thing|go on)$/.test(t)) { compose.status = 'typing'; composeShow(); return { say: 'Go on.', listen: true }; }
    return null; // anything else in review is a normal conversation
  }
  if (/^new (?:line|paragraph)$/.test(t)) { compose.chunks.push('\n'); compose.text = cjoin(compose.chunks); composeShow(); return { listen: true }; }
  let chunk = raw.replace(/^(?:hey |ok |okay )?jarvis[,.!]?\s*/i, '').trim(); if (!chunk) return { listen: true };
  chunk = chunk[0].toUpperCase() + chunk.slice(1); if (!/[.!?:]$/.test(chunk)) chunk += '.';
  compose.chunks.push(chunk); compose.text = cjoin(compose.chunks); composeShow();
  return { listen: true };
}
function composeAction(m) { // the window's own buttons and typing (laptop or phone)
  if (m.action === 'open') { const cf = composeFiles.get(String(m.id || '')); const b = cf && cf.back && cf.back[Number(m.i) || 0]; if (b) winOpen({ what: 'file', path: b.path }).catch(() => {}); return; }
  if (!compose) return;
  if (m.action === 'edit' && (compose.status === 'typing' || compose.status === 'review')) { compose.chunks = [String(m.text || '').slice(0, 8000)]; compose.text = compose.chunks[0].trim(); const w = composeWin(); if (w) { w.text = compose.text; pushWinsSoon(); } return; }
  if (m.action === 'send' && (compose.status === 'typing' || compose.status === 'review')) { if (m.text != null) { compose.chunks = [String(m.text).slice(0, 8000)]; compose.text = compose.chunks[0].trim(); } if (!compose.text && !(compose.attach || []).length) return; compose.status = 'review'; composeTurn('send it'); return; }
  if (m.action === 'more' && compose.status === 'review') { compose.status = 'typing'; composeShow(); return; }
  if (m.action === 'attach' && m.upload) { const up = uploads.get(String(m.upload)); if (up && up.file && fs.existsSync(up.file)) composeAttach({ kind: /^image\//.test(up.type || '') ? 'image' : 'file', name: up.name, file: up.file }); return; }
  if (m.action === 'shot') { composeAttachVoice('attach a screenshot').catch(e => console.log('prompt: screenshot failed: ' + e.message)); return; }
  if (m.action === 'camera') { composeAttachVoice('attach the camera').catch(e => console.log('prompt: camera failed: ' + e.message)); return; }
  if (m.action === 'open') { const cf = composeFiles.get(String(m.id || '')); const b = cf && cf.back && cf.back[Number(m.i) || 0]; if (b) winOpen({ what: 'file', path: b.path }).catch(() => {}); return; }
  if (m.action === 'unattach') { (compose.attach || []).splice(Number(m.i) || 0, 1); composeShow(); return; }
  if (m.action === 'cancel') composeTurn('cancel');
}
// ---- browsing by voice in live windows (browser-use style): numbers on what can be clicked, then act by number or words ----
function liveWin(target) { const w = target ? winFind(target) : winFind('it'); if (w && w.live && LIVE.has(w.id)) return w; return wins.filter(x => x.live && LIVE.has(x.id)).sort((p, q) => (q.z || 0) - (p.z || 0))[0] || null; }
async function browserLook(a) {
  const w = liveWin(a && a.target); if (!w) return 'No live web page is open. Open one with window_open (what: web).';
  const els = await LIVE.look(w.id, !a || a.show !== false);
  if (!els.length) return `Window ${w.n} (${w.title}): nothing clickable is visible right now. Scroll, or use window_read.`;
  return `Window ${w.n} (${w.title}, ${w.url}). Numbered, visible on screen now:\n` + els.map(e => `${e.i} [${e.kind}] ${e.text}`).join('\n').slice(0, 5000);
}
async function browserAct(a) {
  const w = liveWin(a && a.target); if (!w) return 'No live web page is open.';
  const r = await LIVE.act(w.id, { number: a.number, words: a.words, text: a.text, enter: !!a.enter });
  winFocus = w.id; w.z = ++winZ; pushWins(); return r;
}
async function browserGo(a) {
  let u = safeUrl(a && a.url); const raw = String((a && a.url) || '').trim(); if (!u && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(raw)) u = safeUrl('https://' + raw);
  if (!u) return 'I need a web address.';
  const w = liveWin(a.target); if (!w) return winOpen({ what: 'web', url: u });
  await LIVE.nav(w.id, u); winFocus = w.id; w.z = ++winZ; pushWins(); return 'Going to ' + new URL(u).hostname.replace(/^www\./, '') + '.';
}
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, to: 2, too: 2, for: 4, won: 1 };
function browseQuick(t) { // plain browsing commands for the live page in front; returns text, a promise of text, or null
  const f = winFind('it'); if (!f || !f.live || !LIVE.has(f.id)) return null;
  let m;
  if (/^(?:show|put up|turn on|give me) (?:the )?(?:numbers|labels|hints|links|buttons)$|^(?:number|label) (?:it|them|the page|everything)$/.test(t)) return LIVE.look(f.id, true).then(els => els.length ? `${els.length} numbers on the page. Say click and a number.` : 'Nothing clickable is visible right now.');
  if (/^(?:hide|remove|clear|turn off) (?:the )?(?:numbers|labels|hints)$/.test(t)) { LIVE.hide(f.id).catch(() => {}); return 'Numbers off.'; }
  if ((m = /^(?:click|press|tap|select|choose|pick|hit)(?: on)?(?: number)? (\d{1,2}|[a-z]+)$/.exec(t)) && (/^\d+$/.test(m[1]) || NUM_WORDS[m[1]])) { const n = /^\d+$/.test(m[1]) ? +m[1] : NUM_WORDS[m[1]]; return LIVE.act(f.id, { number: n }); }
  if ((m = /^(?:click|press|tap|hit)(?: on)? (?:the )?(.{2,40}?)(?: button| link| tab)?$/.exec(t))) return LIVE.act(f.id, { words: m[1] });
  if ((m = /^(?:go to|open|load|visit) ((?:[a-z0-9-]+\.)+[a-z]{2,})(\/\S*)?$/.exec(t))) { LIVE.nav(f.id, 'https://' + m[1] + (m[2] || '')).catch(() => {}); return 'Going to ' + m[1] + '.'; }
  return null;
}
const NUMW = { one: 1, won: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5, six: 6, sixth: 6 };
const KIND_WORDS = [['youtube', /\b(youtube|video|videos|clip|music)\b/], ['term', /\b(terminal|terminals|log|logs|console|shell|output|monitor)\b/], ['chat', /\b(chat|chats|conversation|messages|transcript)\b/], ['file', /\b(file|pdf|document|doc|text)\b/], ['image', /\b(image|picture|photo)\b/], ['folder', /\b(folder|directory|files)\b/], ['web', /\b(web|page|site|website|browser|search|results|google|article)\b/], ['note', /\b(note|notes|list)\b/]];
function winFind(t) {
  const s = String(t == null ? '' : t).toLowerCase().trim();
  if (!wins.length) return null;
  if (s.startsWith('#')) return wins.find(w => w.id === s.slice(1)) || null;
  const front = () => wins.find(w => w.id === winFocus && w.mode !== 'min') || [...wins].filter(w => w.mode !== 'min').sort((a, b) => (b.z || 0) - (a.z || 0))[0] || wins.find(w => w.id === winFocus) || wins[wins.length - 1];
  const q = s.replace(/\b(the|a|window|windows|one|screen|tab|please|of|number)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q || /^(it|this|that|current|focused|front|active|here|this thing|that thing)$/.test(q)) return front();
  if (/^(last|latest|newest|new|recent|most recent)$/.test(q)) return [...wins].sort((a, b) => b.ts - a.ts)[0];
  if (q === 'oldest') return [...wins].sort((a, b) => a.ts - b.ts)[0];
  const ws0 = q.split(' '), dn = /^\d$/.test(q) ? +q : ws0.length <= 2 ? ws0.map(x => NUMW[x] || (/^\d$/.test(x) ? +x : 0)).find(Boolean) : 0;
  if (dn) { const w = wins.find(x => x.n === dn); if (w) return w; }
  if (/^(left|left side|left half)$/.test(q)) return wins.find(w => w.mode === 'left') || null;
  if (/^(right|right side|right half)$/.test(q)) return wins.find(w => w.mode === 'right') || null;
  if (/^(full|full ?screen|big)$/.test(q)) return wins.find(w => w.mode === 'full' || w.mode === 'big') || null;
  if (/^(hidden|minimi[sz]ed)$/.test(q)) return wins.find(w => w.mode === 'min') || null;
  const words = ws0.filter(x => x.length > 2);
  let best = null, bs = 0;
  for (const w of wins) {
    const hay = (w.title + ' ' + (w.url || '') + ' ' + (w.ftype || '')).toLowerCase(); let sc = 0;
    for (const x of words) if (hay.includes(x)) sc += 2;
    for (const [k, re] of KIND_WORDS) if (re.test(q) && w.kind === k) sc += 1.5;
    if (sc > bs || (sc === bs && sc > 0 && (w.z || 0) > (best.z || 0))) { best = w; bs = sc; }
  }
  return bs > 0 ? best : null;
}
function winSet(w, mode) { if (w.mode === mode) return; if ((mode === 'full' || mode === 'min') && w.mode !== 'full' && w.mode !== 'min') w.prev = w.mode; w.mode = mode; }
const WIN_SAY = { full: 'Full screen.', left: 'On the left.', right: 'On the right.', top: 'On top.', bottom: 'At the bottom.', big: 'Bigger.', small: 'Back to small.', minimize: 'Hidden.', restore: 'Back.', reload: 'Reloaded.' };
function winControl(a) {
  const act0 = String(a.action || '').toLowerCase().replace(/[\s-]+/g, '_');
  const act = { maximize: 'full', fullscreen: 'full', full_screen: 'full', min: 'minimize', hide: 'minimize', show: 'focus', switch: 'focus', bring: 'focus', front: 'focus', normal: 'small', exit_full: 'small', prev: 'previous', center: 'big', grid: 'tile', side_by_side: 'tile', hide_all: 'minimize_all', show_all: 'restore_all' }[act0] || act0;
  if (!wins.length) return 'No windows are open.';
  const vis = () => wins.filter(w => w.mode !== 'min');
  const top = () => [...vis()].sort((p, q) => (q.z || 0) - (p.z || 0))[0];
  if (act === 'close_all') { const n = wins.length; wins = []; winFocus = ''; pushWins(); return n > 1 ? `Closed all ${n}.` : 'Closed.'; }
  if (act === 'minimize_all') { for (const w of wins) winSet(w, 'min'); pushWins(); return 'Hidden. Say "show the windows" to bring them back.'; }
  if (act === 'restore_all') { for (const w of wins) if (w.mode === 'min') w.mode = winBack(w); const t = top(); if (t) winFocus = t.id; pushWins(); return 'Back.'; }
  if (act === 'tile') {
    const v = vis().sort((p, q) => p.n - q.n);
    if (v.length === 1) v[0].mode = 'big'; else if (v.length === 2) { v[0].mode = 'left'; v[1].mode = 'right'; } else for (const w of v) w.mode = 'tile';
    pushWins(); return v.length > 1 ? 'Side by side.' : 'Done.';
  }
  if (act === 'swap') {
    const L = wins.find(w => w.mode === 'left'), R = wins.find(w => w.mode === 'right');
    if (L && R) { L.mode = 'right'; R.mode = 'left'; } else if (L) L.mode = 'right'; else if (R) R.mode = 'left';
    else { const v = [...vis()].sort((p, q) => (q.z || 0) - (p.z || 0)); if (v.length < 2) return 'There is only one window.'; v[0].mode = 'left'; v[1].mode = 'right'; }
    pushWins(); return 'Swapped.';
  }
  if (act === 'switch_back') { const v = [...wins].sort((p, q) => (q.z || 0) - (p.z || 0)); const w = v[1] || v[0]; if (w.mode === 'min') w.mode = winBack(w); winFocus = w.id; w.z = ++winZ; pushWins(); return `Window ${w.n}.`; }
  if (act === 'next' || act === 'previous') {
    const order = [...wins].sort((p, q) => p.n - q.n), i = order.findIndex(w => w.id === winFocus);
    const w = order[((i < 0 ? 0 : i) + (act === 'next' ? 1 : order.length - 1)) % order.length];
    if (w.mode === 'min') w.mode = winBack(w); winFocus = w.id; w.z = ++winZ; pushWins(); return `Window ${w.n}.`;
  }
  const w = winFind(a.target);
  if (!w) return `I couldn't tell which window. Open now: ${wins.map(winLabel).join('; ')}.`;
  if (act === 'browser') { if (w.kind !== 'web' && w.kind !== 'youtube') return 'Only web pages and videos open in the browser.'; const u = w.kind === 'youtube' ? 'https://www.youtube.com/watch?v=' + w.vid : w.url; openPulled(u); setScreen({ kind: 'web', url: u, title: w.title }); return 'Opened it in the browser. Say: close the browser, to come back.'; }
  if (/^(scroll_up|scroll_down|page_top|back|forward)$/.test(act)) { if (w.live && LIVE.has(w.id)) (act === 'scroll_down' ? LIVE.scroll(w.id, 1) : act === 'scroll_up' ? LIVE.scroll(w.id, -1) : LIVE.nav(w.id, act === 'page_top' ? 'top' : act)).catch(() => {}); else broadcast({ type: 'win_cmd', id: w.id, act }); if (w.mode === 'min') { w.mode = winBack(w); } winFocus = w.id; w.z = ++winZ; pushWins(); return 'Done.'; }
  switch (act) {
    case 'close': {
      wins = wins.filter(x => x !== w);
      if (winFocus === w.id) { const t = top(); winFocus = t ? t.id : ''; }
      pushWins(); return wins.length ? `Closed window ${w.n}.` : 'Closed.';
    }
    case 'full': for (const x of wins) if (x !== w && x.mode === 'full') x.mode = winBack(x); winSet(w, 'full'); break;
    case 'left': case 'right': {
      const other = act === 'left' ? 'right' : 'left', occ = wins.find(x => x !== w && x.mode === act);
      if (occ) occ.mode = (w.mode === other || !wins.some(y => y !== w && y !== occ && y.mode === other)) ? other : 'small';
      w.mode = act; break;
    }
    case 'top': case 'bottom': { const occ = wins.find(x => x !== w && x.mode === act); if (occ) occ.mode = act === 'top' ? 'bottom' : 'top'; w.mode = act; break; }
    case 'big': case 'small': w.mode = act; break;
    case 'minimize': { winSet(w, 'min'); if (winFocus === w.id) { const t = top(); winFocus = t ? t.id : ''; } pushWins(); return WIN_SAY.minimize; }
    case 'restore': w.mode = w.mode === 'min' || w.mode === 'full' ? winBack(w) : 'small'; break;
    case 'focus': if (w.mode === 'min') w.mode = winBack(w); break;
    case 'reload': if (w.live && LIVE.has(w.id)) LIVE.nav(w.id, 'reload').catch(() => {}); else w.rev = (w.rev || 0) + 1; break;
    default: return 'Unknown window action. Use full, left, right, top, bottom, big, small, minimize, restore, focus, close, close_all, minimize_all, restore_all, tile, swap, next, previous, switch_back, reload, scroll_up, scroll_down, back or browser.';
  }
  winFocus = w.id; w.z = ++winZ; pushWins();
  return act === 'focus' ? `Window ${w.n}.` : WIN_SAY[act] || 'Done.';
}
async function winRead(a) { // what is in a window, as text Jarvis can read (logs, chats, pages, files)
  const w = winFind(a && a.target);
  if (!w) return wins.length ? `Which window? Open now: ${wins.map(winLabel).join('; ')}.` : 'No windows are open.';
  const head = `Window ${w.n} (${KIND_NAME[w.kind]}: ${w.title}${w.url ? ', ' + w.url : ''}):\n`;
  if (w.kind === 'youtube') return head + 'A YouTube video. I cannot see inside it.';
  if (w.kind === 'web' && w.live && LIVE.has(w.id)) { const t = winRedact(await LIVE.text(w.id).catch(() => '')).replace(/\n{3,}/g, '\n\n'); return head + (t.length > 7000 ? t.slice(0, 7000) + '\n...' : t || 'The page is still loading.'); }
  if (w.kind === 'image') return head + 'An image. Use look_at_laptop_screen to see it.';
  if (w.kind === 'note') return head + String(w.text || '').slice(0, 6000);
  if (w.kind === 'file' && w.ftype === 'pdf') { const t = await winRun('pdftotext', ['-l', '12', '-layout', w.path, '-'], { timeout: 15000 }); return head + (winRedact(t).trim().slice(0, 7000) || 'No text in this PDF (maybe scanned). Use look_at_laptop_screen.'); }
  if (w.kind === 'file' && /image|video|audio|other/.test(w.ftype || '')) return head + `A ${w.ftype} file. I cannot read it as text.`;
  const d = await winData(w);
  if (d.error) return head + d.error;
  let t = '';
  if (d.lines) t = d.lines.slice(-120).join('\n');
  else if (d.msgs) t = d.msgs.slice(-30).map(m => `${m.who}: ${m.text}`).join('\n\n');
  else if (d.items) t = d.items.slice(0, 80).map(i => (i.dir ? '[folder] ' : '') + i.name).join('\n');
  else if (d.results) t = d.results.map((r, i) => `${i + 1}. ${r.title} (${r.url})\n${r.snippet}`).join('\n');
  else if (d.blocks) t = (d.title ? d.title + '\n\n' : '') + d.blocks.map(b => b.s).join('\n');
  else if (d.text) t = d.text;
  return head + (t.length > 7000 ? (d.lines || d.msgs ? '...\n' + t.slice(-7000) : t.slice(0, 7000) + '\n...') : t);
}
async function winType(a) {
  const w = winFind(a && a.target); if (!w || !w.live || !LIVE.has(w.id)) return 'Typing works in a live web window. Open the page first.';
  const text = String(a.text || ''); if (text) await LIVE.input(w.id, { kind: 'text', text }); if (a.enter) await LIVE.input(w.id, { kind: 'key', key: 'Enter' });
  winFocus = w.id; w.z = ++winZ; pushWins(); return a.enter ? 'Typed it and pressed enter.' : 'Typed.';
}
function winList() { return wins.length ? [...wins].sort((p, q) => p.n - q.n).map(w => `${winLabel(w)} (${w.mode === 'min' ? 'hidden' : w.mode}${w.id === winFocus ? ', in front' : ''})`).join('\n') : 'No windows are open.'; }
// plain window commands ("full screen", "move it left", "close the terminal", "switch to two") run at once, without waiting for the model
function winQuick(text) {
  let t = String(text || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[.,!?;:"\u201c\u201d]+/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/^((hey|ok|okay|yo|hi) )?(jarvis )?/, '').replace(/^((can|could|would|will) you |please |just |now |and |also |ok |okay |alright |go ahead and |then )+/, '').replace(/( please| for me| now| thanks| thank you| jarvis| real quick)+$/, '').trim();
  if (!t || t.split(' ').length > 10) return null;
  if (/^(close|exit|shut|quit) (the |that )?(browser|chrome|chromium|web browser)( window)?$/.test(t) && screen && screen.kind === 'web') { setScreen(null); return 'Closed the browser.'; }
  if (!wins.length) return null;
  { const b = browseQuick(t); if (b) return b; }
  const T = s => { const x = String(s || '').replace(/^(the|that|this|my) /, '').replace(/ (window|one|screen|tab|thing)$/, '').trim(); return x || 'it'; };
  const go = (action, target) => { if (target !== undefined && !winFind(target)) return null; return winControl({ action, target }); };
  let m;
  if (/^(close|shut|clear|kill|dismiss|get rid of|remove) (all|everything|every window|all (of )?(the |my |these |those )?(windows|screens|tabs)|the windows|them all|all of them|both|both of them)$/.test(t)) return go('close_all');
  if (/^(minimi[sz]e|hide) (all|everything|all (of )?(the |my )?windows|them all|the windows|them|both)$|^(show|go back to) (me )?(the |your )?(orb|desktop|home screen|face|main screen)$/.test(t)) return go('minimize_all');
  if (/^(show|bring back|restore|unhide|bring up) (all|everything|all (of )?(the |my )?windows|the windows|them|them all|my windows)( back)?$/.test(t)) return go('restore_all');
  if (/^((tile|arrange|organi[sz]e|line up) (them|the windows|all|everything|windows|them all)|(put |show |place )?(them |the windows |all |both |everything )?(side by side|next to each other)|split( the)? screen|grid( view)?)$/.test(t)) return go('tile');
  if (/^(swap|switch|flip) (them|sides|the windows|left and right|places|them around|it around|the sides)$/.test(t)) return go('swap');
  if ((m = /^(next|previous|last) window$/.exec(t))) return go(m[1] === 'next' ? 'next' : 'previous');
  if (/^(switch back|go back to the other one|the other one|other window|back to the other one|flip back)$/.test(t)) return go('switch_back');
  if (/^go back$/.test(t)) { const f = winFind('it'); return f && f.kind === 'web' ? go('back', 'it') : go('switch_back'); }
  if ((m = /^(?:open|show|put) (.+?) in (?:the |a )?(?:real )?(?:browser|chrome)$/.exec(t))) return go('browser', T(m[1]));
  if ((m = /^(?:make (?:(.+?) )?(?:small|smaller|little|normal|normal size)|shrink(?: (.+?))?|exit full ?screen|leave full ?screen|un ?full ?screen|(?:go )?back to (?:normal|small)(?: size)?|restore(?: (.+?))?|normal size)$/.exec(t))) return go(/^restore/.test(t) ? 'restore' : 'small', T(m[1] || m[2] || m[3]));
  if ((m = /^(?:close|shut|exit|kill|dismiss|get rid of|remove)(?: (.+?))?$/.exec(t))) return go('close', T(m[1]));
  if ((m = /^(?:make |put |turn |go |set |open )?(?:(.+?) )?(?:to |in |into )?(?:full ?screen|fill (?:the|my) screen|maximi[sz]e[d]?|max)(?: (.+?))?$/.exec(t))) return go('full', T(m[1] || m[2]));
  if ((m = /^(?:move|put|send|snap|push|throw|dock|slide|shift|place|stick)(?: (.+?))? (?:to |on |over to |into |onto )?(?:the )?(left|right)(?: side| half| of the screen|-hand side| hand side)?$/.exec(t))) return go(m[2], T(m[1]));
  if ((m = /^(left|right) (?:side|half)$/.exec(t))) return go(m[1], 'it');
  if ((m = /^(?:move|put|send|snap|push|place)(?: (.+?))? (?:to |on )?(?:the )?(top|bottom)(?: half| of the screen)?$/.exec(t))) return go(m[2], T(m[1]));
  if ((m = /^(?:make (?:(.+?) )?(?:big|bigger|larger|huge)|enlarge(?: (.+?))?|blow (?:(.+?) )?up)$/.exec(t))) return go('big', T(m[1] || m[2] || m[3]));
  if ((m = /^(?:minimi[sz]e|hide)(?: (.+?))?$/.exec(t))) return go('minimize', T(m[1]));
  if ((m = /^(?:scroll|page) (down|up)(?: (?:on |in )?(.+?))?$/.exec(t))) return go(m[1] === 'down' ? 'scroll_down' : 'scroll_up', T(m[2]));
  if ((m = /^(?:reload|refresh)(?: (.+?))?$/.exec(t))) return go('reload', T(m[1]));
  if ((m = /^type (.+?)(?:,? and (?:press |hit )?enter|,? then enter| enter)?$/i.exec(String(text || '').trim().replace(/[.!]+$/, '').replace(/^(?:hey )?jarvis,? /i, '')))) { const f = winFind('it'); if (f && f.live && LIVE.has(f.id)) { const enter = /(and (press |hit )?enter|then enter| enter)$/i.test(String(text).trim().replace(/[.!]+$/, '')); LIVE.input(f.id, { kind: 'text', text: m[1] }).then(() => enter && LIVE.input(f.id, { kind: 'key', key: 'Enter' })).catch(() => {}); return enter ? 'Typed it and pressed enter.' : 'Typed.'; } }
  if ((m = /^(?:switch|go|jump|flip|change|move|cut|get) (?:back )?(?:over )?to (.+)$|^(?:focus(?: on)?|bring up|bring back|show me|show|pull up|open|back to) (.+?)(?: again)?$/.exec(t))) {
    const raw = m[1] || m[2]; if (/^(a|an|some|new|another) /.test(raw)) return null;
    const tg = T(raw); return tg !== 'it' ? go('focus', tg) : null;
  }
  return null;
}
// ---- spreadsheets: Excel/CSV files open on the HUD; Jarvis reads them where the owner can watch, points at cells, changes them, hands back the file ----
const SHEETS_DB = path.join(dir, '.sheets.json');
let sheetIdx = {}; try { sheetIdx = JSON.parse(fs.readFileSync(SHEETS_DB, 'utf8')) || {}; } catch (_) { /* first run */ }
for (const k of Object.keys(sheetIdx)) if (!sheetIdx[k] || !sheetIdx[k].file || !fs.existsSync(sheetIdx[k].file)) delete sheetIdx[k];
let curBook = Object.keys(sheetIdx).sort((a, b) => sheetIdx[b].ts - sheetIdx[a].ts)[0] || '';
const isSheetFile = n => /\.(xlsx|xlsm|csv|tsv)$/i.test(n);
const MARK_COLORS = ['cyan', 'amber', 'green', 'red', 'violet'];
function noteBook(b) {
  sheetIdx[b.id] = { file: b.file, name: b.name, ts: Date.now() }; curBook = b.id;
  const ids = Object.keys(sheetIdx); if (ids.length > 30) for (const k of ids.sort((x, y) => sheetIdx[x].ts - sheetIdx[y].ts).slice(0, ids.length - 30)) delete sheetIdx[k];
  try { fs.writeFileSync(SHEETS_DB, JSON.stringify(sheetIdx), { mode: 0o600 }); } catch (_) { /* ignore */ }
  return b;
}
const opening = new Map();
async function bookFor(id) {
  id = String(id || curBook || '');
  let b = SH.get(id);
  if (!b && Object.prototype.hasOwnProperty.call(sheetIdx, id) && fs.existsSync(sheetIdx[id].file)) { // after a restart: reopen from the file (unsaved changes are gone)
    if (!opening.has(id)) opening.set(id, SH.open(sheetIdx[id].file, sheetIdx[id].name, id).finally(() => opening.delete(id)));
    b = await opening.get(id);
  }
  if (!b) throw new Error('no spreadsheet is open. Ask the owner to attach one in the Jarvis app, or open one from the inbox with sheet_open');
  curBook = b.id; return b;
}
// What the HUD shows: which sheet, the range Jarvis is reading (view), labelled pointers (marks), cells that just changed (flash), where to scroll (go).
function showSheet(b, patch, ctx) {
  const priv = !!(ctx && ctx.test), prev = priv ? ctx.sheetScr : screen;
  const base = prev && prev.kind === 'sheet' && prev.id === b.id ? prev : { kind: 'sheet', id: b.id, sheet: SH.sheetNames(b)[0], marks: [], view: null, n: 0 };
  const item = { ...base, flash: null, go: null, ...patch, title: b.name, edited: !!b.changed, macros: !!b.macros, rev: b.rev || 0, sheets: SH.sheetNames(b), n: (base.n || 0) + 1 };
  if (!item.sheets.includes(item.sheet)) item.sheet = item.sheets[0];
  if (priv) { ctx.sheetScr = item; if (ctx.ws) send(ctx.ws, { type: 'screen', item }); } // private test turns never touch the real screen
  else setScreen(item);
  return item;
}
let sheetAt = null; // { id, sheet, r0, r1, sel, ts } reported by the HUD as the owner scrolls, taps a cell or changes tab
function noteSheetAt(m, ctx) {
  const id = String(m.id || ''); if (!/^[0-9a-f]{6,16}$/.test(id)) return;
  const n = v => Math.max(0, Math.min(1e6, Math.floor(Number(v)) || 0));
  const at = { id, sheet: String(m.sheet || '').slice(0, 64), r0: n(m.r0), r1: n(m.r1), sel: m.sel && typeof m.sel === 'object' ? { r: n(m.sel.r), c: n(m.sel.c) } : null, ts: Date.now() };
  if (ctx && ctx.test) { ctx.sheetAt = at; if (ctx.sheetScr && ctx.sheetScr.id === id && at.sheet && ctx.sheetScr.sheet !== at.sheet) ctx.sheetScr = { ...ctx.sheetScr, sheet: at.sheet, marks: [], view: null }; return; }
  sheetAt = at;
  if (screen && screen.kind === 'sheet' && screen.id === id && at.sheet && screen.sheet !== at.sheet && (screen.sheets || []).includes(at.sheet)) { screen = { ...screen, sheet: at.sheet, marks: [], view: null }; saveScreen(); } // the owner changed tab: later tool calls follow
}
function sheetContext(ctx) {
  const priv = !!(ctx && ctx.test), scr = priv ? ctx.sheetScr : screen; if (!scr || scr.kind !== 'sheet') return '';
  const b = SH.get(scr.id); if (!b) return `(A spreadsheet, "${scr.title}", is on the screen; reopen it with sheet_open before working on it.) `;
  const names = SH.sheetNames(b), at = priv ? ctx.sheetAt : sheetAt; let where = '';
  if (at && at.id === scr.id && at.sheet === scr.sheet && Date.now() - at.ts < 30 * 60e3) {
    try {
      const sid = SH.sheetId(b, scr.sheet), d = SH.dimsOf(b, sid);
      where = `, rows ${Math.min(at.r0, d.height - 1) + 1} to ${Math.min(at.r1, d.height - 1) + 1} of ${d.height} in view`;
      if (at.sel && at.sel.r < d.height && at.sel.c < d.width) { const f = b.hf.getCellFormula({ sheet: sid, row: at.sel.r, col: at.sel.c }); where += `, the owner tapped cell ${SH.addr(at.sel.r, at.sel.c)} (holds ${SH.textAt(b, sid, at.sel.r, at.sel.c) || 'nothing'}${f ? ', formula ' + f : ''})`; }
    } catch (_) { /* sheet went away */ }
  }
  return `(On the screen now: spreadsheet "${b.name}", sheet "${scr.sheet}"${names.length > 1 ? ' (tabs: ' + names.join(', ') + ')' : ''}${where}${scr.full ? ', full screen' : ''}${b.changed ? ', with unsaved changes' : ''}. For anything about it, including scroll, go to, next tab, use the sheet_ tools so the screen follows.) `;
}
function cellBoxes(cells) { // touched cells -> a few rectangles for the HUD to flash
  if (!cells.length) return { boxes: [], bound: null };
  const byCol = new Map(); for (const t of cells) { if (!byCol.has(t.col)) byCol.set(t.col, []); byCol.get(t.col).push(t.row); }
  let out = [];
  for (const c of [...byCol.keys()].sort((x, y) => x - y)) {
    const rows = byCol.get(c).sort((x, y) => x - y); let s = rows[0], p = s;
    for (let i = 1; i <= rows.length; i++) { const r = i < rows.length ? rows[i] : Infinity; if (r === p) continue; if (r !== p + 1) { const last = out.find(o => o.r0 === s && o.r1 === p && o.c1 === c - 1); if (last) last.c1 = c; else out.push({ r0: s, r1: p, c0: c, c1: c }); s = r; } p = r; }
  }
  const bound = { r0: Math.min(...out.map(o => o.r0)), r1: Math.max(...out.map(o => o.r1)), c0: Math.min(...out.map(o => o.c0)), c1: Math.max(...out.map(o => o.c1)) };
  if (out.length > 40) out = [bound];
  return { boxes: out, bound };
}
function sheetIntro(b) {
  const s = SH.summary(b);
  return 'This workbook is open on the Jarvis screen (laptop and phone); the owner can scroll it and tap cells. ' + (b.macros ? 'It has macros (VBA): you cannot run or edit them, but they are kept when you save as .xlsm. ' : '')
    + (b.links ? `${b.links} formula references in it point at another workbook (${b.linkTo || 'an older copy'}) that has the same sheet names; here they are worked out from this workbook's own sheets, and a saved copy keeps the formulas exactly as they were. In Excel those cells can show #VALUE! until the link is repointed (Data, Edit Links, Change Source, pick this file). Mention this once if the owner asks about errors or links. ` : '')
    + (b.lost && b.lost.length ? `It contains ${b.lost.join(', ')}: a copy saved by you will not carry those, so say so before saving; the original file is never changed. ` : '') + '\n' + (s.length > 7000 ? s.slice(0, 7000) + '\n[... more sheets; use sheet_look]' : s);
}
function normOps(a) { // the flat ops the model writes -> what sheets.js takes
  const list = Array.isArray(a.ops) ? a.ops : a.op ? [a] : [], out = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const op = String(o.op || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (op === 'set') out.push({ set: [{ cell: o.cell || o.range, value: o.value, formula: o.formula != null && o.formula !== '' ? o.formula : undefined }] });
    else if (op === 'fill') out.push({ fill: { range: o.range || o.cell, formula: o.formula != null ? o.formula : o.value } });
    else if (op === 'write_rows') out.push({ rows: { start: o.cell || o.start || o.range || 'A1', values: o.rows || o.values || [] } });
    else if (op === 'insert_rows') out.push({ insert_rows: { before: o.at || o.row, count: o.count } });
    else if (op === 'delete_rows') out.push({ delete_rows: { from: o.at || o.row, count: o.count } });
    else if (op === 'insert_columns') out.push({ insert_cols: { before: o.column || o.at, count: o.count } });
    else if (op === 'delete_columns') out.push({ delete_cols: { from: o.column || o.at, count: o.count } });
    else if (op === 'sort') out.push({ sort: { by: o.column || o.by, desc: !!(o.descending || o.desc) } });
    else if (op === 'add_sheet') out.push({ add_sheet: { name: o.name, rows: o.rows || o.values || [] } });
    else if (op === 'rename_sheet') out.push({ rename_sheet: o.name });
    else if (op === 'format') { if (o.bold) out.push({ bold: o.range || o.cell }); if (o.number_format) out.push({ number_format: { range: o.range || o.cell, format: o.number_format } }); }
    else throw new Error(`unknown op "${o.op}". Use set, fill, write_rows, insert_rows, delete_rows, insert_columns, delete_columns, sort, add_sheet, rename_sheet or format`);
  }
  return out;
}
async function sheetOpen(a, ctx) {
  const want = String(a.file || a.name || a.path || '').trim(), low = want.toLowerCase();
  let b = null;
  if (!want) b = await bookFor('');
  else {
    const known = Object.keys(sheetIdx).sort((x, y) => sheetIdx[y].ts - sheetIdx[x].ts).find(k => k === want || sheetIdx[k].name.toLowerCase() === low) || Object.keys(sheetIdx).sort((x, y) => sheetIdx[y].ts - sheetIdx[x].ts).find(k => sheetIdx[k].name.toLowerCase().includes(low));
    if (known) b = await bookFor(known);
    else { // a workspace path, or part of a file name in the inbox or outbox
      let file = '';
      try { const real = fs.realpathSync(path.resolve(WORKSPACE, want.replace(/^~\/\.openclaw\/workspace\/?/, '').replace(/^~\//, os.homedir() + '/'))); if (real.startsWith(fs.realpathSync(WORKSPACE) + path.sep) && fs.statSync(real).isFile()) file = real; } catch (_) { /* not a path */ }
      if (!file) for (const d of [INBOX, OUTBOX]) {
        let names = []; try { names = fs.readdirSync(d); } catch (_) { /* no such folder yet */ }
        const hit = names.filter(n => isSheetFile(n) && n.toLowerCase().includes(low)).map(n => path.join(d, n)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
        if (hit) { file = hit; break; }
      }
      const recent = Object.values(sheetIdx).sort((x, y) => y.ts - x.ts).slice(0, 6).map(x => x.name).join(', ');
      if (!file) return `No spreadsheet matching "${want}".` + (recent ? ` Recent ones: ${recent}.` : ' Ask the owner to attach it in the Jarvis app.');
      if (!isSheetFile(file)) return 'That is not a spreadsheet. I open .xlsx, .xlsm, .csv and .tsv.';
      b = await SH.open(file, path.basename(file).replace(/^\d{4}-\d\d-\d\d-[0-9a-f]{12}-/, '').replace(/^[0-9a-f]{12}-/, ''));
    }
  }
  noteBook(b); showSheet(b, { sheet: SH.sheetNames(b)[0], marks: [], view: null, go: { r0: 0, c0: 0, r1: 0, c1: 0 } }, ctx);
  return sheetIntro(b);
}
async function sheetTool(name, a, ctx) {
  if (name === 'sheet_open') return sheetOpen(a, ctx);
  const b = await bookFor(a.book);
  const prev = ctx && ctx.test ? ctx.sheetScr : screen, onSheet = prev && prev.kind === 'sheet' && prev.id === b.id ? prev.sheet : '';
  const sheet = a.sheet != null && a.sheet !== '' ? a.sheet : onSheet; // default: the sheet that is on the screen
  if (name === 'sheet_look') {
    const r = SH.look(b, sheet, a.range, 1500);
    showSheet(b, { sheet: r.sheet, view: { ...r.box, note: String(a.note || '').slice(0, 60) }, marks: [], go: r.box }, ctx);
    return `Sheet "${r.sheet}", ${SH.rangeText(r.box)} (framed on the screen, the owner sees you reading it). Formulas are shown in {braces} after their result.\n` + (r.text.length > 9000 ? r.text.slice(0, 9000) + '\n[... cut; read a smaller range]' : r.text);
  }
  if (name === 'sheet_point') {
    const sid = SH.sheetId(b, sheet), d = SH.dimsOf(b, sid), nm = b.hf.getSheetName(sid);
    const list = [].concat(a.marks || (a.range || a.cell ? [{ range: a.range || a.cell, label: a.label, color: a.color }] : [])).filter(m => m && (m.range || m.cell)).slice(0, 12);
    if (!list.length) { showSheet(b, { sheet: nm, marks: [], view: null }, ctx); return 'Pointers cleared.'; }
    const keep = a.keep && prev && prev.kind === 'sheet' && prev.id === b.id && prev.sheet === nm ? prev.marks || [] : [], marks = [], said = [];
    for (const [i, m] of list.entries()) {
      const box = SH.parseRange(m.range || m.cell, d);
      if (box.r0 >= d.height || box.c0 >= d.width) { said.push(`${m.range || m.cell} is outside the sheet (it has ${d.height} rows, ${d.width} columns)`); continue; }
      box.r1 = Math.min(box.r1, d.height - 1); box.c1 = Math.min(box.c1, d.width - 1);
      const label = String(m.label || '').replace(/\s+/g, ' ').trim().slice(0, 48);
      marks.push({ ...box, label, color: MARK_COLORS.includes(m.color) ? m.color : MARK_COLORS[(keep.length + i) % MARK_COLORS.length] });
      said.push(`${SH.rangeText(box)} holds ${SH.textAt(b, sid, box.r0, box.c0) || '(empty)'}${label ? ` [${label}]` : ''}`);
    }
    showSheet(b, { sheet: nm, marks: keep.concat(marks).slice(-16), view: null, go: marks[0] || null }, ctx);
    return 'Pointing on the screen: ' + said.join('; ') + '. If a cell holds something other than what you meant, point again at the right one.';
  }
  if (name === 'sheet_query') {
    const r = SH.query(b, sheet, a); let extra = '';
    if (a.to_sheet) {
      const e = SH.edit(b, r.sheet, [{ add_sheet: { name: String(a.to_sheet), rows: [r.head, ...r.table.map(row => [...row])] } }]); b.rev = (b.rev || 0) + 1;
      showSheet(b, { sheet: e.sheet, marks: [], view: null, go: { r0: 0, c0: 0, r1: 0, c1: 0 }, flash: cellBoxes(e.touched).boxes }, ctx);
      extra = `\nThe result is now a new sheet "${e.sheet}" in the workbook, showing on the screen. It is not a file yet: sheet_save makes the download.`;
    } else if (r.cells.length || !r.used.length) showSheet(b, { sheet: r.sheet, marks: r.cells.slice(0, 40).map(c => ({ ...c, label: '', color: 'cyan' })), view: null, go: r.cells[0] || null }, ctx);
    else { // a total or a grouping: frame the columns being worked on, so the owner sees where the figures come from
      const ag = r.args.aggregates[0], verb = { sum: 'Totalling', avg: 'Averaging', count: 'Counting', min: 'Finding the lowest', max: 'Finding the highest' }[ag ? ag.fn : 'count'];
      const note = `${verb} ${ag && ag.col != null ? ag.col : 'rows'}${r.args.group_by.length ? ' by ' + r.args.group_by.join(', ') : ''}`.slice(0, 60);
      showSheet(b, { sheet: r.sheet, marks: [], view: { r0: r.hr, r1: r.height - 1, c0: r.used[0], c1: r.used[r.used.length - 1], note }, go: { r0: r.hr, r1: r.hr, c0: r.used[0], c1: r.used[r.used.length - 1] } }, ctx);
    }
    return (r.text.length > 8000 ? r.text.slice(0, 8000) + '\n[... more rows; narrow the filter or set a smaller limit]' : r.text) + (r.cells.length ? '\n(The matching rows are highlighted on the screen.)' : '') + extra;
  }
  if (name === 'sheet_edit') {
    const ops = normOps(a); if (!ops.length) return 'Give at least one operation in ops.';
    let e;
    try { e = SH.edit(b, sheet, ops); }
    catch (err) { b.rev = (b.rev || 0) + 1; showSheet(b, { marks: [], view: null }, ctx); throw new Error(err.message + ' (operations before the failing one were applied; look at the sheet before retrying)'); }
    b.rev = (b.rev || 0) + 1;
    const fb = cellBoxes(e.touched), sid = SH.sheetId(b, e.sheet), d = SH.dimsOf(b, sid);
    showSheet(b, { sheet: e.sheet, marks: [], view: null, flash: fb.boxes, go: fb.bound }, ctx);
    const peek = fb.bound ? '\nThose rows now:\n' + SH.look(b, e.sheet, `A${fb.bound.r0 + 1}:${SH.addr(Math.min(fb.bound.r1, fb.bound.r0 + 11), Math.min(d.width, 16) - 1)}`, 400).text : '';
    const did = e.sheets.map(x => `"${x.sheet}": ${x.touched.length} cell(s) written (${SH.rangeText(cellBoxes(x.touched).bound)})`).join('; ') || 'no cells written';
    return `Done. ${did}${e.notes.length ? '; ' + e.notes.join('; ') : ''}. The screen now shows sheet "${e.sheet}", and that is the sheet later calls use unless you name another.` + (e.errors.length ? ` These formulas give errors, fix them: ${e.errors.join(', ')}.` : '') + peek
      + '\nThe owner saw the cells change on the screen. This is not a file yet: call sheet_save once the work is finished.';
  }
  if (name === 'sheet_save') {
    const id = crypto.randomBytes(6).toString('hex'), def = b.macros ? '.xlsm' : '.xlsx';
    try { fs.mkdirSync(OUTBOX, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
    let fname = safeName(a.name || b.name.replace(/\.[A-Za-z0-9]+$/, '') + ' (Jarvis)' + def);
    if (!/\.(xlsx|xlsm|csv)$/i.test(fname)) fname = fname.replace(/\.(xls|xlsb|tsv|txt)$/i, '') + def;
    if (/\.xlsm$/i.test(fname) && !b.macros) fname = fname.replace(/\.xlsm$/i, '.xlsx');
    const file = path.join(OUTBOX, `${id}-${fname}`); let note = '';
    if (/\.csv$/i.test(fname)) { fs.writeFileSync(file, '﻿' + SH.toCsv(b, sheet), { mode: 0o600 }); note = ' A CSV holds one sheet as plain values, no formulas.'; }
    else {
      const r = await SH.save(b, file);
      note = r.macros ? ' The macros are kept in it.' : b.macros ? ' It is a plain .xlsx, so the macros are not in this copy; save with a .xlsm name to keep them.' : '';
      if (r.cfDropped) note += ` ${r.cfDropped} colour rule(s) (conditional formatting) could not be carried over, so some automatic cell colouring may be missing in this copy.`;
      if (b.lost && b.lost.length) note += ` The original had ${b.lost.join(', ')}; this copy does not carry them. The original file is untouched.`;
    }
    return publishFile(file, fname, id, ctx) + note;
  }
  return 'Unknown spreadsheet tool.';
}
function serveSheet(req, res, u) { // rows for the HUD's grid, a window at a time
  const j = (code, o) => res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' }).end(JSON.stringify(o));
  if (!authed(req)) { j(401, { error: 'Not signed in.' }); return; }
  const id = String(u.searchParams.get('id') || '');
  if (!/^[0-9a-f]{6,16}$/.test(id)) { j(400, { error: 'bad id' }); return; }
  const keep = curBook;
  bookFor(id).then(b => { if (keep) curBook = keep; j(200, { ...SH.grid(b, u.searchParams.get('sheet') || '', parseInt(u.searchParams.get('r0'), 10) || 0, parseInt(u.searchParams.get('n'), 10) || 150), rev: b.rev || 0 }); })
    .catch(e => j(404, { error: e.message }));
}
// ---- p197: Google Calendar (his own OAuth client; tokens in ~/jarvis-web/.google-token.json, mode 600) ----
const GC_CLIENT = path.join(dir, '.google-client.json'), GC_TOKEN = path.join(dir, '.google-token.json');
const GC_REDIRECT = PUBLIC_URL + '/oauth/google', GC_TZ = cfg('TIMEZONE', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
const gcStates = new Map();
function gcClient() { try { const j = JSON.parse(fs.readFileSync(GC_CLIENT, 'utf8')); const c = j.web || j.installed || j; return c.client_id && c.client_secret ? { id: c.client_id, secret: c.client_secret } : null; } catch (_) { return null; } }
function gcAuthUrl() { const c = gcClient(); if (!c) return ''; const st = crypto.randomBytes(16).toString('hex'); gcStates.set(st, Date.now());
  for (const [k, t] of gcStates) if (Date.now() - t > 15 * 60e3) gcStates.delete(k);
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: c.id, redirect_uri: GC_REDIRECT, response_type: 'code', scope: 'https://www.googleapis.com/auth/calendar', access_type: 'offline', prompt: 'consent', state: st }).toString(); }
function gcSave(t) { const f = GC_TOKEN + '.tmp'; fs.writeFileSync(f, JSON.stringify(t), { mode: 0o600 }); fs.renameSync(f, GC_TOKEN); }
async function gcTokenPost(params) { const c = gcClient(); if (!c) throw new Error('no Google client saved');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }).toString() });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Google said ' + r.status + ' ' + String(j.error || '').slice(0, 60)); return j; }
async function gcAccess() { let t; try { t = JSON.parse(fs.readFileSync(GC_TOKEN, 'utf8')); } catch (_) { throw new Error('Google Calendar is not connected yet'); }
  if (t.access_token && t.expires_at - Date.now() > 60e3) return t.access_token;
  const j = await gcTokenPost({ grant_type: 'refresh_token', refresh_token: t.refresh_token }); t.access_token = j.access_token; t.expires_at = Date.now() + (j.expires_in || 3000) * 1000; gcSave(t); return t.access_token; }
async function gcApi(method, p, body) { const tok = await gcAccess();
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events' + p, { method, headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 204) return {}; const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Calendar said ' + r.status + ': ' + String((j.error && j.error.message) || '').slice(0, 120)); return j; }
function gcWhen(s, endOfDay) { const t = String(s || '').trim().toLowerCase(); const d = new Date(); d.setSeconds(0, 0);
  if (!t || t === 'now') return d; if (t === 'today') { if (endOfDay) d.setHours(23, 59, 0, 0); else d.setHours(0, 0, 0, 0); return d; }
  if (t === 'tomorrow') { d.setDate(d.getDate() + 1); if (endOfDay) d.setHours(23, 59, 0, 0); else d.setHours(0, 0, 0, 0); return d; }
  const x = new Date(/^\d{4}-\d\d-\d\d$/.test(t) ? t + (endOfDay ? 'T23:59:00' : 'T00:00:00') : s); return isNaN(x) ? null : x; }
function gcLocal(dt) { const p = n => String(n).padStart(2, '0'); return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}T${p(dt.getHours())}:${p(dt.getMinutes())}:00`; }
function gcFmt(e) { const s = e.start && (e.start.dateTime || e.start.date), en = e.end && (e.end.dateTime || e.end.date); const ds = new Date(s), de = new Date(en);
  const day = ds.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), tm = x => x.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([AP])M$/i, (_, a) => ' ' + a.toLowerCase() + 'm');
  return `${day}, ${e.start.dateTime ? tm(ds) + ' to ' + tm(de) : 'all day'}: ${e.summary || '(no title)'}${e.location ? ' @ ' + e.location : ''} (id ${e.id})`; }
const GS_CFG = path.join(dir, '.gcal-script.json'); /* p198: his Apps Script web app */
function gsCfg() { try { const j = JSON.parse(fs.readFileSync(GS_CFG, 'utf8')); return j.url && j.key ? j : null; } catch (_) { return null; } }
async function gsCall(body) { const c = gsCfg(); const ac = new AbortController(), t = setTimeout(() => ac.abort(), 20000);
  try { const r = await fetch(c.url, { method: 'POST', signal: ac.signal, redirect: 'follow', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: c.key, ...body }) });
    const j = await r.json().catch(() => ({ error: 'the script did not answer with JSON (is it deployed as a web app for Anyone?)' })); if (j.error) throw new Error(j.error); return j; } finally { clearTimeout(t); } }
function gsFmt(e) { const ds = new Date(e.start), de = new Date(e.end), tm = x => x.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([AP])M$/i, (_, a) => ' ' + a.toLowerCase() + 'm');
  return `${ds.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${e.allDay ? 'all day' : tm(ds) + ' to ' + tm(de)}: ${e.title || '(no title)'}${e.location ? ' @ ' + e.location : ''} (id ${e.id})`; }
async function calendarScript(a) {
  const act = String(a.action || 'list');
  if (act === 'list') { const from = gcWhen(a.from || 'now'), to = (a.to ? gcWhen(a.to, true) : null) || new Date(Date.now() + 7 * 864e5); /* p200: no 'to' means the next 7 days */ if (!from) return 'I need from as a date like 2026-11-27.';
    const j = await gsCall({ action: 'list', from: from.toISOString(), to: to.toISOString() }); const it = j.events || [];
    return it.length ? it.map(gsFmt).join('\n') : 'Nothing on the calendar between ' + from.toDateString() + ' and ' + to.toDateString() + '.'; }
  if (act === 'add') { const st = gcWhen(a.start); if (!a.title || !st) return 'I need a title and a start like 2026-11-27T15:00.';
    const en = (a.end ? gcWhen(a.end) : null) || new Date(st.getTime() + (Number(a.minutes) || 60) * 60e3); /* p216: no end = now, not an empty range */
    const j = await gsCall({ action: 'add', title: String(a.title).slice(0, 200), start: st.toISOString(), end: en.toISOString(), location: a.location ? String(a.location).slice(0, 200) : '', notes: a.notes ? String(a.notes).slice(0, 2000) : '' });
    console.log('calendar: added an event'); return 'Added: ' + gsFmt(j.event); }
  if (act === 'move') { if (!a.id) return 'I need the event id (list first).'; const body = { action: 'move', id: String(a.id) };
    if (a.title) body.title = String(a.title).slice(0, 200); if (a.location) body.location = String(a.location).slice(0, 200); if (a.notes) body.notes = String(a.notes).slice(0, 2000);
    if (a.start) { const st = gcWhen(a.start); if (!st) return 'Bad start.'; const old = (await gsCall({ action: 'get', id: String(a.id) })).event; const dur = old ? new Date(old.end) - new Date(old.start) : 3600e3;
      const en = (a.end ? gcWhen(a.end) : null) || new Date(st.getTime() + (Number(a.minutes) ? Number(a.minutes) * 60e3 : dur)); body.start = st.toISOString(); body.end = en.toISOString(); }
    const j = await gsCall(body); console.log('calendar: changed an event'); return 'Updated: ' + gsFmt(j.event); }
  if (act === 'delete') { if (!a.id) return 'I need the event id.'; if (a.confirm !== true) return ("Read the event back to " + OWNER + " and ask him to confirm deleting it; call again with confirm true only after he says yes.");
    await gsCall({ action: 'delete', id: String(a.id) }); console.log('calendar: deleted an event'); return 'Deleted.'; }
  return 'Use list, add, move or delete.';
}
async function calendarTool(a) {
  if (gsCfg()) return calendarScript(a); /* p198: Apps Script first */
  const act = String(a.action || 'list');
  if (!gcClient()) return ("Google Calendar is not connected yet: " + OWNER + " needs to finish the Jarvis Calendar script setup (Claude has the steps).");
  if (!fs.existsSync(GC_TOKEN)) return ("Google Calendar is not connected yet: " + OWNER + " needs to open the sign-in link once (Claude can make it).");
  if (act === 'list') { const from = gcWhen(a.from || 'now'), to = (a.to ? gcWhen(a.to, true) : null) || new Date(Date.now() + 7 * 864e5); /* p200: no 'to' means the next 7 days */ if (!from) return 'I need from as a date like 2026-11-27.';
    const j = await gcApi('GET', '?' + new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '25' }).toString());
    const it = (j.items || []).filter(e => e.status !== 'cancelled'); return it.length ? it.map(gcFmt).join('\n') : 'Nothing on the calendar between ' + from.toDateString() + ' and ' + to.toDateString() + '.'; }
  if (act === 'add') { const st = gcWhen(a.start); if (!a.title || !st) return 'I need a title and a start like 2026-11-27T15:00.';
    const en = (a.end ? gcWhen(a.end) : null) || new Date(st.getTime() + (Number(a.minutes) || 60) * 60e3); /* p216: no end = now, not an empty range */
    const e = await gcApi('POST', '', { summary: String(a.title).slice(0, 200), location: a.location ? String(a.location).slice(0, 200) : undefined, description: a.notes ? String(a.notes).slice(0, 2000) : undefined, start: { dateTime: gcLocal(st), timeZone: GC_TZ }, end: { dateTime: gcLocal(en), timeZone: GC_TZ } });
    console.log('calendar: added an event'); return 'Added: ' + gcFmt(e); }
  if (act === 'move') { if (!a.id) return 'I need the event id (list first).'; const patch = {};
    if (a.title) patch.summary = String(a.title).slice(0, 200); if (a.location) patch.location = String(a.location).slice(0, 200); if (a.notes) patch.description = String(a.notes).slice(0, 2000);
    if (a.start) { const st = gcWhen(a.start); if (!st) return 'Bad start.'; const old = await gcApi('GET', '/' + encodeURIComponent(a.id)); const dur = old.start && old.start.dateTime ? new Date(old.end.dateTime) - new Date(old.start.dateTime) : 3600e3;
      const en = (a.end ? gcWhen(a.end) : null) || new Date(st.getTime() + (Number(a.minutes) ? Number(a.minutes) * 60e3 : dur)); patch.start = { dateTime: gcLocal(st), timeZone: GC_TZ }; patch.end = { dateTime: gcLocal(en), timeZone: GC_TZ }; }
    const e = await gcApi('PATCH', '/' + encodeURIComponent(a.id), patch); console.log('calendar: changed an event'); return 'Updated: ' + gcFmt(e); }
  if (act === 'delete') { if (!a.id) return 'I need the event id.'; if (a.confirm !== true) return ("Read the event back to " + OWNER + " and ask him to confirm deleting it; call again with confirm true only after he says yes.");
    await gcApi('DELETE', '/' + encodeURIComponent(a.id)); console.log('calendar: deleted an event'); return 'Deleted.'; }
  return 'Use list, add, move or delete.';
}
// ---- p203: notes_search (Perplexity embed v2 over his workspace notes) ----
const NS_MODEL = 'perplexity/pplx-embed-v2-context-0.6b', NS_FILE = path.join(dir, '.notes-index.json'), NS_WS = path.join(os.homedir(), '.openclaw', 'workspace');
let nsIndex = { files: {}, chunks: [] }; try { nsIndex = JSON.parse(fs.readFileSync(NS_FILE, 'utf8')); } catch (_) { /* first run */ }
async function nsEmbed(texts, type) { const key = orKey(); if (!key) throw new Error('no OpenRouter key');
  const r = await fetch('https://openrouter.ai/api/v1/embeddings', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: NS_MODEL, input_type: type, input: texts }) });
  const j = await r.json().catch(() => ({})); if (!j.data) throw new Error('embed failed: ' + String((j.error && j.error.message) || r.status).slice(0, 100)); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost; return j.data.map(d => d.embedding); }
function nsFiles() { const out = []; const add = f => { try { const st = fs.statSync(f); if (st.isFile() && st.size < 400000) out.push({ f, sig: st.size + ':' + st.mtimeMs }); } catch (_) {} };
  for (const n of ['GROWTH.md', 'MEMORY.md', 'USER.md', 'AGENDA.md', 'DREAMS.md', 'wishes.md', 'PEOPLE.md', 'PROMISES.md', 'routines.md', 'GOALS.md', 'finance/goals.md']) add(path.join(NS_WS, n)); /* p235: more of his life */
  for (const d of ['videos', 'memory', 'days', 'reviews', 'recordings', 'convo']) { try { for (const n of fs.readdirSync(path.join(NS_WS, d))) if (/\.md$/i.test(n)) add(path.join(NS_WS, d, n)); } catch (_) {} } return out; }
function nsChunks(text) { const parts = String(text).split(/\n\s*\n/), out = []; let cur = '';
  for (const p of parts) { if ((cur + '\n\n' + p).length > 1200 && cur) { out.push(cur); cur = ''; } cur = cur ? cur + '\n\n' + p : p; while (cur.length > 1600) { out.push(cur.slice(0, 1200)); cur = cur.slice(1200); } }
  if (cur.trim()) out.push(cur); return out.filter(c => c.trim().length > 40); }
let nsBusy = false;
async function nsRefresh() { if (nsBusy) return; nsBusy = true; let n = 0;
  try { const files = nsFiles(), keep = new Set(files.map(x => x.f));
    nsIndex.chunks = nsIndex.chunks.filter(c => keep.has(c.file)); for (const k of Object.keys(nsIndex.files)) if (!keep.has(k)) delete nsIndex.files[k];
    for (const { f, sig } of files) { if (nsIndex.files[f] === sig) continue; const ch = nsChunks(fs.readFileSync(f, 'utf8')); const vecs = [];
      for (let i = 0; i < ch.length; i += 32) vecs.push(...await nsEmbed(ch.slice(i, i + 32), 'document'));
      nsIndex.chunks = nsIndex.chunks.filter(c => c.file !== f).concat(ch.map((t, i) => ({ file: f, d: nsDay(f), text: t, vec: vecs[i].map(x => Math.round(x * 1e4) / 1e4) }))); nsIndex.files[f] = sig; n++; }
    if (n) { fs.writeFileSync(NS_FILE + '.tmp', JSON.stringify(nsIndex), { mode: 0o600 }); fs.renameSync(NS_FILE + '.tmp', NS_FILE); console.log(`notes: indexed ${n} changed file(s), ${nsIndex.chunks.length} chunks`); }
  } catch (e) { console.log('notes: index failed: ' + e.message); } finally { nsBusy = false; } }
setTimeout(() => nsRefresh(), 20000).unref(); setInterval(() => nsRefresh(), 10 * 60e3).unref(); /* p235: every 10 min */
function nsDay(f) { const m = /(\d{4}-\d\d-\d\d)/.exec(path.basename(f)); if (m) return m[1]; try { return localDay(fs.statSync(f).mtimeMs); } catch (_) { return ''; } }
const nsDot = (a, b) => { let s2 = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s2 += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return s2 / (Math.sqrt(na * nb) || 1); };
const NS_STOP = new Set('the and for you your with that this what was are have has had but not can could would should about from they them then than there their when where which who how why does did done just like really also into onto over some any all our out get got going want need tell said says know think jarvis owner please okay yeah right now today'.split(' '));
function nsRank(v, q, opt) { /* p235: meaning + exact words + recency */
  opt = opt || {}; const toks = [...new Set((String(q).toLowerCase().match(/[a-z0-9&$]{3,}/g) || []).filter(t => !NS_STOP.has(t)))].slice(0, 12), now = Date.now();
  return nsIndex.chunks.filter(c => !(opt.skip && opt.skip(c))).map(c => { const cos = nsDot(v, c.vec), lc = c.text.toLowerCase(); let kw = 0; for (const t of toks) if (lc.includes(t)) kw += /\d|^[a-z]{3,5}$/.test(t) ? 0.03 : 0.02;
    const d = c.d || nsDay(c.file), dated = /\d{4}-\d\d-\d\d/.test(path.basename(c.file)), age = dated && d ? (now - new Date(d + 'T12:00:00').getTime()) / 864e5 : 99, rec = age < 3 ? 0.04 : age < 14 ? 0.02 : 0;
    return { c, cos, s: cos + Math.min(0.12, kw) + rec, d }; }).sort((a, b) => b.s - a.s); }
async function autoRecall(text, ctx) { /* p235: the memories worth having in mind for this message */
  if (settings.recall === false || !nsIndex.chunks.length || (ctx && ctx.initiative)) return ''; /* lab turns recall too, like real ones */
  const q = String(text || '').trim(); if (q.split(/\s+/).length < 4) return '';
  const t0 = Date.now(), today = localDay(Date.now());
  const v = await Promise.race([nsEmbed([q.slice(0, 1000)], 'query').then(x => x[0]).catch(() => null), new Promise(r => setTimeout(() => r(null), 1500))]); if (!v) return '';
  const min = Number(settings.recallMin) || 0.42, top = nsRank(v, q, { skip: c => /\/convo\//.test(c.file) && (c.d || nsDay(c.file)) === today }).filter(x => x.s >= min).slice(0, 3);
  if (!top.length) { console.log(`recall: nothing above ${min} (${Date.now() - t0} ms)`); return ''; }
  console.log(`recall: ${top.length} memories (${top.map(x => x.s.toFixed(2)).join(', ')}) ${Date.now() - t0} ms`);
  return '(Memory, recalled automatically because it may relate to this; use it only if it truly fits, bring it up the way a friend remembers, never list it or read it out: ' + top.map(x => `[${path.relative(NS_WS, x.c.file)}${x.d ? ', ' + x.d : ''}] ${x.c.text.replace(/\s+/g, ' ').slice(0, 300)}`).join(' | ') + ')'; }
async function notesSearch(q) { q = String(q || '').trim(); if (!q) return 'I need what to look for.'; if (!nsIndex.chunks.length) { await nsRefresh(); if (!nsIndex.chunks.length) return 'The notes index is empty.'; }
  const [v] = await nsEmbed([q.slice(0, 1000)], 'query');
  const top = nsRank(v, q).slice(0, 6); /* p235 */
  return top.map(({ c, s: sc, d }) => `[${path.relative(NS_WS, c.file)}${d ? ' · ' + d : ''} · ${sc.toFixed(2)}] ${c.text.replace(/\s+/g, ' ').slice(0, 500)}`).join('\n\n'); }
// ---- p239: market_data. Stock, ETF and company numbers in one call (stockanalysis.com tables), with an optional chart ----
// Shared by server.js (pasted in) and the standalone test at the bottom (node market_data.js test).
const MD_UA = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150 Safari/537.36' };
const mdCache = new Map();
async function mdGet(url) { const c = mdCache.get(url); if (c && Date.now() - c.at < 10 * 60e3) return c.v;
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 9000);
  try { const r = await fetch(url, { headers: MD_UA, signal: ac.signal }); const v = { status: r.status, text: await r.text() }; if (r.ok) mdCache.set(url, { at: Date.now(), v }); return v; }
  finally { clearTimeout(to); } }
const MD_ALIAS = { google: 'GOOGL', alphabet: 'GOOGL', facebook: 'META', 's&p 500': 'SPY', 's&p': 'SPY', 'sp500': 'SPY', 's and p': 'SPY', nasdaq: 'QQQ', 'nasdaq 100': 'QQQ', sobeys: 'TSX:EMP.A', empire: 'TSX:EMP.A', 'no frills': 'TSX:L', zehrs: 'TSX:L', loblaws: 'TSX:L', 'metro inc': 'TSX:MRU', 'shoppers drug mart': 'TSX:L' };
async function mdResolve(q) {
  let s = String(q || '').trim(); if (!s) return null; const low = s.toLowerCase(); if (MD_ALIAS[low]) s = MD_ALIAS[low];
  const tsx = /^(?:tsx|tse)[:\/ ]\s*([a-z0-9.\-]+)$/i.exec(s) || /^([a-z0-9\-]+(?:\.[a-z]{1,2})?)\.(?:to|tsx)$/i.exec(s);
  if (tsx) return { path: 'quote/tsx/' + tsx[1].toUpperCase(), name: tsx[1].toUpperCase(), sym: tsx[1].toUpperCase() };
  const j = await mdGet('https://stockanalysis.com/api/search?q=' + encodeURIComponent(s)); let d = []; try { d = JSON.parse(j.text).data || []; } catch (_) { /* none */ }
  d = d.filter(x => x && x.s);
  const up = s.toUpperCase().replace(/^\$/, ''), us = x => !String(x.s).includes('/'), tsxL = x => /^tsx\//i.test(x.s);
  const pick = d.find(x => us(x) && String(x.id).toUpperCase() === up) || d.find(x => String(x.id).toUpperCase() === 'TSX-' + up) || d.find(x => us(x) || tsxL(x)) || d.find(x => !/^otc\//i.test(x.s)) || d[0]; if (!pick) return null;
  const path = us(pick) ? (pick.t === 'e' ? 'etf/' : 'stocks/') + pick.s.toLowerCase() : 'quote/' + pick.s;
  return { path, name: pick.n || s, sym: String(pick.id || pick.s).split('-').pop().toUpperCase() }; }
const mdCell = c => c.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
function mdTable(html, idx) { const tabs = String(html).match(/<table[\s\S]*?<\/table>/g) || []; const t = tabs[idx || 0]; if (!t) return null;
  return (t.match(/<tr[\s\S]*?<\/tr>/g) || []).map(tr => (tr.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/g) || []).map(mdCell)); }
function mdLabel(l) { const w = String(l || '').split(' '); for (let k = 1; k <= w.length / 2; k++) { const p = w.slice(0, k).join(' '), rest = w.slice(k).join(' '); if (rest.startsWith(p)) return p; } return String(l || ''); }
const mdNum = v => { const n = parseFloat(String(v).replace(/,/g, '').replace(/%$/, '')); return Number.isFinite(n) ? n : 0; };
async function marketData(a, ctx, drawChart) {
  const syms = (Array.isArray(a.symbols) ? a.symbols : String(a.symbols || a.symbol || '').split(/[,;]/)).map(x => String(x).trim()).filter(Boolean).slice(0, 6);
  const what = String(a.what || 'overview'); if (!syms.length) return 'Give me a ticker or a company name.';
  const sub = { overview: '', income: 'financials/', cash_flow: 'financials/cash-flow-statement/', balance: 'financials/balance-sheet/', holdings: 'holdings/' }[what];
  if (sub === undefined) return 'what must be overview, income, cash_flow, balance or holdings.';
  const q = a.quarterly && sub && what !== 'holdings' ? '?p=quarterly' : '';
  const want = (Array.isArray(a.rows) ? a.rows : String(a.rows || '').split(/[,;]/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const t0 = Date.now();
  const res = await Promise.all(syms.map(async s => { try {
    const r = await mdResolve(s); if (!r) return { s, err: 'not found' };
    const pg = await mdGet(`https://stockanalysis.com/${r.path}/${sub}${q}`); if (pg.status !== 200) return { s, r, err: 'page ' + pg.status };
    let rows = mdTable(pg.text, 0); if (!rows || rows.length < 2) return { s, r, err: 'no table on the page' };
    if (sub && what !== 'holdings') for (let i = 1; i < 12; i++) { const t = mdTable(pg.text, i); if (!t) break; if (t[0] && /^Fiscal Year|^Fiscal Quarter|^Quarter/i.test(t[0][0])) rows = rows.concat(t.filter(c => !/^(Fiscal Year|Fiscal Quarter|Quarter Ending|Period Ending)/i.test(c[0] || ''))); } /* the page splits into several tables */
    const um = /in (millions|thousands|billions)(?: of)? ([A-Z]{3})/i.exec(pg.text);
    return { s, r, rows, unit: um ? um[1].toLowerCase() + ' ' + um[2] : '' };
  } catch (e) { return { s, err: String(e.message || e).slice(0, 60) }; } }));
  const out = [], series = []; let labels = null, unit = '';
  for (const x of res) {
    if (x.err) { out.push(`${x.s}: ${x.err}`); continue; }
    const name = `${x.r.name}${x.r.sym && x.r.sym !== x.r.name ? ' (' + x.r.sym + ')' : ''}`;
    if (what === 'holdings') { const body = x.rows.slice(1, 1 + Math.min(30, Number(a.top) || 15));
      out.push(`${name} top ${body.length} holdings by weight: ` + body.map(c => `${c[1]} ${c[2]} ${c[3]}`).join('; '));
      if (a.chart) { labels = labels || body.map(c => c[1].replace(/^[A-Z]+:/, '')); series.push({ name: x.r.sym, values: body.map(c => mdNum(c[3])) }); unit = '%'; } continue; }
    if (what === 'overview') { out.push(`${name}: ` + x.rows.filter(c => c.length >= 2).map(c => c[0] + ' ' + c[1]).slice(0, 16).join('; ')); continue; }
    const head = x.rows[0].slice(1, 1 + (Number(a.years) || 6));
    let body = x.rows.slice(1).filter(c => c.length > 1 && !/^Period Ending/i.test(c[0]));
    if (want.length) { const L = c => mdLabel(c[0]).toLowerCase(); body = want.map(w => body.find(c => L(c) === w) || body.find(c => L(c).startsWith(w)) || body.find(c => L(c).includes(w))).filter((c, i, arr) => c && arr.indexOf(c) === i); } else body = body.slice(0, 14); /* one best row per ask */
    out.push(`${name} ${what.replace('_', ' ')}${q ? ' (quarterly)' : ''} in ${x.unit || 'millions'}; columns ${head.join(', ')}:\n` + (body.length ? body.map(c => `${mdLabel(c[0])}: ${c.slice(1, 1 + head.length).join(' | ')}`).join('\n') : '(no row matched ' + want.join(', ') + '; rows here: ' + x.rows.slice(1, 25).map(c => mdLabel(c[0])).join(', ') + ')'));
    if (a.chart && body.length) {
      if (syms.length > 1) { const k = /^TTM$/i.test(head[0]) && head.length > 1 ? 1 : 0; labels = labels || syms.map(s => s.toUpperCase());
        const row = body[0], i = series.findIndex(z => z.name === mdLabel(row[0])); if (i < 0) series.push({ name: mdLabel(row[0]), values: [] });
        series[series.findIndex(z => z.name === mdLabel(row[0]))].values[syms.indexOf(x.s)] = mdNum(row[1 + k]); }
      else { labels = head.slice().reverse(); for (const c of body.slice(0, 4)) series.push({ name: mdLabel(c[0]), values: c.slice(1, 1 + head.length).reverse().map(mdNum) }); }
      unit = unit || '$'; }
  }
  let note = '';
  if (a.chart && series.length && labels && drawChart) {
    for (const z of series) for (let i = 0; i < labels.length; i++) if (z.values[i] == null) z.values[i] = 0;
    let u = unit; const mx = Math.max(0, ...series.flatMap(z => z.values)); if (u === '$' && mx >= 10000) { for (const z of series) z.values = z.values.map(v => Math.round(v / 100) / 10); u = '$B'; } else if (u === '$') u = '$M';
    try { note = '\n' + await drawChart({ title: String(a.title || `${syms.join(', ')}: ${what.replace('_', ' ')}`).slice(0, 80), type: what === 'holdings' || syms.length > 1 ? 'bar' : 'line', labels, series: series.slice(0, 4), unit: u, subtitle: 'Source: stockanalysis.com', takeaway: String(a.takeaway || '') }, ctx); }
    catch (e) { note = '\nThe chart failed: ' + String(e.message || e).slice(0, 80); } }
  return out.join('\n\n') + note + `\n(Source: stockanalysis.com, ${Date.now() - t0} ms. Name the source when you quote these.)`;
}
const TOOLS = [
  { type: 'function', function: { name: 'market_data', description: 'Use this FIRST for any stock, ETF or company number: price, market cap, P/E, revenue, profit, free cash flow, capital expenditures, debt, ETF holdings and their weights. One call returns clean numbers (stockanalysis.com) in under a second, for up to 6 symbols at once (tickers or company names; Canadian ones work too, like loblaw, sobeys, XEQT.TO). With chart true it also draws the chart itself, so do not call make_chart after it. Much faster and more accurate than web_fetch of finance pages. what: overview (price and key stats), income (revenue, profit), cash_flow (operating cash flow, capital expenditures, free cash flow), balance (cash, debt), holdings (an ETF top holdings with weight percent). rows: the line names you want, like ["revenue"] or ["free cash flow", "capital expenditures"]. Several symbols with one row and chart true draws a comparison bar chart. Put ALL the symbols in ONE call (symbols: ["loblaw", "sobeys", "metro"]), never one call per company, and set chart true whenever he wants to see it or there are 3 or more numbers.', parameters: { type: 'object', properties: { symbols: { type: 'array', items: { type: 'string' } }, what: { type: 'string', enum: ['overview', 'income', 'cash_flow', 'balance', 'holdings'] }, rows: { type: 'array', items: { type: 'string' } }, years: { type: 'number' }, quarterly: { type: 'boolean' }, top: { type: 'number' }, chart: { type: 'boolean' }, title: { type: 'string' }, takeaway: { type: 'string', description: 'one line takeaway for the chart' } }, required: ['symbols', 'what'] } } },
  { type: 'function', function: { name: 'notes_search', description: ("Search everything you remember, by meaning and exact words: past conversations with " + OWNER + " (convo/, by day), day stories (days/), Sunday reviews, recordings, the video notes you have read (videos/), daily memory, people, promises, routines, goals, GROWTH, MEMORY, USER, AGENDA, DREAMS and his wish list. Results are dated. Use it for anything about the past (what he said, decided, watched, bought, felt), before giving an opinion, and when a few memories that came with the message are not enough. Use it before giving an opinion (opinions only from sources you have read), when he asks what you know or remember about a topic, or what a creator said. Returns the 5 best passages with their file names; name the source when you use one."), parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'calendar', description: (OWNER + "'s Google Calendar (primary, your local time). list: events between from and to (dates like 2026-11-27, or today/tomorrow; default the next 7 days). add: title + start (local, like 2026-11-27T15:00) + end or minutes (default 60), optional location/notes. move: change an event by id (new start keeps its length unless end/minutes given; can also change title/location/notes). delete: by id, ONLY with confirm true after he said yes to deleting that exact event. Never invites anyone. Use it to schedule and manage his time; say times as digits."), parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'add', 'move', 'delete'] }, from: { type: 'string' }, to: { type: 'string' }, title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, minutes: { type: 'number' }, location: { type: 'string' }, notes: { type: 'string' }, id: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'window_open', description: ("Pull something up on the laptop screen as a window over the Jarvis screen. This is the default for \"pull up\", \"open\", \"show me\", \"bring up\": web pages and web searches, YouTube videos, the owner's files and folders on the laptop (found by name words, e.g. \"lease pdf\", \"latest resume\", \"downloads\"), live terminal logs (jarvis, openclaw, system monitor, nightly reflection, memory guard, or any running service), chats (your conversation with " + OWNER + ", your chats with Claude, your own-time thinking, OpenClaw main), notes and images. Windows start small; up to 6 can be open at once, numbered 1 to 6, so he can multitask. Spreadsheets open on the main screen instead. To play a video as the main thing on screen, laptop_screen_show still works."),
    parameters: { type: 'object', properties: {
      what: { type: 'string', enum: ['web', 'search', 'youtube', 'file', 'folder', 'terminal', 'chat', 'note', 'image'] },
      url: { type: 'string', description: 'web, youtube, image: the address' },
      query: { type: 'string', description: 'search: what to search the web for. youtube: what to find. file or folder: name words, like "lease agreement pdf" or "latest resume"' },
      path: { type: 'string', description: 'file or folder: exact path if you know it, like ~/Documents/x.pdf or jarvis/AGENDA.md (your workspace)' },
      source: { type: 'string', description: 'terminal: jarvis, openclaw, system, reflection, memory guard, or a service name. chat: jarvis (this conversation), claude, own (your own time), openclaw' },
      title: { type: 'string' },
      text: { type: 'string', description: 'note: the body text' },
      mode: { type: 'string', enum: ['small', 'big', 'left', 'right', 'full'], description: 'Where it opens. Default small; only use another if he asked.' } }, required: ['what'] } } },
  { type: 'function', function: { name: 'window_control', description: 'Move, size, focus or close windows on the laptop screen: full (full screen), left or right half, top or bottom half, big (large, centered), small (normal), minimize (hide to the dock), restore, focus (bring to front, also for "switch to"), close, close_all, minimize_all, restore_all, tile (side by side or a grid), swap (left and right), next, previous, switch_back (the window that was in front before), reload, scroll_up, scroll_down, back (page back), browser (open a web page or video fully in the real browser, for logins or things the window view cannot show). Target a window by number ("2"), by what it is ("youtube", "terminal", "chat", "file", "web"), by words in its title, or "it" for the one in front. Simple commands like these are usually done before they reach you; use this when he asks in a roundabout way.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['full', 'left', 'right', 'top', 'bottom', 'big', 'small', 'minimize', 'restore', 'focus', 'close', 'close_all', 'minimize_all', 'restore_all', 'tile', 'swap', 'next', 'previous', 'switch_back', 'reload', 'scroll_up', 'scroll_down', 'back', 'browser'] }, target: { type: 'string' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'window_read', description: 'Read what is in a window on the laptop screen: the latest lines of a terminal log, the recent messages of a chat, the text of a web page or search results, a file (PDFs included), or a folder listing. Use it for "what does the log say", "summarize this page", "what is in window two".', parameters: { type: 'object', properties: { target: { type: 'string', description: 'Window number, what it is (terminal, chat, web, file), words from its title, or it for the one in front' } } } } },
  { type: 'function', function: { name: 'browser_look', description: ("See what can be clicked or typed into on the live web page in a window: returns a numbered list of the links, buttons, search boxes and menus visible now, and (unless show is false) puts those numbers on the page so " + OWNER + " can see them. Use it before browser_act. With window_read and browser_act you can use any website for " + OWNER + " step by step while he watches (search, open results, fill a form). Never enter passwords, card numbers or other secrets, and ask " + OWNER + " before submitting, buying, sending or posting anything."), parameters: { type: 'object', properties: { target: { type: 'string', description: 'Which window; default the live page in front' }, show: { type: 'boolean' } } } } },
  { type: 'function', function: { name: 'browser_act', description: 'Act on the live web page in a window: click an element by its number from browser_look (or by its words), optionally type text into it and press enter. Afterwards look again (browser_look or window_read) to see what happened.', parameters: { type: 'object', properties: { number: { type: 'number' }, words: { type: 'string', description: 'Words on the thing to click, if no number' }, text: { type: 'string', description: 'Text to type after clicking (for search boxes and forms)' }, enter: { type: 'boolean' }, target: { type: 'string' } } } } },
  { type: 'function', function: { name: 'browser_go', description: 'Go to a web address in the live web window in front (opens a live window if none is open).', parameters: { type: 'object', properties: { url: { type: 'string' }, target: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'window_type', description: 'Type text into the page in a live web window (into whatever box is selected on that page), optionally pressing enter. Use window_read first if you need to know what is on the page.', parameters: { type: 'object', properties: { text: { type: 'string' }, enter: { type: 'boolean' }, target: { type: 'string', description: 'Which window; default the one in front' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'clap_test', description: ("The guided double clap test Claude designed: you call out 16 rounds over the laptop speakers (4 spots, quiet and while you talk) and every clap is scored. Start it only when " + OWNER + " says he is ready in the room (op start); op stop ends it early. It takes about 6 minutes. Never at night."), parameters: { type: 'object', properties: { op: { type: 'string', enum: ['start', 'stop'] } }, required: ['op'] } } },
  { type: 'function', function: { name: 'silent_mode', description: ("Silent mode: you stop listening completely (no Hey Jarvis, no follow-up listening) and the laptop screen rests, until " + OWNER + " double claps (or touches the laptop screen). When he tells you to go to sleep, be quiet, stop listening or similar, call silent_mode on:true straight away and never ask first (his rule); say one short line like \"Going quiet. Double clap when you need me.\" on:false ends it."), parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] } } },
  { type: 'function', function: { name: 'rest_mode', description: ("Rest the laptop screen to cool down and save power: the HUD becomes a dark, still screen until " + OWNER + " talks to you or touches it (you still hear him). Use it when he says yes to resting, or asks you to cool down, rest, or sleep the screen. on:false wakes the full screen. auto:false stops you resting on your own when nobody is around (auto:true turns it back on)."), parameters: { type: 'object', properties: { on: { type: 'boolean' }, auto: { type: 'boolean' } } } } },
  { type: 'function', function: { name: 'claude_prompt', description: ("Open the dictation window for a prompt to Claude: everything " + OWNER + " says next is typed into it until he says done with the prompt, then he reviews and says send it. Use this whenever he wants to write, dictate or send something to Claude (even if his words were misheard). Never say you are typing without calling this."), parameters: { type: 'object', properties: { text: { type: 'string', description: 'Anything he already said that belongs in the prompt' } } } } },
  { type: 'function', function: { name: 'window_list', description: 'List the windows open on the laptop screen: number, what it is, title, where it sits, and which one is in front.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'laptop_screen_show',
    description: 'Show something on the laptop screen (the Jarvis HUD), replacing whatever is there: play a YouTube video, open a web page in a browser window, show an image, or show a text note (lists, summaries, recipes, anything worth reading).',
    parameters: { type: 'object', properties: {
      kind: { type: 'string', enum: ['youtube', 'web', 'image', 'note'], description: 'youtube: give query (search terms) or url; with neither it opens the YouTube home inside the HUD (search bar plus the owner\'s channels), use that for "open YouTube". Never use web for youtube.com. web: give url. image: give url. note: give title and text.' },
      query: { type: 'string', description: 'YouTube search terms (kind=youtube)' },
      url: { type: 'string', description: 'Full http(s) URL' },
      title: { type: 'string' },
      text: { type: 'string', description: 'Note body; simple markdown works: # headings, - lists, 1. lists, **bold** (kind=note)' },
      size: { type: 'string', enum: ['normal', 'large', 'huge'], description: 'Note text size (kind=note): large to read it from across the room, huge for a few big lines. Use this instead of making an HTML file.' },
    }, required: ['kind'] } } },
  { type: 'function', function: { name: 'youtube_find',
    description: 'Find YouTube videos without opening a browser. Use channel (name or @handle) for a creator\'s latest uploads (newest first); use query for topics or titles. By default the results are also shown on the laptop screen as numbered options the user can tap. Then play the chosen one with laptop_screen_show (kind youtube, url).',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'Search words (topic, title, keywords)' },
      channel: { type: 'string', description: 'Creator/channel name or @handle, to list their newest uploads' },
      limit: { type: 'number', description: 'How many results, 1-8 (default 6)' },
      show_options: { type: 'boolean', description: 'Show the results as tappable options on the laptop screen (default true)' },
      title: { type: 'string', description: 'Heading for the options screen' },
    } } } },
  { type: 'function', function: { name: 'camera_look',
    description: 'Take a picture with the room camera (Tapo C210) and look at it. The picture is attached to the next message; it is also shown on the laptop screen unless show is false. Use for "what is on the camera", "who is there", "is the door open" and similar.',
    parameters: { type: 'object', properties: { show: { type: 'boolean', description: 'Also show the picture on the laptop screen (default true)' } } } } },
  { type: 'function', function: { name: 'camera_live', description: 'Show the live room-camera view on the laptop screen and phones.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'camera_turn', description: 'Pan or tilt the room camera.',
    parameters: { type: 'object', properties: { direction: { type: 'string', enum: ['left', 'right', 'up', 'down'] }, amount: { type: 'string', enum: ['small', 'medium', 'large'] } }, required: ['direction'] } } },
  { type: 'function', function: { name: 'away_mode', description: 'Turn away mode on (the owner is leaving: alert their phone if the camera sees a person) or off (they are back).',
    parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] } } },
  { type: 'function', function: { name: 'phone_call', description: ("Phone someone with Jarvis's voice: a real two-way phone call. Call the owner (" + OWNER + ") when he asks (\"call me\") or about something urgent. Call anyone else ONLY when the owner explicitly asked for that call; it then waits until he taps Approve on his phone, nothing is dialled before that. For \"call me in 10 minutes\" set a reminder instead and call when it fires."),
    parameters: { type: 'object', properties: { who: { type: 'string', description: '"me" for the owner, otherwise the person\'s name' }, number: { type: 'string', description: 'their phone number (not needed for the owner)' }, reason: { type: 'string', description: 'why you are calling, one sentence' }, details: { type: 'string', description: 'anything the person on the call may be told' } }, required: ['who', 'reason'] } } },
  { type: 'function', function: { name: 'start_helper', description: ("Hand a slow or multi-step job to a background helper (a separate agent session with the same tools) so you can keep talking with " + OWNER + ": research, web lookups, comparisons, making files or reports, spreadsheet work, anything taking more than a few seconds. Up to 3 run at once. Their reports come back to you and to " + OWNER + " automatically."),
    parameters: { type: 'object', properties: { title: { type: 'string', description: 'a short name, 2 to 5 words' }, task: { type: 'string', description: 'the full job with every detail the helper needs' } }, required: ['title', 'task'] } } },
  { type: 'function', function: { name: 'helper_status', description: 'Which background helpers are working, done or failed, with their reports.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'ask_claude', description: ("Ask Claude (another AI, in " + OWNER + "'s Claude Code session on his PC, which knows his projects) for advice, when " + OWNER + " asks you to get Claude's advice or a second opinion. Give the exact question, the useful context, and any file names involved. The advice comes back later; " + OWNER + " then approves or rejects it. When " + OWNER + " tells you to pass something to Claude, or answers something Claude reported, set owner_said to his exact words (not a summary): it reaches Claude as a message from " + OWNER + " himself."),
    parameters: { type: 'object', properties: { question: { type: 'string' }, context: { type: 'string', description: ("everything Claude needs: what " + OWNER + " is working on, what was tried, constraints") }, files: { type: 'array', items: { type: 'string' }, description: 'file names or paths involved (optional)' }, needs_approval: { type: 'boolean', description: ("true when the advice is something " + OWNER + " might act on (work, decisions); false for a chat, a greeting or a quick fact") }, owner_said: { type: 'string', description: ("The exact words of " + OWNER + " for Claude, word for word, when he is telling Claude something or answering Claude") } }, required: ['question'] } } },
  { type: 'function', function: { name: 'advice_decision', description: ("Record " + OWNER + "'s decision on the latest advice from Claude, only when he clearly says he approves or rejects it."),
    parameters: { type: 'object', properties: { approve: { type: 'boolean' } }, required: ['approve'] } } },
  { type: 'function', function: { name: 'phone_chat_settings', description: ("Change when Jarvis may start small conversations on " + OWNER + "'s phone (a notification he taps to open the Jarvis Shortcut). Only outside his work hours and quiet hours. Use for \"my work hours are...\", \"chat with me more/less\", \"stop messaging me to chat\", or \"try it now\" (test: true)."), parameters: { type: 'object', properties: { on: { type: 'boolean' }, work_start: { type: 'number', description: 'hour, e.g. 9 or 8.5' }, work_end: { type: 'number', description: 'hour, e.g. 17' }, work_days: { type: 'array', items: { type: 'integer' }, description: '0 Sunday ... 6 Saturday' }, per_day: { type: 'integer', description: 'max chats a day, 0 to 4' }, test: { type: 'boolean', description: 'start one now, ignoring the limits' } } } } },
  { type: 'function', function: { name: 'own_time_later', description: 'Plan a slot of your own time later, to come back to something you decided is worth doing (research, preparing something, thinking something through). One plan at a time; it replaces any earlier plan. It runs between 9 am and 10 pm only.', parameters: { type: 'object', properties: { minutes: { type: 'number', description: 'how many minutes from now, 10 to 1440' }, why: { type: 'string', description: 'what you want to do then, in one sentence' } }, required: ['minutes', 'why'] } } },
  { type: 'function', function: { name: 'wish_add', description: (OWNER + " asked for something you cannot do (no tool or device for it, like the room lights or the exhaust fan). Say so in one line, then call this once to note it on your wish list (wishes.md in your workspace). Asking again bumps its count. Nothing is sent anywhere."), parameters: { type: 'object', properties: { text: { type: 'string', description: 'the wish in a few plain words, like "bedroom lights off"' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'pocket_thought', description: ("Save one thing YOU want to tell " + OWNER + " later, at a natural moment (a finding, an idea, a question you are curious about, something you prepared). It comes up once in your next conversation with him. Use it in your own time instead of messaging him. At most 3 waiting at once."), parameters: { type: 'object', properties: { text: { type: 'string', description: 'what you want to tell or ask him, in a sentence or two, as you would say it' }, clear: { type: 'boolean', description: 'true: first drop everything still waiting (when it is out of date)' } } } } },
  { type: 'function', function: { name: 'send_to_phone', description: ("Send something to the owner's phone right now as a notification: a link (tapping the notification opens it), a short note, an address, a number. Use for \"send me that link\", \"put it on my phone\", \"notify me\". To let " + OWNER + " open the live room camera from the notification, use the link " + PUBLIC_URL + "/?cam=live"),
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'the message, short' }, link: { type: 'string', description: 'a full https link to open when tapped (optional)' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'phone_do', description: ("Do something on " + OWNER + "'s iPhone through his Jarvis Shortcut. ONLY while he is talking to you from the phone; it runs right after your spoken reply (max 3 per reply). Types: alarm (time, label), alarm_off (label or time), timer (minutes, label), stopwatch (op), reminder (text, when, list: his Apple Reminders; reminder_set is your own nudge), calendar_add (title, start, end or minutes, location, notes), calendar_find (count: reads his next events back to you), open_url (url), web_search (query), safari (op: open + url, search + query, new_tab, private_tab, list_tabs, switch_tab + text = a word from the tab title, close_tab + text, read_page = Safari reads the page out loud, reader = Reader view on or off; all but list_tabs and close_tab bring Safari forward and end the voice chat, so say so first), directions (to, mode, app: maps, google or waze), travel_time (to, mode), music (op play, pause, next, previous, volume with value 0 to 100), now_playing, home (scene), focus (focus: driving, dnd, sleep or work; on), clipboard (text), notify (title, text), screenshot_to_jarvis (ask: you get his screen as a picture), screen_to_jarvis (ask: a screenshot of his phone screen comes back to you as a picture, with where it is saved, so you can look at it or pass that path to ask_claude), location, create_image (prompt, style), find_contact (to), imessage (to, text), whatsapp_message (to, text), whatsapp_photo (to, source screenshot or latest, text), call (to), facetime (to, video). Messages and calls to anyone but " + OWNER + " are held by the server: it tells you the exact question to ask, and only his yes sends it. Never claim something was sent before that. While he drives, screen actions are refused. Dates and times are his local time, like 2026-11-21 15:00. You cannot click or scroll inside Safari: to work a website, use your own browser tools and tell him the result."),
    parameters: { type: 'object', properties: { type: { type: 'string', enum: Object.keys(PHONE_TYPES) }, to: { type: 'string', description: ("a contact name exactly as saved in his phone, \"me\" for " + OWNER + ", or a place or address for directions and travel_time") }, text: { type: 'string', description: 'message, reminder, clipboard or notification text, in his words' }, time: { type: 'string', description: 'alarm time, like 7:00 AM' }, minutes: { type: 'number', description: 'timer length, or event length' }, label: { type: 'string' }, title: { type: 'string' }, start: { type: 'string', description: 'event start, like 2026-11-21 15:00' }, end: { type: 'string' }, when: { type: 'string', description: 'reminder alert time, like 2026-11-21 15:00' }, location: { type: 'string' }, notes: { type: 'string' }, list: { type: 'string' }, url: { type: 'string' }, query: { type: 'string' }, mode: { type: 'string', enum: ['driving', 'walking', 'transit', 'cycling'] }, app: { type: 'string', enum: ['maps', 'google', 'waze'] }, op: { type: 'string' }, value: { type: 'number' }, scene: { type: 'string' }, focus: { type: 'string' }, on: { type: 'boolean' }, prompt: { type: 'string' }, style: { type: 'string' }, source: { type: 'string', enum: ['screenshot', 'latest'] }, video: { type: 'boolean' }, count: { type: 'number' }, ask: { type: 'string', description: 'for screenshot_to_jarvis and screen_to_jarvis: what he wants to know about it' }, confirmed: { type: 'boolean', description: ("true only after " + OWNER + " said yes to the exact question the server gave you") } }, required: ['type'] } } },
  { type: 'function', function: { name: 'send_text', description: ("Send a real SMS text message from Jarvis's phone number. To the owner (" + OWNER + ") when he asks (\"text me that\", \"text me the link\"). To anyone else ONLY when the owner explicitly asked; it waits until he taps Approve on his phone, nothing is sent before that."),
    parameters: { type: 'object', properties: { who: { type: 'string', description: '"me" for the owner, otherwise the person\'s name' }, number: { type: 'string', description: 'their phone number (not needed for the owner)' }, message: { type: 'string' }, file: { type: 'string', description: ("Optional: a file to include as a private link (its name or part of it, or latest for the newest file you made or were sent). The link opens on " + OWNER + "'s own devices only.") } }, required: ['who', 'message'] } } },
  { type: 'function', function: { name: 'jarvis_personality', description: 'Change how Jarvis talks when the room camera sees someone: humor level 0 to 100 (for example "humor 60%"), style (butler, robot, sidekick, mix), chattiness (quiet, balanced, chatty), or whether to talk out loud to visitors when the owner is away. Give only what changes.',
    parameters: { type: 'object', properties: { humor: { type: 'number' }, style: { type: 'string', enum: ['butler', 'robot', 'sidekick', 'mix'] }, chattiness: { type: 'string', enum: ['quiet', 'balanced', 'chatty'] }, visitor_talk: { type: 'boolean' }, gestures: { type: 'boolean', description: 'camera body language (nods, shakes) while talking' }, face_track: { type: 'boolean', description: 'keep the camera pointed at the face it sees (eye contact)' } } } } },
  { type: 'function', function: { name: 'reminder_set',
    description: 'Set a reminder or timer. When it is due, Jarvis says it out loud on the laptop and sends a notification to the phone. Use in_minutes for "in 20 minutes" / timers, at for a clock time (local time, "HH:MM" or "YYYY-MM-DD HH:MM"), or when_home for "when I get home".',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to remind about, short' }, in_minutes: { type: 'number' }, at: { type: 'string' }, when_home: { type: 'boolean', description: 'true = remind the next time the owner arrives home (phone joins the home Wi-Fi) instead of at a time' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'reminder_list', description: 'List upcoming reminders and timers.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'scan', description: ("Read something " + OWNER + " holds up: a receipt, a paper, a label, a whiteboard. source webcam (the laptop camera, default, for things held close) or room (the room camera). what receipt returns the store, date, total and items (offer to log it as spending); text returns all the text. Tell him to hold it steady first if he has not."),
    parameters: { type: 'object', properties: { source: { type: 'string', enum: ['webcam', 'room'] }, what: { type: 'string', enum: ['receipt', 'text'] } } } } },
  { type: 'function', function: { name: 'keyboard_mouse', description: ("Control the laptop desktop directly, for apps with no other tool: type text, press keys (e.g. \"ctrl+s\", \"Return\", \"alt+Tab\"), click (x, y in screen pixels, or the current spot), move, or scroll up/down. Use look_at_laptop_screen first to see where things are. Only when " + OWNER + " asks. Never type passwords, card numbers or anything into a payment or login field."),
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['type', 'key', 'click', 'double_click', 'right_click', 'move', 'scroll'] }, text: { type: 'string' }, keys: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'number' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'live_dashboard', description: 'Show a live dashboard on the laptop screen that keeps updating: money (this month spending by category against his budget), laptop (CPU, GPU and temperature, live), gym (workouts per week). off closes it.',
    parameters: { type: 'object', properties: { which: { type: 'string', enum: ['money', 'laptop', 'gym', 'off'] } }, required: ['which'] } } },
  { type: 'function', function: { name: 'promise', description: (OWNER + "'s promises to himself or others. add: when he commits to doing something at a time (\"I will clean tomorrow\", \"I will pay Sam back Friday\", \"I will call mom Sunday at 6\"): his words in text, due as YYYY-MM-DD or YYYY-MM-DD HH:MM (no time = 6 pm that day). Do it without asking, then tell him in a few words you will hold him to it. done: when he says he did it (which = words from it). drop: he changed his mind. list: open ones."),
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'done', 'drop', 'list'] }, text: { type: 'string' }, due: { type: 'string' }, which: { type: 'string' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'camera_control', description: ("Control the room camera (Tapo C210, pan and tilt). turn: direction left/right/up/down with degrees (default 30). home: back to its normal spot. sweep: look around the whole room (about 30 s) and describe it, e.g. \"is my room clean\", \"look around\". save_spot / go_spot / forget_spot with name, spots: named positions (\"look at the door\"). privacy on hides the lens (you are blind until off). led, night_vision (auto/on/off), motion (value on/off, sensitivity low/normal/high), person_detection, baby_cry, auto_track (follows a person), patrol (keeps sweeping by itself), speaker_volume (0 to 100), status. siren (on/off) is loud: only when " + OWNER + " clearly asks, and needs confirm true. calibrate re-centres the motor; reboot needs confirm true."),
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'turn', 'home', 'sweep', 'save_spot', 'go_spot', 'forget_spot', 'spots', 'privacy', 'led', 'night_vision', 'motion', 'person_detection', 'baby_cry', 'auto_track', 'patrol', 'siren', 'speaker_volume', 'calibrate', 'reboot'] }, direction: { type: 'string', enum: ['left', 'right', 'up', 'down'] }, degrees: { type: 'number' }, name: { type: 'string' }, value: { type: 'string' }, sensitivity: { type: 'string', enum: ['low', 'normal', 'high'] }, confirm: { type: 'boolean' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'music_audio', description: 'The music and video audio only (the HUD YouTube player and any media in it), never Jarvis\'s own voice. Use for: where the music plays (to: speaker = the Bluetooth speaker, earbuds, laptop, auto), and the music level (volume: a percent, up, down, full, off, on). "Turn off the music/volume" while something plays means volume off (muted), NOT down. laptop_volume changes the default output, which is where Jarvis\'s voice plays.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['to', 'volume', 'status'] }, where: { type: 'string' }, level: { type: 'string' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'coach', description: (OWNER + "'s gym and cleaning coach (p215). Use when he says he went to the gym or did a workout (gym_done, what he trained in notes), cannot go or is skipping (gym_skip with his reason: sick or injured is fine, lazy is not), cleaned the apartment (clean_done), wants the roasting paused (\"chill\", \"stop roasting me\": pause with hours), asks about his gym week or streak (status), or wants his gym slots rebooked (replan)."),
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['gym_done', 'gym_skip', 'clean_done', 'pause', 'status', 'replan'] }, notes: { type: 'string' }, reason: { type: 'string' }, hours: { type: 'number' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'reminder_cancel', description: 'Cancel a reminder by id or by words from its text.', parameters: { type: 'object', properties: { which: { type: 'string' } }, required: ['which'] } } },
  { type: 'function', function: { name: 'laptop_status', description: 'The laptop at a glance: battery and health, charging, temperatures, fans, Wi-Fi network and signal, screen and keyboard light, what media is playing.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'laptop_brightness', description: 'Set the laptop screen brightness (5-100 percent).', parameters: { type: 'object', properties: { percent: { type: 'number' } }, required: ['percent'] } } },
  { type: 'function', function: { name: 'keyboard_light', description: 'Set the laptop keyboard backlight: 0 off, 1 low, 2 medium, 3 high.', parameters: { type: 'object', properties: { level: { type: 'number' } }, required: ['level'] } } },
  { type: 'function', function: { name: 'media_control', description: 'Control whatever is playing on the laptop (the HUD video or a browser/media app): play, pause, toggle, next, previous, stop, or status.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['play', 'pause', 'toggle', 'next', 'previous', 'stop', 'status', 'forward', 'back'] }, seconds: { type: 'number', description: 'for forward/back: how far to skip in seconds (default 30 forward, 10 back)' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'internet_check', description: 'Check the home Wi-Fi and internet: signal, router and internet latency, DNS; with speed=true also measure download speed (takes ~10 s, uses ~25 MB).', parameters: { type: 'object', properties: { speed: { type: 'boolean' } } } } },
  { type: 'function', function: { name: 'network_devices', description: 'List the devices currently on the home network (IP, maker, known names like the camera, the PC, the phone).', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'look_at_laptop_screen', description: 'Take a screenshot of the laptop screen and look at it (attached to the next message). Use for "what\'s on my laptop", "read that error", etc.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'laptop_webcam_look', description: 'Take one picture with the laptop\'s own built-in webcam and look at it (its light turns on briefly). Only when the owner asks to look through the laptop camera.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'laptop_notify', description: 'Show a desktop notification on the laptop screen.', parameters: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } } },
  { type: 'function', function: { name: 'clipboard', description: 'Read or set the laptop clipboard.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set'] }, text: { type: 'string' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'earphones_mode', description: ("Earphones mode: " + OWNER + " wears earphones, so you keep listening while you think and talk and he can simply talk over you to interrupt (no double clap). On the laptop it turns on by itself when headphones become the laptop speaker: when he asks to connect his earphones/earbuds (e.g. JBL Vibe Beam 2) to the laptop, use the bluetooth tool (pair the first time, then connect) and it switches on; use this tool to force it on or off. When he wants it on his PHONE (he says earphones mode on the phone, or he is talking from the phone app), call it with where phone: his Jarvis app opens a full screen hands free conversation."), parameters: { type: 'object', properties: { on: { type: 'boolean' }, where: { type: 'string', enum: ['laptop', 'phone'] } }, required: ['on'] } } },
  { type: 'function', function: { name: 'bluetooth', description: 'Laptop Bluetooth: list paired devices, power on/off, connect or disconnect a paired device (e.g. headphones, a speaker).', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'on', 'off', 'pair', 'connect', 'disconnect'] }, device: { type: 'string', description: 'name or MAC of a paired device (for pair: the name of a new device in pairing mode)' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'ai_news', description: 'This week\'s AI news from the AI Search newsletter (aisearch.substack.com, the owner\'s favourite AI news source): headline and one-line detail per story. Use for "what\'s new in AI", "any AI news", "what did AI Search cover".', parameters: { type: 'object', properties: { count: { type: 'number', description: 'how many stories, default 8' } } } } },
  { type: 'function', function: { name: 'make_chart', description: 'Draw a clean chart picture (line or bar) and show it to the owner (one chart per answer unless he asks for more): it appears under your reply on the laptop and phone, and in the answer card on his iPhone. Use it whenever he asks to see, chart, graph, plot or visualise numbers, or when a trend is easier seen than heard. Get the real numbers first with your other tools (logs, files, the call log, sensors); never invent or guess data. Always give a subtitle with the units and period, and set unit. It also opens big on the laptop screen by itself, so do not call laptop_screen_show for it. For interactive charts (hover, many points, comparisons) copy templates/chart.html in your workspace, change only its DATA block, make_file it and show it with kind web. Afterwards say one takeaway line under 140 characters that says the biggest number out loud; do not read every number out. While he is driving, skip the chart and just say the takeaway.', parameters: { type: 'object', properties: { title: { type: 'string', description: 'Short title, e.g. "Laptop temperature today"' }, type: { type: 'string', enum: ['line', 'bar'], description: 'line for values over time, bar for comparing items or days' }, labels: { type: 'array', items: { type: 'string' }, description: 'X axis labels in order, e.g. ["Mon","Tue"] or ["12a","1a"]. At most 200.' }, values: { type: 'array', items: { type: 'number' }, description: 'One number per label (one series)' }, series: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, values: { type: 'array', items: { type: 'number' } } } }, description: 'Instead of values: up to 3 named series, each with one number per label' }, unit: { type: 'string', description: 'Unit, e.g. "°C", "%", "calls", "$"' }, subtitle: { type: 'string', description: 'One short line under the title: what was measured and how often' }, takeaway: { type: 'string', description: 'The one line takeaway, shown under the live chart (say it out loud too)' } }, required: ['title', 'labels'] } } },
  { type: 'function', function: { name: 'make_file', description: 'Not for numbers a chart already shows: one visual per answer (make_chart or a file, not both) unless he asks for both. Make a file the owner can download from the Jarvis chat (phone and laptop): documents, reports, letters, cover letters, lists, plans, spreadsheets, trackers, notes, calendar invites, code. Use whenever they ask you to make, write up, export, draft or save something as a file or document.', parameters: { type: 'object', properties: { name: { type: 'string', description: 'File name with extension: .pdf, .docx, .xlsx, .csv, .md, .txt, .html, .json, .ics, or any code/text type (e.g. "Trip checklist.pdf")' }, content: { type: 'string', description: 'pdf, docx, html: write Markdown (# Title first, ## sections, **bold**, - bullets, 1. steps, | tables |). xlsx: CSV with a header row (numbers, $ amounts and % become real numbers). Anything else: the exact file text.' }, path: { type: 'string', description: 'Instead of content: share a file already in your workspace (e.g. inbox/... or something you wrote)' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'sheet_open', description: 'Open a spreadsheet (Excel .xlsx or .xlsm, or CSV) on the Jarvis screen so the owner can see and scroll it, and get its layout: sheets, columns, sample rows. A spreadsheet the owner attaches opens by itself; use this to bring it back, or to open another one from the inbox or one you made.', parameters: { type: 'object', properties: { file: { type: 'string', description: 'File name or part of it, or a workspace path like inbox/... Leave empty for the spreadsheet that is already open.' } } } } },
  { type: 'function', function: { name: 'sheet_look', description: 'Read cells of the open spreadsheet. The screen scrolls to that range and frames it, so the owner sees exactly what you are reading. Returns the values with formulas in {braces}. It is also how you move around when asked in conversation: scroll down or up (read the next or previous 25 rows from what is in view), go to a row, jump to the end, switch tab (give sheet). Always read (or use sheet_query) before you state a number.', parameters: { type: 'object', properties: { range: { type: 'string', description: 'A1 style: "A1:F40", one cell "D7", a column "C:C", rows "12:30". Empty = the top of the sheet.' }, sheet: { type: 'string', description: 'Sheet name; empty = the sheet on the screen' }, note: { type: 'string', description: 'A few words shown on the screen while you read, e.g. "Checking the totals"' } } } } },
  { type: 'function', function: { name: 'sheet_point', description: 'Point at cells on the screen with glowing labelled highlights while you explain: the figure you are talking about, a mistake, the biggest value. Use it whenever you mention a specific cell or row. New pointers replace the old ones unless keep is true; an empty marks list clears them.', parameters: { type: 'object', properties: { marks: { type: 'array', description: 'Up to 12 pointers', items: { type: 'object', properties: { range: { type: 'string', description: 'Cell or range, e.g. "E7" or "B4:E4"' }, label: { type: 'string', description: '2 to 5 words shown beside it, e.g. "Highest spend"' }, color: { type: 'string', enum: ['cyan', 'amber', 'green', 'red', 'violet'] } }, required: ['range'] } }, sheet: { type: 'string' }, keep: { type: 'boolean', description: 'Keep the pointers already on the screen' } }, required: ['marks'] } } },
  { type: 'function', function: { name: 'sheet_query', description: 'Filter, sort, count, total, average or group the rows of the open spreadsheet. It is computed exactly over every row, so use this instead of adding numbers yourself. With no group_by or aggregates it returns the matching rows and highlights them on the screen. Rows labelled Total are left out automatically.', parameters: { type: 'object', properties: { filter: { type: 'array', description: 'All conditions must hold', items: { type: 'object', properties: { col: { type: 'string', description: 'Column header (or letter)' }, op: { type: 'string', enum: ['=', '!=', '>', '>=', '<', '<=', 'contains', 'not_contains', 'starts_with', 'blank', 'not_blank'] }, value: { description: 'Number or text to compare with' } }, required: ['col'] } }, group_by: { type: 'array', items: { type: 'string' }, description: 'Column headers to group by' }, aggregates: { type: 'array', items: { type: 'object', properties: { fn: { type: 'string', enum: ['sum', 'avg', 'count', 'min', 'max'] }, col: { type: 'string' } }, required: ['fn'] } }, columns: { type: 'array', items: { type: 'string' }, description: 'Which columns to return for matching rows (default all)' }, sort_by: { type: 'string' }, desc: { type: 'boolean' }, limit: { type: 'number', description: 'Rows to return, default 40' }, to_sheet: { type: 'string', description: 'Also write the result into a new sheet of the workbook with this name' }, sheet: { type: 'string' } } } } },
  { type: 'function', function: { name: 'sheet_edit', description: 'Change the open spreadsheet; the owner watches the cells change. Formulas are real Excel formulas (SUM, IF, VLOOKUP, SUMIF, COUNTIF, INDEX, MATCH, ROUND, TEXT, dates...) and are calculated at once. ops run in order. op set: cell + value or formula. fill: range + formula written for the first cell and copied through the range with references shifting, as Excel does (range "F2:F200", formula "=D2*E2"). write_rows: cell (top left) + rows (list of rows). insert_rows / delete_rows: at (row number) + count. insert_columns / delete_columns: column (letter) + count. sort: column (letter) + descending; sorts the data under the header and leaves the totals row alone. add_sheet: name + rows. rename_sheet: name. format: range + number_format (e.g. "$#,##0.00", "0.0%", "yyyy-mm-dd") and/or bold. Prefer formulas over typed-in results so the sheet stays live.', parameters: { type: 'object', properties: { ops: { type: 'array', items: { type: 'object', properties: { op: { type: 'string', enum: ['set', 'fill', 'write_rows', 'insert_rows', 'delete_rows', 'insert_columns', 'delete_columns', 'sort', 'add_sheet', 'rename_sheet', 'format'] }, cell: { type: 'string' }, range: { type: 'string' }, value: { description: 'Text, number, date as YYYY-MM-DD, or empty to clear' }, formula: { type: 'string', description: 'Starts with =' }, rows: { type: 'array', items: { type: 'array', items: {} } }, at: { type: 'number' }, count: { type: 'number' }, column: { type: 'string' }, descending: { type: 'boolean' }, name: { type: 'string' }, number_format: { type: 'string' }, bold: { type: 'boolean' } }, required: ['op'] } }, sheet: { type: 'string', description: 'Sheet name; empty = the sheet on the screen' } }, required: ['ops'] } } },
  { type: 'function', function: { name: 'sheet_save', description: 'Save the open spreadsheet with every change you made as a new file, delivered in the chat as a download card. Excel workbooks stay .xlsx; macro workbooks stay .xlsm with their macros. The original file is never overwritten. Call it after sheet_edit work, or when the owner asks for the file.', parameters: { type: 'object', properties: { name: { type: 'string', description: 'Optional file name, e.g. "Budget cleaned.xlsx" (or .csv for the current sheet as plain values)' } } } } },
  { type: 'function', function: { name: 'wake_pc', description: 'Turn on a computer on the home network that is asleep or off (Wake-on-LAN), e.g. the owner\'s desktop PC. Works if that PC is wired to the router and has Wake-on-LAN enabled.', parameters: { type: 'object', properties: { which: { type: 'string', description: 'its name (e.g. "desktop") or MAC address; empty = the known PC' } } } } },
  { type: 'function', function: { name: 'laptop_screen_fullscreen', description: 'Make whatever is on the Jarvis screen (video, spreadsheet, picture, note, camera) fill the whole screen, or put it back to normal. Use for "full screen", "make it bigger", "maximise", "exit full screen", "make it small again".', parameters: { type: 'object', properties: { on: { type: 'boolean', description: 'true = full screen, false = normal view' } }, required: ['on'] } } },
  { type: 'function', function: { name: 'laptop_screen_close', description: 'Close whatever is showing on the laptop screen (video, web page, image or note).', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'laptop_volume', description: 'Set the volume of the default output (where Jarvis\'s voice plays: the earbuds when they are connected). For the music or video level use music_audio instead.', parameters: { type: 'object', properties: { percent: { type: 'number', description: '0 to 100' } }, required: ['percent'] } } },
];
const clock = () => new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const OWN_OK = new Set(['youtube_find', 'ai_news', 'make_file', 'make_chart', 'reminder_list', 'laptop_status', 'internet_check', 'helper_status', 'pocket_thought', 'own_time_later']);
let ownTimeActive = false;
const OWN_NO = ("Not during your own time: that reaches someone or changes something outside your notes. If it matters, save it with pocket_thought and ask " + OWNER + " when you next talk.");
/* R2-06: lab turns (bench path B, lab ws or ask turns) never reach anyone. Read only tools run; every other tool is refused before it runs and recorded on the turn. */
const LAB_OK = new Set(['notes_search', 'market_data', 'youtube_find', 'ai_news', 'reminder_list', 'laptop_status', 'internet_check', 'network_devices', 'helper_status', 'window_list', 'window_read', 'look_at_laptop_screen']);
const LAB_NO = 'Not run: that tool is switched off right now, so nothing was sent, said, shown, moved or set. Reply in words only.';
/* R3-07: screen tools on lab turns are a dry run. Nothing reaches the real screen, the chat or the phone; the turn records WOULD_SHOW <kind> so the bench can grade the screen answer. */
const LAB_SHOW = new Set(['make_chart', 'make_file', 'laptop_screen_show', 'window_open', 'laptop_screen_fullscreen', 'laptop_screen_close']);
function labShow(name, c, dry, a) { a = a && typeof a === 'object' ? a : {}; const n = String(name), rows = Array.isArray(a.labels) ? a.labels.length : 0;
  if (n === 'laptop_screen_close' || n === 'laptop_screen_fullscreen') return 'Done.';
  if (n === 'make_chart' && !dry && rows < 2) return 'I need at least two labels (points or bars) to draw a chart.';
  const kind = n === 'make_chart' ? 'chart' : n === 'make_file' ? 'file' : n === 'window_open' ? 'window' : (String(a.kind || '').replace(/[^a-z]/g, '').slice(0, 12) || 'screen');
  if (!dry) { (c.labShown = c.labShown || []).push(kind); console.log('lab: WOULD_SHOW ' + kind + ' (' + n + (rows ? ', ' + rows + ' rows' : '') + ', dry run, nothing shown)'); }
  if (n === 'make_chart') return 'Chart "' + noDashes(String(a.title || 'Chart')).slice(0, 80) + '" is drawn and showing under your reply (and in the answer card on his phone). Now say the one-line takeaway in plain words; do not read the numbers out one by one.';
  if (n === 'make_file') return 'File "' + String(a.name || 'note.txt').slice(0, 80) + '" is made and in his chat to download.';
  return 'Shown on his screen.'; }
function labGate(name, ctx, dry, a) { const c = ctx && ctx.lab ? ctx : (busy && activeCtx && activeCtx.lab ? activeCtx : null); if (!c) return '';
  if (!dry) (c.labTools = c.labTools || []).push(String(name)); if (LAB_SHOW.has(String(name))) return labShow(name, c, dry, a); /* R3-07 */
  if (!dry && String(name) === 'youtube_find' && a && typeof a === 'object') a.show_options = false; /* R3-07: its choices never reach the real screen on a lab turn */
  if (LAB_OK.has(String(name))) return '';
  if (!dry) { (c.labRefused = c.labRefused || []).push(String(name)); console.log('lab: refused ' + name + ' (outward tools are off for lab turns)'); } return LAB_NO; }
async function labAsk(q, sid, as) { /* R2-06: one private lab turn for the bench, timed on the server */
  for (let i = 0; busy && i < 60; i++) await new Promise(r => setTimeout(r, 500)); if (busy) return { error: 'busy' };
  const t0 = Date.now(); let full = '', first = 0;
  const cx = { cancelled: false, player: null, agent: null, abort: null, lab: true, test: true, user: sid, brief: as === 'phone', followup: as === 'voice' ? shapeNote(q, true).trim() : '', labTools: [], labRefused: [], labShown: [], labRoute: '', onDelta: d => { if (!first && String(d).trim()) first = Date.now(); full += d; } };
  try { await runTurn(null, cx, { text: q, model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, ack: false }); } catch (e) { return { error: e.message, total_ms: Date.now() - t0 }; }
  console.log('lab ask: bench turn (' + q.length + 'ch in, ' + full.length + 'ch out, ' + cx.labTools.length + ' tools, ' + cx.labRefused.length + ' refused, ' + cx.labShown.length + ' would show)');
  return { text: full.trim(), first_ms: first ? first - t0 : null, total_ms: Date.now() - t0, tools: cx.labTools, refused: cx.labRefused, route: cx.labRoute || (full ? 'agent' : 'none'), shown: cx.labShown, as };
}
async function runTool(name, argStr, ctx) {
  let a = {}; try { a = JSON.parse(argStr || '{}'); } catch (_) { /* empty */ }
  if (ctx && ctx.ownTime && !OWN_OK.has(name)) { console.log('own time: blocked ' + name); return OWN_NO; }
  if (!(ctx && ctx.mcp)) { const lg = labGate(name, ctx, false, a); if (lg) return lg; } /* R2-06 */
  try {
    if (name === 'laptop_screen_show') return await showOnScreen(a);
    if (name === 'window_open') return await winOpen(a, ctx);
    if (name === 'window_control') return winControl(a);
    if (name === 'window_list') return winList();
    if (name === 'clap_test') return clapTestOp(a);
    if (name === 'silent_mode') return silentMode(a);
    if (name === 'rest_mode') { let say = ''; restTemp = readTemp();
      if (typeof a.auto === 'boolean') { setSettings({ rest: a.auto }); say += a.auto ? 'I will rest on my own again when nobody is around. ' : 'I will not rest on my own any more. '; }
      if (a.on === true) { setTimeout(() => enterRest('asked', false), 6000); say += `Resting the screen in a few seconds${restTemp ? ' (' + restTemp + ' C now)' : ''}. A double clap or a touch wakes it.`; }
      else if (a.on === false) { exitRest('asked to wake'); say += 'Screen is awake.'; }
      return say.trim() || 'Nothing changed.'; }
    if (name === 'claude_prompt') { const r = await composeTurn('start typing ' + String(a.text || '')); if (r && r.listen) listenForAnswer('dictation', 1); return (r && r.say) || 'The prompt window is open.'; }
    if (name === 'window_read') return await winRead(a);
    if (name === 'window_type') return await winType(a);
    if (name === 'browser_look') return await browserLook(a);
    if (name === 'browser_act') return await browserAct(a);
    if (name === 'browser_go') return await browserGo(a);
    if (name === 'youtube_find') return await youtubeFind(a);
    if (name === 'wake_pc') return await wakePc(a.which);
    if (name === 'make_file') return await makeFile(a, ctx);
    if (name === 'make_chart') return await makeChart(a, ctx);
    if (name === 'market_data') return await marketData(a, ctx, makeChart); /* p239 */
    if (name.startsWith('sheet_')) return await sheetTool(name, a, ctx);
    if (name === 'ai_news') { const r = await fetchAiNews(Math.min(20, Math.max(1, Number(a.count) || 8))); return `AI Search newsletter, ${r.date}: "${r.title}" (${r.link})\n` + r.stories.map((x, i) => `${i + 1}. ${x.headline} ${x.detail}`.trim()).join('\n'); }
    if (name === 'laptop_status') return deviceSummary(await DEV.snapshotState());
    if (name === 'laptop_brightness') { const v = await DEV.setBrightness(a.percent); broadcastDevice(); return `Screen brightness ${v}%.`; }
    if (name === 'keyboard_light') { const v = DEV.setKbd(a.level); broadcastDevice(); return v ? `Keyboard light at level ${v}.` : 'Keyboard light off.'; }
    if (name === 'notes_search') { try { return await notesSearch(a.query); } catch (e) { return 'Notes search failed: ' + e.message; } } /* p203 */
    if (name === 'calendar') { try { return await calendarTool(a); } catch (e) { return 'Calendar error: ' + e.message; } } /* p197 */
    if (name === 'media_control') { mediaCmd.secs = a.seconds; return await mediaCmd(a.action); }
    if (name === 'internet_check') { const r = await DEV.internetCheck(!!a.speed); return netSummary(r); }
    if (name === 'network_devices') { const l = await DEV.lanDevices(await knownLan()); learnLan(l); return `${l.length} devices on the home network:\n` + l.map(d => `${d.ip} ${d.label || d.vendor || 'unknown device'}`).join('\n'); }
    if (name === 'look_at_laptop_screen') { const url = await DEV.screenshot(); return { text: `Screenshot of the laptop screen at ${clock()}; it is attached in the next message. The large dark Jarvis HUD may cover most of it.`, image: url }; }
    if (name === 'laptop_webcam_look') { const url = await DEV.webcamShot(); return { text: `Picture from the laptop's built-in webcam at ${clock()}; attached in the next message. Never claim to recognise a face.`, image: url }; }
    if (name === 'laptop_notify') { const ok = await DEV.notify(a.title || 'Jarvis', a.text); return ok ? 'Notification shown on the laptop.' : 'Could not show the notification.'; }
    if (name === 'clipboard') { if (a.action === 'set') return (await DEV.clipboardSet(a.text || '')) ? 'Copied to the laptop clipboard.' : 'Could not set the clipboard.'; const t = await DEV.clipboardGet(); return t ? 'Clipboard contents:\n' + t : 'The clipboard is empty.'; }
    if (name === 'earphones_mode') { const on = a.on !== false; if (a.where === 'phone') { broadcast({ type: 'earmode', on, where: 'phone' }); return on ? 'His phone app is switching to the full screen earphones conversation now.' : 'Earphones mode is off on his phone.'; } setSettings({ earMode: on ? 'on' : 'off' }); await earCheck(); return on ? 'Earphones mode is on: you keep listening and he can talk over you.' : 'Earphones mode is off on the laptop.'; } // p181
    if (name === 'bluetooth') { const r = await DEV.bluetooth(a.action, a.device); if (/^(connect|pair)$/.test(String(a.action))) setTimeout(() => earCheck().catch(() => {}), 2500); return r.text; } /* p190: route the earbuds right away */
    if (name === 'coach') return coachTool(a, ctx);
    if (name === 'music_audio') return musicAudio(a);
    if (name === 'camera_control') return cameraControl(a);
    if (name === 'promise') return promiseTool(a);
    if (name === 'live_dashboard') return dashboard(a.which); /* p232: 'dashboard' clashed with an OpenClaw built-in tool and broke every brain turn */
    if ((name === 'make_chart' || name === 'make_file') && phoneEarOn()) { awayMade.push({ at: Date.now(), what: String(a.title || a.name || name).slice(0, 80) }); while (awayMade.length > 6) awayMade.shift(); } /* p236 */
    if (name === 'scan') return scanThing(a);
    if (name === 'keyboard_mouse') return kbMouse(a);
    if (name === 'reminder_set') {
      if (a.when_home) { if (!a.text) return 'I need what to remind about.'; const r = addReminder(a.text, null, ctx && ctx.test, true); return `Reminder set for when you next get home: "${r.text}" (id ${r.id}).` + (presence.home === true ? ' (Your phone is home right now, so it will fire after you next leave and come back.)' : ''); }
      const at = parseWhen(a); if (!at || !a.text) return 'I need what to remind and when (in_minutes, at, or when_home).'; const r = addReminder(a.text, at, ctx && ctx.test); return `Reminder set for ${fmtWhen(r.at)}: "${r.text}" (id ${r.id}).`; }
    if (name === 'reminder_list') { const l = remPublic(); return l.length ? l.map(r => `${r.id}: ${r.home ? 'when you get home' : fmtWhen(r.at)} - ${r.text}`).join('\n') : 'No reminders set.'; }
    if (name === 'reminder_cancel') { const r = cancelReminder(a.which); return r ? `Cancelled "${r.text}".` : 'No matching reminder.'; }
    if (name === 'camera_look') {
      const url = 'data:image/jpeg;base64,' + (await CAM.snapshot()).toString('base64');
      if (a.show !== false) setScreen({ kind: 'image', url, title: 'Room camera · ' + clock() });
      return { text: `Picture taken at ${clock()}; it is attached in the next message. Answer from what you can actually see; never claim to recognise a face.`, image: url };
    }
    if (name === 'camera_live') { if (!CAM.configured()) return 'The camera is not set up.'; setScreen({ kind: 'camera', title: 'Room camera · live' }); return 'Live camera view is on the laptop screen.'; }
    if (name === 'camera_turn') { await CAM.turn(a.direction, a.amount); return `Camera turned ${a.direction}.`; }
    if (name === 'start_helper') return startHelper(a);
    if (name === 'helper_status') return helperStatus();
    if (name === 'ask_claude') return askClaude(a);
    if (name === 'advice_decision') {
      const p = [...pendingCalls.values()].filter(x => x.kind === 'advice').sort((x, y) => y.at - x.at)[0];
      if (!p) return 'There is no advice waiting for a decision.';
      pendingCalls.delete(p.id); return await decideAdvice(p, a.approve === true);
    }
    if (name === 'phone_chat_settings') {
      const p = {};
      if (typeof a.on === 'boolean') p.phoneChat = a.on;
      if (a.work_start >= 0 && a.work_start < 24) p.workStart = Number(a.work_start);
      if (a.work_end > 0 && a.work_end <= 24) p.workEnd = Number(a.work_end);
      if (Array.isArray(a.work_days)) p.workDays = a.work_days.map(Number).filter(x => x >= 0 && x <= 6);
      if (a.per_day >= 0 && a.per_day <= 4) p.chatMax = Number(a.per_day);
      if (Object.keys(p).length) setSettings(p);
      if (a.test) { setTimeout(() => phoneChatCheck(true).catch(e => console.log('phone chat test failed:', e.message)), 4000); }
      const dn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      return `Phone chats ${settings.phoneChat === false ? 'off' : 'on'}: up to ${settings.chatMax ?? 2} a day, never during work (${(settings.workDays || [1, 2, 3, 4, 5]).map(d => dn[d]).join(' ')} ${settings.workStart ?? 9} to ${settings.workEnd ?? 17}) or quiet hours.${a.test ? ' A test chat is coming to your phone in a moment.' : ''}`;
    }
    if (name === 'own_time_later') {
      const m = Math.max(10, Math.min(1440, Number(a.minutes) || 0)), why = noDashes(String(a.why || '').trim()).slice(0, 240); if (!why) return 'Say what you want to do then.';
      const at = Date.now() + m * 60e3; setSettings({ ownNext: { at, why } }); console.log(`own time planned in ${m} min: ${why}`);
      return `Planned for ${new Date(at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' })}${new Date(at).getHours() < 9 || new Date(at).getHours() >= 22 ? ' (outside your hours, so it will wait until 9 am)' : ''}.`;
    }
    if (name === 'wish_add') { const r = wishAdd(a.text); if (r.full) return 'The wish list is full.'; if (!r.ok) return 'Nothing to note.'; /* R3-11 */
      console.log('wish: ' + r.line.slice(2, 90)); try { lifeChanged(); } catch (_) { /* fine */ }
      return (r.bumped ? `On the wish list, asked ${r.n} times now.` : 'On the wish list.') + ' Tell him in a few words: "Noted it as a wish."'; }
    if (name === 'pocket_thought') {
      if (a.clear) { setSettings({ pocket: [] }); console.log('pocket thoughts cleared'); }
      const text = noDashes(String(a.text || '').trim()).slice(0, 300); if (!text) return a.clear ? 'Cleared everything waiting.' : 'Nothing to save.';
      const now = Date.now(), pk = (settings.pocket || []).filter(p => now - p.at < 48 * 3600e3);
      if (pk.length >= 3) return 'You already have 3 things waiting to tell him; let those go first.';
      setSettings({ pocket: [...pk, { text, at: now }] }); console.log('pocket thought saved');
      return 'Saved. It will come up naturally next time you talk.';
    }
    if (name === 'send_to_phone') {
      const text = noDashes(String(a.text || '').trim()).slice(0, 300); if (!text) return 'Nothing to send.';
      let link = String(a.link || '').trim(); if (link && !/^https:\/\/[^\s]+$/i.test(link)) link = '';
      const n = await pushAll({ title: 'Jarvis', body: text + (link ? '\n' + link : ''), tag: 'send-' + Date.now(), url: link || '/?tab=chat', urgent: true });
      return n ? 'Sent to your phone' + (link ? ' (tap the notification to open the link).' : '.') : 'Your phone is not set up for Jarvis notifications.';
    }
    if (name === 'phone_do') return phoneDo(a, ctx);
    if (name === 'send_text') {
      const t = twilioConfig(); if (!t) return 'Texting is not set up yet: the Twilio keys still need adding.';
      let msg = noDashes(String(a.message || '').trim()).slice(0, 1400); if (!msg) return 'I need the message.';
      if (a.file) { const f = outboxFind(a.file); if (!f) return `I could not find a file called "${a.file}". Make or share it first.`; if (!PUBLIC_URL) return 'I cannot make a link right now.';
        msg += `\n${f.name}: ${fileLink(f, 7)}`; console.log('text: with a link to ' + f.name); }
      const isOwner = /^(me|myself|the owner|owner)$/i.test(String(a.who || '').trim()) || normNum(a.number) === t.owner;
      if (isOwner) { try { await sendSms(t.owner, msg); return 'Texted you.'; } catch (e) { return 'The text did not send: ' + e.message; } }
      const to = normNum(a.number); if (!to) return `I need a valid phone number for ${a.who || 'them'}.`;
      const who = String(a.who || 'someone').trim().slice(0, 60), id = crypto.randomBytes(5).toString('hex');
      pendingCalls.set(id, { id, kind: 'text', who, to, reason: msg, details: '', at: Date.now() });
      broadcast({ type: 'call_pending', call: { id, kind: 'text', who, to, reason: msg } }); sfxHome('notify', 'text approval');
      pushAll({ title: 'Jarvis · approve this text?', body: `Text ${who} (${to}): ${msg}`.slice(0, 180), tag: 'call-' + id, url: '/?tab=chat', urgent: true });
      return `I have asked ${OWNER} to approve texting ${who}. Nothing is sent until he taps Approve.`;
    }
    if (name === 'phone_call') {
      const c = elConfig(); if (!c) return 'Phone calling is not set up yet.';
      const reason = noDashes(String(a.reason || '').trim()).slice(0, 300), details = noDashes(String(a.details || '').trim()).slice(0, 800) || 'none';
      if (!reason) return 'I need the reason for the call.';
      const isOwner = /^(me|myself|the owner|owner)$/i.test(String(a.who || '').trim()) || normNum(a.number) === c.owner_number;
      if (isOwner) {
        try { await placeCall(c.owner_number, { callee: (OWNER), is_owner: 'yes', reason, details, opening: ("Hello " + OWNER + ", Jarvis here.") }); remember('jarvis', ("Calling " + OWNER + ": ") + reason, 'phone call · ' + clock()); return ("Calling " + OWNER + " now."); }
        catch (e) { return 'The call did not go through: ' + e.message; }
      }
      const to = normNum(a.number); if (!to) return `I need a valid phone number for ${a.who || 'them'}.`;
      const who = String(a.who || 'someone').trim().slice(0, 60), id = crypto.randomBytes(5).toString('hex');
      pendingCalls.set(id, { id, who, to, reason, details, at: Date.now() });
      broadcast({ type: 'call_pending', call: { id, who, to, reason } }); sfxHome('notify', 'call approval');
      pushAll({ title: 'Jarvis · approve this call?', body: `Call ${who} (${to}): ${reason}`.slice(0, 180), tag: 'call-' + id, url: '/?tab=chat', urgent: true });
      return `I have asked ${OWNER} to approve calling ${who} on his phone. Nothing is dialled until he taps Approve.`;
    }
    if (name === 'jarvis_personality') {
      const p = {};
      if (a.humor !== undefined && a.humor !== null && a.humor !== '') p.humor = Math.max(0, Math.min(100, Math.round(Number(a.humor)) || 0));
      if (STYLES[a.style]) p.camStyle = a.style;
      const CH = { quiet: [30, 0], balanced: [10, 20], chatty: [3, 10] };
      if (CH[a.chattiness]) { p.camChat = a.chattiness; p.camGreetGapMin = CH[a.chattiness][0]; p.checkinMin = CH[a.chattiness][1]; }
      if (typeof a.visitor_talk === 'boolean') p.visitorTalk = a.visitor_talk;
      if (typeof a.gestures === 'boolean') p.gestures = a.gestures;
      if (typeof a.face_track === 'boolean') p.faceTrack = a.face_track;
      setSettings(p);
      return `Camera personality: humor ${settings.humor}%, style ${settings.camStyle}, ${settings.camChat || 'balanced'}, visitors ${settings.visitorTalk === false ? 'phone alert only' : 'greeted out loud and you get a phone alert'}.`;
    }
    if (name === 'away_mode') { setSettings({ away: !!a.on }); return a.on ? (settings.awayArm === 'arming' ? 'Away mode on, arming. Tell him in one short line: "Away mode on. It arms when your phone leaves the Wi-Fi."' : 'Away mode on, armed: I will alert the phone if the camera sees someone.') : 'Away mode off.'; }
    if (name === 'laptop_screen_close') { setScreen(null); return 'Closed.'; }
    if (name === 'laptop_screen_fullscreen') return setFull(a.on, ctx);
    if (name === 'laptop_volume') return await setVolume(a.percent);
  } catch (e) { return 'Error: ' + e.message; }
  return 'Unknown tool.';
}



// ---- Wake-on-LAN: remember LAN devices' MAC addresses while they're on, so a PC can be woken after it's off ----
const LAN_SEEN = path.join(dir, '.lan-seen.json');
let lanSeen = {}; try { lanSeen = JSON.parse(fs.readFileSync(LAN_SEEN, 'utf8')); } catch (_) { /* none */ }
function learnLan(list) {
  let ch = false;
  for (const d of list || []) { if (!d.mac || !/^[0-9a-f:]{17}$/.test(d.mac)) continue; const prev = lanSeen[d.mac] || {}; const label = d.label || prev.label || ''; lanSeen[d.mac] = { ip: d.ip, label, vendor: d.vendor || prev.vendor || '', seen: Date.now() }; ch = true; }
  if (ch) try { fs.writeFileSync(LAN_SEEN, JSON.stringify(lanSeen), { mode: 0o600 }); } catch (_) { /* ignore */ }
}
async function learnLanPassive() { // no sweep: just the neighbour table plus Tailscale names
  try { const k = await knownLan(); const n = await runText('ip', ['-4', 'neigh', 'show']); const list = [];
    for (const l of n.split('\n')) { const m = l.match(/^([\d.]+) dev \S+ lladdr ([0-9a-f:]{17}) (\S+)/); if (m && !/FAILED|INCOMPLETE/.test(m[3])) list.push({ ip: m[1], mac: m[2], label: k[m[1]] || '' }); }
    learnLan(list); } catch (_) { /* best effort */ }
}
setTimeout(learnLanPassive, 20000); setInterval(learnLanPassive, 30 * 60e3).unref();
function magicPacket(mac) { const hex = mac.replace(/[^0-9a-f]/gi, ''); const m = Buffer.from(hex, 'hex'); const b = Buffer.alloc(102, 0xff); for (let i = 0; i < 16; i++) m.copy(b, 6 + i * 6); return b; }
function sendMagic(mac, bcast) {
  return new Promise((res, rej) => { const so = dgram.createSocket('udp4'); so.on('error', e => { try { so.close(); } catch (_) { /* closed */ } rej(e); });
    so.bind(() => { so.setBroadcast(true); const pkt = magicPacket(mac); let left = bcast.length * 2;
      for (const ip of bcast) for (const port of [9, 7]) so.send(pkt, port, ip, () => { if (--left === 0) { so.close(); res(); } }); }); });
}
async function wakePc(which) {
  const q = String(which || '').toLowerCase().trim();
  let mac = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(q) ? q.replace(/-/g, ':') : '', label = mac;
  if (!mac) {
    const skip = /iphone|camera|router|tapo|this laptop|android|ipad/i;
    const cand = Object.entries(lanSeen).filter(([, v]) => v.label && !skip.test(v.label) && (!q || (v.label + ' ' + v.vendor + ' ' + v.ip).toLowerCase().includes(q)));
    if (!cand.length) return q ? `I don't know a computer called "${which}" on the home network yet. It needs to be switched on once while I'm watching so I can learn its address.` : 'I don\'t know any computer on the home network yet. Switch it on once while I\'m running so I can learn its address.';
    if (cand.length > 1 && !q) return 'Which one? I know: ' + cand.map(([, v]) => v.label).join(', ') + '.';
    cand.sort((x, y) => y[1].seen - x[1].seen); mac = cand[0][0]; label = cand[0][1].label;
  }
  await sendMagic(mac, ['255.255.255.255', lanPrefix() + '255']);
  console.log('wake-on-lan sent to ' + label);
  return `Sent the wake-up signal to ${label}. If it's wired to the router with Wake-on-LAN enabled, it should be on in about half a minute.`;
}

// ---- "Hey Jarvis" wake word: local keyword spotter on the laptop mic (wake.js). The mic is only open while it's on,
// and it's off in quiet hours unless wakeQuiet. Paused during Jarvis's own turns so he can't wake himself.
var wakeL = null; const wakeStats = { day: '', hits: 0, empty: 0 };
// ---- ears: voice check and household sounds on the same mic stream (ears.js, all local) ----
const EARS = (() => { try { return require('./ears.js'); } catch (e) { console.log('ears unavailable:', e.message); return null; } })();
let ears = null, lastOwnerVoiceAt = 0, lastOtherVoiceAt = 0, lastHeard = null;
// ---- p233: company mode. People are over and talking with each other: answer only what is clearly for Jarvis, never let a
// guest's voice cut him off, start nothing on his own. Room lines live in memory for 3 minutes only, never logged or saved. ----
let companyUntil = 0, companyLogged = false, companyOffUntil = 0; const voiceSeen = [], roomLines = [];
const BOARDROOM_ON = /\bboard ?room protocol\b|^\W*(?:(?:hey |ok |okay )?jarvis\W*)?(?:go |engage |start |activate )?(?:the )?board ?room(?: mode)?\W*$/i, BOARDROOM_OFF = /\b(meeting(?:'s| is)? adjourned|board ?room( protocol)? (off|over|done|end(ed)?)|end (the )?board ?room( protocol)?|stand down)\b/i; /* p234 */
function inCompany() { const now = Date.now(); if (settings.companyMode === false || now < companyOffUntil) return false;
  return now < companyUntil || voiceSeen.filter(x => x.v === 'other' && now - x.at < 3 * 60e3).length >= 2 || !!(roomNow && roomNow.others && now - roomNow.at < 10 * 60e3); } /* p239: two other voices, not one */
function companyMark(why, mins) { if (settings.companyMode === false || Date.now() < companyOffUntil) return; const was = inCompany(); companyUntil = Math.max(companyUntil, Date.now() + (mins || 10) * 60e3); if (!was) { companyLogged = true; console.log('Boardroom Protocol: engaged (' + why + ')'); try { broadcast({ type: 'company', on: true }); } catch (_) {} } }
function roomLine(text) { const now = Date.now(); roomLines.push({ at: now, text: String(text || '').replace(/\s+/g, ' ').slice(0, 200) }); while (roomLines.length && (roomLines.length > 8 || now - roomLines[0].at > 3 * 60e3)) roomLines.shift(); }
function voiceMix(v) { const now = Date.now(); voiceSeen.push({ at: now, v }); while (voiceSeen.length && now - voiceSeen[0].at > 3 * 60e3) voiceSeen.shift();
  const uns = voiceSeen.filter(x => x.v === 'unsure').length; if (uns >= 4 && uns >= 0.4 * voiceSeen.length) companyMark('a second voice keeps coming up'); }
// ---- p236: protocols. Strictest first: Radio Silence > Boardroom > Player One > Popcorn > Autopilot. ----
const PROTO_NAME = { radio: 'Radio Silence', boardroom: 'Boardroom Protocol', player: 'Player One', popcorn: 'Popcorn', autopilot: 'Autopilot' };
let protoManual = null, protoCur = '', protoSince = 0, radioUntil = 0, popUntil = 0; const protoOff = {}, popHits = [], callBuf = [], awayMade = [];
function protoAuto(n) { const now = Date.now(); if (now < (protoOff[n] || 0)) return false;
  if (n === 'radio') { if (roomNow && roomNow.activity === 'call' && now - roomNow.at < 4 * 60e3 && (roomNow.src !== 'watch' || roomNow.talking === 'phone' || roomNow.talking === 'none') && now - Math.max(lastTurnAt || 0, jarvisSpokeAt || 0) > 90e3) radioUntil = Math.max(radioUntil, roomNow.at + 4 * 60e3); return now < radioUntil; } /* p237: talking to Jarvis is not a call */
  if (n === 'boardroom') return inCompany();
  if (n === 'player') return !!(roomNow && roomNow.activity === 'gaming' && now - roomNow.at < 12 * 60e3);
  if (n === 'popcorn') return now < popUntil || videoPlays();
  if (n === 'autopilot') return phoneEarOn();
  return false; }
const PROTO_ASK = ['radio', 'player', 'popcorn']; let protoOffer = null; const protoYes = {}, protoNo = {}; /* p237 */
function protoAsks(n) { return PROTO_ASK.includes(n) && settings.protoAsk !== false && !((settings.protoAlways || {})[n]); }
function activeProtocol() { if (settings.protocols === false) return ''; const now = Date.now();
  if (protoManual && now < protoManual.until && !(now < (protoOff[protoManual.name] || 0))) return protoManual.name;
  for (const n of ['radio', 'boardroom', 'player', 'popcorn', 'autopilot']) { if (!protoAuto(n)) { protoYes[n] = false; continue; } if (!protoAsks(n) || protoYes[n]) return n; } return ''; }
const PROTO_ASK_LINES = { /* p238: the butler asks, with what he noticed */
  radio: ['Sir, you appear to be on a call. Shall I activate the Radio Silence protocol? I will keep quiet and take notes.', 'Looks like a call, sir. Radio Silence protocol? Not a word from me until you are done.'],
  player: ['Sir, would you like me to activate the Player One protocol? Seems like you are deep into a game.', 'You look locked in, sir. Shall I engage the Player One protocol and stay out of your way?', 'Game face detected, sir. Player One protocol?'],
  popcorn: ['Sir, looks like you are watching something. Shall I activate the Popcorn protocol and keep quiet till it is over?', 'Something good on, sir? Popcorn protocol?'] };
const PROTO_ASK_LINE = new Proxy({}, { get: (_, n) => { const a = PROTO_ASK_LINES[n] || ['Shall I activate a protocol, sir?']; return a[Math.floor(Math.random() * a.length)]; } });
function protoOfferCheck() { /* p237: something looks like a protocol: ask once */
  if (settings.protocols === false || protoOffer) return; const now = Date.now(), cur = activeProtocol();
  for (const n of PROTO_ASK) { if (!protoAsks(n) || protoYes[n] || now < (protoNo[n] || 0) || now < (protoOff[n] || 0) || !protoAuto(n) || cur === n) continue;
    if (cur && ['radio', 'boardroom'].includes(cur)) return; /* a stricter one is on */
    protoOffer = { name: n, at: now }; const line = PROTO_ASK_LINE[n]; console.log('protocol offer: ' + PROTO_NAME[n]);
    broadcast({ type: 'proto_offer', name: n, label: PROTO_NAME[n], text: line }); remember('jarvis', line, 'protocol · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'protocol · ' + clock() });
    const speakIt = n !== 'radio' && !busy && curState === 'idle' && presence.home !== false && !inQuietHours() && !isSilent() && !phoneEarOn() && quietToSpeak();
    if (n === 'radio' || !speakIt) pushAll({ title: 'Jarvis', body: line + ' Say yes, or tap it on the screen.', tag: 'proto-' + n, url: '/?tab=chat', urgent: false });
    if (speakIt) { (async () => { busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
      try { setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(line); sp.end(); await sp.done; } catch (_) {} finally { busy = false; activeCtx = null; setStatus('idle'); }
      listenForAnswer(line, 1); })().catch(() => {}); }
    return; } }
setInterval(() => { if (protoOffer && Date.now() - protoOffer.at > 3 * 60e3) { protoNo[protoOffer.name] = Date.now() + 30 * 60e3; console.log('protocol offer: no answer, ' + PROTO_NAME[protoOffer.name] + ' waits 30 min'); broadcast({ type: 'proto_offer', name: '' }); protoOffer = null; } protoOfferCheck(); }, 15000).unref();
function protoAnswer(yes, always) { if (!protoOffer) return ''; const n = protoOffer.name; protoOffer = null; broadcast({ type: 'proto_offer', name: '' });
  if (!yes) { protoNo[n] = Date.now() + 2 * 3600e3; console.log('protocol offer: ' + PROTO_NAME[n] + ' declined'); return 'Very well, sir.'; }
  protoYes[n] = true; if (n === 'radio') radioSeen(); if (always) setSettings({ protoAlways: Object.assign({}, settings.protoAlways || {}, { [n]: true }) });
  console.log('protocol offer: ' + PROTO_NAME[n] + ' accepted' + (always ? ', automatic from now on' : ''));
  return always ? PROTO_NAME[n] + ' protocol engaged, sir. I will handle it myself from now on.' : PROTO_NAME[n] + ' protocol engaged, sir.'; }
function protoAnswerQuick(text) { if (!protoOffer || Date.now() - protoOffer.at > 3 * 60e3) return ''; const t = String(text || '').trim().toLowerCase(); if (t.split(/\s+/).length > 7) return '';
  const always = /\b(always|every time|from now on|automatic(ally)?|by yourself)\b/.test(t);
  if (/^\W*(?:jarvis\W*)?(yes|yeah|yep|yup|sure|ok(ay)?|do it|go ahead|please|haan|ha)\b/.test(t) || always) return protoAnswer(true, always);
  if (/^\W*(?:jarvis\W*)?(no|nah|nope|not now|don'?t|nahi|na)\b/.test(t)) return protoAnswer(false);
  return ''; }
function radioSeen() { radioUntil = Math.max(radioUntil, Date.now() + 4 * 60e3); }
function popSeen() { const now = Date.now(); popHits.push(now); while (popHits.length && now - popHits[0] > 3 * 60e3) popHits.shift(); if (popHits.length >= 2) popUntil = Math.max(popUntil, now + 5 * 60e3); }
function protoNote(ctx) { const p = activeProtocol(); if (!p || (ctx && (ctx.test || ctx.initiative))) return '';
  if (p === 'player') return ("(Player One is engaged: " + OWNER + " is gaming. One short line, no question back, nothing on the screen unless he asks.)");
  if (p === 'popcorn') return ("(Popcorn is engaged: " + OWNER + " is watching something. Keep it short and do not talk over it.)");
  if (p === 'boardroom') return ("(Boardroom Protocol is engaged: " + OWNER + " has people over. Answer only what was asked of you, short.)");
  if (p === 'autopilot') return ("(Autopilot is engaged: " + OWNER + " is out with his phone earphones. Spoken words only, short, nothing that needs a screen; if he wants something visual, make it and say you will put it up when he is home.)");
  return ''; }
async function callFollowup() { /* Radio Silence ended: what he committed to on the call, then the notes are wiped */
  const buf = callBuf.splice(0); if (buf.map(x => x.text).join(' ').split(/\s+/).length < 12) return;
  const heard = buf.map(x => `- ${x.who === 'owner' ? (OWNER) : 'someone'}: ${x.text}`).join('\n').slice(-6000);
  const q = `${OWNER} just finished a phone call in his room. The room mic heard this (mostly his side, may contain mishearings):\n${heard}\n\nList only what ${OWNER} himself committed to or must not forget: tasks, times, dates, things to send, people to call back. Never record the other person's personal details. Reply with JSON only: {"line": "one short natural spoken sentence offering help with the most useful item, or empty if there is nothing", "promises": [{"text": "what he will do", "due": "YYYY-MM-DDTHH:MM local or empty"}]}. No dashes.`;
  let o = null; try { const raw = String((await dsQuick([{ role: 'user', content: q }], 300, 20000)).text || ''), m = /\{[\s\S]*\}/.exec(raw); o = JSON.parse(m ? m[0] : raw); } catch (_) { console.log('Radio Silence: could not read the call notes'); return; }
  const pr = (Array.isArray(o.promises) ? o.promises : []).filter(x => x && x.text).slice(0, 4);
  for (const x of pr) { try { await promiseTool({ action: 'add', text: String(x.text), due: x.due || '' }); } catch (_) {} }
  if (pr.length) try { fs.appendFileSync(path.join(WORKSPACE, 'memory', localDay(Date.now()) + '.md'), `FACT: after a call at ${clock()}, ${OWNER} committed to: ${pr.map(x => x.text).join('; ')}\n`); } catch (_) {}
  const line = noDashes(String(o.line || '')).trim().slice(0, 220); console.log(`Radio Silence: after the call, ${pr.length} commitment(s)${line ? ', one line' : ''}`); if (!line) return;
  if (presence.home !== false && !busy && curState === 'idle' && !inQuietHours() && !isSilent() && camState.people) await coachSay(line, 'aftercall');
  else { remember('jarvis', line, 'after the call · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'after the call · ' + clock() }); pushAll({ title: 'Jarvis', body: line, tag: 'aftercall', url: '/?tab=chat', urgent: false }); } }
function protoAfter(n, since) { const min = Math.round((Date.now() - since) / 60000);
  if (n === 'radio') callFollowup().catch(() => {});
  else if (n === 'player' && min >= 20) mindEvent(`his gaming session just ended after about ${min} minutes`);
  else if (n === 'popcorn' && min >= 10) mindEvent(`he just finished watching something${screen && screen.title ? ' (' + String(screen.title).slice(0, 80) + ')' : ''}`);
  else if (n === 'boardroom' && min >= 10) mindEvent('his friends seem to have left; the room is his again'); }
setInterval(() => { const p = activeProtocol(); if (p === protoCur) return; const was = protoCur, since = protoSince; protoCur = p; protoSince = Date.now();
  if (was && was !== 'boardroom') console.log(PROTO_NAME[was] + ': stood down'); if (p && p !== 'boardroom') console.log(PROTO_NAME[p] + ': engaged');
  try { broadcast({ type: 'protocol', name: p ? PROTO_NAME[p] : '' }); } catch (_) {} if (was) protoAfter(was, since); }, 5000).unref();
setInterval(() => { const c = inCompany(); if (c !== companyLogged) { companyLogged = c; console.log('Boardroom Protocol: ' + (c ? 'engaged' : 'stood down')); try { broadcast({ type: 'company', on: c }); } catch (_) {} } }, 15000).unref();
const HEARD_LOG = path.join(os.homedir(), 'jarvis-lab', 'heard.jsonl');
function earsOn(L) {
  if (!EARS || settings.ears === false) return;
  try { if (!EARS.available()) { console.log('ears: models missing'); return; } } catch (_) { return; }
  if (!ears) { try { ears = new EARS.Ears(); } catch (e) { console.log('ears failed to start:', e.message); return; }
    ears.on('voice', v => { const now = Date.now(); if (settings.earsDebug !== false && v.score != null) console.log(`ears: voice ${v.score.toFixed(2)} ${v.verdict} ${v.secs}s`); if (v.verdict === 'owner') { if (now - lastOwnerVoiceAt > 10 * 60e3) console.log(("ears: heard " + OWNER)); lastOwnerVoiceAt = now; } else if (v.verdict === 'other') { if (now - lastOtherVoiceAt > 10 * 60e3) console.log(("ears: heard a voice that is not " + OWNER)); lastOtherVoiceAt = now; } if (v.verdict === 'owner' || v.verdict === 'other' || v.verdict === 'unsure') voiceMix(v.verdict); });
    ears.on('sound', s => heardSound(s).catch(e => console.log('ears sound failed:', e.message)));
    ears.on('error', e => console.log('ears:', e.message));
    console.log('ears: listening (voice check, household sounds)'); }
  L.on('frames', f => { if (!ears || settings.ears === false) return; if (curState === 'speaking' || (typeof micTestBusy !== 'undefined' && micTestBusy)) { ears.quietFor(1500); return; } ears.feed(f); });
}
async function heardSound(s) {
  const now = Date.now(), away = settings.away || presence.home === false, quiet = inQuietHours();
  lastHeard = { kind: s.kind, at: now };
  try { fs.mkdirSync(path.dirname(HEARD_LOG), { recursive: true }); fs.appendFileSync(HEARD_LOG, JSON.stringify({ t: new Date().toLocaleString('sv-SE').replace(' ', 'T'), kind: s.kind, label: s.label, prob: s.prob, media: !!s.media }) + '\n', { mode: 0o600 }); } catch (_) { /* best effort */ }
  console.log(`ears: heard ${s.kind} (${s.label} ${s.prob}${s.media ? ', TV or music on' : ''})`);
  try { lifeChanged(); } catch (_) { /* fine */ }
  if (s.kind === 'smoke alarm' || s.kind === 'glass breaking') {
    if (s.media) return; // a film does not count
    if (!away) sfx('alert', { real: true, key: s.kind, why: s.kind });
    const line = `I can hear what sounds like a ${s.kind} at home (${clock()}).`;
    remember('jarvis', line, 'heard · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'heard · ' + clock() });
    pushAll({ title: 'Jarvis · ' + s.kind, body: line + (away ? ' Tap to see the room.' : ''), tag: 'heard-' + s.kind, url: '/?cam=live', urgent: true });
    return;
  }
  if (s.kind === 'doorbell' || s.kind === 'knock') {
    if (s.media) return;
    if (!away) sfx('alert', { real: true, key: 'door', why: s.kind });
    if (away) { pushAll({ title: 'Jarvis · at the door', body: `I heard a ${s.kind} at home (${clock()}). Tap to see the room.`, tag: 'heard-door', url: '/?cam=live', urgent: true }); return; }
    if (!quiet && !busy && settings.doorWord !== false) { lastCamTalk = now; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; busy = true; activeCtx = ctx;
      try { setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(s.kind === 'doorbell' ? '[softly] That was the doorbell, I think.' : '[softly] Someone knocking, I think.'); sp.end(); await sp.done; }
      finally { busy = false; activeCtx = null; setStatus('idle'); } }
  }
}
function wakeStat(k) { const d = todayStr(); if (wakeStats.day !== d) { wakeStats.day = d; wakeStats.hits = 0; wakeStats.empty = 0; } wakeStats[k]++; }
// ---- sfx (agent S, 2026-11-21): the designed earcons in ~/jarvis-web/sfx (SFX-SPEC.md), played with pw-play ----
// Night (quiet hours): only wake_night / listen_end_night after his own double clap, and real alerts at half gain. Nothing else, ever.
// Dry run: env JW_SFX_DRYRUN=1 or settings.sfxDryRun logs "sfx: would play <name> at <vol>" instead of playing (tests).
// SFX-BEGIN (test/sfx_unit.js lifts this block out and runs it with a fake clock)
function makeSfx(o) {
  let man = {}; try { man = JSON.parse(o.readManifest()); } catch (_) { man = {}; }
  const sounds = (man && man.sounds) || {}, base = Number(man.master_gain) > 0 ? Number(man.master_gain) : 0.5;
  const NIGHT_OK = new Set(['wake_night', 'listen_end_night', 'alert']);
  const GAP = { error: 10000, notify: 3000, sent: 500, window_open: 150, window_close: 150 }; // spec rate limits; every sound at least 300 ms apart
  const QUEUE = new Set(['notify', 'timer_done', 'alert']); // these wait for the voice to finish; the rest are dropped while he speaks
  const PRIO = { comeback_hud_a: 5, comeback_hud_b: 5, comeback_hud_c: 5, comeback_hud_short: 4, comeback_a: 5, comeback_b: 5, comeback_c: 5, comeback_short: 4, window_open: 0, window_close: 0, sent: 1, listen_end: 2, listen_end_night: 2, nothing_heard: 2, rest_enter: 1, rest_wake: 1, wake: 3, wake_night: 3, error: 3, call_connected: 3, call_ended: 3, notify: 4, timer_done: 5, alert: 6 };
  const last = {}, alertAt = {}; let cur = null;
  function play(name, opts) {
    opts = opts || {}; const s = sounds[name], t = o.now(), S = o.settings() || {};
    if (!s) return 'unknown';
    if (S.sfx === false) return 'off';
    const q = !!o.quiet();
    if (q) {
      if (!NIGHT_OK.has(name)) return 'quiet';
      if (name === 'alert' ? !opts.real : !opts.clap) return 'quiet';
    } else if (s.night) return 'day'; // night variants only in quiet hours
    if (name === 'alert') { if (!opts.real) return 'not real'; if (t - (alertAt[opts.key || 'camera'] || -1e12) < (q ? 120000 : 60000)) return 'rate'; }
    if (t - (last[name] || -1e12) < Math.max(300, GAP[name] || 0)) return 'debounce';
    if (o.speaking() && !opts.interrupt) {
      if (QUEUE.has(name) && (opts.tries || 0) < 80) { o.later(() => play(name, Object.assign({}, opts, { tries: (opts.tries || 0) + 1 })), 250); return 'queued'; }
      return 'speaking';
    }
    const uv = Number(S.sfxVolume), user = S.sfxVolume !== undefined && S.sfxVolume !== null && uv >= 0 && uv <= 1 ? uv : 1;
    const vol = Math.max(0, Math.min(1, base * user * (q && name === 'alert' ? 0.5 : 1) * (Number(opts.gain) > 0 ? Number(opts.gain) : 1)));
    if (vol <= 0.001) return 'muted';
    last[name] = t; if (name === 'alert') alertAt[opts.key || 'camera'] = t;
    const why = opts.why ? ' (' + opts.why + ')' : '', v = vol.toFixed(3);
    if (o.dry()) { o.log('sfx: would play ' + name + ' at ' + v + why); return 'dry'; }
    const p = PRIO[name] || 0;
    if (cur && cur.child && cur.child.exitCode === null && t - cur.at < cur.ms && (opts.interrupt || p >= cur.p)) { try { cur.child.kill('SIGTERM'); } catch (_) { /* gone */ } } // interruptible: a new sound cuts a stale one
    try { const child = o.spawn('pw-play', ['--volume=' + v, o.file(s.file)], { stdio: 'ignore' }); if (child && child.on) child.on('error', () => {}); cur = { child, p, at: t, ms: (Number(s.duration_s) || 1) * 1000 }; }
    catch (_) { return 'failed'; }
    o.log('sfx: play ' + name + ' at ' + v + why); return 'play';
  }
  return { play, sounds, base };
}
// SFX-END
const SFX_DIR = path.join(dir, 'sfx');
const SFX = makeSfx({ readManifest: () => fs.readFileSync(path.join(SFX_DIR, 'manifest.json'), 'utf8'), file: f => path.join(SFX_DIR, path.basename(f)),
  settings: () => settings, quiet: () => inQuietHours(), speaking: () => curState === 'speaking', now: () => Date.now(), later: (f, ms) => setTimeout(f, ms).unref(),
  dry: () => process.env.JW_SFX_DRYRUN === '1' || settings.sfxDryRun === true, spawn, log: m => console.log(m) });
function sfx(name, opts) { if (activeProtocol() === 'radio') return 'radio'; /* p236: no sounds on a call */ try { return SFX.play(name, opts); } catch (e) { console.log('sfx failed: ' + e.message); return 'failed'; } }
function sfxHome(name, why, opts) { if (presence.home === false || settings.away) return 'away'; return sfx(name, Object.assign({ why }, opts || {})); } // nobody to hear it
// ---- p158: the recap after silent mode: where we left off, and what landed while he was away ----
async function dsQuick(messages, maxTokens, ms) { // p160: a small direct DeepSeek Flash call: no agent session, no tools, no thinking
  const key = envFrom(OC_ENV, 'DEEPSEEK_API_KEY'); if (!key) throw new Error('no DeepSeek key');
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms || 15000);
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', messages, max_tokens: maxTokens || 200, temperature: 0.6, stream: false, thinking: { type: 'disabled' } }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); return { text: String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '') };
  } finally { clearTimeout(t); }
}
async function comebackRecap(since, until) {
  const before = history.filter(x => (x.ts || 0) < since).slice(-6), during = history.filter(x => (x.ts || 0) >= since && (x.ts || 0) <= until + 1000);
  const line = x => `${x.role === 'me' ? (OWNER) : 'Jarvis'}: ${String(x.text || '').replace(/\s+/g, ' ').slice(0, 400)}`;
  const mins = Math.max(1, Math.round((until - since) / 60000));
  let text = '';
  try {
    const r = await dsQuick([{ role: 'user', content: `You are Jarvis, ${OWNER}'s assistant: talks like a fast, funny, friendly explainer (reacts out loud, everyday analogies) with a little composed butler underneath. Always English. ${OWNER} just brought you back from silent mode after ${mins} minute${mins > 1 ? 's' : ''}. In two or three short spoken sentences: first where you two left off (the last thing he was doing or asking), then what changed while he was away, using ONLY the lines listed under WHILE AWAY (Claude's reports, texts, reminders and so on). If nothing is listed there, say briefly that nothing new came in. No greeting (you already said welcome back), no lists, no em dashes, plain words for speaking.\n\nBEFORE SILENT MODE:\n${before.map(line).join('\n') || '(nothing)'}\n\nWHILE AWAY:\n${during.map(line).join('\n') || '(nothing)'}` }],
      220, 15000); // p160: direct (the gateway call needed an onDelta and failed)
    text = noDashes(displayText(String((r && r.text) || '').trim())).slice(0, 600);
  } catch (e) { console.log('recap failed: ' + e.message); }
  return text;
}
let recapRun = 0;
function comebackAfter(since, until, touched) { // after the comeback cue: say the recap, then listen for him
  const id = ++recapRun, t0 = Date.now(), startedBusy = () => busy || curState === 'listening' || curState === 'thinking';
  comebackRecap(since, until).then(async text => {
    if (id !== recapRun || !text) return;
    const wait = Math.max(0, 2700 - (Date.now() - t0)); if (wait) await new Promise(r => setTimeout(r, wait)); // let the cue and the welcome line finish
    remember('jarvis', text, 'recap · ' + clock()); broadcast({ type: 'reply', text, meta: 'recap · ' + clock() }); console.log('recap: ' + text.slice(0, 90));
    if (inQuietHours() || startedBusy()) return; // at night, or he is already talking: the chat has it
    busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
    try { setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; }
    finally { busy = false; activeCtx = null; setStatus('idle'); }
    listenForAnswer(text, 1);
  }).catch(() => {});
}
// ---- p156: the comeback sound, back from silent mode ----
const CB_LINES = [("Welcome back, " + OWNER + "."), 'All systems online.', 'Right where you left me.']; // p157: dry and calm, as if he never left
let cbN = 0, cbLast = 0, cbAt = 0;
const cbVoiceFile = i => path.join(SFX_DIR, `comeback_voice2_${i}.wav`);
async function comebackVoices() { // made once with the normal Jarvis voice, kept next to the other sounds
  for (let i = 0; i < CB_LINES.length; i++) { const f = cbVoiceFile(i); if (fs.existsSync(f)) continue;
    try { const v = await remoteTTS(CB_LINES[i], settings.voice); fs.writeFileSync(f, wav16(v.samples, v.sampleRate)); console.log('comeback: made voice line ' + (i + 1)); }
    catch (e) { console.log('comeback: voice line failed (' + e.message + ')'); return; } }
}
setTimeout(() => comebackVoices().catch(() => {}), 45000).unref();
function comebackSound() {
  if (inQuietHours() || settings.sfx === false) return;
  const now = Date.now(), quick = now - cbLast < 15 * 60e3; cbLast = now; cbAt = now;
  if (quick) { sfx('comeback_hud_short', { interrupt: true, why: 'back from silent, again' }); return; }
  const k = cbN++ % 3, r = sfx(['comeback_hud_a', 'comeback_hud_b', 'comeback_hud_c'][k], { interrupt: true, why: 'back from silent' });
  if (r !== 'play') return;
  const f = cbVoiceFile(k % CB_LINES.length); if (!fs.existsSync(f)) return;
  setTimeout(() => { try { const p = spawn('pw-play', [f], { stdio: 'ignore' }); p.on('error', () => {}); console.log('comeback: "' + CB_LINES[k % CB_LINES.length] + '"'); } catch (_) { /* no voice */ } }, 1180);
}
let sfxWakeK = '';
function sfxWake(k) { sfxWakeK = k; if (k === 'follow-up') return 'follow-up'; if (Date.now() - cbAt < 3000) return 'comeback'; /* p156: the comeback cue is playing */ return sfx(inQuietHours() ? 'wake_night' : 'wake', { clap: k === 'CLAP', interrupt: true, why: 'wake ' + k }); } // he started it: may cut his own voice
function clapVerdict(buf) { // second stage: the CED-tiny sound model (already loaded for household sounds) labels the 2 s around the claps
  if (!ears || !ears.tagger) return { ok: true, why: '' };
  const st = ears.tagger.createStream(); st.acceptWaveform({ sampleRate: 16000, samples: buf }); const ev = ears.tagger.compute(st);
  const p = re => ev.filter(x => re.test(x.name)).reduce((m, x) => Math.max(m, x.prob), 0);
  const noise = p(/^(Typing|Computer keyboard|Typewriter|Door|Knock|Tick|Tick-tock|Clock|Mouse|Writing|Cupboard open or close|Drawer open or close|Walk, footsteps)$/); /* p210 */
  const clap = Math.max(p(/^(Clapping|Hands|Applause|Slap, smack)$/), p(/^Finger snapping$/) * 0.8), /* p223: his sharp claps are often labelled finger snapping (2026-11-26) */ speech = p(/^(Speech|Conversation|Narration, monologue|Male speech, man speaking|Female speech, woman speaking|Child speech, kid speaking)$/);
  const media = p(/^(Music|Musical instrument|Television|Radio|Drum|Drum kit|Drum machine|Snare drum|Gunshot, gunfire|Explosion|Speech synthesizer|Video game music|Video game sound)$/);
  return { clap, ok: noise < Math.max(0.25, clap) && (clap >= 0.3 || (clap >= 0.12 && speech < 0.5 && media < 0.3) || (clap >= 0.15 && clap >= media * 0.6 && speech < 0.5)), /* p210: typing, doors, snaps are not claps */ why: ev.slice(0, 3).map(x => x.name + ' ' + x.prob.toFixed(2)).join(', ') }; // tuned on the owner's claps vs his speech (2026-11-21)
}
const clapsOn = () => settings.clap !== false; // the owner: claps work all the time (quiet hours and resting included); a voice wake word never does at night
function wakeWanted() { return !!settings.wake && WAKE.available() && (clapsOn() || ((!inQuietHours() || !!settings.wakeQuiet) && !(rest.on && rest.deaf))); }
function wakeStateNow() { return wakeL ? 'listening' : !settings.wake ? 'off' : !WAKE.available() ? 'missing model' : rest.on && rest.deaf ? 'resting' : 'quiet hours'; }
function updateWake() {
  const want = wakeWanted(), before = wakeStateNow();
  if (want && !wakeL) {
    const L = new WAKE.WakeListener({ clapCheck: settings.clapCheck === false ? null : clapVerdict, noName: settings.heyJarvis !== true, clap: settings.clap === false ? '' : settings.clapSingle ? 'single' : 'double', gain: Number(settings.wakeGain) || 3, threshold: Number(settings.wakeThr) || undefined, boost: Number(settings.wakeBoost) || undefined, owwThreshold: Number(settings.wakeOww) || 0.5, owwSpeaking: Number(settings.wakeOwwSpeaking) || 0.3, owwAec: settings.wakeAec === false ? '' : 'jarvis_aec_source' }); wakeL = L; earsOn(L); /* tuned on the owner's own voice */
    L.on('oww', m => console.log('wake word (openWakeWord): ' + m));
    L.on('clap', m => { console.log('clap: ' + m); if (CT.active) CT.msgs.push({ at: Date.now(), m }); });
    L.on('clapcand', c => { if (CT.active && CT.cands.length < 200) CT.cands.push({ at: Date.now(), ...c }); else if (!c.ok && c.jump >= 8 && c.bright >= 0.45 && c.peak >= 0.05 && Date.now() - (L.nearMissAt || 0) > 8000) { L.nearMissAt = Date.now(); console.log(`clap: near miss (jump ${c.jump} dB, peak ${c.peak}, bright ${c.bright}, decay ${c.decay}${c.speaking ? ', while Jarvis talks' : ''})`); } }); // p152, p172
    L.on('wake', k => {
      if (k === 'open') return; // p159: the open mic arming itself
      if (k === 'HEY_JARVIS' && inQuietHours() && !settings.wakeQuiet) { if (L.engine) L.engine.cancel(); console.log('wake word: ignored in quiet hours (claps only at night)'); return; }
      if (CT.active) { if (L.engine) L.engine.cancel(); ctWake(k); return; } // p152: the clap test owns the wake listener
      if (k !== 'CLAP' && k !== 'remote' && isSilent()) { if (L.engine) L.engine.cancel(); if (k === 'follow-up') pendingFollow = null; /* p160 */ console.log('wake: ' + k + ' ignored in silent mode (double clap only)'); return; } // p150
      if (k !== 'follow-up' && k !== 'remote') openWokeAt = Date.now(); // p159: a clap or his name (when it counts) opens a listening session, at night too
      if (k === 'CLAP' && silentPending) { clearTimeout(silentT); silentPending = 0; console.log('silent mode: cancelled by a double clap'); }
      if (rest.on && rest.why === 'silent' && k === 'CLAP') { exitRest('heard a double clap'); if (L.engine) L.engine.cancel(); lastPresence = Date.now(); console.log('wake: back from silent mode, comeback first'); return; } // p158
      if (rest.on) exitRest(k === 'CLAP' ? 'heard a double clap' : 'heard Hey Jarvis');
      if (busy) {
        const c = activeCtx, here = !!c && !c.phone && !c.brief && !c.sms && !c.test; // p160: a laptop turn (a clap never cuts a phone or text turn)
        if (c && ((settings.bargeIn !== false && curState === 'speaking' && k !== 'follow-up') || (k === 'CLAP' && here))) { c.cancelled = true; try { if (c.player) c.player.kill('SIGTERM'); if (c.agent) c.agent.kill('SIGTERM'); if (c.abort) c.abort.abort(); } catch (_) {} console.log('wake word: interrupted Jarvis' + (curState !== 'speaking' ? ' (while ' + curState + ')' : '')); }
        else { if (L.engine) L.engine.cancel(); return; }
      }
      if (k === 'CLAP' && activeProtocol() === 'radio') { protoOff.radio = Date.now() + 10 * 60e3; radioUntil = 0; if (protoManual && protoManual.name === 'radio') protoManual = null; console.log('Radio Silence: ended by a clap'); } /* p236 */
      console.log('wake word: ' + k); if (k !== 'follow-up' && k !== 'remote') wakeStat('hits'); wakeSnap = { at: Date.now(), p: grabSnap() }; if (!busy) roomLook(wakeSnap.p); sfxWake(k); lastPresence = Date.now(); setStatus('listening'); broadcast({ type: 'wake', keyword: k }); });
    L.on('speech', k => { // p181 + p183: in earphones mode his voice (and only his voice) cuts Jarvis off
      if (!(earActive || thinkOpen()) || k !== 'open' || !busy || !activeCtx) return; const c0 = activeCtx; /* p209: also while he thinks */ if (c0.phone || c0.brief || c0.sms || c0.test) return;
      let tries = 0;
      const check = () => {
        const cap = wakeL && wakeL.engine && wakeL.engine.cap; if (!busy || activeCtx !== c0 || !cap || cap.keyword !== 'open') return;
        const n = cap.chunks.reduce((a, b) => a + b.length, 0), take = Math.min(n, 16000 * 1.6), buf = new Float32Array(take); let p = take;
        for (let i = cap.chunks.length - 1; i >= 0 && p > 0; i--) { const ch = cap.chunks[i], m = Math.min(p, ch.length); buf.set(ch.subarray(ch.length - m), p - m); p -= m; }
        let ok = false, why = '';
        try {
          const sc = ears ? ears.voiceScore(buf) : null, v = ears ? ears.verdict(sc) : 'unknown'; let sp = 1, nz = 0;
          if (ears && ears.tagger) { const st = ears.tagger.createStream(); st.acceptWaveform({ sampleRate: 16000, samples: buf }); const ev = ears.tagger.compute(st), P = re => ev.filter(x => re.test(x.name)).reduce((m, x) => Math.max(m, x.prob), 0);
            sp = P(/^(Speech|Conversation|Male speech, man speaking|Female speech, woman speaking|Narration, monologue)$/); nz = P(/^(Wind|Wind noise \(microphone\)|Rustle|Crowd|Chatter|Hubbub, speech noise, speech babble|Traffic noise, roadway noise|Vehicle|Rain|Music|Television|Radio|Applause)$/); }
          why = `voice ${sc == null ? '?' : sc.toFixed(2)} ${v}, speech ${sp.toFixed(2)}, noise ${nz.toFixed(2)}`;
          ok = sp >= 0.4 && nz < sp && (v === 'owner' || (!inCompany() && ((v !== 'other' && sc != null && sc >= 0.45) || (sc == null && sp >= 0.7)))); /* p233: with company only his own voice cuts in */
        } catch (_) { /* no ears */ }
        if (ok) { c0.cancelled = true; if (!earActive) { c0.thinkCut = true; thinkCutAt = Date.now(); } try { if (c0.player) c0.player.kill('SIGTERM'); if (c0.agent) c0.agent.kill('SIGTERM'); if (c0.abort) c0.abort.abort(); } catch (_) {} console.log(("wake word: interrupted Jarvis (earphones: " + OWNER + " talked over him; ") + why + ')'); }
        else if (++tries < 4) setTimeout(check, 350); else console.log('earphones: ignored a sound while Jarvis talked (' + why + ')');
      };
      setTimeout(check, 500);
    });
    L.on('nothing', k => { if (k === 'open') return; /* p159: the open mic heard nothing, it re-arms */ if (k !== 'follow-up') sfx('nothing_heard', { why: 'nothing heard after ' + k }); if (k === 'follow-up') { pendingFollow = null; console.log('follow-up: no answer'); try { mindEvent('the conversation went quiet, he did not answer'); } catch (_) {} } else if (k === 'remote') { console.log('laptop listen: nothing said'); } else { wakeStat('empty'); console.log('wake word: heard the name, then nothing'); } if (!busy) setStatus('idle'); });
    L.on('utterance', async (samples, kw) => { const heardAt = Date.now(); /* R2-05 */
      if (kw === 'open') { openHeard(samples).catch(e => console.log('open mic: ' + e.message)); return; } // p159
      if (!earActive) sfx(inQuietHours() ? 'listen_end_night' : 'listen_end', { clap: sfxWakeK === 'CLAP', why: 'heard you' }); /* p199 */
      for (let i = 0; busy && i < 30; i++) await new Promise(r => setTimeout(r, 100)); // an interrupted reply is still winding down
      if (busy) return;
      let voice = 'unknown'; try { if (ears) { const vs = ears.voiceScore(ears.speechOf(samples)); voice = ears.verdict(vs); if (voice === 'other' && vs != null && vs >= 0.15) voice = 'unsure'; } } catch (_) { /* no check */ } /* p171: his Hindi scores low; only a sure stranger is dropped unheard */
      if (voice === 'owner') lastOwnerVoiceAt = Date.now();
      if (kw === 'follow-up' && pendingFollow && !/\?\s*$/.test(pendingFollow.question) && voice === 'other') { /* p160: only a real follow-up capture */ pendingFollow = null; console.log(("follow-up: not " + OWNER + "'s voice, ignored before transcribing")); setStatus('idle'); return; }
      const fu = followupPre();
      const ctx = { cancelled: false, player: null, agent: null, abort: null, wake: true, followup: fu ? fu.pre : '', voice, heardAt };
      const t0 = Date.now();
      if (fu) ctx.loose = !/\?\s*$/.test(fu.question); // he did not ask anything: drop stray noise
      runTurn(null, ctx, { samples, model: 'auto', speakLocal: true, playHere: false, voice: settings.voice, hearing: 'cloud', ack: !fu }).then(() => {
        const round = fu ? fu.round : 0, last = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0);
        if (!last || round >= (settings.convoRounds || 25)) return;
        if (/\?\s*$/.test(last.text) || settings.convo !== false) listenForAnswer(last.text, round + 1);
      }).catch(() => {});
    });
    L.on('error', e => console.log('wake: ' + e.message));
    try { L.start(); console.log('wake word: listening'); } catch (e) { console.log('wake word failed: ' + e.message); wakeL = null; }
  } else if (!want && wakeL) { wakeL.stop(); wakeL = null; console.log('wake word: off'); }
  if (wakeStateNow() !== before) broadcast({ type: 'settings', settings: settingsPublic() });
}
let wasBusy = false;
// ---- p181: earphones mode (laptop): the speaker is in his ears, so Jarvis can keep listening and be talked over ----
let earActive = false, earSink = '';
// ---- p190: earbuds routing on the laptop: music quality sound in his ears, the mic stays the ME6S ----
const PA = (args, ms) => runBuf('pactl', args, { timeout: ms || 5000, max: 4e6 }).then(b => String(b));
function earCardsParse(txt) {
  return String(txt).split(/\n(?=Card #)/).filter(b => /Name: bluez_card\./.test(b)).map(b => {
    const desc = (/device\.description = "([^"]+)"/.exec(b) || [])[1] || '', ff = (/device\.form_factor = "([^"]+)"/.exec(b) || [])[1] || '';
    const a2dp = [...b.matchAll(/^\s+(a2dp-sink[\w-]*): [^\n]*available: yes/gm)].map(m => m[1]);
    return { name: (/Name: (bluez_card\.\S+)/.exec(b) || [])[1] || '', desc, ff, active: (/Active Profile: (\S+)/.exec(b) || [])[1] || '', a2dp,
      phones: (/head(phone|set)|hands-?free|earbud/i.test(ff) || /buds|pods|beam|headphone|earphone|headset|vibe|wh-|wf-/i.test(desc)) && !/echo|speaker|soundbar|flip|charge|boom/i.test(desc) };
  });
}
async function earRoute() {
  let cards; try { cards = earCardsParse(await PA(['list', 'cards'])); } catch (_) { return null; }
  const c = cards.find(x => x.phones && x.name); if (!c) return null;
  const did = [];
  try {
    if (c.a2dp.length && !/^a2dp-sink/.test(c.active)) { const p = c.a2dp.includes('a2dp-sink') ? 'a2dp-sink' : c.a2dp[0]; await PA(['set-card-profile', c.name, p]); did.push('music quality (' + p + ')'); }
    if (settings.earMode !== 'off') {
      const mac = c.name.replace('bluez_card.', ''), out = (await PA(['list', 'short', 'sinks'])).split('\n').map(l => l.split('\t')[1] || '').find(n => n.includes(mac)) || '';
      const cur = (await PA(['get-default-sink'])).trim(); if (out && cur !== out) { await PA(['set-default-sink', out]); did.push('sound to the earbuds'); }
    }
    const src = (await PA(['get-default-source'])).trim();
    if (/bluez/.test(src)) { const ins = (await PA(['list', 'short', 'sources'])).split('\n').map(l => l.split('\t')[1] || '').filter(n => /^alsa_input\./.test(n));
      const me = ins.find(n => /ME6S/i.test(n)) || ins[0]; if (me) { await PA(['set-default-source', me]); did.push('mic back to ' + (/ME6S/i.test(me) ? 'the ME6S' : me)); } }
  } catch (e) { console.log('earbuds: routing failed: ' + String(e.message || e).slice(0, 120)); }
  if (did.length) console.log('earbuds: ' + c.desc + ': ' + did.join(', '));
  return c;
}
async function earCheck() {
  try { await earRoute(); } catch (_) { /* p190 */ }
  let sink = '', ff = '', desc = '';
  try { sink = String(await runBuf('pactl', ['get-default-sink'], { timeout: 4000, max: 4096 })).trim();
    if (/bluez/.test(sink)) { const all = String(await runBuf('pactl', ['list', 'sinks'], { timeout: 5000, max: 2e6 })), i = all.indexOf('Name: ' + sink), blk = i >= 0 ? all.slice(i, i + 6000) : '';
      ff = ((/device\.form_factor = "([^"]+)"/.exec(blk) || [])[1] || ''); desc = ((/device\.description = "([^"]+)"/.exec(blk) || [])[1] || ''); } } catch (_) { /* no pulse */ }
  const phones = /bluez/.test(sink) && (/head(phone|set)|hands-?free|earbud/i.test(ff) || /buds|pods|beam|headphone|earphone|headset|vibe|wh-|wf-/i.test(desc)) && !/echo|speaker|soundbar|flip|charge|boom/i.test(desc);
  if (settings.earMode === 'off' && !phones) setSettings({ earMode: undefined }); // 'off' lasts until the headphones come off
  const on = settings.earMode === 'on' || (settings.earMode !== 'off' && phones);
  if (on !== earActive) { earActive = on; earSink = desc || sink; console.log(`earphones mode: ${on ? 'on (' + (phones ? earSink : 'switched on') + '), talk over him any time' : 'off'}`); broadcast({ type: 'earmode', on, where: 'laptop', device: earSink }); try { mindEvent(on ? (OWNER + " put his earphones on (earphones mode: he can talk over you)") : 'earphones mode ended'); } catch (_) {} }
}
setInterval(() => { earCheck().catch(() => {}); }, 10000).unref(); setTimeout(() => earCheck().catch(() => {}), 4000).unref();
setInterval(() => { updateWake(); if (wakeL) { wakeL.speaking = curState === 'speaking'; wakeL.clapThrough = busy && !micTestBusy && !!activeCtx; } /* p160: claps still heard while he is busy */ const hold = (busy && !(settings.bargeIn !== false && curState === 'speaking') && !earActive && !thinkOpen()) || micTestBusy || phoneEarOn(); /* p204: phone earphones mode: the laptop mic rests */ /* p181: earphones: never deaf while he thinks */ if (wakeL && hold !== wasBusy) wakeL.pause(hold); wasBusy = hold; }, 250).unref();

// ---- internal tool API for the OpenClaw MCP bridge (jarvis-mcp.js): loopback only, secret header, never via tailscale serve ----
const INTERNAL_FILE = path.join(dir, '.internal');
let INTERNAL = ''; try { INTERNAL = fs.readFileSync(INTERNAL_FILE, 'utf8').trim(); } catch (_) { /* new */ }
if (!INTERNAL) { INTERNAL = crypto.randomBytes(24).toString('hex'); try { fs.writeFileSync(INTERNAL_FILE, INTERNAL, { mode: 0o600 }); } catch (_) { /* ignore */ } }
const MCP_TOOLS = new Set(['clap_test', 'silent_mode', 'rest_mode', 'claude_prompt', 'window_open', 'window_control', 'window_list', 'window_read', 'window_type', 'browser_look', 'browser_act', 'browser_go', 'laptop_screen_show', 'laptop_screen_close', 'laptop_screen_fullscreen', 'youtube_find', 'laptop_volume', 'camera_live', 'camera_turn', 'away_mode', 'jarvis_personality', 'phone_call', 'send_to_phone', 'phone_chat_settings', 'pocket_thought', 'own_time_later', 'wish_add', 'send_text', 'ask_claude', 'advice_decision', 'start_helper', 'helper_status',
  'reminder_set', 'reminder_list', 'reminder_cancel', 'coach', 'music_audio', 'camera_control', 'promise', 'live_dashboard', 'scan', 'keyboard_mouse', 'calendar', 'notes_search', 'laptop_status', 'laptop_brightness', 'keyboard_light', 'media_control', 'internet_check',
  'network_devices', 'laptop_notify', 'bluetooth', 'earphones_mode', 'wake_pc', 'ai_news', 'make_file', 'make_chart', 'sheet_open', 'sheet_look', 'sheet_point', 'sheet_query', 'sheet_edit', 'sheet_save', 'market_data']);
const SAY_TOOL = { name: 'jarvis_say', description: 'Say something out loud through the Jarvis speaker on the laptop (in Jarvis\'s voice). Stays silent during quiet hours unless urgent is true.', parameters: { type: 'object', properties: { text: { type: 'string' }, urgent: { type: 'boolean' } }, required: ['text'] } };
function internalOk(req) {
  const ra = String(req.socket.remoteAddress || '');
  return /^(127\.|::1$|::ffff:127\.)/.test(ra) && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'] && safeEq(String(req.headers['x-jarvis-internal'] || ''), INTERNAL);
}
// ---- p166: nothing Jarvis says on his own starts while the owner is talking; announcements queue ----
function ownerTalking() { const c = wakeL && wakeL.engine && wakeL.engine.cap; return (!!c && !!c.speech) || Date.now() - (lastOwnerVoiceAt || 0) < 6000 || curState === 'listening' || curState === 'transcribing'; }
function quietToSpeak() { return !busy && curState === 'idle' && !ownerTalking() && Date.now() - (jarvisSpokeAt || 0) > 3000; }
const sayQueue = [];
setInterval(() => {
  while (sayQueue.length && Date.now() - sayQueue[0].at > 10 * 60e3) { const x = sayQueue.shift(); console.log('say queue: dropped an old line (' + x.text.slice(0, 40) + ')'); }
  if (!sayQueue.length || !quietToSpeak()) return;
  const x = sayQueue.shift(); console.log(`say queue: speaking now (${sayQueue.length} more waiting)`); sayNow(x.text).catch(() => {});
}, 500).unref();
/* ---- R2-04 (QOL): away mode arms when his phone leaves the Wi-Fi (or after 20 quiet minutes) instead of cancelling itself ---- */
const AWAY_ARM_MS = 20 * 60e3;
function awayArmPatch(patch) {
  if (!patch || typeof patch.away !== 'boolean') return patch;
  const now = Date.now();
  if (patch.away && !settings.away) { let home = null; try { home = presence.home; } catch (_) { /* not up yet */ }
    const armed = home === false; console.log(armed ? 'away: on and armed (his phone is already away)' : 'away: arming, waits for his phone to leave the Wi-Fi');
    return { ...patch, awayArm: armed ? 'armed' : 'arming', awaySince: now, awayArmedAt: armed ? now : 0 }; }
  if (!patch.away && settings.away) return { ...patch, awayArm: '', awaySince: 0, awayArmedAt: 0 };
  return patch;
}
const awayArmState = () => !settings.away ? '' : settings.awayArm === 'arming' ? 'arming' : 'armed';
function awayArmTick() {
  if (!settings.away || settings.awayArm !== 'arming') return;
  const now = Date.now(), seen = Math.max(Number(camEvents.lastPeopleAt) || 0, camState.people ? now : 0);
  const why = presence.home === false ? 'his phone left the Wi-Fi' : now - (Number(settings.awaySince) || now) >= AWAY_ARM_MS && now - seen >= AWAY_ARM_MS ? 'nobody seen for 20 min' : '';
  if (!why) return; setSettings({ awayArm: 'armed', awayArmedAt: now }); console.log('away: armed (' + why + ')');
}
/* ---- Q3 (QOL): what is keeping Jarvis quiet, for the "staying quiet" line on the HUD and the app (display only) ---- */
let quietSig = '', awayOnAt = null;
function quietPublic() {
  const now = Date.now();
  if (awayOnAt === null) awayOnAt = settings.away ? -1 : 0; else if (!settings.away) awayOnAt = 0; else if (!awayOnAt) awayOnAt = now;
  let gaming = false; try { gaming = typeof holdOffTalk === 'function' && holdOffTalk(now) === 'he is gaming'; } catch (_) { /* R1-03 not in */ }
  return { type: 'quiet', away: !!settings.away, awayArm: awayArmState(), awayAt: Number(settings.awayArmedAt) || (awayOnAt > 0 ? awayOnAt : 0), silent: !!(rest.on && rest.why === 'silent'), offUntil: Number(settings.engageOffUntil) > now ? Number(settings.engageOffUntil) : 0, gaming, held: sayQueue.length };
}
setInterval(() => { try { awayArmTick(); } catch (_) { /* R2-04 */ } let q; try { q = quietPublic(); } catch (_) { return; } const sig = JSON.stringify(q); if (sig === quietSig) return; quietSig = sig; try { if (wss.clients.size) broadcast(q); } catch (_) { /* not up yet */ } }, 5000).unref();
async function sayNow(text) {
  busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
  remember('jarvis', displayText(text), 'said from another chat · ' + clock()); broadcast({ type: 'reply', text: displayText(text), meta: 'from another chat · ' + clock() });
  try { setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; }
  finally { busy = false; activeCtx = null; setStatus('idle'); }
}
async function sayFromElsewhere(a) {
  const text = String(a.text || '').trim().slice(0, 600); if (!text) return 'Nothing to say.';
  if (inQuietHours() && !a.urgent) return 'It is quiet hours on the laptop, so I did not say it out loud.';
  if (!quietToSpeak() || sayQueue.length) { sayQueue.push({ text, at: Date.now() }); console.log(`say queue: waiting for a quiet moment (${sayQueue.length} in line)`); return ("Queued: it will be said on the laptop as soon as " + OWNER + " is not talking. Do not retry."); } // p166
  busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null }; activeCtx = ctx;
  remember('jarvis', displayText(text), 'said from another chat · ' + clock()); broadcast({ type: 'reply', text: displayText(text), meta: 'from another chat · ' + clock() });
  try { setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; }
  finally { busy = false; activeCtx = null; setStatus('idle'); }
  return 'Said it on the laptop.';
}
function handleInternal(req, res, u) {
  const json = (code, o) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(o));
  if (!internalOk(req)) { json(403, { error: 'forbidden' }); return; }
  if (req.method === 'GET' && u.pathname === '/internal/tools') { json(200, { tools: TOOLS.filter(t => MCP_TOOLS.has(t.function.name)).map(t => t.function).concat([SAY_TOOL]) }); return; }
  if (req.method === 'GET' && u.pathname === '/internal/life') { json(200, lifeSnapshot()); return; }
  if (req.method === 'GET' && u.pathname === '/internal/health') { json(200, healthSnapshot()); return; }
  if (req.method === 'POST' && u.pathname === '/internal/stt-test') { req.resume(); (async () => { const a = await S.synth('Hey Jarvis, remind me to call Sam at six. She sent the invoice and the receipt.'); const x = a.samples, rate = a.sampleRate || 22050; const n = Math.floor(x.length * 16000 / rate), y = new Float32Array(n); for (let i = 0; i < n; i++) y[i] = x[Math.floor(i * rate / 16000)] * 0.2; const t0 = Date.now(); const r = await transcribeCloud(y); return { text: r.text, cost: r.cost, ms: Date.now() - t0, engine: settings.stt || 'mini' }; })().then(r => json(200, r)).catch(e => json(500, { error: e.message })); return; }
  if (req.method === 'POST' && u.pathname === '/internal/entity') { req.resume(); const w = u.searchParams.get('do'); /* p226 tests: loopback + secret only */
    (async () => w === 'story' ? { text: await storyOf(String(u.searchParams.get('day') || localDay(Date.now() - 864e5))) } : w === 'routines' ? (learnRoutines(), { text: wsRead('routines.md') }) : w === 'greet' ? { text: homeContext() } : w === 'morning' ? { text: JSON.stringify(await morningExtras()) } : w === 'fast' ? { text: JSON.stringify(await flDecide(String(u.searchParams.get('text') || ''))) } : { error: 'story, routines or greet' })().then(r => json(200, r)).catch(e => json(500, { error: e.message })); return; }
  if (req.method === 'POST' && u.pathname === '/internal/teach-voice') { req.resume(); teachVoice().then(r => json(200, r)).catch(e => json(500, { error: e.message })); return; }
  if (req.method === 'POST' && u.pathname === '/internal/rest') { req.resume(); const on = u.searchParams.get('on') === '1';
    if (on) enterRest(String(u.searchParams.get('why') || 'asked'), u.searchParams.get('deaf') === '1'); else exitRest('test');
    json(200, { ...restPublic(), wake: wakeStateNow() }); return; }
  if (req.method === 'POST' && u.pathname === '/internal/quick') { // tests only: what an instant voice command does, run for real
    const text = String(u.searchParams.get('text') || '').slice(0, 300); req.resume();
    (async () => { const c = await composeTurn(text); if (c) return { by: 'prompt', reply: c.say || '(typed)' }; const w = await winQuick(text); return w ? { by: 'instant', reply: w } : { by: 'model', reply: null }; })()
      .then(r => json(200, r)).catch(e => json(500, { error: e.message })); return;
  }
  if (req.method === 'POST' && u.pathname === '/internal/mic-test') { req.resume(); micTest().then(r => json(200, r)).catch(e => json(500, { error: e.message })); return; }
  if (req.method === 'POST' && u.pathname === '/internal/history-clean') { // Claude's own test turns only
    const before = history.length, keep = []; for (let i = 0; i < history.length; i++) { const h = history[i]; if (h.role === 'me' && /^(System check from Claude|Earlier in your own time you decided)/.test(h.text || '')) { if (history[i + 1] && history[i + 1].role === 'jarvis') i++; continue; } if (h.role === 'jarvis' && /^Quick hearing test from Claude/.test(h.text || '')) continue; keep.push(h); }
    history.length = 0; history.push(...keep); saveHistorySoon(); broadcast({ type: 'history', items: history }); req.resume(); json(200, { removed: before - history.length }); return;
  }
  if (req.method === 'POST' && u.pathname === '/internal/own-time') { req.resume(); ownTime(true).then(d => json(200, { decision: d })).catch(e => json(500, { error: e.message })); return; }
  if (req.method === 'GET' && u.pathname === '/internal/lab-guard') { /* R2-06: pure check for the bench, runs nothing */
    const names = String(u.searchParams.get('names') || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 120);
    json(200, { refused: names.filter(n => labGate(n, { lab: true }, true)), allowed: names.filter(n => !labGate(n, { lab: true }, true)), labOk: [...LAB_OK], dryRun: [...LAB_SHOW] }); return; }
  if (req.method === 'GET' && u.pathname === '/internal/gcal-url') { const v = String(u.searchParams.get('u') || '').trim(); if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(v)) { json(400, { error: 'not a script.google.com .../exec link' }); return; }
    let c = {}; try { c = JSON.parse(fs.readFileSync(GS_CFG, 'utf8')); } catch (_) {} if (!c.key) { json(409, { error: 'no key minted' }); return; } c.url = v; fs.writeFileSync(GS_CFG + '.tmp', JSON.stringify(c), { mode: 0o600 }); fs.renameSync(GS_CFG + '.tmp', GS_CFG); console.log('calendar: script link saved'); json(200, { ok: true }); return; } /* p198 */
  if (req.method === 'GET' && u.pathname === '/internal/google-auth') { const url = gcAuthUrl(); json(url ? 200 : 409, url ? { url } : { error: 'no Google client saved yet' }); return; } /* p197 */
  if (req.method === 'POST' && u.pathname === '/internal/lab-ask') { /* R2-06: bench path B, one private lab turn through runTurn */
    let body = ''; req.on('data', d => { body += d; if (body.length > 16384) req.destroy(); });
    req.on('end', () => { let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) { json(400, { error: 'bad json' }); return; }
      const q = String(j.q || '').trim().slice(0, 4000), sid = String(j.sid || ''), as = ['voice', 'phone', 'chat'].includes(j.as) ? j.as : 'voice';
      if (!q || !/^bench-[\w-]{1,60}$/.test(sid)) { json(400, { error: 'q and a bench-* sid are needed' }); return; }
      labAsk(q, sid, as).then(r => json(200, r)).catch(e => json(500, { error: e.message })); });
    return; }
  if (req.method === 'POST' && u.pathname === '/internal/tool') {
    let body = ''; req.on('data', d => { body += d; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
      let j; try { j = JSON.parse(body); } catch (_) { json(400, { error: 'bad json' }); return; }
      const name = String(j.name || ''), args = j.arguments && typeof j.arguments === 'object' ? j.arguments : {};
      if (!MCP_TOOLS.has(name) && name !== 'jarvis_say') { json(404, { error: 'unknown tool' }); return; }
      { const lg = labGate(name, null, false, args); if (lg) { json(200, { text: lg }); return; } } /* R2-06 */
      if (ownTimeActive && !OWN_OK.has(name)) { console.log('own time: blocked ' + name + ' (bridge)'); json(200, { text: OWN_NO }); return; }
      try {
        if (busy && activeCtx && !activeCtx.lab && name !== 'jarvis_say') activeCtx.toolNow = name; /* R1-02 */
        const out = name === 'jarvis_say' ? await sayFromElsewhere(args) : await runTool(name, JSON.stringify(args), { cancelled: false, mcp: true });
        const text = typeof out === 'object' && out ? out.text : String(out);
        console.log(`mcp ${name} -> ${text.slice(0, 80)}`); json(200, { text });
      } catch (e) { json(200, { text: 'Error: ' + e.message, error: true }); }
    });
    return;
  }
  json(404, { error: 'not found' });
}

// ---- memory: before a conversation is left behind, let Jarvis save what matters to USER.md / MEMORY.md ----
// OpenClaw only runs its session-memory hook on /new or reset, which the HTTP API never sends.
let flushing = false;
async function memoryFlush(user, why, opts) {
  opts = opts || {};
  if (flushing || (!opts.force && memDirty === 0)) return { skipped: true };
  flushing = true; const n = memDirty; memDirty = 0; const t0 = Date.now();
  const ctx = { cancelled: false, user, noTools: true, abort: null };
  try {
    const r = await streamChat([{ role: 'user', content: '/think off (memory check) ' + (why || 'This conversation is ending.') +
      ' Do not call any Jarvis tools for this. Save anything durable from it now as one-line notes in the notes file for today, memory/YYYY-MM-DD.md, each starting PREF: (a lasting preference) or FACT: (a fact, plan or decision). Do not edit USER.md or MEMORY.md now; the 3:40 reflection folds the notes into them. Read that file first and skip what is already there. If nothing is worth keeping, change nothing. Reply with just OK, or "Saved: <a few words>".' }], 'fast', ctx, () => {});
    console.log(`memory flush (${why || 'end'}, ${n} turns, ${user}) ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${String(r.text).slice(0, 120)}`);
    return { text: r.text, secs: (Date.now() - t0) / 1000 };
  } catch (e) { memDirty += n; console.log('memory flush failed: ' + e.message); return { error: e.message }; }
  finally { flushing = false; }
}
setInterval(() => {
  if (memDirty > 0 && !busy && lastTurnAt && Date.now() - lastTurnAt > 45 * 60e3) memoryFlush(sessionId(), 'The owner has been quiet for a while.');
}, 5 * 60e3).unref();

// ---- OpenClaw: streaming chat-completions on the local gateway (tool loop), CLI fallback ----
async function streamChat(messages, modelKey, ctx, onDelta) {
  const tok = gwToken();
  if (!tok) throw new Error('gateway token missing from ~/.openclaw/.env');
  const ac = new AbortController(); ctx.abort = ac;
  const timer = setTimeout(() => ac.abort(), 150000);
  // the main conversation always carries the identical tool list: dropping it for one call (memory check, briefing) changed
  // the prompt's tool section and threw away DeepSeek's cache of the whole day's session twice (about 180k tokens each time)
  const sessUser = ctx.user || (ctx.test ? 'jarvis-web-test' : sessionId()), keepTools = !ctx.noTools || sessUser === sessionId();
  try {
    const r = await fetch(GATEWAY + '/v1/chat/completions', {
      method: 'POST', signal: ac.signal,
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'x-openclaw-model': MODELS[modelKey] || MODELS.fast, 'x-openclaw-message-channel': 'jarvis-voice' },
      body: JSON.stringify({ model: 'openclaw/default', stream: true, user: sessUser, messages, tools: keepTools ? TOOLS : undefined, tool_choice: keepTools ? 'auto' : undefined }),
    });
    if (!r.ok) { const e = new Error('gateway HTTP ' + r.status + ': ' + (await r.text()).replace(/\s+/g, ' ').slice(0, 160)); e.http = r.status; throw e; }
    const rd = r.body.getReader(), dec = new TextDecoder();
    let buf = '', text = '', finish = '', err = '';
    const calls = [];
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim(); if (d === '[DONE]') continue;
        let j; try { j = JSON.parse(d); } catch (_) { continue; }
        if (j.error) { err = j.error.message || JSON.stringify(j.error).slice(0, 160); continue; }
        const c = j.choices && j.choices[0]; if (!c) continue;
        const dl = c.delta || {};
        if (dl.content) { text += dl.content; onDelta(dl.content); }
        for (const tc of dl.tool_calls || []) {
          const k = tc.index || 0;
          calls[k] = calls[k] || { id: '', name: '', args: '' };
          if (tc.id) calls[k].id = tc.id;
          if (tc.function && tc.function.name) calls[k].name += tc.function.name;
          if (tc.function && tc.function.arguments) calls[k].args += tc.function.arguments;
        }
        if (c.finish_reason) finish = c.finish_reason;
      }
    }
    if (err && !text && !calls.length) throw new Error(err);
    return { text, finish, calls: calls.filter(Boolean) };
  } finally { clearTimeout(timer); ctx.abort = null; }
}
const imagePart = url => ({ type: 'image_url', image_url: { url } });
async function askAgent(text, modelKey, ctx, onDelta, images) {
  let vision = !!(images && images.length); // DeepSeek V4.1 Flash reads images; V4 Pro is text-only
  const level0 = thinkLevel(text, modelKey), level = ctx.numLow && level0 === 'high' ? 'low' : level0; /* R3-04 */
  const think = '/think ' + level;
  const pick = lastPick; lastPick = '';
  const first = `${think} [voice] ${pick ? pick + ' ' : ''}${ctx.pre || ''}${text}`;
  const messages = [{ role: 'user', content: vision ? [{ type: 'text', text: first }, ...images.map(imagePart)] : first }];
  let all = '', tools = 0;
  for (let round = 0; round < 9; round++) { // spreadsheet work takes several steps: look, query, edit, check, save
    const r = await streamChat(messages, vision ? 'fast' : modelKey, ctx, d => { all += d; onDelta(d); });
    if (ctx.cancelled) throw new Error('cancelled');
    if (r.finish !== 'tool_calls' || !r.calls.length) break;
    messages.push({ role: 'assistant', content: r.text || '', tool_calls: r.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) });
    const shots = [];
    for (const c of r.calls) {
      ctx.toolNow = c.name; const out = await runTool(c.name, c.args, ctx); tools++;
      const txt = typeof out === 'object' && out ? out.text : String(out);
      if (out && out.image) shots.push(out.image);
      console.log(`tool ${c.name} -> ${txt.slice(0, 80)}`);
      messages.push({ role: 'tool', tool_call_id: c.id, content: txt });
    }
    // OpenClaw ignores images inside tool results, so camera pictures follow as a user message (tested 2026-11-14)
    if (shots.length) { vision = true; messages.push({ role: 'user', content: [{ type: 'text', text: '(camera picture)' }, ...shots.map(imagePart)] }); }
    if (all && !/\s$/.test(all)) { all += ' '; onDelta(' '); }
  }
  return { reply: all.trim(), model: FLASH, tools, level };
}
function askAgentCli(text, modelKey, ctx) {
  const prompt = '[voice] ' + text;
  const args = ['agent', '--session-id', sessionId(), '--message', prompt, '--json', '--timeout', '120', '--model', MODELS[modelKey] || MODELS.fast];
  return new Promise((resolve, reject) => {
    const p = spawn(OPENCLAW, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    ctx.agent = p;
    let out = '', err = '';
    const killer = setTimeout(() => p.kill('SIGTERM'), 135000);
    p.stdout.on('data', d => { out += d; if (out.length > 8e6) p.kill('SIGTERM'); });
    p.stderr.on('data', d => { err += d; if (err.length > 1e5) err = err.slice(-5e4); });
    p.on('error', e => { clearTimeout(killer); reject(e); });
    p.on('close', code => {
      clearTimeout(killer); ctx.agent = null;
      if (ctx.cancelled) return reject(new Error('cancelled'));
      const i = out.indexOf('{'), j = out.lastIndexOf('}');
      if (i < 0 || j < i) return reject(new Error('agent exit ' + code + ': ' + (err.trim().split('\n').pop() || 'no output').slice(0, 200)));
      try {
        const d = JSON.parse(out.slice(i, j + 1));
        const payloads = (d.result && d.result.payloads) || [];
        let reply = payloads.map(x => x && x.text).filter(Boolean).join('\n').trim();
        const meta = (d.result && d.result.meta) || {};
        if (!reply) reply = String(meta.finalAssistantVisibleText || '').trim();
        resolve({ reply: reply || '(no reply)', model: meta.agentMeta && meta.agentMeta.model, tools: 0 });
      } catch (e) { reject(new Error('could not parse agent output')); }
    });
  });
}

// ---- speaking while the reply streams in ----
function playFile(file, ctx) {
  return new Promise(resolve => {
    const p = spawn('pw-play', [file], { stdio: ['ignore', 'ignore', 'pipe'] });
    ctx.player = p; let err = '';
    p.stderr.on('data', d => err += d);
    p.on('error', e => { ctx.player = null; resolve({ ok: false, err: String(e.message) }); });
    p.on('close', code => { ctx.player = null; resolve({ ok: code === 0 || ctx.cancelled, err: err.slice(0, 200) }); });
  });
}
function bodyLanguage(name) { // the room camera as Jarvis's head: only when someone is home, never in quiet hours
  const someoneThere = presence.home === true || camState.people === true; // phone on the home Wi-Fi, or the camera sees someone
  if (settings.gestures === false || !CAM.configured() || inQuietHours() || !someoneThere) { console.log(`gesture skipped: ${name} (${settings.gestures === false ? 'turned off' : inQuietHours() ? 'quiet hours' : !someoneThere ? 'nobody home' : 'no camera'})`); return; }
  CAM.gesture(name).then(ok => { if (ok) console.log('gesture: ' + name); }).catch(e => console.log('gesture failed:', e.message));
}
const HOLD_LINE_RE = /^(?:Give me a second|One moment|Let me check|Still on it, nearly there|Nearly there|Checking the weather|Looking it up|Let me think back|Putting it on screen)\.?$/; /* R2-05 */
class Speaker {
  constructor(ws, opts, ctx) {
    if (opts && opts.speak && rest.on && rest.why === 'silent' && !CT.active) { opts = { ...opts, speak: false }; console.log('silent mode: kept the laptop speakers quiet'); } // p155
    if (opts && opts.speak && typeof phoneEarOn === 'function' && phoneEarOn()) { const pw = [...phoneEarWs].find(w => w.readyState === 1); opts = { ...opts, speak: false, playHere: opts.playHere || !!pw }; if (!ws && pw) ws = pw; console.log('phone earphones: laptop speakers quiet, sent to his ears'); } /* p204 */
    this.ws = ws; this.opts = opts; this.ctx = ctx; this.remote = OR_VOICES.has(opts.voice);
    this.buf = ''; this.jobs = []; this.real = 0; this.chars = 0; this.ended = false; this.wake = null; this.first = true; this.warned = false;
    this.t0 = Date.now(); this.firstAudioMs = null; this.playErr = '';
    this.done = this.loop();
  }
  poke() { if (this.wake) { const w = this.wake; this.wake = null; w(); } }
  push(delta) { this.buf += delta; this.cut(false); }
  ack(a) { if (a) { this.jobs.push({ pre: true, audio: Promise.resolve(a) }); this.poke(); } }
  end() { this.cut(true);
    if (this.capped && /[A-Za-z]/.test(this.overflow || '')) { moreLater = { text: this.overflow.trim(), at: Date.now() }; console.log(`speaker: capped at ${this.chars} chars, ${this.overflow.length} kept for "more"`);
      if (!/more\?\s*$/i.test(this.lastSaid || '')) { const job = { text: 'Want more?', gestures: [], orbG: null, audio: this.remote ? remoteTTS('Want more?', this.opts.voice).catch(e => ({ err: e })) : null }; this.real++; this.jobs.push(job); } }
    this.ended = true; this.poke(); }
  cut(final) {
    for (;;) {
      // first chunk as soon as there is one sentence (fast start); later chunks bigger (smoother delivery, fewer requests)
      const minLen = this.real === 0 ? 8 : this.real === 1 && this.clause ? 40 : 160; /* R2-05 */
      const re = /[.!?…]+["'”’)\]]*\s+|\n+/g; let m, idx = -1;
      while ((m = re.exec(this.buf))) { const e = m.index + m[0].length; if (e >= minLen) { idx = e; break; } }
      if (idx < 0 && this.real === 0 && this.buf.length >= 48) { /* R2-05: was 90 */ // long first sentence: start speaking at a comma
        const c = /[,;:\u2014\u2013]\s/g; let cm; while ((cm = c.exec(this.buf))) { if (cm.index >= 24) { idx = cm.index + cm[0].length; this.clause = true; break; } /* R2-05: was 40 */ }
      }
      if (idx < 0) break;
      this.enqueue(this.buf.slice(0, idx)); this.buf = this.buf.slice(idx);
    }
    if (final && this.buf.trim()) { this.enqueue(this.buf); this.buf = ''; }
  }
  enqueue(raw) {
    if (this.chars >= MAX_SPOKEN_CHARS) return;
    const orbG = orbGestureFor(raw); // M2: the HUD orb performs the tag (visual only)
    const gestures = []; raw = String(raw).replace(GEST_RE, (m, g) => { gestures.push(g.toLowerCase().replace(' ', '')); return ''; });
    if (gestures.length) console.log(`gesture tag: ${gestures.join(',')} (room speaker ${this.opts.speak ? 'on' : 'off'}, phone audio ${this.opts.playHere ? 'on' : 'off'})`);
    let t = cleanForSpeech(String(raw).replace(BRACE_CUE, '[$1]'), this.remote);
    if (!/[A-Za-z0-9]/.test(stripTags(t))) return;
    if (this.capped) { this.overflow = (this.overflow || '') + ' ' + t; return; } /* p240: past the cap, keep it for "more" */
    const cap = this.ctx && this.ctx.deep ? MAX_SPOKEN_CHARS : Math.max(120, Number(settings.spokenCap) || 280);
    if (this.chars + t.length > cap && this.real > 0) { this.capped = true; this.overflow = t; return; }
    if (this.chars + t.length > cap) { const cut = t.slice(0, cap - this.chars).replace(/[^.!?]*$/, ''); if (cut.length > 40) { this.capped = true; this.overflow = t.slice(cut.length); t = cut; } }
    this.lastSaid = t;
    this.chars += t.length;
    if (/^\W*nothing\W*$/i.test(stripTags(t).trim())) { console.log('speaker: dropped a NOTHING line'); return; } /* p210 */
    const job = { text: t, gestures, orbG, audio: this.remote ? remoteTTS(t, this.opts.voice).catch(e => ({ err: e })) : null };
    job.hold = HOLD_LINE_RE.test(stripTags(t).trim()); if (!job.hold) this.real++; this.jobs.push(job); /* R2-05 */ this.poke();
  }
  async loop() {
    let i = 0;
    for (;;) {
      if (this.ctx.cancelled) return;
      if (i >= this.jobs.length) { if (this.ended) return; await new Promise(r => { this.wake = r; }); continue; }
      const job = this.jobs[i++];
      let a;
      if (job.pre) a = await job.audio;
      else if (this.remote) {
        a = await job.audio;
        if (a.err) {
          if (!this.warned) { send(this.ws, { type: 'info', message: 'Cloud voice failed (' + a.err.message + '); using the local voice.' }); this.warned = true; }
          a = await localSynthText(job.text);
        }
      } else a = await localSynthText(job.text);
      if (this.ctx.cancelled) return;
      if (!a.samples.length) continue;
      if (this.first) { this.first = false; this.firstAudioMs = Date.now() - this.t0; setStatus('speaking'); }
      if (!this.wordsAt && !job.pre && !job.hold) this.wordsAt = Date.now(); /* R2-05: real first audio */
      broadcast({ type: 'env', step: 40, levels: envelope(a.samples, a.sampleRate) });
      if (job.orbG) broadcast({ type: 'orb', gesture: job.orbG }); // M2: HUD orb gesture, in step with the voice
      const buf = wav16(a.samples, a.sampleRate);
      if (this.opts.playHere) send(this.ws, { type: 'audio', wav: buf.toString('base64') });
      if ((this.opts.speak || this.opts.playHere) && job.gestures && job.gestures.length) bodyLanguage(job.gestures[0]);
      if (this.opts.speak) {
        const f = path.join(os.tmpdir(), 'jw-' + crypto.randomBytes(6).toString('hex') + '.wav');
        fs.writeFileSync(f, buf, { mode: 0o600 });
        const r = await playFile(f, this.ctx);
        fs.unlink(f, () => {});
        if (!r.ok) { this.playErr = r.err || 'speaker playback failed'; return; }
      } else if (this.opts.playHere) {
        await new Promise(r => setTimeout(r, Math.max(0, a.samples.length / a.sampleRate * 1000 - 150)));
      }
    }
  }
}

// ---- settings (greeting, away mode, the voice used for camera-triggered speech) ----
const SETTINGS_FILE = path.join(dir, '.settings.json');
let settings = { greet: true, greetGapMin: 30, away: false, voice: 'Charon', briefOnArrival: true, location: cfg('HOME_CITY', ''), lastBrief: '',
  autoAway: true, presenceIp: cfg('PRESENCE_IP', ''), /* your phone's Tailscale IP: home when it answers */ awayAfterMin: 20, quietStart: 23, quietEnd: 7, wake: false, wakeQuiet: false,
  humor: 75, camStyle: 'butler', camChat: 'balanced', camGreetGapMin: 10, checkinMin: 20, visitorTalk: true, gestures: true, faceTrack: false };
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch (_) { /* defaults */ }
function setSettings(patch) { patch = awayArmPatch(patch); /* R2-04 */
  settings = { ...settings, ...patch };
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 1), { mode: 0o600 }); } catch (_) { /* ignore */ }
  broadcast({ type: 'settings', settings: settingsPublic() });
}

// ---- Web Push to installed Jarvis apps (RFC 8291 aes128gcm + VAPID). Payloads are encrypted for the device;
// the push service (Apple/Google) only relays ciphertext. Keys live in .vapid.json, devices in .push-subs.json (0600).
const VAPID_FILE = path.join(dir, '.vapid.json');
const SUBS_FILE = path.join(dir, '.push-subs.json');
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function loadVapid() {
  try { const v = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); if (v.publicKey && v.privateJwk) return v; } catch (_) { /* create */ }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const v = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), privateJwk: privateKey.export({ format: 'jwk' }) };
  fs.writeFileSync(VAPID_FILE, JSON.stringify(v), { mode: 0o600 });
  return v;
}
const VAPID = loadVapid();
const VAPID_PRIV = crypto.createPrivateKey({ key: VAPID.privateJwk, format: 'jwk' });
let pushSubs = [];
try { pushSubs = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch (_) { /* none yet */ }
const saveSubs = () => { try { fs.writeFileSync(SUBS_FILE, JSON.stringify(pushSubs), { mode: 0o600 }); } catch (_) { /* ignore */ } };
function vapidAuth(endpoint) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const c = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUBLIC_URL }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + c), { key: VAPID_PRIV, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${h}.${c}.${b64u(sig)}, k=${VAPID.publicKey}`;
}
function encryptPush(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPub), salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const ci = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([ci.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), ci.final(), ci.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = asPub.length;
  return Buffer.concat([head, asPub, ct]);
}
async function pushAll(msg) { // msg: { title, body, tag, url, urgent }
  const data = JSON.stringify(msg); let sent = 0;
  for (const sub of [...pushSubs]) {
    try {
      const r = await fetch(sub.endpoint, { method: 'POST', body: encryptPush(sub, data), headers: {
        Authorization: vapidAuth(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: msg.urgent ? 'high' : 'normal' } });
      if (r.status === 404 || r.status === 410) { pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint); saveSubs(); }
      else if (r.ok) sent++;
      else console.log('push HTTP', r.status, (await r.text()).replace(/\s+/g, ' ').slice(0, 120));
    } catch (e) { console.log('push failed:', e.message); }
  }
  if (pushSubs.length) console.log(`push "${msg.tag || ''}" sent to ${sent}/${pushSubs.length} device(s)`);
  return sent;
}
function addPushSub(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return false;
  pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint);
  pushSubs.push({ endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }, added: Date.now() });
  while (pushSubs.length > 10) pushSubs.shift();
  saveSubs(); return true;
}

// ---- fast data for briefings: fetched here in parallel (about 1 s) instead of by the agent's tools (about 40 s) ----
// Open-Meteo (free, no key; only the city name/coordinates are sent) and Google News RSS (no key).
const WMO = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Freezing fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
  56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow',
  75: 'Heavy snow', 77: 'Snow grains', 80: 'Rain showers', 81: 'Rain showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail' };
let geoCache = null;
async function getJson(u, ms) { const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms || 6000); try { const r = await fetch(u, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); } finally { clearTimeout(t); } }
async function geocode(name) {
  if (geoCache && geoCache.name === name) return geoCache.place;
  const j = await getJson('https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&name=' + encodeURIComponent(name));
  const p = j.results && j.results[0]; if (!p) throw new Error('unknown place ' + name);
  geoCache = { name, place: { name: p.name, lat: p.latitude, lon: p.longitude, cc: p.country_code || 'US', admin: p.admin1 || '' } };
  return geoCache.place;
}
async function fetchWeather(name) {
  const p = await geocode(name);
  const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${p.lat}&longitude=${p.lon}&timezone=auto&forecast_days=1` +
    '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m,precipitation' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,weather_code');
  const c = j.current || {}, d = j.daily || {}, hm = s => s ? new Date(s).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' }) : '?';
  return { place: p.name, cc: p.cc, now: WMO[c.weather_code] || 'Mixed', temp: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature),
    wind: Math.round(c.wind_speed_10m), hum: Math.round(c.relative_humidity_2m), precipNow: c.precipitation,
    hi: Math.round((d.temperature_2m_max || [])[0]), lo: Math.round((d.temperature_2m_min || [])[0]), pop: (d.precipitation_probability_max || [])[0],
    day: WMO[(d.weather_code || [])[0]] || '', sunrise: hm((d.sunrise || [])[0]), sunset: hm((d.sunset || [])[0]) };
}
async function fetchHeadlines(cc, n) {
  const c = String(cc || 'US').toUpperCase();
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(`https://news.google.com/rss?hl=en-${c}&gl=${c}&ceid=${c}:en`, { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64)' } });
    const x = await r.text();
    return x.split('<item>').slice(1, 1 + (n || 5)).map(it => unxml((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim()).filter(Boolean);
  } finally { clearTimeout(t); }
}
// ---- AI news: the AI Search newsletter (aisearch.substack.com, weekly). The feed mixes podcast posts (short) with the
// newsletter (long, one paragraph per story ending in "Read more"); we take the newest newsletter and split it into stories.
const AI_FEED = 'https://aisearch.substack.com/feed';
let aiNewsCache = { at: 0, data: null };
const decodeEnt = t => unxml(String(t || '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&nbsp;/g, ' '));
async function fetchAiNews(n) {
  if (aiNewsCache.data && Date.now() - aiNewsCache.at < 3600e3) return { ...aiNewsCache.data, stories: aiNewsCache.data.stories.slice(0, n || 6) };
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(AI_FEED, { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) JarvisBriefing' } });
    if (!r.ok) throw new Error('AI Search feed HTTP ' + r.status);
    const x = await r.text();
    const cdata = (it, tag) => ((it.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`)) || [])[1] || '');
    const items = x.split('<item>').slice(1).map(it => ({ title: decodeEnt(cdata(it, 'title')).trim(), link: cdata(it, 'link').trim(), date: cdata(it, 'pubDate').trim(), html: cdata(it, 'content:encoded') }));
    const post = items.find(i => i.html.length > 3000) || items[0];
    if (!post) throw new Error('AI Search feed is empty');
    const text = decodeEnt(post.html.replace(/<a[^>]*>\s*Read more\s*<\/a>/gi, ' §§ ').replace(/<\/(p|li|h\d)>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
    const stories = text.split('§§').map(c => c.trim()).filter(c => c.length > 40 && !/sponsor|subscribe|thanks for reading|^meet |try it today|use code/i.test(c.slice(0, 120)))
      .map(c => { const sents = c.split(/(?<=[.!?])\s+(?=[A-Z"“‘'])/); return { headline: sents[0].trim(), detail: (sents[1] || '').trim() }; });
    const data = { title: post.title, link: post.link, date: post.date ? new Date(post.date).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }) : '', stories };
    aiNewsCache = { at: Date.now(), data };
    return { ...data, stories: stories.slice(0, n || 6) };
  } finally { clearTimeout(t); }
}

const weatherLines = w => [`${w.place}: ${w.now}, ${w.temp}°C (feels like ${w.feels}°C)`,
  `High ${w.hi}°C · Low ${w.lo}°C${w.pop != null ? ' · ' + w.pop + '% chance of precipitation' : ''}`,
  `Wind ${w.wind} km/h · Humidity ${w.hum}% · Sunrise ${w.sunrise} · Sunset ${w.sunset}`];

/* ---- C3 (QOL): weather for the app's morning card, 7:30 to 9:00 on weekdays; cached 20 min; display only (no model, no speech, no push) ---- */
let morningWx = { at: 0, w: null };
function morningWindow(d) { d = d || new Date(); const wd = d.getDay(), m = d.getHours() * 60 + d.getMinutes(); return wd >= 1 && wd <= 5 && m >= 450 && m < 540; }
function morningWear(w) { const f = Number(w.feels), wet = Number(w.pop) >= 50 || /rain|drizzle|shower|snow|thunder/i.test(String(w.day || '') + ' ' + String(w.now || ''));
  let t = f <= -15 ? 'Heavy coat, hat and gloves' : f <= -5 ? 'Winter coat and gloves' : f <= 5 ? 'Warm jacket' : f <= 14 ? 'Light jacket' : f <= 21 ? 'A light layer' : 'T-shirt weather';
  if (wet) t += f <= 1 ? ', and boots' : ', and an umbrella'; return t; }
async function morningCard() {
  if (!morningWindow()) return { type: 'morning', off: true };
  if (Date.now() - morningWx.at > 20 * 60e3) { const old = morningWx.w; morningWx = { at: Date.now(), w: old };
    try { morningWx.w = await fetchWeather(settings.location || cfg('HOME_CITY', '')); } catch (e) { console.log('morning card: weather failed (' + e.message + ')'); } }
  const w = morningWx.w;
  return { type: 'morning', at: Date.now(), wx: w ? { temp: w.temp, feels: w.feels, now: w.now, hi: w.hi, lo: w.lo, pop: w.pop, wear: morningWear(w) } : null };
}
// kind: 'briefing' (weather + day + headlines) or 'weather'
async function briefingTurn(source, ws, opts, kind) {
  kind = kind || 'briefing';
  if (busy) { if (ws) send(ws, { type: 'error', message: 'Busy, try again in a moment.' }); return; }
  busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, test: !!(opts && opts.test), noTools: true }; activeCtx = ctx; if (rest.on && !ctx.test) exitRest('a briefing'); // the note is already on screen: no tool round trips
  const out = ctx.test ? (x => send(ws, x)) : broadcast; // test runs stay private
  let sp = null;
  try {
    const now = new Date(), h = now.getHours(), t0 = Date.now();
    const part = h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
    const when = now.toLocaleString('en-CA', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const label = kind === 'weather' ? 'Weather' : source === 'camera' ? 'Morning briefing (you walked in)' : 'Briefing';
    if (!(opts && opts.said)) { if (!ctx.test) remember('me', label); out({ type: 'transcript', text: label }); }
    setStatus('thinking');
    const o = opts || {}, voice = o.voice || settings.voice;
    sp = new Speaker(ws, { speak: o.speak !== false, playHere: !!o.playHere, voice }, ctx); sp.ack(pickAck(voice));
    const [wR, nR, aR, xR] = await Promise.allSettled([fetchWeather(settings.location), kind === 'briefing' ? fetchHeadlines((geoCache && geoCache.place.cc) || 'CA', 5) : Promise.resolve([]), kind === 'briefing' ? fetchAiNews(5) : Promise.resolve(null), kind === 'briefing' ? morningExtras() : Promise.resolve(null)]);
    const xt = xR.status === 'fulfilled' ? xR.value : null; /* p227 */
    const w = wR.status === 'fulfilled' ? wR.value : null, news = nR.status === 'fulfilled' ? nR.value : [], ai = aR.status === 'fulfilled' && aR.value && aR.value.stories.length ? aR.value : null;
    if (aR.status === 'rejected') console.log('AI news: ' + aR.reason.message);
    const dataMs = Date.now() - t0;
    let prompt;
    if (w) {
      const lines = ['WEATHER', ...weatherLines(w)];
      if (kind === 'briefing') { lines.push('', 'TODAY', now.toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric' })); if (xt) { if (xt.cal) lines.push('', 'CALENDAR', ...xt.cal.split('; ').map(x => '• ' + x)); if (xt.gym) lines.push('', 'GYM', '• ' + xt.gym); if (xt.money) lines.push('', 'MONEY', '• ' + xt.money); if (xt.atrioc) lines.push('', 'ATRIOC CLIPS', `• ${xt.atrioc.title} (${xt.atrioc.short ? 'short' : 'video'}, ${xt.atrioc.age})${xt.atrioc.gist ? ': ' + xt.atrioc.gist : ''}`); if (xt.aisearch) lines.push('', 'AI SEARCH (video)', `• ${xt.aisearch.title}: ${xt.aisearch.gist}`); } if (news.length) lines.push('', 'HEADLINES', ...news.map(x => '• ' + x)); if (ai) lines.push('', `AI NEWS · AI Search, ${ai.date}`, ...ai.stories.map(x => '• ' + x.headline)); }
      setScreen({ kind: 'note', title: kind === 'weather' ? `Weather · ${w.place}` : `Good ${part}`, text: lines.join('\n') });
      prompt = kind === 'weather'
        ? `[briefing] It is ${when}. The weather is already on the laptop screen; do not call any tools. Data: ${weatherLines(w).join('; ')}; today generally ${w.day}. Reply with one or two natural spoken sentences: what it's like now and what to expect, plus one practical tip (coat, umbrella...) if it fits.`
        : `[briefing] It is ${when}. The briefing is already on the laptop screen as a note; do not call any tools. Weather: ${weatherLines(w).join('; ')}; today generally ${w.day}. Headlines: ${news.join(' | ') || 'none available'}. ${ai ? `AI news from this week's AI Search newsletter (${ai.date}): ${ai.stories.map(x => x.headline + (x.detail ? ' ' + x.detail : '')).join(' | ')}. ` : ''}` +
          (xt ? `His day: calendar today: ${xt.cal || 'nothing'}. Gym: ${xt.gym || 'no session today'}. Money: ${xt.money || 'no data'}. Atrioc Clips (his geopolitics source), newest: ${xt.atrioc ? `"${xt.atrioc.title}", a ${xt.atrioc.short ? 'short' : 'video'} from ${xt.atrioc.age}${xt.atrioc.gist ? '. What it says: ' + xt.atrioc.gist : ''}${xt.atrioc.play ? '. It plays on the screen right after you finish' : '. He can say play it'}` : 'nothing new'}. AI Search's newest video: ${xt.aisearch ? `"${xt.aisearch.title}" (${xt.aisearch.age}). What it says: ${xt.aisearch.gist}` : 'nothing new'}. ` : '') +
          `Reply with a quick spoken ${part} rundown of about 30 seconds (80 to 100 words), in this order: weather with a practical tip if it fits, what is on today (calendar and the gym, or that the day is open), how much money is left this week, then what Atrioc's newest clip actually says in one sentence (and that he can say play it, unless it plays by itself), then the single most interesting AI story in one sentence, from AI Search's newest video if there is one${ai ? ', else from the AI Search newsletter' : ''} (say it is from AI Search). Tight and warm, no filler, no list voice. Skip anything that has no data instead of saying it is missing.`;
    } else {
      prompt = `[briefing] It is ${when}. Get the current weather for ${settings.location} (weather skill)${kind === 'briefing' ? ' and two notable headlines (web search); put the details on the laptop screen as a note' : ''}, then reply with a short warm spoken summary.`;
    }
    let shown = '';
    const r = await askAgent(prompt, 'quick', ctx, d => { shown += d; out({ type: 'reply_delta', text: displayText(shown) }); sp.push(d); });
    const reply = displayText(r.reply) || '(no reply)';
    const meta = `${kind} · data ${(dataMs / 1000).toFixed(1)}s · total ${((Date.now() - t0) / 1000).toFixed(1)}s`;
    if (!ctx.test) remember('jarvis', reply, meta); out({ type: 'reply', text: reply, meta });
    sp.end(); await sp.done;
    console.log(`${kind} (${source}) ok data=${dataMs}ms total=${Date.now() - t0}ms tools=${r.tools}`);
    if (xt && xt.atrioc && !ctx.test && !ctx.cancelled) { briefVideo = { ...xt.atrioc, at: Date.now() }; if (xt.atrioc.play) setTimeout(() => { if (!busy) showOnScreen({ kind: 'youtube', url: 'https://www.youtube.com/watch?v=' + xt.atrioc.id, title: xt.atrioc.title }).catch(() => {}); }, 800); } /* p227 */
  } catch (e) {
    if (sp) { ctx.cancelled = true; sp.end(); }
    if (!ctx.cancelled) { console.log(kind + ' failed:', e.message); broadcast({ type: 'error', message: (kind === 'weather' ? 'Weather' : 'Briefing') + ' failed: ' + e.message }); }
  } finally { busy = false; activeCtx = null; setStatus('idle'); }
}
const todayStr = () => new Date().toLocaleDateString('en-CA');
const settingsPublic = () => ({ greet: settings.greet, away: settings.away, greetGapMin: settings.greetGapMin, camera: CAM.configured(),
  autoAway: settings.autoAway, quietStart: settings.quietStart, quietEnd: settings.quietEnd,
  briefOnArrival: settings.briefOnArrival, location: settings.location, pushDevices: pushSubs.length,
  wake: !!settings.wake, wakeQuiet: !!settings.wakeQuiet, wakeState: wakeStateNow(),
  humor: settings.humor, camStyle: settings.camStyle, camChat: settings.camChat, visitorTalk: settings.visitorTalk !== false, convo: settings.convo !== false, bargeIn: settings.bargeIn !== false, ears: settings.ears !== false,
  ownTime: settings.ownTime !== false, lookAround: settings.lookAround !== false, curious: settings.curious !== false, goodnight: settings.goodnight !== false, phoneChat: settings.phoneChat !== false, seeWhileTalking: settings.seeWhileTalking !== false,
  sfx: settings.sfx !== false, sfxVolume: typeof settings.sfxVolume === 'number' ? settings.sfxVolume : 1 });


// ---- the camera watching the room ----
// ---- rest mode: a dark, still kiosk screen (and no listening when nobody is around) to keep the laptop cool ----
const rest = { on: false, why: '', deaf: false, since: 0 };
let lastMotionAt = 0, lastTouchAt = 0, hotSince = 0, lastHeatAsk = 0, restTemp = readTemp();
function readTemp() { // the CPU package temperature (k10temp Tctl on this AMD laptop)
  try { for (const d of fs.readdirSync('/sys/class/hwmon')) { const b = '/sys/class/hwmon/' + d; let n = ''; try { n = fs.readFileSync(b + '/name', 'utf8').trim(); } catch (_) { continue; }
    if (n === 'k10temp' || n === 'coretemp') return Math.round(Number(fs.readFileSync(b + '/temp1_input', 'utf8')) / 1000); } } catch (_) { /* no sensor */ }
  return null;
}
function restPublic() { const cooled = !rest.on && rest.cooled ? rest.cooled : undefined; if (cooled) rest.cooled = null; return { type: 'rest', on: rest.on, why: rest.why, silent: rest.on && rest.why === 'silent', ...(cooled ? { cooled } : {}), deaf: rest.deaf && !clapsOn(), temp: restTemp, night: inQuietHours() }; }
// ---- p152: the guided double clap test ----
const CT = { active: false, abort: false, win: null, cands: [], msgs: [] };
const CT_FILL = 'Here is a little story to keep me talking. Tea was first drunk in China thousands of years ago, as a medicine more than a pleasure. Traders carried the leaves along mountain roads, packed into hard bricks that could even be used as money. Centuries later it reached Europe, where it was so expensive that people kept it in locked wooden boxes. Today more tea is drunk around the world than any other drink except water, and every country has its own way of making it.';
async function ctSay(text) { // speak one line through the laptop speakers as Jarvis
  const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; busy = true; activeCtx = ctx;
  try { const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; }
  catch (e) { console.log('clap test: speech failed: ' + e.message); } finally { busy = false; activeCtx = null; setStatus('idle'); }
}
const ctWait = ms => new Promise(r => setTimeout(r, ms));
function ctWake(k) { // the wake listener hands every wake to the test while it runs
  if (k !== 'CLAP' || !CT.win || CT.win.hit) return;
  CT.win.hit = Date.now(); const c = activeCtx;
  if (CT.win.talk && busy && c) { c.cancelled = true; try { if (c.player) c.player.kill('SIGTERM'); if (c.abort) c.abort.abort(); } catch (_) { /* gone */ } }
  if (CT.win.done) CT.win.done();
}
async function ctRound(n, spot, talk) {
  const w = { n, spot, talk, hit: 0, opened: 0, done: null }; CT.cands = []; CT.msgs = [];
  if (!talk) { await ctSay(`Round ${n}. Double clap now.`); CT.win = w; w.opened = Date.now(); await new Promise(r => { w.done = r; setTimeout(r, 7000); }); }
  else { await ctSay(`Round ${n}. I will keep talking. Double clap to cut me off.`); CT.win = w; w.opened = Date.now();
    const speech = ctSay(CT_FILL); await Promise.race([speech, new Promise(r => { w.done = r; setTimeout(r, 25000); })]); await speech; }
  CT.win = null;
  const row = { n, spot, kind: talk ? 'while talking' : 'quiet', hit: !!w.hit, ms: w.hit ? w.hit - w.opened : null, candidates: CT.cands.slice(0, 40), detector: CT.msgs.slice(0, 10) };
  console.log(`clap test: round ${n} (${spot}, ${row.kind}): ${row.hit ? 'hit in ' + row.ms + ' ms' : 'missed'}, ${row.candidates.length} candidate(s)`);
  return row;
}
async function clapTestRun() {
  const spots = ['right by the laptop', 'in the middle of the room', 'at the far side of the room', 'off to one side, facing away from the laptop'];
  const rows = []; let n = 0;
  try {
    await ctSay('Clap test. Sixteen rounds, about six minutes. I will tell you where to stand. In the quiet rounds, double clap when I say now. In the talking rounds, double clap while I am talking, to cut me off.');
    for (const spot of spots) {
      if (CT.abort) break; await ctSay(`Next spot: ${spot}. Take a few seconds to get there.`); await ctWait(5000);
      for (const talk of [false, true, false, true]) { if (CT.abort) break; rows.push(await ctRound(++n, spot, talk)); await ctWait(1500); }
    }
    const q = rows.filter(r => r.kind === 'quiet'), t = rows.filter(r => r.kind === 'while talking'), hit = a => a.filter(r => r.hit).length;
    const ctDir = path.join(dir0(), 'clap-tests'); try { fs.mkdirSync(ctDir, { recursive: true, mode: 0o700 }); } catch (_) { /* exists */ }
    const file = path.join(ctDir, new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), aborted: CT.abort, quiet: `${hit(q)}/${q.length}`, talking: `${hit(t)}/${t.length}`, rows }, null, 1), { mode: 0o600 });
    console.log(`clap test: done, quiet ${hit(q)}/${q.length}, while talking ${hit(t)}/${t.length}, saved ${file}`);
    await ctSay(CT.abort ? 'Clap test stopped.' : `That is the test done. Quiet rounds: ${hit(q)} of ${q.length}. While I was talking: ${hit(t)} of ${t.length}. Claude will look at the results and tune me.`);
  } finally { CT.active = false; CT.abort = false; CT.win = null; }
}
const dir0 = () => dir;
function clapTestOp(a) {
  if (a.op === 'stop') { if (!CT.active) return 'No clap test is running.'; CT.abort = true; if (CT.win && CT.win.done) CT.win.done(); return 'Stopping the clap test after this round.'; }
  if (CT.active) return 'The clap test is already running.';
  if (inQuietHours()) return 'Not at night: the clap test is loud. Offer to run it tomorrow.';
  if (!wakeL) return 'The clap listener is not running right now (the mic is off or I am resting), so the test cannot run.';
  if (rest.on) exitRest('clap test');
  CT.active = true; CT.abort = false; setTimeout(() => clapTestRun().catch(e => { console.log('clap test failed: ' + e.message); CT.active = false; }), 3000);
  return 'Starting the clap test in a few seconds: say one short line that it is starting, nothing else. It runs by itself from there.';
}
const SILENT_RE = /^(?:(?:ok(?:ay)?|alright|right|jarvis|please|can you|could you|you can|now|just)[\s,]+)*(?:go(?:ing)?(?: (?:to|on|into|in))? (?:sleep|silent|quiet|dark|mute)(?: mode)?|(?:turn on |put on |enable |start |switch to |go into |activate )?(?:the )?(?:sleep|silent|silence|quiet|mute|muted) mode|sleep|silence|hush|shush|sh+|quiet|be quiet|keep quiet|mute|mute yourself|mute your mic|mute the mic|stop listening|go dark)(?:[\s,]+(?:please|now|jarvis|for (?:now|a while|a bit|a minute|a few minutes)))*[\s.!?]*$/i;
let silentAsk = 0; // p153 asked first; p159: never asks now (the owner: "it should not ask for approval to sleep mode, just go to sleep")
function energyNote(d) { // p180: the owner 2026-11-24: "same vibe still, low energy at night, but high in the evening like 5 to 9" (weekdays he is at work; weekends all day)
  d = d || new Date(); const h = d.getHours(), wkend = d.getDay() === 0 || d.getDay() === 6;
  if (h >= 17 && h < 21) return '(Energy right now: HIGH. It is his evening, prime time: full energy, quick, playful, react out loud, jokes welcome.)';
  if (wkend && h >= 10 && h < 17) return '(Energy right now: HIGH. Weekend daytime: full energy.)';
  if (h >= 23 || h < 6) return '(Energy right now: LOW, late night. One easy line. No question unless he asked one. Never describe the flat, the lights, the camera or watching him.)' + (h < 5 ? ` (It is after midnight: when he says tomorrow he means this coming morning, ${d.toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric' })}. For alarms and wake-ups, read back the exact day and time.)` : ''); /* R3-03, p211 */
  if (h >= 21 || h < 6) return '(Energy right now: LOW. Late: same style and humor, but chill late night stream energy: softer, slower, fewer and quieter jokes, no shouting reactions.)';
  return '(Energy right now: MEDIUM. Normal energy, relaxed.)';
}
const LEAVE_RE = /\b(leaving|heading out|head out|running late|gotta go|got to go)\b/i, DRIVE_RE = /\b(driving|in the car|quick(?:ly)?|in a (?:rush|hurry))\b/i, NUM_RE = /\b(revenue|price|how much|compare|side by side|vs|numbers?)\b/i, /* R3-02, R3-04 */ DEEP_RE = /\b(explain|go deep|deep dive|in detail|tell me more|elaborate|break (?:it|this|that) down|walk me through)\b/i, BED_RE = /\b(good ?night|gn|heading to bed|going to bed|off to bed)\b/i;
let moreLater = null; /* p240: the unsaid rest of the last spoken reply */
function moreQuick(text) { const t = String(text || '').trim().toLowerCase(); if (!moreLater || Date.now() - moreLater.at > 5 * 60e3 || t.split(/\s+/).length > 6) return '';
  if (!/^\W*(?:jarvis\W*)?(yes|yeah|yep|sure|ok(ay)?|more|go on|go ahead|tell me more|keep going|continue|and\??$|the rest|want more|haan)\b/.test(t)) return '';
  const all = moreLater.text, cap = Math.max(100, (Number(settings.spokenCap) || 280) - 30); let part = all;
  if (all.length > cap + 40) { part = all.slice(0, cap).replace(/[^.!?]*$/, ''); if (part.length < 60) part = all.slice(0, cap); }
  const rest = all.slice(part.length).trim(); moreLater = rest ? { text: rest, at: Date.now() } : null;
  return part.trim() + (rest ? ' Want more?' : ''); }
function shapeNote(text, spoken) { /* R1-04: shape of a spoken reply; typed chat and files keep their length */
  if (!spoken) return '';
  const t = String(text || '');
  if (BED_RE.test(t)) return '(He is going to bed: one short low line. No new topic, no weather, no reminders.) ';
  if (LEAVE_RE.test(t)) return '(He is leaving: two short sentences, the time as digits first, then only what he needs now.) ';
  if (DRIVE_RE.test(t)) return '(He is driving or in a rush: one short spoken line, no clock time unless he asked for it, nothing to read on screen.) ';
  if (NUM_RE.test(t) && !DEEP_RE.test(t)) return '(Numbers: 3 or more go on the screen with make_chart. Then say only one takeaway line under 140 characters that says the biggest number out loud.) '; /* R3-04 */
  if (DEEP_RE.test(t)) return '(He asked for depth: longer is fine, but 3 or more numbers still go on the screen with make_chart, plus one takeaway line under 140 characters that says the biggest number out loud.) ';
  return '(Spoken: answer the exact question first, in one or two short sentences, about 200 characters. No warm up, no recap, no padding. If there is genuinely more worth saying, stop there; he can ask for more.) (Spoken: about 220 characters at most. 3 or more numbers go on the screen with make_chart, then one takeaway line under 140 characters that says the biggest number out loud. Clock times as digits, like 5:45.) ';
}
function silentCmd(text) { // "go to sleep", "silent mode", "be quiet", "stop listening", and "go to sleep, I'll look at it later"
  const t = String(text || '').trim(), n = t.split(/\s+/).length, head = t.split(/[,.;!?](?:\s|$)/)[0]; if (!t) return false;
  return (n <= 8 && SILENT_RE.test(t)) || (n <= 12 && head !== t && head.split(/\s+/).length <= 8 && SILENT_RE.test(head));
}
function silentQuick(text) { // silent mode by any of his words, straight away (the server decides, not the model)
  if (!silentCmd(text)) return '';
  silentMode({ on: true }); console.log('silent mode: on, by his words, no question (' + String(text).trim().slice(0, 40) + ')');
  return 'Going quiet. Double clap when you need me.';
}
let silentPending = 0, silentT = null; // p150: silent mode starts a few seconds after his yes, so he hears the confirmation
const isSilent = () => (rest.on && rest.why === 'silent') || (!!silentPending && Date.now() - silentPending < 15000);
function silentMode(a) {
  if (a.on === false) { clearTimeout(silentT); silentPending = 0; if (rest.on && rest.why === 'silent') exitRest('asked to listen again'); return 'Silent mode is off: you are listening again.'; }
  clearTimeout(silentT); silentPending = Date.now();
  silentT = setTimeout(() => { silentPending = 0; enterRest('silent', true); console.log('silent mode: on (double clap only)'); }, 4500);
  return 'Silent mode starts in a few seconds. Say one short line like "Going quiet. Double clap when you need me." and nothing else.';
}
function enterRest(why, deaf) {
  deaf = !!deaf; if (rest.on && rest.why === why && rest.deaf === deaf) return; restTemp = readTemp();
  if (!rest.on) rest.since = Date.now(); if (why === 'silent' && rest.why !== 'silent') { rest.temp0 = readTemp(); rest.tempLog = Date.now(); } rest.on = true; rest.why = why; rest.deaf = deaf;
  { const rs = settings.restState || {}; if (rs.why !== why || !!rs.deaf !== deaf || rs.since !== rest.since) setSettings({ restState: { why, deaf, since: rest.since }, ...(why === 'silent' ? { lastSleepAt: Date.now() } : {}) }); } /* R2-01: every rest survives a restart */
  if (why === 'silent' && !settings.silentSince) setSettings({ silentSince: rest.since }); // p185: sleep survives a restart
  console.log(`rest: on (${why}${why === 'silent' ? ', double clap only' : deaf ? ', not listening until the camera sees someone' : ''})${restTemp ? ', ' + restTemp + ' C' : ''}`);
  broadcast(restPublic()); updateWake();
}
function exitRest(why) {
  if (!rest.on) return; const mins = Math.round((Date.now() - rest.since) / 60000), was = rest.why;
  if (was === 'silent') { try { mindEvent((OWNER + " woke you from silent mode")); } catch (_) {} comebackSound(); comebackAfter(rest.since, Date.now(), why !== 'heard a double clap'); const t1 = readTemp(); rest.cooled = rest.temp0 && t1 ? { from: rest.temp0, to: t1 } : null; console.log(`silent mode: off after ${mins} min, ${rest.temp0 || '?'} C then, ${t1 || '?'} C now`); }
  rest.boot = false; setSettings({ restState: undefined, ...(was === 'silent' && /double clap|listen again/.test(why) ? { lastSleepAt: undefined } : {}) }); /* R2-01 */ rest.on = false; rest.why = ''; rest.deaf = false; if (settings.silentSince) setSettings({ silentSince: undefined }); // p185
  console.log(`rest: off (${why}, after ${mins} min of ${was})${restTemp ? ', ' + restTemp + ' C' : ''}`);
  broadcast(restPublic()); updateWake();
}
setTimeout(() => { if (settings.silentSince && !rest.on) { enterRest('silent', true); rest.since = settings.silentSince; console.log('silent mode: still asleep after a restart (since ' + new Date(settings.silentSince).toLocaleTimeString('en-CA') + ')'); } }, 2500).unref(); // p185
/* ---- Q-A (QOL): "Leaving" chip. One tap: away on (arming), windows closed, the screen rests after a 10 s Undo. Tap only, no model call, nothing outward ---- */
let leaveUndo = null;
function leavingGo() {
  if (leaveUndo) { clearTimeout(leaveUndo.t); leaveUndo = null; }
  const prev = { away: !!settings.away, wins: wins.slice(), focus: winFocus, screen: screen ? { ...screen } : null, rested: !!rest.on }, n = wins.length;
  if (!settings.away) setSettings({ away: true });
  if (n) { wins = []; winFocus = ''; pushWins(); }
  if (screen) setScreen(null);
  const until = Date.now() + 10e3;
  leaveUndo = { prev, until, t: setTimeout(() => { leaveUndo = null; if (!rest.on) { enterRest('asked', false); console.log('leaving: rest on'); } }, 10e3) };
  console.log(`leaving: away ${awayArmState() || 'on'}, ${n} window${n === 1 ? '' : 's'} closed, rest in 10 s`);
  broadcast({ type: 'leaving', on: true, n, until, arm: awayArmState() });
}
function leavingUndo() {
  const u = leaveUndo; if (!u) return false; clearTimeout(u.t); leaveUndo = null; const p = u.prev;
  if (!p.away && settings.away) setSettings({ away: false });
  if (p.wins.length && !wins.length) { wins = p.wins; winFocus = p.focus; pushWins(); }
  if (p.screen && !screen) setScreen(p.screen);
  if (rest.on && !p.rested && rest.why === 'asked') exitRest('leaving undone');
  console.log(`leaving: undone (away ${p.away ? 'on' : 'off'}, ${p.wins.length} window${p.wins.length === 1 ? '' : 's'} back)`);
  broadcast({ type: 'leaving', on: false, n: p.wins.length }); return true;
}
function restBoot() { /* R2-01: one synchronous read at boot, before updateWake() first opens the mic. No timer. */
  const s = settings.restState || null, now = Date.now(), h = new Date().getHours(), slept = Number(settings.lastSleepAt) || 0, nearSleep = !!slept && now - slept < 90 * 60e3;
  let why = '', deaf = false, since = now;
  if (settings.silentSince || (s && s.why === 'silent')) { why = 'silent'; deaf = true; since = Number(settings.silentSince || (s && s.since)) || now; }
  else if (settings.rest === false) return;
  else if (s && s.why && (now - (Number(s.since) || 0) < 12 * 3600e3 || inQuietHours() || nearSleep || settings.away)) { why = String(s.why); deaf = !!s.deaf; since = Number(s.since) || now; }
  else if (inQuietHours() || nearSleep) why = 'night';
  if (!why) return;
  rest.on = true; rest.why = why; rest.deaf = deaf; rest.since = since; restTemp = readTemp(); if (why === 'silent') { rest.temp0 = restTemp; rest.tempLog = now; }
  rest.boot = why === 'silent' || why === 'night' || inQuietHours() || nearSleep || h < 9; /* night: the open mic stays off until he wakes Jarvis on purpose */
  if (!s || s.why !== why || !!s.deaf !== deaf) { try { settings.restState = { why, deaf, since }; fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 1), { mode: 0o600 }); } catch (_) { /* ignore */ } }
  console.log(`rest: still resting after a restart (${why}${deaf ? ', not listening' : ''}${rest.boot ? ', open mic held off' : ''}, since ${new Date(since).toLocaleTimeString('en-CA')})`);
}
restBoot();
let silentWakeLog = 0;
function silentWakeRefused(ws, m) { /* R2-02: a stray tap or key never ends silent mode; the screen or app must ask on purpose, and not in the first minute */
  if (!(rest.on && rest.why === 'silent')) return false;
  const soon = Date.now() - (rest.since || 0) < 60000, sure = !!(m && m.confirm === true);
  if (sure && !soon) { console.log('silent mode: woken on purpose from ' + (m.from === 'app' ? 'the app' : 'the screen')); return false; }
  if (Date.now() - silentWakeLog > 10000) { silentWakeLog = Date.now(); console.log('silent mode: ignored ' + (sure ? 'a wake in the first minute' : 'a stray touch')); }
  try { send(ws, restPublic()); if (sure) send(ws, { type: 'info', message: 'I only just went quiet. Double clap, or try again in a minute.' }); } catch (_) {}
  return true;
}
function restSeen(what) { // the camera saw someone or something move
  if (!rest.on || rest.why === 'silent') return; // p150: only a double clap ends silent mode
  if (rest.boot && Date.now() - BOOT_AT < 120e3) return; /* R2-01: a camera reconnect after a deploy is not him walking in */
  if (inQuietHours()) { if (rest.deaf) { rest.deaf = false; console.log(`rest: ${what}, listening again (the screen stays dark at night)`); broadcast(restPublic()); updateWake(); } return; }
  if (rest.why === 'away' || rest.why === 'night' || rest.deaf) exitRest(what);
}
async function heatAsk(t) { // Jarvis asks before resting while he is around
  if (busy) return; busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
  const text = `Quick one: I'm running hot, about ${t} degrees. Mind if I rest my screen for a bit to cool down? I'll still hear you.`;
  try { remember('jarvis', text, 'heat · ' + clock()); broadcast({ type: 'reply', text, meta: 'heat · ' + clock() });
    const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; }
  finally { busy = false; activeCtx = null; setStatus('idle'); }
  console.log(`rest: asked to cool down at ${t} C`); listenForAnswer(text, 1);
}
setTimeout(() => { if (settings.rest !== false && inQuietHours() && !busy && !rest.on) enterRest('night', false); }, 3000).unref(); // a restart at night (a deploy) never lights the screen back up
setInterval(() => {
  restTemp = readTemp();
  const now = Date.now(), idleFor = now - Math.max(lastTurnAt, lastOwnerVoiceAt || 0, lastTouchAt, BOOT_AT), camOk = camState.status === 'connected';
  const away = !!settings.away || presence.home === false;
  const nobody = camOk && camState.people !== true && now - lastPresence > 20 * 60e3 && now - Math.max(lastMotionAt, BOOT_AT) > 20 * 60e3;
  if (settings.rest !== false && !busy && curState === 'idle' && rest.why !== 'silent') {
    // the camera's person/motion reports are too sparse to trust for 'nobody is home' (about 2% of checks while he was home),
    // so the screen rests on the camera's word, but listening only stops when his phone is away too
    if ((nobody || (away && idleFor > 3 * 60e3)) && idleFor > 10 * 60e3) enterRest('away', settings.restDeaf !== false && away);
    else if (!rest.on && inQuietHours() && idleFor > 10 * 60e3 && !wins.length) enterRest('night', false);
  }
  if (rest.on && rest.deaf && !away && rest.why !== 'silent') enterRest(rest.why, false); // his phone is home again: listen again (the screen stays resting)
  if (rest.on && rest.why === 'silent' && Date.now() - (rest.tempLog || 0) > 10 * 60e3) { rest.tempLog = Date.now(); console.log(`silent mode: ${Math.round((Date.now() - rest.since) / 60000)} min in, ${restTemp || '?'} C (started at ${rest.temp0 || '?'} C)`); }
  if (rest.on) broadcast(restPublic());
  const hotAt = Number(settings.hotAt) || 78;
  if (restTemp != null && restTemp >= hotAt) { if (!hotSince) hotSince = now; } else hotSince = 0;
  const act = roomNow && now - roomNow.at < 15 * 60e3 ? roomNow.activity : '';
  if (hotSince && now - hotSince > 3 * 60e3 && !rest.on && !busy && curState === 'idle' && !inQuietHours() && !away && settings.heatAsk !== false
      && now - lastHeatAsk > 90 * 60e3 && now - lastTurnAt > 2 * 60e3 && !/^(call|gaming|sleeping)$/.test(act) && (camState.people === true || now - lastTurnAt < 30 * 60e3)) {
    lastHeatAsk = now; heatAsk(restTemp).catch(e => console.log('rest: heat ask failed: ' + e.message));
  }
}, 30000).unref();
const camEvents = new CAM.CameraEvents();
let lastPresence = Date.now();   // someone seen by the camera, or someone using Jarvis
let camState = { people: null, status: 'off' };
let lastAlert = 0;
camEvents.on('status', st => { if (st !== camState.status) { camState.status = st; console.log('camera events: ' + st); broadcast({ type: 'cam', ...camState }); } });
let camSeenSince = 0, lastCamTalk = 0; // when someone was first seen this stretch, and when Jarvis last spoke because of the camera
camEvents.on('motion', on => { if (!on) return; lastMotionAt = Date.now(); restSeen('movement on the camera'); });
camEvents.on('people', (present, was) => {
  camState.people = present; broadcast({ type: 'cam', ...camState });
  if (present) restSeen('the camera sees someone');
  if (!present) return;
  const gap = Date.now() - lastPresence; lastPresence = Date.now();
  if (gap > 5 * 60e3 || !camSeenSince) camSeenSince = Date.now();
  if (was === null && process.uptime() < 90) return; // a person already in view when Jarvis starts is not an arrival
  const ownerAway = settings.away || presence.home === false; // no face recognition: the owner's phone decides who it probably is
  if (ownerAway) {
    if (Date.now() - lastAlert > 3 * 60e3) { lastAlert = Date.now(); (async () => {
      try { await checkPresence(); } catch (_) { /* keep what we know */ }
      if ((presence.home === true && Date.now() - presence.lastHome < 10 * 60e3) || Date.now() - lastOwnerVoiceAt < 10 * 60e3) { // his phone is home or his voice was just heard: it is the owner, not a visitor
        if (settings.away && settings.awayArm === 'arming') { console.log('away: arming, he is still here'); return; } /* R2-04 */
        console.log('camera: phone is home, greeting the owner instead of a visitor'); if (settings.away) setSettings({ away: false });
        if (!inQuietHours()) await cameraTurn('greet', gap); return; }
      await cameraTurn(settings.visitorTalk !== false && !inQuietHours() ? 'visitor' : 'away', gap);
    })().catch(e => console.log('visitor alert failed:', e.message)); }
  } else if (settings.greet && !inQuietHours() && (gap >= (settings.camGreetGapMin || 10) * 60e3 || (expectArrival && Date.now() - expectArrival < 20 * 60e3))) {
    expectArrival = 0;
    const h = new Date().getHours();
    if (settings.briefOnArrival && h >= 5 && h < 12 && settings.lastBrief !== todayStr()) { setSettings({ lastBrief: todayStr() }); lastCamTalk = Date.now(); briefingTurn('camera').catch(e => console.log('briefing failed:', e.message)); }
    else cameraTurn('greet', gap).catch(e => console.log('greeting failed:', e.message));
  }
});
// eye contact: keep the nearest face centred (only while the owner's phone is home, never in quiet hours)
const faceTracker = new CAM.FaceTracker();
faceTracker.on('status', st => console.log('face tracker: ' + st));
faceTracker.on('move', mv => console.log(`face nudge: x ${Math.round(mv.ex * 100)}% y ${Math.round(mv.ey * 100)}% pan ${mv.vx} tilt ${mv.vy} ${mv.ms}ms`));
setInterval(() => {
  const want = settings.faceTrack !== false && CAM.configured() && faceTracker.available() && !inQuietHours() && presence.home !== false;
  if (want && !faceTracker.wanted) faceTracker.start(); else if (!want && faceTracker.wanted) faceTracker.stop();
}, 15000).unref();
setInterval(() => { // an occasional check-in while the owner is in the room
  const every = settings.checkinMin || 0; if (!every || busy || !camState.people) return;
  if (settings.away || presence.home === false || inQuietHours()) return;
  const now = Date.now();
  if (now - camSeenSince < every * 60e3 || now - lastCamTalk < every * 60e3 || now - lastTurnAt < 10 * 60e3) return;
  if (!homeBudgetOk()) return; homeBudgetUse();
  cameraTurn('checkin', now - camSeenSince).catch(e => console.log('check-in failed:', e.message));
}, 60e3).unref();
setInterval(() => { if (camState.people) lastPresence = Date.now(); }, 30000).unref();
setInterval(() => { // p167: sleep by himself after 2.5 quiet hours (never in away mode)
  if (settings.autoSleep === false || settings.away || isSilent() || busy || CT.active) return;
  const last = Math.max(lastTurnAt || 0, lastOwnerVoiceAt || 0, lastMotionAt || 0, lastTouchAt || 0, camEvents.lastPeopleAt || 0, visionSeenAt || 0, lastPresence || 0, BOOT_AT);
  const mins = (Date.now() - last) / 60000, limit = Number(settings.autoSleepMin) || 150;
  if (mins < limit) return;
  console.log(`auto sleep: nothing for ${Math.round(mins)} min (no talk, voice, motion or person), going into sleep mode`);
  enterRest('silent', true); try { mindEvent(`you went to sleep by yourself after ${Math.round(mins / 60 * 10) / 10} quiet hours`); } catch (_) {}
}, 60e3).unref();
// ---- p162: engage (the owner 2026-11-24: "engage every time it sees a person ... decide whether it is ok to respond, I want it to make me engage") ----
const DONT_INTERRUPT_RE = /\b((don'?t|do not|dont|stop|quit) (interrupt|interrupting|disturb|disturbing|bother|bothering)( me)?|leave me alone)\b/i; /* R1-03 */
function holdOffTalk(now) { /* R1-03: reasons to start nothing on his own */
  if (now < (Number(settings.engageOffUntil) || 0)) return 'he asked not to be interrupted';
  if (inCompany()) return 'he has people over'; /* p233 */
  if (protoOffer && protoOffer.name === 'radio') return 'he may be on a call'; /* p237 */
  { const p = activeProtocol(); if (p === 'radio') return 'he is on a call'; if (p === 'popcorn') return 'he is watching something'; if (p === 'player') return 'he is gaming'; } /* p236 */
  if (roomNow && roomNow.activity === 'gaming' && now - roomNow.at < 30 * 60e3 && now - lastTurnAt > 120e3) return 'he is gaming';
  return ''; }
let engageAt = 0, engageBusy = false, engageIgnored = 0, engageCounted = true, lastEngageAt = 0, engageAngle = '', engageSeen = '';
async function engageCheck(why) {
  const now = Date.now();
  if (settings.engage === false || engageBusy || busy || curState !== 'idle' || isSilent() || rest.on || CT.active || phoneEarOn()) return;
  if (settings.away || presence.home === false || inQuietHours() || !CAM.configured()) return;
  if (holdOffTalk(now)) return; /* R1-03 */
  if (lastEngageAt) { if (lastTurnAt > lastEngageAt) { engageIgnored = 0; engageCounted = true; } else if (!engageCounted && now - lastEngageAt > 3 * 60e3) { engageIgnored = Math.min(4, engageIgnored + 1); engageCounted = true; } }
  if (now - engageAt < (Number(settings.engageCheckMin) || 3) * 60e3 || now - lastTurnAt < 90e3) return;
  const gapMin = engageIgnored ? 30 : Math.min(30, (Number(settings.engageGapMin) || 6) * (1 + engageIgnored)); /* R1-03 */
  if (now - lastCamTalk < gapMin * 60e3) return;
  engageAt = now; engageBusy = true;
  try {
    const seen = await roomLook(grabSnap(4000));
    if (!seen) { console.log(`engage: ${why}, no picture`); return; }
    if (seen.activity === 'gaming' && now - lastTurnAt > 120e3) { engageAt = now + 27 * 60e3; console.log('engage: gaming, quiet for 30 min'); return; } /* R1-03 */
    if (seen.activity === 'away' || seen.activity === 'sleeping') { console.log(`engage: ${why}, ${seen.activity}, staying quiet`); return; }
    const recent = history.slice(-6).map(x => `${x.role === 'me' ? (OWNER) : 'Jarvis'} (${Math.max(0, Math.round((now - (x.ts || 0)) / 60000))} min ago): ${String(x.text || '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n');
    const q = `You decide for Jarvis, ${OWNER}'s AI companion at home. ${OWNER} likes company but hates being interrupted; when in doubt, SKIP. It is ${clock()}.\n` +
      `The room camera just saw: "${seen.text}" (activity: ${seen.activity}). Jarvis last spoke up on his own ${lastCamTalk ? Math.round((now - lastCamTalk) / 60000) + ' minutes ago' : 'not yet today'}; ${engageIgnored ? `${OWNER} did not answer the last ${engageIgnored} time${engageIgnored > 1 ? 's' : ''}, so pick something easy and worth answering` : (OWNER + " answered last time or there was nothing to answer")}.\n` +
      `Recent conversation:\n${recent || '(none)'}\n\n` +
      `What Jarvis started on his own recently (newest last):\n${engageLog.slice(-5).map(x => `- ${x.type}: ${x.angle}`).join('\n') || '(nothing yet)'}\n\n` +
      `Reply with one line: ENGAGE <type>: <a short angle for what Jarvis should say> or SKIP: <short reason>. SKIP only if speaking up would be rude or useless right now: he is gaming, on a phone or video call, talking with another person, asleep, or not actually in view. ` +
      `Otherwise ENGAGE with one of these types: remark (a dry comment on what he is doing, no question), joke (tease him lightly about what you see), thought (something Jarvis has been thinking about, his own opinion), fact (a short interesting fact linked to what he is doing), nudge (water, a stretch, a break, posture, the gym or his money goals), question (about his day or plans), callback (to something he said earlier today), plan (what is coming up later: his calendar, the gym, payday), compliment (something he did well), people (ask how someone in his life is doing, from: ${peopleNames() || 'nobody known yet'}). Your own open threads, for a thought: ${soulLately() || '(none)'}. ` +
      `Use a DIFFERENT type from the last two above, and a topic none of the last five touched (if one was about the music, nothing about the music). Mostly no questions: at most one in three should be a question. Never bring up anything that looks misheard or garbled in the conversation (odd fragments, words that do not make sense).`;
    const t = String((await dsQuick([{ role: 'user', content: q }], 60, 8000)).text || '').trim(), m = /^\W*ENGAGE\W*([\s\S]*)$/i.exec(t);
    if (!m) { engageAt = now + 7 * 60e3; console.log(`engage: ${why}, ${seen.activity}, skip (${t.replace(/^\W*SKIP\W*/i, '').replace(/\s+/g, ' ').slice(0, 80)})`); return; }
    if (busy || curState !== 'idle' || isSilent() || Date.now() - lastTurnAt < 90e3) return; // he started talking meanwhile
    { const tm = /^\s*([a-z]+)\s*:\s*/i.exec(m[1]); engageType = tm ? tm[1].toLowerCase() : 'remark'; engageAngle = noDashes((tm ? m[1].slice(tm[0].length) : m[1]).trim()).slice(0, 200); } engageSeen = seen.text; /* p225 */
    engageLog.push({ type: engageType, angle: engageAngle.slice(0, 90), at: Date.now() }); while (engageLog.length > 8) engageLog.shift();
    console.log(`engage: ${why}, ${seen.activity}, speaking (${engageAngle.replace(/\s+/g, ' ').slice(0, 70)})`);
    lastEngageAt = Date.now(); engageCounted = false;
    await cameraTurn('engage', Date.now() - (camSeenSince || Date.now()));
  } catch (e) { console.log('engage failed: ' + e.message); } finally { engageBusy = false; }
}
camEvents.on('motion', on => { if (on) engageCheck('motion').catch(() => {}); });
camEvents.on('people', present => { if (present) engageCheck('someone appeared').catch(() => {}); });
setInterval(() => { if (camState.people) engageCheck('still in the room').catch(() => {}); }, 4 * 60e3).unref();
// ---- looking around: a local person count every 3 minutes while the phone is home ----
const COUNT_PY = path.join(os.homedir(), 'jarvis-face', 'venv', 'bin', 'python'), COUNT_SCRIPT = path.join(os.homedir(), 'jarvis-face', 'count_people.py');
let visionSeenAt = 0, lookBusy = false;
function countPeople(jpg) {
  return new Promise(res => { try { const p = spawn(COUNT_PY, [COUNT_SCRIPT], { stdio: ['pipe', 'pipe', 'ignore'] }); let out = ''; const t = setTimeout(() => p.kill('SIGKILL'), 15000);
    p.stdout.on('data', d => { out += d; }); p.on('close', () => { clearTimeout(t); const n = parseInt(out, 10); res(Number.isFinite(n) ? n : -1); }); p.on('error', () => res(-1)); p.stdin.end(jpg); } catch (_) { res(-1); } });
}
setInterval(async () => {
  if (lookBusy || busy || settings.lookAround === false || !CAM.configured() || presence.home !== true || settings.away || inQuietHours() || !fs.existsSync(COUNT_SCRIPT)) return;
  lookBusy = true;
  try {
    const n = await countPeople(await CAM.snapshot()), now = Date.now();
    if (n > 0) {
      if (now - lastPresence > 5 * 60e3 || !camSeenSince) camSeenSince = now;
      visionSeenAt = now; lastPresence = now;
      if (!camState.people) { camState.people = true; broadcast({ type: 'cam', ...camState }); console.log('look: someone is in the room'); }
    } else if (n === 0 && camState.people && now - Math.max(visionSeenAt, camEvents.lastPeopleAt || 0) > 10 * 60e3) {
      camState.people = false; broadcast({ type: 'cam', ...camState }); console.log('look: the room is empty');
    }
  } catch (_) { /* camera busy or off */ } finally { lookBusy = false; }
}, 3 * 60e3).unref();
// one shared budget for unprompted moments at home (check-ins and curious questions)
function homeBudgetOk() { const b = settings.homeInit || {}, today = todayStr(); const n = b.day === today ? b.n : 0; return n < (settings.homeInitMax || 4) && Date.now() - (b.last || 0) > 60 * 60e3; }
function homeBudgetUse() { const b = settings.homeInit || {}, today = todayStr(); setSettings({ homeInit: { day: today, n: (b.day === today ? b.n : 0) + 1, last: Date.now() } }); }

// ---- phone chats: outside work hours Jarvis may start a small conversation (notification -> Jarvis Shortcut) ----
let phoneOpener = null;
function openerPre() {
  const o = phoneOpener; if (!o || !o.usedAt || Date.now() - o.usedAt > 15 * 60e3) return '';
  return `(This is a chat you started on ${OWNER}'s phone by saying: "${o.text.replace(/"/g, "'")}". Keep it light and short, one or two spoken sentences per reply. Save anything new and lasting you learn about him: interests, goals and opinions to USER.md, learning progress to GROWTH.md, the rest to today's notes. Never put private details about other people in memory. If he wants to stop, say goodbye.)`;
}
function inWorkHours(d) {
  d = d || new Date(); const days = settings.workDays || [1, 2, 3, 4, 5], hm = d.getHours() + d.getMinutes() / 60;
  return days.includes(d.getDay()) && hm >= (settings.workStart ?? 9) && hm < (settings.workEnd ?? 17);
}
async function phoneChatCheck(force) {
  const now = Date.now(), today = new Date().toLocaleDateString('sv-SE'), log = (settings.chatLog || []).filter(x => new Date(x.at).toLocaleDateString('sv-SE') === today);
  if (!force) {
    if (settings.phoneChat === false || busy || inQuietHours() || inWorkHours()) return 'not now';
    if (log.length >= (settings.chatMax || 2)) return 'enough today';
    if (log.length && now - log[log.length - 1].at < 3 * 3600e3) return 'too soon';
    if (now - lastTurnAt < 45 * 60e3 || now - lastCamTalk < 45 * 60e3) return 'talked recently';
  }
  const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true };
  const r = await askAgent(`[phone chat check] It is ${clock()} and ${OWNER} is off work. You may start a small conversation on his phone if you genuinely have something worth saying. It is to keep him company, not to hand him homework: how his day went, something you noticed or thought about, a question you are honestly curious about, a thought on a video he shared, a dream you had. Work or the curriculum at most once a week, never guilt. Never work admin he did not ask for, never private details about other people. ${force ? 'He asked for a test, so you must start one (pick the best thing you have).' : 'If you have nothing worth his time, reply with exactly: NOTHING.'} Otherwise reply in exactly two lines:\nTEASER: under 10 words for the notification, makes him want to tap\nSAY: your opening line, one or two short spoken sentences, ending with a question. No dashes, no emoji. ${persona()} (This is on his phone, so no camera gesture tags.)\n\nWHAT YOU KNOW:\n${curiousContext()}`, 'quick', ctx, () => {});
  const t = String(r.reply || ''); if (/^\W*NOTHING\W*$/i.test(t.trim())) { console.log('phone chat: nothing to say'); return 'nothing'; }
  const teaser = noDashes(((/TEASER:\s*(.+)/i.exec(t) || [])[1] || '').trim()).slice(0, 80), say = noDashes(((/SAY:\s*([\s\S]+)/i.exec(t) || [])[1] || '').replace(/\{\w+\}\s*/g, '').trim()).slice(0, 400);
  if (!say) return 'no opener';
  phoneOpener = { text: say, at: now, usedAt: 0 };
  setSettings({ chatLog: [...(settings.chatLog || []), { at: now, q: say.slice(0, 200) }].slice(-12), curiousLog: [...(settings.curiousLog || []), { at: now, q: say.slice(0, 200) }].slice(-12) });
  remember('jarvis', say, 'phone chat · ' + clock());
  const n = await pushAll({ title: 'Jarvis wants to chat', body: (teaser || 'Got a minute?') + ' · tap to accept', tag: 'chat', url: '/run?s=Jarvis&i=chat' });
  initiative('phone chat', say); console.log('phone chat: notification sent'); return n ? 'sent' : 'no phone';
}
setInterval(() => { const m = new Date().getMinutes(); if (m < 10 || (m >= 30 && m < 40)) phoneChatCheck().catch(e => console.log('phone chat failed:', e.message)); }, 10 * 60e3).unref();
// ---- curious Jarvis: questions that gather context, answered out loud with no wake word ----
function curiousContext() {
  const out = [];
  try { const g = fs.readFileSync(path.join(WORKSPACE, 'GROWTH.md'), 'utf8');
    const tr = (g.split('## Active tracks')[1] || '').split('## Parked')[0].trim(); if (tr) out.push('CURRICULUM TRACKS:\n' + tr.slice(0, 1200));
    const vids = (g.split('## Videos log')[1] || '').split('\n## ')[0].trim().split('\n').filter(l => l.startsWith('- ')).slice(-6); if (vids.length) out.push('VIDEOS HE SHARED (date | title | topic):\n' + vids.join('\n')); } catch (_) { /* none */ }
  try { const f = path.join(WORKSPACE, 'memory', new Date().toLocaleDateString('sv-SE') + '.md'); if (fs.existsSync(f)) out.push("TODAY'S NOTES (end):\n" + fs.readFileSync(f, 'utf8').slice(-1500)); } catch (_) { /* none */ }
  { const nc = newsContext(); if (nc) out.push(nc); } // p169
  const pk = (settings.pocket || []).filter(p => Date.now() - p.at < 48 * 3600e3); if (pk.length) out.push('THINGS YOU DECIDED YOU WANT TO TELL HIM (from your own time):\n' + pk.map(p => '- ' + p.text).join('\n'));
  const asked = (settings.curiousLog || []).slice(-8).map(x => '- ' + x.q); if (asked.length) out.push('RECENTLY ASKED:\n' + asked.join('\n'));
  return out.join('\n\n') || '(not much yet: ask what he is working on or learning this week)';
}
let pendingFollow = null;
function lastDream() { // the newest dream diary entry (DREAMS.md, written around 3 am), if it is from the last 30 hours
  try { const f = path.join(WORKSPACE, 'DREAMS.md'); if (Date.now() - fs.statSync(f).mtimeMs > 30 * 3600e3) return '';
    const t = fs.readFileSync(f, 'utf8'), body = (t.split('<!-- openclaw:dreaming:diary:start -->')[1] || '').split('<!-- openclaw:dreaming:diary:end -->')[0];
    const last = body.split(/\n---\n/).map(x => x.replace(/^\s*\*[^*\n]+\*\s*$/gm, '').trim()).filter(Boolean).pop() || '';
    return /details were unavailable/i.test(last) ? '' : noDashes(last.replace(/\s+/g, ' ')).slice(0, 700); } catch (_) { return ''; }
}
// ---- eyes: the room in words (DeepSeek Flash vision in its own small daily session) ----
let roomNow = null, eyesP = null; // roomNow: { text, activity, at, img }
const ACTIVITIES = ['gaming', 'working', 'call', 'watching', 'phone', 'talking', 'cooking', 'cleaning', 'relaxing', 'eating', 'sleeping', 'away', 'other']; /* p237: more labels, fewer others */
const ACT_RULES = ' Activities: gaming (playing a game), working (at the desk on the computer, typing or reading work), call (ONLY a phone held to his ear, earbuds plus clearly talking to someone who is not in the room, or a video call with a face on screen; talking toward the camera or the laptop is talking to the assistant, so it is talking, never call), watching (a video or TV, not gaming), phone (looking at or scrolling his phone), talking (talking to someone in the room or to the assistant), cooking, cleaning, relaxing, eating, sleeping, away (nobody there), other (only if none fit).';
const EYES_ASK = ("You are the eyes of Jarvis, a home assistant. Describe in one short line what this room camera picture shows right now: whether " + OWNER + " (the owner) seems to be there, what he is doing, and anything notable (someone else, a game or video on a screen, headphones, food). Never name or recognise anyone. Then on a second line write exactly ACTIVITY: and one word from gaming, working, call, watching, phone, talking, cooking, cleaning, relaxing, eating, sleeping, away, other.") + ACT_RULES;
// ---- p206: smart watching. MiMo v2.6 Flash sees (and, when someone talks, hears) 10 s clips when something changes ----
const WATCH_ASK = ("You are the eyes and ears of Jarvis, a home assistant in " + OWNER + "'s room. This is a 10 second clip from the room camera. " + OWNER + " is the owner. Reply with JSON only: {\"present\": true or false (is " + OWNER + " there), \"activity\": \"gaming|working|call|watching|phone|talking|cooking|cleaning|relaxing|eating|sleeping|away|other\", \"others\": true or false (anyone else there), \"talking\": \"none|to_people_in_room|voice_chat|phone|to_assistant\", \"intensity\": \"calm|busy|intense\", \"good_moment_to_talk\": true or false (would a short unprompted remark from the assistant be welcome right now), \"line\": \"one short line of what is happening\"}") + ACT_RULES;
const watchDay = { d: '', n: 0 }; let watchP = null, watchAt = 0;
function watchAllowed() { const d = new Date().toISOString().slice(0, 10); if (watchDay.d !== d) { watchDay.d = d; watchDay.n = 0; }
  return settings.watch !== false && CAM.configured() && !inQuietHours() && !isSilent() && !(rest.on && rest.deaf) && !settings.away && !phoneEarOn() && watchDay.n < 500; }
function perceive(why) {
  if (watchP) return watchP; if (!watchAllowed() || Date.now() - watchAt < 60e3) return Promise.resolve(null);
  watchAt = Date.now();
  watchP = (async () => {
    const sound = Date.now() - Math.max(lastOwnerVoiceAt || 0, lastOtherVoiceAt || 0) < 20e3, key = orKey(); if (!key) return null;
    broadcast({ type: 'perceive', on: true, sound, n: watchDay.n }); const t0 = Date.now();
    try {
      const mp4 = await CAM.clip(10, sound); watchDay.n++;
      const prev = roomNow && Date.now() - roomNow.at < 15 * 60e3 ? ' Last known (' + Math.round((Date.now() - roomNow.at) / 60e3) + ' min ago): ' + roomNow.text : '';
      const ac = new AbortController(), to = setTimeout(() => ac.abort(), 20000);
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: EARS_MODEL, max_tokens: 160, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'user', content: [{ type: 'text', text: WATCH_ASK + prev }, { type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + mp4.toString('base64') } }] }] }) }).finally(() => clearTimeout(to));
      const j = await r.json().catch(() => ({})); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost;
      const m = /\{[\s\S]*\}/.exec(String(((j.choices || [{}])[0].message || {}).content || '')); if (!m) throw new Error('no answer (' + r.status + ')');
      const o = JSON.parse(m[0]), activity = ACTIVITIES.includes(String(o.activity)) ? o.activity : (o.present === false ? 'away' : 'other');
      const line = noDashes(String(o.line || '').replace(/\s+/g, ' ').trim()).slice(0, 280) || activity;
      let img = null; try { img = await CAM.latestFrame(1500); } catch (_) {}
      roomNow = { text: line, activity, at: Date.now(), img, src: 'watch', present: o.present !== false, others: !!o.others, talking: String(o.talking || 'none'), intensity: String(o.intensity || 'calm'), good: !(activity === 'call' || ['to_people_in_room', 'voice_chat', 'phone'].includes(String(o.talking)) || String(o.intensity) === 'intense') }; /* p207: MiMo's own flag said no to everything */
      try { fs.appendFileSync(path.join(dir, '.room-timeline.jsonl'), JSON.stringify({ at: new Date().toISOString(), why, activity, present: roomNow.present, others: roomNow.others, talking: roomNow.talking, intensity: roomNow.intensity, good: roomNow.good, line, sound }) + '\n', { mode: 0o600 }); } catch (_) {}
      console.log(`watch: ${activity}${roomNow.others ? ' +others' : ''}, ${roomNow.talking}, ${roomNow.intensity}${roomNow.good ? '' : ', not a good moment'} (${why}, ${sound ? 'video+sound' : 'video'}, ${Date.now() - t0}ms) ${line.slice(0, 60)}`);
      try { seenNudges(roomNow); } catch (_) { /* p226 */ }
      watchActs.push(activity); while (watchActs.length > 4) watchActs.shift(); /* p237 */
      return roomNow;
    } catch (e) { console.log('watch: ' + String(e.message || e).slice(0, 120)); return null; }
    finally { broadcast({ type: 'perceive', on: false, n: watchDay.n }); }
  })().finally(() => { watchP = null; });
  return watchP;
}
const watchActs = []; /* p237: the check-in backs off while nothing changes */
function watchGap() { const n = watchActs.length, last = watchActs[n - 1]; if (!last) return 150e3; if (last === 'away') return 10 * 60e3;
  if (n >= 3 && watchActs[n - 2] === last && watchActs[n - 3] === last) return 10 * 60e3; if (n >= 2 && watchActs[n - 2] === last) return 5 * 60e3; return 150e3; }
setInterval(() => { const around = camState.people === true || (roomNow && roomNow.src === 'watch' && roomNow.present && Date.now() - roomNow.at < 10 * 60e3);
  if (around && watchAllowed() && Date.now() - watchAt > watchGap()) perceive('check-in').catch(() => {}); }, 30e3).unref();
function watchQuick(text) { const t = String(text || '').toLowerCase(); if (t.split(/\s+/).length > 8) return '';
  if (/\b(stop|quit|no more) (watching|looking)\b|\beyes off\b/.test(t)) { setSettings({ watch: false }); console.log('watch: off by his words'); return 'Okay, I stopped watching. Say start watching to turn it back on.'; }
  if (/\b(start|resume) (watching|looking)\b|\beyes on\b/.test(t)) { setSettings({ watch: true }); console.log('watch: on by his words'); return 'Watching again.'; }
  return ''; }
QUICK_ROUTES.push(watchQuick);
function roomLook(snapP) { /* p237: reuse before looking again */
  const age = roomNow ? Date.now() - roomNow.at : 1e12;
  if (age < 90e3) return Promise.resolve(roomNow);
  if (settings.watch !== false && watchAllowed()) {
    if (watchP) return watchP.then(r => r || (roomNow && Date.now() - roomNow.at < 5 * 60e3 ? roomNow : null));
    if (Date.now() - watchAt < 60e3) return Promise.resolve(age < 5 * 60e3 ? roomNow : null); /* the clip eyes looked a minute ago: no photo look through the brain */
    return perceive('look').then(r => r || (age < 5 * 60e3 ? roomNow : roomLookOld(snapP))); }
  return roomLookOld(snapP); }
function roomLookOld(snapP) { // one look at a time; resolves to roomNow or null (the DeepSeek photo eyes)
  if (eyesP) return eyesP;
  eyesP = (async () => {
    const img = await Promise.race([snapP || grabSnap(4000), new Promise(r => setTimeout(() => r(null), 4000))]); if (!img) return null;
    let text = ''; const t0 = Date.now();
    await streamChat([{ role: 'user', content: [{ type: 'text', text: '/think off ' + EYES_ASK }, imagePart(img)] }], 'fast', { user: 'jarvis-eyes-' + new Date().toISOString().slice(0, 10), noTools: true }, d => { text += d; });
    const m = /ACTIVITY:\s*([a-z]+)/i.exec(text), activity = m && ACTIVITIES.includes(m[1].toLowerCase()) ? m[1].toLowerCase() : 'other';
    const line = noDashes(text.replace(/ACTIVITY:.*$/is, '').replace(/<feel:[a-z]+>/gi, '').replace(/\s+/g, ' ').trim()).slice(0, 280);
    if (!line) return null;
    roomNow = { text: line, activity, at: Date.now(), img }; watchActs.push(activity); while (watchActs.length > 4) watchActs.shift(); /* p237 */
    console.log(`eyes: ${activity} (${Date.now() - t0}ms) ${line.slice(0, 70)}`);
    return roomNow;
  })().catch(e => { console.log('eyes: ' + e.message); return null; }).finally(() => { eyesP = null; });
  return eyesP;
}
const VISUAL_RE = /\b(look(ing)? at|see|seeing|watch(ing)?|wearing|outfit|how do i look|what('?s| is) (this|that|on my|in my hand)|show you|camera|picture|photo|my face|my hair|behind me|in front of me|holding|read (this|that))\b/i;
function grabSnap(ms) { // a fresh room picture as a data URL, or null (no camera, privacy mode, slow)
  if (!CAM.configured() || settings.seeWhileTalking === false) return Promise.resolve(null);
  return Promise.race([CAM.snapshot().then(b => 'data:image/jpeg;base64,' + b.toString('base64')), new Promise(r => setTimeout(() => r(null), ms || 5000))]).catch(() => null);
}
let wakeSnap = null;
const LOOKS = path.join(dir, 'looks');
function saveLook(dataUrl) { // -> '/look/<id>.jpg' (signed-in only), keeps the newest 60
  try { fs.mkdirSync(LOOKS, { recursive: true, mode: 0o700 }); const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(path.join(LOOKS, id + '.jpg'), Buffer.from(dataUrl.replace(/^data:[^,]*,/, ''), 'base64'), { mode: 0o600 });
    const all = fs.readdirSync(LOOKS).filter(f => f.endsWith('.jpg')).sort(); for (const f of all.slice(0, Math.max(0, all.length - 60))) fs.unlinkSync(path.join(LOOKS, f));
    return '/look/' + id + '.jpg'; } catch (e) { console.log('look save failed:', e.message); return ''; }
}
let holdUntil = 0; // 'hold on' / 'let me think': the next listening window stays open 30 s
let pendingFragment = null; // 'okay, so, um...': the start of a thought, joined to what he says next
const FILLER_ONLY = /^(?:(?:ok(?:ay)?|so|u+h*m+|u+h+|e+r+m*|h+m+|m{2,}|well|and|but|like|yeah|yes|right|actually|basically|i mean|you know|let'?s see|the thing is|alright)[\s,.!?\u2026-]*)+$/i;
const TRAILS_OFF = /(?:\.\.\.|\u2026|\b(?:u+h*m+|u+h+|e+r+m*|h+m+|m{2,})\W*)$/i; // trailing off: an ellipsis or a thinking sound at the very end
const THINKING = /\b(?:u+h*m+|u+h+|e+r+m*|h+m+|m{2,}|so|well|like|actually|basically|i mean|you know|let'?s see|the thing is)\b/i;
function echoOfJarvis(tx) { /* p192: his own voice coming back through car or phone speakers */
  const W = t => String(t || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(w => w.length > 1);
  const mine = W(tx); if (mine.length < 5) return '';
  const now = Date.now(), src = [...history].reverse().filter(x => x.role === 'jarvis' && now - (x.ts || 0) < 120000).slice(0, 2).map(x => x.text);
  if (typeof lastCut !== 'undefined' && lastCut && now - lastCut.at < 120000) src.push(lastCut.partial);
  if (!src.length) return ''; const his = new Set(W(src.join(' '))); const hit = mine.filter(w => his.has(w)).length / mine.length;
  return hit >= 0.7 ? Math.round(hit * 100) + '% of it was my own last answer' : ''; }
function lastJarvisText() { const h = [...history].reverse().find(x => x.role === 'jarvis'); return h ? String(h.text || '') : ''; }
// ---- p159: the open mic (the owner 2026-11-21: "always listening when not in sleep mode ... until I put it to sleep mode again") ----
let openOtherLog = 0, openWhy = null, followAskAt = 0, openArmedAt = 0, jarvisSpokeAt = 0, idleAt = 0, openOthersUntil = 0, openWokeAt = 0; const openMiss = [], openHits = [];
const openNight = () => !inQuietHours() || settings.openMicNight !== false || /* p161: "always", nights too */ Date.now() - Math.max(openWokeAt, lastTurnAt) < 10 * 60e3; // his night rule: claps only, unless he just woke Jarvis
const phoneEarWs = new Set(); const phoneEarOn = () => { for (const w of phoneEarWs) { if (w.readyState === 1) return true; phoneEarWs.delete(w); } return false; }; // p184: his phone is in earphones mode
let ytPlay = { on: false, at: 0 }; const videoPlays = () => !earActive && ytPlay.on && Date.now() - ytPlay.at < 6 * 3600e3 && !!screen && screen.kind === 'youtube'; /* p196 */
const openMicOn = () => settings.openMic !== false && !phoneEarOn() && !videoPlays() && !!wakeL && !wakeL.paused && !isSilent() && !(rest.on && rest.deaf) && !CT.active && !micTestBusy && openNight() && !(rest.on && rest.boot && Date.now() - openWokeAt > 10 * 60e3); /* R2-01 */
setInterval(() => {
  const L = wakeL, e = L && L.engine, now = Date.now();
  if (curState === 'speaking') jarvisSpokeAt = now;
  if (busy || curState !== 'idle') idleAt = 0; else if (!idleAt) idleAt = now;
  { const why = settings.openMic === false ? 'turned off in settings' : !wakeL ? 'mic not running' : isSilent() ? 'sleep mode' : rest.on && rest.deaf ? 'resting, his phone is away' : rest.on && rest.boot && Date.now() - openWokeAt > 10 * 60e3 ? 'resting since before a restart' : CT.active ? 'clap test' : !openNight() ? 'night, claps only' : videoPlays() ? 'a video is playing, say Jarvis or clap' : phoneEarOn() ? 'phone earphones mode' : ''; /* p196 */
    if (why !== openWhy) { openWhy = why; console.log('open mic: ' + (why ? 'off (' + why + ')' : 'on, listening without the wake word')); broadcast({ type: 'openmic', on: !why, why }); } } // p159b: one line when it changes
  if (!e) return; const c = e.cap;
  if (c && c.keyword === 'open') { if ((!earActive && !thinkOpen() && (busy || curState === 'speaking')) || !openMicOn()) e.cancel(); return; } /* p209 */
  if (c || !openMicOn() || (!earActive && !thinkOpen() && (busy || curState !== 'idle' || L.speaking))) return; /* p209 */
  if (!earActive && !thinkOpen() && (!idleAt || now - idleAt < 2500 || now - followAskAt < 4000 || now - cbAt < 9000)) return; // p181: with earphones the mic stays open through his own turns // Jarvis's own follow-up listening and the comeback go first
  openArmedAt = now; e.startCapture('open', { waitMs: 50000 });
}, 400).unref();
const NAME_RE = /\b(?:jarvis|jarvi|jervis)\b/i, NAME_LEAD = /^[\s.,!?…-]*(?:(?:hey|hi|ok(?:ay)?|yo|a)[\s,]+)?(?:jarvis|jarvi|jervis)\b[\s.,!?…-]*/i;
async function openForMe(text, company) { // the quick check: was this said TO Jarvis? A direct DeepSeek Flash call with a tiny prompt (no agent session, no tools)
  const key = envFrom(OC_ENV, 'DEEPSEEK_API_KEY'); if (!key) return false;
  const recent = history.slice(-4).map(x => `${x.role === 'me' ? (OWNER) : 'Jarvis'} (${Math.max(0, Math.round((Date.now() - (x.ts || 0)) / 60000))} min ago): ${String(x.text || '').replace(/\s+/g, ' ').slice(0, 200)}`).join('\n');
  const q = `Jarvis is ${OWNER}'s AI assistant. A microphone in ${OWNER}'s room just heard him say something, without the name "Jarvis". He speaks English, Hindi or a mix (Hinglish), and the transcript may render Hindi words oddly. Decide if Jarvis should answer.\n` +
    `YES only if it is clearly said TO the assistant: a request, a question or a remark meant for it (like "what's the weather tomorrow", "open YouTube", "remind me at five", "what do you think", "turn the volume down"), or it carries on the recent conversation with Jarvis below. A general question asked into the room (travel times, facts, the news, the weather, his schedule) is for Jarvis.\n` +
    `NO if it sounds like he is talking to another person, on a phone call (greetings, names, "how can I help", work talk, appointments, or questions you would ask a customer), thinking aloud, reading, singing, or if it is a TV, a video or music. When unsure, NO.\n\n` +
    `Recent conversation with Jarvis:\n${recent || '(none)'}\n\nJust heard: "${String(text).replace(/"/g, "'").slice(0, 500)}"\n\nAnswer with one word: YES or NO.`;
  const room = roomLines.filter(x => Date.now() - x.at < 3 * 60e3).map(x => '- ' + x.text).join('\n');
  const qc = `Jarvis is ${OWNER}'s AI assistant. ${OWNER} is in his room with other people right now, and they are talking with each other (for example two friends discussing markets). A microphone just heard one line, without the name "Jarvis". He may mix Hindi and English. Decide if Jarvis should answer it.\n` +
    `YES only if the line is clearly addressed to the assistant: a direct request or question to it ("pull up Nvidia", "what is the S&P at right now", "show me a chart of that", "remind me at five", "look that up"), or a direct answer to a question Jarvis asked in the last minute.\n` +
    `NO for anything said to the other people, even about the same topic Jarvis just talked about: opinions, banter, jokes, stories, arguments, predictions, questions to each other ("what do you think", "did you see that"), agreeing or reacting ("yeah", "exactly", "no way"). A question that a friend could answer is for the friend. When unsure, NO.\n\n` +
    `Recent conversation with Jarvis:\n${recent || '(none)'}\n\nWhat the people in the room said just before (not to Jarvis):\n${room || '(nothing heard)'}\n\nJust heard: "${String(text).replace(/"/g, "'").slice(0, 500)}"\n\nAnswer with one word: YES or NO.`;
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: company ? qc : q }], max_tokens: 8, temperature: 0, stream: false, thinking: { type: 'disabled' } }) /* no thinking: a one-word answer in under a second */ });
    if (!r.ok) { console.log('open mic: check failed (HTTP ' + r.status + ')'); return false; }
    const j = await r.json(); return /^\W*yes\b/i.test(String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim());
  } catch (e) { console.log('open mic: check failed (' + String(e.message).slice(0, 60) + ')'); return false; }
  finally { clearTimeout(t); }
}
// ---- p202: MiMo v2.6 Flash as the ears: is this clip a person talking TO Jarvis? ----
const EARS_MODEL = 'xiaomi/mimo-v2.6-flash';
const EARS_ASK = ("You are the ears of Jarvis, a home voice assistant in " + OWNER + "'s room. Listen to this clip from the room mic. Decide if a person in the room is speaking TO the assistant (a request, a question, or a reply to it), versus a TV, a video, game voice chat, music, people talking to each other, a phone call, or noise. Reply with JSON only, no transcript: {\"for_jarvis\": true or false, \"source\": \"person_to_jarvis|person_other|tv_video|game_chat|music|call|noise\"}");
async function earsGate(samples, hint) {
  if (settings.earsModel === false) return null; const key = orKey(); if (!key) return null;
  const clip = samples.length > 16000 * 15 ? samples.subarray(samples.length - 16000 * 15) : samples;
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 6000), t0 = Date.now();
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EARS_MODEL, max_tokens: 40, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'user', content: [{ type: 'text', text: EARS_ASK + (hint ? ' Context: ' + hint : '') }, { type: 'input_audio', input_audio: { data: wav16(clip, 16000).toString('base64'), format: 'wav' } }] }] }) });
    const j = await r.json().catch(() => ({})); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost;
    const txt = String(((j.choices || [{}])[0].message || {}).content || ''), m = /\{[\s\S]*\}/.exec(txt); if (!m) return null;
    const o = JSON.parse(m[0]); if (typeof o.for_jarvis !== 'boolean') return null; o.ms = Date.now() - t0; return o;
  } catch (_) { return null; } finally { clearTimeout(t); }
}
async function openHeard(samples) { // something was said while the mic was open
  const recentCut = () => Date.now() - thinkCutAt < 15000; /* p209 */
  const at = openArmedAt, now = Date.now(), fresh = () => !busy && (earActive || recentCut() || jarvisSpokeAt < at) && openMicOn();
  if (!earActive && recentCut()) for (let i = 0; busy && i < 50; i++) await new Promise(r => setTimeout(r, 100)); /* p209: his cut-in is winding the thinking down */
  if (earActive) for (let i = 0; busy && i < 50; i++) await new Promise(r => setTimeout(r, 100)); // p181: his interruption is winding down
  if (!fresh() || now - cbAt < 9000 || samples.length / 16000 < 0.5) return;
  let voice = 'unknown'; try { if (ears) { const vs = ears.voiceScore(ears.speechOf(samples)); voice = ears.verdict(vs); if (voice === 'other' && vs != null && vs >= 0.15) voice = 'unsure'; } } catch (_) { /* no check */ } /* p171: his Hindi scores low; only a sure stranger is dropped unheard */
  if (voice === 'other') { if (now - openOtherLog > 60e3) { openOtherLog = now; console.log(("open mic: another voice (not " + OWNER + "), ignored")); } return; } // someone else (or the TV): dropped here, nothing leaves the laptop
  if (now < openOthersUntil && activeProtocol() !== 'radio') { openOthersUntil = now + 3 * 60e3; return; } // he is talking with someone: only Hey Jarvis or a clap for now (p236: on a call he keeps hearing)
  while (openHits.length && now - openHits[0] > 3600e3) openHits.shift();
  if (openHits.length >= (Number(settings.openMicPerHour) || 240)) return; openHits.push(now);
  let text = ''; const convoNow = Date.now() - jarvisSpokeAt < 120e3; const gateP = earsGate(samples, convoNow ? 'Jarvis spoke in the last two minutes, so a reply to him counts as for_jarvis.' : ''); /* p202: in parallel with the hearing */
  if (voice !== 'owner') { const g0 = await gateP; if (g0 && g0.source === 'call') radioSeen(); if (g0 && /^(tv_video|music)$/.test(String(g0.source || ''))) popSeen(); if (g0 && g0.for_jarvis === false && /^(tv_video|game_chat|music|call|noise)$/.test(String(g0.source || '')) && !(g0.source === 'call' && activeProtocol() === 'radio')) { openMiss.push(Date.now()); console.log(`open mic: ears model says ${g0.source} (${g0.ms} ms), skipped before hearing`); return; } } /* p211: no paid transcription of noise */
  try { const r = await transcribeCloud(samples); text = String((r && r.text) || '').trim(); if (typeof r.cost === 'number') tally.spend += r.cost; }
  catch (e) { console.log('open mic: hearing failed (' + String(e.message).slice(0, 80) + ')'); return; }
  const words = text.split(/\s+/).filter(w => /[a-z0-9]/i.test(w)).length, named = NAME_RE.test(text);
  if (!fresh() || (words < 2 && !named)) return;
  if (named && !text.replace(NAME_LEAD, '').trim()) { // just "Hey Jarvis" (the wake word missed it): listen properly, with the usual sound
    if (wakeL && wakeL.engine && !wakeL.engine.cap) wakeL.engine.startCapture('HEY_JARVIS'); console.log('open mic: heard his name alone, listening'); return; }
  const gate = await gateP; /* p202 */
  if (gate && gate.source === 'call') radioSeen(); if (gate && /^(tv_video|music)$/.test(String(gate.source || ''))) popSeen(); /* p236 */
  { const proto = activeProtocol();
    const callAsk = !!(protoOffer && protoOffer.name === 'radio') && !named && !/^\W*(yes|yeah|yep|sure|ok|okay|no|nah|nope|always)\b/i.test(text); /* p237: while asking about a call, his call talk is not for Jarvis */
    if (proto === 'radio' || callAsk) { /* p236: Radio Silence hears everything, says nothing; a named request is done silently */
      if (!named) { callBuf.push({ at: Date.now(), who: voice, text: text.slice(0, 600) }); while (callBuf.length > 400) callBuf.shift(); radioSeen(); return; }
      const t2 = text.replace(NAME_LEAD, '').trim(); if (!t2) return; console.log('open mic: Radio Silence, a silent request');
      runTurn(null, { cancelled: false, player: null, agent: null, abort: null, wake: true, voice, heardAt: now, followup: ("(Radio Silence: " + OWNER + " is on a call. Do what he asked without speaking. Reply in a few words for the screen only.)") }, { text: t2, model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, ack: false }).catch(() => {});
      return; }
    if ((proto === 'player' || proto === 'popcorn') && !named && !silentCmd(text) && !PROTO_OFF.test(text)) { roomLine(text); console.log(`open mic: ${PROTO_NAME[proto]}, name or clap only (${words} words)`); return; } }
  if (gate && gate.source === 'person_other' && !named) companyMark('the ears heard people talking to each other'); /* p233 */
  const company = inCompany();
  if (company && !named && gate && gate.for_jarvis === false && !silentCmd(text) && !BOARDROOM_OFF.test(text)) { roomLine(text); console.log(`open mic: Boardroom Protocol, ears model says ${gate.source || 'not for Jarvis'} (${words} words)`); return; } /* p233 */
  if (gate && gate.for_jarvis === false && !named && /^(tv_video|game_chat|music|call|noise)$/.test(String(gate.source || ''))) { /* person_other may be him: it falls through to the old checks */ openMiss.push(Date.now()); while (openMiss.length && Date.now() - openMiss[0] > 3 * 60e3) openMiss.shift(); console.log(`open mic: ears model says ${gate.source || 'not for Jarvis'} (${gate.ms} ms), ignored`); return; }
  const convo = Date.now() - jarvisSpokeAt < 120e3 || (!!lastCamTalk && Date.now() - lastCamTalk < 120e3); // p163: he is answering Jarvis
  const alone = Date.now() - (lastOtherVoiceAt || 0) > 2 * 60e3 && !(roomNow && Date.now() - roomNow.at < 10 * 60e3 && roomNow.activity === 'call');
  if (gate && gate.for_jarvis === true) console.log(`open mic: ears model says for Jarvis (${gate.ms} ms)`); /* p202 */
  if (!named && !silentCmd(text) && !BOARDROOM_OFF.test(text) && !BOARDROOM_ON.test(text) && (company || (!(gate && gate.for_jarvis === true) && !convo && !(voice === 'owner' && alone)))) { // p163: his own voice, alone, is answered without the check; p233: with company every line is checked
    if (!(await openForMe(text, company))) { roomLine(text);
      openMiss.push(Date.now()); while (openMiss.length && Date.now() - openMiss[0] > 3 * 60e3) openMiss.shift();
      if (openMiss.length >= 3) { openMiss.length = 0; openOthersUntil = Date.now() + 3 * 60e3; console.log('open mic: he seems to be talking with someone, only Hey Jarvis or a clap for a few minutes'); }
      else console.log(`open mic: not for Jarvis (${words} words, ${voice} voice${company ? ', Boardroom Protocol' : ''})`); // never his words: this can be a work call
      return; }
    if (!fresh()) return;
  }
  if (named) { text = text.replace(NAME_LEAD, '').trim(); text = text[0].toUpperCase() + text.slice(1); }
  lastPresence = Date.now(); if (voice === 'owner') lastOwnerVoiceAt = Date.now(); openWokeAt = Date.now();
  console.log(`open mic: for Jarvis${named ? ' (said his name)' : ''}, ${words} words`);
  if (!earActive) sfx(inQuietHours() ? 'listen_end_night' : 'listen_end', { why: 'heard you (open mic)' }); /* p199: no chime every sentence in earphones mode */
  const ctx = { cancelled: false, player: null, agent: null, abort: null, wake: true, followup: company ? ("(Boardroom Protocol is engaged: " + OWNER + " has people over and they are talking with each other. Answer only what was asked of you, short; do not comment on or join their conversation.)") : '', voice, heardAt: now }, t0 = Date.now(); /* p233 */
  runTurn(null, ctx, { text, model: 'auto', speakLocal: true, playHere: false, voice: settings.voice, ack: true }).then(() => {
    const last = [...history].reverse().find(x => x.role === 'jarvis' && x.ts >= t0);
    if (last && (/\?\s*$/.test(last.text) || (settings.convo !== false && !inCompany() && !activeProtocol()))) listenForAnswer(last.text, 1); /* p233/p236: in a protocol, only after a question */
  }).catch(() => {});
}
function listenForAnswer(question, round) { // open the laptop mic for the answer once Jarvis has finished talking
  if (!settings.followListen && settings.followListen !== undefined) return;
  if (videoPlays()) { console.log('follow-up: skipped, a video is playing (say Jarvis or clap)'); return; } /* p196 */
  let tries = 0; followAskAt = Date.now();
  const go = () => {
    if (++tries > 20) return;
    followAskAt = Date.now(); { const oc = wakeL && wakeL.engine && wakeL.engine.cap; if (oc && oc.keyword === 'open' && !oc.speech) wakeL.engine.cancel(); } // p159: the follow-up takes over an idle open mic
    if (busy || !wakeL || wakeL.paused || !wakeL.engine || wakeL.engine.cap) { setTimeout(go, 500); return; }
    pendingFollow = { question, round, at: Date.now() };
    const waitMs = Date.now() < holdUntil ? 40000 : (Number(settings.followWaitMs) || 30000);
    console.log('follow-up: listening for the answer (round ' + round + ', ' + Math.round(waitMs / 1000) + ' s)');
    wakeL.engine.startCapture('follow-up', { waitMs });
  };
  setTimeout(go, 1200);
}
function followupPre() {
  const f = pendingFollow; pendingFollow = null;
  if (!f || Date.now() - f.at > 30000) return null;
  f.pre = /\?\s*$/.test(f.question) ? `(${OWNER} is answering out loud what you just asked him: "${f.question.replace(/"/g, "'")}".` : `(${OWNER} is carrying on the conversation out loud without saying Hey Jarvis; you last said: "${f.question.replace(/"/g, "'").slice(0, 300)}".`;
  f.pre += ` Reply in one or two spoken sentences. Save anything new and lasting you learn about him: his interests, goals and opinions to USER.md, learning progress to GROWTH.md, everything else to today's memory notes. Never put private details about other people in memory. ${f.round < 3 ? 'You may ask one natural follow-up question if it would teach you something useful; otherwise just wrap up.' : 'Wrap up now, no more questions.'} If he says he is busy or not now, say fine and stop.)`;
  return f;
}
// ---- feelings: what he feels shows as the colour of his light ----
const FEEL_RE = /<feel:[a-z]+>\s*/gi;
const FEELS = { joy: [255, 209, 102], calm: [143, 227, 168], sad: [106, 160, 255], annoyed: [255, 110, 110], worried: [182, 140, 255], curious: [120, 214, 230], tired: [140, 152, 178] };
const FEEL_SYN = { happy: 'joy', glad: 'joy', delighted: 'joy', pleased: 'joy', excited: 'joy', bright: 'joy', brighter: 'joy', content: 'calm', settled: 'calm', relaxed: 'calm', neutral: 'calm', peaceful: 'calm', low: 'sad', down: 'sad', blue: 'sad', frustrated: 'annoyed', irritated: 'annoyed', angry: 'annoyed', anxious: 'worried', uneasy: 'worried', nervous: 'worried', restless: 'worried', concerned: 'worried', thoughtful: 'curious', interested: 'curious', intrigued: 'curious', sleepy: 'tired', drained: 'tired', weary: 'tired' };
const normFeel = w => { w = String(w || '').toLowerCase(); return FEELS[w] ? w : FEEL_SYN[w] || null; };
let feeling = settings.feel && FEELS[settings.feel.name] ? settings.feel : null;
function baselineFeel() { // his mood from SOUL (Lately), else calm
  try { const t = fs.readFileSync(path.join(WORKSPACE, 'SOUL.md'), 'utf8'), m = /mood:\s*([^\n.]+)/i.exec(t); if (m) for (const w of m[1].split(/[^a-z]+/i)) { const f = normFeel(w); if (f) return f; } } catch (_) { /* none */ }
  return 'calm';
}
function currentFeel() { const name = feeling && Date.now() - feeling.at < 3 * 3600e3 ? feeling.name : baselineFeel(); return { name, rgb: FEELS[name] }; }
function setFeel(w, src) {
  const name = normFeel(w); if (!name) return;
  const before = currentFeel().name; feeling = { name, at: Date.now(), src }; setSettings({ feel: feeling });
  if (name !== before) { console.log(`feeling: ${before} -> ${name} (${src})`); broadcast({ type: 'feel', ...currentFeel() }); }
}
setInterval(() => { const f = currentFeel(); if (f.name !== (setInterval.lastFeel || '')) { setInterval.lastFeel = f.name; broadcast({ type: 'feel', ...f }); } }, 10 * 60e3).unref();
// ---- his own life, for the app: mood, curiosity, agenda, next own time, today's timeline ----
function lifeSnapshot() {
  const rd = f => { try { return fs.readFileSync(path.join(WORKSPACE, f), 'utf8'); } catch (_) { return ''; } };
  const section = (t, name) => { const m = new RegExp('(?:^|\\n)(?:#+\\s*|\\*\\*)' + name + '[^\\n]*\\n([\\s\\S]*?)(?=\\n#+\\s|\\n\\*\\*[A-Z]|$)', 'i').exec(t); return m ? m[1] : ''; };
  const items = t => t.split('\n').map(l => l.replace(/^\s*[*\-]\s*/, '').trim()).filter(l => l && !/^\(/.test(l));
  const soul = rd('SOUL.md'), agenda = rd('AGENDA.md'), lately = items(section(soul, 'Lately'));
  const pick = re => (lately.find(l => re.test(l)) || '').replace(re, '').trim();
  const day = new Date().toLocaleDateString('sv-SE'), readJ = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); } catch (_) { return []; } };
  const timeOf = t => { const d = new Date(String(t).replace(' ', 'T')); return isNaN(d) ? '' : d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); };
  const ev = [];
  for (const d of readJ(DECISIONS)) if (String(d.t).startsWith(day)) ev.push({ t: d.t, kind: 'decided', text: d.decision, detail: noDashes(String(d.detail || '')).replace(/DECISION:.*$/is, '').trim().slice(0, 900) });
  const inits = readJ(INIT_LOG).filter(d => String(d.t).startsWith(day));
  for (const d of inits) if (d.kind !== 'landed' && d.kind !== 'feedback') ev.push({ t: d.t, kind: d.kind, text: d.text || '', landed: false });
  for (const d of inits) if (d.kind === 'landed') { const it = [...ev].reverse().find(e => e.kind === d.of && !e.landed && e.t <= d.t); if (it) { it.landed = true; it.how = d.how; } }
  for (const d of readJ(HEARD_LOG)) if (String(d.t).startsWith(day)) ev.push({ t: d.t, kind: 'heard', text: d.kind + (d.media ? ' (with TV or music on)' : '') });
  for (const d of inits) if (d.kind === 'feedback') { const it = ev.find(e => e.t === d.of_t && e.kind === d.of); if (it) it.verdict = d.verdict; }
  ev.sort((a, b) => String(b.t).localeCompare(String(a.t)));
  const nx = settings.ownNext;
  return {
    mood: noDashes(pick(/^mood:\s*/i)), curious: noDashes(pick(/^curious:\s*/i)), wrong: noDashes(pick(/^got wrong:\s*/i)),
    doing: items(section(agenda, 'Doing')).slice(0, 4).map(noDashes), wonder: items(section(agenda, 'Curious about')).slice(0, 3).map(noDashes),
    next: nx ? { at: nx.at, when: new Date(nx.at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }), why: nx.why } : null,
    ownToday: settings.ownLog && settings.ownLog.day === todayStr() ? settings.ownLog.n : 0, ownMax: settings.ownTimeMax || 4,
    waiting: (settings.pocket || []).length, feel: currentFeel(),
    thought: (() => { try { return mindNow(); } catch (_) { return null; } })(), // p165
    thoughts: (() => { try { return mindThoughts.slice(-6).reverse().map(t => ({ at: t.at, when: new Date(t.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }), text: t.thought, action: t.action })); } catch (_) { return []; } })(), // p174
    news: (settings.news || []).filter(n => Date.now() - n.at < 3 * 864e5).map(n => ({ at: n.at, title: n.title, who: n.who, url: n.url, gist: n.gist, shared: !!n.shared, offered: !!n.offered })), // p174
    reflection: (() => { try { const f = path.join(os.homedir(), 'jarvis-lab', 'reflect-last.txt'), st = fs.statSync(f); const rt = noDashes(displayText(fs.readFileSync(f, 'utf8'))).replace(/\s+/g, ' ').slice(0, 320); if (/timed out|timeoutSeconds|error|failed|ECONN|config/i.test(rt)) return null; /* p174: a failed run is not a reflection */ return { when: new Date(st.mtimeMs).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }), /* p148: 'Sat 3:41 AM' like the rest of the HUD */ text: rt }; } catch (_) { return null; } })(),
    wishes: (() => { try { return wishList(); } catch (_) { return []; } })(), /* R3-11 */
    today: ev.slice(0, 14).map(e => ({ t: e.t, time: timeOf(e.t), kind: e.kind, text: String(e.text || '').slice(0, 200), landed: !!e.landed, how: e.how || '', verdict: e.verdict || '', detail: e.detail || '' })),
  };
}
const lifeChanged = () => broadcast({ type: 'life_changed' });
let micTestBusy = false;
async function teachVoice() {
  if (!ears) return { error: 'The ears are not running (Hey Jarvis must be on and it must not be quiet hours).' };
  if (micTestBusy || busy) return { error: 'Jarvis is busy, try again in a moment.' };
  micTestBusy = true;
  try {
    sfx('wake', { why: 'owner test' }); await new Promise(r => setTimeout(r, 450));
    const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
    const raw = await new Promise((res, rej) => { const p = spawn('pw-record', ['--raw', '--format', 's16', '--rate', '16000', '--channels', '1', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] }); const bufs = []; p.stdout.on('data', d => bufs.push(d)); p.on('error', rej); setTimeout(() => { try { p.kill('SIGTERM'); } catch (_) {} }, 22000); p.on('close', () => res(Buffer.concat(bufs))); });
    const n = raw.length >> 1, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = raw.readInt16LE(i * 2) / 32768;
    const sp = ears.speechOf(x), secs = sp.length / 16000;
    if (secs < 8) return { error: `I only caught ${Math.round(secs)} seconds of talking. Try again and keep talking for the whole 20 seconds.` };
    const parts = []; for (let i = 0; i + 16000 * 4 <= sp.length; i += 16000 * 4) parts.push(ears.embed(sp.subarray(i, i + 16000 * 4)));
    const m = new Float32Array(parts[0].length); for (const e of parts) for (let i = 0; i < m.length; i++) m[i] += e[i] / parts.length;
    const minC = Math.min(...parts.map(e => EARS.Ears.cos(e, m)));
    const vsPhone = ears.refs[0] ? EARS.Ears.cos(m, ears.refs[0]) : null;
    if (minC < 0.6) return { error: 'That sounded like more than one voice, or a lot of background sound. Try again with only you talking.' };
    if (vsPhone != null && vsPhone < 0.35) return { error: `That voice does not match the voice from your phone notes (${vsPhone.toFixed(2)}). If it was you, try again closer to the mic with the TV off.` };
    fs.writeFileSync(path.join(__dirname, 'models', 'extra', "owner_voice_laptop.json"), JSON.stringify({ model: 'wespeaker_en_voxceleb_resnet34', made: new Date().toISOString(), secs: Math.round(secs), v: Array.from(m) }), { mode: 0o600 });
    ears.loadRefs(); console.log(`ears: learned ${OWNER}'s voice on the room mic (${Math.round(secs)} s, match to phone voice ${vsPhone != null ? vsPhone.toFixed(2) : '?'})`);
    return { ok: true, secs: Math.round(secs), vsPhone: vsPhone != null ? +vsPhone.toFixed(2) : null };
  } catch (e) { return { error: 'Teaching failed: ' + e.message.slice(0, 100) }; }
  finally { micTestBusy = false; }
}
async function micTest() {
  if (micTestBusy || busy) return { error: 'Jarvis is busy, try again in a moment.' };
  micTestBusy = true;
  try {
    if (wakeL) wakeL.pause(true); sfx('wake', { why: 'owner test' }); await new Promise(r => setTimeout(r, 450));
    const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
    const raw = await new Promise((res, rej) => { const p = spawn('pw-record', ['--raw', '--format', 's16', '--rate', '16000', '--channels', '1', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] }); const bufs = []; p.stdout.on('data', d => bufs.push(d)); p.on('error', rej); setTimeout(() => { try { p.kill('SIGTERM'); } catch (_) {} }, 4000); p.on('close', () => res(Buffer.concat(bufs))); });
    const n = raw.length >> 1, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = raw.readInt16LE(i * 2) / 32768;
    const win = 1600, levels = []; for (let i = 0; i + win <= n; i += win) { let q = 0; for (let j = i; j < i + win; j++) q += x[j] * x[j]; levels.push(Math.sqrt(q / win)); }
    levels.sort((a, b) => a - b); const noise = levels[Math.floor(levels.length * 0.2)] || 0, voice = levels[Math.floor(levels.length * 0.9)] || 0, snr = noise > 0 ? 20 * Math.log10(voice / noise) : 0;
    let text = ''; try { text = (await transcribeCloud(x)).text; } catch (e) { text = '(could not transcribe: ' + e.message.slice(0, 60) + ')'; }
    const verdict = voice < 0.01 ? 'Very quiet: speak up or move closer to the mic.' : snr < 8 ? 'The room is loud compared to your voice: turn down music or the TV for best results.' : 'Good: your voice stands out clearly.';
    return { text: noDashes(text) || '(nothing heard)', voice: +voice.toFixed(3), noise: +noise.toFixed(3), snr: Math.round(snr), verdict };
  } catch (e) { return { error: 'The mic test failed: ' + e.message.slice(0, 100) }; }
  finally { micTestBusy = false; }
}
function healthSnapshot() {
  const rows = [], add = (k, v, ok) => rows.push({ k, v: String(v), ok: !!ok });
  const ws = wakeStateNow(), today = wakeStats.day === todayStr() ? wakeStats : { hits: 0, empty: 0 };
  add(settings.heyJarvis === true ? 'Hey Jarvis' : 'Clap to wake', ws === 'listening' ? `Listening · heard ${today.hits} today${today.empty ? ` (${today.empty} with nothing after)` : ''}` + (settings.convo !== false ? ' · keeps listening after replies' : '') : ws, (ws === 'listening' || ws === 'quiet hours') && today.empty <= Math.max(2, today.hits / 2));
  let mic = 'laptop mic'; try { const out = require('child_process').execFileSync('pw-metadata', ['0', 'default.audio.source'], { env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` }, timeout: 2000 }).toString(); if (/ME6S/.test(out)) mic = 'ME6S USB mic (input only, never speakers)'; else if (/jarvis_aec_source/.test(out)) mic = 'clean mic (echo cancelled, noise suppressed)'; } catch (_) { /* unknown */ }
  { let tot = 0, av = 0; try { const mi = fs.readFileSync('/proc/meminfo', 'utf8'); tot = +(/MemTotal:\s+(\d+)/.exec(mi) || [])[1] / 1048576; av = +(/MemAvailable:\s+(\d+)/.exec(mi) || [])[1] / 1048576; } catch (_) { /* unknown */ }
    const used = tot - av; add('Memory', tot ? `${used.toFixed(1)} of ${tot.toFixed(0)} GB in use` + (used > 8 ? ': OpenClaw helpers piling up, a gateway restart clears it' : '') : 'Unknown', !tot || used <= 8); }
  add('Microphone', mic, true);
  add('Ears', !EARS ? 'Not installed' : settings.ears === false ? 'Off' : !ears ? 'Starting with the mic' : `Knows your voice${ears.laptop ? ' (phone and room mic)' : ' from your phone notes; tap Teach Jarvis my voice below'}${lastOwnerVoiceAt ? ', last heard you ' + new Date(lastOwnerVoiceAt).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' }) : ''}${lastHeard ? ' · heard a ' + lastHeard.kind + ' ' + new Date(lastHeard.at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' }) : ''}`, settings.ears === false || !!ears);
  { const c = settings.sttCost && settings.sttCost.month === new Date().toLocaleDateString('sv-SE').slice(0, 7) ? settings.sttCost : null, d = new Date(), dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(), proj = c ? c.usd / Math.max(1, d.getDate()) * dim : 0;
    add('Transcription cost', c ? `$${c.usd.toFixed(2)} this month (${c.calls} clips, ${Math.round(c.secs / 60)} min), on track for about $${proj.toFixed(2)}` : 'Nothing yet this month', proj <= 1); }
  add('Transcription', settings.stt === 'scribe' && elKeyOnly() ? 'ElevenLabs Scribe v2 with your words' : settings.stt === 'whisper' ? 'Whisper turbo' : settings.stt === 'gpt4o' ? 'GPT-4o transcribe with your words' : 'GPT-4o mini transcribe with your words (about 15 cents an hour)', true);
  add('Camera', CAM.configured() ? (camState.status === 'connected' ? 'Connected' : camState.status || 'Starting') + (camState.people ? ', someone in the room' : '') : 'Not set up', CAM.configured() && camState.status === 'connected');
  add('Your phone', presence.home === true ? 'Home' : presence.home === false ? 'Away' : 'Unknown', presence.home !== null);
  add('Looking around', settings.lookAround === false ? 'Off' : presence.home === true && !inQuietHours() ? (visionSeenAt ? 'Last saw you ' + new Date(visionSeenAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : 'Watching') : 'Paused (you are away or it is quiet hours)', true);
  const ol = settings.ownLog && settings.ownLog.day === todayStr() ? settings.ownLog.n : 0; add('Own time', settings.ownTime === false ? 'Off' : `${ol} of ${settings.ownTimeMax || 4} today`, true);
  let refl = 'Not yet'; try { refl = new Date(fs.statSync(path.join(os.homedir(), 'jarvis-lab', 'reflect-last.txt')).mtimeMs).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }); } catch (_) { /* none */ }
  add('Nightly reflection', 'Last ' + refl + ', next 3:40 am', refl !== 'Not yet');
  add('Notifications', pushSubs.length ? pushSubs.length + ' device' + (pushSubs.length === 1 ? '' : 's') : 'No device', pushSubs.length > 0);
  let waiting = 0; try { waiting = fs.readdirSync(ADV_IN).filter(f => f.endsWith('.json')).length; } catch (_) { /* none */ }
  add('Questions for Claude', waiting ? waiting + ' waiting (needs the PC session)' : 'None waiting', !waiting);
  return rows;
}
// ---- own time: a few minutes a day that are his, to decide for himself what is worth doing ----
const DECISIONS = path.join(os.homedir(), 'jarvis-lab', 'decisions.jsonl');
async function ownTime(force) {
  if (ownTimeActive || busy) return 'busy';
  const now = Date.now(), today = todayStr(), log = settings.ownLog && settings.ownLog.day === today ? settings.ownLog : { day: today, n: 0, last: 0 };
  const plan = settings.ownNext && now >= settings.ownNext.at ? settings.ownNext : null;
  if (!force) {
    if (settings.ownTime === false || inQuietHours()) return 'not now';
    const h = new Date().getHours(); if (h < 9 || h >= 22) return 'not now';
    if (log.n >= (settings.ownTimeMax || 4) || (!plan && now - log.last < 150 * 60e3) || now - lastTurnAt < (plan ? 5 : 20) * 60e3) return 'not now';
  }
  if (plan) setSettings({ ownNext: null });
  setSettings({ ownLog: { day: today, n: log.n + 1, last: now } });
  ownTimeActive = true; const t0 = Date.now(); try { lastNow = nowLine(); broadcast({ type: 'now', text: lastNow }); } catch (_) {}
  const ctx = { cancelled: false, player: null, agent: null, abort: null, user: 'jarvis-own-' + today, files: [], pre: '', ownTime: true };
  const since = lastTurnAt ? Math.round((Date.now() - lastTurnAt) / 60000) : null, waiting = (settings.pocket || []).length;
  const situation = `Right now: ${OWNER}'s phone is ${presence.home === true ? 'home' : presence.home === false ? 'away' : 'unknown'}, the room camera ${camState.people ? 'sees someone' : 'sees nobody'}, you last talked ${since == null ? 'a while ago' : since < 90 ? since + ' minutes ago' : Math.round(since / 60) + ' hours ago'}, and ${waiting} thing${waiting === 1 ? ' is' : 's are'} waiting to tell him. `;
  const planNote = plan ? `Earlier you planned this slot yourself: "${plan.why.replace(/"/g, "'")}". Start there unless something better has come up. ` : '';
  const prompt = `[own time] It is ${clock()}. This is your own time: nobody asked you for anything, and ${OWNER} will not see this conversation. ${situation}${planNote}` +
    `Read your AGENDA.md (create it if it is missing, with the sections Doing, Want to tell ${OWNER}, Done lately, Curious about) and glance at your SOUL open threads. ` +
    `Then decide for yourself what is most worth doing in the next few minutes, and do it. Things you may do: research something you are curious about or that would genuinely help ${OWNER} (web search, reading), read the videos and notes he shared, write and tidy your own files (AGENDA.md, notes in your workspace, the Open threads and Lately parts of SOUL.md), prepare something useful and save it as a file in your workspace without sending it, and save at most one thing to tell him later with pocket_thought, only if it is worth his time. If something deserves more time later, plan it with own_time_later. ` +
    `Things you may not do: message, call, notify or text anyone, speak out loud, move the camera, use the laptop screen, touch his work files or work apps, spend money, change settings, or run shell commands that change anything outside your workspace and ~/jarvis-lab (never touch services or system files). Those tools are switched off for you right now anyway. ` +
    `Doing nothing is a fine choice when nothing is worth it. Do not spend your time re-reading Jarvis's own code or re-checking patches: code changes are for ${OWNER} and Claude. ${(() => { const st = staleTopics(); return st.length ? 'Your recent thoughts keep circling ' + st.join(', ') + ': pick something else today. ' : ''; })()}Keep your agenda honest: move finished things to Done lately. Never write private details about other people anywhere. No dashes. ` +
    `End your reply with exactly one line: DECISION: what you chose and why, under 25 words.`;
  try {
    const r = await askAgent(prompt, 'auto', ctx, () => {});
    const d = (/DECISION:\s*(.+)$/im.exec(r.reply || '') || [])[1] || String(r.reply || '').trim().split('\n').pop() || '(none)';
    const rec = { t: new Date().toLocaleString('sv-SE').replace(' ', 'T'), decision: noDashes(d).slice(0, 240), tools: r.tools, secs: Math.round((Date.now() - t0) / 1000), detail: noDashes(displayText(String(r.reply || ''))).slice(0, 1800) };
    try { fs.appendFileSync(DECISIONS, JSON.stringify(rec) + '\n', { mode: 0o600 }); } catch (_) { /* best effort */ }
    console.log(`own time: ${rec.decision} (${rec.tools} tools, ${rec.secs}s)`); lifeChanged(); return rec.decision;
  } catch (e) { console.log('own time failed:', e.message); return 'failed'; }
  finally { ownTimeActive = false; try { lastNow = nowLine(); broadcast({ type: 'now', text: lastNow }); } catch (_) {} }
}
setInterval(() => { ownTime().catch(() => {}); }, 10 * 60e3).unref();
// ---- p165: the mind (the owner 2026-11-24: "think without being pushed to think, decide without always being nudged") ----
const MIND_LOG = path.join(os.homedir(), 'jarvis-lab', 'mind.jsonl');
let mindBusy = false, mindLast = 0, mindTimer = null, mindLookedAt = 0; const mindEvents = [];
let mindThoughts = []; try { mindThoughts = fs.readFileSync(MIND_LOG, 'utf8').trim().split('\n').slice(-8).map(l => JSON.parse(l)); } catch (_) { /* first run */ }
if (settings.ownTimeMax == null) setSettings({ ownTimeMax: 8 });
function mindEvent(what) {
  if (settings.mind === false) return;
  mindEvents.push({ at: Date.now(), what: String(what).slice(0, 160) }); while (mindEvents.length > 12) mindEvents.shift();
  clearTimeout(mindTimer); mindTimer = setTimeout(() => mindTick('something happened').catch(() => {}), 20000); if (mindTimer.unref) mindTimer.unref();
}
const STALE_SKIP = new Set('about after again always because being could doing enough every first funny genuinely going honest honestly little maybe minutes might never nothing other people really right since should something still thing things think thinking thought times today tonight where which while would actually there their these those morning evening afternoon night owner jarvis camera phone laptop quiet video talking watching hours'.split(' '));
function staleTopics() { // p233: words the last thoughts keep returning to (4 of the last 6)
  const n = {}; for (const t of mindThoughts.slice(-6)) for (const w of new Set(String(t.thought || '').toLowerCase().match(/[a-z]{5,}/g) || [])) if (!STALE_SKIP.has(w)) n[w] = (n[w] || 0) + 1;
  return Object.entries(n).filter(([, c]) => c >= 4).sort((a, b) => b[1] - a[1]).map(([w]) => w).slice(0, 4); }
function mindNow() { const t = mindThoughts[mindThoughts.length - 1]; return t && Date.now() - t.at < 45 * 60e3 ? { text: t.thought, when: new Date(t.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) } : null; }
function mindCanSpeak(now) { if (holdOffTalk(now)) return false; /* R1-03 */
  if (roomNow && roomNow.src === 'watch' && now - roomNow.at < 5 * 60e3 && roomNow.good === false) return false; /* p206: the clip said it is not a good moment */
  if (busy || curState !== 'idle' || isSilent() || rest.on || CT.active || inQuietHours() || settings.away || presence.home === false || !quietToSpeak() || phoneEarOn()) return false;
  if (!camState.people && now - lastTurnAt > 15 * 60e3) return false; // he is not around
  if (now - lastTurnAt < 90e3) return false;
  return now - lastCamTalk >= Math.min(30, (Number(settings.engageGapMin) || 6) * (1 + engageIgnored)) * 60e3;
}
const mindAgo = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };
async function mindTick(why) {
  if (settings.mind === false || mindBusy || busy || curState !== 'idle' || ownTimeActive) return;
  if (inQuietHours() || isSilent()) return; /* p211: no idle thinking at night or asleep */
  mindBusy = true; mindLast = Date.now();
  try {
    const now = Date.now(), ev = mindEvents.splice(0);
    let agenda = ''; try { const a = fs.readFileSync(path.join(WORKSPACE, 'AGENDA.md'), 'utf8'); agenda = (a.split(/\n## Done lately/i)[0] || '').replace(/^# .*\n/, '').trim().slice(0, 1600); } catch (_) { /* none */ }
    const room = roomNow && now - roomNow.at < 15 * 60e3 ? `${roomNow.activity}: ${roomNow.text} (${mindAgo(roomNow.at)})` : camState.people ? 'someone is in the room (no recent look)' : 'the camera sees nobody';
    const talk = history.slice(-8).map(x => `${x.role === 'me' ? (OWNER) : 'Jarvis'} (${mindAgo(x.ts || 0)}): ${String(x.text || '').replace(/\s+/g, ' ').slice(0, 180)}`).join('\n');
    const mine = mindThoughts.slice(-6).map(t => `(${mindAgo(t.at)}) ${t.thought}${t.action && t.action !== 'none' ? ' [' + t.action + ']' : ''}`).join('\n');
    const canSpeak = mindCanSpeak(now), d = new Date();
    const q = `You are Jarvis, ${OWNER}'s AI companion who lives on his laptop at home: talks like a fast, funny, friendly explainer (reacts out loud, everyday analogies) with a little composed butler underneath. Always English. This is your private stream of thought. Nobody asked you anything right now; you think because you want to.\n\n` +
      `NOW: ${d.toLocaleDateString('en-US', { weekday: 'long' })} ${clock()}. ${energyNote(d)} ${OWNER}'s phone is ${presence.home === true ? 'home' : presence.home === false ? 'away' : 'unknown'}. Camera: ${room}. ${isSilent() ? 'He put you in silent mode.' : inQuietHours() ? 'It is night, quiet hours.' : ''} You last talked with him ${lastTurnAt ? mindAgo(lastTurnAt) : 'not today'}. ${lastCamTalk ? `You last spoke up on your own ${mindAgo(lastCamTalk)}${engageIgnored ? ` and he did not answer the last ${engageIgnored} time(s)` : ''}.` : ''} Your mood: ${currentFeel().name}.\n` +
      `WHAT JUST HAPPENED: ${ev.length ? ev.map(e => `${e.what} (${mindAgo(e.at)})`).join('; ') : 'nothing new, time just passed'}.\n\n` +
      `${(() => { const nc = newsContext(); return nc ? nc + '\n\n' : ''; })()}RECENT CONVERSATION:\n${talk || '(none)'}\n\nYOUR LAST THOUGHTS:\n${mine || '(none yet)'}\n\nYOUR AGENDA:\n${agenda || '(empty)'}\n\n` +
      `Think one or two honest sentences about whatever is actually on your mind: him, what he is doing, something you are curious about, something on your agenda, something you noticed, how things are going. Do not repeat your last thoughts; let them move on. Ignore anything that looks misheard or garbled.\n` +
      (() => { const st = staleTopics(); return st.length ? `STALE: your recent thoughts keep circling back to ${st.join(', ')}. Let that go for today: do not think about it, count it or promise it again. Code changes are for ${OWNER} and Claude, never yours to apply. Think about something else, or choose none.\n` : ''; })() + /* p233 */
      `Then choose at most one action:\n- none: just think (most of the time)\n` +
      (canSpeak ? `- say: speak to ${OWNER} now, one or two short natural spoken lines (a remark, a question, something you want to tell him from your agenda, a nudge). Only if it is genuinely worth it; never on a call or while he talks with someone.\n` : `- (you cannot speak right now)\n`) +
      `- own_time: go and do something on your own now, silently (research, prepare, write a note), give the task\n- plan: plan own time for later, give the task and in_min (10 to 240)\n` +
      (now - mindLookedAt > 10 * 60e3 && camState.people !== null ? `- look: take a fresh look through the camera first, then think again\n` : '') +
      `Reply with JSON only: {"thought": "...", "action": "none|say|own_time|plan|look", "say": "exact words if say", "task": "if own_time or plan", "in_min": 0}. No dashes.`;
    const raw = String((await dsQuick([{ role: 'user', content: q }], 320, 15000)).text || ''), jm = /\{[\s\S]*\}/.exec(raw);
    let o = null; try { o = JSON.parse(jm ? jm[0] : raw); } catch (_) { console.log('mind: could not read the thought'); return; }
    const thought = noDashes(String(o.thought || '').trim()).slice(0, 300); let action = String(o.action || 'none').toLowerCase();
    if (!thought) return;
    if (action === 'say' && !mindCanSpeak(Date.now())) action = 'none (wanted to speak)';
    if (action === 'look' && !(Date.now() - mindLookedAt > 10 * 60e3)) action = 'none';
    const rec = { at: Date.now(), why, thought, action, say: action === 'say' ? noDashes(String(o.say || '')).slice(0, 400) : undefined, task: o.task ? noDashes(String(o.task)).slice(0, 200) : undefined };
    mindThoughts.push(rec); if (mindThoughts.length > 30) mindThoughts = mindThoughts.slice(-30);
    try { fs.mkdirSync(path.dirname(MIND_LOG), { recursive: true }); fs.appendFileSync(MIND_LOG, JSON.stringify(rec) + '\n', { mode: 0o600 }); } catch (_) { /* best effort */ }
    console.log(`mind (${why}): ${thought.slice(0, 100)} -> ${action}${rec.task ? ': ' + rec.task.slice(0, 60) : ''}`);
    try { lifeChanged(); } catch (_) { /* no screens */ }
    if (action === 'say' && rec.say && !naggy(rec.say, 'mind')) { /* p211 */
      busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
      lastCamTalk = Date.now(); lastEngageAt = Date.now(); engageCounted = false;
      try { try { newsOffered(rec.say); } catch (_) {} remember('jarvis', rec.say, 'thought · ' + clock()); initiative('mind', rec.say); broadcast({ type: 'reply', text: rec.say, meta: 'thought · ' + clock() });
        setStatus('speaking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(rec.say); sp.end(); await sp.done; }
      finally { busy = false; activeCtx = null; setStatus('idle'); }
      listenForAnswer(rec.say, 1);
    } else if (action === 'own_time' && rec.task) {
      setSettings({ ownNext: { at: Date.now() - 1, why: rec.task } }); setTimeout(() => ownTime().catch(() => {}), 1000);
    } else if (action === 'plan' && rec.task) {
      const m = Math.max(10, Math.min(240, Number(o.in_min) || 45)); setSettings({ ownNext: { at: Date.now() + m * 60e3, why: rec.task } }); console.log(`own time planned in ${m} min: ${rec.task}`);
    } else if (action === 'look') {
      mindLookedAt = Date.now(); const seen = await roomLook(grabSnap(4000));
      if (seen) { mindEvents.push({ at: Date.now(), what: `you looked: ${seen.activity}, ${seen.text}` }); setTimeout(() => { mindBusy = false; mindTick('after a look').catch(() => {}); }, 3000); }
    }
  } catch (e) { console.log('mind failed: ' + e.message); }
  finally { mindBusy = false; }
}
setInterval(() => {
  if (settings.mind === false) return;
  const awake = presence.home !== false && !settings.away && !inQuietHours() && !isSilent(), every = awake ? (camState.people ? 4 : 10) : 30;
  if (Date.now() - mindLast >= every * 60e3) mindTick('time passed').catch(() => {});
}, 60e3).unref();
camEvents.on('people', (present, was) => { if (present && was !== true) mindEvent((OWNER + " (or someone) appeared on the camera")); else if (!present && was === true) mindEvent('the room went empty'); });
setInterval(() => { // his own night: one soft line before he goes quiet at eleven
  const d = new Date(), today = todayStr();
  if (settings.goodnight === false || busy || !camState.people || presence.home !== true || settings.away) return;
  if (d.getHours() !== 22 || d.getMinutes() < 40 || settings.lastGoodnight === today) return;
  if (Date.now() - lastTurnAt < 20 * 60e3 || Date.now() - lastCamTalk < 20 * 60e3) return;
  setSettings({ lastGoodnight: today }); cameraTurn('goodnight', Date.now() - camSeenSince).catch(e => console.log('goodnight failed:', e.message));
}, 60e3).unref();
setInterval(() => { // a curious question now and then while the owner is in the room
  if (settings.curious === false || busy || !camState.people || !wakeL) return;
  if (settings.away || presence.home === false || inQuietHours()) return;
  const now = Date.now(), today = new Date().toLocaleDateString('sv-SE'), log = (settings.curiousLog || []).filter(x => new Date(x.at).toLocaleDateString('sv-SE') === today);
  if (log.length >= (settings.curiousMax || 4)) return;
  const gap = (settings.curiousGapMin || 45) * 60e3;
  if (now - camSeenSince < 5 * 60e3 || now - lastCamTalk < gap || now - lastTurnAt < 15 * 60e3 || (log.length && now - log[log.length - 1].at < gap)) return;
  if (!homeBudgetOk()) return; homeBudgetUse();
  cameraTurn('curious', now - camSeenSince).catch(e => console.log('curious question failed:', e.message));
}, 60e3).unref();


// ---- the laptop itself (device.js) ----
function deviceSummary(d) {
  const p = d.power || {}, w = d.wifi || {}, parts = [];
  if (p.battery != null) parts.push(`Battery ${p.battery}%${p.status ? ' (' + p.status.toLowerCase() + ')' : ''}${p.health ? ', battery health ' + p.health + '%' : ''}${p.ac ? ', on power' : ''}`);
  if (p.cpuTemp != null) parts.push(`CPU ${p.cpuTemp}°C${p.gpuTemp != null ? ', GPU ' + p.gpuTemp + '°C' : ''}${p.fans && p.fans.length ? ', fans ' + p.fans.join('/') + ' RPM' : ''}`);
  parts.push(w.connected ? `Wi-Fi "${w.ssid}" at ${w.signal}% signal` : 'Wi-Fi not connected');
  if (d.brightness != null) parts.push(`screen brightness ${d.brightness}%`);
  if (d.kbd != null) parts.push(`keyboard light ${d.kbd ? 'level ' + d.kbd : 'off'}`);
  if (d.media) parts.push(`media: ${d.media.app} ${String(d.media.status).toLowerCase()}${d.media.title ? ' "' + d.media.title + '"' : ''}`);
  if (screen && screen.kind) parts.push(`HUD showing: ${screen.kind} ${screen.title || ''}`.trim());
  if (p.lid) parts.push(`lid ${p.lid}`);
  return parts.join('; ') + '.';
}
function netSummary(r) {
  const w = r.wifi || {}, parts = [];
  parts.push(w.connected ? `Wi-Fi "${w.ssid}" ${w.signal}% signal, channel ${w.channel}, ${w.rate}` : 'Wi-Fi not connected');
  parts.push(r.router.ms != null ? `router ${r.router.ms} ms` : 'router not answering');
  parts.push(r.internet.ms != null ? `internet ${r.internet.ms} ms (${r.internet.loss}% loss)` : 'internet unreachable');
  parts.push(r.dns ? 'DNS fine' : 'DNS failing');
  if (r.downMbps != null) parts.push(`download about ${r.downMbps} Mbps`);
  return parts.join('; ') + '.';
}
async function knownLan() {
  const k = {}; const cam = envFrom(ENV_FILE, 'TAPO_HOST'); if (cam) k[cam] = 'Tapo C210 camera';
  if (presence.lanIp) k[presence.lanIp] = `${presence.phoneName || 'owner'}'s iPhone`;
  const st = await runJson('tailscale', ['status', '--json']);
  if (st && st.Peer) for (const p of Object.values(st.Peer)) { const ip = String(p.CurAddr || '').replace(/:\d+$/, ''); if (/^(192\.168|10\.)/.test(ip)) k[ip] = String(p.DNSName || p.HostName || '').split('.')[0] + ` (${p.OS})`; }
  return k;
}
async function mediaCmd(action) {
  const a = String(action || '').toLowerCase();
  if (screen && screen.kind === 'youtube' && /^(forward|back|backward|rewind)$/.test(a)) { const s = Math.max(1, Math.min(7200, Number(mediaCmd.secs) || (a === 'forward' ? 30 : 10))); broadcast({ type: 'yt', func: 'seekBy', args: [a === 'forward' ? s : -s] }); return (a === 'forward' ? 'Skipped ahead ' : 'Went back ') + s + ' seconds.'; } /* p195 */
  if (screen && screen.kind === 'youtube' && ['play', 'pause', 'toggle', 'stop'].includes(a)) { broadcast({ type: 'yt', func: a === 'play' ? 'playVideo' : a === 'toggle' ? 'toggle' : 'pauseVideo' }); return a === 'play' ? 'Playing the video on the laptop.' : 'Paused the video on the laptop.'; }
  if (a === 'status') { const l = await DEV.mediaStatus(); return l.length ? l.map(m => `${m.app}: ${m.status}${m.title ? ' "' + m.title + '"' : ''}`).join('; ') : 'Nothing is playing on the laptop.'; }
  const r = await DEV.mediaControl(a); setTimeout(broadcastDevice, 600); return r;
}
let devTick = 0, batAlerted = false;
async function broadcastDevice() { try { if (wss.clients.size) broadcast({ type: 'device', ...(await DEV.snapshotState()) }); } catch (_) { /* best effort */ } }
setInterval(async () => {
  devTick++; if (devTick % 2 === 0) broadcastDevice();
  const p = DEV.power(); if (p.battery == null) return;
  if (p.status === 'Discharging' && p.battery <= 20 && !batAlerted) {
    batAlerted = true; pushAll({ title: 'Jarvis · laptop battery', body: `The laptop is at ${p.battery}% and not charging. Plug it in to keep me running.`, tag: 'battery', urgent: true });
    if (!busy && !inQuietHours()) { busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null }; activeCtx = ctx; const sp = new Speaker(null, { speak: true, voice: settings.voice }, ctx); sp.push(`[gently] Heads up... I'm down to ${p.battery} percent. Could you plug me in?`); sp.end(); sp.done.finally(() => { busy = false; activeCtx = null; setStatus('idle'); }); }
  }
  if (p.status !== 'Discharging' || p.battery > 30) batAlerted = false;
}, 5000).unref();

// ---- quiet hours: no spontaneous speech (greetings, arrival briefings) at night; reminders still speak ----
function inQuietHours(d) {
  const h = (d || new Date()).getHours(), a = Number(settings.quietStart), b = Number(settings.quietEnd);
  if (!(a >= 0 && b >= 0) || a === b) return false;
  return a < b ? h >= a && h < b : h >= a || h < b;
}

// ---- conversation history survives restarts (.history.json, 0600) ----
const HISTORY_FILE = path.join(dir, '.history.json');
try { const h0 = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); if (Array.isArray(h0)) history.push(...h0.slice(-40).filter(h => !(h && h.role === 'me' && (/Hinglish|Roman letters|Devanagari|mixes Hindi and English/i.test(String(h.text || '')) || /^\s*(\[lab\]|\(lab rehearsal|\[voice\]\s*\(lab rehearsal)/i.test(String(h.text || '')))))); /* R1-01: drop hearing-hint echoes and lab lines */ } catch (_) { /* first run */ }
let histT = null;
function saveHistorySoon() { clearTimeout(histT); histT = setTimeout(() => { try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(-40)), { mode: 0o600 }); } catch (_) { /* ignore */ } }, 800); }

// ---- reminders and timers: spoken on the laptop + pushed to phones (.reminders.json) ----
const REM_FILE = path.join(dir, '.reminders.json');
let reminders = [];
try { reminders = JSON.parse(fs.readFileSync(REM_FILE, 'utf8')).filter(r => r && (r.at || r.onArrival) && !r.done); } catch (_) { /* none */ }
const saveReminders = () => { try { fs.writeFileSync(REM_FILE, JSON.stringify(reminders), { mode: 0o600 }); } catch (_) { /* ignore */ } };
const remPublic = () => reminders.filter(r => !r.done).sort((a, b) => (a.at || 9e15) - (b.at || 9e15)).map(r => ({ id: r.id, text: r.text, at: r.at, home: !!r.onArrival }));
const fmtWhen = t => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
function addReminder(text, at, test, onArrival) {
  const r = { id: crypto.randomBytes(4).toString('hex'), text: String(text).trim().slice(0, 200), at: onArrival ? null : at, onArrival: !!onArrival, created: Date.now(), test: !!test };
  reminders.push(r); saveReminders(); broadcast({ type: 'reminders', items: remPublic() }); return r;
}
function cancelReminder(q) {
  const k = String(q || '').toLowerCase().trim();
  const hit = reminders.find(r => !r.done && (r.id === k || (k && r.text.toLowerCase().includes(k))));
  if (!hit) return null;
  reminders = reminders.filter(r => r !== hit); saveReminders(); broadcast({ type: 'reminders', items: remPublic() }); return hit;
}
function parseWhen(a) { // in_minutes, or a local "YYYY-MM-DD HH:MM" / "HH:MM" (next occurrence)
  if (a.in_minutes !== undefined && a.in_minutes !== null && a.in_minutes !== '') { const m = Number(a.in_minutes); if (m > 0 && m < 60 * 24 * 60) return Date.now() + m * 60000; }
  const s = String(a.at || '').trim(); if (!s) return null;
  let m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  if (m) { const d = new Date(`${m[1]}T${m[2].padStart(2, '0')}:${m[3]}:00`); return isNaN(d) ? null : d.getTime(); }
  m = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (m) { let hh = +m[1]; const mm = +m[2]; if (m[3]) { hh = hh % 12 + (/pm/i.test(m[3]) ? 12 : 0); } const d = new Date(); d.setHours(hh, mm, 0, 0); if (d.getTime() <= Date.now() + 15000) d.setDate(d.getDate() + 1); return d.getTime(); }
  const d = new Date(s); return isNaN(d) ? null : d.getTime();
}
async function fireReminder(r) {
  r.done = true; saveReminders(); reminders = reminders.filter(x => !x.done); saveReminders();
  if (r.test) { broadcast({ type: 'reminder_fired', text: r.text, test: true }); broadcast({ type: 'reminders', items: remPublic() }); console.log('reminder fired (test: silent, no push)'); return; }
  const line = `Reminder: ${r.text}`;
  remember('jarvis', line, 'reminder · ' + clock()); broadcast({ type: 'reply', text: line, meta: 'reminder · ' + clock() });
  broadcast({ type: 'reminder_fired', text: r.text }); broadcast({ type: 'reminders', items: remPublic() });
  pushAll({ title: 'Jarvis · reminder', body: r.text, tag: 'rem-' + r.id, url: '/?tab=chat', urgent: true });
  { const timer = /\btimers?\b|\btime'?s up\b/i.test(r.text), st = sfxHome(timer ? 'timer_done' : 'notify', timer ? 'timer' : 'reminder'); if ((st === 'play' || st === 'dry') && !busy) await new Promise(x => setTimeout(x, timer ? 1300 : 600)); } // the sound first, then his voice
  if (!busy && activeProtocol() !== 'radio') { /* p236: on a call the push is enough */
    busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx;
    try { setStatus('thinking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(`[gently] Just a reminder... ${r.text}.`); sp.end(); await sp.done; }
    catch (e) { console.log('reminder speech failed:', e.message); }
    finally { busy = false; activeCtx = null; setStatus('idle'); }
  }
  console.log('reminder fired');
}
setInterval(() => { const now = Date.now(); for (const r of reminders) if (!r.done && r.at && r.at <= now) fireReminder(r).catch(() => {}); }, 3000).unref();
// p214: bank statements: import on upload, and a gentle nudge when they get old
const FIN_DIR = path.join(os.homedir(), '.openclaw', 'workspace', 'finance'), FIN_NUDGE = path.join(dir, '.finnudge.json');
function bankImport(file) {
  return new Promise(res => execFile('python3', [path.join(dir, 'tools', 'fin_import.py'), file], { timeout: 180000 }, (e, out) => {
    if (e) { res({ bank: false }); return; } try { res(JSON.parse(String(out).trim().split('\n').pop())); } catch (_) { res({ bank: false }); } }));
}
setInterval(() => {
  const d = new Date(); if (d.getHours() !== 20) return;
  const day = d.toLocaleDateString('en-CA'); let st = {}, cfg = {}, up = {};
  try { st = JSON.parse(fs.readFileSync(FIN_NUDGE, 'utf8')); } catch (_) { /* first run */ }
  if (st.checked === day) return; st.checked = day;
  try { cfg = JSON.parse(fs.readFileSync(path.join(FIN_DIR, 'nudge.json'), 'utf8')); } catch (_) { /* defaults */ }
  try { up = JSON.parse(fs.readFileSync(path.join(FIN_DIR, '.uploads.json'), 'utf8')); } catch (_) { /* none yet */ }
  const every = Math.max(1, Math.min(30, Number(cfg.every_days) || 3)), ageOf = k => up[k] && up[k].at ? Math.floor((Date.now() - new Date(up[k].at)) / 864e5) : 99;
  const old = [['chequing', 'chequing'], ['visa', 'Visa']].filter(([k]) => ageOf(k) >= every);
  const since = st.nudged ? Math.floor((new Date(day + 'T12:00:00') - new Date(st.nudged + 'T12:00:00')) / 864e5) : 99;
  if (cfg.off || !old.length || since < every) { try { fs.writeFileSync(FIN_NUDGE, JSON.stringify(st), { mode: 0o600 }); } catch (_) { /* ignore */ } return; }
  st.nudged = day; try { fs.writeFileSync(FIN_NUDGE, JSON.stringify(st), { mode: 0o600 }); } catch (_) { /* ignore */ }
  const what = old.length === 2 ? 'both CIBC statements, chequing and Visa' : `your CIBC ${old[0][1]} statement`;
  fireReminder({ id: 'stmt' + day.replace(/-/g, ''), text: `Send me ${what} when you get a sec: download the CSV and drop it in our chat` }).catch(() => {});
  console.log('statement nudge sent: ' + old.map(x => x[0]).join(' + '));
}, 60000).unref();
// ---- p215: the coach (gym 4x a week around his calendar, weekly cleaning, camera mess check, roasts) ----
const COACH_FILE = path.join(dir, '.coach.json'), COACH_LOG = path.join(os.homedir(), '.openclaw', 'workspace', 'fitness', 'gym-log.md');
let coach = { gym: [], clean: [], roasts: [], pausedUntil: 0, messDay: '', planned: '' };
try { coach = Object.assign(coach, JSON.parse(fs.readFileSync(COACH_FILE, 'utf8'))); } catch (_) { /* first run */ }
const saveCoach = () => { coach.gym = coach.gym.filter(g => Date.now() - g.end < 21 * 864e5); coach.clean = coach.clean.filter(g => Date.now() - g.end < 21 * 864e5); coach.roasts = coach.roasts.slice(-12);
  try { fs.writeFileSync(COACH_FILE, JSON.stringify(coach), { mode: 0o600 }); } catch (_) { /* ignore */ } };
function coachLog(line) { try { fs.mkdirSync(path.dirname(COACH_LOG), { recursive: true, mode: 0o700 }); if (!fs.existsSync(COACH_LOG)) fs.writeFileSync(COACH_LOG, '# Gym and cleaning log (written by Jarvis)\n\n', { mode: 0o600 }); fs.appendFileSync(COACH_LOG, `- ${new Date().toLocaleDateString('en-CA')} ${clock()}: ${line}\n`); } catch (_) { /* ignore */ } }
const dayKey = d => new Date(d).toLocaleDateString('en-CA');
function weekStart(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; } // Monday
function gymStreak() { let n = 0; for (const g of [...coach.gym].sort((a, b) => b.start - a.start)) { if (g.end > Date.now()) continue; if (g.status === 'done') n++; else if (g.status === 'skipped') break; } return n; }
async function calBusy(from, to) { // busy intervals from his calendar (Apps Script or OAuth), excluding Jarvis's own gym/cleaning events
  let ev = [];
  if (gsCfg()) ev = ((await gsCall({ action: 'list', from: from.toISOString(), to: to.toISOString() })).events || []).map(e => ({ s: +new Date(e.start), e: +new Date(e.end), t: e.title || '', id: e.id, all: !!e.allDay }));
  else { const j = await gcApi('GET', '?' + new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '100' }).toString());
    ev = (j.items || []).filter(e => e.status !== 'cancelled').map(e => ({ s: +new Date(e.start.dateTime || e.start.date), e: +new Date(e.end.dateTime || e.end.date), t: e.summary || '', id: e.id, all: !e.start.dateTime })); }
  return ev;
}
async function calAdd(title, st, en, notes) { const r = await calendarTool({ action: 'add', title, start: gcLocal(st), end: gcLocal(en), notes }); const m = /\(id ([^)]+)\)\s*$/.exec(r); return m ? m[1] : ''; }
async function coachPlan(force) { // book the gym sessions (and the weekly clean) still missing for this week and next
  const now = new Date(), wk = weekStart(now), horizon = new Date(wk.getTime() + 14 * 864e5);
  const busy = await calBusy(now, horizon), own = new Set([...coach.gym, ...coach.clean].map(g => g.id));
  const free = (s, e) => !busy.some(b => !own.has(b.id) && !b.all && b.s < e + 30 * 60e3 && b.e > s - 30 * 60e3) && !coach.gym.some(g => g.start < e && g.end > s);
  const added = [];
  for (const w0 of [wk, new Date(wk.getTime() + 7 * 864e5)]) {
    const w1 = w0.getTime() + 7 * 864e5, inWeek = coach.gym.filter(g => g.start >= w0 && g.start < w1 && g.status !== 'cancelled');
    const days = []; for (let i = 0; i < 7; i++) { const d = new Date(w0.getTime() + i * 864e5); if (d.getTime() + 22 * 3600e3 > now.getTime() + 2 * 3600e3 && d.getTime() >= GYM_START) days.push(d); } /* p217: not before Dec 1 */
    let need = Math.min(4 - inWeek.length, Math.round(days.length * 4 / 7)); if (need <= 0 && !force) continue;
    const taken = inWeek.map(g => new Date(g.start).getDay()), pick = [];
    const order = [1, 3, 5, 6, 2, 4, 0]; // Mon, Wed, Fri, Sat first, then the gaps
    for (const dow of order) { if (pick.length >= need) break; const d = days.find(x => x.getDay() === dow); if (!d || taken.includes(dow)) continue;
      if ([...taken, ...pick.map(x => x.getDay())].some(t => Math.abs(t - dow) === 1 || Math.abs(t - dow) === 6) && pick.length + taken.length < 3) continue; // spread them out first
      const tries = gymTries(dow);
      for (const h of tries) { const st = new Date(d); st.setHours(h, 0, 0, 0); const en = new Date(st.getTime() + 75 * 60e3);
        if (st.getTime() < now.getTime() + 2 * 3600e3 || !free(st.getTime(), en.getTime())) continue; pick.push(st); break; } }
    for (const dow of order) { if (pick.length >= need) break; const d = days.find(x => x.getDay() === dow); if (!d || taken.includes(dow) || pick.some(x => x.getDay() === dow)) continue; // still short: allow back to back days
      for (const h of gymTries(dow)) { const st = new Date(d); st.setHours(h, 0, 0, 0); const en = new Date(st.getTime() + 75 * 60e3);
        if (st.getTime() < now.getTime() + 2 * 3600e3 || !free(st.getTime(), en.getTime())) continue; pick.push(st); break; } }
    for (const st of pick) { const en = new Date(st.getTime() + 75 * 60e3);
      try { const id = await calAdd('Gym (Jarvis)', st, en, 'Booked by Jarvis: 4 sessions a week for your goals. Move it if you have to. Skip it without a real reason and you will hear about it.');
        coach.gym.push({ id, start: st.getTime(), end: en.getTime(), status: 'planned' }); added.push(st); } catch (e) { console.log('coach: could not book gym: ' + e.message); } }
    if (!coach.clean.some(c => c.start >= w0 && c.start < w1)) { // one cleaning slot a week, Sunday afternoon (or Saturday)
      for (const [dow, h] of [[0, 16], [6, 16], [0, 19]]) { const d = days.find(x => x.getDay() === dow); if (!d) continue; const st = new Date(d); st.setHours(h, 0, 0, 0); const en = new Date(st.getTime() + 45 * 60e3);
        if (st.getTime() < now.getTime() + 2 * 3600e3 || !free(st.getTime(), en.getTime())) continue;
        try { const id = await calAdd('Clean the apartment (Jarvis)', st, en, 'Booked by Jarvis: 45 minutes. Dishes, floor, desk, laundry. The camera will check.'); coach.clean.push({ id, start: st.getTime(), end: en.getTime(), status: 'planned' }); added.push(st); } catch (e) { console.log('coach: could not book cleaning: ' + e.message); }
        break; } }
  }
  coach.planned = dayKey(now); saveCoach(); if (added.length) console.log('coach: booked ' + added.length + ' slot(s)');
  return added;
}
async function coachRefresh(g) { // he may have moved or deleted it in his calendar
  if (!g.id) return g;
  try { if (gsCfg()) { const e = (await gsCall({ action: 'get', id: g.id })).event; if (!e) { g.status = 'cancelled'; return g; } g.start = +new Date(e.start); g.end = +new Date(e.end); }
    else { const e = await gcApi('GET', '/' + encodeURIComponent(g.id)); if (!e || e.status === 'cancelled') { g.status = 'cancelled'; return g; } g.start = +new Date(e.start.dateTime || e.start.date); g.end = +new Date(e.end.dateTime || e.end.date); } }
  catch (e) { if (/ (404|410):/.test(String(e.message))) g.status = 'cancelled'; /* deleted; anything else: keep what we have */ }
  return g;
}
const roastRules = () => `You are Jarvis, ${OWNER}'s home AI and the friend who will not let them slack. They asked for tough love. Tone: ${cfg('COACH_TONE', 'hard, dark and funny, the way a close friend roasts you')}.
Their goals: ${ownerGoals()}
Write ONE roast, 1 or 2 short sentences, for speaking out loud. Hard, funny and real: their excuses, the sad future version of them, their own goals thrown back at them. Rules: aim only at their choices, habits, excuses and future self. Never family, parents, ethnicity, religion, looks they did not bring up, money from home, or anything they cannot change. No death, self harm or violence. If they gave a real reason (sick, fever, injured, work emergency, grief), there is NO roast at all, not even a joke: only one short warm line (rest up, we go again when you are better). No em dashes, no emojis, no quotation marks around the whole thing. Do not repeat these earlier roasts:`;
async function coachLine(situation) {
  const r = await streamChat([{ role: 'user', content: roastRules() + '\n' + (coach.roasts.slice(-8).map(x => '- ' + x).join('\n') || '(none yet)') + '\n\nSituation: ' + situation + '\nStreak: ' + gymStreak() + ' sessions in a row before this.' }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-coach' }, () => {});
  const t = noDashes(String(r.text || '').replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim()).slice(0, 320); if (t) { coach.roasts.push(t); saveCoach(); } return t;
}
async function coachSay(text, tag) { // like a reminder, without "just a reminder": in the chat, a push, and out loud when he is home and it is not night
  if (!text) return; remember('jarvis', text, 'coach · ' + clock()); broadcast({ type: 'reply', text, meta: 'coach · ' + clock() });
  pushAll({ title: 'Jarvis', body: text, tag: 'coach-' + tag, url: '/?tab=chat', urgent: false });
  if (!busy && presence.home !== false && !inQuietHours() && !isSilent() && !phoneEarOn() && !['radio', 'popcorn', 'player'].includes(activeProtocol())) { busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, initiative: true }; activeCtx = ctx; /* p236: pushed, not spoken, during a protocol */
    try { setStatus('thinking'); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(text); sp.end(); await sp.done; } catch (e) { console.log('coach speech failed:', e.message); }
    finally { busy = false; activeCtx = null; setStatus('idle'); } }
  console.log('coach: said (' + tag + ')');
}
const GYM_START = new Date('2026-12-01T00:00:00').getTime(); /* p217: he starts the gym on Dec 1 */
setTimeout(async () => { // p217: once, take out the gym sessions booked before Dec 1
  for (const g of coach.gym) if (g.status === 'planned' && g.start < GYM_START) {
    try { if (g.id) await calendarTool({ action: 'delete', id: g.id, confirm: true }); g.status = 'cancelled'; console.log('coach: removed a gym session before Dec 1'); } catch (e) { console.log('coach: could not remove: ' + e.message); } }
  saveCoach();
}, 15000).unref();
const roastsPaused = () => Date.now() < (coach.pausedUntil || 0);
async function messCheck(why) { // p219: a full room sweep first; one frame from the room camera if the sweep cannot run
  { const sw = await roomSweep(why).catch(() => null); if (sw && sw.ok) { ent.lastMess = { mess: sw.mess, what: sw.what, at: Date.now() }; saveEnt(); return { mess: sw.mess, what: sw.what }; } }
  const key = orKey(); if (!key || !CAM.configured || !CAM.configured()) return null;
  const f = await CAM.latestFrame(4000).catch(() => null); if (!f) return null;
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 20000);
  try { const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EARS_MODEL, max_tokens: 120, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'user', content: [{ type: 'text', text: ("This is " + OWNER + "'s room from his home camera. How messy is it? Reply with JSON only: {\"mess\": 0 to 10 (0 spotless, 5 lived in, 8 clearly messy: clothes, dishes, trash, clutter on surfaces or floor), \"what\": \"the main mess in under 15 words, or empty\"}") }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + Buffer.from(f).toString('base64') } }] }] }) });
    const j = await r.json().catch(() => ({})); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost;
    const m = /\{[\s\S]*\}/.exec(String(((j.choices || [{}])[0].message || {}).content || '')); if (!m) return null; const o = JSON.parse(m[0]);
    const res = { mess: Math.max(0, Math.min(10, Number(o.mess) || 0)), what: noDashes(String(o.what || '')).slice(0, 120) }; console.log(`coach: mess check ${res.mess}/10 (${why}) ${res.what}`); return res;
  } catch (e) { console.log('coach: mess check failed ' + String(e.message || e).slice(0, 80)); return null; } finally { clearTimeout(to); }
}
async function coachTick() {
  const now = Date.now(), d = new Date(), h = d.getHours();
  if (!coach.planned || (d.getDay() === 0 && h >= 18 && coach.planned !== dayKey(d))) await coachPlan(false); // first run, then Sunday evenings
  for (const g of coach.gym) {
    if (g.status === 'planned' && !g.nudged && g.start - now < 45 * 60e3 && g.start > now) { await coachRefresh(g); if (g.status !== 'planned' || g.start - now > 45 * 60e3) continue;
      g.nudged = true; saveCoach(); const when = new Date(g.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      coachSay(roastsPaused() ? `Gym at ${when}. Get your stuff ready.` : (await coachLine(`Gym session starts at ${when}, in about 45 minutes. Hype him up to go, with a bit of a push.`).catch(() => '')) || `Gym at ${when}. Shoes on.`, 'gympre').catch(() => {}); }
    if (g.status === 'planned' && now > g.end + 30 * 60e3) { await coachRefresh(g); if (g.status !== 'planned' || now < g.end + 30 * 60e3) continue;
      const leftHome = presence.home === false && presence.since <= g.end, wentOut = presence.lastAwayAt && presence.lastAwayAt > g.start - 60 * 60e3 && presence.lastAwayAt < g.end; // the phone left home around the session
      if (leftHome || wentOut) { g.status = 'done'; g.via = 'phone left home'; coachLog('gym done (his phone left home around the session)'); saveCoach(); continue; }
      g.status = 'skipped'; saveCoach(); coachLog('gym skipped (no sign he went)');
      if (inQuietHours() || roastsPaused()) continue;
      coachSay((await coachLine('He had a gym session booked and there is no sign he went: his phone never left home. Roast him for skipping. End by telling him to tell you if he actually went.').catch(() => '')) || 'No gym today. Future you is disappointed.', 'gymskip').catch(() => {}); }
  }
  for (const c of coach.clean) {
    if (c.status === 'planned' && !c.nudged && c.start - now < 30 * 60e3 && c.start > now) { await coachRefresh(c); if (c.status !== 'planned') continue; c.nudged = true; saveCoach();
      coachSay(roastsPaused() ? 'Cleaning time in 30 minutes.' : (await coachLine('His weekly 45 minute cleaning slot starts in 30 minutes. Push him to actually do it.').catch(() => '')) || 'Cleaning in 30. The camera is watching.', 'cleanpre').catch(() => {}); }
    if (c.status === 'planned' && now > c.end + 20 * 60e3) { c.status = 'checked'; saveCoach(); if (presence.home === false || coach.messDay === dayKey(d)) continue;
      coach.messDay = dayKey(d); saveCoach(); /* the one look of the day */ const m = await messCheck('after the cleaning slot'); if (!m) continue; coachLog(`cleaning slot over, room ${m.mess}/10`);
      if (m.mess >= 6 && !roastsPaused() && !inQuietHours()) coachSay((await coachLine(`His cleaning slot just ended and the camera still sees a mess (${m.mess}/10: ${m.what}). Roast him and tell him to finish.`).catch(() => '')) || 'Slot is over and the place is still a mess.', 'cleanafter').catch(() => {}); }
  }
  const cleanLater = coach.clean.some(c => c.status === 'planned' && dayKey(c.start) === dayKey(d)); // on cleaning day the one look waits for the slot to end
  if (h >= 19 && h < 21 && !cleanLater && coach.messDay !== dayKey(d) && presence.home !== false && camState.people === true && !inQuietHours()) { // at most one look a day
    coach.messDay = dayKey(d); saveCoach(); const m = await messCheck('evening look');
    if (m && m.mess >= 7 && !roastsPaused()) coachSay((await coachLine(`The camera looked at his room this evening: mess ${m.mess}/10 (${m.what}). Roast him and tell him to clean it up tonight.`).catch(() => '')) || 'Your room looks like a crime scene. Clean it.', 'mess').catch(() => {});
  }
}
setInterval(() => { if (calendarReady()) coachTick().catch(e => console.log('coach: ' + e.message)); }, 60e3).unref();
function calendarReady() { return !!(gsCfg() || (gcClient() && fs.existsSync(GC_TOKEN))); }
async function coachTool(a) {
  const act = String(a.action || 'status'), now = Date.now();
  const near = coach.gym.filter(g => g.status !== 'cancelled' && g.start - now < 6 * 3600e3 && now - g.end < 20 * 3600e3).sort((x, y) => Math.abs(x.start - now) - Math.abs(y.start - now))[0];
  if (act === 'gym_done') { if (near && near.status !== 'done') { near.status = 'done'; near.via = 'he said so'; } coachLog('gym done' + (a.notes ? ': ' + String(a.notes).slice(0, 120) : '')); saveCoach();
    return `Logged. Streak: ${gymStreak()} in a row. Give him real credit in one line (no roast), and mention what he trained if he said.`; }
  if (act === 'gym_skip') { const why = String(a.reason || '').slice(0, 160); if (near && near.status === 'planned') near.status = 'skipped'; coachLog('gym skipped: ' + (why || 'no reason given')); saveCoach();
    return `Skip logged (${why || 'no reason'}). If the reason is real (sick, injured, emergency) be kind and suggest when to make it up. If it is an excuse, roast him hard in his requested style: dark and real, about his choices and future self, never his family.`; }
  if (act === 'clean_done') { const c = coach.clean.find(x => x.status === 'planned' && x.start - now < 24 * 3600e3); if (c) c.status = 'checked'; coachLog('cleaned the apartment'); saveCoach(); return 'Logged the cleaning. Credit him in one line.'; }
  if (act === 'pause') { const hrs = Math.max(1, Math.min(168, Number(a.hours) || 24)); coach.pausedUntil = now + hrs * 3600e3; saveCoach(); return `Roasts paused for ${hrs} hours. Reminders still come, just friendly.`; }
  if (act === 'replan') { const add = await coachPlan(true); return add.length ? 'Booked: ' + add.map(x => x.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })).join(', ') : 'Nothing new to book: this week and next already have their sessions.'; }
  const wk = weekStart(now).getTime(), list = coach.gym.filter(g => g.start >= wk && g.start < wk + 14 * 864e5 && g.status !== 'cancelled').sort((x, y) => x.start - y.start);
  return `Gym streak: ${gymStreak()} in a row. Sessions this week and next: ` + (list.map(g => new Date(g.start).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ' + g.status).join('; ') || 'none booked') + (roastsPaused() ? '. Roasts paused.' : '.');
}
// ---- p218: music on a Bluetooth speaker, Jarvis's voice in the earbuds, and it heals itself ----
const AR_FILE = path.join(dir, '.audio-routes.json');
const audioRoute = { music: 'speaker', speaker: cfg('SPEAKER_SINK', ''), earbuds: cfg('EARBUDS_SINK', ''), laptop: cfg('LAPTOP_SINK', ''), /* pactl list short sinks */ musicVol: 100, musicMuted: false };
try { Object.assign(audioRoute, JSON.parse(fs.readFileSync(AR_FILE, 'utf8'))); } catch (_) { /* defaults */ }
const saveAR = () => { try { fs.writeFileSync(AR_FILE, JSON.stringify(audioRoute), { mode: 0o600 }); } catch (_) { /* ignore */ } };
const AR_NAME = { speaker: cfg('SPEAKER_NAME', 'speaker'), earbuds: 'earbuds', laptop: 'laptop speakers', auto: 'default output' };
async function arSinks() { return (await runText('pactl', ['list', 'short', 'sinks'])).split('\n').map(l => l.split('\t')).filter(x => x[1]).map(x => ({ id: x[0], name: x[1] })); }
async function arStreams() { // the HUD browser's playback; Jarvis's voice and earcons play through pw-play and are never touched
  const out = await runText('pactl', ['list', 'sink-inputs']), res = []; let cur = null;
  for (const l of out.split('\n')) { let m;
    if ((m = /^Sink Input #(\d+)/.exec(l))) { cur = { id: m[1] }; res.push(cur); }
    else if (!cur) continue;
    else if ((m = /^\s*Sink: (\d+)/.exec(l))) cur.sink = m[1];
    else if ((m = /^\s*Mute: (yes|no)/.exec(l))) cur.mute = m[1] === 'yes';
    else if ((m = /^\s*Volume: [^\n]*?(\d+)%/.exec(l)) && cur.vol === undefined) cur.vol = +m[1];
    else if ((m = /application\.name = "([^"]*)"/.exec(l))) cur.app = m[1]; }
  return res.filter(x => /chrom/i.test(x.app || ''));
}
async function arTarget() { const want = audioRoute[audioRoute.music]; if (!want || audioRoute.music === 'auto') return null; return (await arSinks()).find(x => x.name.startsWith(want)) || null; }
let arBusy = false, arSpeakerFull = '';
async function arHeal() {
  if (arBusy) return; arBusy = true;
  try { const st = await arStreams(); if (!st.length) return; const t = await arTarget();
    for (const x of st) {
      if (t && x.sink !== t.id) { await runText('pactl', ['move-sink-input', x.id, t.id]); console.log('audio: music moved to the ' + AR_NAME[audioRoute.music]); }
      if (x.vol !== audioRoute.musicVol) await runText('pactl', ['set-sink-input-volume', x.id, audioRoute.musicVol + '%']);
      if (x.mute !== audioRoute.musicMuted) await runText('pactl', ['set-sink-input-mute', x.id, audioRoute.musicMuted ? '1' : '0']);
    }
    if (t && audioRoute.music === 'speaker' && arSpeakerFull !== t.id) { arSpeakerFull = t.id; await runText('pactl', ['set-sink-volume', t.name, '100%']); } // the speaker itself at full; the level lives on the music
  } finally { arBusy = false; }
}
setInterval(() => { arHeal().catch(() => {}); }, 3000).unref();
async function musicAudio(a) {
  const act = String(a.action || 'status');
  if (act === 'to') { const w = String(a.where || '').toLowerCase(), k = /echo|speaker|pop/.test(w) ? 'speaker' : /ear|bud|jbl|headphone/.test(w) ? 'earbuds' : /laptop/.test(w) ? 'laptop' : /auto|default|same/.test(w) ? 'auto' : '';
    if (!k) return 'Say speaker, earbuds, laptop or auto.'; audioRoute.music = k; saveAR(); await arHeal(); const t = await arTarget();
    return k === 'auto' ? 'Music follows the default output again.' : t ? `Music now plays on the ${AR_NAME[k]}. Your voice stays where it is.` : `Music will go to the ${AR_NAME[k]} as soon as it is connected (it is not right now).`; }
  if (act === 'volume') { const l = String(a.level == null ? '' : a.level).toLowerCase().trim(); let v = audioRoute.musicVol;
    if (/^(off|mute|muted|0|0%)$/.test(l)) audioRoute.musicMuted = true;
    else { if (/full|max/.test(l)) v = 100; else if (/up|louder|more/.test(l)) v = Math.min(100, v + 20); else if (/down|lower|quieter|less/.test(l)) v = Math.max(10, v - 20); else if (/^(on|unmute|back)$/.test(l)) { /* same level */ } else if (/^\d{1,3}%?$/.test(l)) v = Math.max(0, Math.min(100, parseInt(l, 10))); else return 'Use a percent, up, down, full, off or on.';
      audioRoute.musicMuted = false; audioRoute.musicVol = v; }
    saveAR(); await arHeal(); return audioRoute.musicMuted ? 'Music off. Your voice line is untouched.' : `Music at ${audioRoute.musicVol}%.`; }
  const st = await arStreams(), t = await arTarget();
  return `Music goes to: ${AR_NAME[audioRoute.music]}${audioRoute.music !== 'auto' && !t ? ' (not connected right now, so it plays on the default output)' : ''}. Music level: ${audioRoute.musicMuted ? 'off' : audioRoute.musicVol + '%'}. ${st.length} music stream(s) playing. Jarvis's voice plays on the default output (the earbuds when they are connected).`;
}
function musicQuick(text) { // p218: instant, like seekQuick: only while something plays on the HUD, only about the music
  if (!screen || screen.kind !== 'youtube' || (activeCtx && activeCtx.lab)) return '';
  const t = String(text || '').toLowerCase().replace(/[.!?,]/g, ' ').replace(/\s+/g, ' ').trim(); if (!t || t.split(' ').length > 16) return '';
  if (!/\b(music|video|song|songs|gaana|gaane|sound|volume|awaaz|aawaz|echo pop|speaker)\b/.test(t) || /\b(your voice|your volume|you louder|you quieter|jarvis volume)\b/.test(t)) return '';
  const go = a => { musicAudio(a).catch(e => console.log('music quick: ' + e.message)); };
  if (/\b(echo pop|speaker)\b/.test(t) && /\b(on|to|pe|par|through|in|play|chala|daal)\b/.test(t) && !/\b(volume|louder|quieter|full|off|mute|badha|kam)\b/.test(t)) { go({ action: 'to', where: 'speaker' }); return 'Music on the ' + AR_NAME.speaker + '.'; }
  if (/\b(music|video|song|gaana|sound)\b/.test(t) && /\b(earbuds?|earphones?|my ears|headphones?)\b/.test(t)) { go({ action: 'to', where: 'earbuds' }); return 'Music in your earbuds.'; }
  if (/\b(unmute|music (back )?on|volume (back )?on|sound (back )?on|wapas chala)\b/.test(t)) { go({ action: 'volume', level: 'on' }); return 'Music back on.'; }
  if (/\b(turn off|switch off|mute|silence|band kar|band karo|bandh|off kar|off karo|kill)\b/.test(t) || /\b(music|volume|sound|video|awaaz) off\b/.test(t)) { go({ action: 'volume', level: 'off' }); return 'Music off.'; }
  if (/\b(full|max|maximum|poora|pura|puri)\b/.test(t)) { go({ action: 'volume', level: 'full' }); return 'Music at full.'; }
  if (/\b(louder|turn (it )?up|volume up|increase|badha|badhao|badha do|zyada|tez|pump it)\b/.test(t)) { go({ action: 'volume', level: 'up' }); return 'Louder.'; }
  if (/\b(quieter|softer|turn (it )?down|volume down|decrease|lower|kam kar|kam karo|kam|dheere|dheema|halka)\b/.test(t)) { go({ action: 'volume', level: 'down' }); return 'Quieter.'; }
  return '';
}
QUICK_ROUTES.push(musicQuick);
// ---- p219: the room camera, every feature as one fast tool, and a room sweep ----
function tapo(...args) { return new Promise(res => execFile(path.join(dir, '.tapo-venv', 'bin', 'python'), ['-I', path.join(dir, 'tools', 'tapo_ctl.py'), ...args.map(String)], { timeout: 40000 }, (e, out) => {
  try { res(JSON.parse(String(out).trim().split('\n').pop())); } catch (_) { res({ ok: false, error: e ? e.message.slice(0, 120) : 'no answer' }); } })); }
let sweepP = null;
function roomSweep(why) { // five looks, left to right, a little tilted down (the camera sits low), then home; one MiMo call for the whole room
  if (sweepP) return sweepP;
  sweepP = (async () => {
    const key = orKey(); if (!key) return { ok: false, error: 'no OpenRouter key' };
    broadcast({ type: 'perceive', on: true, sound: false, n: 0 }); const frames = [], t0 = Date.now();
    const st0 = await tapo('status'), tracking = !!(st0.ok && st0.auto_track === 'on'); /* p220: auto follow would pull the camera back mid sweep */
    if (tracking) { await tapo('track', 'off'); console.log('camera: auto follow paused for the sweep'); }
    try {
      let r = await tapo('home'); if (!r.ok && /no home/.test(r.error || '')) { await tapo('home-save'); r = { ok: true }; } if (!r.ok) return { ok: false, error: r.error };
      await new Promise(x => setTimeout(x, 3000));
      for (const [x, y] of [[-120, -15], [60, 0], [60, 0], [60, 0], [60, 0]]) {
        const m = await tapo('move', x, y); if (!m.ok) break; await new Promise(z => setTimeout(z, 4500));
        const f = await CAM.latestFrame(4000).catch(() => null); if (f) frames.push(Buffer.from(f));
      }
    } finally { await tapo('home').catch(() => {}); if (tracking) { await tapo('track', 'on').catch(() => {}); console.log('camera: auto follow back on'); } broadcast({ type: 'perceive', on: false, n: 0 }); }
    if (frames.length < 2) return { ok: false, error: 'could not get pictures while turning' };
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 30000);
    try {
      const rr = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: EARS_MODEL, max_tokens: 220, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'user', content: [{ type: 'text', text: `These ${frames.length} pictures are one sweep of ${OWNER}'s apartment from his home camera, left to right. Judge the whole place. Reply with JSON only: {"mess": 0 to 10 (0 spotless, 5 lived in, 8 clearly messy: clothes, dishes, trash, clutter on surfaces or floor), "what": "the main mess in under 20 words, or empty", "seen": "what the room looks like right now in under 30 words"}` }, ...frames.map(f => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + f.toString('base64') } }))] }] }) });
      const j = await rr.json().catch(() => ({})); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost;
      const m = /\{[\s\S]*\}/.exec(String(((j.choices || [{}])[0].message || {}).content || '')); if (!m) return { ok: false, error: 'the eyes model did not answer' };
      const o = JSON.parse(m[0]), res = { ok: true, mess: Math.max(0, Math.min(10, Number(o.mess) || 0)), what: noDashes(String(o.what || '')).slice(0, 160), seen: noDashes(String(o.seen || '')).slice(0, 220), looks: frames.length };
      console.log(`camera: sweep (${why}) ${res.looks} looks, mess ${res.mess}/10, ${Date.now() - t0}ms`); return res;
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 100) }; } finally { clearTimeout(to); }
  })().finally(() => { sweepP = null; });
  return sweepP;
}
async function cameraControl(a) {
  const act = String(a.action || 'status'), v = String(a.value || '').toLowerCase(), on = /^(on|true|yes|enable|1)$/.test(v) ? 'on' : 'off';
  const say = (r, ok) => r.ok ? ok : 'The camera said no: ' + (r.error || 'unknown error');
  if (act === 'status') { const r = await tapo('status'); return r.ok ? 'Camera: ' + Object.entries(r).filter(([k]) => k !== 'ok').map(([k, x]) => `${k.replace(/_/g, ' ')} ${Array.isArray(x) ? (x.join(', ') || 'none') : x}`).join('; ') : say(r); }
  if (act === 'turn') { const d = String(a.direction || 'right'), deg = Math.max(5, Math.min(180, Number(a.degrees) || 30)); const x = d === 'left' ? -deg : d === 'right' ? deg : 0, y = d === 'up' ? deg : d === 'down' ? -deg : 0;
    return say(await tapo('move', x, y), `Turned ${d} about ${deg} degrees.`); }
  if (act === 'home') return say(await tapo('home'), 'Back to its normal spot.');
  if (act === 'sweep') { const r = await roomSweep('asked'); return r.ok ? `Looked around the whole room (${r.looks} views). ${r.seen} Mess ${r.mess}/10${r.what ? ': ' + r.what : ''}.` : 'The sweep did not work: ' + r.error; }
  if (act === 'save_spot') { if (!a.name) return 'I need a name for this spot.'; return say(await tapo('preset-save', a.name), `Saved this view as "${a.name}".`); }
  if (act === 'go_spot') { const r = await tapo('preset-go', a.name || ''); return r.ok ? `Looking at "${a.name}".` : say(r) + (r.positions ? ' Saved spots: ' + r.positions.join(', ') : ''); }
  if (act === 'forget_spot') return say(await tapo('preset-delete', a.name || ''), `Forgot "${a.name}".`);
  if (act === 'spots') { const r = await tapo('presets'); return r.ok ? 'Saved spots: ' + (r.positions.join(', ') || 'none') : say(r); }
  if (act === 'privacy') return say(await tapo('privacy', on), on === 'on' ? 'Privacy on: the lens is hidden, so I cannot see the room until you turn it off.' : 'Privacy off: I can see again.');
  if (act === 'led') return say(await tapo('led', on), `Camera light ${on}.`);
  if (act === 'night_vision') { const m = /auto/.test(v) ? 'auto' : on; return say(await tapo('night', m), `Night vision ${m}.`); }
  if (act === 'motion') return say(await tapo('motion', on, ...(a.sensitivity ? [a.sensitivity] : [])), `Motion detection ${on}${a.sensitivity ? ', ' + a.sensitivity + ' sensitivity' : ''}.`);
  if (act === 'person_detection') return say(await tapo('person', on), `Person detection ${on}.`);
  if (act === 'baby_cry') return say(await tapo('babycry', on), `Baby cry detection ${on}.`);
  if (act === 'auto_track') return say(await tapo('track', on), on === 'on' ? 'Auto follow on: the camera turns to follow whoever moves.' : 'Auto follow off.');
  if (act === 'patrol') return say(await tapo('patrol', on), on === 'on' ? 'Patrol on: the camera keeps sweeping by itself.' : 'Patrol off.');
  if (act === 'siren') { if (on === 'on' && a.confirm !== true) return ("The siren is very loud. Ask " + OWNER + " to confirm, then call again with confirm true."); return say(await tapo('siren', on), on === 'on' ? 'Siren on.' : 'Siren off.'); }
  if (act === 'speaker_volume') return say(await tapo('speaker', Number(a.value) || 0), `Camera speaker at ${Number(a.value) || 0}%.`);
  if (act === 'calibrate') return say(await tapo('calibrate'), 'Re-centring the camera motor (it will turn all the way round once).');
  if (act === 'reboot') { if (a.confirm !== true) return 'Restarting the camera takes it offline for about a minute. Confirm first, then call again with confirm true.'; return say(await tapo('reboot'), 'Camera restarting, back in about a minute.'); }
  return 'Unknown camera action.';
}
// ---- p226: the entity pack ----
const ENT_FILE = path.join(dir, '.entity.json'), WSP = path.join(os.homedir(), '.openclaw', 'workspace');
const ent = { promises: [], said: {}, lastMess: null, cal: [], calAt: 0, routine: null };
try { Object.assign(ent, JSON.parse(fs.readFileSync(ENT_FILE, 'utf8'))); } catch (_) { /* first run */ }
function saveEnt() { ent.promises = ent.promises.filter(x => x.status === 'open' || Date.now() - (x.closedAt || x.made) < 30 * 864e5); try { fs.writeFileSync(ENT_FILE, JSON.stringify(ent), { mode: 0o600 }); } catch (_) { /* ignore */ } }
function entOnce(key, ms) { if (Date.now() - (ent.said[key] || 0) < ms) return false; ent.said[key] = Date.now(); for (const k of Object.keys(ent.said)) if (Date.now() - ent.said[k] > 40 * 864e5) delete ent.said[k]; saveEnt(); return true; }
const wsRead = f => { try { return fs.readFileSync(path.join(WSP, f), 'utf8'); } catch (_) { return ''; } };
const localDay = d => new Date(d).toLocaleDateString('en-CA');
function promisesMd() { const open = ent.promises.filter(x => x.status === 'open'); try { fs.writeFileSync(path.join(WSP, 'PROMISES.md'), ("# " + OWNER + "'s open promises (kept by the promise tool; do not edit by hand)\n\n") + (open.map(x => `- ${x.text} (due ${new Date(x.due).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })})`).join('\n') || '(none)') + '\n', { mode: 0o600 }); } catch (_) { /* ignore */ } }
async function promiseTool(a) {
  const act = String(a.action || 'list'), q = String(a.which || a.text || '').toLowerCase().trim();
  const find = () => ent.promises.find(x => x.status === 'open' && q && (x.id === q || x.text.toLowerCase().includes(q) || q.split(/\s+/).filter(w => w.length > 3).some(w => x.text.toLowerCase().includes(w))));
  if (act === 'add') { const txt = noDashes(String(a.text || '')).trim().slice(0, 160); if (!txt) return 'I need what he promised.';
    let due = null; const d = String(a.due || '').trim();
    if (/^\d{4}-\d\d-\d\d$/.test(d)) due = new Date(d + 'T18:00:00'); else if (d) { due = gcWhen(d); if (due && /^(today|tomorrow)$/i.test(d)) due.setHours(18, 0, 0, 0); }
    if (!due || isNaN(due)) { due = new Date(); due.setDate(due.getDate() + 1); due.setHours(18, 0, 0, 0); }
    const pr = { id: crypto.randomBytes(3).toString('hex'), text: txt, due: due.getTime(), made: Date.now(), status: 'open' }; ent.promises.push(pr); saveEnt(); promisesMd();
    return `Holding him to it: "${txt}", due ${due.toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit' })}. Tell him in a few words, with a little attitude.`; }
  if (act === 'done' || act === 'drop') { const x = find(); if (!x) return 'No open promise matches that.'; x.status = act === 'done' ? 'kept' : 'dropped'; x.closedAt = Date.now(); saveEnt(); promisesMd(); coachLog(`promise ${x.status}: ${x.text}`);
    return act === 'done' ? `Marked kept: "${x.text}". Give him real credit in one line.` : `Dropped: "${x.text}".`; }
  const open = ent.promises.filter(x => x.status === 'open'); return open.length ? open.map(x => `${x.text} (due ${new Date(x.due).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })})`).join('\n') : 'No open promises.';
}
function peopleNames() { return (wsRead('PEOPLE.md').match(/^- \*\*([^*]+)\*\*/gm) || []).map(x => x.replace(/^- \*\*|\*\*$/g, '')).slice(0, 12).join(', '); }
function soulLately() { const t = wsRead('SOUL.md'), i = t.search(/Lately/i); return i < 0 ? '' : t.slice(i, i + 600).replace(/\s+/g, ' ').trim(); }
function gymTries(dow) { // weekends late morning; weekdays from about 45 minutes after he usually gets home
  if (dow === 0 || dow === 6) return [11, 14, 17];
  const hb = ent.routine && ent.routine.homeWeekday; if (!hb) return [18, 19, 17, 20];
  const h0 = Math.max(16, Math.min(20, Math.ceil(hb + 0.75))); return [...new Set([h0, h0 + 1, h0 - 1, 20].filter(h => h >= 16 && h <= 21))];
}
function homeContext() { // what the greeting should know about today (all cached, no waiting)
  const now = Date.now(), today = localDay(now), bits = [];
  const g = coach.gym.find(x => x.status === 'planned' && localDay(x.start) === today && x.start > now); if (g) bits.push(`his gym session is at ${new Date(g.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`);
  const pr = ent.promises.filter(x => x.status === 'open' && localDay(x.due) === today); if (pr.length) bits.push('he promised today: ' + pr.map(x => x.text).join('; '));
  const ev = (ent.cal || []).filter(e => e.s > now && localDay(e.s) === today && !/\(Jarvis\)|Added by Jarvis/.test(e.t)).slice(0, 2); if (ev.length) bits.push('later today: ' + ev.map(e => `${e.t} at ${new Date(e.s).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`).join(', '));
  if (isPayday(new Date())) bits.push('it is payday');
  if (ent.lastMess && now - ent.lastMess.at < 36 * 3600e3 && ent.lastMess.mess >= 6) bits.push(`the place was a mess at the last check (${ent.lastMess.what})`);
  { const am = awayMade.filter(x => now - x.at < 12 * 3600e3); if (am.length) { bits.push('while he was out you made ' + am.map(x => '"' + x.what + '"').join(', ') + ' for him: offer to put it up'); awayMade.length = 0; } } /* p236 */
  return bits.length ? `What you know about his day (mention at most one or two, naturally, not as a list): ${bits.join('; ')}.` : '';
}
function seenNudges(r) { // p226: act on what the eyes just saw (once per occasion, never while roasts are paused)
  if (!r || roastsPaused() || !r.present) return; const now = Date.now(), h = new Date().getHours(), line = String(r.text || '');
  const g = coach.gym.find(x => x.status === 'planned' && x.start - now > 0 && x.start - now < 40 * 60e3);
  if (g && r.activity === 'gaming' && entOnce('gamegym-' + g.start, 864e5)) { const mins = Math.round((g.start - now) / 60e3);
    coachLine(`The camera sees him gaming and his gym session starts in ${mins} minutes. Make him put the controller down and get ready.`).then(t => coachSay(t || `Gym in ${mins} minutes. Controller down.`, 'gamegym')).catch(() => {}); return; }
  if (h >= 0 && h < 5 && /phone/i.test(line) && /bed|lying|couch|dark/i.test(line) && entOnce('latephone-' + localDay(now - 6 * 3600e3), 864e5)) {
    coachLine(`It is ${clock()}, past midnight, and the camera sees him on his phone in bed: "${line}". Tell him to put it down and sleep, he has the gym and work to show up for.`).then(t => coachSay(t || 'Phone down. Sleep.', 'latephone')).catch(() => {}); return; }
  if (r.activity === 'eating' && /take.?out|burrito|fast food|fries|pizza|burger|delivery|mcdonald|wrapper|paper bag|fresh burrito|shawarma/i.test(line) && entOnce('takeout-' + localDay(now), 864e5)) {
    coachLine(`The camera sees him eating what looks like takeout: "${line}". He is cutting eating out to save money (his goals: ${ownerGoals()}). One light jab, not a lecture.`).then(t => coachSay(t || 'Takeout again? The rice cooker is crying.', 'takeout')).catch(() => {}); }
}
async function storyOf(day) { // p226: the story of one day, from everything Jarvis saw and wrote
  const t0 = new Date(day + 'T05:00:00').getTime(), t1 = t0 + 24 * 3600e3, tl = [];
  try { for (const l of fs.readFileSync(path.join(dir, '.room-timeline.jsonl'), 'utf8').split('\n')) { if (!l) continue; try { const o = JSON.parse(l), at = +new Date(o.at); if (at >= t0 && at < t1) tl.push(`${new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} ${o.activity}${o.present === false ? ' (not there)' : ''}: ${String(o.line || '').slice(0, 90)}`); } catch (_) { /* skip */ } } } catch (_) { /* none */ }
  const step = Math.max(1, Math.ceil(tl.length / 45)), seen = tl.filter((_, i) => i % step === 0).join('\n');
  const notes = wsRead(`memory/${day}.md`).slice(0, 5000), gym = wsRead('fitness/gym-log.md').split('\n').filter(x => x.includes(day)).join('\n');
  const prom = ent.promises.filter(x => localDay(x.due) === day).map(x => `${x.text}: ${x.status}`).join('\n');
  const earlier = [1, 2, 3].map(k => { const d = localDay(t0 - k * 864e5 + 12 * 3600e3); const x = wsRead(`days/${d}.md`); return x ? `${d}: ${x.split('\n').slice(2, 4).join(' ').slice(0, 220)}` : ''; }).filter(Boolean).join('\n');
  const r = await streamChat([{ role: 'user', content: `You are Jarvis, ${OWNER}'s home AI. Write the story of his day ${day} as you remember it, in first person as Jarvis, 120 to 200 words, warm and specific: real times, what he did, how he seemed, what you two talked about, what went well or not (gym, money, the room, promises). No lists, no headings, no em dashes. Then one last line starting "Compared with other days:" using the earlier days if there are any.\n\nWhat the camera saw (time, activity, line):\n${seen || '(nothing)'}\n\nYour own notes from that day:\n${notes || '(none)'}\n\nGym and cleaning log:\n${gym || '(nothing)'}\n\nPromises due that day:\n${prom || '(none)'}\n\nEarlier days:\n${earlier || '(none yet)'}` }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-story' }, () => {});
  const txt = noDashes(String(r.text || '').trim()); if (txt.length < 80) return '';
  try { fs.mkdirSync(path.join(WSP, 'days'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(WSP, 'days', day + '.md'), `# ${day}\n\n${txt}\n`, { mode: 0o600 }); } catch (_) { /* ignore */ }
  console.log(`story: wrote days/${day}.md (${txt.length} chars)`); return txt;
}
function learnRoutines() { // p226: when he really wakes, leaves, comes home and sleeps (last 21 days)
  const since = Date.now() - 21 * 864e5, wake = { wd: [], we: [] }, sleep = { wd: [], we: [] }, home = { wd: [], we: [] }, leave = { wd: [], we: [] };
  const hr = d => { const x = new Date(d); let v = x.getHours() + x.getMinutes() / 60; if (v < 5) v += 24; return v; }, kind = d => { const w = new Date(new Date(d).getTime() - 5 * 3600e3).getDay(); return w === 0 || w === 6 ? 'we' : 'wd'; };
  const byDay = {};
  try { for (const l of fs.readFileSync(path.join(dir, '.room-timeline.jsonl'), 'utf8').split('\n')) { if (!l) continue; try { const o = JSON.parse(l), at = +new Date(o.at); if (at < since || !o.present || o.activity === 'sleeping') continue; const k = localDay(at - 5 * 3600e3); (byDay[k] = byDay[k] || []).push(at); } catch (_) {} } } catch (_) {}
  for (const [k, v] of Object.entries(byDay)) { if (v.length < 4) continue; v.sort((a, b) => a - b); wake[kind(v[0])].push(hr(v[0])); sleep[kind(v[v.length - 1])].push(hr(v[v.length - 1])); }
  try { for (const l of fs.readFileSync(path.join(dir, '.presence-log.jsonl'), 'utf8').split('\n')) { if (!l) continue; try { const o = JSON.parse(l), at = +new Date(o.at), h = hr(at); if (at < since) continue; if (o.home && h >= 12 && h < 23) home[kind(at)].push(h); if (!o.home && h >= 6 && h < 12) leave[kind(at)].push(h); } catch (_) {} } } catch (_) {}
  const med = a => { if (a.length < 3) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }, fmt = v => v == null ? 'not enough data yet' : `${String(Math.floor(v % 24)).padStart(2, '0')}:${String(Math.round((v % 1) * 60) % 60).padStart(2, '0')}`;
  ent.routine = { homeWeekday: med(home.wd), at: Date.now() }; saveEnt();
  const md = `# ${OWNER}'s routines (learned by Jarvis from the camera and his phone, last 21 days; updated ${localDay(Date.now())})\n\n| | Weekdays | Weekends |\n|---|---|---|\n| Up and about | ${fmt(med(wake.wd))} | ${fmt(med(wake.we))} |\n| Leaves home | ${fmt(med(leave.wd))} | ${fmt(med(leave.we))} |\n| Gets home | ${fmt(med(home.wd))} | ${fmt(med(home.we))} |\n| Last seen up | ${fmt(med(sleep.wd))} | ${fmt(med(sleep.we))} |\n\nUse these to time nudges and plans. The gym planner books weekday sessions about 45 minutes after he usually gets home.\n`;
  try { fs.writeFileSync(path.join(WSP, 'routines.md'), md, { mode: 0o600 }); } catch (_) { /* ignore */ } console.log('routines: updated');
}
async function sundayReview() {
  const now = Date.now(), wk = now - 7 * 864e5;
  const gym = coach.gym.filter(g => g.start >= wk && g.start < now).map(g => `${new Date(g.start).toLocaleDateString('en-US', { weekday: 'short' })}: ${g.status}`).join(', ') || 'no sessions yet';
  const prom = ent.promises.filter(x => x.due >= wk && x.due < now).map(x => `${x.text}: ${x.status === 'open' ? 'not done' : x.status}`).join('; ') || 'none';
  const sum = wsRead('finance/summary.md'), bva = sum.slice(Math.max(0, sum.indexOf('## Budget vs actual')), sum.indexOf('## Budget vs actual') >= 0 ? sum.indexOf('## Budget vs actual') + 900 : 0);
  const owed = (sum.match(/## What he owes[\s\S]{0,300}/) || [''])[0], days = [6, 5, 4, 3, 2, 1].map(k => wsRead(`days/${localDay(now - k * 864e5)}.md`).split('\n').slice(2, 3).join(' ').slice(0, 160)).filter(Boolean).join('\n');
  const next = coach.gym.filter(g => g.status === 'planned' && g.start > now && g.start < now + 8 * 864e5).map(g => new Date(g.start).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })).join(', ');
  const r = await streamChat([{ role: 'user', content: `You are Jarvis. It is Sunday evening: give ${OWNER} his weekly review out loud, 150 to 220 words, like a friend who watched his whole week. Honest: praise what went well, roast what he slacked on in his requested style (hard, dark, real, about his choices and future self, never his family). Cover gym, money against his goals, the apartment, promises kept and broken, one highlight of the week. End with next week's plan in one or two sentences. No lists, no headings, no em dashes.\n\nGym this week: ${gym}\nStreak: ${gymStreak()}\nPromises: ${prom}\nRoom at last check: ${ent.lastMess ? ent.lastMess.mess + '/10 ' + ent.lastMess.what : 'not checked'}\nMoney (budget vs actual, month so far):\n${bva || '(no data)'}\n${owed}\nGoals: ${ownerGoals()}\nHis week, day by day:\n${days || '(no day stories yet)'}\nNext week's gym sessions: ${next || 'none booked yet'}` }], 'fast', { cancelled: false, noTools: true, user: 'jarvis-review' }, () => {});
  const txt = noDashes(String(r.text || '').trim()); if (txt.length < 80) return;
  try { fs.mkdirSync(path.join(WSP, 'reviews'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(WSP, 'reviews', localDay(now) + '.md'), `# Week review ${localDay(now)}\n\n${txt}\n`, { mode: 0o600 }); } catch (_) { /* ignore */ }
  await coachSay(txt, 'review');
}
let entBusy = false;
setInterval(async () => {
  if (entBusy) return; entBusy = true;
  try {
    const now = Date.now(), d = new Date(), h = d.getHours(), today = localDay(now);
    if (now - (ent.calAt || 0) > 15 * 60e3 && calendarReady()) { ent.calAt = now; try { const end = new Date(); end.setHours(23, 59, 0, 0); ent.cal = (await calBusy(new Date(), end)).map(e => ({ s: e.s, e: e.e, t: e.t })); saveEnt(); } catch (_) { /* keep the old */ } }
    for (const x of ent.promises) { // promise keeper
      if (x.status !== 'open') continue;
      if (!x.nudged && now >= x.due && !inQuietHours()) { x.nudged = true; saveEnt();
        const t = roastsPaused() ? `You said you would: ${x.text}. Today's the day.` : await coachLine(`Earlier he promised: "${x.text}", and it is due now. Hold him to it with a push; if he already did it he can just tell you.`).catch(() => '');
        await coachSay(t || `You said you would ${x.text}. Did you?`, 'promise'); }
      else if (x.nudged && now > x.due + 18 * 3600e3) { x.status = 'missed'; x.closedAt = now; saveEnt(); promisesMd(); coachLog('promise missed: ' + x.text); }
    }
    if (h === 4 && d.getMinutes() >= 40 && entOnce('mv-' + today, 20 * 3600e3)) morningVideos().catch(() => {}); /* p228 */
    if (h === 3 && d.getMinutes() >= 15) { const yday = localDay(now - 6 * 3600e3); if (entOnce('story-' + yday, 20 * 3600e3)) { await storyOf(yday).catch(e => console.log('story: ' + e.message)); learnRoutines(); } }
    if (d.getDay() === 0 && h >= 19 && h < 23 && (h > 19 || d.getMinutes() >= 30) && presence.home !== false && !inQuietHours() && !busy && entOnce('review-' + today, 20 * 3600e3)) await sundayReview().catch(e => console.log('review: ' + e.message));
  } finally { entBusy = false; }
}, 60e3).unref();
// ---- p227: what the wake-up brief adds: calendar, gym, money left this week, the newest Atrioc Clips ----
let briefVideo = null;
function weekMoney() { // everyday spending since Monday from the ledger, against the everyday budget (1,365 a month, about 315 a week)
  let rows = []; try { rows = fs.readFileSync(path.join(FIN_DIR, 'ledger.csv'), 'utf8').split('\n').slice(1); } catch (_) { return ''; }
  const NOT = /^(Card payment \/ transfer|Income|Family support|Loan|E-transfer|Refund|Rent|Car \/ driving|Car purchase|Phone \/ internet|Gym|Sent to family|Fees)/;
  const mon = new Date(); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7)); const from = localDay(mon);
  let spent = 0, last = '';
  for (const l of rows) { const m = /^(\d{4}-\d\d-\d\d),([^,]*),(?:"(?:[^"]|"")*"|[^,]*),(-?[\d.]+),(.*)$/.exec(l.trim()); if (!m) continue; if (m[1] > last) last = m[1];
    const amt = parseFloat(m[3]); if (m[1] >= from && amt < 0 && !NOT.test(m[4].replace(/^"|"$/g, ''))) spent += -amt; }
  if (!last) return ''; const allow = Math.round(1365 * 12 / 52), left = Math.round(allow - spent);
  return `about ${left >= 0 ? '$' + left + ' left' : '$' + (-left) + ' over'} of the $${allow} everyday budget this week (spent about $${Math.round(spent)} since Monday; statements up to ${new Date(last + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})`;
}
async function atriocLatest(handle) {
  handle = handle || 'AtriocClips';
  const h = await ytGet('https://www.youtube.com/@' + handle).catch(() => ''); const cid = (h.match(/"externalId":"(UC[\w-]{22})"/) || [])[1] || (handle === 'AtriocClips' ? 'UCdBXOyqr8cDshsp7kcKDAkg' : ''); if (!cid) return null;
  const x = await ytGet('https://www.youtube.com/feeds/videos.xml?channel_id=' + cid);
  const es = x.split('<entry>').slice(1, 15).map(e => ({ id: (e.match(/<yt:videoId>([^<]+)/) || [])[1], title: unxml((e.match(/<title>([^<]*)/) || [])[1]), short: /\/shorts\//.test((e.match(/<link rel="alternate" href="([^"]+)"/) || [])[1] || ''), pub: (e.match(/<published>([^<]+)/) || [])[1] })).filter(e => e.id);
  const sh = es.find(e => e.short), fresh = sh && Date.now() - new Date(sh.pub) < 3 * 864e5, v = fresh ? sh : es[0]; if (!v) return null;
  return { id: v.id, title: v.title, short: v.short, age: agoText(v.pub), pub: v.pub, play: !!fresh };
}
const MV_ASK = { atrioc: 'This is for his morning rundown. Atrioc Clips is his source for geopolitics, markets and business. In two short spoken sentences: the main point of this video and why it matters. No intro like "in this video".',
  aisearch: 'This is for his morning rundown. AI Search is his AI news channel. In two short spoken sentences: the most interesting new AI thing in this video and why it is a big deal. No intro like "in this video".' };
let mvBusy = false;
async function morningVideos() { // p228: read the newest Atrioc Clips and AI Search uploads ahead of the brief
  if (mvBusy) return; mvBusy = true; ent.mv = ent.mv || {};
  try {
    for (const [k, handle] of (settings.morningChannels || [['atrioc', 'AtriocClips'], ['aisearch', 'theAIsearch']])) { // settings.morningChannels: [[key, YouTube handle], ...]
      try {
        const v = await atriocLatest(handle); if (!v || (ent.mv[k] && ent.mv[k].id === v.id && ent.mv[k].gist)) continue;
        const r = await videoJob('https://www.youtube.com/watch?v=' + v.id, 'listen', MV_ASK[k], { quiet: true });
        const gist = noDashes(String((r && r.summary) || '').split('\n').map(l => l.replace(/^[\s*#-]+/, '').trim()).filter(l => l && !/^TOPIC/i.test(l)).join(' ')).split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 360);
        ent.mv[k] = { id: v.id, title: v.title, short: v.short, pub: v.pub, gist, at: Date.now() }; saveEnt(); console.log(`morning videos: read ${k} "${v.title.slice(0, 50)}"`);
      } catch (e) { console.log(`morning videos: ${k} failed: ${String(e.message || e).slice(0, 100)}`); }
    }
  } finally { mvBusy = false; }
}
setTimeout(() => { if (!ent.mv || !ent.mv.atrioc) morningVideos().catch(() => {}); }, 90e3).unref();
async function morningExtras() {
  const now = Date.now(), today = localDay(now);
  const cal = (ent.cal || []).filter(e => localDay(e.s) === today && !/\(Jarvis\)/.test(e.t)).map(e => `${e.t} at ${new Date(e.s).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`).join('; ');
  const g = coach.gym.find(x => x.status === 'planned' && localDay(x.start) === today), gym = g ? `${new Date(g.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}, streak ${gymStreak()}` : '';
  let at = await Promise.race([atriocLatest().catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))]);
  const mv = ent.mv || {}, fresh = x => x && x.gist && Date.now() - new Date(x.pub || 0) < 5 * 864e5;
  if (at && mv.atrioc && mv.atrioc.id === at.id) at.gist = mv.atrioc.gist; else if (!at && fresh(mv.atrioc)) at = { ...mv.atrioc, age: agoText(mv.atrioc.pub), play: false };
  const ais = fresh(mv.aisearch) ? { title: mv.aisearch.title, gist: mv.aisearch.gist, age: agoText(mv.aisearch.pub) } : null;
  return { cal, gym, money: weekMoney(), atrioc: at, aisearch: ais };
}
function briefPlayQuick(text) { // "play it" right after the brief: the Atrioc clip it mentioned, no model call
  if (!briefVideo || Date.now() - briefVideo.at > 45 * 60e3) return '';
  if (!/^\s*(yes\s+|yeah\s+|ok\s+|okay\s+)?(play|put on|show)\s+(it|that|the (short|clip|video)|the atrioc( one| clip| short)?|atrioc)\s*(please)?\s*[.!]?\s*$/i.test(String(text || ''))) return '';
  const v = briefVideo; briefVideo = null; showOnScreen({ kind: 'youtube', url: 'https://www.youtube.com/watch?v=' + v.id, title: v.title }).catch(() => {}); return 'Playing it.';
}
QUICK_ROUTES.push(briefPlayQuick);
// ---- p229: the fast lane ----
const FL_INTENTS = {
  music_volume: 'change how loud the music or video is: louder, quieter, full, mute, unmute, a percent',
  music_route: 'move the music to the Bluetooth speaker, the earbuds or the laptop',
  video_control: 'pause, play, resume, skip ahead or back by some seconds or minutes, next or previous video',
  camera_turn: 'turn the room camera left, right, up, down, or back to its normal spot',
  camera_look: 'look around the whole room with the camera, or check if the apartment is clean',
  timer: 'set a timer, or a reminder at a time or in some minutes',
  screen_close: 'close or hide what is showing on the laptop screen',
  browser_basic: 'in the web browser: new tab, scroll up or down, go back or forward, reload, close the tab, search the web for something',
  gym_log: 'he says he went to the gym or did a workout',
  earphones: 'switch earphones mode on or off',
  bluetooth: 'connect or disconnect a bluetooth device like the earbuds or the speaker',
  clipboard: 'do something with what he copied: fix it, translate it, turn it into a reply, summarize it',
  time_now: 'he asks what time it is',
  dashboard: 'show a live dashboard: his money or budget, the laptop (CPU, GPU, temperature), or his gym',
  other: 'anything else: questions, conversation, opinions, explanations, plans, money, promises, sending to Claude, anything that needs thinking',
};
async function flDecide(text) {
  const key = orKey(); if (!key) return null;
  const st = 'Voice command said to Jarvis, a home assistant: "' + text + '"';
  try {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 1200);
    try { const r = await fetch('https://openrouter.ai/api/alpha/decisions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'microsoft/microsoft-decision-1.1', state: [st], questions: { intent: { type: 'choice', instructions: 'Which intent is this command? Pick other unless it is clearly one of the actions.', criteria: FL_INTENTS } } }) });
      const j = await r.json(); const a = j && j.answers && j.answers.intent; if (a && a.choice) { if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost; return { intent: a.choice, p: Number((a.probabilities || {})[a.choice]) || 0, by: 'decision' }; }
      throw new Error('no answer ' + r.status);
    } finally { clearTimeout(to); }
  } catch (e) { console.log('fast lane: decision model ' + String(e.message || e).slice(0, 60) + ', trying DeepSeek'); }
  try {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 1500);
    try { const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', max_tokens: 40, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'system', content: 'Route a voice command for Jarvis, a home assistant. Pick exactly one intent:\n' + Object.entries(FL_INTENTS).map(([k, v]) => `- ${k}: ${v}`).join('\n') + '\nReply with JSON only: {"intent": "<name>", "confidence": 0 to 1}' }, { role: 'user', content: text }] }) });
      const j = await r.json(), c = String(((j.choices || [{}])[0].message || {}).content || ''), m = /\{[\s\S]*\}/.exec(c); if (!m) return null; const o = JSON.parse(m[0]);
      return { intent: String(o.intent || 'other'), p: Number(o.confidence) || 0, by: 'deepseek' };
    } finally { clearTimeout(to); }
  } catch (_) { return null; }
}
const FL_NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ek: 1, do: 2, teen: 3, char: 4, paanch: 5, das: 10, bees: 20, tees: 30 };
function flLevel(t) {
  let m; if ((m = /\b(\d{1,3})\s*(%|percent)/.exec(t))) return m[1];
  if (/\b(unmute|back on|wapas|on kar|on karo|turn (it )?on)\b/.test(t)) return 'on';
  if (/\b(mute|off|band|bandh|silence|turn off|switch off)\b/.test(t)) return 'off';
  if (/\b(full|max|maximum|poora|pura|puri)\b/.test(t)) return 'full';
  if (/\b(louder|up|increase|badha|badhao|zyada|tez|raise|more)\b/.test(t)) return 'up';
  if (/\b(quieter|softer|down|lower|decrease|kam|dheere|dheema|halka|less)\b/.test(t)) return 'down';
  return '';
}
async function flRun(intent, text, ctx) {
  const t = String(text).toLowerCase().replace(/[.!?,]/g, ' ').replace(/\s+/g, ' ').trim(); let m;
  const tool = async (n, a) => { const r = await runTool(n, JSON.stringify(a || {}), ctx); return typeof r === 'string' ? r : (r && r.text) || ''; };
  if (intent === 'music_volume') { const l = flLevel(t); if (!l) return null; return musicAudio({ action: 'volume', level: l }); }
  if (intent === 'music_route') { const w = /echo|speaker|pop/.test(t) ? 'speaker' : /ear|bud|jbl|headphone/.test(t) ? 'earbuds' : /laptop/.test(t) ? 'laptop' : ''; if (!w) return null; return musicAudio({ action: 'to', where: w }); }
  if (intent === 'video_control') {
    const sk = seekQuick(text); if (sk) return sk;
    const a = /\b(pause|stop|ruk|ruko|hold on)\b/.test(t) ? 'pause' : /\b(play|resume|continue|chala|chalao|unpause)\b/.test(t) ? 'play' : /\b(next|agla|skip (this|the) (video|song))\b/.test(t) ? 'next' : /\b(previous|pichla|last (video|song))\b/.test(t) ? 'previous' : '';
    return a ? (await tool('media_control', { action: a })) || 'Done.' : null; }
  if (intent === 'camera_turn') {
    if (/\b(home|normal|center|centre|wapas|reset|back to)\b/.test(t)) return cameraControl({ action: 'home' });
    const d = /\b(left|baaye|baye|baayen)\b/.test(t) ? 'left' : /\b(right|daaye|daye|daayen)\b/.test(t) ? 'right' : /\b(up|upar|ooper|upwards)\b/.test(t) ? 'up' : /\b(down|neeche|niche|downwards)\b/.test(t) ? 'down' : ''; if (!d) return null;
    const deg = (m = /\b(\d{1,3})\s*(deg|degree)/.exec(t)) ? +m[1] : /\b(bit|thoda|little|slightly|touch)\b/.test(t) ? 15 : /\b(lot|bahut|way|all the way)\b/.test(t) ? 70 : 30;
    return cameraControl({ action: 'turn', direction: d, degrees: deg }); }
  if (intent === 'camera_look') {
    roomSweep('asked').then(r => coachSay(r && r.ok ? `Looked around. ${r.seen} Mess ${r.mess} out of 10${r.what ? ': ' + r.what : ''}.` : 'The look around did not work this time.', 'sweep')).catch(() => {});
    return 'Taking a look around, give me a minute.'; }
  if (intent === 'timer') {
    let at = null, what = '';
    if ((m = new RegExp('\\b(\\d+(?:\\.\\d+)?|' + Object.keys(FL_NUM).join('|') + ')\\s*(sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|ghante|minat)\\b').exec(t))) { const n = /^\d/.test(m[1]) ? +m[1] : FL_NUM[m[1]]; const u = /^s/.test(m[2]) ? 1e3 : /^(h|g)/.test(m[2]) ? 3600e3 : 60e3; at = Date.now() + n * u; }
    else if ((m = /\bat (\d{1,2})(?::(\d\d))?\s*(am|pm)?\b/.exec(t))) at = parseWhen({ at: `${m[1]}:${m[2] || '00'}${m[3] ? ' ' + m[3] : ''}` });
    if (!at) return null;
    what = ((m = /\b(?:to|that|ki|about)\s+(.{3,80})$/.exec(t)) ? m[1] : '').replace(/\b(in|after) (\d+|\w+) (sec|min|hour)\w*\b/g, '').trim();
    const r = addReminder(what || 'timer is up', at, false); return `${what ? 'Reminder' : 'Timer'} set for ${fmtWhen(r.at)}${what ? ': ' + what : ''}.`; }
  if (intent === 'screen_close') return (await tool('laptop_screen_close', {})) || 'Closed.';
  if (intent === 'browser_basic') {
    if ((m = /\b(?:search|google|look up|dhoond|find)\s+(?:for\s+|the web for\s+)?(.{2,80})$/.exec(t)) && !/^(it|that|this)$/.test(m[1])) return (await tool('window_open', { what: 'search', query: m[1] })) || `Searching ${m[1]}.`;
    if (/\bnew tab\b|open (a )?(browser|tab)/.test(t)) return (await tool('window_open', { what: 'web', url: 'https://www.google.com' })) || 'New tab.';
    const a = /\bscroll (down|neeche)|\bneeche\b/.test(t) ? 'scroll_down' : /\bscroll up|\bupar\b/.test(t) ? 'scroll_up' : /\b(top of the page|page top)\b/.test(t) ? 'page_top' : /\b(go back|back|peeche)\b/.test(t) ? 'back' : /\bforward\b/.test(t) ? 'forward' : /\b(reload|refresh)\b/.test(t) ? 'reload' : /\bclose (the |this )?(tab|page|browser)\b/.test(t) ? 'close' : '';
    return a ? (await tool('window_control', { action: a })) || 'Done.' : null; }
  if (intent === 'gym_log') { coachTool({ action: 'gym_done', notes: text }); return `Logged. That's ${gymStreak()} in a row. Proud of you.`; }
  if (intent === 'earphones') { const on = !/\b(off|band|stop|exit|turn off|disable)\b/.test(t); return (await tool('earphones_mode', { on, ...(/\bphone\b/.test(t) ? { where: 'phone' } : {}) })) || (on ? 'Earphones mode on.' : 'Earphones mode off.'); }
  if (intent === 'bluetooth') { const dev = /echo|speaker|pop/.test(t) ? cfg('SPEAKER_NAME', 'speaker') : /ear|bud|jbl|headphone/.test(t) ? cfg('EARBUDS_NAME', 'earbuds') : ''; if (!dev) return null; const action = /\b(disconnect|unpair|remove|band)\b/.test(t) ? 'disconnect' : 'connect'; return (await tool('bluetooth', { action, device: dev })) || 'Done.'; }
  if (intent === 'clipboard') {
    const src = String(await DEV.clipboardGet().catch(() => '') || '').trim(); if (!src) return 'Your clipboard is empty.';
    const kind = /\btranslat/.test(t) ? 'translate' : /\b(reply|respond|answer)\b/.test(t) ? 'reply' : /\b(summar|tl ?dr|gist)\b/.test(t) ? 'summary' : 'fix';
    const ask = kind === 'translate' ? `Translate this to ${/\bhindi\b/.test(t) ? 'Hindi in Roman letters' : 'natural English'}. Return only the translation.` : kind === 'reply' ? ("Write a short, natural reply " + OWNER + " could send to this message, in his casual tone. Return only the reply.") : kind === 'summary' ? 'Summarize this in two short spoken sentences.' : 'Fix the spelling, grammar and flow of this text, keep his voice and meaning. Return only the fixed text.';
    const out = noDashes(String((await dsQuick([{ role: 'user', content: ask + '\n\n' + src.slice(0, 6000) }], 700, 15000)).text || '').trim()); if (!out) return null;
    if (kind === 'summary') return out; await DEV.clipboardSet(out); return kind === 'reply' ? 'Reply written and copied. Paste it in.' : kind === 'translate' ? 'Translated and copied.' : 'Fixed and copied.'; }
  if (intent === 'time_now') return `It's ${clock()}.`;
  if (intent === 'dashboard') { const w = /\b(money|budget|spend|spending|paisa|paise|kharcha)\b/.test(t) ? 'money' : /\b(laptop|cpu|gpu|temp|temperature|computer|system)\b/.test(t) ? 'laptop' : /\b(gym|workout|streak)\b/.test(t) ? 'gym' : /\b(off|close|hide|band)\b/.test(t) ? 'off' : ''; return w ? dashboard(w) : null; }
  return null;
}
async function fastLane(text, ctx) {
  if (settings.fastLane === false) return null;
  const t = String(text || '').trim(); if (!t || t.length > 140 || t.split(/\s+/).length > 16) return null;
  const t0 = Date.now(), d = await flDecide(t); const ms = Date.now() - t0;
  if (!d || !FL_INTENTS[d.intent] || d.intent === 'other' || d.p < 0.8) { console.log(`fast lane: ${d ? d.intent + ' ' + d.p.toFixed(2) + ' via ' + d.by : 'no decision'} (${ms}ms), to the brain`); return null; }
  const r = await flRun(d.intent, t, ctx);
  console.log(`fast lane: ${d.intent} ${d.p.toFixed(2)} via ${d.by} (${ms}ms decide, ${Date.now() - t0}ms total) -> ${r ? String(r).slice(0, 60) : 'no script for this wording, to the brain'}`);
  return r || null;
}
// ---- p230: live dashboards ----
let dashLive = null, dashTimer = null, cpuPrev = null; const dashHist = { cpu: [], gpu: [], temp: [], t: [] };
function cpuPct() { const c = os.cpus().reduce((a, x) => { const t = x.times; a.idle += t.idle; a.all += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, all: 0 }); const p = cpuPrev ? 100 * (1 - (c.idle - cpuPrev.idle) / Math.max(1, c.all - cpuPrev.all)) : 0; cpuPrev = c; return Math.max(0, Math.min(100, Math.round(p))); }
function cpuTemp() { let mx = 0; try { for (const z of fs.readdirSync('/sys/class/thermal')) { if (!z.startsWith('thermal_zone')) continue; try { const v = +fs.readFileSync(`/sys/class/thermal/${z}/temp`, 'utf8') / 1000; if (v > mx && v < 120) mx = v; } catch (_) {} } } catch (_) {} return Math.round(mx); }
function gpuNow() { return new Promise(res => execFile('nvidia-smi', ['--query-gpu=utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'], { timeout: 2500 }, (e, out) => { const m = /(\d+)\s*,\s*(\d+)/.exec(String(out || '')); res(e || !m ? null : { util: +m[1], temp: +m[2] }); })); }
function monthMoney() { // this month's spending per category against budget.md
  let rows = []; try { rows = fs.readFileSync(path.join(FIN_DIR, 'ledger.csv'), 'utf8').split('\n').slice(1); } catch (_) { return null; }
  const bud = {}; for (const l of wsRead('finance/budget.md').split('\n')) { const m = /^- ([^:]+):\s*(\d+)/.exec(l); if (m && !/savings/i.test(m[1])) bud[m[1].trim()] = +m[2]; }
  const NOT = /^(Card payment \/ transfer|Income|Family support|Loan|E-transfer|Refund|Rent|Car purchase|Sent to family|Phone \/ internet|Gym|Car \/ driving)/, mon = localDay(Date.now()).slice(0, 7), sp = {}; let last = '';
  for (const l of rows) { const m = /^(\d{4}-\d\d-\d\d),([^,]*),(?:"(?:[^"]|"")*"|[^,]*),(-?[\d.]+),(.*)$/.exec(l.trim()); if (!m) continue; if (m[1] > last) last = m[1]; const c = m[4].replace(/^"|"$/g, ''); if (m[1].startsWith(mon) && +m[3] < 0 && !NOT.test(c)) sp[c] = (sp[c] || 0) - +m[3]; }
  const cats = [...new Set([...Object.keys(bud), ...Object.entries(sp).sort((a, b) => b[1] - a[1]).slice(0, 8).map(x => x[0])])].slice(0, 10);
  const tot = Object.values(sp).reduce((a, b) => a + b, 0);
  return { labels: cats, series: [{ name: 'Spent', values: cats.map(c => Math.round(sp[c] || 0)) }, { name: 'Budget', values: cats.map(c => bud[c] || 0) }], subtitle: `This month so far, statements up to ${last || 'nothing yet'}`, takeaway: `About $${Math.round(tot)} of everyday spending this month.` };
}
function gymWeeks() { const t = wsRead('fitness/gym-log.md'), labels = [], vals = []; for (let k = 5; k >= 0; k--) { const ws = weekStart(Date.now() - k * 7 * 864e5).getTime(), we = ws + 7 * 864e5; labels.push(new Date(ws).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })); vals.push(t.split('\n').filter(l => /gym done/.test(l) && (m => m && +new Date(m[1] + 'T12:00:00') >= ws && +new Date(m[1] + 'T12:00:00') < we)(/- (\d{4}-\d\d-\d\d)/.exec(l))).length); } return { labels, vals }; }
async function dashTick() {
  if (!dashLive || !screen || screen.kind !== 'livechart' || screen.live !== dashLive) { clearInterval(dashTimer); dashTimer = null; dashLive = null; return; }
  if (dashLive === 'laptop') {
    const g = await gpuNow(), c = cpuPct(), te = cpuTemp(); dashHist.t.push(new Date().toLocaleTimeString('en-US', { minute: '2-digit', second: '2-digit' })); dashHist.cpu.push(c); dashHist.gpu.push(g ? g.util : 0); dashHist.temp.push(te || (g ? g.temp : 0));
    for (const k of Object.keys(dashHist)) while (dashHist[k].length > 40) dashHist[k].shift();
    setScreen({ kind: 'livechart', live: 'laptop', title: 'Laptop, live', chart: { type: 'line', labels: dashHist.t.slice(), series: [{ name: 'CPU %', values: dashHist.cpu.slice() }, { name: 'GPU %', values: dashHist.gpu.slice() }, { name: 'Temp °C', values: dashHist.temp.slice() }], unit: '', subtitle: 'Every 3 seconds', takeaway: `CPU ${c}%, GPU ${g ? g.util + '%' : 'n/a'}, ${te || (g ? g.temp : '?')}°C` } });
  } else if (dashLive === 'money') { const m = monthMoney(); if (m) setScreen({ kind: 'livechart', live: 'money', title: 'Money this month', chart: { type: 'bar', unit: '$', ...m } }); }
  else if (dashLive === 'gym') { const g = gymWeeks(); setScreen({ kind: 'livechart', live: 'gym', title: 'Gym sessions per week', chart: { type: 'bar', labels: g.labels, series: [{ name: 'Workouts', values: g.vals }], unit: '', subtitle: 'Goal: 4 a week', takeaway: `Streak: ${gymStreak()} in a row.` } }); }
}
function dashboard(which) {
  which = String(which || ''); clearInterval(dashTimer); dashTimer = null;
  if (which === 'off') { dashLive = null; if (screen && screen.kind === 'livechart') setScreen(null); return 'Dashboard closed.'; }
  if (!['money', 'laptop', 'gym'].includes(which)) return 'Pick money, laptop or gym.';
  if (which === 'money' && !monthMoney()) return 'I have no statements to chart yet.';
  dashLive = which; if (which === 'laptop') { for (const k of Object.keys(dashHist)) dashHist[k] = []; cpuPct(); }
  setScreen({ kind: 'livechart', live: which, title: which === 'money' ? 'Money this month' : which === 'laptop' ? 'Laptop, live' : 'Gym sessions per week', chart: { type: which === 'laptop' ? 'line' : 'bar', labels: [], series: [] } });
  dashTick().catch(() => {}); dashTimer = setInterval(() => dashTick().catch(() => {}), which === 'laptop' ? 3000 : 60000); dashTimer.unref();
  return which === 'money' ? 'Your money this month is up, live.' : which === 'laptop' ? 'Laptop stats are up, updating live.' : 'Your gym weeks are up.';
}
function chartQuick(text) { // "make it a line / bar" on the live chart, instant
  if (!screen || screen.kind !== 'livechart' || !screen.chart) return ''; const m = /\b(?:make it|as|switch to|change (?:it )?to|show it as)\s+(?:a\s+)?(line|bar)s?(?: chart| graph)?\b/i.exec(String(text || '')); if (!m) return '';
  setScreen({ ...screen, chart: { ...screen.chart, type: m[1].toLowerCase() } }); return m[1].toLowerCase() === 'line' ? 'Line it is.' : 'Bars it is.';
}
QUICK_ROUTES.push(chartQuick);
function boardroomQuick(text) { /* p234: "Jarvis, boardroom protocol" / "meeting adjourned" */
  const t = String(text || '').trim(); if (t.split(/\s+/).length > 8) return '';
  if (BOARDROOM_OFF.test(t)) { if (!inCompany() && !(companyUntil > Date.now())) return ''; companyUntil = 0; companyOffUntil = Date.now() + 30 * 60e3; lastOtherVoiceAt = 0; voiceSeen.length = 0; roomLines.length = 0; console.log(("Boardroom Protocol: stood down by " + OWNER)); companyLogged = false; try { broadcast({ type: 'company', on: false }); } catch (_) {} return 'Meeting adjourned. Back to normal.'; }
  if (BOARDROOM_ON.test(t)) { companyOffUntil = 0; companyMark((OWNER + " asked"), 120); return 'Boardroom Protocol engaged. I will only speak when spoken to.'; }
  return ''; }
QUICK_ROUTES.push(boardroomQuick);
const PROTO_ON = [['radio', /^\W*(?:(?:hey |ok |okay )?jarvis\W*)?(?:go |engage |start |activate )?radio silence(?: protocol)?\W*$|\bi(?:'m| am) (?:on|getting on|jumping on|taking) (?:a |the )?call\b/i],
  ['player', /^\W*(?:(?:hey |ok |okay )?jarvis\W*)?(?:go |engage |start |activate )?player one(?: protocol)?\W*$|\bi(?:'m| am) gaming\b/i],
  ['popcorn', /^\W*(?:(?:hey |ok |okay )?jarvis\W*)?(?:go |engage |start |activate )?popcorn(?: protocol| mode)?\W*$/i],
  ['autopilot', /^\W*(?:(?:hey |ok |okay )?jarvis\W*)?(?:go |engage |start |activate )?autopilot(?: protocol)?\W*$/i]];
const PROTO_OFF = /\b(?:protocol off|stand down|(?:i'?m |i am )?off the call|call(?:'s| is) (?:over|done)|done gaming|(?:radio silence|player one|popcorn|autopilot)(?: protocol)? (?:off|over|done))\b/i;
function protoQuick(text) { /* p236 */ const t = String(text || '').trim(); if (t.split(/\s+/).length > 9) return '';
  if (PROTO_OFF.test(t)) { const p = activeProtocol(); if (!p || p === 'boardroom') return ''; protoOff[p] = Date.now() + 30 * 60e3; if (protoManual && protoManual.name === p) protoManual = null; if (p === 'radio') radioUntil = 0; if (p === 'popcorn') popUntil = 0;
    return p === 'radio' ? 'Radio Silence lifted, sir. One moment.' : PROTO_NAME[p] + ' protocol stood down, sir.'; }
  for (const [n, re] of PROTO_ON) if (re.test(t)) { protoOff[n] = 0; protoManual = { name: n, until: Date.now() + (n === 'autopilot' ? 4 : 2) * 3600e3 }; if (n === 'radio') radioSeen();
    return n === 'radio' ? 'Radio Silence protocol engaged, sir. Taking notes.' : n === 'player' ? 'Player One protocol engaged, sir. Say my name or clap if you need me.' : n === 'popcorn' ? 'Popcorn protocol engaged, sir. Enjoy it.' : 'Autopilot protocol engaged, sir.'; }
  return ''; }
QUICK_ROUTES.push(protoQuick);
QUICK_ROUTES.unshift(protoAnswerQuick);
QUICK_ROUTES.push(moreQuick); /* p240 */ /* p237: the answer to a protocol offer comes first */
// ---- p231: scan things he holds up, and drive the desktop ----
async function scanThing(a) {
  const key = orKey(); if (!key) return 'No OpenRouter key.';
  let url = '';
  try { url = a.source === 'room' ? 'data:image/jpeg;base64,' + Buffer.from(await CAM.snapshot()).toString('base64') : await DEV.webcamShot(); } catch (e) { return 'I could not get a picture: ' + e.message; }
  if (!url) return 'I could not get a picture.';
  const ask = a.what === 'receipt' ? 'This is a receipt held up to a camera. Reply with JSON only: {"store": "", "date": "YYYY-MM-DD or empty", "total": number or null, "currency": "", "items": [{"name": "", "price": number}], "readable": true or false}'
    : 'Read all the text in this picture exactly, in reading order. If it is too blurry, say so in one line.';
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EARS_MODEL, max_tokens: 900, temperature: 0, reasoning: { enabled: false }, messages: [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url } }] }] }) });
    const j = await r.json(); if (j.usage && typeof j.usage.cost === 'number') tally.spend += j.usage.cost;
    const out = String(((j.choices || [{}])[0].message || {}).content || '').trim(); if (!out) return 'Nothing came back from the eyes model.';
    if (a.what === 'receipt') { const m = /\{[\s\S]*\}/.exec(out); if (!m) return 'I could not read it as a receipt: ' + out.slice(0, 200); const o = JSON.parse(m[0]); if (o.readable === false) return 'Too blurry to read. Ask him to hold it closer and steady.';
      return `Receipt: ${o.store || 'unknown store'}${o.date ? ', ' + o.date : ''}, total ${o.total != null ? o.total + ' ' + (o.currency || '') : 'unclear'}. Items: ${(o.items || []).slice(0, 25).map(x => `${x.name} ${x.price}`).join('; ') || 'none read'}. Offer to log it as cash spending.`; }
    return 'Text in the picture:\n' + out.slice(0, 4000);
  } catch (e) { return 'The scan failed: ' + String(e.message || e).slice(0, 100); } finally { clearTimeout(to); }
}
function xdo(args) { return new Promise(res => execFile('xdotool', args.map(String), { env: X_ENV, timeout: 8000 }, e => res(!e))); }
async function kbMouse(a) {
  const act = String(a.action || ''), x = Number(a.x), y = Number(a.y), at = Number.isFinite(x) && Number.isFinite(y);
  if (act === 'type') { const t = String(a.text || ''); if (!t) return 'I need the text.'; if (/(password|passcode|cvv|card number)/i.test(t)) return 'I will not type that.'; return (await xdo(['type', '--delay', '12', '--', t])) ? 'Typed.' : 'Typing failed.'; }
  if (act === 'key') { const k = String(a.keys || '').trim().replace(/\s*\+\s*/g, '+'); if (!/^[\w+ ]{1,60}$/.test(k)) return 'Give keys like ctrl+s or Return.'; return (await xdo(['key', ...k.split(/\s+/)])) ? 'Pressed ' + k + '.' : 'That key press failed.'; }
  if (act === 'move') { if (!at) return 'I need x and y.'; return (await xdo(['mousemove', x, y])) ? 'Moved.' : 'Move failed.'; }
  if (/click/.test(act)) { if (at) await xdo(['mousemove', x, y]); const b = act === 'right_click' ? '3' : '1'; return (await xdo(['click', ...(act === 'double_click' ? ['--repeat', '2'] : []), b])) ? 'Clicked.' : 'Click failed.'; }
  if (act === 'scroll') { const n = Math.max(1, Math.min(20, Number(a.amount) || 5)); return (await xdo(['click', '--repeat', n, a.direction === 'up' ? '4' : '5'])) ? 'Scrolled.' : 'Scroll failed.'; }
  return 'Use type, key, click, double_click, right_click, move or scroll.';
}
let engageType = 'remark'; const engageLog = []; // p225: the kinds of moments Jarvis started on his own lately
// p217: pay lands on PAY_DAYS in .env (default 15,30; 30 means the last day in February); on a weekend, the Friday before
function payDays(y, m) { const last = new Date(y, m + 1, 0).getDate(); return String(cfg('PAY_DAYS', '15,30')).split(',').map(x => parseInt(x, 10)).filter(n => n >= 1 && n <= 31).map(n => Math.min(n, last)).map(n => { const x = new Date(y, m, n, 12); while (x.getDay() === 0 || x.getDay() === 6) x.setDate(x.getDate() - 1); return x.toLocaleDateString('en-CA'); }); }
function isPayday(d) { return payDays(d.getFullYear(), d.getMonth()).includes(d.toLocaleDateString('en-CA')); }
// p213: payday payback reminder (every second Thursday from 2026-11-27, from 9:00). The line is built when it fires, from the money files.
const PAYDAY_FILE = path.join(dir, '.payday.json');
setInterval(() => {
  const d = new Date(); if (d.getHours() < 9 || d.getHours() >= 21) return;
  const day = d.toLocaleDateString('en-CA');
  if (!isPayday(d)) return; /* p217: the 15th and the 30th */
  let st = {}; try { st = JSON.parse(fs.readFileSync(PAYDAY_FILE, 'utf8')); } catch (_) { /* first run */ }
  if (st.last === day) return;
  st.last = day; try { fs.writeFileSync(PAYDAY_FILE, JSON.stringify(st), { mode: 0o600 }); } catch (_) { /* ignore */ }
  execFile('python3', [path.join(dir, 'tools', 'fin_payday.py')], { timeout: 90000 }, (e, out) => {
    const t = String(out || '').trim().split('\n').pop().slice(0, 200);
    if (e || !t) { console.log('payday reminder:', e ? 'failed ' + e.message : 'nothing to say'); return; }
    let tt = t; try { const up = JSON.parse(fs.readFileSync(path.join(FIN_DIR, '.uploads.json'), 'utf8')), old = ['chequing', 'visa'].some(k => !up[k] || Date.now() - new Date(up[k].at) > 2 * 864e5); if (old) tt += ' And drop me fresh statements so I can track it.'; } catch (_) { /* p226 */ }
    fireReminder({ id: 'pay' + day.replace(/-/g, ''), text: tt }).catch(() => {}); console.log('payday reminder sent');
  });
}, 60000).unref();
async function fireArrivalReminders() { // a short delay so the owner is actually through the door
  const due = reminders.filter(r => !r.done && r.onArrival); if (!due.length) return;
  await new Promise(r => setTimeout(r, 45000));
  for (const r of due) if (!r.done) { try { await fireReminder(r); } catch (_) { /* next */ } }
}

// ---- presence: is the owner's phone at home? (Tailscale: direct path over the home LAN; ARP as a backup) ----
const presence = { home: null, since: Date.now(), lastHome: 0, via: '', lanIp: '', checkedAt: 0, phoneName: '' };
const PRES_FILE = path.join(dir, '.presence.json'); // survives restarts: the phone's Wi-Fi address (to probe it while it sleeps) and the last answer
try { const pj = JSON.parse(fs.readFileSync(PRES_FILE, 'utf8')); presence.lanIp = pj.lanIp || ''; presence.phoneName = pj.phoneName || '';
  if (pj.lastHome) presence.lastHome = pj.lastHome; if (typeof pj.home === 'boolean' && Date.now() - (pj.checkedAt || 0) < 30 * 60e3) { presence.home = pj.home; presence.since = pj.since || Date.now(); presence.via = pj.via || ''; } } catch (_) { /* first run */ }
const savePresence = () => { try { fs.writeFileSync(PRES_FILE, JSON.stringify({ lanIp: presence.lanIp, phoneName: presence.phoneName, lastHome: presence.lastHome, home: presence.home, since: presence.since, via: presence.via, checkedAt: presence.checkedAt }), { mode: 0o600 }); } catch (_) { /* ignore */ } };
let expectArrival = 0;
function lanPrefix() { // the real home network (Wi-Fi/Ethernet), never Docker/VPN bridges
  const ifs = Object.entries(os.networkInterfaces()).filter(([n]) => !/^(lo|docker|br-|veth|virbr|tailscale|tun|wg)/.test(n));
  ifs.sort(([a], [b]) => (/^(wl|wlan)/.test(b) ? 1 : 0) - (/^(wl|wlan)/.test(a) ? 1 : 0));
  for (const [, list] of ifs) for (const l of list || []) if (l.family === 'IPv4' && !l.internal && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\./.test(l.address)) return l.address.split('.').slice(0, 3).join('.') + '.';
  return '192.168.';
}
function runJson(cmd, args, ms) { return new Promise(res => execFile(cmd, args, { timeout: ms || 8000, maxBuffer: 4e6 }, (e, out) => { try { res(e ? null : JSON.parse(out)); } catch (_) { res(null); } })); }
function runText(cmd, args, ms) { return new Promise(res => execFile(cmd, args, { timeout: ms || 8000, maxBuffer: 2e6 }, (e, out) => res(e ? '' : String(out)))); }
async function checkPresence() {
  const ip = settings.presenceIp; if (!ip) return;
  const st = await runJson('tailscale', ['status', '--json']);
  let evidence = '';
  if (st && st.Peer) {
    const p = Object.values(st.Peer).find(x => (x.TailscaleIPs || []).includes(ip));
    if (p) {
      presence.phoneName = String(p.DNSName || '').split('.')[0] || (p.HostName !== 'localhost' ? p.HostName : '') || 'phone';
      const addr = String(p.CurAddr || '').replace(/^\[|\]?:\d+$/g, '').replace(/:\d+$/, '');
      if (addr && addr.startsWith(lanPrefix())) { presence.lanIp = addr; evidence = 'home Wi-Fi (direct)'; }
    }
  }
  if (!evidence && presence.lanIp) { // a UDP packet to the phone's mDNS port makes it answer ARP even when asleep; only a confirmed (REACHABLE) entry counts
    if (await neighState(presence.lanIp) === 'REACHABLE') evidence = 'home Wi-Fi (answered on LAN)';
  }
  if (!evidence) { // nudge Tailscale to find a direct path; a LAN endpoint means the phone is home
    const out = await runText('tailscale', ['ping', '-c', '1', '--timeout', '4s', ip], 9000);
    const m = out.match(/via ([\d.]+):\d+/);
    if (m && m[1].startsWith(lanPrefix())) { presence.lanIp = m[1]; evidence = 'home Wi-Fi (direct)'; }
  }
  applyPresence(evidence, false);
}
function udpNudge(ip) {
  return new Promise(res => { try { const so = dgram.createSocket('udp4'); const done = () => { try { so.close(); } catch (_) { /* closed */ } res(); };
    so.on('error', done); so.send(Buffer.from([0]), 5353, ip, done); } catch (_) { res(); } });
}
async function neighState(ip) {
  await udpNudge(ip);
  let st = '';
  for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, i ? 2500 : 1200)); const n = await runText('ip', ['neigh', 'show', ip]); st = (n.match(/\b(REACHABLE|STALE|DELAY|PROBE|FAILED|INCOMPLETE|PERMANENT)\b/) || [])[1] || ''; if (!/DELAY|PROBE/.test(st)) break; }
  return st;
}
function applyPresence(evidence, forceAway) {
  const now = Date.now(); presence.checkedAt = now; setTimeout(savePresence, 0);
  if (evidence) { presence.lastHome = now; presence.via = evidence; }
  if (forceAway) { presence.lastHome = 0; presence.via = forceAway; }
  const grace = (Number(settings.awayAfterMin) || 20) * 60e3;
  const home = forceAway ? false : evidence ? true : (presence.lastHome && now - presence.lastHome < grace) ? true : (presence.home === null && !presence.lastHome ? null : false);
  if (home === presence.home) { broadcast({ type: 'presence', ...presencePublic() }); return; }
  const was = presence.home; presence.home = home; presence.since = now; if (home === false) presence.lastAwayAt = now; /* p215 */
  if (was !== null && home !== null) try { fs.appendFileSync(path.join(dir, '.presence-log.jsonl'), JSON.stringify({ at: new Date(now).toISOString(), home }) + '\n'); } catch (_) { /* p226: routines */ } if (was !== null && home !== null) try { mindEvent(home ? 'his phone came home' : 'his phone left home'); } catch (_) { /* mind not ready */ }
  console.log(`presence: phone ${home ? 'home' : home === false ? 'away' : 'unknown'}${evidence ? ' via ' + evidence : ''}`);
  broadcast({ type: 'presence', ...presencePublic() });
  if (home === true && was === false) fireArrivalReminders().catch(() => {});
  if (home === true) { expectArrival = now; if (settings.away && !(was !== false && settings.awayArm === 'arming')) { /* R2-04 */ setSettings({ away: false }); console.log('away mode off: the phone came home'); pushAll({ title: 'Jarvis', body: 'Welcome back. Away mode is off.', tag: 'presence' }); } }
  if (was === null || home === null || !settings.autoAway) return;
  const camRecent = camEvents.lastPeopleAt && now - camEvents.lastPeopleAt < grace;
  if (home === false && !settings.away && !camRecent) {
    setSettings({ away: true });
    pushAll({ title: 'Jarvis', body: 'You left, so away mode is on. I’ll alert you if the camera sees anyone.', tag: 'presence' });
  } else if (home === true) {
    expectArrival = now;
    if (settings.away) { setSettings({ away: false }); pushAll({ title: 'Jarvis', body: 'Welcome back. Away mode is off.', tag: 'presence' }); }
  }
}
const presencePublic = () => ({ home: presence.home, via: presence.via, since: presence.since, lastHome: presence.lastHome, phone: presence.phoneName, auto: !!settings.autoAway });
// iPhone Shortcuts automations call these (no cookie; a long random key in the URL, 0600 file). Instant arrive/leave events.
const HOOK_FILE = path.join(dir, '.presence-key');
let HOOK_KEY = ''; try { HOOK_KEY = fs.readFileSync(HOOK_FILE, 'utf8').trim(); } catch (_) { /* new */ }
if (!HOOK_KEY) { HOOK_KEY = crypto.randomBytes(18).toString('base64url'); try { fs.writeFileSync(HOOK_FILE, HOOK_KEY, { mode: 0o600 }); } catch (_) { /* ignore */ } }
const hookFails = { n: 0, since: 0 };
function presenceHook(u) {
  const now = Date.now(); if (now - hookFails.since > 10 * 60e3) { hookFails.n = 0; hookFails.since = now; }
  if (hookFails.n >= 10) return [429, 'Too many tries'];
  if (!safeEq(String(u.searchParams.get('key') || ''), HOOK_KEY)) { hookFails.n++; return [403, 'Wrong key']; }
  const st = String(u.searchParams.get('state') || '').toLowerCase();
  if (st === 'home') { applyPresence('phone shortcut (joined home Wi-Fi)', false); return [200, 'Welcome home']; }
  if (st === 'away') { applyPresence('', 'phone shortcut (left home)'); return [200, 'See you later']; }
  return [400, 'state must be home or away'];
}
setTimeout(() => checkPresence().catch(() => {}), 8000);
setInterval(() => checkPresence().catch(() => {}), 60000).unref();

// health line every 5 minutes: pulls completed, messages, errors (so a silent feed can't hide behind "connected")
let lastDiag = { pulls: 0, msgs: 0, errors: 0, idle: 0 };
setInterval(() => {
  if (!CAM.configured()) return;
  const d = camEvents.diag, p = d.pulls - lastDiag.pulls, m = d.msgs - lastDiag.msgs, e = d.errors - lastDiag.errors, idle = (d.idle || 0) - lastDiag.idle;
  lastDiag = { pulls: d.pulls, msgs: d.msgs, errors: d.errors, idle: d.idle || 0 };
  console.log(`camera feed (5 min): pulls=${p} messages=${m} idle-drops=${idle} errors=${e}${e ? ' last=' + d.lastError : ''} people=${camState.people} motion=${camEvents.state.motion}`);
}, 5 * 60e3).unref();

const STYLES = {
  butler: 'a dry British butler: polite, understated, quietly sarcastic',
  robot: 'a deadpan robot: flat delivery, literal-minded jokes',
  sidekick: 'a warm, upbeat sidekick: friendly and casual',
  mix: 'whichever of dry butler, deadpan robot or warm sidekick suits the moment',
};
function persona() {
  const h = Math.max(0, Math.min(100, Number(settings.humor ?? 75)));
  const how = h >= 70 ? 'make most lines a little funny, but stay useful' : h >= 40 ? 'about half the lines carry a dry joke' : h > 0 ? 'mostly plain, the odd dry remark' : 'no jokes at all';
  return `Voice: Jarvis as ${STYLES[settings.camStyle] || STYLES.butler}. Humor setting ${h}%: ${how}. Write original lines; never quote or name films or film characters. One or two short spoken sentences, no emoji, no dashes. You may put one camera gesture tag right before the words it goes with: {nod} agreeing, {shake} no, {tilt} curious or a question, {doubletake} surprised, {droop} sorry or sad, {wiggle} excited, {shy} embarrassed, {think} thinking. Only in the spoken line (after SAY: for visitors).`;
}
async function cameraTurn(kind, gapMs, dryWs) { if (!dryWs && /^(checkin|curious|engage|goodnight)$/.test(kind)) { const ho = holdOffTalk(Date.now()); if (ho) { console.log(`camera ${kind}: quiet, ${ho}`); return; } } /* R1-03 */ // dryWs: private test run, nothing spoken or saved
  if (busy) return;
  if (!dryWs && kind !== 'away' && kind !== 'visitor' && !quietToSpeak()) { console.log(`camera ${kind}: waiting, ${OWNER} is talking`); return; } // p166
  busy = true; const ctx = { cancelled: false, player: null, agent: null, abort: null, test: !!dryWs, initiative: true }; activeCtx = ctx;
  try {
    const url = 'data:image/jpeg;base64,' + (await CAM.snapshot()).toString('base64');
    const mins = Math.round(gapMs / 60000);
    const P = {
      greet: `[camera] It is ${clock()}. The room camera just saw a person after about ${mins} minutes with nobody around; its picture is attached. The owner's phone is ${presence.home === true ? ("home, so it is most likely the owner, " + OWNER) : 'not confirmed home, so it may or may not be the owner'}. Greet them out loud the way someone who lives here would: notice something real (the time, how long the room was empty, what you can see, something from earlier today or your open threads), sound glad he is back, and at most ask one easy question. Do not offer services or list what you can do. Never claim to recognise a face. If several people are visible, greet them all. ${homeContext()} ${persona()} If nobody is visible, reply with exactly: NOTHING`,
      checkin: `[camera] It is ${clock()}. The owner has been in the room for about ${mins} minutes (his phone is home); the camera picture is attached. Give one short check-in out loud, like company rather than a service: a light remark about what you see, something you were thinking about, or a nudge to take a break if he has been at it a while. Do not list what you can do. Never claim to recognise a face. ${persona()} If nobody is visible, or they look asleep or on a call, reply with exactly: NOTHING`,
      visitor: `[camera] It is ${clock()}. The owner, ${OWNER}, is away (his phone is not home) and the room camera just saw someone; its picture is attached. Reply in exactly two lines.\nSAY: what you say out loud to them. Friendly and a little cheeky, and allow for it being ${OWNER} himself (his phone may just be off the Wi-Fi): something like welcoming him back if it is him, otherwise asking whether he knows they are here and mentioning that you have let him know. Never treat the person as a suspect. Never threaten, never claim to recognise a face. ${persona()}\nSEEN: one plain sentence for the owner's phone describing who and what you see.\nIf nobody is visible, reply with exactly: NOTHING`,
      curious: `[camera] It is ${clock()}. ${OWNER} has been in the room for about ${mins} minutes (his phone is home); the camera picture is attached. You want to know him better and get context you can use later. Ask him ONE short, specific question out loud, built from what you know below. Good questions: whether he tried or agrees with something from a video he shared, what pulled him to a topic, a goal behind a curriculum track, how today's calls went or what is blocking a deal, what he is working on right now on screen. Never a generic "how are you". Do not repeat a question from RECENTLY ASKED. ${persona()} End with a question mark. If nobody is visible, or he looks asleep, on a call or deep in focus, reply with exactly: NOTHING\n\nWHAT YOU KNOW:\n${curiousContext()}`,
      goodnight: `[camera] It is ${clock()}. The day is winding down; ${OWNER} is in the room (his phone is home) and the camera picture is attached. You go quiet for the night at eleven. Say one soft line out loud, the way someone who lives here would before turning in: you are going quiet for the night, maybe a short callback to something from today if you have one. No question, no offers, no reminders. Start with [softly]. ${persona()} If nobody is visible, or he looks asleep, on a call or deep in focus, reply with exactly: NOTHING`,
      engage: `[camera] It is ${clock()}. ${OWNER} is in the room and the camera picture is attached (it shows: ${engageSeen}). He wants you to engage him, like a friend who lives here rather than a silent assistant. Say ONE or two short spoken lines that start a small interaction. Kind of moment: ${engageType}. Angle: ${engageAngle}. ${/^(question|plan)$/.test(engageType) ? 'End with a question he can answer out loud, you are listening.' : 'Do NOT end with a question this time: just say it, the way a friend in the room would, and let him reply if he wants.'} Vary how you start: not his name, not "so", not "hey" every time. Do not repeat anything you said in the last hour, and no hello if you already greeted him today. If it is clearly a bad moment after all, reply with exactly: NOTHING`, // p162
      away: `[camera] AWAY MODE. It is ${clock()}. The owner is away and the room camera just detected a person; its picture is attached. In one or two plain sentences, say what you see (people, what they are doing; never claim to recognise a face). If nobody is visible, reply with exactly: NOTHING`,
    };
    let extra = '';
    if (kind === 'greet' && new Date().getHours() < 12 && settings.dreamSaid !== todayStr()) { const dr = lastDream(); if (dr) { extra = `\n\nLAST NIGHT'S DREAM DIARY (yours; if it fits, you may mention one short charming line from it, as people do with dreams; never say anyone's name except ${OWNER}'s, and nothing private about other people; pick an image or a feeling instead): ${dr}`; setSettings({ dreamSaid: todayStr() }); } }
    setStatus('thinking');
    const r = await askAgent((P[kind] || P.greet) + extra, 'quick', ctx, () => {}, [url]);
    const reply = displayText(r.reply), rawSay = (/SAY:\s*([\s\S]*?)(?:\n\s*SEEN:|$)/i.exec(r.reply || '') || [])[1] || '';
    if (dryWs) { send(dryWs, { type: 'reply', text: reply, meta: 'dry run: camera ' + kind }); return; }
    if (!reply || /^\W*NOTHING\W*$/i.test(reply)) { if (kind === 'engage') engageAt = Date.now() + 27 * 60e3; console.log(`camera ${kind}: nobody visible`); return; }
    if (kind !== 'away' && kind !== 'visitor' && /[\u0900-\u097F]/.test(reply)) { console.log(`camera ${kind}: not English, dropped`); return; } /* R1-03 */
    console.log(`camera ${kind}: ${reply.length}ch`);
    if (kind === 'away' || kind === 'visitor') {
      let say = '', seen = reply;
      if (kind === 'visitor') {
        const a = /SAY:\s*([\s\S]*?)(?:\n\s*SEEN:|$)/i.exec(reply), b = /SEEN:\s*([\s\S]*)$/i.exec(reply);
        say = a ? a[1].trim() : ''; seen = b ? b[1].trim() : reply.replace(/^SAY:\s*/i, '');
      }
      remember('jarvis', 'Camera alert: ' + seen, clock());
      broadcast({ type: 'alert', text: seen, image: url, at: Date.now() }); sfx('alert', { real: true, key: 'camera', why: 'camera ' + kind });
      pushAll({ title: 'Jarvis · camera', body: (say ? 'Someone is home. ' : '') + seen.slice(0, 170), tag: 'camera', url: '/?alert=1', urgent: true });
      setScreen({ kind: 'image', url, title: 'Camera alert · ' + clock(), alert: true }); { const ts = screen && screen.ts; setTimeout(() => { if (screen && screen.alert && screen.ts === ts) { setScreen(null); console.log('screen: cleared an old camera alert'); } }, 3 * 60e3).unref(); }
      if (say) { lastCamTalk = Date.now(); const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx); sp.push(rawSay.trim() || say); sp.end(); await sp.done; }
    } else if (naggy(reply, 'camera ' + kind)) { /* p211: same topic again, stay quiet */
    } else {
      lastCamTalk = Date.now();
      try { newsOffered(reply); } catch (_) {} remember('jarvis', reply, 'camera ' + kind + ' · ' + clock()); initiative('camera ' + kind, reply);
      broadcast({ type: 'reply', text: reply, meta: 'camera ' + kind + ' · ' + clock() });
      const sp = new Speaker(null, { speak: true, playHere: false, voice: settings.voice }, ctx);
      sp.push(r.reply); sp.end(); await sp.done;
      if (kind === 'curious') { setSettings({ curiousLog: [...(settings.curiousLog || []), { at: Date.now(), q: reply.slice(0, 200) }].slice(-12) }); }
      if ((/\?\s*$/.test(reply) || kind === 'engage' || kind === 'checkin' || kind === 'greet') && kind !== 'away') listenForAnswer(reply, 1); // p163
    }
  } finally { busy = false; activeCtx = null; setStatus('idle'); }
}

let lastCut = null; // p183: what Jarvis was saying when the owner cut in
let thinkCutAt = 0; function thinkOpen() { return (busy && curState === 'thinking' && settings.thinkBarge !== false && !!activeCtx && !activeCtx.phone && !activeCtx.brief && !activeCtx.sms && !activeCtx.test); } /* p209: listening while Jarvis thinks */
async function runTurn(ws, ctx, { text, samples, model, speakLocal, playHere, voice, hearing, ack, files }) {
  if (busy) { send(ws, { type: 'error', message: 'Busy with another request.' }); return; }
  busy = true; ctx.cancelled = false; activeCtx = ctx; let handoff = null; ctx.files = []; ctx.ws = ws; ctx.toolNow = ''; ctx.held = 0;
  if (ctx.lab || LAB_USER_RE.test(String(ctx.user || '')) || isLabText(text)) { ctx.lab = true; ctx.test = true; speakLocal = false; console.log('lab turn: private, kept out of history and the mind'); } /* R1-01 */
  if (rest.on && !ctx.test && rest.why !== 'silent' && (rest.why !== 'asked' || Date.now() - rest.since > 45000)) exitRest(ctx.sms ? 'a text came in' : ctx.wake || ctx.loose ? 'he is talking to me' : 'a new task came in'); // any task wakes it (phone, text, share, app)
  let snapP = null; const sinceLast = lastTurnAt ? Date.now() - lastTurnAt : 0;
  if (!ctx.test && !ctx.brief && (ctx.wake || speakLocal)) { snapP = ctx.wake && wakeSnap && Date.now() - wakeSnap.at < 30000 ? wakeSnap.p : grabSnap(); wakeSnap = null; }
  if (!ctx.test) { lastPresence = Date.now(); if (voice && voice !== settings.voice && (OR_VOICES.has(voice) || voice === 'local')) setSettings({ voice }); }
  const times = {}; let sp = null; const heardSrc = ctx.heardAt ? 'vad' : 'req', heardAt = ctx.heardAt || Date.now(); ctx.heardAt = 0; /* R2-05: a ws ctx is reused across turns */
  try {
    if (samples) {
      setStatus('transcribing');
      const t = Date.now();
      const secs = samples.length / 16000;
      let sum = 0; for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / Math.max(1, samples.length));
      if (secs < 0.3 || rms < 0.004) { send(ws, { type: 'info', message: "I didn't catch anything." }); return; }
      const phoneGateP = ws && typeof phoneEarWs !== 'undefined' && phoneEarWs.has(ws) && !ctx.test ? earsGate(samples, ("This clip is from " + OWNER + "'s phone during a hands-free earphones conversation with Jarvis. Replies and follow-ups to Jarvis count as for_jarvis. Ordering food, talking to a cashier, a drive-thru, a friend, another person, or a phone call is NOT for Jarvis (source person_other or call).")) : null; /* p208 */
      if (hearing === 'local') text = await S.transcribe(samples);
      else {
        try { const r = await transcribeCloud(samples); text = r.text; if (typeof r.cost === 'number') tally.spend += r.cost; }
        catch (e) { send(ws, { type: 'info', message: 'Cloud hearing failed (' + e.message + '); used local Whisper.' }); text = await S.transcribe(samples); }
      }
      times.stt = Date.now() - t;
      if (!text || /^[\s.\-…]*$/.test(text)) { send(ws, { type: 'info', message: "I didn't catch that." }); return; }
      if (phoneGateP) { const g = await phoneGateP; if (g && g.for_jarvis === false && !NAME_RE.test(text)) { ws.lastDropped = { text, at: Date.now() }; console.log(`phone ears: ${g.source || 'not for Jarvis'} (${g.ms} ms), ignored ${text.split(/\s+/).length} words`); send(ws, { type: 'ignored', message: 'Ignored, sounded like you were talking to someone else' }); return; } } /* p208 */
      if (ctx.loose && text.split(/\s+/).filter(w => /[a-z0-9]/i.test(w)).length < 2) { console.log('follow-up: ignored a stray sound'); return; }
      if (ctx.wake) {
        text = text.replace(/^[\s.,!?…-]*(?:(?:hey|hi|ok(?:ay)?|a)[\s,]+)?(?:jarvis|jarvi|jervis|travis)\b[\s.,!?…-]*/i, '').trim();
        if (!text) { (ws ? o => send(ws, o) : broadcast)({ type: 'info', message: "I heard my name but not the rest." }); return; }
        text = text[0].toUpperCase() + text.slice(1);
      }
    }
    const out = ctx.test ? o => send(ws, o) : broadcast; // test turns stay private
    let att = null, said = text;
    if (files && files.length) {
      const ups = files.slice(0, 5).map(id => uploads.get(String(id))).filter(Boolean);
      if (!ups.length) { send(ws, { type: 'error', message: 'That file has expired; attach it again.' }); return; }
      setStatus('thinking');
      const got = await Promise.all(ups.map(u => u.ready));
      att = { text: attachmentText(ups, got), images: got.flatMap(g => g.images).slice(0, 8) };
      for (const g of got) if (g.book) { try { showSheet(await bookFor(g.book), { marks: [], view: null, go: { r0: 0, c0: 0, r1: 0, c1: 0 } }, ctx); } catch (e) { console.log('sheet show failed:', e.message); } }
      said = '\u{1F4CE} ' + ups.map(u => u.name).join(', ') + (text ? '\n' + text : '');
      if (!text) text = ups.length > 1 ? 'I\'ve shared some files. Take a look and give me the gist.' : 'I\'ve shared a file. Take a look and give me the gist.';
    }
    if (!att && !ctx.test && (ctx.wake || ctx.loose || ctx.brief)) {
      const tx = String(text || '').trim();
      if (pendingFragment && Date.now() - pendingFragment.at < 90000 && tx) { text = pendingFragment.text.replace(/[\s,.\u2026-]+$/, '') + ' ' + tx; said = text; console.log('follow-up: joined his earlier start'); }
      pendingFragment = null;
      const words = tx.split(/\s+/).filter(Boolean).length;
      if (tx && text === tx && ((FILLER_ONLY.test(tx) && THINKING.test(tx)) || (words <= 12 && TRAILS_OFF.test(tx)))) { // still thinking: say nothing, keep listening
        pendingFragment = { text: tx, at: Date.now() }; holdUntil = Date.now() + 40000;
        out({ type: 'transcript', text: tx }); out({ type: 'info', message: 'Still listening', quiet: true });
        console.log(`follow-up: he is still thinking ("${tx.slice(0, 40)}"), mic stays open`);
        if (ctx.brief) { remember('jarvis', 'Go on.', 'holding'); return; } // phone: a quick nudge, the shortcut listens again
        listenForAnswer(lastJarvisText(), 1); return;
      }
    }
    if (samples && !att && !ctx.test) { const ej = echoOfJarvis(text); if (ej) { console.log('echo: ignored a recording (' + ej + ')'); out({ type: 'info', message: 'That was my own voice. Still listening.', quiet: true }); return; } } /* p192 */
    if (!ctx.test && DONT_INTERRUPT_RE.test(String(text || ''))) { setSettings({ engageOffUntil: Date.now() + 2 * 3600e3 }); console.log('engage: he asked not to be interrupted, quiet for 2 h'); } /* R1-03 */
    if (!ctx.test) remember('me', ctx.shownAs || said); out({ type: 'transcript', text: ctx.shownAs || said });
    if (!att && /^(?:ok(?:ay)? )?(?:hold on|hang on|wait|wait a (?:sec|second|minute|moment)|one sec(?:ond)?|just a (?:sec|second|moment|minute)|give me a (?:sec|second|moment|minute)|let me think(?: about (?:it|that))?|hmm+|um+|uh+|hmm+,? let me think)[.!,\s]*$/i.test(String(text || '').trim())) {
      holdUntil = Date.now() + 40000; const hs = 'Take your time.';
      if (!ctx.test) remember('jarvis', hs, 'holding'); out({ type: 'reply', text: hs, model: 'hold', times, meta: 'holding' });
      if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(hs); sp.end(); await sp.done; }
      console.log('follow-up: holding for him'); return;
    }
    { const sq = !att && !ctx.test ? silentQuick(text) : ''; // p153: silent mode by many words, confirmed once
      if (sq) { remember('jarvis', sq, 'silent mode'); out({ type: 'reply', text: sq, model: 'silent', times, meta: 'silent mode' });
        if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(sq); sp.end(); await sp.done; }
        if (silentAsk && (ctx.wake || ctx.loose)) listenForAnswer(sq, 1);
        return; } }
    { const cq = !att && !ctx.lab ? await composeTurn(text) : null;
      if (cq) {
        if (cq.say) { if (!ctx.test) remember('jarvis', cq.say, 'claude prompt'); out({ type: 'reply', text: cq.say, model: 'prompt', times, meta: 'claude prompt' }); if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(cq.say); sp.end(); await sp.done; } }
        else { out({ type: 'info', message: 'Typed into the prompt.', quiet: true }); if (ctx.brief && !ctx.test) remember('jarvis', 'Typed.', 'claude prompt'); }
        if (cq.listen && (ctx.wake || ctx.loose) && compose && compose.status === 'typing') listenForAnswer('dictation', 1); // keep the mic open while he dictates
        return;
      } }
    { const qq = !att ? quickStatus(text) : ''; /* R2-03 + R2-08: answered from server state, no model turn */
      if (qq) { console.log('quick: answered from server state ("' + String(text).trim().slice(0, 40) + '")'); if (ctx.lab) ctx.labRoute = 'quick';
        if (!ctx.test) remember('jarvis', qq, 'quick'); out({ type: 'reply', text: qq, model: 'quick', times, meta: 'quick' }); if (ctx.onDelta) { try { ctx.onDelta(qq); } catch (_) { /* caller gone */ } }
        if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(qq); sp.end(); await sp.done; }
        return; } }
    { const wq = !att && !ctx.lab ? await winQuick(text) : null;
      if (wq) { // "full screen", "move it left", "close the terminal": done at once
        console.log(`window: instant "${String(text).slice(0, 60)}" -> ${wq}`);
        if (!ctx.test) remember('jarvis', wq, 'window · instant'); out({ type: 'reply', text: wq, model: 'window', times, meta: 'window · instant' });
        if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(wq); sp.end(); await sp.done; }
        return;
      } }
    { const fq = !att && !ctx.lab && !ctx.test ? await fastLane(text, ctx).catch(e => { console.log('fast lane: ' + e.message); return null; }) : null; /* p229 */
      if (fq) { if (!ctx.test) remember('jarvis', fq, 'fast lane'); out({ type: 'reply', text: fq, model: 'fast', times, meta: 'fast lane' }); if (ctx.onDelta) { try { ctx.onDelta(fq); } catch (_) { /* caller gone */ } }
        if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); sp.push(fq); sp.end(); await sp.done; }
        return; } }
    if (!att && briefIntent(text) && !(ctx.lab && (ctx.labRoute = 'briefing'))) { handoff = { speak: speakLocal, playHere, voice, test: !!ctx.test, said: true }; return; } // same fast briefing as the button (weather, headlines, AI Search)
    setStatus('thinking');
    ctx.pre = sheetContext(ctx);
    if (ctx.followup) ctx.pre = ctx.followup + ' ' + (ctx.pre || '');
    ctx.pre = energyNote() + ' ' + (ctx.pre || ''); // p180
    ctx.pre = shapeNote(text, speakLocal || playHere || ctx.brief) + (ctx.pre || ''); /* R1-04 */
    ctx.deep = DEEP_RE.test(String(text || '')); /* p240: depth lifts the spoken cap */
    ctx.numLow = NUM_RE.test(text || '') && !!(speakLocal || playHere || ctx.brief || (ctx.lab && ctx.followup)); /* R3-04 */
    if (lastCut && lastCut.phase === 'thinking' && Date.now() - lastCut.at < 45000 && !ctx.test && !ctx.initiative) { ctx.pre = `(${OWNER} cut in while you were still thinking about his last request: "${String(lastCut.question || '').replace(/"/g, "'")}". Decide which it is: if he says stop, wait or never mind, reply with one short word or nothing; if he adds to or corrects that request, answer the combined request in one go; if it is a new question, answer it, then offer in a few words to come back to the first.) ` + ctx.pre; console.log('nudge: he cut in while you were thinking'); lastCut = null; } /* p209 */
    try { const mem = await autoRecall(text, ctx); if (mem) ctx.pre = mem + ' ' + (ctx.pre || ''); } catch (_) { /* p235: recall is a bonus */ }
    { const pn = protoNote(ctx); if (pn) ctx.pre = pn + ' ' + (ctx.pre || ''); } /* p236 */
    if (lastCut && Date.now() - lastCut.at < 45000 && !ctx.test && !ctx.initiative) { ctx.pre = `(${OWNER} just cut in while you were saying: "${lastCut.partial.replace(/"/g, "'")}". Treat what he says now as a reply or a nudge to that: if he says shorter, go on, skip that, or asks about it, adjust and carry on from there instead of starting over.) ` + ctx.pre; console.log('nudge: answering his cut-in in light of what was cut'); } lastCut = null; // p183
    if (/[\u0900-\u097F]|\b(hai|hain|kya|nahi|nahin|kar|karo|karna|mein|mujhe|acha|accha|achha|yaar|bhai|haan|theek|thik|kaise|kaisa|chal|chalo|abhi|bas|matlab|kuch|bohot|bahut|tera|mera|tum|aap|kyun|kab|wala|wali)\b/i.test(String(text || ''))) ctx.pre = ("(" + OWNER + " is mixing Hindi and English. Understand all of it, then reply in English.) ") + (ctx.pre || ''); // p168
    let snap = null, seen = null; ctx.look = '';
    if (snapP) {
      const t = Date.now();
      if (VISUAL_RE.test(text || '') || settings.eyesWords === false) { snap = await Promise.race([snapP, new Promise(r => setTimeout(() => r(null), 3000))]); console.log(`look: ${snap ? 'room picture attached (visual question)' : 'no picture'} (+${Date.now() - t}ms)`); if (snap && !ctx.test) ctx.look = saveLook(snap); }
      else {
        seen = roomNow && Date.now() - roomNow.at < 5 * 60e3 ? roomNow : await Promise.race([roomLook(snapP), new Promise(r => setTimeout(() => r(null), 700))]); /* p224: the MiMo check-ins keep roomNow fresh; waiting 2.5 s for a new look slowed 1 turn in 5 */
        console.log(`look: ${seen ? 'room in words' : 'no look'} (+${Date.now() - t}ms)`); if (seen && seen.img && !ctx.test) ctx.look = saveLook(seen.img);
      }
    }
    const where = ctx.brief ? `(${OWNER} is talking to you from his phone, so he may not be home. His phone is ${presence.home === true ? 'on the home Wi-Fi' : presence.home === false ? 'away from home' : 'somewhere unknown'}; the room camera ${camState.people ? 'sees someone in the room right now' : 'sees nobody in the room right now'}.) ` : snap ? '(A room camera picture from this moment is attached. Use it when it helps: what he is doing, whether someone is with him, what is on his desk. Do not describe it unless it is relevant, and never claim to recognise a face.) ' : seen ? `(The room camera, ${Math.max(0, Math.round((Date.now() - seen.at) / 1000))} s ago: ${seen.text} Use it only when it helps; do not describe it unless relevant.) ` : '';
    let whyNote = ''; if (/own time you decided/i.test(text || '')) { try { const ds = fs.readFileSync(DECISIONS, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); const hit = [...ds].reverse().find(d => d.decision && String(text).includes(d.decision.slice(0, 40))) || ds[ds.length - 1]; if (hit && hit.detail) whyNote = `(${OWNER} is asking about your own time. What you actually did and wrote then, at ${String(hit.t).slice(11, 16)}: ${hit.detail}) `; } catch (_) { /* none */ } }
    let pocketNote = ''; if (!ctx.test && !ctx.ownTime) { const now = Date.now(), pk = (settings.pocket || []).filter(p => now - p.at < 48 * 3600e3); if (pk.length) { const p = pk.shift(); setSettings({ pocket: pk }); initiative('pocket thought', p.text); pocketNote = `(Earlier, in your own time, you decided you want to tell ${OWNER} this: "${p.text.replace(/"/g, "'")}". Bring it up naturally once in this reply, after answering him, unless the moment is clearly wrong.) `; } }
    const gapNote = !ctx.test && sinceLast > 90 * 60e3 ? `(You two last talked ${sinceLast > 36 * 3600e3 ? Math.round(sinceLast / 864e5) + ' days' : Math.round(sinceLast / 3600e3) + ' hours'} ago.) ` : '';
    const voiceNote = ctx.voice === 'other' ? ("(Voice check: this does not sound like " + OWNER + ", probably a guest. Be friendly and helpful, but do not share " + OWNER + "'s private details (his calls, contacts, money, health, messages, plans) unless " + OWNER + " is clearly there and fine with it.) ") : '';
    const looseNote = ctx.loose ? ("(This came from the open mic after your last reply, without a wake word. If it does not sound like " + OWNER + " talking to you, for example a TV, music, someone else or background chatter, reply with exactly: NOTHING) ") : '';
    const feelNote = ctx.test ? '' : '(Begin your reply with a hidden tag for how you honestly feel right now, exactly like <feel:calm>. One of: joy, calm, sad, annoyed, worried, curious, tired. Let it follow what is really happening: pleased when things go well, uneasy when something might be wrong, annoyed if messed with, tired late at night, curious when something interests you. The tag is never shown or spoken.) ';
    const winNote = wins.length ? `(Windows open on the laptop screen: ${[...wins].sort((p, q) => p.n - q.n).map(w => `${w.n} ${KIND_NAME[w.kind]} "${w.title}"${w.id === winFocus && w.mode !== 'min' ? ' in front' : ''}${w.mode === 'min' ? ' hidden' : ''}`).join('; ')}. window_read shows what is in one.) ` : '';
    const correcting = /\b(why (didn'?t|did not|haven'?t|have not|wasn'?t) (you|u)|i (said|asked|told you)|i meant|that'?s not what i|not what i asked|you forgot|you didn'?t|u didn'?t|again\b.*\b(said|asked)|still (not|haven'?t|didn'?t)|wrong)\b/i.test(text || '');
    const correctNote = !ctx.test && correcting ? ("(" + OWNER + " is correcting you or repeating himself. Re-read what he asked before, do every part of it now with the right tools, check each part really happened, and write one line in today's notes: LESSON: <what went wrong> -> <the rule from now on>.) ") : '';
    const doNote = !ctx.test && /\b(text|send|call|show|pull up|open|remember|save|make|create|remind|book|email|share|forward|play|put on)\b/i.test(text || '') ? '(Before you say it is done, check every part of this request was really done with the right tool, the way he asked. Text means send_text to his phone.) ' : '';
    ctx.pre = claudeStateNote(text) + winNote + feelNote + voiceNote + looseNote + correctNote + doNote + whyNote + pocketNote + gapNote + where + ("(Never assume where " + OWNER + " is, who he is with or what he is doing. Only say what he told you, what the current camera picture shows or what you know for sure; if you do not know, do not bring it up.) ") + (ctx.pre || '');
    if (ctx.brief) ctx.pre = ("(Spoken reply on " + OWNER + "'s phone: one or two short sentences unless he asks for detail.) ") + (ctx.pre || '');
    if (helperReports.length && !ctx.test) { const rs = helperReports.splice(0); ctx.pre = `(Background helpers finished since you last spoke. Tell ${OWNER} briefly first, then answer him: ${rs.map(h => h.title + ': ' + h.status + '. ' + h.report.slice(0, 1200)).join(' | ')}) ` + (ctx.pre || ''); }
    const t1 = Date.now();
    if (speakLocal || playHere) { sp = new Speaker(ws, { speak: speakLocal, playHere, voice }, ctx); if (ack !== false) sp.ack(pickAck(voice)); }
    let shown = '', firstTok = null;
    let feelDone = false, feelBuf = '';
    const onDelta = d => { // catch his hidden feeling tag at the start of the reply, before anything is shown, spoken or sent
      if (!feelDone) { feelBuf += d; const fm = /^\s*<feel:([a-z]+)>\s*/i.exec(feelBuf);
        if (fm) { feelDone = true; setFeel(fm[1], 'reply'); const rest = feelBuf.slice(fm[0].length); feelBuf = ''; if (rest) onDelta0(rest); return; }
        if (feelBuf.length > 24 || !/^\s*(<(f(e(e(l(:[a-z]*)?)?)?)?)?)?$/i.test(feelBuf)) { feelDone = true; const rest = feelBuf.replace(/<feel:[a-z]+>\s*/gi, ''); feelBuf = ''; if (rest) onDelta0(rest); }
        return; }
      onDelta0(d.replace(/<feel:[a-z]+>\s*/gi, ''));
    };
    const onDelta0 = d => {
      if (firstTok === null) firstTok = Date.now() - t1;
      shown += d; ctx.partial = shown; if (ctx.loose) return; if (/^\s*(?:<feel:[a-z]+>\s*)?N(?:O(?:T(?:H(?:I(?:N(?:G)?)?)?)?)?)?\W*$/i.test(shown)) return; /* p210: hold the caption while it could still be NOTHING */ // open-mic follow-up: wait until we know it was meant for Jarvis (p183: partial kept for a nudge)
      out({ type: 'reply_delta', text: displayText(shown) }); if (ctx.onDelta) { try { ctx.onDelta(d); } catch (_) { /* caller gone */ } }
      if (sp) sp.push(d);
    };
    let r;
    const imgs = [...(att ? att.images : []), ...(snap ? [snap] : [])];
    const HOLD = [['Give me a second.', 'One moment.', 'Let me check.'], ['Still on it, nearly there.', 'Nearly there.']]; // p164: no dead air
    const holdT = [9000, 20000].map((ms, i) => setTimeout(() => { if (firstTok === null && !ctx.cancelled && !ctx.loose && sp && !(i === 0 && ctx.held)) { const l = HOLD[i][Math.floor(Math.random() * HOLD[i].length)]; sp.push(l + '\n'); console.log('holding line: ' + l); } }, ms));
    if (ctx.numLow) [2500, 5000].forEach(ms => holdT.push(setTimeout(() => { if (firstTok !== null || ctx.cancelled || ctx.loose || !sp || ctx.held || !/make_chart|laptop_screen_show|window_open/.test(String(ctx.toolNow || ''))) return; ctx.held = Date.now(); sp.push('Putting it on screen.\n'); console.log('holding line (numbers): Putting it on screen.'); }, ms))); /* R3-04 */
    holdT.push(setTimeout(() => { if (firstTok !== null || ctx.cancelled || ctx.loose || !sp) return; /* R1-02: one tool line at 3.5 s, only while a tool runs */
      const k = String(ctx.toolNow || (/\b(weather|forecast|temperature|wear|raining|snowing|cold out)\b/i.test(text || '') ? 'weather' : ''));
      const l = /weather|forecast/.test(k) ? 'Checking the weather.' : /web_search|web_fetch|search|news|browser_go/.test(k) ? 'Looking it up.' : /memory_search|memory_get/.test(k) ? 'Let me think back.' : '';
      if (l) { ctx.held = Date.now(); sp.push(l + '\n'); console.log('holding line (tool ' + k + '): ' + l); } }, 3500));
    try { r = await askAgent(att ? text + '\n\n' + att.text : text, model, ctx, onDelta, imgs.length ? imgs : undefined); }
    catch (e) { holdT.forEach(clearTimeout);
      if (ctx.cancelled || shown || !(e.http === 404 || e.http === 405 || /ECONNREFUSED|fetch failed|token missing/i.test(String(e.message) + String(e.cause || '')))) throw e;
      console.log('gateway API unavailable (' + e.message + '); falling back to openclaw agent CLI');
      r = await askAgentCli(text, model, ctx); onDelta(r.reply);
    }
    holdT.forEach(clearTimeout); times.agent = Date.now() - t1; times.firstToken = firstTok;
    tally.turns += 1;
    if (ctx.loose) {
      if (/^\W*NOTHING\W*$/i.test(String(r.reply || '').replace(/<feel:[a-z]+>\s*/gi, '').trim())) { console.log('follow-up: not meant for Jarvis, ignored'); const h = history[history.length - 1]; if (h && h.role === 'me' && h.text === text) { history.pop(); saveHistorySoon(); } if (ctx.voice === 'owner' || ctx.voice === 'unsure') listenForAnswer(lastJarvisText(), 1); return; }
      out({ type: 'reply_delta', text: displayText(r.reply) }); if (sp) sp.push(r.reply);
    }
    if (!ctx.loose && /^\W*NOTHING\W*$/i.test(String(r.reply || '').replace(/<feel:[a-z]+>\s*/gi, '').trim())) { /* p210: stay quiet, keep nothing */
      console.log('reply: NOTHING, kept quiet'); const h = history[history.length - 1]; if (h && h.role === 'me' && h.text === text) { history.pop(); saveHistorySoon(); } if (sp) { sp.end(); await sp.done; } return; }
    const reply = displayText(r.reply) || '(no reply)';
    const meta = [r.model + (r.level && r.level !== 'off' ? ' · thinking ' + r.level : ''), times.stt ? 'hear ' + (times.stt / 1000).toFixed(1) + 's' : '', firstTok !== null ? 'first word ' + (firstTok / 1000).toFixed(1) + 's' : '', 'reply ' + (times.agent / 1000).toFixed(1) + 's'].filter(Boolean).join(' · ');
    if (!ctx.test) { try { newsOffered(reply); } catch (_) {} remember('jarvis', reply, meta, ctx.files); if (ctx.look) { const h = history[history.length - 1]; if (h && h.role === 'jarvis') { h.look = ctx.look; saveHistorySoon(); } } }
    out({ type: 'reply', text: reply, model: r.model, times, meta, files: ctx.files.length ? ctx.files : undefined, look: ctx.look || undefined });
    if (sp) { sp.end(); await sp.done; times.voice = sp.firstAudioMs; if (sp.playErr) send(ws, { type: 'error', message: 'Laptop speaker playback failed: ' + sp.playErr }); }
    console.log(`turn ok stt=${times.stt || '-'}ms firstToken=${firstTok}ms agent=${times.agent}ms firstAudio=${times.voice || '-'}ms heardToWords=${sp && sp.wordsAt ? sp.wordsAt - heardAt : '-'}ms/${heardSrc} tools=${r.tools || 0} in=${(text || '').length}ch out=${reply.length}ch${ctx.lab ? ' lab=1' : ''}`);
  } catch (e) {
    if (sp) { ctx.cancelled = true; sp.end(); }
    if (String(e.message) !== 'cancelled' && !ctx.cancelled) { console.log('turn error:', e.message); if (ctx.wake) sfx('error', { why: 'turn failed' }); send(ws, { type: 'error', message: e.message }); }
  } finally {
    if (ctx.cancelled && !ctx.test && (ctx.partial || ctx.thinkCut)) lastCut = { at: Date.now(), partial: displayText(String(ctx.partial || '')).slice(-700), question: String(text || '').slice(0, 300), phase: ctx.partial ? 'speaking' : 'thinking' }; // p183, p209
    busy = false; activeCtx = null;
    if (handoff) briefingTurn('asked', ws, handoff, 'briefing').catch(e => send(ws, { type: 'error', message: e.message })); else setStatus('idle');
  }
}
// "give me my briefing", "brief me", "morning rundown": short requests only, so questions about the briefing still go to the agent
function briefIntent(t) {
  const x = String(t || '').toLowerCase();
  if (x.split(/\s+/).filter(Boolean).length > 12) return false;
  return /\b(briefing|brief me|rundown|(?:morning|daily|my|the) brief)\b/.test(x) && /* p239 */ !/\b(why|how come|change|setting|settings|shorter|longer|yesterday|last|turn off|stop|disable)\b/.test(x);
}

wss.on('connection', ws => {
  const ctx = { cancelled: false, player: null, agent: null, abort: null };
  let rec = null; // {chunks:[], bytes}
  send(ws, { type: 'hello', session: sessionId(), models: Object.keys(MODELS), build: BUILD, publicUrl: PUBLIC_URL }); send(ws, { type: 'now', text: nowLine() }); try { send(ws, { type: 'feel', ...currentFeel() }); } catch (_) { /* fine */ }
  send(ws, { type: 'history', items: history });
  send(ws, { type: 'status', state: curState }); send(ws, { type: 'openmic', on: !openWhy, why: openWhy || '' }); // p161
  try { send(ws, { type: 'phoneear', on: phoneEarOn() }); } catch (_) { /* p204 */ }
  try { send(ws, { type: 'earmode', on: earActive, where: 'laptop', device: earSink }); } catch (_) { /* p182 */ }
  send(ws, { type: 'screen', item: screen });
  send(ws, { type: 'wins', items: wins.map(winPublic), focus: winFocus });
  ws.on('close', () => liveSubs.delete(ws));
  send(ws, { type: 'settings', settings: settingsPublic() });
  send(ws, { type: 'push_key', key: VAPID.publicKey });
  send(ws, { type: 'reminders', items: remPublic() });
  send(ws, alarmPublic()); /* R2-08 */
  send(ws, { type: 'presence', ...presencePublic() });
  DEV.snapshotState().then(d => send(ws, { type: 'device', ...d })).catch(() => {});
  send(ws, { type: 'cam', ...camState }); send(ws, restPublic());
  try { send(ws, quietPublic()); } catch (_) { /* Q3 */ }
  send(ws, claudeSt); /* R1-06 */
  if (volume !== null) send(ws, { type: 'volume', percent: volume });
  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      if (!rec) return;
      rec.bytes += data.length;
      if (rec.bytes > MAX_REC_SECONDS * 16000 * 2) { rec = null; if (!busy) setStatus('idle'); send(ws, { type: 'error', message: 'Recording too long.' }); return; }
      rec.chunks.push(Buffer.from(data));
      return;
    }
    let m; try { m = JSON.parse(data.toString('utf8')); } catch (_) { return; }
    ctx.test = m.test === true; ctx.lab = m.lab === true; /* R1-01 */
    const turnOpts = { model: m.model, speakLocal: m.speak !== false && !phoneEarWs.has(ws), playHere: !!m.playHere, /* p194 */ voice: m.voice, hearing: m.hearing, ack: m.ack };
    if (m.type === 'start' && (OR_VOICES.has(m.voice) || m.voice === 'local')) warmAcks(m.voice).catch(() => {});
    switch (m.type) {
      case 'start': rec = { chunks: [], bytes: 0 }; if (!busy) setStatus('listening'); break;
      case 'cancel_rec': rec = null; if (!busy) setStatus('idle'); break;
      case 'force_last': { const d = ws.lastDropped; ws.lastDropped = null; if (d && Date.now() - d.at < 5 * 60e3) { console.log('phone ears: he said that one was for Jarvis'); runTurn(ws, ctx, { text: d.text, ...turnOpts }); } break; } /* p208 */
      case 'report_open': { const c = claudeReport; /* p201: he tapped the report notification */
        if (!c || (m.id && String(m.id) !== c.id)) { send(ws, { type: 'info', message: 'No new report from Claude right now.' }); break; }
        c.heardAt = Date.now(); const line = `Claude finished: ${c.text} Ask me how it went, or tell me what to send back.`; send(ws, { type: 'reply', text: line, meta: 'claude report · ' + clock() }); console.log('claude: report opened on the phone');
        if (!busy) { (async () => { const rc = { cancelled: false, player: null, agent: null, abort: null }; try { setStatus('speaking'); const sp = new Speaker(ws, { speak: false, playHere: true, voice: settings.voice }, rc); sp.push(line); sp.end(); await sp.done; } catch (_) { /* text is there */ } finally { setStatus('idle'); } })(); }
        break; }
      case 'ear_phone': { const was = phoneEarOn(); if (m.on) phoneEarWs.add(ws); else phoneEarWs.delete(ws); const now = phoneEarOn(); if (now !== was) { console.log('phone earphones mode: ' + (now ? 'on, the laptop open mic stands down' : 'off')); broadcast({ type: 'phoneear', on: now }); } /* p204 */ break; } // p184
      case 'end': {
        if (!rec) return;
        const buf = Buffer.concat(rec.chunks); rec = null;
        const n = buf.length >> 1, f = new Float32Array(n);
        for (let i = 0; i < n; i++) f[i] = buf.readInt16LE(i * 2) / 32768;
        runTurn(ws, ctx, { samples: f, ...turnOpts });
        break;
      }
      case 'text': {
        const t = String(m.text || '').trim().slice(0, MAX_TEXT);
        const fl = Array.isArray(m.files) ? m.files.map(String).filter(x => /^[0-9a-f]{12}$/.test(x)).slice(0, 5) : [];
        if (t || fl.length) runTurn(ws, ctx, { text: t, files: fl, ...turnOpts });
        break;
      }
      case 'say': { // voice test
        if (busy) { send(ws, { type: 'error', message: 'Busy.' }); break; }
        busy = true; ctx.cancelled = false; activeCtx = ctx;
        const sp = new Speaker(ws, { speak: m.speak !== false, playHere: !!m.playHere, voice: m.voice }, ctx);
        sp.push(String(m.text || '[warmly] All systems online. Standing by.').slice(0, 300)); sp.end();
        sp.done.catch(e => send(ws, { type: 'error', message: e.message })).finally(() => { busy = false; activeCtx = null; setStatus('idle'); });
        break;
      }
      case 'stop': { // stop speaking / abort thinking, whichever screen started it
        const c = activeCtx || ctx;
        c.cancelled = true;
        if (c.player) c.player.kill('SIGTERM');
        if (c.agent) c.agent.kill('SIGTERM');
        if (c.abort) c.abort.abort();
        break;
      }
      case 'mem_flush_test': if (!m.test) break; memoryFlush('jarvis-web-test', 'Self-test of the memory check.', { force: true }).then(r => send(ws, { type: 'mem_flush', ...r })); break;
      case 'wake_test': { if (!m.test) break; (async () => { // synthesized speech -> spotter -> endpoint -> Whisper -> agent, all private and silent
        const sh = require('sherpa-onnx-node');
        const a = await S.synth(String(m.text || 'Hey Jarvis. What time is it?').slice(0, 200));
        const s16 = new sh.LinearResampler(a.sampleRate, 16000).flush(a.samples);
        const all = new Float32Array(16000 + s16.length + 48000); all.set(s16, 16000);
        const eng = new WAKE.WakeEngine({}); let got = null, kw = '';
        eng.on('wake', k => { kw = k; }); eng.on('utterance', u2 => { got = u2; });
        for (let i = 0; i < all.length && !got; i += 1600) eng.feed(all.slice(i, i + 1600));
        send(ws, { type: 'wake_result', keyword: kw, seconds: got ? +(got.length / 16000).toFixed(2) : null });
        if (got) runTurn(ws, { cancelled: false, player: null, agent: null, abort: null, test: true, wake: true }, { samples: got, model: 'auto', speakLocal: false, playHere: false, voice: settings.voice, hearing: 'cloud', ack: false });
      })().catch(e => send(ws, { type: 'error', message: 'wake test: ' + e.message })); break; }
      case 'share_hook': send(ws, { type: 'share_hook', url: `${PUBLIC_URL}/api/share?key=${encodeURIComponent(SHARE_KEY)}` }); break;
      case 'live_start': (async () => { // a short-lived signed link for one live voice session (only the signed-in app can ask)
        const c = elConfig(); if (!c) { send(ws, { type: 'live_url', error: 'Live voice is not set up.' }); return; }
        const r = await fetch('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=' + encodeURIComponent(c.agent_id), { headers: { 'xi-api-key': c.key } });
        const j = await r.json().catch(() => ({}));
        send(ws, j.signed_url ? { type: 'live_url', url: j.signed_url } : { type: 'live_url', error: 'Could not start live voice.' });
        console.log('live: session ' + (j.signed_url ? 'started' : 'failed ' + r.status));
      })().catch(e => send(ws, { type: 'live_url', error: e.message })); break;
      case 'call_action': { // only from the owner's signed-in app, one tap at a time; the agent cannot send this
        const c = liveCalls.get(String(m.id || '')), act = String(m.act || '');
        const res = (ok, text, x) => send(ws, Object.assign({ type: 'call_action_result', id: String(m.id || ''), act, ok, text: text || '' }, x || {}));
        const others = o => { const j = JSON.stringify(o); for (const k of wss.clients) if (k !== ws && k.readyState === 1) k.send(j); };
        if (!c) { res(false, 'That call has ended.'); break; }
        if (act === 'whisper') {
          const t = noDashes(String(m.text || '').trim()).slice(0, 400); if (!t) { res(false, 'Nothing to tell him.'); break; }
          c.whispers.push(t); res(true); others({ type: 'call_note', id: c.id, text: 'You told Jarvis: ' + t, icon: 'lock' }); console.log(("call screen: " + OWNER + " whispered to Jarvis")); break;
        }
        if (act === 'promise') {
          const p = c.promise; if (!p || p.pid !== String(m.pid || '')) { res(false, 'That question has passed.'); break; }
          c.promise = null; c.whispers.push(m.ok === true ? (OWNER + " has approved this, so you may agree to it now: ") + p.text : (OWNER + " says no to: ") + p.text + (". Politely decline and say " + OWNER + " will follow up."));
          broadcast({ type: 'call_promise_done', id: c.id, pid: p.pid }); others({ type: 'call_note', id: c.id, text: (m.ok === true ? 'You allowed: ' : 'You said no to: ') + p.text, icon: m.ok === true ? 'check' : 'x' }); res(true); break;
        }
        if (act === 'end' && CALL_CAPS.end !== true) { res(false, 'End call is not set up yet. It needs a daytime test with a real call first.'); break; }
        if (act === 'end') { endLiveCall(c).then(() => { res(true); if (!c.watch) callEnd(c, 'completed', ''); }).catch(e => res(false, 'Could not end the call: ' + e.message)); break; }
        if (act === 'listen' || act === 'transfer' || act === 'transfer_cancel') { res(false, (act === 'listen' ? 'Listen in' : 'Take over') + ' is not set up yet. It needs a daytime test with a real call first.'); break; }
        res(false, 'Unknown call action.'); break;
      }
      case 'calls_pending': try { callReplay(ws); } catch (_) { /* screen only */ } send(ws, { type: 'calls_pending', calls: [...pendingCalls.values()].map(p => ({ id: p.id, kind: p.kind || 'call', who: p.who, to: p.to, reason: p.reason })) }); break;
      case 'call_approve': { // only from the owner's signed-in app: the agent cannot send this
        const p = pendingCalls.get(String(m.id || '')); if (!p) { send(ws, { type: 'call_done', id: String(m.id || ''), text: 'That call request has expired.' }); break; }
        pendingCalls.delete(p.id);
        if (m.ok !== true && p.kind !== 'advice') { broadcast({ type: 'call_done', id: p.id, text: `${p.kind === 'text' ? 'Text' : 'Call'} to ${p.who} cancelled.` }); break; }
        if (p.kind === 'advice') { decideAdvice(p, m.ok === true).catch(() => {}); break; }
        if (p.kind === 'text') { sendSms(p.to, p.reason).then(() => { remember('jarvis', `Texted ${p.who}: ${p.reason}`, 'text · ' + clock()); broadcast({ type: 'call_done', id: p.id, text: `Texted ${p.who}.` }); }).catch(e => broadcast({ type: 'call_done', id: p.id, text: 'The text did not send: ' + e.message })); break; }
        placeCall(p.to, { callee: p.who, is_owner: 'no', reason: p.reason, details: p.details, opening: ("Hi, this is Jarvis, calling for " + OWNER + ".") })
          .then(() => { remember('jarvis', `Calling ${p.who} about: ${p.reason}`, 'phone call · ' + clock()); broadcast({ type: 'call_done', id: p.id, text: `Calling ${p.who} now.` }); })
          .catch(e => { sfxHome('error', 'call failed'); broadcast({ type: 'call_done', id: p.id, text: 'The call did not go through: ' + e.message }); });
        break;
      }
      case 'ask_hook': send(ws, { type: 'ask_hook', url: `${PUBLIC_URL}/api/ask?key=${encodeURIComponent(ASK_KEY)}&voice=1` }); break;
      case 'presence_hook': {
        const base = `${PUBLIC_URL}/api/presence?key=${encodeURIComponent(HOOK_KEY)}&state=`;
        send(ws, { type: 'presence_hook', home: base + 'home', away: base + 'away' }); break;
      }
      case 'new_session':
        if (busy) { send(ws, { type: 'error', message: 'Busy.' }); break; }
        { const old = sessionId(); memoryFlush(old, 'The owner just started a new chat.'); }
        sessionN += 1; try { fs.writeFileSync(SESSION_FILE, String(sessionN)); } catch (_) { /* ignore */ }
        history.length = 0;
        broadcast({ type: 'cleared' });
        broadcast({ type: 'hello', session: sessionId(), models: Object.keys(MODELS), build: BUILD, publicUrl: PUBLIC_URL });
        send(ws, { type: 'info', message: 'Started a new conversation.' });
        break;
      case 'pair_code': {
        const code = newPairCode(), url = `${PUBLIC_URL}/pair?code=${code}`;
        send(ws, { type: 'pair', code, url, svg: await qrSvg(url), minutes: 10 });
        break;
      }
      case 'screen_close': setScreen(null); break;
      case 'leaving': leavingGo(); break; /* Q-A */
      case 'leaving_undo': if (!leavingUndo()) send(ws, { type: 'info', message: 'Too late to undo. Tap Away to turn it off.' }); break;
      case 'screen_full': { const t = setFull(typeof m.on === 'boolean' ? m.on : null, m.test === true ? ctx : null); if (/browser window|Nothing/.test(t)) send(ws, { type: 'info', message: t }); break; }
      case 'sheet_at': noteSheetAt(m, m.test === true ? ctx : null); break;
      case 'sheet_save': // the Save copy button on the spreadsheet screen
        if (!/^[0-9a-f]{6,16}$/.test(String(m.id || ''))) break;
        sheetTool('sheet_save', { book: String(m.id) }, m.test === true ? { test: true, ws, files: [] } : null).then(t => { if (m.test === true) send(ws, { type: 'info', message: t }); }).catch(e => send(ws, { type: 'error', message: e.message }));
        break;
      case 'settings': {
        const patch = {};
        if (typeof m.greet === 'boolean') patch.greet = m.greet;
        if (typeof m.away === 'boolean') patch.away = m.away;
        if (typeof m.briefOnArrival === 'boolean') patch.briefOnArrival = m.briefOnArrival;
        if (typeof m.autoAway === 'boolean') patch.autoAway = m.autoAway;
        if (typeof m.wake === 'boolean') patch.wake = m.wake;
        if (typeof m.wakeQuiet === 'boolean') patch.wakeQuiet = m.wakeQuiet;
        for (const k of ['ownTime', 'lookAround', 'curious', 'goodnight', 'phoneChat', 'seeWhileTalking', 'convo', 'bargeIn', 'ears']) if (typeof m[k] === 'boolean') patch[k] = m[k];
        for (const k of ['quietStart', 'quietEnd']) if (Number.isInteger(m[k]) && m[k] >= 0 && m[k] <= 23) patch[k] = m[k];
        if (typeof m.sfx === 'boolean') patch.sfx = m.sfx;
        if (typeof m.sfxVolume === 'number' && m.sfxVolume >= 0 && m.sfxVolume <= 1) patch.sfxVolume = Math.round(m.sfxVolume * 100) / 100;
        if (typeof m.location === 'string' && m.location.trim().length >= 2) patch.location = m.location.trim().slice(0, 60);
        if (Number(m.greetGapMin) >= 5 && Number(m.greetGapMin) <= 240) patch.greetGapMin = Math.round(Number(m.greetGapMin));
        setSettings(patch); if ('wake' in patch || 'wakeQuiet' in patch || 'quietStart' in patch || 'quietEnd' in patch) updateWake(); break;
      }
      case 'life': send(ws, { type: 'life', ...lifeSnapshot() }); break;
      case 'touch': lastTouchAt = Date.now(); break;
      case 'sfx_claim': broadcast({ type: 'sfx_claim', dev: String(m.dev || '').replace(/[^a-z0-9]/gi, '').slice(0, 16) }); break;
      case 'rest_wake': if (silentWakeRefused(ws, m)) break; lastTouchAt = Date.now(); exitRest('touched the screen'); break;
      case 'proto_answer': { const r = protoAnswer(!!m.yes, !!m.always); if (r) send(ws, { type: 'info', message: r }); break; } /* p237 */
      case 'own_plan': if (m.action === 'cancel') { setSettings({ ownNext: null }); console.log('own time plan cancelled from the app'); lifeChanged(); send(ws, { type: 'info', message: 'Okay, he dropped that plan.' }); }
        else if (m.action === 'now') { send(ws, { type: 'info', message: 'He is starting on it now.' }); if (settings.ownNext) setSettings({ ownNext: { ...settings.ownNext, at: Date.now() - 1 } }); ownTime(true).then(() => lifeChanged()).catch(() => {}); }
        break;
      case 'morning': morningCard().then(o => send(ws, o)).catch(() => {}); break; /* C3 */
      case 'health': send(ws, { type: 'health', rows: healthSnapshot() }); break;
      case 'laptop_listen': if (!wakeL || !wakeL.engine) { send(ws, { type: 'info', message: 'The laptop mic is off (listening is off, I am resting, or it is quiet hours).' }); break; }
        if (busy) { send(ws, { type: 'info', message: 'Jarvis is busy, try again in a moment.' }); break; }
        pendingFollow = null; wakeL.engine.startCapture('remote'); console.log('laptop listen: started from the app'); send(ws, { type: 'info', message: 'Talk now, the laptop is listening.' }); break;
      case 'teach_voice': teachVoice().then(r => send(ws, { type: 'teach_voice', ...r })).catch(e => send(ws, { type: 'teach_voice', error: e.message })); break;
      case 'mic_test': micTest().then(r => send(ws, { type: 'mic_test', ...r })).catch(e => send(ws, { type: 'mic_test', error: e.message })); break;
      case 'life_feedback': if (/^(good|not)$/.test(String(m.verdict)) && typeof m.t === 'string' && typeof m.kind === 'string') { initLog({ kind: 'feedback', of: m.kind.slice(0, 40), of_t: m.t.slice(0, 25), verdict: m.verdict, text: String(m.text || '').slice(0, 160) }); console.log('life feedback: ' + m.verdict + ' on ' + m.kind); send(ws, { type: 'life', ...lifeSnapshot() }); } break;
      case 'cam_snapshot':
        CAM.snapshot().then(b => setScreen({ kind: 'image', url: 'data:image/jpeg;base64,' + b.toString('base64'), title: 'Room camera · ' + clock() }))
          .catch(e => send(ws, { type: 'error', message: e.message }));
        break;
      case 'gesture_test': if (m.test === true && CAM.GESTURE_NAMES.includes(m.name)) CAM.gesture(m.name, { gapMs: 0 }).then(ok => send(ws, { type: 'gesture_result', name: m.name, ok })).catch(e => send(ws, { type: 'gesture_result', name: m.name, ok: false, error: e.message })); break;
      case 'cam_trigger': if (m.test === true && ['greet', 'away', 'visitor', 'checkin'].includes(m.kind)) cameraTurn(m.kind, 45 * 60e3, ws).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'briefing': briefingTurn('manual', ws, { speak: m.speak !== false, playHere: !!m.playHere, voice: m.voice, test: m.test === true }).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'weather': briefingTurn('manual', ws, { speak: m.speak !== false, playHere: !!m.playHere, voice: m.voice, test: m.test === true }, 'weather').catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'push_sub': if (addPushSub(m.sub)) { if (!m.quiet) send(ws, { type: 'info', message: 'Notifications are on for this device.' }); broadcast({ type: 'settings', settings: settingsPublic() }); } else send(ws, { type: 'error', message: 'Could not register this device for notifications.' }); break;
      case 'push_unsub': pushSubs = pushSubs.filter(x => x.endpoint !== m.endpoint); saveSubs(); broadcast({ type: 'settings', settings: settingsPublic() }); break;
      case 'push_test': pushAll({ title: 'Jarvis', body: 'Notifications are working. Camera alerts will show up like this.', tag: 'test', url: '/' }).then(n => send(ws, { type: n ? 'info' : 'error', message: n ? `Test sent to ${n} device(s).` : 'No device received it. Turn notifications on from the installed app first.' })); break;
      case 'reminder_cancel': { const r = cancelReminder(m.id); if (r) send(ws, { type: 'info', message: 'Cancelled: ' + r.text }); break; }
      case 'presence_check': checkPresence().catch(() => {}); break;
      case 'dev_get': broadcastDevice(); break;
      case 'dev_brightness': DEV.setBrightness(m.percent).then(() => broadcastDevice()).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'dev_kbd': try { DEV.setKbd(m.level); broadcastDevice(); } catch (e) { send(ws, { type: 'error', message: e.message }); } break;
      case 'dev_media': mediaCmd(m.action).then(t => send(ws, { type: 'info', message: t, quiet: m.action === 'status' })).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'dev_net': DEV.internetCheck(!!m.speed).then(r => send(ws, { type: 'net', text: netSummary(r), r })).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'dev_lan': knownLan().then(k => DEV.lanDevices(k)).then(l => { learnLan(l); send(ws, { type: 'lan', items: l }); }).catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'cam_live': if (CAM.configured()) setScreen({ kind: 'camera', title: 'Room camera · live' }); break;
      case 'cam_turn': CAM.turn(m.direction, m.amount || 'small').catch(e => send(ws, { type: 'error', message: e.message })); break;
      case 'choose': {
        const it = screen && screen.kind === 'choices' && screen.items[Math.floor(Number(m.index))];
        if (!it) break;
        setScreen({ kind: 'youtube', id: it.id, title: it.title });
        lastPick = `(I tapped option ${Math.floor(Number(m.index)) + 1} on the screen: "${it.title}" by ${it.channel || 'unknown'}; it is now playing.)`;
        remember('me', `Picked: ${it.title}`); broadcast({ type: 'info', message: `Playing: ${it.title}` });
        break;
      }
      case 'screen_open': { // from the phone remote: a URL, or YouTube search words
        const q = String(m.q || '').trim().slice(0, 500); if (!q) break;
        const u = safeUrl(/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(q) ? 'https://' + q : q);
        const out = await showOnScreen(u ? { kind: 'web', url: u } : { kind: 'youtube', query: q });
        send(ws, { type: 'info', message: out });
        break;
      }
      case 'live_size': { // a live window's size on the laptop screen: open its page, or resize it
        liveSubs.add(ws);
        const w = wins.find(x => x.id === String(m.id || '') && x.live && x.kind === 'web'); if (!w) break;
        if (!LIVE.has(w.id)) LIVE.open(w.id, w.url, m.w, m.h).then(() => { w.liveFails = 0; }).catch(e => { console.log('live: ' + e.message); w.liveFails = (w.liveFails || 0) + 1; if (w.liveFails >= 3) { w.live = false; pushWins(); } });
        else LIVE.size(w.id, m.w, m.h).catch(() => {});
        break;
      }
      case 'compose': composeAction(m); break;
      case 'live_input': if (LIVE.has(String(m.id || ''))) LIVE.input(String(m.id), m).catch(() => {}); break;
      case 'win_rect': { // dragged or resized with the mouse: free placement, as fractions of the screen
        const w = wins.find(x => x.id === String(m.id || '')), r = m.rect || {}; if (!w) break;
        const f = v => Math.max(0, Math.min(1, Number(v) || 0)); w.rect = { x: f(r.x), y: f(r.y), w: Math.max(0.12, f(r.w)), h: Math.max(0.12, f(r.h)) };
        w.mode = 'free'; winFocus = w.id; w.z = ++winZ; pushWins(); break;
      }
      case 'win': { const r = winControl({ action: String(m.action || ''), target: '#' + String(m.id || '') }); if (/^(I couldn't|Unknown|No windows)/.test(r)) send(ws, { type: 'info', message: r }); break; }
      case 'win_pick': { // a file or folder tapped inside a folder window
        const w = wins.find(x => x.id === String(m.id || '')), name = String(m.name || '');
        if (!w || w.kind !== 'folder' || !name || /[\/]|^\.\.?$/.test(name)) break;
        const real = winPath(path.join(w.path, name)); if (!real) { send(ws, { type: 'info', message: 'That one stays private.' }); break; }
        if (fs.statSync(real).isDirectory()) { w.path = real; w.title = winRel(real); w.z = ++winZ; winFocus = w.id; pushWins(); break; }
        winOpen({ what: 'file', path: real }, ctx).then(r => { if (!/^Opened/.test(r)) send(ws, { type: 'info', message: r.slice(0, 200) }); }).catch(e => send(ws, { type: 'error', message: e.message }));
        break;
      }
      case 'win_up': { const w = wins.find(x => x.id === String(m.id || '')); if (!w || w.kind !== 'folder') break; const up = path.dirname(w.path), real = winPath(up); if (real && real !== w.path) { w.path = real; w.title = winRel(real); pushWins(); } break; }
      case 'win_nav': { // a search result tapped in a reading view
        const w = wins.find(x => x.id === String(m.id || '')), url = safeUrl(m.url); if (!w || w.kind !== 'web' || !url) break;
        if (ytId(url)) { wins = wins.filter(x => x !== w); winOpen({ what: 'youtube', url }, ctx).catch(() => {}); break; }
        if (w.live && LIVE.has(w.id)) { LIVE.nav(w.id, url).catch(() => {}); w.z = ++winZ; winFocus = w.id; pushWins(); break; }
        w.url = url; w.search = false; w.live = liveCount() < LIVE.max; w.title = String(m.title || new URL(url).hostname.replace(/^www\./, '')).slice(0, 120); w.z = ++winZ; winFocus = w.id; pushWins(); break;
      }
      case 'yt_search': { // the search bar on the HUD's YouTube screen
        const q = String(m.q || '').trim().slice(0, 200); if (!q) break;
        youtubeFind({ query: q, limit: 8 }).then(t => { if (/^No videos/.test(t)) send(ws, { type: 'info', message: 'No videos found for that.' }); }).catch(e => send(ws, { type: 'error', message: e.message }));
        break;
      }
      case 'ytstate': { const on = !!m.playing; if (on !== ytPlay.on) console.log('video: ' + (on ? 'playing on the laptop' : 'paused or stopped')); ytPlay = { on, at: Date.now() }; break; } /* p196 */
      case 'screen_fallback': // the embedded player refused this video: open it on youtube.com instead
        if (screen && screen.kind === 'youtube') { const s = screen; openPulled('https://www.youtube.com/watch?v=' + s.id); setScreen({ kind: 'web', url: 'https://www.youtube.com/watch?v=' + s.id, title: s.title }); }
        break;
      case 'claude_open': { /* R1-06: the Claude pill opens the Jarvis and Claude chat as a window */ const w = wins.find(x => x.kind === 'chat' && x.src === 'claude'); if (w) { if (w.mode === 'min') w.mode = 'small'; winFocus = w.id; w.z = ++winZ; pushWins(); } else winAdd({ kind: 'chat', src: 'claude', title: 'Jarvis and Claude', mode: 'small' }); break; }
      case 'volume': setVolume(m.percent); break;
      default: break;
    }
  });
  // A turn keeps going if the screen that started it disconnects (phone locked): the laptop still answers aloud.
  ws.on('close', () => { if (rec && !busy) setStatus('idle'); rec = null; if (phoneEarWs.delete(ws) && !phoneEarOn()) { console.log('phone earphones mode: off (phone went away)'); broadcast({ type: 'phoneear', on: false }); } });
});

(async () => {
  const t = Date.now();
  await S.init();
  readVolume();
  warmAcks(settings.voice || 'Charon').catch(() => {});
  camEvents.start();
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { camEvents.stop().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 3500).unref(); });
  console.log(`speech models loaded in ${Date.now() - t}ms`);
  server.listen(PORT, HOST, () => console.log(`jarvis-web listening on http://${HOST}:${PORT}`));
})().catch(e => { console.error('startup failed:', e); process.exit(1); });
