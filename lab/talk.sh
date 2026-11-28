#!/bin/bash
# Sends one message to Jarvis's brain in a private side session (same workspace and memory files, separate conversation;
# nothing reaches the owner). Used by the nightly reflection. Usage: talk.sh "message"   (LAB_SID=name picks the session)
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
SID="lab-$(date +%Y%m%d)"; [ -n "${LAB_SID:-}" ] && SID="$LAB_SID"
HDR="[lab] This is a private maintenance chat. The owner is not here and will not see this. Do not use tools that reach the owner or anyone else (no phone, texts, notifications, calls, camera moves, laptop speaker). Answer as yourself."
out=$(timeout 150 openclaw agent --session-id "$SID" --message "$HDR $1" --json --timeout 120 --model deepseek/deepseek-flash 2>/dev/null)
printf "%s" "$out" | python3 -c "
import json,sys
s=sys.stdin.read(); i=s.find('{'); j=s.rfind('}')
try:
  d=json.loads(s[i:j+1]); p=(d.get('result') or {}).get('payloads') or []
  t='\n'.join(x.get('text','') for x in p if x and x.get('text')).strip() or ((d.get('result') or {}).get('meta') or {}).get('finalAssistantVisibleText','')
  print(t or '(no reply)')
except Exception as e: print('(could not read reply:', e, s[-300:], ')')
"
