#!/usr/bin/env bash
# Saves one secret with hidden input. It is never echoed, never put on a command line, never in shell history.
# Usage: set-key.sh NAME [file]
#   set-key.sh OPENROUTER_API_KEY                      -> ~/jarvis-web/.env
#   set-key.sh DEEPSEEK_API_KEY ~/.openclaw/.env
#   set-key.sh TWILIO_AUTH_TOKEN ~/jarvis-calls/.env.local
set -euo pipefail
NAME="${1:?usage: set-key.sh NAME [file]}"
FILE="${2:-$HOME/jarvis-web/.env}"
[[ "$NAME" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "NAME must look like OPENROUTER_API_KEY"; exit 1; }
mkdir -p "$(dirname "$FILE")"; chmod 700 "$(dirname "$FILE")" 2>/dev/null || true
touch "$FILE"; chmod 600 "$FILE"
read -r -s -p "Paste $NAME (hidden), then Enter: " VAL < /dev/tty; echo
[ -n "$VAL" ] || { echo "Nothing entered, nothing changed."; exit 1; }
TMP="$(mktemp "$FILE.XXXX")"; chmod 600 "$TMP"
grep -v "^$NAME=" "$FILE" > "$TMP" || true
printf '%s=%s\n' "$NAME" "$VAL" >> "$TMP"
mv "$TMP" "$FILE"; unset VAL
echo "Saved $NAME in $FILE (mode 600). Names in that file now:"
cut -d= -f1 "$FILE" | grep -v '^#' | grep -v '^$' | sed 's/^/  /'
