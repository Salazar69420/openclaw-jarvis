// Live web windows: Jarvis's own hidden Chromium renders real pages and its frames stream into his windows on the laptop.
// Driven with the Chrome DevTools Protocol over a private pipe (no network port). Starts when a live window opens,
// stops two minutes after the last one closes. Sites keep their own protections; nothing is stripped.
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const EventEmitter = require('events');

const PROFILE = process.env.JARVIS_LIVE_PROFILE || path.join(os.homedir(), '.config', 'jarvis-live-browser');
const KEYS = { Enter: [13, '\r'], Backspace: [8], Tab: [9], Escape: [27], ArrowDown: [40], ArrowUp: [38], ArrowLeft: [37], ArrowRight: [39], PageDown: [34], PageUp: [33], Home: [36], End: [35], Delete: [46], ' ': [32, ' '] };
// numbers everything on screen that can be clicked or typed into (like browser-use / Vimium hints), returns the list
const HINTS_JS = `(() => {
  const show = __SHOW__; document.getElementById('__jv_hints')?.remove();
  const sel = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=searchbox],[onclick],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
  const W = innerWidth, H = innerHeight, seen = new Set(), out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6 || r.bottom < 0 || r.right < 0 || r.top > H || r.left > W) continue;
    const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity < 0.1) continue;
    const cx = Math.round(Math.min(W - 2, Math.max(2, r.left + r.width / 2))), cy = Math.round(Math.min(H - 2, Math.max(2, r.top + Math.min(r.height / 2, 20))));
    const top = document.elementFromPoint(cx, cy); if (top && top !== el && !el.contains(top) && !top.contains(el)) continue;
    const key = cx + ',' + cy; if (seen.has(key)) continue; seen.add(key);
    const tag = el.tagName.toLowerCase(), role = el.getAttribute('role') || '';
    const kind = tag === 'a' ? 'link' : tag === 'input' ? ((el.type || 'text') === 'text' || el.type === 'search' || el.type === 'email' ? 'box' : el.type) : tag === 'textarea' ? 'box' : tag === 'select' ? 'list' : role || 'button';
    let text = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.value || el.title || (el.querySelector('img') && el.querySelector('img').alt) || '').replace(/\\s+/g, ' ').trim().slice(0, 70);
    if (!text && tag === 'a') { try { const h = new URL(el.href, location.href); text = (h.host === location.host ? h.pathname.replace(/\\/$/, '').split('/').pop() : h.host.replace(/^www\\./, '')) || 'home'; } catch (e) { text = 'link'; } }
    if (!text) text = '(icon)';
    out.push({ i: out.length + 1, kind, text, x: cx, y: cy, left: Math.round(r.left), top: Math.round(r.top) });
    if (out.length >= 90) break;
  }
  if (show) {
    const box = document.createElement('div'); box.id = '__jv_hints'; box.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    for (const e of out) { const s = document.createElement('span'); s.textContent = e.i; s.style.cssText = 'position:fixed;left:' + Math.max(0, e.left - 6) + 'px;top:' + Math.max(0, e.top - 13) + 'px;background:#c9f07a;color:#10140a;font:700 12px/16px system-ui,sans-serif;padding:0 5px;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,.45)'; box.appendChild(s); }
    document.documentElement.appendChild(box);
  }
  return out.map(({ left, top, ...e }) => e);
})()`;
const PAGE_SCRIPT ="(function(){try{window.open=function(u){if(u){location.href=u}return window};document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[target]');if(a&&a.target!=='_self')a.target='_self'},true)}catch(e){}})();";

class Live extends EventEmitter {
  constructor() { super(); this.proc = null; this.ready = null; this.seq = 0; this.wait = new Map(); this.buf = Buffer.alloc(0); this.tabs = new Map(); this.idleT = null; this.max = 3; }
  running() { return !!this.proc; }
  start() {
    if (this.proc) return this.ready;
    clearTimeout(this.idleT);
    const args = ['--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + PROFILE, '--no-first-run', '--no-default-browser-check', '--password-store=basic',
      '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-features=Translate,MediaRouter',
      '--disable-background-networking', '--renderer-process-limit=4', '--window-size=1280,800', 'about:blank'];
    const p = spawn('chromium', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.proc = p; this.buf = Buffer.alloc(0);
    p.stdio[4].on('data', d => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      let i; while ((i = this.buf.indexOf(0)) >= 0) { const s = this.buf.subarray(0, i).toString('utf8'); this.buf = this.buf.subarray(i + 1); this.onMsg(s); }
    });
    p.stdio[3].on('error', () => { /* browser gone */ });
    p.on('error', e => console.log('live: could not start the browser: ' + e.message));
    p.on('exit', code => {
      if (this.proc !== p) return;
      this.proc = null; this.ready = null;
      for (const [, w] of this.wait) { clearTimeout(w.t); w.rej(new Error('browser closed')); } this.wait.clear();
      const ids = [...this.tabs.keys()]; this.tabs.clear();
      console.log(`live: browser stopped (${code})`); this.emit('gone', ids);
    });
    console.log('live: browser started');
    this.ready = this.send('Target.setDiscoverTargets', { discover: true }).then(() => true);
    return this.ready;
  }
  send(method, params, sessionId) {
    if (!this.proc) return Promise.reject(new Error('browser not running'));
    const id = ++this.seq, msg = JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) });
    return new Promise((res, rej) => {
      this.wait.set(id, { res, rej, t: setTimeout(() => { this.wait.delete(id); rej(new Error(method + ' timed out')); }, 20000) });
      try { this.proc.stdio[3].write(msg + '\0'); } catch (e) { this.wait.delete(id); rej(e); }
    });
  }
  tabBy(sessionId) { for (const t of this.tabs.values()) if (t.sessionId === sessionId) return t; return null; }
  onMsg(s) {
    let m; try { m = JSON.parse(s); } catch (_) { return; }
    if (m.id) { const w = this.wait.get(m.id); if (w) { this.wait.delete(m.id); clearTimeout(w.t); if (m.error) w.rej(new Error(m.error.message)); else w.res(m.result || {}); } return; }
    if (m.method === 'Page.screencastFrame') {
      const t = this.tabBy(m.sessionId);
      this.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, m.sessionId).catch(() => {});
      if (t) { t.last = m.params.data; t.frames = (t.frames || 0) + 1; this.emit('frame', t.winId, m.params.data); }
      return;
    }
    if (m.method === 'Target.targetInfoChanged') {
      const ti = m.params.targetInfo; for (const t of this.tabs.values()) if (t.targetId === ti.targetId && (t.url !== ti.url || t.title !== ti.title)) { t.url = ti.url; t.title = ti.title; this.emit('info', t.winId, ti.url, ti.title); }
      return;
    }
    if (m.method === 'Target.targetCreated') { // a page that tried to open a new window: show it in the window it came from
      const ti = m.params.targetInfo; if (ti.type !== 'page' || !ti.openerId) return;
      const from = [...this.tabs.values()].find(t => t.targetId === ti.openerId); if (!from) return;
      setTimeout(async () => {
        try { const all = await this.send('Target.getTargets'); const now = (all.targetInfos || []).find(x => x.targetId === ti.targetId); const u = now && now.url;
          await this.send('Target.closeTarget', { targetId: ti.targetId }); if (/^https?:/.test(u || '')) await this.send('Page.navigate', { url: u }, from.sessionId); } catch (_) { /* gone */ }
      }, 1200);
    }
  }
  has(winId) { return this.tabs.has(winId); }
  open(winId, url, w, h) { // one open per window at a time (the screen can report its size twice in a row)
    this.opening = this.opening || new Map();
    if (this.opening.has(winId)) return this.opening.get(winId);
    const p = this._open(winId, url, w, h).finally(() => this.opening.delete(winId));
    this.opening.set(winId, p); return p;
  }
  async _open(winId, url, w, h) {
    if (this.tabs.has(winId)) return this.tabs.get(winId);
    if (this.tabs.size >= this.max) throw new Error('too many live pages');
    await this.start(); clearTimeout(this.idleT);
    const t = { winId, url, title: '', w: 0, h: 0, casting: false, paused: false };
    this.tabs.set(winId, t);
    try {
      const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' }); t.targetId = targetId;
      const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }); t.sessionId = sessionId;
      await this.send('Page.enable', {}, sessionId);
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT }, sessionId);
      await this.size(winId, w, h);
      await this.send('Page.navigate', { url }, sessionId);
      console.log(`live: opened ${new URL(url).hostname} at ${t.w}x${t.h}`);
      return t;
    } catch (e) { this.tabs.delete(winId); if (t.targetId) this.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); throw e; }
  }
  async size(winId, w, h) {
    const t = this.tabs.get(winId); if (!t || !t.sessionId) return;
    w = Math.max(320, Math.min(2560, Math.round(w || 1280))); h = Math.max(200, Math.min(1600, Math.round(h || 800)));
    if (w === t.w && h === t.h && t.casting) return;
    t.w = w; t.h = h;
    await this.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, t.sessionId);
    if (!t.paused) await this.cast(t);
  }
  cast(t) { // restarts are queued per page so two never overlap
    t.castQ = (t.castQ || Promise.resolve()).then(async () => {
      if (t.paused || !this.tabs.has(t.winId)) return;
      if (t.casting) { await this.send('Page.stopScreencast', {}, t.sessionId).catch(() => {}); t.casting = false; }
      await this.send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: t.w, maxHeight: t.h, everyNthFrame: 1 }, t.sessionId).catch(e => { if (!/already active/i.test(e.message)) throw e; });
      t.casting = true;
    });
    return t.castQ;
  }
  async pause(winId, on) { // hidden windows stop streaming
    const t = this.tabs.get(winId); if (!t || !t.sessionId || t.paused === on) return; t.paused = on;
    if (on) { t.castQ = (t.castQ || Promise.resolve()).then(async () => { await this.send('Page.stopScreencast', {}, t.sessionId).catch(() => {}); t.casting = false; }); await t.castQ; } else await this.cast(t).catch(() => {});
  }
  // ---- browser-use style: number what can be clicked or typed into, then act on it by number or by its words ----
  async look(winId, show) {
    const t = this.tabs.get(winId); if (!t || !t.sessionId) return [];
    const r = await this.send('Runtime.evaluate', { expression: HINTS_JS.replace('__SHOW__', show ? 'true' : 'false'), returnByValue: true }, t.sessionId);
    t.els = (r.result && r.result.value) || []; t.elsAt = Date.now(); return t.els;
  }
  async hide(winId) { const t = this.tabs.get(winId); if (t && t.sessionId) await this.send('Runtime.evaluate', { expression: 'document.getElementById("__jv_hints")?.remove()' }, t.sessionId).catch(() => {}); }
  async act(winId, a) { // a: { number | words, text, enter }
    const t = this.tabs.get(winId); if (!t) return 'That window is not a live page.';
    if (!t.els || Date.now() - (t.elsAt || 0) > 60e3 || a.words) await this.look(winId, false);
    let el = null;
    if (a.number) el = (t.els || []).find(e => e.i === Number(a.number));
    else if (a.words) { const w = String(a.words).toLowerCase().trim(); const sc = e => { const x = (e.text || '').toLowerCase(); return x === w ? 3 : x.startsWith(w) ? 2 : x.includes(w) ? 1 : 0; }; el = (t.els || []).map(e => [e, sc(e)]).filter(p => p[1]).sort((p, q) => q[1] - p[1] || p[0].y - q[0].y).map(p => p[0])[0] || null; }
    if (!el) return a.number ? `There is no number ${a.number} on the page. Say show numbers to see them.` : `I could not find "${a.words}" on the page.`;
    await this.input(winId, { kind: 'click', x: el.x, y: el.y });
    if (a.text) { await new Promise(r => setTimeout(r, 150)); await this.input(winId, { kind: 'text', text: String(a.text) }); }
    if (a.enter) await this.input(winId, { kind: 'key', key: 'Enter' });
    await this.hide(winId);
    return `Clicked ${el.i}: ${el.kind}${el.text ? ' "' + el.text + '"' : ''}${a.text ? ', typed it' : ''}${a.enter ? ' and pressed enter' : ''}.`;
  }
  async input(winId, ev) {
    const t = this.tabs.get(winId); if (!t || !t.sessionId) return; const s = t.sessionId;
    const x = Math.max(0, Math.min(t.w, Number(ev.x) || 0)), y = Math.max(0, Math.min(t.h, Number(ev.y) || 0));
    if (ev.kind === 'click') {
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, s);
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, s);
    } else if (ev.kind === 'move') await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
    else if (ev.kind === 'wheel') await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x || t.w / 2, y: y || t.h / 2, deltaX: Number(ev.dx) || 0, deltaY: Number(ev.dy) || 0 }, s);
    else if (ev.kind === 'text') { const tx = String(ev.text || '').slice(0, 2000); if (tx) await this.send('Input.insertText', { text: tx }, s); }
    else if (ev.kind === 'key') {
      const k = KEYS[ev.key]; if (!k) return;
      const base = { key: ev.key, code: ev.key === ' ' ? 'Space' : ev.key, windowsVirtualKeyCode: k[0], nativeVirtualKeyCode: k[0] };
      await this.send('Input.dispatchKeyEvent', { type: k[1] ? 'keyDown' : 'rawKeyDown', ...base, ...(k[1] ? { text: k[1], unmodifiedText: k[1] } : {}) }, s);
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s);
    }
  }
  async scroll(winId, dir) { const t = this.tabs.get(winId); if (t) await this.input(winId, { kind: 'wheel', x: t.w / 2, y: t.h / 2, dy: dir * Math.round(t.h * 0.8) }); }
  async nav(winId, what) {
    const t = this.tabs.get(winId); if (!t || !t.sessionId) return;
    if (what === 'reload') return this.send('Page.reload', {}, t.sessionId);
    if (what === 'back' || what === 'forward') return this.send('Runtime.evaluate', { expression: what === 'back' ? 'history.back()' : 'history.forward()' }, t.sessionId);
    if (what === 'top') return this.send('Runtime.evaluate', { expression: 'window.scrollTo({top:0,behavior:"smooth"})' }, t.sessionId);
    if (/^https?:\/\//.test(what)) return this.send('Page.navigate', { url: what }, t.sessionId);
  }
  async text(winId) {
    const t = this.tabs.get(winId); if (!t || !t.sessionId) return '';
    const r = await this.send('Runtime.evaluate', { expression: 'document.title + "\\n" + location.href + "\\n\\n" + (document.body ? document.body.innerText : "")', returnByValue: true }, t.sessionId);
    return String((r.result && r.result.value) || '');
  }
  async close(winId) {
    const t = this.tabs.get(winId); if (!t) return; this.tabs.delete(winId);
    if (t.targetId) await this.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    if (!this.tabs.size) { clearTimeout(this.idleT); this.idleT = setTimeout(() => { if (!this.tabs.size && this.proc) { console.log('live: no live pages, stopping the browser'); try { this.proc.kill('SIGTERM'); } catch (_) { /* gone */ } } }, 120e3); this.idleT.unref && this.idleT.unref(); }
  }
}
module.exports = new Live();
