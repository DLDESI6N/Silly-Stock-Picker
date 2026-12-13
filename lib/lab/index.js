'use strict';
// Strategy lab entry point: build the cache, score every strategy, replay Gemini picks.
const store = require('../store');
const C = require('./common');
const data = require('./data');
const { STRATS, runDay, score, mean } = require('./strats');
const gem = require('./gemini');
const earn = require('./earnings');

let runJob = { running: false };
const RESULTS = 'lab-results.json';

async function runAll() {
  if (runJob.running) throw new Error('Already scoring.');
  runJob = { running: true, startedAt: new Date().toISOString(), done: 0 };
  const stopPing = C.keepAlive();
  try {
    const days = C.cachedDays();
    if (!days.length) throw new Error('No cached days yet: build the data cache first.');
    runJob.of = days.length;
    const acc = Object.fromEntries(Object.keys(STRATS).map(id => [id, { rets: new Map(), trades: [] }]));
    const meta = C.readGz(C.metaFile());
    const ci = new Map(meta.cal.map((d, i) => [d, i]));
    try { earn.prepare(meta); } catch {} // earnings index for the E1-E4 rules (empty if not downloaded)
    // Daily bars around day d for overnight / multi-day rules: fwd(s, n) = n trading days later, past(s, n) = n days before.
    const ctx = (d) => {
      const k = ci.get(d); if (k == null) return null;
      const bar = (s, j) => { const z = meta.daily[s]; return z && j >= 0 && j < meta.cal.length && z.c[j] != null ? { o: z.o[j], c: z.c[j], h: z.h ? z.h[j] : null, l: z.l ? z.l[j] : null } : null; };
      return { fwd: (s, n) => bar(s, k + n), past: (s, n) => bar(s, k - n), monthEnd: !!meta.cal[k + 1] && meta.cal[k + 1].slice(0, 7) !== d.slice(0, 7) };
    };
    for (const d of days) {
      const out = runDay(C.readGz(C.dayFile(d)), null, ctx(d));
      for (const [id, t] of Object.entries(out)) {
        acc[id].rets.set(d, mean(t.map(x => x.ret)));
        for (const x of t) acc[id].trades.push({ d, sym: x.sym, ret: x.ret, why: x.why });
      }
      ++runJob.done; await new Promise(r => setImmediate(r)); // let keep-alive pings be served
    }
    // Benchmark: $250 held in SPY the whole time (close to close).
    const spy = meta.daily.SPY.c, spyRets = new Map();
    for (const d of days) { const i = ci.get(d); if (spy[i] && spy[i - 1]) spyRets.set(d, spy[i] / spy[i - 1] - 1); }
    const bench = score(days, spyRets, [...spyRets].map(([d, ret]) => ({ d, ret, why: 'hold' })), 'Buy and hold SPY the whole time');
    // Reference only (breaks the same-day rule): SPY bought at the close, sold at the next open.
    const spyO = meta.daily.SPY.o || [], night = new Map();
    for (const d of days) { const i = ci.get(d); if (spy[i - 1] && spyO[i]) night.set(d, (spyO[i] * 0.9998) / (spy[i - 1] * 1.0002) - 1); }
    const overnight = score(days, night, [...night].map(([d, ret]) => ({ d, ret, why: 'overnight' })), 'Reference: SPY held overnight only (buy at close, sell next open)');
    const results = {};
    for (const [id, a] of Object.entries(acc)) {
      const r = score(days, a.rets, a.trades, STRATS[id].label);
      const sorted = a.trades.slice().sort((x, y) => y.ret - x.ret);
      r.group = STRATS[id].group;
      r.best = sorted.slice(0, 3); r.worst = sorted.slice(-3).reverse();
      // "Verified": profitable after costs in both halves, statistically meaningful, and better than holding SPY.
      r.verified = r.train > 0 && r.test > 0 && r.tStat >= 2 && (r.total > bench.total || r.sharpe > bench.sharpe);
      results[id] = r;
    }
    const out = { finishedAt: new Date().toISOString(), range: [days[0], days.at(-1)], days: days.length, benchmark: bench, overnight, results,
      notes: ['Each strategy uses only data available at its decision time; candidate lists are ranked over every liquid stock that day.',
        'Universe: stocks that were liquid ($2-$250, $20M+/day) at the time, including ones delisted since.',
        'Costs per side: stocks 0.2% pre-market / 0.05% regular hours; SPY/QQQ/TQQQ/PSQ 0.05% pre-market / 0.02% regular. Take-profits fill at the limit.',
        'Train = before 2026, test = 2026. "Verified" = positive in both, t-stat >= 2, and beats buy-and-hold SPY on total return or Sharpe.'] };
    // Long-history check (2016 to the start of the cache) for the daily-bar rules; needs one Alpaca call the first time.
    out.long = await require('./long').run().catch(e => ({ error: e.message }));
    // Third-strategy search: daily rules on bonds, gold, small caps, sectors (batch D2).
    out.daily2 = await require('./daily2').run().catch(e => ({ error: e.message }));
    // Batch 3: single-stock rules on the 2-year cache.
    out.stocks3 = await require('./stocks3').run().catch(e => ({ error: e.message }));
    store.writeJSON(RESULTS, out);
    store.writeJSON('lab-trades.json', Object.fromEntries(Object.entries(acc).map(([id, a]) => [id, a.trades])));
    runJob = { running: false, finishedAt: out.finishedAt };
    return out;
  } catch (e) {
    runJob = { running: false, error: e.message };
    throw e;
  } finally { stopPing(); }
}

function status({ full = false } = {}) {
  const res = store.readJSON(RESULTS, null);
  const slim = res && !full ? { ...res, benchmark: { ...res.benchmark, curve: undefined }, overnight: res.overnight && { ...res.overnight, curve: undefined }, results: Object.fromEntries(Object.entries(res.results).map(([k, v]) => [k, { ...v, curve: undefined }])) } : res;
  return { cache: { days: C.cachedDays().length, mb: +(C.cacheBytes() / 1e6).toFixed(1) }, build: data.status(), earnings: earn.status(), scoring: runJob, results: slim, gemini: gem.status({ full }) };
}

// Download the earnings calendar (resumable), index it, then fetch 5-minute bars for any new candidate symbols.
async function augment() {
  await earn.build();
  earn.prepare(C.readGz(C.metaFile()));
  await data.augment();
}

module.exports = { build: data.build, augment, runAll, replay: gem.replay, status };
