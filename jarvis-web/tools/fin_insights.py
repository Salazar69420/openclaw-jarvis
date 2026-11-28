"""Spending patterns across both CIBC accounts (chequing debit + Visa credit card) -> insights.md for Jarvis.
Usage: python fin_insights.py <finance dir>   (reads ledger.csv, writes insights.md)"""
import csv, sys, os, re, collections, datetime as dt, statistics as st
D = sys.argv[1]
R = [dict(r, amount=float(r['amount'])) for r in csv.DictReader(open(os.path.join(D, 'ledger.csv'), encoding='utf-8'))]
today = max(r['date'] for r in R)
NOT_SPEND = {'Card payment / transfer', 'Income: pay', 'Income: deposits and benefits', 'Family support in', 'Loan in (borrowed)', 'E-transfer in', 'Income / deposit', 'Refund / cashback', 'Loan repaid'}
def spend(r): return r['amount'] < 0 and r['category'] not in NOT_SPEND
def mon(d): return d[:7]
cur = mon(today); full = sorted({mon(r['date']) for r in R if mon(r['date']) < cur}, reverse=True)[:3]
def merch(desc):
    d = re.sub(r'^(Point of Sale - (Visa Debit|Interac) )?(VISA DEBIT |INTL VISA DEB )?(RETAIL PURCHASE |PURCHASE )?', '', desc, flags=re.I)
    d = re.sub(r'#\s*\d+.*|\d{6,}.*|\*\S+', '', d).strip()
    d = re.sub(r'\s+', ' ', d)[:28].upper().strip()
    return d or '(DEBIT CARD, NO SHOP NAME)'
L = [f'# Money patterns (both accounts: chequing debit and Visa credit card)', '', f'Data up to {today}. Full months used for averages: {", ".join(reversed(full))}. Card payments, transfers between his own accounts, income and loans are left out of spending.', '']
# 1. typical month
by = collections.defaultdict(float); acct = collections.defaultdict(float)
for r in R:
    if spend(r) and mon(r['date']) in full: by[r['category']] += -r['amount']; acct[r['account']] += -r['amount']
n = len(full) or 1
oneoff = {'Car purchase'}
L += ['## A typical month (average of the last full months)', '', '| Category | Per month |', '|---|---|']
for c, v in sorted(by.items(), key=lambda x: -x[1]):
    L.append(f'| {c}{" (one-off)" if c in oneoff else ""} | {v / n:,.0f} |')
reg = sum(v for c, v in by.items() if c not in oneoff) / n
L += [f'| **Regular spending (no one-offs)** | **{reg:,.0f}** |', '', f'Split by account: chequing/debit {acct["Chequing"] / n:,.0f} a month, Visa card {acct["Visa card"] / n:,.0f} a month.', '']
# 2. income vs out
L += ['## Money in vs money out', '', '| Month | Pay | Other in | Regular spending | One-offs | Net |', '|---|---|---|---|---|---|']
for m in sorted({mon(r['date']) for r in R}, reverse=True)[:4]:
    pay = sum(r['amount'] for r in R if mon(r['date']) == m and r['category'] == 'Income: pay')
    oth = sum(r['amount'] for r in R if mon(r['date']) == m and r['category'] in ('Income: deposits and benefits', 'Family support in', 'Loan in (borrowed)', 'Refund / cashback', 'Income / deposit', 'E-transfer in'))
    sp = sum(-r['amount'] for r in R if mon(r['date']) == m and spend(r) and r['category'] not in oneoff)
    one = sum(-r['amount'] for r in R if mon(r['date']) == m and spend(r) and r['category'] in oneoff)
    L.append(f'| {m}{" (so far)" if m == cur else ""} | {pay:,.0f} | {oth:,.0f} | {sp:,.0f} | {one:,.0f} | {pay + oth - sp - one:,.0f} |')
L.append('')
# 3. habits (last 90 days)
c90 = (dt.date.fromisoformat(today) - dt.timedelta(days=90)).isoformat(); weeks = 90 / 7
hab = collections.defaultdict(list)
for r in R:
    if r['date'] >= c90 and spend(r): hab[r['category']].append(-r['amount'])
L += ['## Habits (last 90 days)', '', '| Habit | Visits a week | Average spend | Per month |', '|---|---|---|---|']
for c in ['Coffee', 'Eating out', 'Dollar store', 'Cannabis / alcohol', 'Groceries', 'Gas', 'Games', 'AI and tech']:
    v = hab.get(c, [])
    if v: L.append(f'| {c} | {len(v) / weeks:.1f} | {st.mean(v):,.2f} | {sum(v) / 3:,.0f} |')
small = [x for c, v in hab.items() for x in v if x < 15]
L += ['', f'Small buys under 15 dollars: {len(small)} in 90 days ({len(small) / weeks:.0f} a week), {sum(small) / 3:,.0f} a month together.', '']
# 4. top places
tm = collections.Counter(); tc = collections.Counter()
for r in R:
    if r['date'] >= c90 and spend(r) and r['category'] not in ('Rent', 'Car purchase', 'E-transfer out', 'Cash (ATM)', 'Fees'): k = merch(r['description']); tm[k] += -r['amount']; tc[k] += 1
L += ['## Top places (last 90 days)', '', '| Place | Visits | Total |', '|---|---|---|'] + [f'| {k} | {tc[k]} | {v:,.0f} |' for k, v in tm.most_common(10)] + ['']
# 5. weekday pattern
wd = collections.defaultdict(float)
for r in R:
    if r['date'] >= c90 and spend(r) and r['category'] in ('Coffee', 'Eating out', 'Dollar store', 'Cannabis / alcohol', 'Shopping', 'Games'):
        wd[dt.date.fromisoformat(r['date']).strftime('%a')] += -r['amount']
if wd:
    top = sorted(wd.items(), key=lambda x: -x[1])
    L += [f'Day of week for treats (coffee, eating out, dollar store, cannabis, shopping, games): highest on {top[0][0]} ({top[0][1]:,.0f} in 90 days), lowest on {top[-1][0]} ({top[-1][1]:,.0f}). Note: the bank posts weekend card buys on Monday, so Monday looks bigger than it is.', '']
# 6. fees all time
fees = [r for r in R if r['category'] == 'Fees' and r['amount'] < 0]
fy = collections.defaultdict(float)
for r in fees: fy[r['date'][:4]] += -r['amount']
L += ['## Bank fees', '', 'By year: ' + ', '.join(f'{y}: {v:,.2f}' for y, v in sorted(fy.items())) + '. Types: ' + ', '.join(f'{k} x{n2}' for k, n2 in collections.Counter(re.sub(r'Branch Transaction |\$.*|\d.*', '', r['description']).strip()[:30] for r in fees).most_common(5)) + '.', '']
# 7. card
cp = sum(r['amount'] for r in R if r['account'] == 'Visa card' and r['date'] >= c90 and r['category'] == 'Card payment / transfer')
cs = sum(-r['amount'] for r in R if r['account'] == 'Visa card' and r['date'] >= c90 and r['amount'] < 0 and r['category'] != 'Card payment / transfer')
L += ['## Visa card', '', f'Last 90 days: charged {cs:,.0f}, paid off {cp:,.0f}, so the balance grew by about {cs - cp:,.0f}' if cs > cp else f'Last 90 days: charged {cs:,.0f}, paid off {cp:,.0f}.', '']
open(os.path.join(D, 'insights.md'), 'w', encoding='utf-8').write('\n'.join(L) + '\n'); print('\n'.join(L))
