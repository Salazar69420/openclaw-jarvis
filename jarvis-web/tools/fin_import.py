"""p214: import one uploaded file into Jarvis's money files if it is a CIBC CSV export. Prints one JSON line:
{"bank": false} for anything else, or {"bank": true, "account": "chequing"|"visa", "new": N, "through": "YYYY-MM-DD", "dup": bool}.
Also records the last upload per account in finance/.uploads.json (used for the 'send me your statements' nudge)."""
import sys, os, re, json, csv, subprocess, datetime as dt
f = sys.argv[1]
F = os.environ.get('FIN_DIR') or os.path.expanduser('~/.openclaw/workspace/finance'); T = os.path.expanduser('~/jarvis-web/tools')
try:
    lines = [l for l in open(f, encoding='utf-8-sig', errors='replace') if l.strip()][:5]
except Exception:
    print(json.dumps({'bank': False})); sys.exit(0)
if not lines or not all(re.match(r'^\d{4}-\d\d-\d\d,', l) for l in lines):
    print(json.dumps({'bank': False})); sys.exit(0)
acct = 'visa' if re.search(r'\d{4}\*{4,}\d{4}', lines[0]) else 'chequing'
led = os.path.join(F, 'ledger.csv')
n0 = sum(1 for _ in open(led, encoding='utf-8')) if os.path.exists(led) else 1
out = subprocess.run(['python3', os.path.join(T, 'finance_build.py'), '--merge', F, f], capture_output=True, text=True, timeout=120)
if out.returncode:
    print(json.dumps({'bank': True, 'account': acct, 'error': (out.stderr or 'import failed').strip().split('\n')[-1][:200]})); sys.exit(0)
subprocess.run(['python3', os.path.join(T, 'fin_insights.py'), F], capture_output=True, timeout=120)
n1 = sum(1 for _ in open(led, encoding='utf-8'))
through = max((r[0] for r in csv.reader(open(f, encoding='utf-8-sig', errors='replace')) if r and re.match(r'^\d{4}-\d\d-\d\d$', r[0])), default='')
uf = os.path.join(F, '.uploads.json')
try: st = json.load(open(uf))
except Exception: st = {}
st[acct] = {'at': dt.datetime.now().isoformat(timespec='minutes'), 'through': through}
json.dump(st, open(uf, 'w')); os.chmod(uf, 0o600)
for x in os.listdir(F):
    if x.endswith(('.csv', '.md')): os.chmod(os.path.join(F, x), 0o600)
print(json.dumps({'bank': True, 'account': acct, 'new': max(0, n1 - n0), 'through': through, 'dup': 'archived' not in out.stdout}))
