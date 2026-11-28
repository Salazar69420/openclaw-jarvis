#!/bin/bash
# Jarvis HUD kiosk: full-screen Chromium on the laptop's own display, pointed at the local jarvis-web app.
# Started at login by ~/.config/autostart/jarvis-hud.desktop; also in the app menu as "Jarvis HUD".
# Close it with Alt+F4 (it stays closed until next login or until you start it again). It restarts by itself only if it crashes.
# The access token is never put on the command line: a 0600 redirect page is written, opened, then deleted.
set -u
export DISPLAY="${DISPLAY:-:0}"
D="$HOME/jarvis-web"
PROFILE="$HOME/.config/jarvis-hud-browser"
LAUNCH="$D/.kiosk-launch.html"
LOCK="$D/.kiosk.lock"

exec 9>"$LOCK"
flock -n 9 || { echo "Jarvis HUD is already running"; exit 0; }

# wait for jarvis-web (it answers 401 without a cookie, which still means it is up)
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/ || true)
  [ "$code" = "401" ] || [ "$code" = "200" ] && break
  sleep 2
done

# keep the screen on while the HUD runs (session only, nothing saved; ends when the HUD closes or at logout)
xset s off s noblank -dpms 2>/dev/null || true
if command -v xfce4-screensaver-command >/dev/null; then
  xfce4-screensaver-command --deactivate >/dev/null 2>&1 || true
  xfce4-screensaver-command --inhibit --application-name "Jarvis HUD" --reason "Jarvis HUD is on screen" >/dev/null 2>&1 &
  INH=$!
  trap 'kill $INH 2>/dev/null; rm -f "$LAUNCH"' EXIT
fi

BROWSER=$(command -v chromium || command -v chromium-browser || command -v google-chrome)
while true; do
  umask 077
  printf '<!doctype html><meta http-equiv="refresh" content="0;url=http://localhost:8787/?token=%s&amp;kiosk=1">' "$(tr -d '\n' < "$D/.token")" > "$LAUNCH"
  ( sleep 15; rm -f "$LAUNCH" ) &
  "$BROWSER" --user-data-dir="$PROFILE" --kiosk "file://$LAUNCH" \
    --no-first-run --no-default-browser-check --noerrdialogs --disable-infobars \
    --disable-session-crashed-bubble --disable-features=Translate,MediaRouter \
    --password-store=basic --use-fake-ui-for-media-stream \
    --autoplay-policy=no-user-gesture-required >/dev/null 2>&1
  rc=$?
  rm -f "$LAUNCH"
  [ "$rc" -eq 0 ] && break   # closed on purpose
  sleep 5                    # crashed: bring it back
done
