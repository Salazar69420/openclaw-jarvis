#!/usr/bin/env bash
# Health check for a Jarvis install. Prints names and states only, never secret values.
# Usage: ./scripts/doctor.sh          (add --no-brain to skip the real brain turn, which costs a fraction of a cent)
set -uo pipefail
JW="$HOME/jarvis-web"; OC="$HOME/.openclaw"
ok() { printf '  \033[32mok\033[0m   %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAILS=$((FAILS + 1)); }
FAILS=0
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

echo "Services"
for s in openclaw-gateway jarvis-web hudchart; do
  systemctl --user is-active --quiet "$s" && ok "$s running" || bad "$s not running (journalctl --user -u $s -n 50)"
done
loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes && ok "linger on (services start at boot)" || bad "linger off: sudo loginctl enable-linger $USER"

echo "Ports (all loopback only)"
for p in 18789 8787; do ss -ltn 2>/dev/null | grep -q "127.0.0.1:$p " && ok "127.0.0.1:$p listening" || bad "nothing on 127.0.0.1:$p"; done
ss -ltn 2>/dev/null | grep -E "0\.0\.0\.0:(18789|8787) " >/dev/null && bad "a Jarvis port is open to the whole network" || ok "no Jarvis port on 0.0.0.0"

echo "Keys (names only)"
has() { grep -q "^$1=." "$2" 2>/dev/null; }
has OPENROUTER_API_KEY "$JW/.env" && ok "OPENROUTER_API_KEY in jarvis-web/.env" || bad "OPENROUTER_API_KEY missing: ./scripts/set-key.sh OPENROUTER_API_KEY"
has DEEPSEEK_API_KEY "$OC/.env" && ok "DEEPSEEK_API_KEY in ~/.openclaw/.env" || bad "DEEPSEEK_API_KEY missing: ./scripts/set-key.sh DEEPSEEK_API_KEY ~/.openclaw/.env"
has OPENCLAW_GATEWAY_TOKEN "$OC/.env" && ok "OPENCLAW_GATEWAY_TOKEN in ~/.openclaw/.env" || bad "gateway token missing: run ./scripts/setup-openclaw.sh"
for f in "$JW/.env" "$OC/.env"; do [ -f "$f" ] && [ "$(stat -c %a "$f")" = 600 ] && ok "$(basename "$(dirname "$f")")/.env is mode 600" || bad "$f should be mode 600"; done
grep -q '^OWNER_NAME=.' "$JW/.env" && ok "OWNER_NAME set" || bad "set OWNER_NAME in $JW/.env"
grep -q '^JW_PUBLIC_URL=https://' "$JW/.env" && ! grep -q 'your-tailnet' "$JW/.env" && ok "JW_PUBLIC_URL set" || bad "set JW_PUBLIC_URL in $JW/.env (your Tailscale serve URL)"

echo "Models"
for d in sherpa-onnx-whisper-base.en vits-piper-en_GB-alan-medium kws-gigaspeech extra/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19; do
  [ -d "$JW/models/$d" ] && ok "$d" || bad "$d missing: ./scripts/download-models.sh"; done
for f in silero_vad.onnx wespeaker_en_voxceleb_resnet34.onnx; do [ -f "$JW/models/extra/$f" ] && ok "$f" || bad "$f missing"; done

echo "Audio"
command -v pw-record >/dev/null && ok "PipeWire tools" || bad "pw-record missing (apt install pipewire)"
pactl list short sources 2>/dev/null | grep -q jarvis_aec_source && ok "echo cancelled mic present" || bad "echo cancelled mic missing (pipewire/60-jarvis-aec.conf)"

echo "Tool names vs OpenClaw built-ins (a clash makes the gateway refuse every turn)"
DIST="$(npm root -g 2>/dev/null)/openclaw/dist"
CLASH=0
for n in $(grep -oE "function: \{ name: '[a-z_]+'" "$JW/server.js" | sed -E "s/.*'([a-z_]+)'/\1/" | sort -u); do
  if grep -rqsE "name: ?[\"']$n[\"']" "$DIST" --include=*.js 2>/dev/null; then bad "tool '$n' also exists in OpenClaw: rename it in server.js"; CLASH=1; fi
done
[ "$CLASH" = 0 ] && ok "no clashes found"

if [ "${1:-}" != "--no-brain" ]; then
  echo "Brain turn (through Jarvis, the same path as a real voice turn)"
  R="$(curl -s -m 90 -X POST http://127.0.0.1:8787/internal/lab-ask -H "x-jarvis-internal: $(cat "$JW/.internal" 2>/dev/null)" \
       -H 'content-type: application/json' -d '{"q":"Reply with exactly: TURN OK","sid":"bench-doctor","as":"chat"}')"
  echo "$R" | grep -qi 'turn ok' && ok "brain answered" || bad "no answer from the brain: ${R:0:200}"
fi
echo; [ "$FAILS" = 0 ] && echo "All good." || echo "$FAILS problem(s) above."
