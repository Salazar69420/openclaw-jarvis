#!/bin/bash
# Jarvis's nightly reflection (3:40 am by jarvis-reflect.timer; silent, no restarts). He updates his own SOUL.md (Open threads,
# Lately) from the day and folds the day's notes into USER.md, MEMORY.md and AGENTS.md. SOUL.md is backed up first and
# restored if the result breaks the rules (too long, dashes, missing sections). Usage: reflect.sh [yesterday|today|DATE]
set -u
W="$HOME/.openclaw/workspace"; L="$HOME/jarvis-lab"; mkdir -p "$L/soul-history"
DAY=$(date +%Y-%m-%d); NOW=$(date +%H%M)
cp -p "$W/SOUL.md" "$L/soul-history/SOUL-$DAY-$NOW.md"
ls -1t "$L"/soul-history/SOUL-*.md | tail -n +31 | xargs -r rm -f
TODAY=$(date -d "${1:-today}" +%Y-%m-%d)
LOG=$(journalctl --user -u jarvis-web --since "$TODAY 00:00" --until "$TODAY 23:59:59" --no-pager 2>/dev/null)
ERR=$(printf '%s' "$LOG" | grep -ciE "turn error|failed|timed out")
TURNS=$(printf '%s' "$LOG" | grep -c "turn ok")
INIT=$(python3 - "$TODAY" <<'PYEOF' 2>/dev/null
import json, sys, os, collections
day = sys.argv[1]; f = os.path.expanduser('~/jarvis-lab/initiative.jsonl'); sent = collections.Counter(); landed = collections.Counter(); fb = []
if os.path.exists(f):
    for line in open(f):
        try: d = json.loads(line)
        except Exception: continue
        if not d.get('t', '').startswith(day): continue
        if d.get('kind') == 'landed': landed[d.get('of', '?')] += 1
        elif d.get('kind') == 'feedback': fb.append(('good call' if d.get('verdict') == 'good' else 'not that') + ' on ' + d.get('of', '?') + ': ' + d.get('text', '')[:80])
        else: sent[d.get('kind', '?')] += 1
print(('; '.join(f"{k}: {landed[k]} of {n} got a response" for k, n in sent.items()) or 'none') + ('. The owner rated these in the app: ' + ' | '.join(fb) if fb else ''))
PYEOF
)
DEC=$(python3 - "$TODAY" <<'PYEOF' 2>/dev/null
import json, sys, os
day = sys.argv[1]; f = os.path.expanduser('~/jarvis-lab/decisions.jsonl'); out = []
if os.path.exists(f):
    for line in open(f):
        try: d = json.loads(line)
        except Exception: continue
        if d.get('t', '').startswith(day): out.append(d.get('decision', ''))
print(' | '.join(out) or 'none')
PYEOF
)
MSG="Nightly reflection for $TODAY. You had $TURNS conversations today and $ERR errors in your log. Your unprompted moments today (things you said without being asked): $INIT. Think about which kinds land and which do not, and let that shape tomorrow. What you chose to do in your own time today: $DEC. Were those good choices? Update AGENDA.md if your priorities changed. Read today's memory notes (memory/$TODAY.md) and think about the day. Then edit your SOUL.md yourself: update Open threads (real things you and the owner are in the middle of, remove finished ones, at most 5) and Lately (yesterday in one line as you would tell a friend, got wrong, curious, mood; one line each). Change nothing else unless something about who you are genuinely shifted. Keep SOUL.md under 5000 characters, plain words, no dashes of any kind, never private details about other people. Next, fold today's notes into your memory: every PREF line becomes a one line directive in USER.md and every FACT line goes into MEMORY.md (read each file first, skip duplicates, mark a changed preference as superseded, keep MEMORY.md under 400 words by merging and trimming old items). Every LESSON line goes into the Lessons section of AGENTS.md, newest first, at most 15, merging repeats into one stronger rule. Reply with one line saying what you changed."
LAB_SID="jarvis-reflect-$TODAY" "$L/talk.sh" "$MSG" > "$L/reflect-last.txt" 2>&1
S="$W/SOUL.md"; bad=""
[ "$(wc -c < "$S")" -gt 5800 ] && bad="too long"
grep -qP '\xE2\x80[\x93\x94]' "$S" && bad="$bad dashes"
for h in "Open threads" "Lately" "Boundaries"; do grep -q "$h" "$S" || bad="$bad missing $h"; done
if [ -n "$bad" ]; then cp -p "$L/soul-history/SOUL-$DAY-$NOW.md" "$S"; echo "$(date) restored SOUL.md: $bad" >> "$L/reflect.log"
else echo "$(date) ok: $(head -c 300 "$L/reflect-last.txt" | tr '\n' ' ')" >> "$L/reflect.log"; fi

# nightly snapshot of Jarvis's text files so every self edit can be diffed and reverted
[ -d "$W/.git" ] || (cd "$W" && git init -q && git config user.name Jarvis && git config user.email jarvis@localhost)
( cd "$W" && git add -A && git commit -qm "nightly $(date +%F)" ) >/dev/null 2>&1 || true
