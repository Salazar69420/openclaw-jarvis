'use strict';
// "Hey Jarvis" wake word, fully local: PipeWire mic (pw-record) -> sherpa-onnx keyword spotter (zipformer gigaspeech 3.3M, int8)
// -> after the phrase, collect the request until the speaker pauses -> emit 'utterance' with 16 kHz float samples.
// Nothing is recorded to disk; audio before the wake phrase is discarded continuously.
const fs = require('fs'), path = require('path'), { spawn } = require('child_process'), EventEmitter = require('events');
const sherpa = require('sherpa-onnx-node');
const { encoder } = require('./spm.js');
const { ClapDetector } = require('./clap.js');

const DIR = path.join(__dirname, 'models', 'kws-gigaspeech');
const RATE = 16000;
const PHRASES = ['HEY JARVIS', 'OK JARVIS', 'OKAY JARVIS'];
// openWakeWord (github.com/dscripka/openWakeWord) in its own small Python process: trained on many voices and accents
const OWW_PY = path.join(process.env.HOME || '', 'jarvis-lab', 'oww', 'bin', 'python'), OWW_SIDE = path.join(__dirname, 'oww_sidecar.py');
const owwAvailable = () => fs.existsSync(OWW_PY) && fs.existsSync(OWW_SIDE);

function available() { return fs.existsSync(path.join(DIR, 'tokens.txt')); }

function makeSpotter(o) {
  o = o || {};
  const enc = encoder(path.join(DIR, 'bpe.model'));
  const kw = path.join(__dirname, 'cache', 'wake-keywords.txt');
  fs.mkdirSync(path.dirname(kw), { recursive: true });
  const boost = o.boost != null ? o.boost : 1.5, thr = o.threshold != null ? o.threshold : 0.25;
  fs.writeFileSync(kw, PHRASES.map(p => `${enc(p).join(' ')} :${boost} #${thr} @${p.replace(/ /g, '_')}`).join('\n') + '\n');
  const f = n => path.join(DIR, `${n}-epoch-12-avg-2-chunk-16-left-64.int8.onnx`);
  return new sherpa.KeywordSpotter({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: { transducer: { encoder: f('encoder'), decoder: f('decoder'), joiner: f('joiner') }, tokens: path.join(DIR, 'tokens.txt'), numThreads: 1, provider: 'cpu', debug: 0 },
    keywordsFile: kw, keywordsScore: 1.0, keywordsThreshold: thr, maxActivePaths: 4, numTrailingBlanks: 1,
  });
}

// Keeps ~1.3 s before the hit so Whisper hears the whole "Hey Jarvis" (then stripped) and nothing of the request is clipped.
// Feeds audio chunks; returns the keyword ('' if none). After a hit it collects the request with an adaptive energy endpoint.
class WakeEngine extends EventEmitter {
  constructor(o) {
    super(); this.o = o || {}; this.kws = this.o.noName ? null : makeSpotter(this.o); this.stream = this.kws ? this.kws.createStream() : null; // noName: claps only, no "Hey Jarvis"
    this.ring = []; this.ringN = 0; this.cap = null; this.floor = 0.004; this.hits = 0;
  }
  feed(f) { // f: Float32Array at 16 kHz
    const g = this.o.gain || 1; let fk = f; if (g !== 1) { fk = new Float32Array(f.length); for (let i = 0; i < f.length; i++) fk[i] = Math.tanh(f[i] * g); } // quiet laptop mic: detection and timing hear a soft-limited boost, the request audio stays untouched
    if (this.cap) return this.capture(f, fk);
    let sum = 0; for (let i = 0; i < fk.length; i++) sum += fk[i] * fk[i];
    const rms = Math.sqrt(sum / Math.max(1, f.length)); this.floor = this.floor * 0.97 + Math.min(rms, 0.05) * 0.03;
    this.ring.push(f); this.ringN += f.length; while (this.ringN - this.ring[0].length > RATE * 1.3) this.ringN -= this.ring.shift().length;
    let hit = '';
    if (this.kws) this.stream.acceptWaveform({ samples: fk, sampleRate: RATE });
    while (this.kws && this.kws.isReady(this.stream)) { this.kws.decode(this.stream); const r = this.kws.getResult(this.stream); if (r && r.keyword) { hit = r.keyword; this.kws.reset(this.stream); } }
    if (hit && !this.o.spotOnly) { this.hits++; this.startCapture(hit); }
    return hit;
  }
  startCapture(keyword, opts) {
    const pre = this.ring.slice(); this.ring = []; this.ringN = 0;
    this.cap = { keyword, waitMs: opts && opts.waitMs, chunks: pre, n: pre.reduce((a, b) => a + b.length, 0), t: 0, voiced: 0, speech: false, lastVoice: 0, floor: Math.max(0.003, this.floor) };
    this.emit('wake', keyword);
  }
  capture(f, fe) {
    fe = fe || f; const c = this.cap; let sum = 0; for (let i = 0; i < fe.length; i++) sum += fe[i] * fe[i];
    const rms = Math.sqrt(sum / Math.max(1, fe.length)), ms = f.length / RATE * 1000;
    c.chunks.push(f); c.n += f.length; c.t += ms;
    const thr = Math.max(0.008, c.floor * 3);
    if (rms > thr) { c.voiced += ms; c.lastVoice = c.t; if (c.voiced > 160) c.speech = true; if (!c.told && c.voiced > 330) { c.told = true; this.emit('speech', c.keyword); } } // p181: he is really talking else if (!c.speech) c.floor = c.floor * 0.95 + Math.min(rms, 0.05) * 0.05;
    const hang = this.o.hangMs || (c.voiced < 1800 ? 2000 : 1400); // room to think: short starts like "so, um" get longer
    let done = '';
    if (c.speech && c.t - c.lastVoice > hang) done = 'end';
    else if (!c.speech && c.t > (c.waitMs || this.o.waitMs || (c.keyword === 'follow-up' ? 15000 : 8000))) done = 'silence';
    else if (c.t > (c.speech ? 45000 : 60000)) done = 'max';
    if (!done) return '';
    this.cap = null; this.stream = this.kws ? this.kws.createStream() : null; this.floor = c.floor;
    if (done === 'silence') { this.emit('nothing', c.keyword); return ''; }
    const out = new Float32Array(c.n); let p = 0; for (const ch of c.chunks) { out.set(ch, p); p += ch.length; }
    this.emit('utterance', out, c.keyword, done);
    return '';
  }
  cancel() { this.cap = null; this.stream = this.kws ? this.kws.createStream() : null; }
}

// Live microphone; start()/stop() spawn and kill pw-record so the mic is only open while the feature is on.
class WakeListener extends EventEmitter {
  constructor(o) { super(); this.o = o || {}; this.proc = null; this.engine = null; this.paused = false; this.restarts = 0; this.on('error', () => {});
    this.clapRing = []; this.clapRingN = 0; // the last ~2.5 s of mic audio, for the second-stage clap check
    if (this.o.clap) { this.claps = new ClapDetector({ debug: true }); this.claps.on(this.o.clap === 'single' ? 'clap' : 'double', e => this.onClap(e)); this.claps.on('cand', c => this.emit('clapcand', c)); } } // p152: candidates for the clap test
  onClap(e) { // a double clap (or a single one, if chosen) does what Hey Jarvis does: wakes him, or cuts him off while he talks
    if ((this.paused && !this.clapThrough) || !this.engine || (this.engine.cap && this.engine.cap.keyword !== 'open') || Date.now() - (this.lastOww || 0) < 1500) return; // p160: a clap counts while he is busy too
    let v = { ok: true, why: '' };
    if (typeof this.o.clapCheck === 'function') { // a sound model confirms it really was a clap (not music, TV, a game or speech)
      const w = new Float32Array(this.clapRingN); let p = 0; for (const c of this.clapRing) { w.set(c, p); p += c.length; }
      try { v = this.o.clapCheck(w.subarray(Math.max(0, w.length - 32000))) || v; } catch (_) { v = { ok: true, why: 'check failed' }; }
      if (this.speaking) { // p222: also while Jarvis talks (his own voice and the music were cutting him off, 12 times on 2026-11-26); then it must clearly be a clap
        if (!(typeof v.clap === 'number' ? v.clap >= 0.3 : v.ok)) { this.emit('clap', 'double clap ignored while Jarvis talks (not clearly a clap): ' + v.why); return; }
      } else if (!v.ok) { this.emit('clap', 'double clap ignored, it sounded like: ' + v.why); return; }
      if (this.paused && typeof v.clap === 'number' && v.clap < 0.2) { this.emit('clap', 'double clap ignored while he thinks (not clearly a clap): ' + v.why); return; } // p176: typing cancelled a turn
    }
    this.lastOww = Date.now(); this.emit('clap', `${this.o.clap === 'single' ? 'clap' : 'double clap'}${e.gap ? ' (' + e.gap + ' ms apart)' : ''}${this.speaking ? ', while Jarvis talks' : ''}${v.why ? ' [' + v.why + ']' : ''}`);
    this.engine.startCapture('CLAP');
  }
  get running() { return !!this.proc; }
  start() {
    if (this.proc) return;
    if (!this.engine) {
      this.engine = new WakeEngine(this.o);
      for (const ev of ['wake', 'utterance', 'nothing', 'speech']) this.engine.on(ev, (...a) => this.emit(ev, ...a));
    }
    const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
    const p = spawn('pw-record', ['--raw', '--format', 's16', '--rate', String(RATE), '--channels', '1', '-'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p; let left = Buffer.alloc(0), err = '';
    if (!this.o.noName) this.startOww(); // the openWakeWord "Hey Jarvis" sidecars, only when the name is wanted
    p.stdout.on('data', d => {
      if (this.paused && !(this.clapThrough && this.claps)) { left = Buffer.alloc(0); return; }
      const b = left.length ? Buffer.concat([left, d]) : d; const n = b.length >> 1; left = b.subarray(n * 2);
      const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = b.readInt16LE(i * 2) / 32768;
      if (this.paused) { try { this.claps.feed(f); } catch (_) { /* skip */ } this.clapRing.push(f); this.clapRingN += f.length; while (this.clapRingN - this.clapRing[0].length > 40000) this.clapRingN -= this.clapRing.shift().length; return; } // p160: Jarvis is busy: listen only for a clap to stop him
      try { this.emit('frames', f); } catch (_) { /* a listener failed */ }
      if (this.claps) { this.claps.speaking = !!this.speaking; try { this.claps.feed(f); } catch (_) { /* skip */ } this.clapRing.push(f); this.clapRingN += f.length; while (this.clapRingN - this.clapRing[0].length > 40000) this.clapRingN -= this.clapRing.shift().length; }
      try { this.engine.feed(f); } catch (e) { this.emit('error', e); }
      if (this.oww && this.oww.stdin.writable) { const whole = b.subarray(0, n * 2); this.owwBuf = this.owwBuf && this.owwBuf.length ? Buffer.concat([this.owwBuf, whole]) : Buffer.from(whole); if (this.owwBuf.length >= 2560) { const k = this.owwBuf.length - (this.owwBuf.length % 2560); try { this.oww.stdin.write(this.owwBuf.subarray(0, k)); } catch (_) { /* restarting */ } this.owwBuf = this.owwBuf.subarray(k); } }
    });
    p.stderr.on('data', d => { err = (err + d).slice(-300); });
    p.on('close', code => {
      const was = this.proc === p; this.proc = null;
      if (was && !this.stopping) { // unexpected exit: retry with backoff
        this.emit('error', new Error(`pw-record exited (${code}) ${err.trim()}`));
        const wait = Math.min(60000, 2000 * 2 ** Math.min(5, this.restarts++));
        this.retry = setTimeout(() => { if (!this.stopping) this.start(); }, wait); if (this.retry.unref) this.retry.unref();
      }
      this.stopping = false;
    });
    p.on('error', e => this.emit('error', e));
    setTimeout(() => { if (this.proc === p) this.restarts = 0; }, 30000).unref();
  }
  startOww() {
    if (this.oww || this.o.oww === false || !owwAvailable()) return;
    const q = spawn(OWW_PY, ['-I', OWW_SIDE, '0.25'], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.oww = q; this.owwBuf = Buffer.alloc(0);
    q.stdin.on('error', () => { /* sidecar gone */ });
    this.owwLines(q, 'mic');
    if (this.o.owwAec) this.startOwwAec();
    q.on('close', code => { if (this.oww !== q) return; this.oww = null; if (this.proc && !this.stopping) { this.emit('oww', 'exited ' + code); this.owwRetry = setTimeout(() => this.startOww(), 5000); if (this.owwRetry.unref) this.owwRetry.unref(); } });
    q.on('error', () => {});
  }
  owwLines(q, src) { // HIT lines from a sidecar: wake (or interrupt) when the score clears the bar for the moment
    let out = '';
    q.stdout.on('data', d => {
      out += d; let i; while ((i = out.indexOf('\n')) >= 0) { const line = out.slice(0, i).trim(); out = out.slice(i + 1);
        if (line === 'READY') { this.emit('oww', 'ready (' + src + ')'); continue; }
        const m = /^HIT ([\d.]+)/.exec(line); if (!m) continue;
        const sc = Number(m[1]), need = this.speaking ? (this.o.owwSpeaking || 0.3) : (this.o.owwThreshold || 0.5);
        if (sc < need) continue;
        if (this.paused || !this.engine || (this.engine.cap && this.engine.cap.keyword !== 'open') || Date.now() - (this.lastOww || 0) < 1500) continue;
        this.lastOww = Date.now(); this.emit('oww', `hit ${m[1]} (${src}${this.speaking ? ', while Jarvis talks' : ''})`);
        this.engine.startCapture('HEY_JARVIS'); }
    });
  }
  startOwwAec() { // the laptop mic with Jarvis's own voice cancelled out: hears the owner over Jarvis
    if (this.owwAec) return;
    const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
    const rec = spawn('pw-record', ['--target', this.o.owwAec, '--raw', '--format', 's16', '--rate', String(RATE), '--channels', '1', '-'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const q = spawn(OWW_PY, ['-I', OWW_SIDE, '0.25'], { stdio: ['pipe', 'pipe', 'ignore'] });
    q.stdin.on('error', () => {}); rec.stdout.pipe(q.stdin); this.owwAec = { rec, q }; this.owwLines(q, 'echo-cancelled mic');
    const down = () => { if (!this.owwAec || this.owwAec.q !== q) return; try { rec.kill('SIGTERM'); } catch (_) {} try { q.kill('SIGTERM'); } catch (_) {} this.owwAec = null; if (this.proc && !this.stopping) { this.owwAecRetry = setTimeout(() => this.startOwwAec(), 10000); if (this.owwAecRetry.unref) this.owwAecRetry.unref(); } };
    rec.on('close', down); q.on('close', down); rec.on('error', () => {}); q.on('error', () => {});
  }
  stopOww() { clearTimeout(this.owwRetry); clearTimeout(this.owwAecRetry); const q = this.oww; this.oww = null; if (q) { try { q.kill('SIGTERM'); } catch (_) { /* gone */ } } const a = this.owwAec; this.owwAec = null; if (a) { try { a.rec.kill('SIGTERM'); } catch (_) {} try { a.q.kill('SIGTERM'); } catch (_) {} } }
  stop() { this.stopOww(); clearTimeout(this.retry); if (!this.proc) return; this.stopping = true; try { this.proc.kill('SIGTERM'); } catch (_) { /* gone */ } this.proc = null; if (this.engine) this.engine.cancel(); }
  pause(on) { this.paused = !!on; if (on && this.engine) { this.engine.cancel(); this.engine.ring = []; this.engine.ringN = 0; } } // p160: a clap while paused starts a clean capture (no audio from before the pause)
}

// Offline check on a 16 kHz mono wav (tests and tuning): returns { keyword, atSec, utteranceSec, end }
function testWave(file, o) {
  const w = sherpa.readWave(file);
  let samples = w.samples;
  if (w.sampleRate !== RATE) { const rs = new sherpa.LinearResampler(w.sampleRate, RATE); samples = rs.flush(w.samples); }
  const e = new WakeEngine(o); const res = { keyword: '', atSec: null, utteranceSec: null, end: '', samples: null };
  e.on('wake', k => { res.keyword = k; });
  e.on('utterance', (u, k, why) => { res.utteranceSec = +(u.length / RATE).toFixed(2); res.end = why; res.samples = u; });
  e.on('nothing', () => { res.end = 'silence'; });
  const step = 1600; let fed = 0;
  for (let i = 0; i < samples.length; i += step) { const ch = samples.subarray(i, i + step); const k = e.feed(Float32Array.from(ch)); fed += ch.length; if (k && res.atSec == null) res.atSec = +(fed / RATE).toFixed(2); }
  const pad = new Float32Array(step); for (let i = 0; i < 30 && e.cap; i++) e.feed(pad); // 3 s of silence so the endpoint can close
  return res;
}

module.exports = { available, WakeEngine, WakeListener, testWave, PHRASES, RATE };
