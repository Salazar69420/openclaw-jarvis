#!/usr/bin/env bash
# The brain: installs OpenClaw (open source agent gateway), the DeepSeek provider, saves your keys with hidden input,
# onboards a local loopback-only gateway, and plugs Jarvis's laptop tools in as an MCP server.
# Run after install.sh, as your normal user:  ./scripts/setup-openclaw.sh
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OPENCLAW_VERSION="${OPENCLAW_VERSION:-2026.11.3}"   # the version this repo is tested with
OC="$HOME/.openclaw"; OCENV="$OC/.env"; JW="$HOME/jarvis-web"
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
command -v node >/dev/null || { echo "node not found: run scripts/install.sh first"; exit 1; }
NODE_BIN="$(command -v node)"

say "1/6 Install OpenClaw $OPENCLAW_VERSION"
if ! command -v openclaw >/dev/null || ! openclaw --version 2>/dev/null | grep -q "$OPENCLAW_VERSION"; then
  EXTRA=(); NPMV="$(npm -v)"
  [ "$(printf '%s\n11.16.0\n' "$NPMV" | sort -V | head -1)" = "11.16.0" ] && EXTRA=(--allow-scripts=openclaw)
  npm install -g "openclaw@$OPENCLAW_VERSION" "${EXTRA[@]}"
fi
openclaw --version
openclaw plugins install @openclaw/deepseek-provider || echo "(DeepSeek provider already installed)"

say "2/6 Secrets in $OCENV (hidden input, file 600)"
mkdir -p "$OC"; chmod 700 "$OC"; touch "$OCENV"; chmod 600 "$OCENV"
grep -q '^DEEPSEEK_API_KEY=.' "$OCENV" || bash "$REPO/scripts/set-key.sh" DEEPSEEK_API_KEY "$OCENV"
if ! grep -q '^OPENCLAW_GATEWAY_TOKEN=.' "$OCENV"; then
  printf 'OPENCLAW_GATEWAY_TOKEN=%s\n' "$(openssl rand -hex 32)" >> "$OCENV"; echo "generated a gateway token (not shown)"
fi

say "3/6 Onboard a local gateway (loopback only, token auth, no channels)"
if [ ! -f "$OC/openclaw.json" ]; then
  set -a; . "$OCENV"; set +a
  if ! openclaw onboard --non-interactive --accept-risk --mode local --flow quickstart \
      --auth-choice deepseek-api-key --secret-input-mode ref \
      --gateway-auth token --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
      --gateway-bind loopback --gateway-port 18789 --tailscale off \
      --skip-channels --skip-bootstrap --install-daemon --workspace "$OC/workspace"; then
    echo; echo "Non-interactive onboarding failed. Run 'openclaw onboard' yourself and answer:"
    echo "  local mode, DeepSeek API key (it is already in $OCENV), gateway token from env OPENCLAW_GATEWAY_TOKEN,"
    echo "  bind loopback, port 18789, Tailscale off, no channels, install the gateway service. Then run this script again."
    exit 1
  fi
else echo "already onboarded ($OC/openclaw.json exists)"; fi

say "4/6 Settings Jarvis needs (chat completions API, DeepSeek Flash, Jarvis MCP tools)"
systemctl --user stop openclaw-gateway.service 2>/dev/null || true
cat <<EOF | openclaw config patch --stdin
{
  gateway: { http: { endpoints: { chatCompletions: { enabled: true } } } },
  agents: { defaults: { model: { primary: "deepseek/deepseek-flash" }, models: { "deepseek/deepseek-flash": { alias: "DeepSeek" } } } },
  models: { mode: "merge", providers: { deepseek: { baseUrl: "https://api.deepseek.com", api: "openai-completions",
    models: [ { id: "deepseek-flash", name: "DeepSeek Flash", contextTokens: 160000 } ] } } },
  tools: { web: { search: { provider: "duckduckgo" } }, elevated: { enabled: false } },
  plugins: { entries: { deepseek: { enabled: true }, duckduckgo: { enabled: true } } },
  mcp: { servers: { jarvis: { command: "$NODE_BIN", args: ["$JW/jarvis-mcp.js"], requestTimeoutMs: 120000, connectionTimeoutMs: 15000 } } },
}
EOF
systemctl --user daemon-reload
systemctl --user enable --now openclaw-gateway.service
sleep 5

say "5/6 Gateway check"
openclaw gateway status --require-rpc || { echo "gateway not healthy: journalctl --user -u openclaw-gateway -n 50"; exit 1; }

say "6/6 First brain turn"
openclaw agent --message 'Reply with exactly: OCREADY' || true
echo
echo "If you saw OCREADY, the brain works. Next: ./scripts/set-key.sh OPENROUTER_API_KEY, then systemctl --user restart jarvis-web"
