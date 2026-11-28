"""Builds Jarvis's money files from CIBC CSV exports (chequing and Visa): ledger.csv (every transaction, categorised) and summary.md.
Usage: python finance_build.py <chequing.csv> <card.csv> <outdir>"""
import csv, sys, re, os, collections, datetime as dt
CATS = [
 ('Fees', r'OVERDRAFT|SERVICE CHARGE|RETURNED PAYMENT FEE|MAINTENANCE FEE|\bNSF\b|INTEREST CHARGE|ANNUAL FEE|OVER LIMIT FEE'),
 ('Card payment / transfer', r'PAYMENT THANK YOU|PAIEMEN|PRE.?AUTHORIZED PAYMENT|PAYMENT REVERSAL|INTERNET TRANSFER|CIBC VISA|FULFILL REQUEST'),
 ('E-transfer out', r'E-TRANSFER'),
 ('Cash (ATM)', r'ATM WITHDRAWAL|Automated Banking Machine'),
 ('Coffee', r'TIM HORTONS|STARBUCKS|SECOND CUP'),
 ('Eating out', r"MCDONALD|PIZZA|UBEREATS|UBER\* EATS|DOORDASH|SKIPTHEDISHES|SHAWARMA|BURRITO|SUBWAY|A&W|WENDY|KFC|POPEYES|DOMINO|TACO BELL|CHIPOTLE|HARVEY|MARY BROWN|SQ \*"),
 ('Groceries', r'WAL-?MART|FRESHCO|NO FRILLS|FOOD BASICS|SOBEYS|LOBLAW|COSTCO|FARM BOY|SUPERSTORE|ZEHRS|FORTINOS|SAFEWAY|SAVE-ON|\bIGA\b|MAXI|PROVIGO|SHOPPERS FOOD'),
 ('Dollar store', r'DOLLARAMA'),
 ('Cannabis / alcohol', r'CANNABIS|LCBO|BEER STORE|SAQ|BC LIQUOR'),
 ('Gas', r'SHELL|ESSO|PETRO-?CANADA|PIONEER|CITY GAS|ULTRAMAR|HUSKY'),
 ('Transport', r'UBER CANADA/UBERTRIP|UBERTRIP|PRESTO|HOPP|HONK PARKING|ENTERPRISE|POPARIDE|BIRD\*|MTO SERVICEON|GO TRANSIT|PARKING|UBER \*TRIP'),
 ('AI and tech', r'DEEPSEEK|DEEPSEE|DEEPSEERWEA|SQSP|RETELLAI|APPLE\.C|OPENROUTER|ANTHROPIC|OPENAI|MOONSHOT|SUNO|HETZNER|TWILIO|ELEVENLABS|GOOGLE|APPLE\.COM|GITHUB|CURSOR|VERCEL'),
 ('Games', r'STEAM'),
 ('Shopping', r'AMAZON|AMZN|WINNERS|KLARNA|SHOPPERS|REXALL|COLUMBIA|BEST BUY'),
 ('Car / driving', r'CAR INSURANCE|AUTO INSURANCE|INSURANCE|CANADIAN TIRE|JIFFY LUBE|MIDAS'),
 ('Gym', r'FIT4LESS|GOODLIFE'),
 ('Phone / internet', r'ROGERS|BELL|FIDO|FREEDOM|KOODO|VIRGIN'),
 ('School', r'UNIV|UNIVERSITY'),
]
CATS = [(c, re.compile(p, re.I)) for c, p in CATS]
MEMO = [('Car purchase', r'E-TRANSFER \d+ .*\bcar\b'), ('Rent', r'E-TRANSFER \d+ .*(landlord|rent)'), ('Car / driving', r'E-TRANSFER \d+ .*(driving|insurance|mechanic)')]
MEMO = [(c, re.compile(p, re.I)) for c, p in MEMO]
PEOPLE = {}  # name -> family | loan  (from finance/people.md: "- sam: loan")
def cat(desc, credit, date=''):
    if re.search(r'E-TRANSFER', desc, re.I):
        nm = re.sub(r'^.*E-TRANSFER \d+\s*', '', desc).strip().lower()
        for who, pr in PEOPLE.items():
            if who and who in nm and (not pr['since'] or date >= pr['since']):
                if pr['role'] == 'family': return 'Family support in' if credit else 'Sent to family'
                if pr['role'] == 'loan': return 'Loan in (borrowed)' if credit else 'Loan repaid'
        if not credit:
            for c, r in MEMO:
                if r.search(desc): return c
    if credit:
        if re.search(r'SERVICE CHARGE DISCOUNT', desc, re.I): return 'Fees'
        if re.search(r'Wage|salary|Electronic Funds Transfer PAY', desc, re.I): return 'Income: pay'
        if re.search(r'E-TRANSFER', desc, re.I): return 'E-transfer in'
        if re.search(r'PAYMENT THANK YOU|PAIEMEN|PRE.?AUTHORIZED PAYMENT|INTERNET TRANSFER|FULFILL REQUEST', desc, re.I): return 'Card payment / transfer'
        if re.search(r'RETURN|REFUND|CASHBACK|REMISE', desc, re.I): return 'Refund / cashback'
        if re.search(r'DEPOSIT', desc, re.I): return 'Income: deposits and benefits'
        return 'Income / deposit'
    if re.search(r'Point of Sale - Interac RETAIL PURCHASE', desc, re.I) and not any(r.search(desc) for c, r in CATS[4:]): return 'Other (debit, no shop name)'
    for c, r in CATS:
        if r.search(desc): return c
    return 'Income / deposit' if credit else 'Other'
def money(x):
    try: return float(x)
    except: return 0.0
rows = []
MERGE = sys.argv[1] == '--merge'
_pd = sys.argv[2] if MERGE else sys.argv[3]
try:
    for line in open(os.path.join(_pd, 'people.md'), encoding='utf-8'):
        m3 = re.match(r'\s*[-*]\s*(.+?):\s*(family|loan)\b(.*)$', line, re.I)
        if m3:
            sn = re.search(r'since (\d{4}-\d\d-\d\d)', m3.group(3)); ew = re.search(r'repaid elsewhere\s*\$?([\d,.]+)', m3.group(3), re.I)
            ow = re.search(r'owed\s*\$?([\d,.]+)\s+as of (\d{4}-\d\d-\d\d)', m3.group(3), re.I)
            since = sn.group(1) if sn else ''
            if ow: since = (dt.date.fromisoformat(ow.group(2)) + dt.timedelta(days=1)).isoformat()
            PEOPLE[m3.group(1).strip().lower()] = {'role': m3.group(2).lower(), 'since': since, 'elsewhere': float(ew.group(1).replace(',', '')) if ew else 0.0, 'owed': float(ow.group(1).replace(',', '')) if ow else None}
except FileNotFoundError: pass
if MERGE:
    od0 = sys.argv[2]
    try:
        for r in csv.DictReader(open(os.path.join(od0, 'ledger.csv'), encoding='utf-8')): r['amount'] = float(r['amount']); r['category'] = cat(r['description'], r['amount'] > 0, r['date']); rows.append(r)
    except FileNotFoundError: pass
    sources = []
    for f in sys.argv[3:]:
        first = next((l for l in open(f, encoding='utf-8-sig') if l.strip()), '')
        sources.append((f, 'Visa card' if re.search(r'\d{4}\*{4,}\d{4}', first) else 'Chequing'))
    import hashlib, shutil
    sd = os.path.join(od0, 'statements'); os.makedirs(sd, mode=0o700, exist_ok=True)
    have = {hashlib.sha256(open(os.path.join(sd, x), 'rb').read()).hexdigest() for x in os.listdir(sd) if x.endswith('.csv')}
    for f, acct in sources:
        if os.path.dirname(os.path.abspath(f)) == os.path.abspath(sd): continue
        h = hashlib.sha256(open(f, 'rb').read()).hexdigest()
        if h in have: continue
        base = f"{dt.date.today()}_cibc-{'visa' if acct == 'Visa card' else 'chequing'}"; dst = os.path.join(sd, base + '.csv'); k = 2
        while os.path.exists(dst): dst = os.path.join(sd, f'{base}-{k}.csv'); k += 1
        shutil.copyfile(f, dst); os.chmod(dst, 0o600); have.add(h); print('archived', os.path.basename(dst))
    sys.argv = [sys.argv[0], '', '', od0]
else:
    sources = [(sys.argv[1], 'Chequing'), (sys.argv[2], 'Visa card')]
have = collections.Counter((r['date'], r['account'], r['description'], round(float(r['amount']), 2)) for r in rows)  # existing ledger
added = 0
for path, acct in sources:
    inf = collections.Counter()
    for r in csv.reader(open(path, encoding='utf-8-sig')):
        if len(r) < 3 or not re.match(r'\d{4}-\d\d-\d\d', r[0]): continue
        out, inn = money(r[2]), money(r[3] if len(r) > 3 else '')
        desc = re.sub(r'\s+', ' ', r[1]).strip()
        k = (r[0], acct, desc, round(inn - out, 2)); inf[k] += 1
        if inf[k] <= have[k]: continue  # already in the ledger (same row seen that many times)
        added += 1
        rows.append({'date': r[0], 'account': acct, 'description': desc, 'amount': round(inn - out, 2), 'category': cat(desc, inn > 0 and out == 0, r[0])})
rows.sort(key=lambda x: x['date'], reverse=True)
od = sys.argv[3]; os.makedirs(od, exist_ok=True)
with open(os.path.join(od, 'ledger.csv'), 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=['date', 'account', 'description', 'amount', 'category']); w.writeheader(); w.writerows(rows)
# ---- summary ----
spendcats = ['Rent', 'Car purchase', 'Car / driving'] + [c for c, _ in CATS if c not in ('Card payment / transfer',)] + ['Sent to family', 'Other (debit, no shop name)', 'Other']
def month(d): return d[:7]
months = sorted({month(r['date']) for r in rows}, reverse=True)[:4]
by = collections.defaultdict(float); fees = collections.defaultdict(float); income = collections.defaultdict(float)
for r in rows:
    m = month(r['date'])
    if m not in months: continue
    if r['amount'] < 0 and r['category'] in spendcats: by[(m, r['category'])] += -r['amount']
    if r['category'] == 'Fees': fees[m] += -r['amount']
    if r['account'] == 'Chequing' and r['amount'] > 0 and r['category'].startswith(('Income', 'E-transfer in', 'Family support', 'Loan in')): income[(m, r['category'])] += r['amount']
L = ['# Money summary (from CIBC exports)', '', f'Built {dt.date.today()}. Data: chequing {min((r["date"] for r in rows if r["account"]=="Chequing"), default="none")} to {max((r["date"] for r in rows if r["account"]=="Chequing"), default="none")}, Visa card {min((r["date"] for r in rows if r["account"]=="Visa card"), default="none")} to {max((r["date"] for r in rows if r["account"]=="Visa card"), default="none")}. The full list is ledger.csv (amount: minus = money out).', '',
     'Rules for Jarvis: track and explain his money, spot fees, subscriptions and trends, keep it short with one takeaway. Never give investment advice (what to buy, sell or invest in). Card payments and transfers between his own accounts are not spending.', '',
     '## Spending by month and category (CAD)', '', '| Category | ' + ' | '.join(months) + ' |', '|---|' + '---|' * len(months)]
for c in spendcats:
    vals = [by.get((m, c), 0) for m in months]
    if sum(vals) > 0: L.append(f'| {c} | ' + ' | '.join(f'{v:,.2f}' for v in vals) + ' |')
tot = [sum(by.get((m, c), 0) for c in spendcats) for m in months]
L.append('| **Total spending** | ' + ' | '.join(f'**{v:,.2f}**' for v in tot) + ' |')
for ic in ['Income: pay', 'Income: deposits and benefits', 'Family support in', 'Loan in (borrowed)', 'E-transfer in', 'Income / deposit']:
    vals = [income.get((m, ic), 0) for m in months]
    if sum(vals) > 0: L.append(f'| In: {ic} | ' + ' | '.join(f'{v:,.2f}' for v in vals) + ' |')
L.append('| of which bank fees | ' + ' | '.join(f'{fees.get(m,0):,.2f}' for m in months) + ' |')
bud = {}
try:
    for line in open(os.path.join(od, 'budget.md'), encoding='utf-8'):
        m2 = re.match(r'\s*[-*]\s*(.+?):\s*\$?([\d,.]+)', line)
        if m2: bud[m2.group(1).strip().lower()] = float(m2.group(2).replace(',', ''))
except FileNotFoundError: pass
if bud and months:
    m0 = months[0]; L += ['', f'## Budget vs actual, {m0} so far', '', '| Category | Budget | Spent | Left |', '|---|---|---|---|']
    for c in spendcats:
        b = bud.get(c.lower())
        if b is None: continue
        sp = by.get((m0, c), 0); L.append(f'| {c} | {b:,.2f} | {sp:,.2f} | {b - sp:,.2f}{" OVER" if sp > b else ""} |')
owe = collections.defaultdict(float)
for r in rows:
    if r['category'] in ('Loan in (borrowed)', 'Loan repaid'):
        nm = re.sub(r'^.*E-TRANSFER \d+\s*', '', r['description']).strip().lower()
        who = next((w for w in PEOPLE if w in nm), nm)
        owe[who] += float(r['amount'])
for w, pr in PEOPLE.items():
    if pr['role'] == 'loan': owe[w] = owe.get(w, 0.0) - pr['elsewhere'] + (pr['owed'] or 0.0)
if owe:
    L += ['', '## What he owes (loans from friends, minus what he paid back)', '', '| Person | Still owed |', '|---|---|'] + [f'| {w.title()} | {v:,.2f} |' for w, v in owe.items()]
# subscriptions / recurring
cut = (dt.date.today() - dt.timedelta(days=100)).isoformat()
sub = collections.defaultdict(list)
for r in rows:
    if r['date'] >= cut and r['amount'] < 0 and r['category'] in ('AI and tech', 'Gym', 'Phone / internet', 'Games'):
        key = re.sub(r'\d{6,}.*|\*\S+|\s+\d+(\.\d+)? (USD|EUR).*', '', r['description'].upper())
        key = re.sub(r'POINT OF SALE - VISA DEBIT|INTL VISA DEB RETAIL PURCHASE|VISA DEBIT RETAIL PURCHASE|ELECTRONIC FUNDS TRANSFER PREAUTHORIZED DEBIT', '', key).strip()[:40]
        sub[key].append(-r['amount'])
L += ['', '## Subscriptions and tech (last ~100 days)', '', '| Merchant | Charges | Total |', '|---|---|---|']
for k, v in sorted(sub.items(), key=lambda x: -sum(x[1]))[:15]: L.append(f'| {k} | {len(v)} | {sum(v):,.2f} |')
# fees detail
L += ['', '## Bank fees (last ~100 days)', '']
for r in rows:
    if r['date'] >= cut and r['category'] == 'Fees' and r['amount'] < 0: L.append(f'- {r["date"]} {r["account"]}: {r["description"][:70]} ({-r["amount"]:.2f})')
# top merchants last 30 days
c30 = (dt.date.today() - dt.timedelta(days=30)).isoformat(); tm = collections.Counter(); tc = collections.Counter()
for r in rows:
    if r['date'] >= c30 and r['amount'] < 0 and r['category'] in spendcats:
        k = re.sub(r'#\s*\d+.*|\d{6,}.*', '', r['description'].upper().replace('POINT OF SALE - VISA DEBIT VISA DEBIT RETAIL PURCHASE', '')).strip()[:32]; tm[k] += -r['amount']; tc[k] += 1
L += ['', '## Top places, last 30 days', '', '| Where | Visits | Total |', '|---|---|---|'] + [f'| {k} | {tc[k]} | {v:,.2f} |' for k, v in tm.most_common(12)]
open(os.path.join(od, 'summary.md'), 'w', encoding='utf-8').write('\n'.join(L) + '\n')
print('rows', len(rows), 'added', added, 'months', months)
print('\n'.join(L[:40]))
