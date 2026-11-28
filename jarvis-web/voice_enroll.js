// Enroll the owner's voice from his iPhone voice notes and measure short-clip separation. Writes models/extra/owner_voice.json (local only).
const sherpa = require('sherpa-onnx-node'), fs = require('fs'), path = require('path'), os = require('os'), { execFileSync } = require('child_process');
const X = path.join(__dirname, 'models', 'extra');
const spk = new sherpa.SpeakerEmbeddingExtractor({ model: path.join(X, 'wespeaker_en_voxceleb_resnet34.onnx'), numThreads: 2, debug: 0 });
const decode = f => { const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', f, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { maxBuffer: 1e9 }); return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)); };
function speechOnly(x) {
  const vad = new sherpa.Vad({ sileroVad: { model: path.join(X, 'silero_vad.onnx'), threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: 0.4, windowSize: 512 }, sampleRate: 16000, numThreads: 1, debug: 0 }, 60);
  const out = []; for (let i = 0; i + 512 <= x.length; i += 512) { vad.acceptWaveform(x.subarray(i, i + 512)); while (!vad.isEmpty()) { out.push(vad.front().samples); vad.pop(); } }
  vad.flush(); while (!vad.isEmpty()) { out.push(vad.front().samples); vad.pop(); }
  const n = out.reduce((a, b) => a + b.length, 0), y = new Float32Array(n); let p = 0; for (const s of out) { y.set(s, p); p += s.length; } return y;
}
const embed = x => { const s = spk.createStream(); s.acceptWaveform({ sampleRate: 16000, samples: x }); return Float32Array.from(spk.compute(s)); };
const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); };
const mean = es => { const m = new Float32Array(es[0].length); for (const e of es) for (let i = 0; i < m.length; i++) m[i] += e[i] / es.length; return m; };
const inbox = path.join(os.homedir(), '.openclaw', 'workspace', 'inbox');
const files = fs.readdirSync(inbox).filter(f => /-(call|recording|note-[\d-]+)\.m4a$/i.test(f)).sort();
const clips = [];
for (const f of files) { try { const sp = speechOnly(decode(path.join(inbox, f))); if (sp.length / 16000 >= 6) clips.push({ f, sp, e: embed(sp.subarray(0, 16000 * 40)) }); } catch (_) {} }
// keep the consistent core (similar to the rest), hold out every 4th for testing
const core = clips.filter(c => cos(c.e, mean(clips.filter(o => o !== c).map(o => o.e))) >= 0.85);
const hold = core.filter((_, i) => i % 4 === 3), train = core.filter((_, i) => i % 4 !== 3);
const ref = mean(train.map(c => c.e));
const seg = (sp, secs, n) => { const out = [], L = Math.floor(secs * 16000); for (let k = 0; k < n; k++) { const s = Math.floor(Math.random() * Math.max(1, sp.length - L)); out.push(sp.subarray(s, s + L)); } return out; };
const stats = a => { a.sort((x, y) => x - y); return `n=${a.length} min=${a[0].toFixed(2)} p10=${a[Math.floor(a.length * .1)].toFixed(2)} median=${a[Math.floor(a.length / 2)].toFixed(2)} max=${a[a.length - 1].toFixed(2)}`; };
for (const secs of [2, 3, 5]) {
  const pos = []; for (const c of hold) for (const s of seg(c.sp, secs, 6)) pos.push(cos(embed(s), ref));
  const neg = []; const other = path.join(inbox, fs.readdirSync(inbox).find(f => /SHAKHA/i.test(f)) || '');
  if (fs.existsSync(other)) { const sp = speechOnly(decode(other)); for (const s of seg(sp, secs, 30)) neg.push(cos(embed(s), ref)); }
  console.log(`${secs}s clips  the owner: ${stats(pos)}   others: ${neg.length ? stats(neg) : 'none'}`);
}
fs.writeFileSync(path.join(X, "owner_voice.json"), JSON.stringify({ model: 'wespeaker_en_voxceleb_resnet34', made: new Date().toISOString(), clips: train.length, v: Array.from(ref) }), { mode: 0o600 });
console.log(`enrolled from ${train.length} clips (${Math.round(train.reduce((a, c) => a + c.sp.length, 0) / 16000)} s of speech), held out ${hold.length}`);
