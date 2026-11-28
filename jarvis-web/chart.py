"""Jarvis chart renderer v2 (2026-11-24, owner request: "charts done and shown in a way better format and better, easy data readability").
python3 chart.py job.json out.png
job = {title, type: line|bar|hbar, labels: [...], series: [{name, values: [...]}], unit, subtitle, hero}
Readable from across the room: big type, every value labelled when there are few, the change at a glance (first to
last, with an up or down colour), min and max marked on lines, long labels drawn as horizontal bars, negative values
drawn below zero in red, series names at the line ends instead of a legend. Dark card that matches the Jarvis UI."""
import json, sys, os, datetime
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib import font_manager
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
for f in ('Inter-Regular.ttf', 'Inter-SemiBold.ttf'):
    p = os.path.join(HERE, 'fonts', f)
    if os.path.exists(p): font_manager.fontManager.addfont(p)
FAM = 'Inter' if any(f.name == 'Inter' for f in font_manager.fontManager.ttflist) else 'DejaVu Sans'
plt.rcParams['font.family'] = FAM

BG, TX, MU, FAINT = '#101214', '#F2F1EC', '#A3A29C', '#5E5D58'
COLORS = ['#C9F07A', '#7FB0FF', '#F2B36D', '#E58FD6']
UP, DOWN = '#8FD6A8', '#FF7A85'

job = json.load(open(sys.argv[1], encoding='utf-8'))
out = sys.argv[2]
title = str(job.get('title') or 'Chart')[:70]
labels = [str(x)[:28] for x in job.get('labels') or []]
series = [s for s in (job.get('series') or []) if s.get('values')][:4]
unit = str(job.get('unit') or '')[:16]
sub = str(job.get('subtitle') or '')[:110]
n = len(labels)
want = str(job.get('type', 'line')).lower()
kind = 'hbar' if want.startswith('hbar') or (want.startswith('bar') and n <= 12 and max((len(l) for l in labels), default=0) > 9) else ('bar' if want.startswith('bar') else 'line')
SUFFIX = unit in ('%', '°C', '°F', '°', 'x')
PREFIX = unit in ('$', 'CA$', 'US$', '€', '£', '₹')

def num(v):
    a = abs(v)
    s = f'{v / 1e9:,.1f}B' if a >= 1e9 else f'{v / 1e6:,.1f}M' if a >= 1e6 else f'{v / 1e3:,.1f}K' if a >= 1e4 else f'{v:,.0f}' if a >= 100 or float(v).is_integer() else f'{v:,.2f}' if (PREFIX or a < 1) and unit != '%' else f'{v:,.1f}'
    return s.replace('.0B', 'B').replace('.0M', 'M').replace('.0K', 'K')
def fmt(v):
    s = num(float(v))
    if PREFIX: return ('-' if v < 0 else '') + unit + s.lstrip('-')
    return s + (unit if SUFFIX else (' ' + unit if unit else ''))

fig = plt.figure(figsize=(9, 5.4), dpi=200, facecolor=BG)
top_band = 0.80 if len(series) <= 1 or kind != 'line' else 0.80
ax = fig.add_axes([0.075 if kind != 'hbar' else 0.26, 0.12, 0.86 if kind != 'hbar' else 0.68, top_band - 0.12 - 0.06], facecolor=BG)
for side in ('top', 'right', 'left'): ax.spines[side].set_visible(False)
ax.spines['bottom'].set_color('white'); ax.spines['bottom'].set_alpha(0.14)
ax.tick_params(colors=MU, labelsize=11, length=0, pad=7)
ax.set_axisbelow(True)
allv = np.array([v for s in series for v in s['values']], dtype=float) if series else np.array([0.0])
lo, hi = float(allv.min()), float(allv.max()); span = (hi - lo) or abs(hi) or 1

if kind == 'line':
    x = np.arange(n); ax.yaxis.grid(True, color='white', alpha=0.06, linewidth=0.9)
    for i, s in enumerate(series):
        y = np.array(s['values'], dtype=float); c = COLORS[i]
        ax.plot(x, y, color=c, linewidth=3 if i == 0 else 2.2, solid_capstyle='round', zorder=3)
        if i == 0 and len(series) == 1:
            ax.fill_between(x, y, lo - span * 0.15, color=c, alpha=0.10, zorder=2, linewidth=0)
            if n <= 12:
                for j, v in enumerate(y): ax.text(j, v + span * 0.05, fmt(v), ha='center', va='bottom', color=TX if j == n - 1 else MU, fontsize=10.5, zorder=5)
            else:
                for j in {int(np.argmax(y)), int(np.argmin(y))}:
                    ax.scatter([j], [y[j]], s=30, color=c, zorder=4, edgecolors=BG, linewidths=1.5)
                    ax.text(j, y[j] + (span * 0.05 if j == int(np.argmax(y)) else -span * 0.07), ('high ' if j == int(np.argmax(y)) else 'low ') + fmt(y[j]), ha='center', va='bottom' if j == int(np.argmax(y)) else 'top', color=MU, fontsize=10, zorder=5)
        ax.scatter([x[-1]], [y[-1]], s=70, color=c, zorder=4, edgecolors=BG, linewidths=2.5)
        if len(series) > 1: ax.text(x[-1] + 0.15, y[-1], str(s.get('name') or f'Series {i + 1}')[:16], color=c, fontsize=11, va='center', fontweight='semibold')
    ax.set_ylim(lo - span * 0.15, hi + span * 0.22)
    ax.set_xlim(-0.3 if n > 1 else -1, (n - 0.7 if len(series) <= 1 else n + 0.9) if n > 1 else 1)
    step = max(1, int(np.ceil(n / 8))); ax.set_xticks(x[::step]); ax.set_xticklabels(labels[::step])
    ax.yaxis.set_major_locator(matplotlib.ticker.MaxNLocator(4))
    ax.yaxis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: num(v)))
elif kind == 'bar':
    x = np.arange(n); k = len(series); w = 0.72 / k; ax.yaxis.grid(True, color='white', alpha=0.06, linewidth=0.9)
    for i, s in enumerate(series):
        y = np.array(s['values'], dtype=float); c = COLORS[i]
        cols = [(c if v >= 0 else DOWN) for v in y]
        alphas = [1.0 if (k > 1 or v == y.max()) else 0.62 for v in y]
        for j, v in enumerate(y):
            ax.bar(j - 0.36 + w * i + w / 2, v, width=w * 0.86, color=cols[j], alpha=alphas[j], zorder=3, linewidth=0)
            if n * k <= 16: ax.text(j - 0.36 + w * i + w / 2, v + (span * 0.025 if v >= 0 else -span * 0.025), fmt(v), ha='center', va='bottom' if v >= 0 else 'top', color=TX if (v == y.max() or k > 1) else MU, fontsize=10.5 if k == 1 else 9, zorder=4)
    ax.axhline(0, color='white', alpha=0.25, linewidth=1)
    ax.set_xlim(-0.6, n - 0.4); ax.set_ylim(min(0, lo - span * 0.12), max(0, hi + span * 0.15))
    step = max(1, int(np.ceil(n / 10))); ax.set_xticks(x[::step]); ax.set_xticklabels(labels[::step])
    ax.yaxis.set_major_locator(matplotlib.ticker.MaxNLocator(4))
    ax.yaxis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: num(v)))
else:  # horizontal bars, sorted, for long labels
    s = series[0]; pairs = sorted(zip(labels, [float(v) for v in s['values']]), key=lambda p: p[1])
    yl = [p[0] for p in pairs]; vals = np.array([p[1] for p in pairs]); yy = np.arange(len(vals))
    ax.barh(yy, vals, height=0.62, color=[COLORS[0] if v >= 0 else DOWN for v in vals], alpha=1, zorder=3, linewidth=0)
    for j, v in enumerate(vals): ax.text(v + (span * 0.015 if v >= 0 else -span * 0.015), j, fmt(v), va='center', ha='left' if v >= 0 else 'right', color=TX, fontsize=11, zorder=4)
    ax.set_yticks(yy); ax.set_yticklabels(yl, fontsize=11.5, color=TX); ax.set_xticks([])
    ax.spines['bottom'].set_visible(False); ax.axvline(0, color='white', alpha=0.25, linewidth=1)
    ax.set_xlim(min(0, vals.min() * 1.25), max(0, vals.max() * 1.22))

fig.text(0.075, 0.93, title, color=TX, fontsize=19, fontweight='semibold', va='center')
if sub: fig.text(0.075, 0.875, sub, color=MU, fontsize=11, va='center')
hero = job.get('hero')
first = series[0]['values'] if series else []
if hero is None and kind == 'line' and first: hero = fmt(float(first[-1]))
if hero: fig.text(0.94, 0.93, str(hero)[:16], color=COLORS[0], fontsize=22, fontweight='semibold', ha='right', va='center')
if kind != 'hbar' and len(series) == 1 and len(first) >= 2 and float(first[0]) != 0:  # the change at a glance
    ch = (float(first[-1]) - float(first[0])) / abs(float(first[0])) * 100
    fig.text(0.94, 0.873, f"{'+' if ch >= 0 else '-'}{abs(ch):,.0f}% since {labels[0] if labels else 'start'}", color=UP if ch >= 0 else DOWN, fontsize=11.5, ha='right', va='center', fontweight='semibold')
if len(series) > 1 and kind == 'bar':
    for i, s in enumerate(series):
        fig.patches.append(matplotlib.patches.FancyBboxPatch((0.075 + i * 0.2, 0.805), 0.014, 0.022, boxstyle='round,pad=0,rounding_size=0.004', transform=fig.transFigure, facecolor=COLORS[i], edgecolor='none'))
        fig.text(0.095 + i * 0.2, 0.815, str(s.get('name') or f'Series {i + 1}')[:20], color=TX, fontsize=11, va='center')
fig.text(0.94, 0.03, 'Jarvis · ' + datetime.datetime.now().strftime('%b %-d, %-I:%M %p'), color=FAINT, fontsize=9, ha='right')
fig.savefig(out, facecolor=BG)
print('ok')
