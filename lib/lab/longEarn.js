'use strict';
// Long-history check for the earnings-drop bounce (batch 2, N3) and its controls: Jan 2016 to the start of the
// 2-year cache (Dec 2024), data the rules were not designed on. Rules and the pass bar were fixed before this ran.
// Daily bars only. Each stock is processed in small chunks so memory stays low; only candidate trades are kept.
// Pass (same bar as long.js) = positive total, t-stat >= 2, at most 3 losing calendar years, and better than
// holding SPY (total return or Sharpe) over the same years.
const path = require('path');
const C = require('./common');
const store = require('../store');
const earn = require('./earnings');
const { score } = require('./strats');

const FROM = '2015-09-01', START = '2016-01-04', END = '2024-12-04', BARS_TO = '2024-12-31';
const EFILE = () => path.join(C.DIR, 'earnings-long.json.gz');
const STATUS = 'lab-longearn-status.json', RESULTS = 'lab-longearn.json';
const COST = 0.0005; // per side, regular-hours stocks (same as the 2-year lab)
const DROP = -0.08, STOP = 0.05, PICKS = 2;

let job = null;
const save = () => { try { store.writeJSON(STATUS, job); } catch {} };
const say = (m) => { job.log = [...(job.log || []), `${new Date().toISOString().slice(11, 19)} ${m}`].slice(-15); save(); };
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const weekday = (d) => { const w = new Date(`${d}T12:00:00Z`).getUTCDay(); return w > 0 && w < 6; };
const guard = () => { if (C.inTradingWindow()) throw new Error('paused for market hours: start it again after 12:30 PM ET (it resumes where it stopped)'); };

// 1) Earnings calendar, every weekday FROM..END+10, two requests at a time. Resumable.
async function calendar() {
  let E = { byDate: {} };
  try { E = C.readGz(EFILE()); } catch {}
  const want = [];
  for (let d = FROM; d <= addDays(END, 10); d = addDays(d, 1)) if (weekday(d) && !E.byDate[d]) want.push(d);
  job.phase = 'earnings calendar'; job.done = 0; job.of = want.length; save();
  let next = 0, since = 0, fails = 0;
  const worker = async () => {
    while (next < want.length) {
      guard();
      const d = want[next++];
      try { E.byDate[d] = await earn.fetchDate(d); fails = 0; }
      catch (e) { job.failed = (job.failed || 0) + 1; if (++fails >= 15) throw new Error(`Nasdaq kept failing at ${d}: ${e.message}`); }
      job.done++;
      if (++since >= 60) { C.writeGz(EFILE(), E); since = 0; save(); }
      await C.sleep(300);
    }
  };
  try { await Promise.all([worker(), worker()]); } finally { C.writeGz(EFILE(), E); save(); }
  say(`earnings calendar: ${Object.keys(E.byDate).length} dates, ${Object.values(E.byDate).reduce((a, l) => a + l.length, 0)} rows`);
  return E;
}

// Same clean-up as earnings.prepare: one report per company per 20 days, keep the row with a reported EPS.
function reportsBySymbol(E) {
  const bySym = {};
  for (const [d, rows] of Object.entries(E.byDate)) for (const r of rows) (bySym[r.s] ||= []).push({ ...r, ann: d });
  for (const [s, list] of Object.entries(bySym)) {
    list.sort((a, b) => (a.ann < b.ann ? -1 : 1));
    const clean = [];
    for (const r of list) {
      const last = clean.at(-1);
      if (last && (Date.parse(r.ann) - Date.parse(last.ann)) / 864e5 < 20) { if (r.eps != null && last.eps == null) clean[clean.length - 1] = r; continue; }
      clean.push(r);
    }
    bySym[s] = clean.map(r => { const sur = earn.surprise(r.eps, r.fc); return { ...r, beat: sur != null ? sur > 0 : null }; });
  }
  return bySym;
}

// Buy at day k's close, hold `days` trading days; stop on a daily low at −STOP (filled at the stop or the open if lower).
function hold(z, k, days) {
  const fill = z.c[k] * (1 + COST), stop = fill * (1 - STOP);
  let lastC = z.c[k];
  for (let j = 1; j <= days; j++) {
    const o = z.o[k + j], l = z.l[k + j], c = z.c[k + j];
    if (c == null) return { ret: (lastC * (1 - COST)) / fill - 1, why: 'no data' }; // halted / delisted: out at the last close
    if (l != null && l <= stop) return { ret: (Math.min(o ?? stop, stop) * (1 - COST)) / fill - 1, why: `stop day ${j}` };
    lastC = c;
    if (j === days) return { ret: (c * (1 - COST)) / fill - 1, why: `close +${days}d` };
  }
  return null;
}

// 2) Daily bars, 50 stocks at a time → candidate trades.
async function candidates(E) {
  const k = C.keys();
  const spy = (await C.bars(['SPY'], '1Day', FROM, BARS_TO, k)).SPY;
  const cal = spy.map(b => b.t.slice(0, 10)), ci = new Map(cal.map((d, i) => [d, i]));
  const spyC = spy.map(b => b.c);
  const listed = new Set();
  for (const st of ['active', 'inactive']) {
    const a = await C.api(`${C.TRADE}/assets`, { status: st, asset_class: 'us_equity' }, k);
    for (const x of a) if (['NYSE', 'NASDAQ', 'AMEX'].includes(x.exchange) && /^[A-Z]{1,5}$/.test(x.symbol)) listed.add(x.symbol);
  }
  const reps = reportsBySymbol(E);
  const syms = Object.keys(reps).filter(s => listed.has(s)).sort();
  job.phase = 'daily bars'; job.done = 0; job.of = syms.length; save();
  say(`${syms.length} reporting companies found on Alpaca (listed now or delisted)`);
  const nextTd = (d) => { for (let n = 0; n < 6; n++) { const x = addDays(d, n); if (ci.has(x)) return ci.get(x); } return null; };
  const kStart = ci.get(START) ?? nextTd(START), kEnd = nextTd(END);
  const out = []; // { d, s, drop, kind: 'beat'|'miss'|'unknown'|'none', r1, r3 }
  for (let i = 0; i < syms.length; i += 50) {
    guard();
    const part = syms.slice(i, i + 50);
    const raw = await C.bars(part, '1Day', FROM, BARS_TO, k);
    for (const s of part) {
      const z = { o: [], h: [], l: [], c: [], v: [] };
      for (const b of raw[s] || []) { const j = ci.get(b.t.slice(0, 10)); if (j != null) { z.o[j] = b.o; z.h[j] = b.h; z.l[j] = b.l; z.c[j] = b.c; z.v[j] = b.v; } }
      // Reaction days for this company (same rules as the 2-year lab, incl. the 1.5x volume-spike check).
      const react = new Map(); const near = new Set();
      for (const r of reps[s]) {
        const a = ci.has(r.ann) ? ci.get(r.ann) : nextTd(r.ann); if (a == null) continue;
        let rk = a;
        if (ci.has(r.ann)) {
          if (r.time === 'amc') rk = a + 1;
          else if (r.time !== 'bmo') {
            const v0 = z.v[a], v1 = z.v[a + 1]; if (v0 == null || v1 == null) continue; rk = v1 > v0 ? a + 1 : a;
            let sv = 0, nv = 0; for (let j = Math.max(0, a - 20); j < a; j++) if (z.v[j] != null) { sv += z.v[j]; nv++; }
            if (nv >= 10 && z.v[rk] < 1.5 * (sv / nv)) continue;
          }
        }
        react.set(rk, r.beat === true ? 'beat' : r.beat === false ? 'miss' : 'unknown');
        near.add(rk - 1); near.add(rk); near.add(rk + 1);
      }
      for (let j = Math.max(kStart, 21); j < kEnd; j++) {
        if (z.c[j] == null || z.c[j - 1] == null) continue;
        const drop = z.c[j] / z.c[j - 1] - 1; if (drop > DROP) continue;
        const pc = z.c[j - 1]; if (pc < 10 || pc > 150) continue;
        let sv = 0, sd = 0, nv = 0; for (let q = j - 20; q < j; q++) if (z.v[q] != null && z.c[q] != null) { sv += z.v[q]; sd += z.v[q] * z.c[q]; nv++; }
        if (nv < 15 || sv / nv < 2e6 || sd / nv < 20e6) continue; // 2M+ shares and $20M+ a day, like the live universe
        const kind = react.get(j) || (near.has(j) ? null : 'none'); if (!kind) continue; // skip days next to a report
        const r1 = hold(z, j, 1), r3 = hold(z, j, 3);
        if (r1 && r3) out.push({ d: cal[j], s, drop, kind, r1, r3 });
      }
    }
    job.done = Math.min(i + 50, syms.length); job.trades = out.length;
    if ((i / 50) % 10 === 0) save();
  }
  return { out, cal, spyC, kStart, kEnd };
}

const RULES = {
  L_bounce3: { label: 'Beat but down 8%+ on report day → buy the close, hold 3 days, −5% stop (batch-2 N3)', kinds: ['beat'], h: 'r3' },
  L_bounce1: { label: 'Same, hold 1 day', kinds: ['beat'], h: 'r1' },
  L_miss3: { label: 'Control: missed and down 8%+ → hold 3 days', kinds: ['miss'], h: 'r3' },
  L_earn3: { label: 'Control: any earnings-day drop of 8%+ (beat, miss or no estimate) → hold 3 days', kinds: ['beat', 'miss', 'unknown'], h: 'r3' },
  L_drop3: { label: 'Control: 8%+ drop on a day with NO earnings → hold 3 days (is it just big-drop bounce?)', kinds: ['none'], h: 'r3' },
};

function evaluate({ out, cal, spyC, kStart, kEnd }) {
  const days = cal.slice(kStart, kEnd);
  const spyRets = new Map(); for (let k = kStart; k < kEnd; k++) if (spyC[k] && spyC[k - 1]) spyRets.set(cal[k], spyC[k] / spyC[k - 1] - 1);
  const bench = score(days, spyRets, [], 'Hold SPY');
  const years = (m) => { const y = {}; for (const [d, r] of m) y[d.slice(0, 4)] = (y[d.slice(0, 4)] ?? 1) * (1 + r); return Object.fromEntries(Object.entries(y).map(([a, v]) => [a, +(v - 1).toFixed(4)])); };
  const res = { range: [days[0], days.at(-1)], days: days.length, benchmark: { total: bench.total, sharpe: bench.sharpe, years: years(spyRets) }, candidates: out.length, results: {} };
  for (const [id, R] of Object.entries(RULES)) {
    const byDay = new Map();
    for (const t of out) if (R.kinds.includes(t.kind)) (byDay.get(t.d) || byDay.set(t.d, []).get(t.d)).push(t);
    const rets = new Map(), trades = [];
    for (const [d, list] of byDay) {
      const pick = list.sort((a, b) => a.drop - b.drop).slice(0, PICKS); // biggest drops first
      const rs = pick.map(t => t[R.h].ret);
      rets.set(d, rs.reduce((a, b) => a + b, 0) / rs.length);
      for (const t of pick) trades.push({ d, sym: t.s, ret: t[R.h].ret, why: t[R.h].why, drop: +t.drop.toFixed(3) });
    }
    const sc = score(days, rets, trades, R.label), y = years(rets), losing = Object.values(y).filter(v => v < 0).length;
    const sorted = trades.slice().sort((a, b) => b.ret - a.ret);
    res.results[id] = { label: R.label, trades: sc.trades, avgTrade: sc.avgTrade, winRate: sc.winRate, tStat: sc.tStat, total: sc.total, cagr: sc.cagr, sharpe: sc.sharpe, maxDD: sc.maxDD,
      years: y, losingYears: losing, exits: sc.exits, best: sorted.slice(0, 5), worst: sorted.slice(-5).reverse(),
      verified: sc.total > 0 && sc.tStat >= 2 && losing <= 3 && (sc.total > bench.total || sc.sharpe > bench.sharpe) };
  }
  return res;
}

async function run() {
  if (job?.running) throw new Error('Already running.');
  job = { running: true, startedAt: new Date().toISOString(), log: [] }; save();
  const stopPing = C.keepAlive();
  try {
    const E = await calendar();
    const cands = await candidates(E);
    job.phase = 'scoring'; save();
    const res = evaluate(cands);
    res.finishedAt = new Date().toISOString();
    res.notes = ['Rules and pass bar fixed before this data was read. Prices: Alpaca daily bars (split-adjusted), stocks listed now or delisted since.',
      'Universe each day: prior close $10-$150, 20-day average 2M+ shares and $20M+ traded. Up to 2 trades a day (biggest drops first); a day\'s return is their average.',
      'Costs 0.05% per side. Report day found as in the 2-year lab (Nasdaq date, then the bigger-volume day of that day and the next, confirmed by a 1.5x volume spike).'];
    store.writeJSON(RESULTS, res);
    job.phase = 'done'; say('done');
    return res;
  } catch (e) { job.error = e.message; job.phase = 'stopped'; say(`stopped: ${e.message}`); throw e; }
  finally { job.running = false; job.finishedAt = new Date().toISOString(); save(); stopPing(); }
}

function status() {
  const st = job && job.running ? job : store.readJSON(STATUS, job || { running: false });
  const res = store.readJSON(RESULTS, null);
  return { job: st, results: res };
}

module.exports = { run, status, evaluate, RULES };
