"""Payday payback line for Jarvis (p213). Rebuilds the money files from the raw statements, reads who is still owed,
and prints one short line from the plan in finance/payday.json. Prints nothing when there is nothing to say.
PAYDAY_TODAY=YYYY-MM-DD overrides today (for tests); PAYDAY_DRY=1 skips the rebuild and does not save state."""
import json, os, re, subprocess, datetime as dt
F = os.path.expanduser('~/.openclaw/workspace/finance')
dry = os.environ.get('PAYDAY_DRY') == '1'
if not dry:
    subprocess.run(['bash', os.path.expanduser('~/jarvis-web/tools/finance_rebuild.sh'), F], capture_output=True, timeout=50)
owed = {}
txt = open(os.path.join(F, 'summary.md'), encoding='utf-8').read().split('## What he owes', 1)
if len(txt) > 1:
    for m in re.finditer(r'^\| (.+?) \| (-?[\d,.]+) \|', txt[1].split('\n## ', 1)[0], re.M):
        owed[m.group(1).strip().lower()] = float(m.group(2).replace(',', ''))
pf = os.path.join(F, 'payday.json')
plan = json.load(open(pf, encoding='utf-8'))
today = os.environ.get('PAYDAY_TODAY') or dt.date.today().isoformat()
parts = []
for p in plan.get('pay', []):
    w = p['who'].lower(); left = owed.get(w, 0.0)
    if today < p.get('from', '') or left <= 0.5: continue
    if p.get('when') == 'second' and dt.date.fromisoformat(today).day < 20: continue  # only the end of month pay (the 30th), not the 15th
    amt = left if str(p['amount']) == 'all' else min(float(p['amount']), left)
    after = left - amt
    parts.append(f"${amt:,.0f} to {w.title()}" + (", that clears him" if after < 1 else f", ${after:,.0f} left after"))
for x in plan.get('extra', []):  # one-off payments on a given payday
    if x.get('on') == today: parts.append(x['text'])
if parts:
    print('Payday: ' + '; '.join(parts) + '.')
elif owed and all(v <= 0.5 for v in owed.values()) and not plan.get('celebrated'):
    print('Payday, and everyone is paid back. Nice work.')
    if not dry:
        plan['celebrated'] = True; json.dump(plan, open(pf, 'w', encoding='utf-8'), indent=1); os.chmod(pf, 0o600)
