#!/usr/bin/env bash
# Shows a QR code of your private Jarvis link in this terminal. Scan it with your phone camera (the phone must be on
# your Tailscale network). Open it in Safari or Chrome, then "Add to Home Screen" for the app.
# The link carries your access token: do not screenshot or share it.
set -euo pipefail
JW="$HOME/jarvis-web"
URL="$(grep -E '^JW_PUBLIC_URL=' "$JW/.env" | cut -d= -f2- | tr -d '"' || true)"
[ -n "$URL" ] || { echo "Set JW_PUBLIC_URL in $JW/.env first (your Tailscale serve URL)."; exit 1; }
[ -f "$JW/.token" ] || { echo "No token yet: start Jarvis once (systemctl --user start jarvis-web)."; exit 1; }
qrencode -t ansiutf8 "${URL%/}/?token=$(tr -d '\n' < "$JW/.token")"
echo "Scan it, then on the phone: Share > Add to Home Screen."
