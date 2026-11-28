'use strict';
// Jarvis's ears (local, nothing recorded or sent): on the laptop mic stream,
//  - Silero VAD cuts speech segments; each segment of 1.2 s+ gets a voiceprint (WeSpeaker ResNet34) compared with the owner's
//    enrolled voice (models/extra/owner_voice.json, made from his own iPhone voice notes) -> 'voice' events.
//  - CED-tiny audio tagging (AudioSet labels) on 2 s windows when the room is not silent -> 'sound' events for a short list.
// Models: k2-fsa/sherpa-onnx releases (speaker-recongition-models, asr-models/silero_vad.onnx, audio-tagging-models).
const fs = require('fs'), path = require('path'), EventEmitter = require('events');
const sherpa = require('sherpa-onnx-node');
const X = path.join(__dirname, 'models', 'extra'), CED = path.join(X, 'sherpa-onnx-ced-tiny-audio-tagging-2024-04-19');
const RATE = 16000;
// AudioSet labels Jarvis cares about -> his own kinds
const KINDS = {
  'Smoke detector, smoke alarm': 'smoke alarm', 'Fire alarm': 'smoke alarm',
  'Shatter': 'glass breaking', 'Glass': 'glass breaking',
  'Doorbell': 'doorbell', 'Ding-dong': 'doorbell', 'Knock': 'knock',
  'Baby cry, infant cry': 'baby crying', 'Bark': 'dog barking', 'Dog': 'dog barking',
  'Alarm clock': 'alarm clock', 'Siren': 'siren', 'Telephone bell ringing': 'phone ringing', 'Ringtone': 'phone ringing',
};
const MIN_PROB = { 'smoke alarm': 0.45, 'glass breaking': 0.55, doorbell: 0.45, knock: 0.5, 'baby crying': 0.5, 'dog barking': 0.5, 'alarm clock': 0.5, siren: 0.5, 'phone ringing': 0.5 };

function available() { return ['wespeaker_en_voxceleb_resnet34.onnx', 'silero_vad.onnx'].every(f => fs.existsSync(path.join(X, f))) && fs.existsSync(path.join(CED, 'model.int8.onnx')); }

class Ears extends EventEmitter {
  constructor(o) {
    super(); this.o = o || {}; this.on('error', () => {});
    this.vad = new sherpa.Vad({ sileroVad: { model: path.join(X, 'silero_vad.onnx'), threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: 0.5, windowSize: 512 }, sampleRate: RATE, numThreads: 1, debug: 0 }, 30);
    this.spk = new sherpa.SpeakerEmbeddingExtractor({ model: path.join(X, 'wespeaker_en_voxceleb_resnet34.onnx'), numThreads: 1, debug: 0 });
    this.tagger = new sherpa.AudioTagging({ model: { ced: path.join(CED, 'model.int8.onnx'), numThreads: 1, debug: 0 }, labels: path.join(CED, 'class_labels_indices.csv'), topK: 5 });
    this.loadRefs();
    this.pend = new Float32Array(0); this.win = []; this.winN = 0; this.floor = 0.01; this.lastSound = {}; this.busyUntil = 0;
  }
  loadRefs() { // the owner's voiceprints: from his iPhone notes, and (once taught) from the room mic
    this.refs = []; this.laptop = false;
    for (const f of ["owner_voice.json", "owner_voice_laptop.json"]) { try { const j = JSON.parse(fs.readFileSync(path.join(X, f), 'utf8')); if (Array.isArray(j.v)) { this.refs.push(Float32Array.from(j.v)); if (/laptop/.test(f)) this.laptop = true; } } catch (_) { /* not there */ } }
    this.ref = this.refs[0] || null;
  }
  embed(x) { const s = this.spk.createStream(); s.acceptWaveform({ sampleRate: RATE, samples: x }); return Float32Array.from(this.spk.compute(s)); }
  static cos(a, b) { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); }
  voiceScore(x) { // best similarity of this speech to any of the owner's voiceprints (null if not enrolled or too short)
    if (!this.refs.length || x.length < RATE * 0.8) return null;
    const e = this.embed(x); return Math.max(...this.refs.map(r => Ears.cos(e, r)));
  }
  verdict(s) { return s == null ? 'unknown' : s >= 0.6 ? 'owner' : s < (this.laptop ? 0.45 : 0.3) ? 'other' : 'unsure'; } // strict only once the room-mic voiceprint exists
  static verdict(s) { return s == null ? 'unknown' : s >= 0.6 ? 'owner' : s < 0.3 ? 'other' : 'unsure'; }
  speechOf(x) { // VAD-trimmed speech from a captured utterance (falls back to the whole thing)
    try { const v = new sherpa.Vad({ sileroVad: { model: path.join(X, 'silero_vad.onnx'), threshold: 0.5, minSpeechDuration: 0.2, minSilenceDuration: 0.3, windowSize: 512 }, sampleRate: RATE, numThreads: 1, debug: 0 }, 30);
      const out = []; for (let i = 0; i + 512 <= x.length; i += 512) { v.acceptWaveform(x.subarray(i, i + 512)); while (!v.isEmpty()) { out.push(v.front().samples); v.pop(); } } v.flush(); while (!v.isEmpty()) { out.push(v.front().samples); v.pop(); }
      const n = out.reduce((a, b) => a + b.length, 0); if (n < RATE * 0.5) return x; const y = new Float32Array(n); let p = 0; for (const s of out) { y.set(s, p); p += s.length; } return y; } catch (_) { return x; }
  }
  feed(f) { // f: Float32Array chunk at 16 kHz from the mic
    if (Date.now() < this.busyUntil) return; // Jarvis is talking: do not judge his own voice
    try {
      // 1) speech segments -> voice check
      const b = new Float32Array(this.pend.length + f.length); b.set(this.pend); b.set(f, this.pend.length); let i = 0;
      for (; i + 512 <= b.length; i += 512) { this.vad.acceptWaveform(b.subarray(i, i + 512)); while (!this.vad.isEmpty()) { const seg = this.vad.front().samples; this.vad.pop(); if (seg.length >= RATE * 1.2) { const s = this.voiceScore(seg.length > RATE * 6 ? seg.subarray(0, RATE * 6) : seg); this.emit('voice', { score: s, verdict: this.verdict(s), secs: +(seg.length / RATE).toFixed(1) }); } } }
      this.pend = b.slice(i);
      // 2) sounds: 2 s windows, only when the room is not silent
      this.win.push(f); this.winN += f.length;
      if (this.winN >= RATE * 2) {
        const w = new Float32Array(this.winN); let p = 0; for (const c of this.win) { w.set(c, p); p += c.length; } this.win = []; this.winN = 0;
        let q = 0; for (let k = 0; k < w.length; k++) q += w[k] * w[k]; const rms = Math.sqrt(q / w.length);
        if (rms < this.floor * 2.5) { this.floor = this.floor * 0.9 + Math.min(rms, 0.05) * 0.1; return; }
        const st = this.tagger.createStream(); st.acceptWaveform({ sampleRate: RATE, samples: w }); const ev = this.tagger.compute(st);
        for (const e of ev) { const kind = KINDS[e.name]; if (!kind || e.prob < (MIN_PROB[kind] || 0.5)) continue;
          const now = Date.now(); if (now - (this.lastSound[kind] || 0) < (this.o.cooldownMs || 5 * 60e3)) continue; this.lastSound[kind] = now;
          this.emit('sound', { kind, label: e.name, prob: +e.prob.toFixed(2), top: ev.map(x => x.name), media: ev.some(x => /^(Television|Music|Speech synthesizer|Radio)$/.test(x.name) && x.prob > 0.25) }); }
      }
    } catch (e) { this.emit('error', e); }
  }
  quietFor(ms) { this.busyUntil = Date.now() + ms; this.pend = new Float32Array(0); this.win = []; this.winN = 0; }
}
module.exports = { Ears, available, KINDS };
