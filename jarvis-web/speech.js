'use strict';
// Local speech engine: Whisper (STT) + Piper voice (TTS) via sherpa-onnx, phonemes via system espeak-ng.
const sherpa = require('sherpa-onnx-node');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const M = path.join(__dirname, 'models');
const VOICE_DIR = path.join(M, 'vits-piper-en_GB-alan-medium');
const ASR_DIR = path.join(M, 'sherpa-onnx-whisper-base.en');
const ESPEAK_VOICE = 'en-gb-x-rp';

// token set of the voice (symbols the model knows)
const tokenIds = new Map();
for (const line of fs.readFileSync(path.join(VOICE_DIR, 'tokens.txt'), 'utf8').split('\n')) {
  if (!line) continue;
  const i = line.lastIndexOf(' ');
  const sym = line.slice(0, i), id = parseInt(line.slice(i + 1), 10);
  if (!Number.isNaN(id)) tokenIds.set(sym === '' ? ' ' : sym, id);
}

let tts, asr;
async function init() {
  tts = await sherpa.OfflineTts.createAsync({
    model: { vits: { model: path.join(VOICE_DIR, 'en_GB-alan-medium.onnx'), tokens: path.join(VOICE_DIR, 'tokens.txt'),
                     noiseScale: 0.667, noiseScaleW: 0.8, lengthScale: 1.0 },
             numThreads: 4, provider: 'cpu', debug: false },
    maxNumSentences: 1,
  });
  return { ttsRate: tts.sampleRate };
}
async function loadAsr() { // local Whisper is only a fallback now (cloud hearing is the default): load it the first time it is needed, saves memory
  if (asr) return asr;
  asr = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { whisper: { encoder: path.join(ASR_DIR, 'base.en-encoder.int8.onnx'), decoder: path.join(ASR_DIR, 'base.en-decoder.int8.onnx'),
                              language: 'en', task: 'transcribe', tailPaddings: -1 },
                   tokens: path.join(ASR_DIR, 'base.en-tokens.txt'), numThreads: 6, provider: 'cpu', debug: 0 },
  });
  return asr;
}

function espeakIPA(text) {
  return new Promise((resolve, reject) => {
    const p = spawn('espeak-ng', ['-q', '-v', ESPEAK_VOICE, '--ipa', '--stdin'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve(out) : reject(new Error('espeak-ng exit ' + code + ' ' + err.slice(0, 200))));
    p.stdin.end(text, 'utf8');
  });
}

// split into sentences; keep terminal punctuation for prosody
function sentences(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const parts = t.match(/[^.!?]+[.!?]*/g) || [];
  return parts.map(s => s.trim()).filter(s => /[A-Za-z0-9]/.test(s));
}

async function phonemize(sentence) {
  // sherpa-onnx adds BOS/EOS/padding itself: pass plain phoneme codepoints.
  // espeak drops punctuation, so phonemize clause by clause and put commas/terminator back for natural pauses.
  const punct = (sentence.trim().match(/[.!?]+$/) || [''])[0].slice(-1) || '.';
  const clauses = sentence.trim().replace(/[.!?]+$/, '').split(/\s*[,;:]\s*/).filter(c => /[A-Za-z0-9]/.test(c));
  const parts = [];
  for (const c of clauses) parts.push((await espeakIPA(c)).replace(/\s+/g, ' ').trim());
  const ipa = parts.join(', ') + punct;
  return Array.from(ipa).filter(ch => tokenIds.has(ch)).map(ch => ch.codePointAt(0));
}

async function synth(sentence, speed = 1.0) {
  const cps = await phonemize(sentence);
  const audio = await tts.generateAsync({
    text: '', sid: 0, speed,
    generationConfig: new sherpa.GenerationConfig({ sid: 0, speed, phonemeCodepoints: [cps] }),
  });
  return { samples: audio.samples, sampleRate: audio.sampleRate };
}

async function transcribe(samples16k) {
  await loadAsr();
  const s = asr.createStream();
  s.acceptWaveform({ samples: samples16k, sampleRate: 16000 });
  const r = await asr.decodeAsync(s);
  return (r.text || '').trim();
}

module.exports = { init, sentences, synth, transcribe, phonemize };
