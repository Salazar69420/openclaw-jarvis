#!/usr/bin/env bash
# Downloads the local speech models Jarvis uses (all from the official k2-fsa/sherpa-onnx GitHub releases).
# Usage: download-models.sh [models dir]   (default ~/jarvis-web/models). Skips anything already there.
set -euo pipefail
M="${1:-$HOME/jarvis-web/models}"
B="https://github.com/k2-fsa/sherpa-onnx/releases/download"
mkdir -p "$M/extra"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

get_tar() { # url, folder name inside the tarball, final folder name
  local url="$1" inner="$2" final="$3"
  if [ -d "$M/$final" ]; then echo "have $final"; return; fi
  echo "downloading $final"
  curl -fL --retry 3 -o "$TMP/m.tar.bz2" "$url"
  rm -rf "$TMP/x"; mkdir -p "$TMP/x"; tar -xjf "$TMP/m.tar.bz2" -C "$TMP/x"
  local got="$TMP/x/$inner"; [ -d "$got" ] || got="$(find "$TMP/x" -mindepth 1 -maxdepth 1 -type d | head -1)"
  mv "$got" "$M/$final"; rm -f "$TMP/m.tar.bz2"
}
get_file() { # url, target path
  if [ -f "$2" ]; then echo "have $(basename "$2")"; return; fi
  echo "downloading $(basename "$2")"; curl -fL --retry 3 -o "$2.part" "$1" && mv "$2.part" "$2"
}

# local speech to text (fallback when the cloud is slow or down)
get_tar "$B/asr-models/sherpa-onnx-whisper-base.en.tar.bz2" sherpa-onnx-whisper-base.en sherpa-onnx-whisper-base.en
# local voice (fallback when the cloud voice is down)
get_tar "$B/tts-models/vits-piper-en_GB-alan-medium.tar.bz2" vits-piper-en_GB-alan-medium vits-piper-en_GB-alan-medium
# wake word spotter (only used if you turn "Hey Jarvis" on; claps are the default)
get_tar "$B/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2" sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01 kws-gigaspeech
# ears: voice activity, whose voice it is, and what the sound is (clap, music, TV)
get_file "$B/asr-models/silero_vad.onnx" "$M/extra/silero_vad.onnx"
get_file "$B/speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx" "$M/extra/wespeaker_en_voxceleb_resnet34.onnx"
get_file "$B/speech-enhancement-models/gtcrn_simple.onnx" "$M/extra/gtcrn_simple.onnx"
if [ ! -d "$M/extra/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19" ]; then
  echo "downloading audio tagging"
  curl -fL --retry 3 -o "$TMP/ced.tar.bz2" "$B/audio-tagging-models/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19.tar.bz2"
  tar -xjf "$TMP/ced.tar.bz2" -C "$M/extra"
else echo "have audio tagging"; fi
echo "models ready in $M ($(du -sh "$M" | cut -f1))"
