# Waits for the owner's next text to the Jarvis number, read from Twilio's message log (the webhook is untouched).
# Usage: sms_wait.py <unix_since> <timeout_s>. Prints only the reply text. Keys are read here and never printed.
import json, os, re, sys, time, base64, urllib.request, email.utils
home = os.path.expanduser('~'); env = open(home + '/jarvis-calls/.env.local').read()
g = lambda k: (re.search('^' + k + '=(.*)$', env, re.M) or [None, ''])[1].strip()
sid, tok = g('TWILIO_ACCOUNT_SID'), g('TWILIO_AUTH_TOKEN'); cfg = json.load(open(home + '/jarvis-calls/config.json'))
owner, num = cfg.get('owner_number'), cfg.get('sms_from') or ''
since, deadline = float(sys.argv[1]), time.time() + float(sys.argv[2])
auth = 'Basic ' + base64.b64encode(f'{sid}:{tok}'.encode()).decode()
url = f'https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json?' + urllib.parse.urlencode({'To': num, 'From': owner, 'PageSize': 20}) if hasattr(urllib, 'parse') else None
import urllib.parse
url = f'https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json?' + urllib.parse.urlencode({'To': num, 'From': owner, 'PageSize': 20})
while time.time() < deadline:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'Authorization': auth}), timeout=20) as r: msgs = json.load(r).get('messages', [])
        new = [m for m in msgs if m.get('direction') == 'inbound' and email.utils.parsedate_to_datetime(m['date_created']).timestamp() > since]
        if new:
            m = sorted(new, key=lambda m: email.utils.parsedate_to_datetime(m['date_created']).timestamp())[0]
            print('REPLY at', email.utils.parsedate_to_datetime(m['date_created']).astimezone().strftime('%H:%M:%S') + ':', (m.get('body') or '').strip()[:300]); sys.exit(0)
    except Exception as e:
        print('poll error:', type(e).__name__, file=sys.stderr)
    time.sleep(20)
print('NO REPLY before timeout'); sys.exit(0)
