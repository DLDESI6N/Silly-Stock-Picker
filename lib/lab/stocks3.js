'use strict';
// Third-strategy search, batch 3 (fixed Dec 9, 2026 before running): single-stock rules on the 2-year cache's
// daily bars. The universe each day is the cache's "liquid as of that morning" list (prior close $2-$250,
// 20-day average dollar volume >= $20M; delisted stocks included), so no look-ahead. Bought at the day's
// close (the bot would buy at ~3:50), sold at a later close; 3 trading days max (Devon's limit).
// Pass = positive in both 2025 and 2026, t-stat >= 2 over all trades, beats holding SPY (total or Sharpe).
const C = require('./common');
const { score } = require('./strats');
const { eligible } = require('./data');

const COST = 0.0005; // per side, liquid stocks in regular hours

const ret1 = (z, k) => (z.c[k] && z.c[k - 1] ? z.c[k] / z.c[k - 1] - 1 : null);
const ibs = (z, k) => (z.h[k] > z.l[k] ? (z.c[k] - z.l[k]) / (z.h[k] - z.l[k]) : null);

// Each rule: pick(ctx) -> [{ s, key }] to buy at day k's close; hold = trading days to the selling close.
const RULES = {
  R_rev1: { label: 'Biggest loser: the worst 1-day drop (4%+) among the 100 most-traded stocks → buy at the close, sell next close', hold: 1,
    pick: ({ X, k, top }) => top(100).map(x => ({ s: x.s, r: ret1(X[x.s], k) })).filter(x => x.r != null && x.r <= -0.04).sort((a, b) => a.r - b.r).slice(0, 1) },
  R_rev3: { label: 'Three biggest losers (3%+) among the 100 most-traded stocks → equal split, sell next close', hold: 1,
    pick: ({ X, k, top }) => top(100).map(x => ({ s: x.s, r: ret1(X[x.s], k) })).filter(x => x.r != null && x.r <= -0.03).sort((a, b) => a.r - b.r).slice(0, 3) },
  R_rev3w: { label: 'Three biggest losers (5%+) among the 500 most-traded stocks priced $10+ → sell next close', hold: 1,
    pick: ({ X, k, top }) => top(500).filter(x => x.pc >= 10).map(x => ({ s: x.s, r: ret1(X[x.s], k) })).filter(x => x.r != null && x.r <= -0.05).sort((a, b) => a.r - b.r).slice(0, 3) },
  G_gap3: { label: 'News gap-up that holds: up 5%+ at the open on 3x normal volume and closes above the open → buy at the close, hold 3 days (top 5)', hold: 3,
    pick: ({ X, k, top }) => top(1000).filter(x => x.pc >= 5).map(x => { const z = X[x.s]; return { s: x.s, g: z.o[k] / x.pc - 1, rv: z.v[k] / x.avgv, ok: z.c[k] >= z.o[k] }; }).filter(x => x.g >= 0.05 && x.rv >= 3 && x.ok).sort((a, b) => b.g - a.g).slice(0, 5) },
  G_gap1: { label: 'Same news gap-up, sold at the next close', hold: 1,
    pick: (c) => RULES.G_gap3.pick(c) },
  M_hi120: { label: 'Breakout: closes at a 120-day high on 2x normal volume (500 most-traded) → hold 3 days (top 5 by volume)', hold: 3,
    pick: ({ X, k, top }) => top(500).map(x => { const z = X[x.s]; if (k < 121) return null; let hi = 0; for (let j = k - 120; j < k; j++) if (z.c[j] > hi) hi = z.c[j]; return { s: x.s, br: z.c[k] > hi && hi > 0, rv: z.v[k] / x.avgv }; }).filter(x => x && x.br && x.rv >= 2).sort((a, b) => b.rv - a.rv).slice(0, 5) },
  I_ibsMega: { label: 'Weak close in big stocks: bottom 10% of the day range and down 2%+ (50 most-traded) → 3 weakest, sell next close', hold: 1,
    pick: ({ X, k, top }) => top(50).map(x => ({ s: x.s, i: ibs(X[x.s], k), r: ret1(X[x.s], k) })).filter(x => x.i != null && x.i < 0.1 && x.r != null && x.r <= -0.02).sort((a, b) => a.i - b.i).slice(0, 3) },
};
// Robustness checks for I_ibsMega (added Dec 9 after it passed): nearby settings must also hold up, and a version
// the account can actually afford (whole shares, about $40-$120 per position).
const megaWeak = ({ n = 50, ibsMax = 0.1, dn = -0.02, picks = 3, maxPx = Infinity }) => ({ X, k, top }) => top(n).filter(x => x.pc <= maxPx)
  .map(x => ({ s: x.s, i: ibs(X[x.s], k), r: ret1(X[x.s], k) })).filter(x => x.i != null && x.i < ibsMax && x.r != null && x.r <= dn).sort((a, b) => a.i - b.i).slice(0, picks);
Object.assign(RULES, {
  I_m_ibs20: { label: 'Robustness: bottom 20% of the range', hold: 1, pick: megaWeak({ ibsMax: 0.2 }) },
  I_m_ibs05: { label: 'Robustness: bottom 5% of the range', hold: 1, pick: megaWeak({ ibsMax: 0.05 }) },
  I_m_dn1: { label: 'Robustness: down 1%+', hold: 1, pick: megaWeak({ dn: -0.01 }) },
  I_m_dn3: { label: 'Robustness: down 3%+', hold: 1, pick: megaWeak({ dn: -0.03 }) },
  I_m_top100: { label: 'Robustness: 100 most-traded stocks', hold: 1, pick: megaWeak({ n: 100 }) },
  I_m_top25: { label: 'Robustness: 25 most-traded stocks', hold: 1, pick: megaWeak({ n: 25 }) },
  I_m_pick1: { label: 'Robustness: only the single weakest stock', hold: 1, pick: megaWeak({ picks: 1 }) },
  I_m_pick5: { label: 'Robustness: the 5 weakest stocks', hold: 1, pick: megaWeak({ picks: 5 }) },
  I_m_px60: { label: 'Affordable: same rule, stocks priced $60 or less, weakest 2', hold: 1, pick: megaWeak({ maxPx: 60, picks: 2 }) },
  I_m_px60h2: { label: 'Affordable, held to the 2nd close', hold: 2, pick: megaWeak({ maxPx: 60, picks: 2 }) },
});

function evaluate(meta) {
  const X = meta.daily, cal = meta.cal;
  const days = cal.filter(d => d >= meta.start && d <= (meta.end || '9999'));
  const k0 = cal.indexOf(days[0]);
  const lastK = k0 + days.length - 1;
  const spyM = new Map(); for (let k = k0; k <= lastK; k++) { const r = ret1(X.SPY, k); if (r != null) spyM.set(cal[k], r); }
  const bench = score(days, spyM, [], 'SPY');
  const results = {};
  const picksByRule = Object.fromEntries(Object.keys(RULES).map(id => [id, []]));
  for (let k = k0; k <= lastK; k++) {
    let cache = null;
    const top = (n) => { cache ||= eligible(meta, k, 1000); return cache.slice(0, n); };
    for (const [id, R] of Object.entries(RULES)) {
      if (k + R.hold > lastK) continue;
      let picks = [];
      try { picks = R.pick({ X, k, top }) || []; } catch { picks = []; }
      for (const p of picks) {
        const z = X[p.s];
        let j = k + R.hold; while (j > k && z.c[j] == null) j--; // delisted mid-hold: last close we have
        if (j === k || !z.c[k]) continue;
        picksByRule[id].push({ d: cal[k], k, s: p.s, ret: (z.c[j] * (1 - COST)) / (z.c[k] * (1 + COST)) - 1, why: `${p.s} ${j - k}d` });
      }
    }
  }
  for (const [id, R] of Object.entries(RULES)) {
    const tr = picksByRule[id], m = new Map(), byDay = {};
    for (const t of tr) (byDay[t.d] ||= []).push(t.ret);
    for (const [d, rs] of Object.entries(byDay)) m.set(d, rs.reduce((a, b) => a + b, 0) / rs.length);
    const s = score(days, m, tr, R.label);
    const overlap = tr.length ? tr.filter(t => (ibs(X.QQQ, t.k) ?? 1) < 0.2).length / tr.length : 0;
    results[id] = { label: R.label, trades: s.trades, daysTraded: s.daysTraded, avgTrade: s.avgTrade, winRate: s.winRate, tStat: s.tStat, total: s.total, sharpe: s.sharpe, maxDD: s.maxDD,
      y2025: s.train, y2026: s.test, overlapWithWeakClose: +overlap.toFixed(2),
      verified: s.train > 0 && s.test > 0 && s.tStat >= 2 && (s.total > bench.total || s.sharpe > bench.sharpe) };
  }
  return { range: [days[0], days.at(-1)], spy: { total: bench.total, sharpe: bench.sharpe }, results };
}

async function run() { return evaluate(C.readGz(C.metaFile())); }
module.exports = { run, evaluate, RULES };
