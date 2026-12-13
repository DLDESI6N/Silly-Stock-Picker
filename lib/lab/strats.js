'use strict';
// Strategy lab: candidate lists (decision-time data only), strategies, and scoring.
// A day D = { d, elig, prev, avgv, open, pm:{s:[p740,pmDollarVol,pmHigh]},
//   q:{s:[9:30 15-min bar, 9:45 15-min bar, [close 2:30, volume, $volume, high, low] for 9:30-2:30]},
//   full:{s:5-min bars 7:00-16:00 for candidates and ETFs} } (bars in compact form [m,o,h,l,c,v]).
const C = require('./common');
const EARN = require('./earnings');
// Sector groups for the sympathy rule (#3) and the tech-only variants. Hand-picked, liquid US-listed names.
const GROUPS = {
  chips: ['NVDA', 'AMD', 'AVGO', 'MU', 'QCOM', 'MRVL', 'INTC', 'TXN', 'ADI', 'LRCX', 'AMAT', 'KLAC', 'ON', 'NXPI', 'MCHP', 'ARM', 'SMCI', 'TSM', 'ASML', 'MPWR', 'TER', 'COHR', 'SWKS', 'QRVO', 'GFS', 'WDC', 'STX'],
  software: ['MSFT', 'ORCL', 'CRM', 'ADBE', 'NOW', 'INTU', 'SNOW', 'DDOG', 'CRWD', 'ZS', 'NET', 'PANW', 'FTNT', 'MDB', 'WDAY', 'TEAM', 'HUBS', 'OKTA', 'PLTR', 'SHOP', 'PATH', 'DOCU', 'TWLO', 'ESTC', 'GTLB', 'S', 'BILL', 'APP', 'U'],
  internet: ['AAPL', 'AMZN', 'GOOGL', 'META', 'NFLX', 'UBER', 'ABNB', 'DASH', 'PINS', 'SNAP', 'RDDT', 'SPOT', 'LYFT', 'ETSY', 'EBAY'],
  banks: ['JPM', 'BAC', 'C', 'WFC', 'GS', 'MS', 'SCHW', 'PNC', 'USB', 'TFC', 'COF', 'KEY', 'RF', 'FITB', 'HBAN', 'CFG', 'MTB'],
  retail: ['WMT', 'TGT', 'COST', 'HD', 'LOW', 'TJX', 'ROST', 'BBY', 'DG', 'DLTR', 'KSS', 'M', 'GAP', 'ANF', 'AEO', 'LULU', 'NKE'],
};
const TECH = new Set([...GROUPS.chips, ...GROUPS.software, ...GROUPS.internet]);
// Fed rate-decision days (statement at 2:00 PM ET), federalreserve.gov calendar, Dec 2024 - Dec 2026.
const FOMC = new Set(['2024-12-18', '2025-01-29', '2025-03-19', '2025-05-07', '2025-06-18', '2025-07-30', '2025-09-17', '2025-10-29', '2025-12-10',
  '2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09']);

const ETF_SET = new Set(C.ETFS);
// Costs per side: liquid ETFs are almost free to trade, small/mid stocks pre-market are not.
const slip = (sym, pre) => (ETF_SET.has(sym) ? (pre ? 0.0005 : 0.0002) : (pre ? 0.002 : 0.0005));

// ---------- candidate lists: each built only from data available at its decision time ----------
function lists(D) {
  const L = {};
  const pmList = D.elig.filter(s => D.pm[s] && D.prev[s]).map(s => {
    const [p, dv, hi] = D.pm[s];
    return { s, p, dv, hi, gap: p / D.prev[s] - 1 };
  }).filter(x => x.p >= 2 && x.dv >= 300e3).sort((a, b) => b.dv - a.dv);
  const band = (lo, hi, n) => pmList.filter(x => x.gap >= lo && x.gap <= hi).slice(0, n);
  L.pm14 = band(0.01, 0.04, 5);           // 7:40, current no-chase band
  L.pm415 = band(0.0400001, 0.15, 5);     // 7:40, what the cap blocks
  L.gem = band(-0.05, 0.15, 15);          // 7:40, the Gemini replay's candidate sheet
  const gapOpen = (s) => (D.open[s] && D.prev[s] ? D.open[s] / D.prev[s] - 1 : null);
  // 9:30: top 30 opening gaps (pullback pool)
  L.gap30 = D.elig.map(s => ({ s, gap: gapOpen(s) })).filter(x => x.gap != null && x.gap >= -0.01)
    .sort((a, b) => b.gap - a.gap).slice(0, 30);
  const Q = (s) => D.q[s] || [null, null, null];
  const v15 = (s) => Q(s)[0]?.[5] || 0, v30 = (s) => v15(s) + (Q(s)[1]?.[5] || 0);
  const rv = (v, mins, s) => (D.avgv[s] ? v / (D.avgv[s] * mins / 390) : 0);
  // 9:45: opening-range breakout pool, gappers with unusual volume
  L.orb = D.elig.filter(s => Q(s)[0] && (gapOpen(s) ?? -1) >= 0.02).map(s => ({ s, rv: rv(v15(s), 15, s), dv: Q(s)[0][4] * Q(s)[0][5] }))
    .filter(x => x.dv >= 2e6).sort((a, b) => b.rv - a.rv).slice(0, 20);
  // 10:00: gap-down reversal pool and early-momentum pool
  L.gapdn = D.elig.filter(s => Q(s)[0] && Q(s)[1] && gapOpen(s) != null && gapOpen(s) <= -0.02 && gapOpen(s) >= -0.08)
    .map(s => ({ s, dv: Q(s)[0][4] * Q(s)[0][5] + Q(s)[1][4] * Q(s)[1][5] })).sort((a, b) => b.dv - a.dv).slice(0, 15);
  L.mom10 = D.elig.filter(s => Q(s)[0] && Q(s)[1]).map(s => ({ s, chg: Q(s)[1][4] / D.prev[s] - 1, rv: rv(v30(s), 30, s) }))
    .filter(x => x.chg >= 0.02 && x.chg <= 0.10 && x.rv >= 2).sort((a, b) => b.rv - a.rv).slice(0, 15);
  // 2:30 PM: afternoon leaders
  L.aft = D.elig.filter(s => Q(s)[2]).map(s => ({ s, chg: Q(s)[2][0] / D.prev[s] - 1, dv: Q(s)[2][2] }))
    .filter(x => x.chg >= 0.03 && x.chg <= 0.10 && x.dv >= 20e6).sort((a, b) => b.dv - a.dv).slice(0, 15);
  // 10:00: morning losers that did not gap (an intraday selloff) — rebound pool
  L.dn10 = D.elig.filter(s => Q(s)[0] && Q(s)[1] && gapOpen(s) != null && gapOpen(s) > -0.02)
    .map(s => ({ s, chg: Q(s)[1][4] / D.prev[s] - 1, dv: Q(s)[0][4] * Q(s)[0][5] + Q(s)[1][4] * Q(s)[1][5] }))
    .filter(x => x.chg <= -0.03 && x.chg >= -0.10 && x.dv >= 5e6).sort((a, b) => b.dv - a.dv).slice(0, 15);
  // 2:30 PM: afternoon losers — late-day bounce pool
  L.aftdn = D.elig.filter(s => Q(s)[2]).map(s => ({ s, chg: Q(s)[2][0] / D.prev[s] - 1, dv: Q(s)[2][2] }))
    .filter(x => x.chg <= -0.03 && x.chg >= -0.10 && x.dv >= 20e6).sort((a, b) => b.dv - a.dv).slice(0, 15);
  // ----- Dec 9 batch: earnings and sector pools (empty when the earnings index is not loaded)
  const uni = (s) => D.prev[s] >= 10 && D.prev[s] <= 150 && (D.avgv[s] || 0) >= 2e6; // $10-$150, 2M+ shares a day
  const inElig = new Set(D.elig);
  const evs = EARN.reactions(D.d).filter(e => inElig.has(e.s) && uni(e.s) && gapOpen(e.s) != null);
  // 9:30: reported last night / this morning, EPS beat 5%+ (2+ estimates), opening 2-8% higher
  L.earnUp = evs.filter(e => e.sur != null && e.sur >= 0.05 && (e.n || 0) >= 2 && e.fc > 0 && gapOpen(e.s) >= 0.02 && gapOpen(e.s) <= 0.08)
    .sort((a, b) => b.sur - a.sur).slice(0, 10).map(e => ({ s: e.s, sur: e.sur, tech: TECH.has(e.s) }));
  // 9:30: reported, opening 3-7% lower; large companies ($10B+); beat flag kept for the control test
  L.earnDn = evs.filter(e => (e.mcap || 0) >= 10e9 && gapOpen(e.s) <= -0.03 && gapOpen(e.s) >= -0.07)
    .sort((a, b) => (b.mcap || 0) - (a.mcap || 0)).slice(0, 10).map(e => ({ s: e.s, beat: e.beat, sur: e.sur }));
  // 9:30: sector leader beat and gapped up 2%+ → its group's peers that are not reporting this week
  L.symp = [];
  for (const [g, members] of Object.entries(GROUPS)) {
    const lead = evs.filter(e => members.includes(e.s) && e.beat && gapOpen(e.s) >= 0.02).sort((a, b) => (b.mcap || 0) - (a.mcap || 0))[0];
    if (!lead) continue;
    L.symp.push({ s: lead.s, g, role: 'leader' });
    for (const s of members) if (s !== lead.s && inElig.has(s) && uni(s) && !EARN.nearReport(D.d, s)) L.symp.push({ s, g, role: 'peer', lead: lead.s });
  }
  // ----- Dec 9 batch 2: the morning after a strong earnings day (reaction day was yesterday)
  L.day2 = EARN.dayAfter(D.d).filter(e => e.r && e.beat && inElig.has(e.s) && uni(e.s) && e.r.c / e.r.pc - 1 >= 0.04 && e.r.o / e.r.pc - 1 >= 0.02
    && e.r.h > e.r.l && (e.r.c - e.r.l) / (e.r.h - e.r.l) >= 0.7).sort((a, b) => (b.r.c / b.r.pc) - (a.r.c / a.r.pc)).slice(0, 10).map(e => ({ s: e.s, sur: e.sur }));
  return L;
}
const listSymbols = (L) => [...new Set(Object.values(L).flat().map(x => x.s))];

// ---------- trade simulation ----------
// entry: raw price at entryM (we buy at that price plus slippage). Exits, in bar order:
// take-profit limit (bar high touches target, filled at target), stop (bar CLOSE at/below stopPx,
// sold at the next bar's open), a custom check(bar, B) at its time, else the exitM bar's open
// (exitM >= 960 means the 3:55 bar's close).
function simulate(B, { sym, entryM, raw, pre = false, tp = null, tpFrom = entryM, stopPx = null, stopFrom = 570, check = null, exitM, outSlip = null }) {
  if (!raw || !B.length) return null;
  const fill = raw * (1 + slip(sym, pre)), out = outSlip ?? slip(sym, exitM < 570);
  let stopNext = false;
  for (const b of B) {
    if (b.m < entryM) continue;
    if (stopNext) return { ret: (b.o * (1 - out)) / fill - 1, why: 'stop', m: b.m };
    if (b.m >= exitM) return { ret: (b.o * (1 - out)) / fill - 1, why: 'time', m: b.m };
    if (tp && b.m >= tpFrom && b.h >= fill * (1 + tp)) return { ret: tp, why: 'tp', m: b.m };
    if (check && check(b, B)) return { ret: (b.o * (1 - out)) / fill - 1, why: 'check', m: b.m };
    if (stopPx && b.m >= stopFrom && b.c <= stopPx) stopNext = true;
  }
  const last = B[B.length - 1];
  if (!last || last.m < entryM) return null;
  return { ret: (last.c * (1 - out)) / fill - 1, why: stopNext ? 'stop' : 'close', m: last.m + 5 };
}

// ---------- strategies ----------
const fullB = (D, s) => (D.full[s] ? C.toB(D.full[s]) : null);
const ETF = (D, s) => fullB(D, s);
const idxChg = (D, s, m) => { const B = ETF(D, s); const p = B && C.priceAt(B, m); return p && D.prev[s] ? p / D.prev[s] - 1 : null; };
function aboveVwap(D, s, m) { const B = fullB(D, s); if (!B) return false; const p = C.priceAt(B, m), v = C.vwapAt(B, m); return p != null && v != null && p > v; }

// Each strategy returns [{sym, ret, why}] for the day; the day's return is their average.
const S = {};
const def = (id, label, group, fn) => { S[id] = { id, label, group, fn }; };

// ----- 7:40 pre-market buys (current rule and adjustments)
const s1 = (D, L, list, opts, n = 2) => list.slice(0, n).map(x => {
  const B = fullB(D, x.s); if (!B) return null;
  const r = simulate(B, { sym: x.s, ...opts(x, B) });
  return r && { sym: x.s, ...r };
}).filter(Boolean);
const nowRule = (x) => ({ entryM: 460, raw: x.p, pre: true, tp: 0.02, tpFrom: 470, exitM: 615 });
def('S1_now', '7:40 buy, up 1–4%, +2% target, sell 10:15 (current)', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, nowRule));
def('S1_open', 'Same picks but buy at the 9:30 open instead of pre-market', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x, B) => {
  const b = C.barFrom(B, 570); return { entryM: 570, raw: b && b.m < 575 ? b.o : null, tp: 0.02, exitM: 615 };
}));
def('S1_stop', 'Current + sell if it closes 1.5% below the buy after 9:30', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), stopPx: x.p * 1.002 * 0.985 })));
def('S1_tp1', 'Current but +1% target', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), tp: 0.01 })));
def('S1_toOpen', '7:40 buy, sell at the 9:30 open (ride the pre-market run only)', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), exitM: 570 })));
def('S1_toOpenX', 'Sell at the open, but assume a worse fill at the open (0.3% instead of 0.05%)', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), exitM: 570, outSlip: 0.003 })));
def('S1_to920', '7:40 buy, sell at 9:20 still pre-market (+2% target before that)', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), exitM: 560 })));
def('S1_toOpenAll', '7:40 buy up 1–15% (no cap), sell at the 9:30 open', 'Your 7:40 buys', (D, L) => s1(D, L, [...L.pm14, ...L.pm415].sort((a, b) => b.dv - a.dv), (x) => ({ ...nowRule(x), exitM: 570 })));
def('S1_toOpenTp1', '7:40 buy, +1% target, else sell at the 9:30 open', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm14, (x) => ({ ...nowRule(x), tp: 0.01, exitM: 570 })));
def('S1_filter', 'Current, only when SPY is green pre-market and the stock holds near its pre-market high', 'Your 7:40 buys', (D, L) => {
  const spy = idxChg(D, 'SPY', 460);
  if (spy == null || spy < 0) return [];
  return s1(D, L, L.pm14.filter(x => x.p >= 0.985 * x.hi), nowRule);
});
def('S1_bigGo', 'Up 4–15% pre-market: buy at 9:35 only if the first bar is green and above the pre-market high; stop at that bar\'s low, +3%, sell 11:15', 'Your 7:40 buys', (D, L) => s1(D, L, L.pm415, (x, B) => {
  const b = B.find(z => z.m === 570);
  const ok = b && b.c > b.o && b.c > x.hi;
  return { entryM: 575, raw: ok ? b.c : null, tp: 0.03, stopPx: b ? b.l : null, stopFrom: 575, exitM: 675 };
}));

// ----- 9:45 VWAP pullbacks
function pullbacks(D, L, { spyFilter = false, minRv = 0 } = {}) {
  if (spyFilter && !aboveVwap(D, 'SPY', 585)) return [];
  return L.gap30.map(x => {
    const B = fullB(D, x.s); if (!B) return null;
    const p = C.priceAt(B, 585), vw = C.vwapAt(B, 585); if (!p || !vw) return null;
    const gap = p / D.prev[x.s] - 1, hi = C.highBetween(B, 570, 585), dv = C.dollarVol(B, 570, 585);
    const rv = D.avgv[x.s] ? C.volume(B, 570, 585) / (D.avgv[x.s] * 15 / 390) : 0;
    return gap >= 0 && gap <= 0.10 && hi >= vw * 1.01 && p >= vw && p <= vw * 1.006 && dv >= 1e6 && rv >= minRv ? { s: x.s, p, dv, B } : null;
  }).filter(Boolean).sort((a, b) => b.dv - a.dv).slice(0, 2);
}
const pbCheck = (entry) => (b, B) => b.m === 630 && (b.o < (C.vwapAt(B, 630) || 0) || b.o <= entry * 0.99);
const pbRun = (picks, opts) => picks.map(x => { const r = simulate(x.B, { sym: x.s, entryM: 585, raw: x.p, ...opts(x) }); return r && { sym: x.s, ...r }; }).filter(Boolean);
def('S2_now', '9:45 VWAP pullback, +1%, 10:30 check, sell 11:15 (current)', 'Your 9:45 pullbacks', (D, L) => pbRun(pullbacks(D, L), (x) => ({ tp: 0.01, check: pbCheck(x.p), exitM: 675 })));
def('S2_spy', 'Current, only when SPY is above its VWAP at 9:45', 'Your 9:45 pullbacks', (D, L) => pbRun(pullbacks(D, L, { spyFilter: true }), (x) => ({ tp: 0.01, check: pbCheck(x.p), exitM: 675 })));
def('S2_rvol', 'Current, only stocks trading 3x their normal volume', 'Your 9:45 pullbacks', (D, L) => pbRun(pullbacks(D, L, { minRv: 3 }), (x) => ({ tp: 0.01, check: pbCheck(x.p), exitM: 675 })));
def('S2_run', 'Same entry, no target: sell when it closes below VWAP, else 3:45', 'Your 9:45 pullbacks', (D, L) => pbRun(pullbacks(D, L), () => ({
  check: (b, B) => b.m > 590 && b.o < (C.vwapAt(B, b.m) || 0) * 0.995, exitM: 945 })));

// ----- hedge (the live rule since Dec 4)
def('H_945', 'Hedge: PSQ at 9:45 if QQQ/SPY down 0.75%+ and QQQ below VWAP, +1%, sell 11:15 (current)', 'Hedge', (D) => {
  const B = ETF(D, 'PSQ'), q = idxChg(D, 'QQQ', 585), s = idxChg(D, 'SPY', 585);
  if (!B || q == null || Math.min(q, s ?? 0) > -0.0075 || aboveVwap(D, 'QQQ', 585)) return [];
  const r = simulate(B, { sym: 'PSQ', entryM: 585, raw: C.priceAt(B, 585), tp: 0.01, exitM: 675 });
  return r ? [{ sym: 'PSQ', ...r }] : [];
});

// ----- new: stock setups after the open
def('N_orb', 'Opening-range breakout: volume gappers breaking the 9:30–9:45 high (to 11:00), stop at range low, +3%, sell 3:50', 'New ideas', (D, L) => orb(D, L, 950, 0.03));
def('N_orb1130', 'Opening-range breakout, same but sell by 11:30', 'New ideas', (D, L) => orb(D, L, 690, 0.03));
function orb(D, L, exitM, tp) {
  const trig = [];
  for (const x of L.orb) {
    const B = fullB(D, x.s); if (!B) continue;
    const hi = C.highBetween(B, 570, 585), lo = C.lowBetween(B, 570, 585);
    const i = B.findIndex(b => b.m >= 585 && b.m < 660 && b.c > hi);
    if (i < 0 || !B[i + 1]) continue;
    trig.push({ s: x.s, B, m: B[i + 1].m, raw: B[i + 1].o, lo });
  }
  return trig.sort((a, b) => a.m - b.m).slice(0, 2).map(t => {
    const r = simulate(t.B, { sym: t.s, entryM: t.m, raw: t.raw, tp, stopPx: t.lo, stopFrom: t.m, exitM });
    return r && { sym: t.s, ...r };
  }).filter(Boolean);
}
def('N_gapdn', 'Gap-down reversal: down 2–8% at the open, back above VWAP and the open at 10:00; stop at the day\'s low, +3%, sell 3:50', 'New ideas', (D, L) =>
  L.gapdn.map(x => {
    const B = fullB(D, x.s); if (!B) return null;
    const p = C.priceAt(B, 600), vw = C.vwapAt(B, 600), op = D.open[x.s];
    return p && vw && p > vw && p > op ? { s: x.s, B, p, lo: C.lowBetween(B, 570, 600) } : null;
  }).filter(Boolean).slice(0, 2).map(t => { const r = simulate(t.B, { sym: t.s, entryM: 600, raw: t.p, tp: 0.03, stopPx: t.lo, exitM: 950 }); return r && { sym: t.s, ...r }; }).filter(Boolean));
def('N_mom10', 'Early momentum: up 2–10% at 10:00 on 2x volume, above VWAP and near the high; stop on a close below VWAP, +3%, sell 3:50', 'New ideas', (D, L) =>
  L.mom10.map(x => {
    const B = fullB(D, x.s); if (!B) return null;
    const p = C.priceAt(B, 600), vw = C.vwapAt(B, 600), hod = C.highBetween(B, 570, 600);
    return p && vw && p > vw && p >= hod * 0.99 ? { s: x.s, B, p } : null;
  }).filter(Boolean).slice(0, 2).map(t => { const r = simulate(t.B, { sym: t.s, entryM: 600, raw: t.p, tp: 0.03, check: (b, B) => b.m > 605 && b.o < (C.vwapAt(B, b.m) || 0), exitM: 950 }); return r && { sym: t.s, ...r }; }).filter(Boolean));
def('N_aft', 'Afternoon leaders: up 3–10% at 2:30, above VWAP, near the high; +2%, sell 3:45 (like the afternoon paper test)', 'New ideas', (D, L) =>
  L.aft.map(x => {
    const B = fullB(D, x.s); if (!B) return null;
    const p = C.priceAt(B, 870), vw = C.vwapAt(B, 870), hod = C.highBetween(B, 570, 870);
    return p && vw && p > vw && p >= hod * 0.985 ? { s: x.s, B, p } : null;
  }).filter(Boolean).slice(0, 2).map(t => { const r = simulate(t.B, { sym: t.s, entryM: 870, raw: t.p, tp: 0.02, exitM: 945 }); return r && { sym: t.s, ...r }; }).filter(Boolean));

// ----- new: index ETF rules (cheap to trade, no stock picking)
const etfTrade = (D, sym, entryM, exitM, opts = {}) => { const B = ETF(D, sym); const p = B && C.priceAt(B, entryM); if (!p) return []; const r = simulate(B, { sym, entryM, raw: p, exitM, ...opts }); return r ? [{ sym, ...r }] : []; };
def('E_lastHalf', 'SPY last half hour: if SPY is up at 10:00, buy at 3:30 and sell at the close', 'New ideas', (D) => ((idxChg(D, 'SPY', 600) ?? 0) > 0 ? etfTrade(D, 'SPY', 930, 960) : []));
def('E_lastHalfQ', 'QQQ last half hour: if QQQ is up at 10:00, buy at 3:30 and sell at the close', 'New ideas', (D) => ((idxChg(D, 'QQQ', 600) ?? 0) > 0 ? etfTrade(D, 'QQQ', 930, 960) : []));
def('E_trend', 'Trend day: if QQQ at 10:00 is above VWAP, its open and yesterday\'s close, buy TQQQ; sell on a close below VWAP after 10:30, else 3:50', 'New ideas', (D) => {
  const q = ETF(D, 'QQQ'); if (!q) return [];
  const p = C.priceAt(q, 600), vw = C.vwapAt(q, 600), op = C.barFrom(q, 570)?.o;
  if (!(p > vw && p > op && p > D.prev.QQQ)) return [];
  const qByM = new Map(q.map(b => [b.m, b]));
  return etfTrade(D, 'TQQQ', 600, 950, { check: (b) => { if (b.m <= 630) return false; const qb = qByM.get(b.m - 5); return qb && qb.c < (C.vwapAt(q, b.m) || 0); } });
});
def('E_lastHalfDn', 'Reverse: if SPY is DOWN at 10:00, buy SPY at 3:30 and sell at the close', 'New ideas', (D) => ((idxChg(D, 'SPY', 600) ?? 0) < 0 ? etfTrade(D, 'SPY', 930, 960) : []));
def('E_lateRev', 'Late reversal: if SPY is down 1%+ at 2:30, buy SPY and sell at the close', 'New ideas', (D) => ((idxChg(D, 'SPY', 870) ?? 0) <= -0.01 ? etfTrade(D, 'SPY', 870, 960) : []));
def('E_dipT', 'TQQQ dip-buy: if QQQ is down 1%+ at 10:30, buy TQQQ and sell at 3:50', 'New ideas', (D) => ((idxChg(D, 'QQQ', 630) ?? 0) <= -0.01 ? etfTrade(D, 'TQQQ', 630, 950) : []));
def('E_dip', 'SPY dip-buy: if SPY is down 0.75%+ at 10:30, buy and sell at 3:50', 'New ideas', (D) => ((idxChg(D, 'SPY', 630) ?? 0) <= -0.0075 ? etfTrade(D, 'SPY', 630, 950) : []));
// ----- bear days: inverse ETFs (SH = −1x SPY, PSQ = −1x QQQ, SQQQ = −3x QQQ)
// check() helper: exit when the index's last 5-minute bar closes back above its VWAP.
const idxReclaim = (D, idx, from) => { const I = ETF(D, idx); if (!I) return null; const byM = new Map(I.map(b => [b.m, b])); return (b) => { if (b.m <= from) return false; const ib = byM.get(b.m - 5); return !!ib && ib.c > (C.vwapAt(I, b.m) || Infinity); }; };
const weak = (D, idx, m, lim) => { const c = idxChg(D, idx, m); return c != null && c <= lim && !aboveVwap(D, idx, m); };
def('X_sh945', 'Bear: SH at 9:45 if SPY is down 0.75%+ and below VWAP, +1%, sell 11:15', 'Bear days', (D) => (weak(D, 'SPY', 585, -0.0075) ? etfTrade(D, 'SH', 585, 675, { tp: 0.01 }) : []));
def('X_shDay', 'Bear: SH at 9:45 if SPY is down 0.75%+ and below VWAP; sell when SPY closes back above VWAP, else 3:50', 'Bear days', (D) => (weak(D, 'SPY', 585, -0.0075) ? etfTrade(D, 'SH', 585, 950, { check: idxReclaim(D, 'SPY', 590) }) : []));
def('X_sqqqDay', 'Bear (3x): SQQQ at 9:45 if QQQ is down 1%+ and below VWAP; sell when QQQ closes back above VWAP, else 3:50', 'Bear days', (D) => (weak(D, 'QQQ', 585, -0.01) ? etfTrade(D, 'SQQQ', 585, 950, { check: idxReclaim(D, 'QQQ', 590) }) : []));
def('X_sqqqTrend', 'Bear trend day: if QQQ at 10:00 is below VWAP, its open and yesterday\'s close, buy SQQQ; sell on a QQQ close above VWAP after 10:30, else 3:50', 'Bear days', (D) => {
  const q = ETF(D, 'QQQ'); if (!q) return [];
  const p = C.priceAt(q, 600), vw = C.vwapAt(q, 600), op = C.barFrom(q, 570)?.o;
  return p < vw && p < op && p < D.prev.QQQ ? etfTrade(D, 'SQQQ', 600, 950, { check: idxReclaim(D, 'QQQ', 630) }) : [];
});
function breakdown(D, idx, etf, exitM) {
  const I = ETF(D, idx); if (!I) return [];
  const lo = C.lowBetween(I, 570, 600);
  const b = I.find(z => z.m >= 600 && z.m < 720 && z.c < lo);
  return b ? etfTrade(D, etf, b.m + 5, exitM, { check: idxReclaim(D, idx, b.m + 5) }) : [];
}
def('X_orbDn', 'Bear breakdown: SPY closes below its 9:30–10:00 low before noon → SH; sell if SPY closes back above VWAP, else 3:50', 'Bear days', (D) => breakdown(D, 'SPY', 'SH', 950));
def('X_orbDnQ', 'Bear breakdown (3x): QQQ closes below its 9:30–10:00 low before noon → SQQQ; sell if QQQ closes back above VWAP, else 3:50', 'Bear days', (D) => breakdown(D, 'QQQ', 'SQQQ', 950));
def('X_gapDn', 'Bear gap: SPY opens 0.5%+ lower and its first 15 minutes are red → SH at 9:45, sell 3:50', 'Bear days', (D) => {
  const I = ETF(D, 'SPY'); if (!I) return [];
  const op = C.barFrom(I, 570)?.o, p = C.priceAt(I, 585);
  return op && p && op / D.prev.SPY - 1 <= -0.005 && p < op ? etfTrade(D, 'SH', 585, 950) : [];
});
def('X_lateBear', 'Late selloff: SPY down 1%+ at 2:30 and below VWAP → SH, sell at the close', 'Bear days', (D) => (weak(D, 'SPY', 870, -0.01) ? etfTrade(D, 'SH', 870, 960) : []));
def('X_lateBearQ', 'Late selloff (3x): QQQ down 1.25%+ at 2:30 and below VWAP → SQQQ, sell at the close', 'Bear days', (D) => (weak(D, 'QQQ', 870, -0.0125) ? etfTrade(D, 'SQQQ', 870, 960) : []));

// Robustness checks for the late-selloff rule: nearby triggers and times should also work if the effect is real.
const lateBear = (D, { idx = 'QQQ', etf = 'SQQQ', m = 870, lim = -0.0125, vwap = true }) => {
  const c = idxChg(D, idx, m); if (c == null || c > lim || (vwap && aboveVwap(D, idx, m))) return [];
  return etfTrade(D, etf, m, 960);
};
def('X_lbq100', 'Late selloff (3x), looser: QQQ down 1%+ at 2:30 below VWAP → SQQQ to the close', 'Bear days', (D) => lateBear(D, { lim: -0.01 }));
def('X_lbq150', 'Late selloff (3x), stricter: QQQ down 1.5%+ at 2:30 below VWAP → SQQQ to the close', 'Bear days', (D) => lateBear(D, { lim: -0.015 }));
def('X_lbqNoV', 'Late selloff (3x), no VWAP filter: QQQ down 1.25%+ at 2:30 → SQQQ to the close', 'Bear days', (D) => lateBear(D, { vwap: false }));
def('X_lbq1400', 'Late selloff (3x) at 2:00 instead of 2:30', 'Bear days', (D) => lateBear(D, { m: 840 }));
def('X_lbq1500', 'Late selloff (3x) at 3:00 instead of 2:30', 'Bear days', (D) => lateBear(D, { m: 900 }));
def('X_lbqPsq', 'Late selloff (1x): same trigger, PSQ instead of SQQQ', 'Bear days', (D) => lateBear(D, { etf: 'PSQ' }));
def('X_lbqLive', 'Late selloff (3x) exactly as live: QQQ down 1.25%+ at 2:30 below VWAP → SQQQ, sold at 3:55', 'Bear days', (D) => {
  const c = idxChg(D, 'QQQ', 870); if (c == null || c > -0.0125 || aboveVwap(D, 'QQQ', 870)) return [];
  return etfTrade(D, 'SQQQ', 870, 955);
});
def('X_lbs', 'Late selloff on SPY: SPY down 1%+ at 2:30 below VWAP → SQQQ to the close', 'Bear days', (D) => lateBear(D, { idx: 'SPY', lim: -0.01 }));

// ----- rebounds: buy what sold off (momentum after the open lost money, so test the opposite)
const pick2 = (D, list, fn) => list.map(x => { const B = fullB(D, x.s); return B ? fn(x, B) : null; }).filter(Boolean).slice(0, 2);
const runPicks = (picks) => picks.map(t => { const r = simulate(t.B, { sym: t.s, ...t.o }); return r && { sym: t.s, ...r }; }).filter(Boolean);
def('R_dn10', 'Rebound: stocks down 3–10% by 10:00 (no gap) bought at 10:00; stop 1% under the morning low, +3%, sell 3:50', 'Rebounds', (D, L) => runPicks(pick2(D, L.dn10, (x, B) => {
  const p = C.priceAt(B, 600); return p ? { s: x.s, B, o: { entryM: 600, raw: p, tp: 0.03, stopPx: C.lowBetween(B, 570, 600) * 0.99, stopFrom: 600, exitM: 950 } } : null;
})));
def('R_dn1030', 'Rebound confirmed: same stocks, bought at 10:30 only if back above VWAP; stop 1% under the low, +3%, sell 3:50', 'Rebounds', (D, L) => runPicks(pick2(D, L.dn10, (x, B) => {
  const p = C.priceAt(B, 630), vw = C.vwapAt(B, 630); return p && vw && p > vw ? { s: x.s, B, o: { entryM: 630, raw: p, tp: 0.03, stopPx: C.lowBetween(B, 570, 630) * 0.99, stopFrom: 630, exitM: 950 } } : null;
})));
def('R_aftdn', 'Late bounce: stocks down 3–10% at 2:30 bought then, sold at the close', 'Rebounds', (D, L) => runPicks(pick2(D, L.aftdn, (x, B) => {
  const p = C.priceAt(B, 870); return p ? { s: x.s, B, o: { entryM: 870, raw: p, exitM: 960 } } : null;
})));
def('R_aftdnUp', 'Late bounce confirmed: same, only if already 1%+ off the day\'s low at 2:30', 'Rebounds', (D, L) => runPicks(pick2(D, L.aftdn, (x, B) => {
  const p = C.priceAt(B, 870), lo = C.lowBetween(B, 570, 870); return p && p >= lo * 1.01 ? { s: x.s, B, o: { entryM: 870, raw: p, exitM: 960 } } : null;
})));
def('E_gapFill', 'Gap fill: SPY opens 0.5%+ lower → buy at the open, sell when it gets back to yesterday\'s close, else 3:50', 'Rebounds', (D) => {
  const I = ETF(D, 'SPY'); const b = I && C.barFrom(I, 570); if (!b || b.m > 570) return [];
  const gap = b.o / D.prev.SPY - 1; if (gap > -0.005) return [];
  return etfTrade(D, 'SPY', 570, 950, { raw: b.o, tp: D.prev.SPY / (b.o * 1.0002) - 1 });
});
def('E_gapFillT', 'Gap fill (3x): QQQ opens 1%+ lower → buy TQQQ at the open, +3x the gap as target, else 3:50', 'Rebounds', (D) => {
  const Q = ETF(D, 'QQQ'), T = ETF(D, 'TQQQ'); const qb = Q && C.barFrom(Q, 570), tb = T && C.barFrom(T, 570);
  if (!qb || !tb || qb.m > 570 || tb.m > 570) return [];
  const gap = qb.o / D.prev.QQQ - 1; if (gap > -0.01) return [];
  return etfTrade(D, 'TQQQ', 570, 950, { raw: tb.o, tp: -3 * gap });
});
// ----- Dec 8 batch: late-day trend (mirror of the verified selloff rule), intraday momentum, overnight, month-end
const lateBull = (D, { idx = 'QQQ', etf = 'TQQQ', m = 870, lim = 0.0125, vwap = true, exitM = 955 } = {}) => {
  const c = idxChg(D, idx, m); if (c == null || c < lim || (vwap && !aboveVwap(D, idx, m))) return [];
  return etfTrade(D, etf, m, exitM);
};
def('M_lateBull', 'Late rally (3x): QQQ up 1.25%+ at 2:30 and above VWAP → TQQQ, sell 3:55', 'Late-day trend', (D) => lateBull(D));
def('M_lb100', 'Late rally, looser: QQQ up 1%+ at 2:30 above VWAP → TQQQ, sell 3:55', 'Late-day trend', (D) => lateBull(D, { lim: 0.01 }));
def('M_lb150', 'Late rally, stricter: QQQ up 1.5%+ at 2:30 above VWAP → TQQQ, sell 3:55', 'Late-day trend', (D) => lateBull(D, { lim: 0.015 }));
def('M_lb1400', 'Late rally checked at 2:00 instead of 2:30', 'Late-day trend', (D) => lateBull(D, { m: 840 }));
def('M_lbSpy', 'Late rally on SPY: SPY up 1%+ at 2:30 above VWAP → TQQQ, sell 3:55', 'Late-day trend', (D) => lateBull(D, { idx: 'SPY', lim: 0.01 }));
def('M_lbQqq', 'Late rally (1x): same trigger, QQQ instead of TQQQ', 'Late-day trend', (D) => lateBull(D, { etf: 'QQQ' }));
def('M_noonBull', 'Midday trend up: QQQ up 1%+ at noon above VWAP → TQQQ noon to 3:55', 'Late-day trend', (D) => lateBull(D, { m: 720, lim: 0.01 }));
def('M_noonBear', 'Midday trend down: QQQ down 1%+ at noon below VWAP → SQQQ noon to 3:55', 'Late-day trend', (D) => {
  const c = idxChg(D, 'QQQ', 720); if (c == null || c > -0.01 || aboveVwap(D, 'QQQ', 720)) return [];
  return etfTrade(D, 'SQQQ', 720, 955);
});
// Intraday momentum (Gao, Han, Li & Zhou 2018): the first half hour and the 3:00-3:30 half hour predict the last half hour.
const halfHours = (D) => { const q = ETF(D, 'QQQ'); if (!q || !D.prev.QQQ) return null; const p10 = C.priceAt(q, 600), p15 = C.priceAt(q, 900), p1530 = C.priceAt(q, 930); return p10 && p15 && p1530 ? { r1: p10 / D.prev.QQQ - 1, r12: p1530 / p15 - 1 } : null; };
def('M_im', 'Intraday momentum (3x): QQQ first half hour and 3:00–3:30 both up → TQQQ 3:30 to close; both down → SQQQ', 'Late-day trend', (D) => {
  const h = halfHours(D); if (!h) return [];
  return h.r1 > 0 && h.r12 > 0 ? etfTrade(D, 'TQQQ', 930, 960) : h.r1 < 0 && h.r12 < 0 ? etfTrade(D, 'SQQQ', 930, 960) : [];
});
def('M_im1', 'Intraday momentum, first half hour only (3x): QQQ up at 10:00 → TQQQ 3:30 to close, down → SQQQ', 'Late-day trend', (D) => {
  const h = halfHours(D); if (!h) return [];
  return h.r1 > 0.0025 ? etfTrade(D, 'TQQQ', 930, 960) : h.r1 < -0.0025 ? etfTrade(D, 'SQQQ', 930, 960) : [];
});
// Overnight and multi-day (X = next days' daily bars; bought at the 3:55 price).
const p355 = (D, s) => { const B = ETF(D, s); return B ? C.priceAt(B, 955) : null; };
const chg355 = (D, s) => { const p = p355(D, s); return p && D.prev[s] ? p / D.prev[s] - 1 : null; };
const hold = (D, X, sym, until = 'open', days = 1) => {
  const p = p355(D, sym), n = X && X.fwd(sym, days);
  if (!p || !n) return [];
  const exit = until === 'open' ? n.o : n.c, out = until === 'open' ? 0.0005 : 0.0002;
  return exit ? [{ sym, ret: (exit * (1 - out)) / (p * 1.0002) - 1, why: until === 'open' ? 'next open' : `close +${days}d` }] : [];
};
const ibs = (D, s) => { const B = ETF(D, s); if (!B) return null; const p = C.priceAt(B, 955), h = C.highBetween(B, 570, 955), l = C.lowBetween(B, 570, 955); return p && h > l ? (p - l) / (h - l) : null; };
def('O_spy', 'Overnight: SPY bought at 3:55, sold at the next 9:30 open, every day', 'Overnight', (D, L, X) => hold(D, X, 'SPY'));
def('O_tqqq', 'Overnight (3x): TQQQ bought at 3:55, sold at the next open, every day', 'Overnight', (D, L, X) => hold(D, X, 'TQQQ'));
def('O_dnT', 'Overnight after a down day (3x): QQQ down 1%+ at 3:55 → TQQQ to the next open', 'Overnight', (D, L, X) => ((chg355(D, 'QQQ') ?? 0) <= -0.01 ? hold(D, X, 'TQQQ') : []));
def('O_upT', 'Overnight after an up day (3x): QQQ up 1%+ at 3:55 → TQQQ to the next open', 'Overnight', (D, L, X) => ((chg355(D, 'QQQ') ?? 0) >= 0.01 ? hold(D, X, 'TQQQ') : []));
def('I_ibsSpy', 'Weak close: SPY in the bottom 20% of its day range at 3:55 → buy SPY, sell at the next close', 'Overnight', (D, L, X) => ((ibs(D, 'SPY') ?? 1) < 0.2 ? hold(D, X, 'SPY', 'close') : []));
def('I_ibsT', 'Weak close (3x): QQQ in the bottom 20% of its day range at 3:55 → TQQQ to the next close', 'Overnight', (D, L, X) => ((ibs(D, 'QQQ') ?? 1) < 0.2 ? hold(D, X, 'TQQQ', 'close') : []));
def('I_ibsTo', 'Weak close (3x), overnight only: QQQ in the bottom 20% at 3:55 → TQQQ to the next open', 'Overnight', (D, L, X) => ((ibs(D, 'QQQ') ?? 1) < 0.2 ? hold(D, X, 'TQQQ') : []));
def('I_dn2T', 'Two down days (3x): QQQ down yesterday and down at 3:55 today → TQQQ to the next close', 'Overnight', (D, L, X) => {
  const y = X && X.past('QQQ', 2), c = chg355(D, 'QQQ');
  return y && D.prev.QQQ < y.c && c != null && c < 0 ? hold(D, X, 'TQQQ', 'close') : [];
});
def('T_tom', 'Month-end (3x): last trading day of the month at 3:55 → TQQQ, sell at the close of the 3rd trading day', 'Month-end', (D, L, X) => (X && X.monthEnd ? hold(D, X, 'TQQQ', 'close', 3) : []));
def('T_tomSpy', 'Month-end (1x): same with SPY', 'Month-end', (D, L, X) => (X && X.monthEnd ? hold(D, X, 'SPY', 'close', 3) : []));
def('B_spyDay', 'Baseline: SPY open to close every day', 'Baselines', (D) => { const B = ETF(D, 'SPY'); const b = B && C.barFrom(B, 570); return b ? etfTrade(D, 'SPY', b.m, 960, { raw: b.o }) : []; });

// ----- Dec 9 batch: earnings, sector sympathy, pre-earnings run-up, Fed days (rules only; Gemini not involved)
const closeAbove = (B, from, to) => { for (let m = from; m < to; m += 5) { const b = B.find(z => z.m === m), vw = C.vwapAt(B, m + 5); if (!b || !vw || b.c <= vw) return false; } return true; };
// 1) Beat-and-raise breakout: after 9:45 (to 11:00) a 5-min close above the 9:30-9:45 high and above VWAP → buy the next bar;
//    stop at the 15-minute low or -2.5%, whichever is tighter; sell 3:55. Up to 2, best EPS surprise first.
function earnBreak(D, L, { tech = false, pullback = false } = {}) {
  const out = [];
  for (const x of L.earnUp) {
    if (out.length >= 2) break;
    if (tech && !x.tech) continue;
    const B = fullB(D, x.s); if (!B) continue;
    const hi = C.highBetween(B, 570, 585), lo = C.lowBetween(B, 570, 585);
    let i;
    if (!pullback) i = B.findIndex(b => b.m >= 585 && b.m < 660 && b.c > hi && b.c > (C.vwapAt(B, b.m + 5) || Infinity));
    else i = B.findIndex(b => { if (b.m < 585 || b.m >= 660) return false; const vw = C.vwapAt(B, b.m + 5); return vw && b.l <= vw * 1.003 && b.c >= vw; });
    if (i < 0 || !B[i + 1]) continue;
    const raw = B[i + 1].o, fill = raw * (1 + slip(x.s, false));
    const stopPx = pullback ? Math.max(fill * 0.975, (C.vwapAt(B, B[i].m + 5) || 0) * 0.99) : Math.max(lo, fill * 0.975);
    const r = simulate(B, { sym: x.s, entryM: B[i + 1].m, raw, stopPx, stopFrom: B[i + 1].m, exitM: 955 });
    if (r) out.push({ sym: x.s, ...r });
  }
  return out;
}
def('E1_beat', '#1 Beat breakout: EPS beat 5%+, opens 2–8% up, breaks the 9:30–9:45 high above VWAP before 11; stop range low / −2.5%, sell 3:55', 'Earnings & events', (D, L) => earnBreak(D, L));
def('E1_tech', '#1 Same, tech / software / chip stocks only', 'Earnings & events', (D, L) => earnBreak(D, L, { tech: true }));
def('E1_pb', '#1 Same picks, no-chase entry: buy a pullback that holds VWAP (9:45–11:00) instead of the breakout', 'Earnings & events', (D, L) => earnBreak(D, L, { pullback: true }));
// 2) Beat but sold off: big company beat, opened 3-7% lower; at 10:00 (or 10:30) back above VWAP for 15 minutes → buy; −2.5% stop; sell 3:55.
function earnFade(D, L, { m = 600, needBeat = true } = {}) {
  return L.earnDn.filter(x => !needBeat || x.beat).map(x => {
    const B = fullB(D, x.s); if (!B) return null;
    const p = C.priceAt(B, m), vw = C.vwapAt(B, m);
    return p && vw && p > vw && closeAbove(B, m - 15, m) ? { s: x.s, B, p } : null;
  }).filter(Boolean).slice(0, 2).map(t => { const r = simulate(t.B, { sym: t.s, entryM: m, raw: t.p, stopPx: t.p * 1.0005 * 0.975, stopFrom: m, exitM: 955 }); return r && { sym: t.s, ...r }; }).filter(Boolean);
}
def('E2_fade', '#2 Beat but sold off: $10B+ company beat, opens 3–7% down, above VWAP 9:45–10:00 → buy 10:00; −2.5% stop, sell 3:55', 'Earnings & events', (D, L) => earnFade(D, L));
def('E2_1030', '#2 Same, confirmation at 10:30 instead of 10:00', 'Earnings & events', (D, L) => earnFade(D, L, { m: 630 }));
def('E2_any', '#2 Control: same rule on every earnings gap-down, beat or miss (does the beat matter?)', 'Earnings & events', (D, L) => earnFade(D, L, { needBeat: false }));
// 3) Sector sympathy laggard: the group's leader beat and is up 4%+ at 9:45; buy the peer that is green, above VWAP,
//    and up less than half as much as the leader (the weakest first); −2.5% stop; sell 3:55.
function sympathy(D, L, { n = 1, leadMin = 0.04 } = {}) {
  const out = [];
  for (const ld of L.symp.filter(x => x.role === 'leader')) {
    const lb = fullB(D, ld.s); const lp = lb && C.priceAt(lb, 585); if (!lp || !D.prev[ld.s]) continue;
    const lchg = lp / D.prev[ld.s] - 1; if (lchg < leadMin) continue;
    const peers = L.symp.filter(x => x.role === 'peer' && x.lead === ld.s).map(x => {
      const B = fullB(D, x.s); const p = B && C.priceAt(B, 585); if (!p || !D.prev[x.s]) return null;
      const chg = p / D.prev[x.s] - 1;
      return chg > 0 && chg < lchg / 2 && aboveVwap(D, x.s, 585) ? { s: x.s, B, p, chg } : null;
    }).filter(Boolean).sort((a, b) => a.chg - b.chg).slice(0, n);
    for (const t of peers) { const r = simulate(t.B, { sym: t.s, entryM: 585, raw: t.p, stopPx: t.p * 1.0005 * 0.975, stopFrom: 585, exitM: 955 }); if (r) out.push({ sym: t.s, ...r, why: `${r.why} (${ld.s})` }); }
  }
  return out.slice(0, 2);
}
def('E3_symp', '#3 Sympathy laggard: group leader beat and is up 4%+ at 9:45 → buy the weakest green peer above VWAP; −2.5% stop, sell 3:55', 'Earnings & events', (D, L) => sympathy(D, L));
def('E3_two', '#3 Same, the two weakest peers', 'Earnings & events', (D, L) => sympathy(D, L, { n: 2 }));
def('E3_lead3', '#3 Same, leader up 3%+ instead of 4%+', 'Earnings & events', (D, L) => sympathy(D, L, { leadMin: 0.03 }));
// 4) Pre-earnings run-up: 3 trading days before the reaction day, at the close, buy stocks that beat their last 3 reports and
//    are above their 20-day average but not up 8%+ in 2 weeks; sell at the close the day before the report reaches the market
//    (never holds through it); −3% stop on the daily low. Daily bars, close prices (stand-in for 3:55).
function runUp(D, X, { streak = 3, techOnly = false, n = 2 } = {}) {
  if (!X) return [];
  const inElig = new Set(D.elig);
  const cands = EARN.entries(D.d).filter(e => inElig.has(e.s) && D.prev[e.s] >= 10 && D.prev[e.s] <= 150 && (D.avgv[e.s] || 0) >= 2e6
    && (streak === 0 || (e.last3.length === 3 && e.last3.filter(Boolean).length >= streak)) && (!techOnly || TECH.has(e.s)));
  const out = [];
  for (const e of cands.sort((a, b) => (b.mcap || 0) - (a.mcap || 0))) {
    if (out.length >= n) break;
    const t0 = X.fwd(e.s, 0); if (!t0 || !t0.c) continue;
    const past = []; for (let j = 0; j < 20; j++) { const b = X.past(e.s, j); if (b && b.c) past.push(b.c); }
    if (past.length < 18) continue;
    const ma = past.reduce((a, b) => a + b, 0) / past.length, b10 = X.past(e.s, 10);
    if (t0.c <= ma || (b10 && b10.c && t0.c / b10.c - 1 >= 0.08)) continue;
    const fill = t0.c * 1.0005, stop = fill * 0.97;
    let ret = null, why = 'close +3d';
    for (let j = 1; j <= 3; j++) {
      const b = X.fwd(e.s, j); if (!b || !b.c) { ret = null; break; }
      if (b.l != null && b.l <= stop) { ret = (Math.min(b.o, stop) * 0.9995) / fill - 1; why = `stop day ${j}`; break; }
      if (j === 3) ret = (b.c * 0.9995) / fill - 1;
    }
    if (ret != null) out.push({ sym: e.s, ret, why });
  }
  return out;
}
def('E4_runup', '#4 Pre-earnings run-up: beat the last 3 reports, above 20-day average → buy at the close 3 days before, sell the day before the report; −3% stop', 'Earnings & events', (D, L, X) => runUp(D, X));
def('E4_tech', '#4 Same, tech / software / chip stocks only', 'Earnings & events', (D, L, X) => runUp(D, X, { techOnly: true }));
def('E4_any', '#4 Control: same, with no beat-history requirement', 'Earnings & events', (D, L, X) => runUp(D, X, { streak: 0 }));
// 5) Fed-day drift: on a Fed decision day, buy at 9:45 and sell at 1:55 (before the 2:00 statement). Skips if SPY is down 1.5%+ at 7:40.
const fedOk = (D) => FOMC.has(D.d) && (idxChg(D, 'SPY', 460) ?? 0) > -0.015;
def('E5_spy', '#5 Fed day: SPY 9:45 → 1:55 on Fed decision days', 'Earnings & events', (D) => (fedOk(D) ? etfTrade(D, 'SPY', 585, 835) : []));
def('E5_qqq', '#5 Fed day: QQQ 9:45 → 1:55', 'Earnings & events', (D) => (fedOk(D) ? etfTrade(D, 'QQQ', 585, 835) : []));
def('E5_tqqq', '#5 Fed day (3x): TQQQ 9:45 → 1:55', 'Earnings & events', (D) => (fedOk(D) ? etfTrade(D, 'TQQQ', 585, 835) : []));
def('E5_ctrl', '#5 Control: SPY 9:45 → 1:55 on every day that is NOT a Fed day', 'Earnings & events', (D) => (!FOMC.has(D.d) && (idxChg(D, 'SPY', 460) ?? 0) > -0.015 ? etfTrade(D, 'SPY', 585, 835) : []));

// ----- Dec 9 batch 2: after-the-report earnings rules. Daily ones decide at the reaction day's close (close price = 3:55 stand-in).
const rChg = (r) => r.c / r.pc - 1, rGap = (r) => r.o / r.pc - 1, rStr = (r) => (r.h > r.l ? (r.c - r.l) / (r.h - r.l) : null);
function holdDays(X, s, days, stopPct = 0.03) {
  const t0 = X && X.fwd(s, 0); if (!t0 || !t0.c) return null;
  const fill = t0.c * 1.0005, stop = fill * (1 - stopPct);
  for (let j = 1; j <= days; j++) {
    const b = X.fwd(s, j); if (!b || !b.c) return null;
    if (b.l != null && b.l <= stop) return { ret: (Math.min(b.o, stop) * 0.9995) / fill - 1, why: `stop day ${j}` };
    if (j === days) return { ret: (b.c * 0.9995) / fill - 1, why: `close +${days}d` };
  }
  return null;
}
const reactPool = (D, pred, rank = (a, b) => (b.sur ?? 0) - (a.sur ?? 0)) => {
  const inElig = new Set(D.elig);
  return EARN.reactions(D.d).filter(e => e.r && inElig.has(e.s) && D.prev[e.s] >= 10 && D.prev[e.s] <= 150 && (D.avgv[e.s] || 0) >= 2e6 && pred(e)).sort(rank);
};
const holdPicks = (X, pool, days, stopPct, n = 2) => { const out = []; for (const e of pool) { if (out.length >= n) break; const r = holdDays(X, e.s, days, stopPct); if (r) out.push({ sym: e.s, ...r }); } return out; };
// N1) Post-earnings drift: EPS beat 5%+, up 3%+ on the reaction day and closing in the top quarter of its range → buy the close, hold.
const driftOk = (e, needBeat = true) => (!needBeat || (e.sur != null && e.sur >= 0.05 && e.fc > 0 && (e.n || 0) >= 2)) && rChg(e.r) >= 0.03 && (rStr(e.r) ?? 0) >= 0.75;
def('N1_drift1', '#N1 Earnings drift: beat 5%+, up 3%+ and closing near the high on report day → buy the close, sell next close; −3% stop', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => driftOk(e)), 1, 0.03));
def('N1_drift3', '#N1 Same, hold 3 days', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => driftOk(e)), 3, 0.03));
def('N1_drift5', '#N1 Same, hold 5 days (−4% stop)', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => driftOk(e)), 5, 0.04));
def('N1_any3', '#N1 Control: strong report-day close, no beat required, hold 3 days', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => driftOk(e, false), (a, b) => rChg(b.r) - rChg(a.r)), 3, 0.03));
// N2) Day-2 continuation: the morning after a strong beat day; at 9:45 still above VWAP and above yesterday's close → buy; −2.5% stop; sell 3:55.
def('N2_day2', '#N2 Day-2 continuation: strong beat day yesterday; 9:45 above VWAP and yesterday\'s close → buy; −2.5% stop, sell 3:55', 'Earnings batch 2', (D, L) =>
  L.day2.map(x => { const B = fullB(D, x.s); const p = B && C.priceAt(B, 585); return p && p > D.prev[x.s] && aboveVwap(D, x.s, 585) ? { s: x.s, B, p } : null; })
    .filter(Boolean).slice(0, 2).map(t => { const r = simulate(t.B, { sym: t.s, entryM: 585, raw: t.p, stopPx: t.p * 1.0005 * 0.975, stopFrom: 585, exitM: 955 }); return r && { sym: t.s, ...r }; }).filter(Boolean));
def('N2_open', '#N2 Same stocks, buy at the 9:30 open with no check; −2.5% stop, sell 3:55', 'Earnings batch 2', (D, L) =>
  L.day2.slice(0, 2).map(x => { const B = fullB(D, x.s); const b = B && C.barFrom(B, 570); if (!b || b.m > 570) return null; const r = simulate(B, { sym: x.s, entryM: 570, raw: b.o, stopPx: b.o * 1.0005 * 0.975, stopFrom: 570, exitM: 955 }); return r && { sym: x.s, ...r }; }).filter(Boolean));
// N3) Overreaction bounce: beat estimates but fell 8%+ on the report day → buy the close, hold; wide stop (−5%).
const bigDrop = (e) => rChg(e.r) <= -0.08;
def('N3_bounce3', '#N3 Overreaction bounce: beat but down 8%+ on report day → buy the close, hold 3 days; −5% stop', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => e.beat === true && bigDrop(e), (a, b) => rChg(a.r) - rChg(b.r)), 3, 0.05));
def('N3_bounce1', '#N3 Same, hold 1 day', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => e.beat === true && bigDrop(e), (a, b) => rChg(a.r) - rChg(b.r)), 1, 0.05));
def('N3_miss3', '#N3 Control: missed and down 8%+ → buy the close, hold 3 days', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, e => e.beat === false && bigDrop(e), (a, b) => rChg(a.r) - rChg(b.r)), 3, 0.05));
// N4) Mega-cap report → index: a mega-cap opens 2%+ up (or down) on its report → TQQQ (or SQQQ) 9:45 → 3:55.
const MEGA = new Set(['NVDA', 'AAPL', 'AMZN', 'GOOGL', 'AVGO', 'TSLA', 'MSFT', 'META']);
const megaGap = (D) => { const g = EARN.reactions(D.d).filter(e => MEGA.has(e.s) && e.r).map(e => rGap(e.r)); return g.length ? g.sort((a, b) => Math.abs(b) - Math.abs(a))[0] : null; };
def('N4_up', '#N4 Mega-cap beat gap-up: NVDA/AAPL/AMZN/GOOGL/AVGO/TSLA opens 2%+ up on its report → TQQQ 9:45 → 3:55', 'Earnings batch 2', (D) => {
  const beatUp = EARN.reactions(D.d).some(e => MEGA.has(e.s) && e.r && e.beat && rGap(e.r) >= 0.02); return beatUp ? etfTrade(D, 'TQQQ', 585, 955) : []; });
def('N4_upQ', '#N4 Same, QQQ (1x)', 'Earnings batch 2', (D) => {
  const beatUp = EARN.reactions(D.d).some(e => MEGA.has(e.s) && e.r && e.beat && rGap(e.r) >= 0.02); return beatUp ? etfTrade(D, 'QQQ', 585, 955) : []; });
def('N4_dir', '#N4 Follow the biggest mega-cap gap either way (2%+): up → TQQQ, down → SQQQ, 9:45 → 3:55', 'Earnings batch 2', (D) => {
  const g = megaGap(D); return g == null ? [] : g >= 0.02 ? etfTrade(D, 'TQQQ', 585, 955) : g <= -0.02 ? etfTrade(D, 'SQQQ', 585, 955) : []; });
// N5) Under-reaction: EPS beat by 20%+ but the stock moved only 0-4% and closed above its open → buy the close, hold 3 days.
const bigBeat = (e) => e.sur != null && e.sur >= 0.2 && e.fc >= 0.1 && (e.n || 0) >= 2;
def('N5_under', '#N5 Under-reaction: beat by 20%+ but up only 0–4% and closed above the open → buy the close, hold 3 days; −3% stop', 'Earnings batch 2', (D, L, X) =>
  holdPicks(X, reactPool(D, e => bigBeat(e) && rChg(e.r) >= 0 && rChg(e.r) <= 0.04 && e.r.c > e.r.o), 3, 0.03));
def('N5_all', '#N5 Control: every 20%+ beat, whatever the reaction, hold 3 days', 'Earnings batch 2', (D, L, X) => holdPicks(X, reactPool(D, bigBeat), 3, 0.03));

// ---------- scoring ----------
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
function score(days, dayRets, trades, label) {
  // days: all dates in range; dayRets: Map date -> return (missing = flat, money in cash)
  let eq = 1, peak = 1, mdd = 0;
  const series = days.map(d => dayRets.get(d) || 0);
  const curve = [];
  series.forEach((r, i) => { eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); if (i % 5 === 0 || i === series.length - 1) curve.push([days[i], +(250 * eq).toFixed(2)]); });
  const part = (pred) => { let e = 1; days.forEach((d, i) => { if (pred(d)) e *= 1 + series[i]; }); return e - 1; };
  const rets = trades.map(t => t.ret);
  const yrs = days.length / 252;
  return {
    label, trades: trades.length, daysTraded: dayRets.size, exposure: dayRets.size / days.length,
    total: eq - 1, end250: +(250 * eq).toFixed(2), cagr: Math.pow(eq, 1 / yrs) - 1,
    sharpe: sd(series) ? (mean(series) / sd(series)) * Math.sqrt(252) : 0, maxDD: mdd,
    winRate: rets.length ? rets.filter(r => r > 0).length / rets.length : null, avgTrade: mean(rets),
    tStat: rets.length > 2 && sd(rets) ? mean(rets) / (sd(rets) / Math.sqrt(rets.length)) : 0,
    train: part(d => d < '2026-01-01'), test: part(d => d >= '2026-01-01'),
    exits: trades.reduce((o, t) => { o[t.why] = (o[t.why] || 0) + 1; return o; }, {}), curve,
  };
}

// Run every strategy over a sequence of day objects. Returns per-strategy trades keyed by date.
function runDay(D, only, X = null) {
  const L = lists(D), out = {};
  for (const st of Object.values(S)) {
    if (only && !only.includes(st.id)) continue;
    let t = [];
    try { t = st.fn(D, L, X) || []; } catch (e) { t = []; }
    if (t.length) out[st.id] = t;
  }
  return out;
}

module.exports = { lists, listSymbols, simulate, slip, STRATS: S, runDay, score, mean, sd };
