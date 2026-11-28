#!/usr/bin/env bash
# Jarvis installer for Kali Linux (also works on Debian 13 and Ubuntu 24.04 or newer).
# Run it as your normal user, not root, from the cloned repo:
#   git clone https://github.com/Salazar69420/openclaw-jarvis.git ~/openclaw-jarvis
#   cd ~/openclaw-jarvis && ./scripts/install.sh
# It asks for your sudo password (apt, Tailscale, linger). It never asks for API keys:
# scripts/setup-openclaw.sh and scripts/set-key.sh do that with hidden input.
# Safe to run again: it updates code and never overwrites your .env, settings or workspace files.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JW="$HOME/jarvis-web"
WS="$HOME/.openclaw/workspace"
NODE_MAJOR="${NODE_MAJOR:-24}"
NVM_VERSION="${NVM_VERSION:-v0.40.3}"
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }

[ "$(id -u)" -ne 0 ] || { echo "Run this as your normal user, not root (it uses sudo when it needs to)."; exit 1; }
[ "$(uname -m)" = "x86_64" ] || warn "Only x86_64 is tested (the speech engine ships x64 binaries)."
command -v apt-get >/dev/null || { echo "This installer needs a Debian based system (Kali, Debian, Ubuntu)."; exit 1; }

say "1/10 System packages (sudo apt)"
sudo apt-get update
sudo apt-get install -y git curl ca-certificates rsync jq openssl build-essential \
  python3 python3-venv python3-pip pipx python3-matplotlib python3-numpy \
  ffmpeg espeak-ng qrencode zip unzip bzip2 imagemagick \
  pipewire pipewire-pulse wireplumber pulseaudio-utils \
  xdotool x11-xserver-utils chromium bluez
sudo apt-get install -y fonts-inter >/dev/null 2>&1 || warn "fonts-inter not found; charts fall back to the default font."

say "2/10 Tailscale (so your phone can reach Jarvis privately)"
if ! command -v tailscale >/dev/null; then
  sudo install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
  curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list | sudo tee /etc/apt/sources.list.d/tailscale.list >/dev/null
  sudo apt-get update && sudo apt-get install -y tailscale
  sudo systemctl enable --now tailscaled
else echo "tailscale already installed"; fi

say "3/10 Node.js $NODE_MAJOR (nvm, no curl | bash)"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then git clone --depth 1 --branch "$NVM_VERSION" https://github.com/nvm-sh/nvm.git "$NVM_DIR"; fi
# shellcheck disable=SC1091
. "$NVM_DIR/nvm.sh"
nvm install "$NODE_MAJOR" >/dev/null
nvm alias default "$NODE_MAJOR" >/dev/null
NODE_BIN="$(nvm which "$NODE_MAJOR")"; NODE_DIR="$(dirname "$NODE_BIN")"
grep -q 'NVM_DIR' "$HOME/.bashrc" 2>/dev/null || printf '\nexport NVM_DIR="%s"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n' "$NVM_DIR" >> "$HOME/.bashrc"
[ -f "$HOME/.zshrc" ] && ! grep -q 'NVM_DIR' "$HOME/.zshrc" && printf '\nexport NVM_DIR="%s"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n' "$NVM_DIR" >> "$HOME/.zshrc"
echo "node $("$NODE_BIN" -v) at $NODE_DIR"

say "4/10 Jarvis code into $JW"
mkdir -p "$JW"
rsync -a --exclude '.env' --exclude '.*.json' --exclude '.*.jsonl' --exclude 'node_modules' --exclude 'models' "$REPO/jarvis-web/" "$JW/"
mkdir -p "$JW/cache" "$JW/fonts" "$JW/models/extra"
chmod +x "$JW"/*.sh "$JW/jarvis-mcp.js"
if [ ! -f "$JW/.env" ]; then install -m 600 "$REPO/jarvis-web/.env.example" "$JW/.env"; echo "created $JW/.env (edit it: OWNER_NAME, HOME_CITY, JW_PUBLIC_URL)"; fi
chmod 600 "$JW/.env"
for f in Inter-Regular Inter-SemiBold; do
  src="$(find /usr/share/fonts -iname "$f.*tf" 2>/dev/null | head -1)"; [ -n "$src" ] && cp -n "$src" "$JW/fonts/$f.ttf" || true
done

say "5/10 Node packages"
(cd "$JW" && PATH="$NODE_DIR:$PATH" npm ci --omit=dev --no-audit --no-fund)

say "6/10 Speech models (about 600 MB, from the sherpa-onnx releases on GitHub)"
bash "$REPO/scripts/download-models.sh" "$JW/models"

say "7/10 Helpers: yt-dlp (YouTube), pytapo (room camera)"
pipx ensurepath >/dev/null 2>&1 || true
pipx install yt-dlp >/dev/null 2>&1 || pipx upgrade yt-dlp >/dev/null 2>&1 || warn "yt-dlp install failed; YouTube features need it in ~/.local/bin"
[ -x "$JW/.tapo-venv/bin/python" ] || python3 -m venv "$JW/.tapo-venv"
"$JW/.tapo-venv/bin/pip" install -q --upgrade pytapo || warn "pytapo install failed; camera pan and tilt will not work"

say "8/10 Echo cancelled mic (PipeWire)"
mkdir -p "$HOME/.config/pipewire/pipewire.conf.d"
cp -n "$REPO/pipewire/60-jarvis-aec.conf" "$HOME/.config/pipewire/pipewire.conf.d/" || true
systemctl --user restart pipewire pipewire-pulse wireplumber 2>/dev/null || warn "restart PipeWire later (log out and in)"

say "9/10 OpenClaw workspace templates (never overwrites your files)"
mkdir -p "$WS" "$WS/out" "$WS/memory" "$WS/inbox" "$WS/outbox"
cp -rn "$REPO/workspace-template/." "$WS/"
chmod 700 "$HOME/.openclaw"

say "10/10 Services and the HUD autostart"
mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/autostart"
sed "s|@NODE_DIR@|$NODE_DIR|g" "$REPO/systemd/jarvis-web.service" > "$HOME/.config/systemd/user/jarvis-web.service"
for u in hudchart.service jarvis-reflect.service jarvis-reflect.timer jarvis-memguard.service jarvis-memguard.timer jarvis-memguard-nightly.service jarvis-memguard-nightly.timer; do
  cp "$REPO/systemd/$u" "$HOME/.config/systemd/user/$u"
done
mkdir -p "$HOME/jarvis-lab"; install -m 700 "$REPO"/lab/*.sh "$HOME/jarvis-lab/"
sed "s|@HOME@|$HOME|g" "$REPO/desktop/jarvis-hud.desktop" > "$HOME/.config/autostart/jarvis-hud.desktop"
systemctl --user daemon-reload
systemctl --user enable jarvis-web.service hudchart.service >/dev/null
systemctl --user enable --now jarvis-reflect.timer jarvis-memguard.timer jarvis-memguard-nightly.timer >/dev/null
systemctl --user restart hudchart.service
sudo loginctl enable-linger "$USER"

cat <<EOF

Done with the base install.

Next (details in docs/SETUP.md):
  1. ./scripts/setup-openclaw.sh            the brain: OpenClaw + DeepSeek (asks for your DeepSeek key, hidden)
  2. ./scripts/set-key.sh OPENROUTER_API_KEY  speech, voice and eyes (hidden input)
  3. nano ~/jarvis-web/.env                  your name, city, JW_PUBLIC_URL
  4. sudo tailscale up, then: sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
  5. systemctl --user restart jarvis-web && ./scripts/doctor.sh
  6. ./scripts/phone-link.sh                 scan the QR code with your phone (on Tailscale)
EOF
