'use strict';
// Rule backtester. Replays the bot's mechanical rules on Alpaca historical bars (data only, the
// Alpaca key never trades). It tests RULES, not Gemini's picks: each day's candidates are chosen
// by price, gap and volume alone. Known biases (reported with the results): the universe is
// today's liquid stocks (survivorship). 7:40 picks use only pre-market data (no look-ahead).
const store = require('./store');

const DATA = 'https://data.alpaca.markets/v2';
const TRADE = 'https://paper-api.alpaca.markets/v2';
const SLIP_PRE = 0.002;   // pre-market entry slippage (thin books)
const SLIP_REG = 0.0005;  // regular-session slippage each way
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let running = false;

const empty = () => ({ status: 'idle' });
const state = () => store.readJSON('backtest.json', empty);
const setState = (patch) => store.update('backtest.json', empty, s => ({ ...s, ...patch }));
const log = (msg) => store.update('backtest.json', empty, s => { s.log = [...(s.log || []), `${new Date().toISOString().slice(11, 19)} ${msg}`].slice(-30); return s; });
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

let lastCall = 0;
async function api(base, path, params, keys) {
  const qs = new URLSearchParams(params).toString();
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastCall + 330 - Date.now(); // stay under 200 calls/min
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    let r;
    try { r = await fetch(`${base}${path}?${qs}`, { headers: { 'APCA-API-KEY-ID': keys.id, 'APCA-API-SECRET-KEY': keys.secret }, signal: AbortSignal.timeout(45000) }); }
    catch (e) { await sleep(3000 * (attempt + 1)); continue; }
    if (r.status === 429 || r.status >= 500) { await sleep(3000 * (attempt + 1)); continue; }
    const text = await r.text();
    if (!r.ok) throw new Error(`Alpaca ${path} ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }
  throw new Error(`Alpaca ${path}: gave up after retries`);
}

async function bars(symbols, timeframe, start, end, keys) {
  const out = {};
  let token = null;
  do {
    const p = { symbols: symbols.join(','), timeframe, start, end, limit: 10000, adjustment: 'split', feed: 'sip' };
    if (token) p.page_token = token;
    const j = await api(DATA, '/stocks/bars', p, keys);
    for (const [s, list] of Object.entries(j.bars || {})) (out[s] ||= []).push(...list);
    token = j.next_page_token;
  } while (token);
  return out;
}

// Today's liquid common stocks priced $2-$250 (whole shares must fit a ~$250 account), top 700 by
// 20-day dollar volume. ETFs (mostly NYSE Arca / Cboe BZX listed) are left out.
async function universe(keys, endDate) {
  const assets = await api(TRADE, '/assets', { status: 'active', asset_class: 'us_equity' }, keys);
  const syms = assets.filter(a => a.tradable && ['NYSE', 'NASDAQ', 'AMEX'].includes(a.exchange) && /^[A-Z]{1,5}$/.test(a.symbol)).map(a => a.symbol);
  log(`${syms.length} listed stocks; ranking by dollar volume`);
  const score = [];
  for (let i = 0; i < syms.length; i += 200) {
    const b = await bars(syms.slice(i, i + 200), '1Day', addDays(endDate, -35), endDate, keys);
    for (const [s, l] of Object.entries(b)) {
      if (l.length < 10) continue;
      const dv = l.reduce((a, x) => a + x.c * x.v, 0) / l.length, last = l.at(-1).c;
      if (last >= 2 && last <= 250 && dv >= 20e6) score.push([s, dv]);
    }
    setState({ progress: { step: 'universe', done: Math.min(i + 200, syms.length), of: syms.length } });
  }
  return score.sort((a, b) => b[1] - a[1]).slice(0, 700).map(x => x[0]);
}

// ---- intraday helpers (bars carry m = minutes after midnight ET, bar covers [m, m+5)) ----
function etOffsetHours(date) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(new Date(`${date}T12:00:00Z`)));
  return 12 - h; // 5 in winter, 4 in summer
}
function prep(list, off) {
  return (list || []).map(b => { const t = new Date(b.t); return { m: t.getUTCHours() * 60 + t.getUTCMinutes() - off * 60, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }; }).sort((a, b) => a.m - b.m);
}
const priceAt = (B, m) => { let p = null; for (const b of B) { if (b.m + 5 <= m) p = b.c; else break; } return p; };
const dollarVol = (B, a, z) => B.reduce((s, b) => (b.m >= a && b.m + 5 <= z ? s + b.c * b.v : s), 0);
function vwapAt(B, m) {
  let pv = 0, v = 0;
  for (const b of B) { if (b.m >= 570 && b.m + 5 <= m) { pv += ((b.h + b.l + b.c) / 3) * b.v; v += b.v; } }
  return v ? pv / v : null;
}
const highBetween = (B, a, z) => B.reduce((h, b) => (b.m >= a && b.m + 5 <= z ? Math.max(h, b.h) : h), 0);

// Walk forward from the entry: take-profit limit (from tpFrom), optional check (sell if below VWAP or
// down stopPct), otherwise sell at the open of the exit-time bar.
function simulate(B, { entryM, entryPx, tp, tpFrom = entryM, exitM, checkM, stopPct = 0.01 }) {
  for (const b of B) {
    if (b.m < entryM) continue;
    if (b.m >= exitM) break;
    if (checkM && b.m === checkM) {
      const vw = vwapAt(B, checkM);
      if ((vw && b.o < vw) || b.o <= entryPx * (1 - stopPct)) return { px: b.o * (1 - SLIP_REG), m: checkM, why: 'check' };
    }
    if (tp && b.m >= tpFrom && b.h >= entryPx * (1 + tp)) return { px: entryPx * (1 + tp), m: b.m, why: 'tp' };
  }
  const xb = B.find(b => b.m >= exitM);
  const px = xb ? xb.o : priceAt(B, exitM);
  return px ? { px: px * (1 - SLIP_REG), m: exitM, why: 'time' } : null;
}

const STRATS = {
  S1_current: '7:40 buys up 1–4% (current no-chase rule), +2% target, sell 10:15',
  S1_nocap: '7:40 buys up 1–15% (no 4% cap), +2% target, sell 10:15',
  S1_blocked: '7:40 buys up 4–15% only (what the cap blocks), +2% target, sell 10:15',
  S2_1015: '9:45 VWAP pullback, +1% target, sell 10:15',
  S2_1115: '9:45 VWAP pullback, +1% target, 10:30 check, sell 11:15 (current)',
  S2_1545: '9:45 VWAP pullback, +1% target, 10:30 check, sell 3:45',
  H1_premarket: 'Hedge: PSQ at 7:40 when SPY/QQQ ≤ −0.75%, +2% target, sell 10:15 (current)',
  H2_confirmed: 'Hedge: PSQ at 9:45 only if SPY/QQQ still ≤ −0.75% and QQQ below VWAP, +1% target, sell 11:15',
  B_spy_am: 'Baseline: SPY 7:40 → 10:15 every day',
  B_spy_mid: 'Baseline: SPY 9:45 → 11:15 every day',
};

// Pre-market snapshot at 7:40 from bars that exist by then (no look-ahead): price, gap, dollar volume.
function premarketList(prevClose, P) {
  return Object.keys(P).filter(s => prevClose[s]).map(s => { const B = P[s], p = priceAt(B, 460); return p ? { s, p, gap: p / prevClose[s] - 1, dv: dollarVol(B, 240, 460) } : null; })
    .filter(x => x && x.p >= 2 && x.dv >= 300e3).sort((a, b) => b.dv - a.dv);
}
const S1_BANDS = { S1_current: [0.01, 0.04], S1_nocap: [0.01, 0.15], S1_blocked: [0.0400001, 0.15] };
const s1Picks = (pm) => Object.fromEntries(Object.entries(S1_BANDS).map(([k, [lo, hi]]) => [k, pm.filter(x => x.gap >= lo && x.gap <= hi).slice(0, 2)]));

function dayTrades(d, prevClose, I, pmIn) {
  const out = [];
  const add = (strat, sym, entryM, entryPx, opts) => {
    const x = simulate(I[sym], { entryM, entryPx, ...opts });
    if (x) out.push({ d, strat, sym, in: +entryPx.toFixed(4), out: +x.px.toFixed(4), ret: x.px / entryPx - 1, why: x.why });
  };
  const cands = Object.keys(I).filter(s => !['SPY', 'QQQ', 'PSQ'].includes(s) && prevClose[s]);

  // 7:40 gap buys
  const pm = pmIn || premarketList(prevClose, Object.fromEntries(cands.map(s => [s, I[s]])));
  for (const [strat, list] of Object.entries(s1Picks(pm)))
    for (const x of list) if (I[x.s]?.length) add(strat, x.s, 460, x.p * (1 + SLIP_PRE), { tp: 0.02, tpFrom: 470, exitM: 615 });

  // 9:45 VWAP pullbacks
  const pb = cands.map(s => {
    const B = I[s], p = priceAt(B, 585), vw = vwapAt(B, 585);
    if (!p || !vw) return null;
    const gap = p / prevClose[s] - 1, hi = highBetween(B, 570, 585), dv = dollarVol(B, 570, 585);
    return gap >= 0 && gap <= 0.10 && hi >= vw * 1.01 && p >= vw && p <= vw * 1.006 && dv >= 1e6 ? { s, p, dv } : null;
  }).filter(Boolean).sort((a, b) => b.dv - a.dv).slice(0, 2);
  for (const x of pb) {
    const e = x.p * (1 + SLIP_REG);
    add('S2_1015', x.s, 585, e, { tp: 0.01, exitM: 615 });
    add('S2_1115', x.s, 585, e, { tp: 0.01, exitM: 675, checkM: 630 });
    add('S2_1545', x.s, 585, e, { tp: 0.01, exitM: 945, checkM: 630 });
  }

  // Hedges and baselines
  const chg = (m) => Math.min(...['SPY', 'QQQ'].map(s => { const p = I[s] && priceAt(I[s], m); return p && prevClose[s] ? p / prevClose[s] - 1 : 0; }));
  if (I.PSQ?.length) {
    const p740 = priceAt(I.PSQ, 460), p945 = priceAt(I.PSQ, 585);
    if (p740 && chg(460) <= -0.0075) add('H1_premarket', 'PSQ', 460, p740 * (1 + SLIP_PRE), { tp: 0.02, tpFrom: 470, exitM: 615 });
    const qv = I.QQQ && vwapAt(I.QQQ, 585), q945 = I.QQQ && priceAt(I.QQQ, 585);
    if (p945 && qv && q945 < qv && chg(585) <= -0.0075) add('H2_confirmed', 'PSQ', 585, p945 * (1 + SLIP_REG), { tp: 0.01, exitM: 675 });
  }
  if (I.SPY?.length) {
    const a = priceAt(I.SPY, 460), b = priceAt(I.SPY, 585);
    if (a) add('B_spy_am', 'SPY', 460, a * (1 + SLIP_PRE), { exitM: 615 });
    if (b) add('B_spy_mid', 'SPY', 585, b * (1 + SLIP_REG), { exitM: 675 });
  }
  return out;
}

function summarize(trades) {
  const res = {};
  for (const [k, label] of Object.entries(STRATS)) {
    const t = trades.filter(x => x.strat === k);
    const days = {};
    for (const x of t) (days[x.d] ||= []).push(x.ret);
    let eq = 250, peak = 250, mdd = 0;
    const curve = [];
    for (const d of Object.keys(days).sort()) {
      const r = days[d].reduce((a, b) => a + b, 0) / days[d].length; // capital split evenly across that day's trades
      eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1);
      curve.push([d, +eq.toFixed(2)]);
    }
    const wins = t.filter(x => x.ret > 0), losses = t.filter(x => x.ret <= 0);
    const avg = (a) => (a.length ? a.reduce((s, x) => s + x.ret, 0) / a.length : null);
    const byYear = {};
    for (const x of t) { const y = x.d.slice(0, 4); (byYear[y] ||= { n: 0, sum: 0 }); byYear[y].n++; byYear[y].sum += x.ret; }
    res[k] = {
      label, trades: t.length, days: Object.keys(days).length,
      winRate: t.length ? wins.length / t.length : null, avgRet: avg(t), avgWin: avg(wins), avgLoss: avg(losses),
      tpHits: t.filter(x => x.why === 'tp').length, checkExits: t.filter(x => x.why === 'check').length,
      end250: +eq.toFixed(2), maxDrawdown: mdd,
      byYear: Object.fromEntries(Object.entries(byYear).map(([y, v]) => [y, { n: v.n, avgRet: v.sum / v.n }])),
      curve: curve.filter((_, i) => i % 5 === 0 || i === curve.length - 1),
      best: t.slice().sort((a, b) => b.ret - a.ret).slice(0, 3), worst: t.slice().sort((a, b) => a.ret - b.ret).slice(0, 3),
    };
  }
  return res;
}

async function run({ years = 2 } = {}) {
  const cfg = store.readJSON('config.json', {});
  const keys = { id: cfg.alpacaKeyId, secret: cfg.alpacaSecret };
  if (!keys.id || !keys.secret) throw new Error('Alpaca key is not set (dashboard Settings).');
  if (running) throw new Error('A backtest is already running.');
  running = true;
  const selfUrl = store.readJSON('secrets.json', {}).publicUrl;
  const keepAlive = selfUrl ? setInterval(() => { fetch(`${selfUrl}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {}); }, 60000) : null;
  const end = addDays(new Date().toISOString().slice(0, 10), -1);
  const start = addDays(end, -Math.round(365.25 * years));
  store.writeJSON('backtest.json', { status: 'running', startedAt: new Date().toISOString(), range: { start, end }, log: [] });
  try {
    const uni = await universe(keys, end);
    log(`universe: ${uni.length} stocks`);
    const all = [...uni, 'SPY', 'QQQ', 'PSQ'];
    const daily = {};
    for (let i = 0; i < all.length; i += 100) {
      Object.assign(daily, await bars(all.slice(i, i + 100), '1Day', addDays(start, -45), end, keys));
      setState({ progress: { step: 'daily bars', done: Math.min(i + 100, all.length), of: all.length } });
    }
    const byDate = {};
    for (const [s, l] of Object.entries(daily)) {
      byDate[s] = new Map(l.map((b, i) => [b.t.slice(0, 10), { o: b.o, c: b.c, dv: b.c * b.v, i }]));
      daily[s] = l.map(b => ({ d: b.t.slice(0, 10), o: b.o, c: b.c, dv: b.c * b.v }));
    }
    const cal = (daily.SPY || []).map(b => b.d);
    const days = cal.filter(d => d >= start);
    log(`${days.length} trading days ${days[0]} → ${days.at(-1)}`);
    const trades = [];
    for (let k = 0; k < days.length; k++) {
      const d = days[k], p = cal[cal.indexOf(d) - 1];
      const prevClose = {}, picks = [];
      for (const s of uni) {
        const t = byDate[s]?.get(d), y = byDate[s]?.get(p);
        if (!t || !y || y.c < 2 || y.c > 250) continue;
        const hist = daily[s].slice(Math.max(0, t.i - 20), t.i);
        const adv = hist.length >= 10 ? hist.reduce((a, x) => a + x.dv, 0) / hist.length : 0;
        if (adv < 20e6) continue;
        prevClose[s] = y.c;
        picks.push([s, t.o / y.c - 1]);
      }
      for (const s of ['SPY', 'QQQ', 'PSQ']) { const y = byDate[s]?.get(p); if (y) prevClose[s] = y.c; }
      const off = etOffsetHours(d), hh = (h, m) => `${d}T${String(h + off).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
      // 7:40 picks: chosen only from pre-market bars (4:00-7:40 ET) across the whole liquid list.
      const elig = Object.keys(prevClose).filter(s => !['SPY', 'QQQ', 'PSQ'].includes(s)), P = {};
      for (let i = 0; i < elig.length; i += 350) {
        const pr = await bars(elig.slice(i, i + 350), '5Min', hh(4, 0), hh(7, 35), keys);
        for (const [s, l] of Object.entries(pr)) P[s] = prep(l, off);
      }
      const pm = premarketList(prevClose, P);
      const s1Syms = Object.values(s1Picks(pm)).flat().map(x => x.s);
      // 9:45 pullbacks: the opening gap is known by 9:30, so the top-30 gap pool is fair there.
      const cands = picks.filter(x => x[1] >= -0.01).sort((a, b) => b[1] - a[1]).slice(0, 30).map(x => x[0]);
      const raw = await bars([...new Set([...cands, ...s1Syms, 'SPY', 'QQQ', 'PSQ'])], '5Min', `${d}T08:00:00Z`, `${d}T21:00:00Z`, keys);
      const I = {};
      for (const [s, l] of Object.entries(raw)) I[s] = prep(l, off);
      trades.push(...dayTrades(d, prevClose, I, pm));
      if (k % 10 === 0 || k === days.length - 1) setState({ progress: { step: 'replaying days', done: k + 1, of: days.length, day: d } });
    }
    store.writeJSON('backtest-trades.json', trades);
    const results = summarize(trades);
    setState({ status: 'done', finishedAt: new Date().toISOString(), progress: null, results,
      notes: ['Tests the rules, not Gemini\'s picks: candidates are the day\'s top movers among today\'s liquid $2–$250 stocks.',
        'Survivorship bias: the stock list is today\'s, so delisted losers are missing (results look a bit better than reality).',
        '7:40 picks are chosen from pre-market prices only; 9:45 picks from the top 30 opening gaps (known by 9:30).',
        `Costs: ${SLIP_PRE * 100}% slippage on pre-market entries, ${SLIP_REG * 100}% on regular-session trades; take-profits fill at the limit.`] });
    log('done');
    return results;
  } catch (e) {
    setState({ status: 'failed', error: e.message, finishedAt: new Date().toISOString() });
    throw e;
  } finally {
    running = false;
    if (keepAlive) clearInterval(keepAlive);
  }
}

function status({ full = false } = {}) {
  const s = state();
  if (!full && s.results) s.results = Object.fromEntries(Object.entries(s.results).map(([k, v]) => [k, { ...v, curve: undefined }]));
  return { ...s, running };
}

module.exports = { run, status, dayTrades, premarketList, s1Picks, simulate, prep, priceAt, vwapAt, summarize, STRATS };
