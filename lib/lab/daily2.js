'use strict';
// Third-strategy search (batch D2, fixed Dec 8, 2026 before any of this data was looked at).
// Daily-bar rules on ETFs outside the Nasdaq trades the bot already runs (bonds, gold, small caps, sectors,
// emerging markets) plus two calendar/dip rules. Prices are dividend-adjusted (TLT pays monthly).
// Each rule is scored on 2016-2024 and, separately, on 2025-2026 (the 2-year window).
// Pass = 2016-2024: positive, t-stat >= 2, at most 3 losing years, beats holding SPY (total or Sharpe);
//        AND 2025-2026: positive. Holds are capped at 3 trading days (Devon's limit).
const path = require('path');
const C = require('./common');
const { score } = require('./strats');

const SYMS = ['SPY', 'QQQ', 'IWM', 'TNA', 'TLT', 'GLD', 'EEM', 'SMH', 'XLE', 'XLF', 'XLK', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB', 'UPRO'];
const SECTORS = ['XLE', 'XLF', 'XLK', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB'];
const FROM = '2015-01-02', START = '2016-01-04', SPLIT = '2025-01-01', END = '2026-12-05';
const COST = 0.0003; // per side; a little above SPY/QQQ for the thinner ETFs
const FILE = () => path.join(C.DIR, 'daily2.json.gz');

const ibs = (z, k) => (z.h[k] > z.l[k] ? (z.c[k] - z.l[k]) / (z.h[k] - z.l[k]) : null);
const sma = (z, k, n) => { if (k < n - 1) return null; let s = 0; for (let i = k - n + 1; i <= k; i++) { if (z.c[i] == null) return null; s += z.c[i]; } return s / n; };
function rsi2(z, k) { // Wilder RSI(2), seeded over the previous 20 days
  if (k < 22) return null;
  let up = 0, dn = 0;
  for (let i = k - 20; i <= k; i++) { const d = z.c[i] - z.c[i - 1]; const u = Math.max(d, 0), w = Math.max(-d, 0); up = (up * 1 + u) / 2; dn = (dn * 1 + w) / 2; }
  return dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
}
const chg = (z, k) => (z.c[k] && z.c[k - 1] ? z.c[k] / z.c[k - 1] - 1 : null);
const nextWeekday = (d) => { const x = new Date(`${d}T12:00:00Z`); do x.setUTCDate(x.getUTCDate() + 1); while (x.getUTCDay() % 6 === 0); return x.toISOString().slice(0, 10); };

// sym: what is bought; entry(X, k, cal) -> true to buy at day k's close; exit(X, k, entryK) -> true to sell at k's close
// (checked from the next day on). Every position is sold by the 3rd trading day's close at the latest.
const ibsRule = (sig, buy = sig) => ({ sym: buy, entry: (X, k) => (ibs(X[sig], k) ?? 1) < 0.2, exit: (X, k) => (ibs(X[sig], k) ?? 1) >= 0.2 });
const RULES = {
  D_tlt: { label: 'Bonds: TLT closes in the bottom 20% of its range → TLT, sell once it closes out of it (3 days max)', ...ibsRule('TLT') },
  D_gld: { label: 'Gold: GLD closes in the bottom 20% of its range → GLD, same exit', ...ibsRule('GLD') },
  D_iwm: { label: 'Small caps: IWM closes in the bottom 20% of its range → IWM, same exit', ...ibsRule('IWM') },
  D_tna: { label: 'Small caps (3x): IWM closes in the bottom 20% → TNA, same exit', ...ibsRule('IWM', 'TNA') },
  D_eem: { label: 'Emerging markets: EEM closes in the bottom 20% → EEM, same exit', ...ibsRule('EEM') },
  D_xle: { label: 'Energy: XLE closes in the bottom 20% → XLE, same exit', ...ibsRule('XLE') },
  D_sec: { label: 'Worst sector: the weakest of 9 sector ETFs, if down 1.5%+ on the day → buy it, sell at the next close', sym: (X, k) => { let w = null; for (const s of SECTORS) { const c = chg(X[s], k); if (c != null && (!w || c < w.c)) w = { s, c }; } return w && w.c <= -0.015 ? w.s : null; }, entry: () => true, exit: () => true },
  D_rsi2: { label: 'Dip in an uptrend: SPY RSI(2) under 10 and above its 200-day average → SPY, sell when it closes above its 5-day average (3 days max)', sym: 'SPY', entry: (X, k) => (rsi2(X.SPY, k) ?? 100) < 10 && X.SPY.c[k] > (sma(X.SPY, k, 200) ?? Infinity), exit: (X, k) => X.SPY.c[k] > (sma(X.SPY, k, 5) ?? Infinity) },
  D_rsi2U: { label: 'Same dip rule (3x): UPRO instead of SPY', sym: 'UPRO', entry: (X, k) => (rsi2(X.SPY, k) ?? 100) < 10 && X.SPY.c[k] > (sma(X.SPY, k, 200) ?? Infinity), exit: (X, k) => X.SPY.c[k] > (sma(X.SPY, k, 5) ?? Infinity) },
  D_preHol: { label: 'Before a market holiday: SPY bought at the close the day before, sold at the next close', sym: 'SPY', entry: (X, k, cal) => !!cal[k + 1] && nextWeekday(cal[k]) < cal[k + 1], exit: () => true },
};

async function load() {
  try { return C.readGz(FILE()); } catch {}
  const raw = await C.bars(SYMS, '1Day', FROM, END, C.keys(), 'all');
  const cal = raw.SPY.map(b => b.t.slice(0, 10)), ix = new Map(cal.map((d, i) => [d, i]));
  const X = {};
  for (const s of SYMS) {
    const z = X[s] = { o: [], h: [], l: [], c: [] };
    for (const b of raw[s] || []) { const j = ix.get(b.t.slice(0, 10)); if (j != null) { z.o[j] = b.o; z.h[j] = b.h; z.l[j] = b.l; z.c[j] = b.c; } }
  }
  const data = { cal, X };
  C.writeGz(FILE(), data);
  return data;
}

function positions(X, cal, R, k0, k1) {
  const out = [];
  let pos = null;
  for (let k = Math.max(k0, 1); k < k1; k++) {
    if (pos) {
      const z = X[pos.sym];
      if (z.c[k] == null) continue;
      const days = k - pos.k;
      if (R.exit(X, k, pos.k) || days >= 3) {
        out.push({ d: cal[pos.k], sym: pos.sym, ret: (z.c[k] * (1 - COST)) / (pos.px * (1 + COST)) - 1, why: `held ${days}d`, k: pos.k });
        pos = null;
        continue; // sold today: wait for a new signal
      }
      continue;
    }
    if (k + 1 >= k1) break;
    const sym = typeof R.sym === 'function' ? R.sym(X, k, cal) : R.sym;
    if (!sym || !X[sym] || X[sym].c[k] == null || !R.entry(X, k, cal)) continue;
    pos = { sym, k, px: X[sym].c[k] };
  }
  return out;
}

function evaluate({ cal, X }) {
  const seg = (a, b) => { const days = cal.filter(d => d >= a && d < b); return { days, k0: cal.indexOf(days[0]), k1: cal.indexOf(days.at(-1)) + 1 }; };
  const A = seg(START, SPLIT), B = seg(SPLIT, END);
  const spyHold = (S) => { const m = new Map(); for (let k = S.k0; k < S.k1; k++) { const r = chg(X.SPY, k); if (r != null) m.set(cal[k], r); } return score(S.days, m, [], 'SPY'); };
  const benchA = spyHold(A), benchB = spyHold(B);
  const years = (tr) => { const y = {}; for (const t of tr) y[t.d.slice(0, 4)] = (y[t.d.slice(0, 4)] ?? 1) * (1 + t.ret); return Object.fromEntries(Object.entries(y).map(([k, v]) => [k, +(v - 1).toFixed(4)])); };
  const results = {};
  for (const [id, R] of Object.entries(RULES)) {
    const part = (S, bench) => {
      const tr = positions(X, cal, R, S.k0, S.k1), m = new Map();
      for (const t of tr) m.set(t.d, (m.get(t.d) ?? 0) + t.ret);
      const s = score(S.days, m, tr, R.label), y = years(tr);
      return { trades: s.trades, avgTrade: s.avgTrade, winRate: s.winRate, tStat: s.tStat, total: s.total, sharpe: s.sharpe, maxDD: s.maxDD, years: y, losingYears: Object.values(y).filter(v => v < 0).length, beatsSpy: s.total > bench.total || s.sharpe > bench.sharpe, tr };
    };
    const a = part(A, benchA), b = part(B, benchB);
    // How often it buys on the same day the live weak-close TQQQ rule does (QQQ in the bottom 20% of its range).
    const all = [...a.tr, ...b.tr];
    const overlap = all.length ? all.filter(t => (ibs(X.QQQ, t.k) ?? 1) < 0.2).length / all.length : 0;
    delete a.tr; delete b.tr;
    results[id] = { label: R.label, y2016_2024: a, y2025_2026: b, overlapWithWeakClose: +overlap.toFixed(2),
      verified: a.total > 0 && a.tStat >= 2 && a.losingYears <= 3 && a.beatsSpy && b.total > 0 };
  }
  return { ranges: [[A.days[0], A.days.at(-1)], [B.days[0], B.days.at(-1)]], spy: { y2016_2024: benchA.total, y2025_2026: benchB.total }, results };
}

async function run() { return evaluate(await load()); }
module.exports = { run, evaluate, RULES, ibs, rsi2 };
