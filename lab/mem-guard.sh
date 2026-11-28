#!/bin/bash
# Keeps memory in check. The OpenClaw gateway grows over the day and leaves small helper processes behind for side
# conversations; a restart clears both. Runs every 15 min (acts only above MEMGUARD_MB, default 7500, and only when
# Jarvis has been idle for 10 minutes) and once a night at 4:45 am. Usage: mem-guard.sh check|nightly
set -u
LIMIT="${MEMGUARD_MB:-7500}"
used=$(free -m | awk '/Mem:/ {print $3}')
mode=${1:-check}
mkdir -p "$HOME/jarvis-lab"
if [ "$mode" != "nightly" ] && [ "$used" -lt "$LIMIT" ]; then exit 0; fi
if [ "$mode" != "nightly" ]; then
  recent=$(journalctl --user -u jarvis-web --since "-10min" --no-pager -o cat 2>/dev/null | grep -cE "turn ok|ask hook|wake word: [A-Z]|own time|follow-up: listening|call brain")
  if [ "$recent" -gt 0 ]; then echo "$(date '+%F %T') used ${used} MB, Jarvis busy, waiting" >> "$HOME/jarvis-lab/mem-guard.log"; exit 0; fi
fi
systemctl --user restart openclaw-gateway.service
sleep 15
echo "$(date '+%F %T') ${mode}: restarted OpenClaw gateway, used ${used} MB -> $(free -m | awk '/Mem:/ {print $3}') MB" >> "$HOME/jarvis-lab/mem-guard.log"
