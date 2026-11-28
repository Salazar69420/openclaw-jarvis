'use strict';
// Minimal SentencePiece encoder (reads the model protobuf) - used to turn wake phrases into KWS tokens.
const fs = require('fs');
function readModel(file) {
  const b = fs.readFileSync(file), pieces = [];
  let i = 0;
  const varint = () => { let r = 0, s = 0, x; do { x = b[i++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (i < b.length) {
    const key = varint(), field = key >>> 3, wt = key & 7;
    if (wt === 2) {
      const len = varint(), end = i + len;
      if (field === 1) { // SentencePiece { 1: piece, 2: score, 3: type }
        let piece = '', score = 0, type = 1; let j = i;
        while (j < end) {
          const k2 = b[j++], f2 = k2 >>> 3, w2 = k2 & 7;
          if (w2 === 2) { let l = 0, s = 0, x; do { x = b[j++]; l += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); if (f2 === 1) piece = b.toString('utf8', j, j + l); j += l; }
          else if (w2 === 5) { if (f2 === 2) score = b.readFloatLE(j); j += 4; }
          else if (w2 === 0) { let v = 0, s = 0, x; do { x = b[j++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); if (f2 === 3) type = v; }
          else if (w2 === 1) j += 8; else break;
        }
        pieces.push({ piece, score, type });
      }
      i = end;
    } else if (wt === 0) varint(); else if (wt === 5) i += 4; else if (wt === 1) i += 8; else break;
  }
  return pieces;
}
function encoder(file) {
  const pieces = readModel(file), score = new Map();
  pieces.forEach(p => { if (p.type === 1 || p.type === 4) score.set(p.piece, p.score); });
  return text => {
    const out = [];
    for (const w of String(text).toUpperCase().trim().split(/\s+/).filter(Boolean)) {
      // icefall's "bpe.model" is a unigram model: Viterbi for the most likely segmentation
      const s = [...('▁' + w)], n = s.length, best = new Array(n + 1).fill(-Infinity), back = new Array(n + 1).fill(0);
      best[0] = 0;
      for (let e = 1; e <= n; e++) for (let b = 0; b < e; b++) {
        const piece = s.slice(b, e).join(''); const sc = score.has(piece) ? score.get(piece) : (e - b === 1 ? -100 : null);
        if (sc !== null && best[b] + sc > best[e]) { best[e] = best[b] + sc; back[e] = b; }
      }
      const seg = []; for (let e = n; e > 0; e = back[e]) seg.unshift(s.slice(back[e], e).join(''));
      out.push(...seg);
    }
    return out;
  };
}
module.exports = { encoder, readModel };
