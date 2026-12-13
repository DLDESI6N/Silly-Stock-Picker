'use strict';
// Long-history check for rules that need only daily bars: Jan 2016 up to the start of the 2-year cache
// (data the rules were not designed on). The rules and the pass bar below were fixed before this data was read.
// Pass = positive total, t-stat >= 2, at most 3 losing calendar years, and better than holding SPY
// (total return or Sharpe) over the same years.
const path = require('path');
const C = require('./common');
const { score } = require('./strats');

const FROM = '2015-11-01', START = '2016-01-04', END = '2024-12-04';
const COST = 0.0002; // per side, liquid ETFs in regular hours
const FILE = () => path.join(C.DIR, 'long-daily.json.gz');

// k = index of the signal day (decision near the close, bought at that close).
const ibs = (z, k) => (z.h[k] > z.l[k] ? (z.c[k] - z.l[k]) / (z.h[k] - z.l[k]) : null);
const RULES = {
  I_ibsT: { label: 'Weak close (3x): QQQ in the bottom 20% of its day range → TQQQ to the next close', sym: 'TQQQ', hold: 1, sig: (X, k) => (ibs(X.QQQ, k) ?? 1) < 0.2 },
  I_ibsT10: { label: 'Robustness: same, bottom 10%', sym: 'TQQQ', hold: 1, sig: (X, k) => (ibs(X.QQQ, k) ?? 1) < 0.1 },
  I_ibsT30: { label: 'Robustness: same, bottom 30%', sym: 'TQQQ', hold: 1, sig: (X, k) => (ibs(X.QQQ, k) ?? 1) < 0.3 },
  I_ibsQ: { label: 'Robustness: same trigger, QQQ (1x) instead of TQQQ', sym: 'QQQ', hold: 1, sig: (X, k) => (ibs(X.QQQ, k) ?? 1) < 0.2 },
  I_ibsSpy: { label: 'Weak close: SPY in the bottom 20% of its day range → SPY to the next close', sym: 'SPY', hold: 1, sig: (X, k) => (ibs(X.SPY, k) ?? 1) < 0.2 },
  I_dn2T: { label: 'Two down days (3x): QQQ down two days in a row → TQQQ to the next close', sym: 'TQQQ', hold: 1, sig: (X, k) => X.QQQ.c[k] < X.QQQ.c[k - 1] && X.QQQ.c[k - 1] < X.QQQ.c[k - 2] },
  // As it trades live: hold while QQQ keeps closing weak, but sell by the 3rd trading day's close no matter what;
  // after a forced sell, wait for a new weak close.
  I_ibsTc3: { label: 'Weak close (3x), live version: hold while closes stay weak, max 3 trading days', sym: 'TQQQ', maxHold: 3, sig: (X, k) => (ibs(X.QQQ, k) ?? 1) < 0.2 },
  T_tom: { label: 'Month-end (3x): TQQQ from the last close of the month to the close of the 3rd trading day', sym: 'TQQQ', hold: 3, sig: (X, k, cal) => !!cal[k + 1] && cal[k + 1].slice(0, 7) !== cal[k].slice(0, 7) },
  T_tomSpy: { label: 'Month-end (1x): same with SPY', sym: 'SPY', hold: 3, sig: (X, k, cal) => !!cal[k + 1] && cal[k + 1].slice(0, 7) !== cal[k].slice(0, 7) },
};

async function load() {
  try { return C.readGz(FILE()); } catch {}
  const raw = await C.bars(['SPY', 'QQQ', 'TQQQ'], '1Day', FROM, END, C.keys());
  const cal = raw.SPY.map(b => b.t.slice(0, 10)), ix = new Map(cal.map((d, i) => [d, i]));
  const X = {};
  for (const s of ['SPY', 'QQQ', 'TQQQ']) {
    const z = X[s] = { o: [], h: [], l: [], c: [] };
    for (const b of raw[s] || []) { const j = ix.get(b.t.slice(0, 10)); if (j != null) { z.o[j] = b.o; z.h[j] = b.h; z.l[j] = b.l; z.c[j] = b.c; } }
  }
  const data = { cal, X };
  C.writeGz(FILE(), data);
  return data;
}

function evaluate({ cal, X }) {
  const days = cal.filter(d => d >= START && d < END);
  const k0 = cal.indexOf(days[0]);
  const hold = (s) => { const m = new Map(); for (let k = k0; k < k0 + days.length; k++) if (X[s].c[k] && X[s].c[k - 1]) m.set(cal[k], X[s].c[k] / X[s].c[k - 1] - 1); return m; };
  const bench = score(days, hold('SPY'), [], 'Hold SPY');
  const years = (m) => { const y = {}; for (const [d, r] of m) y[d.slice(0, 4)] = (y[d.slice(0, 4)] ?? 1) * (1 + r); return Object.fromEntries(Object.entries(y).map(([k, v]) => [k, +(v - 1).toFixed(4)])); };
  const out = { range: [days[0], days.at(-1)], days: days.length, benchmark: { total: bench.total, sharpe: bench.sharpe, years: years(hold('SPY')) }, tqqqHold: years(hold('TQQQ')), results: {} };
  for (const [id, R] of Object.entries(RULES)) {
    const rets = new Map(), trades = [];
    if (R.maxHold) {
      const z = X[R.sym]; let entry = null;
      for (let k = Math.max(k0, 2); k < k0 + days.length; k++) {
        if (!z.c[k]) continue;
        const sig = R.sig(X, k, cal);
        if (entry != null) {
          if (sig && k - entry < R.maxHold) continue;
          const ret = (z.c[k] * (1 - COST)) / (z.c[entry] * (1 + COST)) - 1;
          rets.set(cal[entry], ret); trades.push({ d: cal[entry], ret, why: `held ${k - entry}d` });
          entry = null;
          continue; // a forced sell waits for a new weak close
        }
        if (sig && cal[k + 1] && cal[k + 1] < END) entry = k;
      }
    } else for (let k = Math.max(k0, 2); k < k0 + days.length; k++) {
      const z = X[R.sym], j = k + R.hold;
      if (!z.c[k] || !z.c[j] || cal[j] >= END || !R.sig(X, k, cal)) continue;
      const ret = (z.c[j] * (1 - COST)) / (z.c[k] * (1 + COST)) - 1;
      rets.set(cal[k], ret); trades.push({ d: cal[k], ret, why: `close +${R.hold}d` });
    }
    const s = score(days, rets, trades, R.label);
    const y = years(rets), losing = Object.values(y).filter(v => v < 0).length;
    out.results[id] = { label: R.label, trades: s.trades, avgTrade: s.avgTrade, winRate: s.winRate, tStat: s.tStat, total: s.total, cagr: s.cagr, sharpe: s.sharpe, maxDD: s.maxDD, years: y, losingYears: losing,
      held: R.maxHold ? trades.reduce((o, t) => { o[t.why] = (o[t.why] || 0) + 1; return o; }, {}) : undefined,
      verified: s.total > 0 && s.tStat >= 2 && losing <= 3 && (s.total > bench.total || s.sharpe > bench.sharpe) };
  }
  return out;
}

async function run() { return evaluate(await load()); }

module.exports = { run, evaluate, RULES, START, END };
