#!/bin/bash
# Rebuild Jarvis's money files from the raw CIBC statements only (the source of truth).
# Usage: finance_rebuild.sh [finance dir]   (default ~/.openclaw/workspace/finance)
# The old ledger is kept as ledger.before-rebuild.csv. Files are merged one at a time, oldest first,
# so overlapping exports never double count.
set -e
D="${1:-$HOME/.openclaw/workspace/finance}"; T="$HOME/jarvis-web/tools"
ls "$D"/statements/*.csv >/dev/null 2>&1 || { echo "no statements in $D/statements"; exit 1; }
[ -f "$D/ledger.csv" ] && mv "$D/ledger.csv" "$D/ledger.before-rebuild.csv"
for f in $(ls "$D"/statements/*.csv | sort); do python3 "$T/finance_build.py" --merge "$D" "$f" >/dev/null; echo "merged $(basename "$f")"; done
python3 "$T/fin_insights.py" "$D" >/dev/null
chmod 600 "$D"/*.csv "$D"/*.md
echo "rebuilt: $(($(wc -l < "$D/ledger.csv") - 1)) transactions"
