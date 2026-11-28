// clap.js: hand-clap detector on 16 kHz mono float frames. Pure signal processing, no model, almost no CPU.
// A clap is a sudden, bright, very short burst: the level jumps well above the last ~40 ms, the sound is full of highs
// (unlike a desk thump, a door or a voice), and it dies away within ~60 ms (unlike a word, where a vowel follows).
// 'clap' fires for every clap; 'double' for exactly two claps 0.12 to 0.75 s apart with no third right after
// (so applause, music beats and typing bursts do not count).
'use strict';
const EventEmitter = require('events');
const BLOCK = 160; // 10 ms at 16 kHz

class ClapDetector extends EventEmitter {
  constructor(o) {
    super();
    this.o = Object.assign({ jumpDb: 11, minPeak: 0.045, /* p212: his claps from further away peaked at 0.05 to 0.08; the sound model second stage (p210) now rejects typing, doors and snaps */ minBright: 0.6, decayDb: 4.5, /* p172: a touch more sensitive (was 14, 0.1, 5) */ gapMin: 120, gapMax: 750, settle: 450, debug: false }, o || {});
    this.buf = new Float32Array(BLOCK); this.bn = 0; this.prev = 0; this.t = 0;
    this.hist = []; this.cand = null; this.first = null; this.second = null; this.quietUntil = 0;
  }
  reset() { this.cand = null; this.first = null; this.second = null; this.hist = []; }
  feed(f) { for (let i = 0; i < f.length; i++) { this.buf[this.bn++] = f[i]; if (this.bn === BLOCK) { this.block(this.buf); this.bn = 0; } } }
  block(b) {
    let e = 0, d = 0, pk = 0, prev = this.prev;
    for (let i = 0; i < BLOCK; i++) { const x = b[i]; e += x * x; const dx = x - prev; d += dx * dx; prev = x; const a = x < 0 ? -x : x; if (a > pk) pk = a; }
    this.prev = prev; this.t += 10;
    const rms = Math.sqrt(e / BLOCK), db = 20 * Math.log10(rms + 1e-7), bright = Math.sqrt(d / BLOCK) / (rms + 1e-7);
    const h = this.hist; h.push(db); if (h.length > 12) h.shift();
    if (this.cand) { // follow a possible clap for 100 ms to see whether it dies away
      const c = this.cand; c.after.push(db);
      if (c.after.length <= 2) { if (db > c.db) c.db = db; if (pk > c.pk) c.pk = pk; if (bright > c.bright && db > c.db - 6) c.bright = bright; }
      if (c.after.length >= 10) { this.cand = null; this.judge(c); }
    } else if (h.length >= 7 && this.t >= this.quietUntil) {
      const pre = Math.max(h[h.length - 4], h[h.length - 5], h[h.length - 6]); // 30 to 50 ms before
      if (db - pre >= this.o.jumpDb - 6 && pk >= this.o.minPeak * 0.5) this.cand = { t: this.t, db, pre, pk, bright, after: [] };
    }
    if (this.second && this.t - this.second.t > this.o.settle) { const a = this.first, s = this.second; this.first = this.second = null; this.emit('double', { t: s.t, gap: s.t - a.t, a, b: s }); }
    if (this.first && !this.second && this.t - this.first.t > this.o.gapMax) this.first = null;
  }
  judge(c) {
    const late = c.after.slice(5, 10).reduce((a, b) => a + b, 0) / 5, jump = c.db - c.pre, decay = c.db - late;
    const sp = !!this.speaking, jN = sp ? this.o.jumpDb - 1.5 : this.o.jumpDb, dN = this.o.decayDb, pN = this.o.minPeak, bN = sp ? 0.9 : this.o.minBright; // p176: his own speech made fake claps (dull, 120 to 210 ms apart); real claps are bright // p172: Jarvis's own voice masks the clap, so the bar is lower while he talks
    const ok = jump >= jN && c.pk >= pN && c.bright >= bN && decay >= dN; // tuned on the owner's claps vs his speech (2026-11-21): brightness and a quick fade separate them
    const info = { t: c.t, jump: +jump.toFixed(1), peak: +c.pk.toFixed(3), bright: +c.bright.toFixed(2), decay: +decay.toFixed(1), rise: +(late - c.pre).toFixed(1), ok, speaking: sp };
    if (this.o.debug) this.emit('cand', info);
    if (!ok) return;
    this.quietUntil = c.t + 100; this.emit('clap', info);
    if (this.second) { this.first = this.second = null; return; }            // a third clap: a rhythm, not a double
    if (this.first) { const gap = c.t - this.first.t; if (gap >= (this.speaking ? 190 : this.o.gapMin) && gap <= this.o.gapMax) { this.second = info; return; } /* p176: while he talks, syllables come faster than claps */ }
    this.first = info;
  }
}
module.exports = { ClapDetector };
