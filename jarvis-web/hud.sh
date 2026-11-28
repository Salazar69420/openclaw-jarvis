#!/bin/bash
# hud.sh start|stop|restart|status - control the Jarvis HUD on the laptop's own screen (safe to run over ssh).
export XDG_RUNTIME_DIR=/run/user/$(id -u)
B="user-data-dir=$HOME/.config/jarvis-hud-browser"
stop() { pkill -f "$B"; for _ in 1 2 3 4 5 6; do pgrep -f "$B" >/dev/null || break; sleep 1; done
         systemctl --user stop 'jarvis-hud-*' 2>/dev/null; sleep 1; }
start() { systemd-run --user --collect --unit=jarvis-hud-$(date +%s) --setenv=DISPLAY=:0 \
            --setenv=XAUTHORITY=$HOME/.Xauthority --setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus \
            $HOME/jarvis-web/kiosk.sh >/dev/null && echo "HUD starting on the laptop screen"; }
case "${1:-status}" in
  start) start ;;
  stop) stop; echo "HUD closed" ;;
  restart) stop; start ;;
  status) pgrep -f "$B" >/dev/null && echo "HUD running" || echo "HUD not running" ;;
  *) echo "usage: hud.sh start|stop|restart|status"; exit 2 ;;
esac
