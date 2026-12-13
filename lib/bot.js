'use strict';
// Silly Stock Selector V5 — phase engine, scheduler, order guardrails, paper broker, Gemini loop.
const crypto = require('crypto');
const store = require('./store');
const market = require('./market');
const rh = require('./robinhood');
const ledger = require('./ledger');
const mailer = require('./mailer');

const { hm } = market;
const GEMINI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL = 'gemini-3.8-flash';
const DEFAULT_FALLBACK = 'gemini-3.1-pro-preview';
const MAX_TURNS = 40;

// ---------- Schedule (Eastern Time, trading days only) ----------
const PHASES = [
  { id: 'P1', name: 'Buy setup', time: hm(7, 40), windowEnd: hm(8, 30) },
  { id: 'P1B', name: 'Stage take-profits', time: hm(7, 50), windowEnd: hm(9, 10), after: 'P1', delayMin: 10, needsBuys: true },
  { id: 'P2', name: 'Position check', time: hm(9, 20), windowEnd: hm(9, 50) },
  // Since Dec 8 the 9:45 pullbacks and the hedge are a PAPER TEST (paper.json) even when the bot is live:
  // the 2-year backtest showed them losing money. paperOnly phases run in 'paper' mode whenever the bot is live.
  { id: 'P2B', name: 'Pullback buys + hedge (paper test)', time: hm(9, 45), windowEnd: hm(9, 58), paperOnly: true },
  // 10:00: checks the 9:45 positions (sells any that lost VWAP), or takes a second look if 9:45 bought nothing.
  { id: 'P2D', name: '10:00 pullback check / 2nd look (paper test)', time: hm(10, 0), windowEnd: hm(10, 10), paperOnly: true },
  { id: 'P3', name: 'Sell 7:40 buys', time: hm(10, 15), windowEnd: hm(10, 35) },
  { id: 'P2C', name: 'Pullback check (paper test)', time: hm(10, 30), windowEnd: hm(10, 50), needsPullbacks: true, paperOnly: true },
  { id: 'P3B', name: 'Sell pullback buys (paper test)', time: hm(11, 15), windowEnd: hm(11, 35), needsWork: true, paperOnly: true },
  // Runs even if the 10:15 sell failed (soft), so a failed sell is always followed up.
  { id: 'P4', name: 'Close-out check', time: hm(11, 30), windowEnd: hm(12, 0), after: 'P3', soft: true, needsWork: true },
  // Afternoon "power hour" strategy: PAPER TEST ONLY. Runs on its own simulated account (mode 'shadow',
  // shadow.json) whatever the bot's mode is, so it can be compared with the live morning trades.
  // Late-selloff rule (backtest-verified Dec 8, 2026): fixed rules, no AI. If QQQ is down 1.25%+ at 2:30 and below
  // its VWAP, buy SQQQ with half the buying power; sell it at 3:55. Live mode only.
  // The scheduler runs phases in this list's order (one per tick), so keep it in time order.
  { id: 'L1', name: 'Late-selloff buy (SQQQ)', time: hm(14, 30), windowEnd: hm(14, 45), mechanical: true },
  { id: 'A1', name: 'Afternoon buys (paper test)', time: hm(14, 30), windowEnd: hm(14, 45), shadow: true },
  { id: 'A2', name: 'Afternoon check (paper test)', time: hm(15, 10), windowEnd: hm(15, 25), shadow: true, needsWork: true },
  { id: 'A3', name: 'Afternoon sell-all (paper test)', time: hm(15, 40), windowEnd: hm(15, 48), shadow: true, needsWork: true },
  // Weak-close rule (verified Dec 8, 2026 on 2016-2024 + 2025-26): fixed rules, no AI. If QQQ is in the bottom 20% of
  // its day's range at 3:50, hold TQQQ (half the buying power) until a 3:50 check where it is not; 3 trading days max.
  { id: 'W1', name: 'Weak-close check (TQQQ)', time: hm(15, 50), windowEnd: hm(15, 54), mechanical: true },
  // Weak-close stocks (verified Dec 9, 2026 on 2025-26): of the 50 most-traded stocks, those priced $60 or less that are
  // down 2%+ and in the bottom 10% of the day's range at 3:52 → buy the 2 weakest, sell at the next day's 3:52 check.
  // Window runs to 3:57 (was 3:54): phases share one run lock, so W2 can only start once W1 has finished.
  { id: 'W2', name: 'Weak-close stocks (under $60)', time: hm(15, 52), windowEnd: hm(15, 57), mechanical: true },
  { id: 'L2', name: 'Late-selloff sell', time: hm(15, 55), windowEnd: hm(15, 59), mechanical: true, needsLate: true },
];
const PHASE_BY_ID = Object.fromEntries(PHASES.map(p => [p.id, p]));
// Hard time limits per run (minutes). When reached, the AI must stop using tools and report.
const TIME_BUDGET_MIN = { L1: 4, L2: 3, W1: 3, W2: 3, P1: 12, P1B: 6, P2: 6, P2B: 8, P2D: 6, P3: 6, P2C: 6, P3B: 6, P4: 6, A1: 8, A2: 6, A3: 5 };
const SHADOW_START = 250;         // the afternoon test account starts like the live one (~$250)
const AFTERNOON_MIN_GAIN = 2;     // afternoon buys must be up at least 2% on the day...
const AFTERNOON_NEAR_HIGH = 0.985; // ...and within 1.5% of the day's high
const isPaper = (mode) => mode === 'paper' || mode === 'shadow';
const paperFile = (mode) => (mode === 'shadow' ? 'shadow.json' : 'paper.json');
const startCap = (cfg, mode) => (mode === 'shadow' ? (Number(cfg.shadowCapital) || SHADOW_START) : (Number(cfg.paperCapital) || 1000));

function defaultConfig() {
  return { enabled: false, mode: 'live', model: DEFAULT_MODEL, fallbackModel: DEFAULT_FALLBACK, geminiKey: '', paperCapital: 1000, reserveCash: 0, washMinLoss: 5 };
}
// Entry rules enforced by the server (v6.1).
const MAX_GAP_PCT = 4;            // never buy a stock already up more than this vs yesterday's close
// v6.2 (Dec 4 2026 review): hedges moved after the open, pullback cap 20%, 10:00 phase, restart recovery.
const BEAR_TRIGGER_PCT = -0.75;   // a hedge needs its index (QQQ for PSQ, SPY for SH) down at least this much after the open
const INVERSE_ETFS = ['SH', 'PSQ'];
const HEDGE_INDEX = { PSQ: 'QQQ', SH: 'SPY' };
const HEDGE_MAX_SHARE = 0.25;     // a hedge uses at most 25% of the bot's capital
const P1_TARGET = 0.6;            // 7:40 buys normally use about 60% of the budget...
const P1_MAX_SHARE = 0.85;        // ...and up to 85% for A-grade setups; at least 15% is always left for 9:45
const MAX_GAP_PULLBACK = 20;      // pullback buys may be up to 20% on the day (the VWAP check stops chasing)
const BUY_PHASES = ['P1', 'P2B', 'P2D', 'A1', 'L1', 'W1', 'W2'];
const LATE = { index: 'QQQ', etf: 'SQQQ', trigger: -1.25, share: 0.5 }; // late-selloff rule settings
const WEAK = { index: 'QQQ', etf: 'TQQQ', ibs: 0.2, share: 0.5, maxDays: 3 }; // weak-close rule settings
const STOCKW = { top: 50, maxPx: 60, ibsMax: 0.1, dn: -0.02, picks: 2, share: 0.5, maxDays: 3 }; // weak-close stocks rule (W2)
// Positions held overnight by the fixed rules (TQQQ for W1, lots bought by W2) belong to those rules: the AI phases
// never see, buy or sell them in live mode, and each rule sees only its own.
function withoutRule(h, phaseId) {
  const x = {};
  for (const [s, lots] of Object.entries(h)) {
    if (s === WEAK.etf && phaseId !== 'W1') continue;
    const keep = lots.filter(l => (l.phase === 'W2') === (phaseId === 'W2') || (phaseId !== 'W2' && l.phase !== 'W2'));
    if (keep.length) x[s] = keep;
  }
  return x;
}
const w2Held = (h) => Object.entries(h).filter(([, lots]) => lots.some(l => l.phase === 'W2')).map(([s]) => s);
const PULLBACK_PHASES = ['P2B', 'P2D'];

// Today's session VWAP from Robinhood 5-minute regular-session bars.
async function sessionVwap(ctx, sym) {
  if (!ctx.rhSession) return { ok: false, noData: true, reason: 'No market data for the VWAP check.' };
  let bars = [];
  try {
    const r = await ctx.rhSession.callTool('get_equity_historicals', { symbols: [sym], interval: '5minute', start_time: `${ctx.date}T13:00:00Z`, bounds: 'regular' });
    bars = (JSON.parse(r.text).data?.results?.[0]?.bars || []).filter(b => !b.interpolated && Number(b.volume) > 0 && ledger.etDate(b.begins_at) === ctx.date);
  } catch (e) { return { ok: false, reason: `Could not load ${sym}'s 5-minute bars for the VWAP check (${e.message}).` }; }
  if (bars.length < 2) return { ok: false, reason: `Not enough trading in ${sym} since the open to compute VWAP.` };
  let pv = 0, vol = 0, hi = 0, lo = Infinity;
  for (const b of bars) { const h = +b.high_price, l = +b.low_price, c = +b.close_price, v = +b.volume; pv += ((h + l + c) / 3) * v; vol += v; hi = Math.max(hi, h); lo = Math.min(lo, l); }
  return { ok: true, vwap: pv / vol, hi, lo };
}

// VWAP pullback check for pullback buys: the stock ran at least 1% above VWAP after the open and is now
// back at VWAP, holding between VWAP and VWAP + 0.6%.
async function vwapCheck(ctx, sym, last) {
  const s = await sessionVwap(ctx, sym);
  if (!s.ok) return s.noData && ctx.mode !== 'live' ? { ok: true } : { ok: false, reason: s.reason };
  const { vwap, hi } = s;
  if (hi < vwap * 1.01) return { ok: false, reason: `${sym} has not run since the open (high $${hi.toFixed(2)} is under 1% above VWAP $${vwap.toFixed(2)}), so there is no pullback to buy.` };
  if (last < vwap) return { ok: false, reason: `${sym} ($${last}) is below VWAP ($${vwap.toFixed(2)}); the pullback did not hold.` };
  if (last > vwap * 1.006) return { ok: false, reason: `${sym} ($${last}) is ${(((last / vwap) - 1) * 100).toFixed(2)}% above VWAP ($${vwap.toFixed(2)}). Wait until it pulls back to within 0.6% of VWAP.` };
  return { ok: true, vwap };
}
function getConfig() {
  const saved = store.readJSON('config.json', {});
  // v5.0 configs saved the old preview model as primary with no fallback; move them to 3.8 Flash + fallback.
  if (!('fallbackModel' in saved) && (!saved.model || saved.model === DEFAULT_FALLBACK)) { delete saved.model; }
  return { ...defaultConfig(), ...saved };
}

function getDay(date) {
  const d = store.readJSON('day.json', {});
  return d.date === date ? d : { date, phases: {} };
}
function setPhaseReal(date, id, patch) {
  store.update('day.json', {}, d => {
    if (d.date !== date) d = { date, phases: {} };
    d.phases[id] = { ...(d.phases[id] || {}), ...patch };
    return d;
  });
}

const setPhase = (...a) => setPhaseReal(...a);

// After a server restart: clear a run lock whose process is gone and mark its run as interrupted.
function recoverInterrupted() {
  const lock = store.readJSON('run.lock', null);
  let alive = false;
  if (lock?.pid) { try { process.kill(lock.pid, 0); alive = lock.pid !== process.pid; } catch {} }
  if (alive) return;
  if (store.isLocked('run')) { try { require('fs').unlinkSync(require('path').join(store.DATA_DIR, 'run.lock')); } catch {} }
  const at = new Date().toISOString();
  store.update('runs.json', [], l => { for (const r of l) if (r.status === 'running') Object.assign(r, { status: 'failed', error: 'Interrupted (server restarted mid-run)', finishedAt: at }); return l; });
}

// Shares the bot itself holds (only these may be sold). Live: FIFO lots from Robinhood's actual
// fills minus the bot's filled sells. Paper: the simulated account's positions.
// Each lot: { date, qty, limit } where limit is the average cost per share.
function botHoldings(mode) {
  if (isPaper(mode)) {
    const p = store.readJSON(paperFile(mode), null);
    const h = {};
    for (const [s, v] of Object.entries(p?.positions || {})) if (v.qty > 0) h[s] = [{ date: '', qty: v.qty, limit: +Number(v.avg).toFixed(4) }];
    return h;
  }
  return ledger.compute().holdings;
}
// Tickers bought in today's pullback phases (9:45 / 10:00) that the bot still holds (sold on their own schedule).
function pullbackSymbols(mode, date, holdings = botHoldings(mode)) {
  return new Set(store.readJSON('orders.json', []).filter(o => o.mode === mode && o.date === date && o.side === 'buy' && PULLBACK_PHASES.includes(o.phase) && ['sent', 'simulated'].includes(o.status) && holdings[o.symbol]).map(o => o.symbol));
}
// Anything the bot still has to clean up today: shares it holds, open sell orders, or unfilled buys.
function hasOpenWork(mode, date) {
  if (Object.keys(isPaper(mode) ? botHoldings(mode) : withoutRule(botHoldings(mode), null)).length) return true;
  if (isPaper(mode)) return (store.readJSON(paperFile(mode), null)?.openOrders || []).length > 0;
  const led = ledger.compute();
  return Object.values(led.reserved).some(q => q > 0) || led.pendingBuys.some(b => b.date === date);
}
// 10:00 phase: 'check' while 9:45 positions are held, 'buy' (second look) if 9:45 bought nothing,
// otherwise null (the 9:45 trade already closed; skip).
function p2dMode(mode, date, holdings = botHoldings(mode)) {
  if (pullbackSymbols(mode, date, holdings).size) return 'check';
  const p2b = store.readJSON('orders.json', []).filter(o => o.mode === mode && o.date === date && o.side === 'buy' && o.phase === 'P2B' && ['sent', 'simulated'].includes(o.status));
  return p2b.length ? null : 'buy';
}
// A run lock whose process is gone (or older than 25 minutes) blocks every later phase: clear it.
function clearDeadRunLock() {
  const lock = store.readJSON('run.lock', null);
  if (!lock || lock.pid === process.pid) return false;
  let alive = true;
  try { process.kill(lock.pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
  if (alive && !(lock.at && Date.now() - lock.at > 25 * 60000)) return false;
  try { require('fs').unlinkSync(require('path').join(store.DATA_DIR, 'run.lock')); } catch {}
  const at = new Date().toISOString();
  store.update('runs.json', [], l => { for (const r of l) if (r.status === 'running') Object.assign(r, { status: 'failed', error: 'Interrupted (server restarted mid-run)', finishedAt: at }); return l; });
  return true;
}
// An interrupted phase is re-run once while its window is open. Buy phases only if the
// interrupted run placed no order (never risk a double buy); check and sell phases always.
function canRetry(p, ph, nowMin) {
  if (!ph || ph.retried || ph.status !== 'failed' || !/^Interrupted/.test(ph.error || '')) return false;
  if (nowMin > p.windowEnd) return false;
  if (BUY_PHASES.includes(p.id) && ph.runId && store.readJSON('orders.json', []).some(o => o.runId === ph.runId && ['sent', 'simulated', 'error'].includes(o.status))) return false;
  return true;
}
function buysToday(mode, date) {
  return store.readJSON('orders.json', []).filter(o => o.mode === mode && o.date === date && o.side === 'buy' && ['sent', 'simulated'].includes(o.status));
}
function recordOrder(o) {
  store.update('orders.json', [], list => { list.push(o); return list.slice(-1000); });
}

// ---------- Wash-sale safeguard ----------
// Selling at a loss and buying the same (or a substantially identical) security within 30 days
// triggers the wash-sale rule. Any sell placed below the bot's cost locks that ticker (and its
// look-alikes) out of new buys for 31 calendar days.
const WASH_DAYS = 31;
const WASH_GROUPS = [
  ['SPY', 'VOO', 'IVV', 'SPLG'], ['QQQ', 'QQQM'], ['IWM', 'VTWO'], ['DIA'],
  ['SH'], ['PSQ'], ['GLD', 'IAU', 'GLDM'],
];
const washFamily = (sym) => (WASH_GROUPS.find(g => g.includes(sym)) || [sym]);
function addDays(dateStr, n) { const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function washLocks(mode, today) {
  return store.readJSON('wash.json', []).filter(l => l.mode === mode && l.until >= today);
}
function washLockFor(mode, sym, today) {
  const fam = washFamily(sym);
  return washLocks(mode, today).find(l => fam.includes(l.symbol)) || null;
}
const washMin = (cfg) => (Number.isFinite(Number(cfg?.washMinLoss)) ? Number(cfg.washMinLoss) : 5);
function noteLossSale(mode, date, symbol, sellLimit, cost) {
  if (symbol === WEAK.etf) return; // Devon (Dec 8): no wash lock for the weak-close rule's TQQQ
  store.update('wash.json', [], list => {
    const cutoff = addDays(date, -60);
    list = list.filter(l => l.until >= cutoff && !(l.mode === mode && l.symbol === symbol));
    list.push({ mode, symbol, soldOn: date, until: addDays(date, WASH_DAYS), sellLimit, cost: +Number(cost).toFixed(4) });
    return list;
  });
}
function botCost(ctx, symbol) {
  const lots = ctx.holdings[symbol] || [];
  if (!lots.length) return null;
  const q = lots.reduce((a, l) => a + (l.qty || 0), 0);
  return q ? lots.reduce((a, l) => a + (l.qty || 0) * (l.limit || 0), 0) / q : lots.at(-1).limit;
}

// ---------- Paper broker (simulated account, Yahoo prices) ----------
// mode 'paper' = the regular paper account (paper.json); 'shadow' = the afternoon test account (shadow.json).
function paperState(cfg, mode = 'paper') {
  const cap = startCap(cfg, mode);
  return store.readJSON(paperFile(mode), () => ({ cash: cap, startCapital: cap, positions: {}, openOrders: [], realized: 0, fills: [] }));
}
async function paperSettle(cfg, mode = 'paper') {
  const p = paperState(cfg, mode);
  if (!p.openOrders.length) return p;
  const syms = [...new Set(p.openOrders.map(o => o.symbol))];
  const prices = {};
  for (const s of syms) { try { prices[s] = (await market.quote(s)).last_price; } catch {} }
  const still = [];
  for (const o of p.openOrders) {
    const px = prices[o.symbol];
    const fills = px != null && ((o.side === 'buy' && px <= o.limit) || (o.side === 'sell' && px >= o.limit));
    if (!fills) { still.push(o); continue; }
    const pos = p.positions[o.symbol] || { qty: 0, avg: 0 };
    if (o.side === 'buy') {
      const cost = o.qty * o.limit;
      p.cash -= cost;
      pos.avg = (pos.avg * pos.qty + cost) / (pos.qty + o.qty);
      pos.qty += o.qty;
      p.positions[o.symbol] = pos;
    } else {
      const qty = Math.min(o.qty, pos.qty);
      p.cash += qty * o.limit;
      p.realized += qty * (o.limit - pos.avg);
      pos.qty -= qty;
      if (pos.qty <= 0) delete p.positions[o.symbol]; else p.positions[o.symbol] = pos;
    }
    p.fills.push({ ...o, filledAt: new Date().toISOString(), fillPrice: o.limit });
    p.fills = p.fills.slice(-500);
  }
  p.openOrders = still;
  store.writeJSON(paperFile(mode), p);
  return p;
}
async function paperSnapshot(cfg, mode = 'paper') {
  const p = await paperSettle(cfg, mode);
  const positions = [];
  let mv = 0;
  for (const [symbol, pos] of Object.entries(p.positions)) {
    let last = null;
    try { last = (await market.quote(symbol)).last_price; } catch {}
    const value = (last ?? pos.avg) * pos.qty;
    mv += value;
    positions.push({ symbol, quantity: pos.qty, avg_price: +pos.avg.toFixed(4), last_price: last, pnl_pct: last ? +(((last - pos.avg) / pos.avg) * 100).toFixed(2) : null });
  }
  const reserved = p.openOrders.filter(o => o.side === 'buy').reduce((a, o) => a + o.qty * o.limit, 0);
  return { p, positions, portfolio_value: +(p.cash + mv).toFixed(2), cash: +p.cash.toFixed(2), buying_power: +(p.cash - reserved).toFixed(2) };
}

const PAPER_TOOLS = [
  { name: 'paper_get_account', description: 'Simulated brokerage account: cash, buying power (cash minus open buy orders), portfolio value, realized P&L.', parametersJsonSchema: { type: 'object', properties: {} } },
  { name: 'paper_get_positions', description: 'Simulated account positions with quantity, average cost, last price and P&L %.', parametersJsonSchema: { type: 'object', properties: {} } },
  { name: 'paper_get_open_orders', description: 'Open (unfilled) simulated orders.', parametersJsonSchema: { type: 'object', properties: {} } },
  {
    name: 'paper_place_limit_order',
    description: 'Place a simulated LIMIT order (whole shares). Fills when the live price reaches the limit.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' }, side: { type: 'string', enum: ['buy', 'sell'] },
        quantity: { type: 'integer', minimum: 1 }, limit_price: { type: 'number' },
        extended_hours: { type: 'boolean', description: 'true before 9:30 AM ET' },
      },
      required: ['symbol', 'side', 'quantity', 'limit_price', 'extended_hours'],
    },
  },
  { name: 'paper_cancel_order', description: 'Cancel an open simulated order by order_id.', parametersJsonSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

// 7:40: every idea is declared and logged (A and B); only A-grade tickers may be bought.
const DECLARE_TOOL = {
  name: 'declare_pick',
  description: 'Record a 7:40 trade idea BEFORE buying it: grade "A" (high conviction: fresh specific catalyst, tight spread, strong volume, clean chart) or "B" (anything less). Every idea you seriously consider must be declared. Only tickers declared "A" can be bought; "B" ideas are logged for review and not bought.',
  parametersJsonSchema: { type: 'object', properties: { symbol: { type: 'string' }, grade: { type: 'string', enum: ['A', 'B'] }, why: { type: 'string', description: 'One plain-English sentence: the catalyst and why this grade.' } }, required: ['symbol', 'grade', 'why'] },
};

const MARKET_TOOLS = [
  {
    name: 'get_quotes',
    description: 'Live quotes from Yahoo Finance incl. pre-market/after-hours trades, prior close and % change. Accepts several symbols, e.g. "SPY,QQQ,ES=F,NQ=F,AAPL". No bid/ask.',
    parametersJsonSchema: { type: 'object', properties: { symbols: { type: 'string', description: 'Comma-separated tickers (max 25)' } }, required: ['symbols'] },
  },
  {
    name: 'get_price_history',
    description: 'Price history with indicators (SMA20/50/200, RSI14, ATR14, 20-day high/low, avg volume) and the last 10 bars.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        range: { type: 'string', enum: ['5d', '1mo', '3mo', '6mo', '1y'] },
        interval: { type: 'string', enum: ['1d', '1h', '30m', '15m', '5m'] },
      },
      required: ['symbol'],
    },
  },
];

// ---------- Robinhood tool filtering & order detection ----------
const BLOCKED_TOOL = /(transfer|deposit|withdraw|bank|ach|wire|crypto|option|recurring|replace|modify|card|margin|short|advanced)/i;
// Robinhood Trading MCP tools the bot may use (everything else, e.g. alerts, watchlists, approvals, options, crypto, is hidden).
const RH_ORDER_TOOLS = new Set(['place_equity_order']);
const RH_CANCEL_TOOLS = new Set(['cancel_equity_order']);
const RH_READ_TOOLS = new Set([
  'get_accounts', 'get_portfolio', 'get_equity_positions', 'get_equity_orders', 'get_equity_quotes', 'get_equity_historicals',
  'get_equity_technical_indicators', 'get_equity_fundamentals', 'get_equity_analyst_ratings', 'get_equity_price_book',
  'get_equity_tradability', 'get_earnings_calendar', 'get_earnings_results', 'get_financials', 'get_index_quotes', 'get_indexes',
  'get_index_historicals', 'get_scanner_datapoints', 'get_scanner_filter_specs', 'get_scans', 'run_scan', 'preview_scan', 'search',
  'get_realized_pnl', 'get_pnl_trade_history', 'get_popular_watchlists', 'get_equity_tax_lots', 'review_equity_order',
  'get_trade_approval_setting', 'get_sec_filing_index',
]);
const RH_PRIVATE = new Set(['get_accounts', 'get_portfolio', 'get_equity_positions', 'get_equity_orders', 'get_equity_tax_lots', 'get_realized_pnl', 'get_pnl_trade_history', 'review_equity_order', 'get_trade_approval_setting', 'get_equity_tradability']);

function parseRhQuote(text, symbol) {
  const j = JSON.parse(text);
  const r = (j.data?.results || []).find(x => (x.symbol || x.quote?.symbol || '').toUpperCase() === symbol.toUpperCase());
  if (!r?.quote) throw new Error(`No Robinhood quote for ${symbol}`);
  const q = r.quote;
  const reg = q.last_trade_price ? { p: +q.last_trade_price, t: Date.parse(q.venue_last_trade_time || 0) } : null;
  const ext = q.last_non_reg_trade_price ? { p: +q.last_non_reg_trade_price, t: Date.parse(q.venue_last_non_reg_trade_time || 0) } : null;
  const last = (ext && (!reg || ext.t > reg.t)) ? ext.p : reg?.p;
  const prev = +(q.adjusted_previous_close || q.previous_close || 0) || null;
  return { symbol: q.symbol, last_price: last ?? null, bid: +q.bid_price || null, ask: +q.ask_price || null, previous_close: prev,
    change_pct_vs_prev_close: last && prev ? +(((last - prev) / prev) * 100).toFixed(3) : null, state: q.state, has_traded: q.has_traded };
}
function robinhoodQuoteProvider(session) {
  const cache = new Map();
  return async (symbol) => {
    const hit = cache.get(symbol);
    if (hit && Date.now() - hit.at < 5000) return hit.q;
    const r = await session.callTool('get_equity_quotes', { symbols: [symbol] });
    if (r.isError) throw new Error(r.text.slice(0, 200));
    const q = parseRhQuote(r.text, symbol);
    cache.set(symbol, { at: Date.now(), q });
    return q;
  };
}
const isCancelTool = (n) => /cancel/i.test(n);
const isOrderTool = (n) => !isCancelTool(n) && (/(place|submit|create|new|send).*order|order.*(place|submit|create)/i.test(n) || /^(buy|sell)(_|$)/i.test(n) || /(stock|equity)_?order$/i.test(n));
const PAPER_READ_OK = /(quote|price|market_?data|instrument|search|fundamental|news|earning|hours|calendar)/i;
const PRIVATE_READ = /(order|position|account|portfolio|holding|balance)/i;

function findArg(args, re, depth = 0) {
  if (!args || typeof args !== 'object' || depth > 2) return undefined;
  for (const [k, v] of Object.entries(args)) if (re.test(k) && (typeof v !== 'object' || v === null)) return v;
  for (const v of Object.values(args)) if (v && typeof v === 'object') { const r = findArg(v, re, depth + 1); if (r !== undefined) return r; }
  return undefined;
}

function normalizeOrder(toolName, args) {
  const symbol = String(findArg(args, /^(symbol|ticker|instrument_symbol|stock_symbol)$/i) || '').toUpperCase();
  let side = String(findArg(args, /^(side|action|direction|order_side|transaction_type)$/i) || '').toLowerCase();
  if (!side) side = /buy/i.test(toolName) ? 'buy' : /sell/i.test(toolName) ? 'sell' : '';
  side = side.includes('buy') ? 'buy' : side.includes('sell') ? 'sell' : '';
  const type = String(findArg(args, /^(type|order_type|ordertype|kind)$/i) || '').toLowerCase();
  const limit = Number(findArg(args, /^(limit_price|limitprice|limit|price)$/i));
  const stop = findArg(args, /stop/i);
  const qty = Number(findArg(args, /^(quantity|qty|shares|share_quantity|units)$/i));
  const notional = findArg(args, /(amount|notional|dollar)/i);
  const ext = findArg(args, /(extended|session|trading_hours|market_hours)/i);
  return { symbol, side, type, limit, stop, qty, notional, ext };
}

// Server-side guardrails: the AI cannot break these no matter what it decides.
async function guardOrder(ctx, o) {
  const fail = (reason) => ({ ok: false, reason });
  if (!o.symbol || !/^[A-Z.]{1,6}$/.test(o.symbol)) return fail('Missing or invalid symbol.');
  if (!o.side) return fail('Order side (buy/sell) is missing.');
  if (o.type && /market/.test(o.type)) return fail('Market orders are not allowed. Use a LIMIT order.');
  if (o.stop !== undefined && o.stop !== null && o.stop !== false && o.stop !== '') return fail('Stop orders are not allowed. Use a LIMIT order.');
  if (o.notional !== undefined && o.notional !== null && o.notional !== '') return fail('Dollar-amount/fractional orders are not allowed. Use whole-share quantity.');
  if (!(o.limit > 0)) return fail('A limit price is required.');
  if (!Number.isInteger(o.qty) || o.qty < 1) return fail('Quantity must be a whole number of shares (>= 1). List fractional buys in the report instead.');
  if (ctx.ordersThisRun >= 12) return fail('Order limit for this run reached (12).');

  if (o.side === 'buy' && !BUY_PHASES.includes(ctx.phase)) return fail(`Buys are only allowed in the Buy Setup (7:40), pullback (9:45 / 10:00) and afternoon test (2:30) phases, not ${ctx.phase}.`);
  if (o.side === 'buy' && ctx.phase === 'A1' && ctx.mode === 'live') return fail('The afternoon strategy is a paper test; it never places live orders.');
  if (o.side === 'buy' && ctx.phase === 'L1' && o.symbol !== LATE.etf) return fail(`The late-selloff phase only buys ${LATE.etf}.`);
  if (o.side === 'buy' && ctx.phase === 'W1' && o.symbol !== WEAK.etf) return fail(`The weak-close phase only buys ${WEAK.etf}.`);
  if (o.symbol === WEAK.etf && ctx.phase !== 'W1' && ctx.mode === 'live') return fail(`${WEAK.etf} is reserved for the 3:50 weak-close rule; other phases cannot buy or sell it.`);
  if (o.side === 'buy' && ctx.phase === 'W2' && !ctx.w2Allowed?.has(o.symbol)) return fail(`The weak-close stocks phase only buys today's picks (${[...(ctx.w2Allowed || [])].join(', ') || 'none'}).`);
  if (o.side === 'buy' && ctx.phase !== 'W2' && ctx.mode === 'live' && ctx.ruleHeld?.includes(o.symbol)) return fail(`${o.symbol} is held by the 3:52 weak-close stocks rule; other phases cannot add to it.`);
  if (o.side === 'buy' && ctx.phase === 'P1' && ctx.declared && ctx.declared[o.symbol]?.grade !== 'A') {
    return fail(ctx.declared[o.symbol] ? `${o.symbol} was declared B-grade: it is logged for review, not bought. Only A-grade setups are traded at 7:40.` : `Call declare_pick for ${o.symbol} first. Only tickers declared A-grade can be bought at 7:40.`);
  }
  if (o.side === 'buy' && ctx.phase === 'P2D' && ctx.p2dMode !== 'buy') return fail('The 10:00 phase is only checking the 9:45 positions today; no new buys.');
  if (o.side === 'buy') {
    const lock = washLockFor(ctx.mode, o.symbol, ctx.date);
    if (lock) return fail(`Wash-sale lockout: ${lock.symbol} was sold at a loss on ${lock.soldOn}. No buys of ${o.symbol} until ${lock.until}.`);
  }
  if (o.side === 'sell') {
    if (ctx.phase === 'P1') return fail('Sells are not allowed in the Buy Setup phase.');
    if (ctx.sellOnly && !ctx.sellOnly.has(o.symbol) && !ctx.boughtThisRun?.has(o.symbol)) return fail(`Only today's pullback positions (${[...ctx.sellOnly, ...(ctx.boughtThisRun || [])].join(', ') || 'none'}) can be sold in this phase.`);
    if (ctx.sellExclude?.has(o.symbol)) return fail(`${o.symbol} is a pullback position; it is checked at 10:00 and 10:30 and sold at 11:15, not now.`);
    // The account can also hold the user's own shares: the bot sells only shares it holds
    // (filled buys minus filled sells) that are not already committed to an open bot sell order.
    const avail = () => {
      const held = (ctx.holdings[o.symbol] || []).reduce((a, l) => a + (Number(l.qty) || 0), 0);
      const res = ctx.mode === 'live' ? (ctx.reserved?.[o.symbol] || 0) : 0;
      return { held, res, free: held - res };
    };
    let a = avail();
    if (o.qty > a.free && ctx.refreshLedger) { await ctx.refreshLedger(); a = avail(); }
    if (!a.held) return fail(`The bot holds no filled shares of ${o.symbol} (it did not buy it, the buy has not filled, or it was already sold), so it will not sell it.`);
    if (o.qty > a.free) return fail(a.res ? `The bot holds ${a.held} share(s) of ${o.symbol} and ${a.res} are already in an open bot sell order, so it can sell at most ${Math.max(0, a.free)} now. Cancel that open sell order first, then sell.` : `The bot holds only ${a.held} share(s) of ${o.symbol}; it will not sell ${o.qty} (the rest belong to the user).`);
  }
  if (o.side === 'buy' && ctx.buyBudget != null && (ctx.buySpent || 0) + o.qty * o.limit > ctx.buyBudget + 0.01) {
    return fail(`Over budget: this buy ($${(o.qty * o.limit).toFixed(2)}) would exceed this phase's budget of $${ctx.buyBudget.toFixed(2)} ($${(ctx.buySpent || 0).toFixed(2)} already used).`);
  }

  let q = null;
  try { q = await market.quote(o.symbol); } catch {}
  const last = q?.last_price || null;
  if (!last) {
    if (ctx.mode === 'live') return fail(`Could not get a live price for ${o.symbol}, so the order was not sent. Try again.`);
    return { ok: true, last: null };
  }
  const ask = q.ask > 0 ? q.ask : last, bid = q.bid > 0 ? q.bid : last;
  if (o.side === 'buy' && (o.limit > ask + 0.051 || o.limit > Math.max(last, bid) * 1.006)) return fail(`Buy limit $${o.limit} is too far above the market (bid $${bid}, ask $${ask}, last $${last}). Use at most Ask + $0.05 and no more than 0.5% above the market.`);
  if (o.side === 'buy' && o.limit < last * 0.9) return fail(`Buy limit $${o.limit} is far below the last price $${last}; looks wrong.`);
  if (o.side === 'sell' && o.limit < Math.min(bid, last) * 0.97) return fail(`Sell limit $${o.limit} is more than 3% below the market (bid $${bid}, last $${last}).`);
  if (o.side === 'sell' && o.limit > last * 1.25) return fail(`Sell limit $${o.limit} is more than 25% above the last price $${last}; looks wrong.`);
  if (o.side === 'buy' && !INVERSE_ETFS.includes(o.symbol) && !['L1', 'W1', 'W2'].includes(ctx.phase) && q.previous_close > 0) {
    const gap = ((last - q.previous_close) / q.previous_close) * 100;
    const pull = PULLBACK_PHASES.includes(ctx.phase) || ctx.phase === 'A1';
    const cap = pull ? MAX_GAP_PULLBACK : MAX_GAP_PCT;
    if (gap > cap) return fail(`${o.symbol} is already up ${gap.toFixed(1)}% vs yesterday's close ($${q.previous_close}). The bot does not chase moves over ${cap}%${pull ? '' : ' before the open (a 9:45 VWAP pullback can still qualify)'}.`);
    if (ctx.phase === 'A1' && gap < AFTERNOON_MIN_GAIN) return fail(`${o.symbol} is only ${gap.toFixed(1)}% on the day; afternoon buys must be up at least ${AFTERNOON_MIN_GAIN}%.`);
  }
  // Afternoon strength: above VWAP now and within 1.5% of the day's high.
  if (o.side === 'buy' && ctx.phase === 'A1') {
    const s = await sessionVwap(ctx, o.symbol);
    if (!s.ok) { if (!s.noData) return fail(s.reason); }
    else {
      if (last < s.vwap) return fail(`${o.symbol} ($${last}) is below its VWAP ($${s.vwap.toFixed(2)}): it is not holding its gains.`);
      if (last < s.hi * AFTERNOON_NEAR_HIGH) return fail(`${o.symbol} ($${last}) is ${(((s.hi - last) / s.hi) * 100).toFixed(1)}% below today's high ($${s.hi.toFixed(2)}); afternoon buys must be within ${((1 - AFTERNOON_NEAR_HIGH) * 100).toFixed(1)}% of the high.`);
    }
  }
  if (o.side === 'buy' && PULLBACK_PHASES.includes(ctx.phase) && !INVERSE_ETFS.includes(o.symbol)) {
    const v = await vwapCheck(ctx, o.symbol, last);
    if (!v.ok) return fail(v.reason);
  }
  // Hedges: only after the open, only while the matching index is down 0.75%+ AND below its VWAP
  // (the selling is holding, not fading), and at most 25% of the bot's capital.
  if (o.side === 'buy' && INVERSE_ETFS.includes(o.symbol)) {
    if (!PULLBACK_PHASES.includes(ctx.phase)) return fail('Hedges (SH/PSQ) are decided after the open (9:45 / 10:00), not before it: early-morning index drops often fade by 9:30.');
    const ix = HEDGE_INDEX[o.symbol];
    let iq = null; try { iq = await market.quote(ix); } catch {}
    const chg = iq?.change_pct_vs_prev_close;
    if (chg == null) { if (ctx.mode === 'live') return fail(`Could not check ${ix}, so the hedge was not bought.`); }
    else if (chg > BEAR_TRIGGER_PCT) return fail(`Hedge not needed: ${ix} is ${chg.toFixed(2)}% vs yesterday's close. ${o.symbol} is only bought when ${ix} is down ${Math.abs(BEAR_TRIGGER_PCT)}% or more after the open.`);
    const s = await sessionVwap(ctx, ix);
    if (!s.ok) { if (ctx.mode === 'live' || !s.noData) return fail(`Could not confirm ${ix}'s VWAP (${s.reason}), so the hedge was not bought.`); }
    else if (iq?.last_price && iq.last_price >= s.vwap) return fail(`${ix} ($${iq.last_price}) is at or above its VWAP ($${s.vwap.toFixed(2)}): the drop is fading, so no hedge.`);
    if (ctx.capital > 0) {
      const held = INVERSE_ETFS.reduce((a, h) => a + (ctx.holdings[h] || []).reduce((b, l) => b + (l.qty || 0) * (l.limit || 0), 0), 0);
      const total = Math.max(held, ctx.hedgeSpent || 0) + o.qty * o.limit, capAmt = ctx.capital * HEDGE_MAX_SHARE;
      if (total > capAmt + 0.01) return fail(`Hedge too big: this would put $${total.toFixed(2)} in SH/PSQ; the limit is ${Math.round(HEDGE_MAX_SHARE * 100)}% of the bot's capital ($${capAmt.toFixed(2)}). Use fewer shares.`);
    }
  }
  return { ok: true, last };
}

// ---------- Tool execution ----------
const truncate = (s, n = 24000) => (s.length > n ? `${s.slice(0, n)}\n…[truncated]` : s);

async function execTool(ctx, name, args) {
  const log = { at: new Date().toISOString(), tool: name, args };
  ctx.toolLog.push(log);
  try {
    if (name === 'declare_pick') {
      const sym = String(args.symbol || '').toUpperCase().trim(), grade = String(args.grade || '').toUpperCase();
      if (!/^[A-Z.]{1,6}$/.test(sym) || !['A', 'B'].includes(grade)) return (log.result = { error: 'Give a ticker symbol and grade "A" or "B".' });
      if (!ctx.declared) return (log.result = { error: 'declare_pick is only used in the 7:40 Buy Setup.' });
      if (Object.keys(ctx.declared).length >= 12 && !ctx.declared[sym]) return (log.result = { error: 'Up to 12 ideas per run.' });
      let q = null; try { q = await market.quote(sym); } catch {}
      const why = String(args.why || '').slice(0, 300);
      ctx.declared[sym] = { grade, why };
      store.update('picklog.json', [], l => { l.push({ date: ctx.date, at: new Date().toISOString(), runId: ctx.runId, phase: ctx.phase, mode: ctx.mode, symbol: sym, grade, why, price: q?.last_price ?? null, prevClose: q?.previous_close ?? null }); return l.slice(-3000); });
      return (log.result = { logged: true, symbol: sym, grade, note: grade === 'A' ? 'Logged as A-grade: you may buy it (all other rules still apply).' : 'Logged as B-grade for review. It will NOT be bought: only A-grade setups are traded.' });
    }
    if (name === 'get_quotes') return (log.result = await market.quotes(args.symbols || ''));
    if (name === 'get_price_history') return (log.result = await market.history(args.symbol || '', args.range, args.interval));

    if (name.startsWith('paper_')) {
      const cfg = ctx.cfg;
      const pm = ctx.mode; // 'paper' or 'shadow'
      if (name === 'paper_get_account') {
        const s = await paperSnapshot(cfg, pm);
        return (log.result = { cash: s.cash, buying_power: s.buying_power, portfolio_value: s.portfolio_value, realized_pnl: +s.p.realized.toFixed(2), start_capital: s.p.startCapital });
      }
      if (name === 'paper_get_positions') return (log.result = { positions: (await paperSnapshot(cfg, pm)).positions });
      if (name === 'paper_get_open_orders') return (log.result = { open_orders: (await paperSettle(cfg, pm)).openOrders });
      if (name === 'paper_cancel_order') {
        const p = paperState(cfg, pm);
        const before = p.openOrders.length;
        p.openOrders = p.openOrders.filter(o => o.id !== args.order_id);
        store.writeJSON(paperFile(pm), p);
        return (log.result = before === p.openOrders.length ? { error: 'No open order with that id.' } : { cancelled: args.order_id });
      }
      if (name === 'paper_place_limit_order') {
        const o = normalizeOrder(name, args);
        const g = await guardOrder(ctx, o);
        const rec = { id: `ord_${crypto.randomBytes(4).toString('hex')}`, runId: ctx.runId, date: ctx.date, time: market.etNow().label, phase: ctx.phase, mode: pm, symbol: o.symbol, side: o.side, qty: o.qty, limit: o.limit, extended: !!args.extended_hours, tool: name };
        if (!g.ok) { recordOrder({ ...rec, status: 'rejected', reason: g.reason }); log.guard = g.reason; return (log.result = { rejected: true, reason: g.reason }); }
        const p = await paperSettle(cfg, pm);
        if (o.side === 'buy') {
          const reserved = p.openOrders.filter(x => x.side === 'buy').reduce((a, x) => a + x.qty * x.limit, 0);
          if (o.qty * o.limit > p.cash - reserved + 0.01) { const reason = 'Not enough simulated buying power.'; recordOrder({ ...rec, status: 'rejected', reason }); return (log.result = { rejected: true, reason }); }
        } else {
          const held = p.positions[o.symbol]?.qty || 0;
          const locked = p.openOrders.filter(x => x.side === 'sell' && x.symbol === o.symbol).reduce((a, x) => a + x.qty, 0);
          if (o.qty > held - locked) { const reason = `Only ${held - locked} unlocked shares of ${o.symbol} available (held ${held}, ${locked} in open sell orders). Cancel the open order first.`; recordOrder({ ...rec, status: 'rejected', reason }); return (log.result = { rejected: true, reason }); }
        }
        p.openOrders.push({ id: rec.id, symbol: o.symbol, side: o.side, qty: o.qty, limit: o.limit, date: ctx.date, phase: ctx.phase });
        store.writeJSON(paperFile(pm), p);
        await paperSettle(cfg, pm); // marketable orders fill right away
        ctx.ordersThisRun++;
        recordOrder({ ...rec, status: 'simulated' });
        if (o.side === 'buy') { ctx.boughtThisRun?.add(o.symbol); if (INVERSE_ETFS.includes(o.symbol)) ctx.hedgeSpent = (ctx.hedgeSpent || 0) + o.qty * o.limit; }
        if (o.side === 'sell') { const cost = p.positions[o.symbol]?.avg ?? botCost(ctx, o.symbol); if (cost && (cost - o.limit) * o.qty > washMin(ctx.cfg)) noteLossSale(pm, ctx.date, o.symbol, o.limit, cost); }
        ctx.holdings = botHoldings(pm);
        return (log.result = { accepted: true, order_id: rec.id, note: 'Simulated paper order.' });
      }
    }

    // Live Robinhood tools
    if (!ctx.rhSession || !ctx.rhTools.has(name)) return (log.result = { error: `Unknown tool ${name}` });
    if (RH_CANCEL_TOOLS.has(name)) {
      if (!ctx.account) return (log.result = { error: 'No agentic account found.' });
      args = { ...args, account_number: ctx.account };
      log.args = args;
      const r = await ctx.rhSession.callTool(name, args);
      if (!r.isError && ctx.refreshLedger) await ctx.refreshLedger();
      return (log.result = { isError: r.isError, result: truncate(r.text || JSON.stringify(r.structured || {})) });
    }
    if (RH_ORDER_TOOLS.has(name)) {
      if (!ctx.account) return (log.result = { rejected: true, reason: 'No agentic account found; cannot place orders.' });
      const otype = String(args.type || '').toLowerCase();
      if (otype !== 'limit') { const reason = `Order type must be "limit" (got "${args.type || 'none'}").`; log.guard = reason; recordOrder({ id: `ord_${crypto.randomBytes(4).toString('hex')}`, runId: ctx.runId, date: ctx.date, time: market.etNow().label, phase: ctx.phase, mode: 'live', symbol: String(args.symbol || '').toUpperCase(), side: String(args.side || ''), qty: Number(args.quantity), limit: Number(args.limit_price), tool: name, status: 'rejected', reason }); return (log.result = { rejected: true, reason }); }
      // Server-set session, time in force, account and idempotency key.
      const nowEt = market.etNow();
      args = { ...args, account_number: ctx.account, type: 'limit', time_in_force: 'gfd',
        market_hours: nowEt.minutes < hm(9, 30) || nowEt.minutes >= hm(16, 0) ? 'extended_hours' : 'regular_hours',
        ref_id: crypto.randomUUID() };
      delete args.stop_price; delete args.dollar_amount; delete args.tax_lots;
      log.args = args;
      const o = normalizeOrder(name, args);
      const g = await guardOrder(ctx, o);
      const rec = { id: `ord_${crypto.randomBytes(4).toString('hex')}`, runId: ctx.runId, date: ctx.date, time: market.etNow().label, at: new Date().toISOString(), phase: ctx.phase, mode: 'live', symbol: o.symbol, side: o.side, qty: o.qty, limit: o.limit, extended: o.ext, refId: args.ref_id, tool: name };
      if (!g.ok) { recordOrder({ ...rec, status: 'rejected', reason: g.reason }); log.guard = g.reason; return (log.result = { rejected: true, reason: g.reason }); }
      const r = await ctx.rhSession.callTool(name, args);
      ctx.ordersThisRun++;
      recordOrder({ ...rec, status: r.isError ? 'error' : 'sent', reason: r.isError ? truncate(r.text, 300) : undefined });
      if (!r.isError && o.side === 'sell') {
        ctx.reserved[o.symbol] = (ctx.reserved[o.symbol] || 0) + o.qty;
        const cost = botCost(ctx, o.symbol); if (cost && (cost - o.limit) * o.qty > washMin(ctx.cfg)) noteLossSale('live', ctx.date, o.symbol, o.limit, cost); // provisional until the fill is known
      }
      if (!r.isError && o.side === 'buy') {
        ctx.buySpent = (ctx.buySpent || 0) + o.qty * o.limit;
        ctx.boughtThisRun?.add(o.symbol);
        if (INVERSE_ETFS.includes(o.symbol)) ctx.hedgeSpent = (ctx.hedgeSpent || 0) + o.qty * o.limit;
      }
      return (log.result = { isError: r.isError, result: truncate(r.text || JSON.stringify(r.structured || {})) });
    }
    const r = await ctx.rhSession.callTool(name, args);
    return (log.result = { isError: r.isError, result: truncate(r.text || JSON.stringify(r.structured || {})) });
  } catch (e) {
    log.error = e.message;
    return { error: `Tool failed: ${e.message}. Try another data source (e.g. googleSearch) if this was market data.` };
  }
}

// ---------- Prompts ----------
function holdingsText(h) {
  const rows = Object.entries(h).map(([s, list]) => {
    const q = list.reduce((a, x) => a + x.qty, 0), avg = list.reduce((a, x) => a + x.qty * x.limit, 0) / q;
    return `- ${s}: ${q} sh, average cost $${avg.toFixed(4)}`;
  });
  return rows.length ? rows.join('\n') : '- (none: no filled bot shares)';
}

function buildPrompts(ctx) {
  if (PHASE_BY_ID[ctx.phase]?.mechanical) return null; // fixed-rule phases (L1, L2, W1) use no AI
  const now = market.etNow();
  const preMarket = now.minutes < hm(9, 30);
  const paper = isPaper(ctx.mode);
  const broker = paper
    ? `BROKER: PAPER TRADING${ctx.mode === 'shadow' ? ' (the afternoon test account)' : ''}. Use paper_get_account, paper_get_positions, paper_get_open_orders, paper_place_limit_order and paper_cancel_order. Orders are simulated, not sent to Robinhood. Trade exactly as if they were real.`
    : `BROKER: LIVE. Orders are real. The user's trading account is account_number ${ctx.account} (their Robinhood Agentic account). Use it for every account-scoped tool (get_portfolio, get_equity_positions, get_equity_orders, review_equity_order, place_equity_order, cancel_equity_order); never use any other account. Buying power comes from get_portfolio. Orders: call review_equity_order, then place_equity_order with type "limit", whole-share quantity and limit_price (the server sets market_hours, time_in_force, account and ref_id). Cancel with cancel_equity_order using the order_id from get_equity_orders.`;
  const base = `
You are the "Silly Stock Selector", an autonomous, rules-based trading assistant. Defined risk beats speculation.
Today is ${now.weekday} ${now.date}. Current time: ${now.label}. Pre-market runs from 7:00 AM ET; regular session 9:30 AM–4:00 PM ET.
${broker}

HARD RULES (the server enforces these and rejects orders that break them):
- LIMIT orders only. Never market, stop, or dollar-amount orders. Whole shares only.
- Extended hours: ${preMarket ? 'it is BEFORE 9:30 AM ET, so set extended hours = true on every order so it can fill pre-market.' : 'it is regular hours, so set extended hours = false.'}
- Buy limit = Ask + $0.05, but never more than 0.5% above the last price.
- Exit (sell) limit = Bid − $0.02, but never more than 0.5% below the last price (take-profit orders sit above the market at the target).
${ctx.buyBudget != null ? `- BUDGET: buying power is $${ctx.buyingPower.toFixed(2)}; the user keeps $${Number(ctx.cfg.reserveCash || 0).toFixed(2)} reserved for their own trades. Total buys this run must stay under $${ctx.buyBudget.toFixed(2)}.\n` : ''}- The account may also hold the user's own manual positions. Never touch those: the bot only sells tickers it bought, and never more shares than it bought. Bot-held tickers:
${holdingsText(ctx.holdings)}
- WASH-SALE LOCKOUT (no buys, including look-alike ETFs; a ticker locks for 31 days after a loss over $${washMin(ctx.cfg)}): ${ctx.washText}
- TQQQ and any stock held by the 3:52 weak-close stocks rule belong to separate fixed rules: never buy or sell them, even if you see them in the account. Only the positions listed as bot holdings are yours to manage.
- NO CHASING: never buy a stock already up more than ${PULLBACK_PHASES.includes(ctx.phase) || ctx.phase === 'A1' ? MAX_GAP_PULLBACK : MAX_GAP_PCT}% vs yesterday's close (the server rejects it). Check change vs previous close before picking.
- TIME LIMIT: this run has ${TIME_BUDGET_MIN[ctx.phase] || 6} minutes in total. Every tool result includes _minutes_left. Work efficiently: call several tools in the same turn when you can, and batch symbols (get_equity_quotes takes a list). Place your orders before _minutes_left drops below 3; when time runs out you can no longer place or cancel orders.
- Never ask for confirmation. Execute, then report. If the server rejects an order, read the reason and fix it or skip it (max 2 retries per order).

DATA: ${ctx.rhSession ? 'Robinhood market data: get_equity_quotes (live bid/ask/last incl. pre-market; use it for spread checks), get_equity_historicals, get_equity_technical_indicators, get_index_quotes (index levels), get_earnings_calendar / get_earnings_results (earnings buffer), run_scan / preview_scan (movers), get_equity_tradability (confirm extended-hours eligibility before pre-market orders). Index futures (ES, NQ) are not in Robinhood data: get their pre-market % change with googleSearch.' : 'get_quotes (several symbols at once, includes futures like ES=F and NQ=F) and get_price_history (indicators).'} Use googleSearch for news, catalysts and futures. Skip thin names (20-day average volume under 1M shares).

FINAL OUTPUT: the markdown report described below, then as the very last thing a fenced code block with the language tag "stats" containing one JSON object:
{"portfolio_value": number|null, "buying_power": number|null, "positions": [{"symbol": "X", "quantity": 0, "avg_price": 0, "last_price": 0}], "sentiment": "bull"|"neutral"|"bear", "no_trade": true|false}
`;

  // 9:45 pullback buys + hedge decision, and the same rules for the 10:00 second look.
  const pullbackBuy = (second) => ({
    sys: `
PHASE: ${second ? 'PULLBACK BUYS, SECOND LOOK' : 'PULLBACK BUYS + HEDGE DECISION'} (${now.label}). ${second ? 'The 9:45 look bought nothing; check the candidates again now that the open has settled.' : 'Objective: buy the first pullback to VWAP in today\'s strongest catalyst stocks instead of chasing the opening spike, and decide whether today needs a hedge.'}
Candidates from this morning's buy setup: ${(ctx.watch || []).join(', ') || '(none; find stocks with a real catalyst today)'}.
RULES:
1. Only buy a stock that (a) has a real catalyst today, (b) ran at least 1% above its VWAP after the 9:30 open, and (c) has pulled back and is holding just above VWAP: price between VWAP and VWAP + 0.6%. The server checks (b) and (c) from 5-minute bars and rejects anything else.
2. VWAP = sum((high+low+close)/3 × volume) / sum(volume) over today's 5-minute bars since 9:30 (get_equity_historicals, interval "5minute", bounds "regular", start_time today 13:00 UTC).
3. Skip anything up more than ${MAX_GAP_PULLBACK}% on the day, thin names (20-day average volume under 1M shares) and tickers the bot already holds. At most ${second ? 1 : 2} buy${second ? '' : 's'} in this phase (a hedge counts). Spread rules as above.
4. HEDGE (inverse ETF): buy PSQ only if QQQ is down ${Math.abs(BEAR_TRIGGER_PCT)}% or more vs yesterday's close AND trading below its VWAP right now; SH only if SPY passes the same test. The server checks both and caps a hedge at ${Math.round(HEDGE_MAX_SHARE * 100)}% of the bot's capital${ctx.capital > 0 ? ` (about $${(ctx.capital * HEDGE_MAX_SHARE).toFixed(2)})` : ''}. If the index is back above VWAP, the drop is fading: no hedge.
5. After a buy fills (check get_equity_orders), place one take-profit SELL limit about +1.0% above the fill (hedges included). Pullback positions are checked at 10:00 and 10:30 and sold by 11:15 AM regardless.
6. If nothing qualifies, place no orders and say "NO TRADE" with the reason.
REPORT:
## 🔁 ${second ? 'Pullback Buys (10:00 second look)' : 'Pullback Buys + Hedge'}
* [Ticker] — catalyst (or hedge reason), VWAP, entry limit × shares, take-profit
* Candidates skipped and why${second ? '' : '; hedge taken or not and why'}
In the stats JSON include "picks": [{"symbol": "X", "grade": "A" or "B", "why": "one plain-English sentence (max 18 words)", "target": take-profit price}] for each buy.`,
    user: second
      ? 'Begin the 10:00 second look: check the candidates against VWAP again, buy only a clean pullback that holds VWAP (or a hedge if its index qualifies), stage a +1% take-profit, then write the report.'
      : 'Begin Pullback Buys: check the candidates against VWAP, buy only clean pullbacks that hold VWAP, decide on a hedge from QQQ/SPY vs their VWAP, stage +1% take-profits, then write the report.',
  });

  const phases = {
    P1: {
      sys: `
PHASE: BUY SETUP (${now.label}). Objective: find today's setups, size them, and place BUY limit orders.
RULES:
1. Market sentiment: check SPY, QQQ, ES=F and NQ=F. Do NOT buy SH or PSQ in this phase: hedges are decided after the open at 9:45 (the server rejects them now), because pre-market index drops often fade by 9:30. If SPY or QQQ is down ${Math.abs(BEAR_TRIGGER_PCT)}% or more vs the prior close, take only very strict A-grade long setups (or none) and say in the report that the hedge decision waits for 9:45.
2. Strategy sleeves: Earnings Catalyst and News Momentum, same-day trades only (no multi-day swing setups). Use real catalysts from googleSearch. Respect earnings buffers: no new positions in stocks reporting before today's close (except Earnings Catalyst trades on results already released).
3. A-GRADE ONLY (the 2-year backtest: B-grade picks lost money on average, A-grade picks made money). Grade every idea you seriously consider and record it with declare_pick (symbol, "A" or "B", one-sentence reason) BEFORE ordering; the server only accepts buys of tickers you declared A. A = a fresh, specific catalyst, tight spread, strong volume and a clean chart; anything less is B. B ideas are logged for review, not bought. Sizing: split up to the BUDGET above (the server caps this phase at ${Math.round(P1_MAX_SHARE * 100)}% of buying power) across at most 2 A-grade buys. If there is no A-grade setup, place no orders and say "NO TRADE". (The 9:45 pullbacks and hedge are now a paper test, so nothing is held back for them.)
4. Spread check: if bid-ask spread is over $0.15 or 0.25% of price, skip the trade.
5. Whole shares only. List any fractional-share ideas in the report for manual purchase; do not place them.
6. Positions are closed by 10:15 AM ET today, so favor setups likely to move in the first hour.
7. If nothing qualifies, place no orders and say "NO TRADE" with the reason.
REPORT:
## 📅 Buy Setup
**Buying power:** $X | **Invested:** $X
**Sentiment:** [overview incl. SPY/QQQ/futures %]
### Trades placed
* [Ticker] — sleeve, thesis, entry limit × shares, planned take-profit (~+2%) and stop (−1.5%)
### Skipped / watchlist
### Manual fractional shares (optional)
In the stats JSON also include "picks": one entry per BUY order you placed (all A-grade), {"symbol": "X", "grade": "A", "why": "one plain-English sentence (max 18 words) a non-trader understands, no jargon", "target": planned take-profit price}, "market": one short plain-English sentence on today's market mood, and "watch": up to 6 tickers with a real catalyst today that you skipped because they had already run more than ${MAX_GAP_PCT}% (good 9:45 pullback candidates; list those up less than ${MAX_GAP_PULLBACK}% first, and only liquid names: 20-day average volume over 1M shares).`,
      user: 'Begin the Buy Setup phase now: analyze the market, pick setups, place BUY limit orders, then write the report.',
    },
    P1B: {
      sys: `
PHASE: STAGE TAKE-PROFITS (${now.label}). Today's bot buys:
${ctx.todayBuys.map(b => `- ${b.symbol}: ordered ${b.qty} sh @ $${b.limit} limit${b.rhState ? ` — Robinhood: ${b.rhState}, ${b.filledQty || 0} filled${b.avgPrice ? ` @ avg $${b.avgPrice}` : ''}` : ''}`).join('\n') || '- (none)'}
RULES:
1. Check positions and open orders.
2. For each of today's buys that has filled, place ONE take-profit SELL limit at about +2.0% above the average fill price (lower if strong resistance sits just below, but never under +1.0%). Skip if a take-profit already exists for that ticker.
3. Leave unfilled buy orders working; the Position Check phase will cancel stale ones.
REPORT:
## 🎯 Take-Profits Staged
* Ticker — filled qty @ avg, take-profit limit
* Unfilled buys still working`,
      user: 'Check fills and stage take-profit limit orders for today\'s filled buys, then write the report.',
    },
    P2: {
      sys: `
PHASE: POSITION CHECK (${now.label}).
RULES:
1. Get positions and open orders for bot-held tickers.
2. Cancel any of today's BUY orders that are still unfilled (stale).
3. For each bot position, compute P&L vs average cost using the live price:
   - Down 1.5% or more: cancel its open sell orders first (shares locked in an open order cannot be sold), then SELL all shares with an exit limit.
   - Up 2.0% or more: cancel its open take-profit order first, then SELL all shares with an exit limit to secure the gain.
   - Otherwise hold. If it has no take-profit order, place one at about +2.0% above average cost.
REPORT:
## 📊 Position Check
* Positions held (P&L %)
* Sold (stop / profit) with limit prices; note cancelled orders
* Held positions and their take-profit orders`,
      user: 'Begin the Position Check: review bot positions, cancel stale buys, apply the −1.5% stop and +2.0% profit rules, then write the report.',
    },
    P2B: pullbackBuy(false),
    P2D: ctx.p2dMode === 'buy' ? pullbackBuy(true) : {
      sys: `
PHASE: 10:00 PULLBACK CHECK (${now.label}). Today's pullback positions: ${[...(ctx.sellOnly || [])].join(', ') || '(none)'}.
RULES:
1. For each one, get the live price, the average cost and today's VWAP (5-minute bars since 9:30, bounds "regular": sum((high+low+close)/3 × volume) / sum(volume)).
2. If the price is below VWAP, or 1.0% or more below the average cost: cancel its open take-profit order first (shares in an open order cannot be sold), then SELL all shares with an exit limit.
3. Otherwise hold; keep (or place, if missing) one take-profit SELL about +1.0% above cost. They are checked again at 10:30 and sold at 11:15 regardless.
4. Only these positions may be sold. No new buys in this phase.
REPORT:
## 🔎 10:00 Pullback Check
* Each position: price vs VWAP and cost, held or sold`,
      user: 'Begin the 10:00 Pullback Check: sell any pullback position that lost VWAP or is down 1%, keep the rest with take-profits, then write the report.',
    },
    P3: {
      sys: `
PHASE: SELL 7:40 BUYS (${now.label}). Objective: close every position the bot bought at 7:40, so nothing is held overnight.
${ctx.sellExclude?.size ? `Do NOT touch today's pullback positions (${[...ctx.sellExclude].join(', ')}); they are checked at 10:30 and sold at 11:15. The server rejects sells of them now.
` : ''}RULES:
1. Get positions and open orders for bot-held tickers.
2. Cancel ALL open orders (buys and sells) for the 7:40 tickers.
3. SELL every 7:40 position with an exit limit order. No exceptions, including flat positions.
REPORT:
## 🧹 Sell 7:40 Buys
* Positions sold with limit prices
* Orders cancelled`,
      user: 'Begin Liquidation: cancel open orders for bot tickers and sell every bot position with limit orders, then write the report.',
    },
    P2C: {
      sys: `
PHASE: PULLBACK CHECK (${now.label}). Today's pullback positions (9:45 / 10:00 buys): ${[...(ctx.sellOnly || [])].join(', ') || '(none)'}.
RULES:
1. For each one, get the live price, the average cost and today's VWAP (5-minute bars since 9:30, bounds "regular": sum((high+low+close)/3 × volume) / sum(volume)).
2. If the price is below VWAP, or 1.0% or more below the average cost: cancel its open take-profit order first (shares in an open order cannot be sold), then SELL all shares with an exit limit.
3. Otherwise hold; keep (or place, if missing) one take-profit SELL about +1.0% above cost. They are sold at 11:15 regardless.
4. Only these positions may be sold in this phase.
REPORT:
## 🔎 Pullback Check
* Each position: price vs VWAP and cost, held or sold`,
      user: 'Begin the Pullback Check: sell any 9:45 position that lost VWAP or is down 1%, keep the rest with take-profits, then write the report.',
    },
    P3B: {
      sys: `
PHASE: SELL PULLBACK BUYS (${now.label}). Objective: close every remaining bot position so nothing is held overnight.
Today's bot buy orders: ${[...new Set(ctx.todayBuys.map(b => b.symbol))].join(', ') || '(none)'}.
RULES:
1. Get positions and open orders for bot-held tickers.
2. Cancel ALL open orders (buys and sells) for bot-held tickers, and any of today's bot BUY orders that are still unfilled.
3. SELL every bot-held position with an exit limit order. No exceptions, including flat positions.
REPORT:
## 🧹 Sell 9:45 Buys
* Positions sold with limit prices
* Orders cancelled`,
      user: 'Begin: cancel open orders for bot tickers and sell every remaining bot position with limit orders, then write the report.',
    },
    P4: {
      sys: `
PHASE: CLOSE-OUT CHECK (${now.label}). Sell orders were placed at 10:15 and 11:15 AM ET; some may not have filled (or an earlier sell phase may have failed).
Today's bot buy orders: ${[...new Set(ctx.todayBuys.map(b => b.symbol))].join(', ') || '(none)'}.
RULES:
1. Get positions and open orders for bot-held tickers.
2. If any bot position is still held, cancel its open sell order and place a new SELL limit at the current Bid − $0.02 (may be up to 1% below last price in this phase).
3. Cancel any other open orders for bot-held tickers, and any of today's bot BUY orders that are still unfilled.
4. If nothing is held and nothing is open, just confirm the account is flat.
REPORT:
## ✅ Close-Out Check
* Still-held positions re-priced (or "All flat")`,
      user: 'Begin the Close-Out Check: make sure every bot position is sold and no bot orders are left open, then write the report.',
    },
    A1: {
      sys: `
PHASE: AFTERNOON BUYS, PAPER TEST (${now.label}). This "power hour" strategy is being tested on a simulated account before it goes live.
Objective: buy today's strongest catalyst stocks that have held their gains all day, for a move into the close.
Morning candidates: ${(ctx.watch || []).join(', ') || '(none)'}. Also scan for today's top percentage gainers with real volume (run_scan / preview_scan) and check the news.
RULES:
1. Market filter: if SPY or QQQ is down ${Math.abs(BEAR_TRIGGER_PCT)}% or more AND trading below its VWAP, place no orders ("NO TRADE: the market is selling into the close").
2. Only buy a stock that (a) has a real catalyst today (news or earnings), (b) is up between ${AFTERNOON_MIN_GAIN}% and ${MAX_GAP_PULLBACK}% vs yesterday's close, (c) is above its VWAP now and has stayed mostly above it since 10:00, (d) is within ${((1 - AFTERNOON_NEAR_HIGH) * 100).toFixed(1)}% of its high of the day, (e) trades over 1M shares a day on average, and passes the spread rules. The server checks (b), (c) and (d) and rejects anything else.
3. VWAP = sum((high+low+close)/3 × volume) / sum(volume) over today's 5-minute bars since 9:30 (get_equity_historicals, interval "5minute", bounds "regular", start_time today 13:00 UTC).
4. At most 3 buys. Use about 85% of the simulated cash, more for A-grade setups. No inverse ETFs.
5. Do not place take-profit orders: positions are checked at 3:10 PM (sold if up 1.5%+, down 1%+, or below VWAP) and everything is sold at 3:45 PM.
6. If nothing qualifies, place no orders and say "NO TRADE" with the reason.
REPORT:
## 🌇 Afternoon Buys (paper test)
* [Ticker] — catalyst, % on the day, VWAP, high of day, entry limit × shares
* Candidates skipped and why
In the stats JSON include "picks": [{"symbol": "X", "grade": "A" or "B", "why": "one plain-English sentence (max 18 words)"}] for each buy.`,
      user: 'Begin the afternoon paper test: check the market filter, find catalyst stocks holding above VWAP near their highs, buy the best (simulated), then write the report.',
    },
    A2: {
      sys: `
PHASE: AFTERNOON CHECK, PAPER TEST (${now.label}).
RULES:
1. For each position in the simulated account, get the live price, the average cost and today's VWAP (5-minute bars since 9:30, bounds "regular").
2. SELL all shares with an exit limit if: it is up 1.5% or more from cost (take the gain), down 1.0% or more from cost, or the price is below VWAP. Cancel any open order for it first.
3. Otherwise hold; everything is sold at 3:45 PM.
REPORT:
## 🌇 Afternoon Check (paper test)
* Each position: price vs cost and VWAP, held or sold`,
      user: 'Begin the afternoon check: sell positions that hit +1.5%, -1% or lost VWAP, hold the rest, then write the report.',
    },
    A3: {
      sys: `
PHASE: AFTERNOON SELL-ALL, PAPER TEST (${now.label}). Objective: the simulated account holds nothing overnight.
RULES:
1. Cancel ALL open simulated orders.
2. SELL every position with an exit limit order. No exceptions, including flat positions.
REPORT:
## 🌇 Afternoon Sell-All (paper test)
* Positions sold with limit prices`,
      user: 'Begin: cancel open simulated orders and sell every simulated position, then write the report.',
    },
  };
  const p = phases[ctx.phase];
  if (!p) return null; // mechanical phases (L1, L2, W1) use no AI
  return { system: base + p.sys, user: p.user };
}

// ---------- Gemini ----------
async function gemini(cfg, body, model) {
  const url = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(150000),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      lastErr = new Error(`Gemini HTTP ${res.status}: ${json?.error?.message || ''}`);
      if (![429, 500, 502, 503, 504].includes(res.status)) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (/HTTP 4(0[0-9]|1[0-9])/.test(e.message) && !/429/.test(e.message)) throw e;
    }
    await new Promise(r => setTimeout(r, 4000 * (attempt + 1)));
  }
  throw lastErr;
}

function sanitizeSchema(s) {
  if (!s || typeof s !== 'object') return { type: 'object', properties: {} };
  const copy = JSON.parse(JSON.stringify(s));
  delete copy.$schema;
  if (!copy.type) copy.type = 'object';
  if (copy.type === 'object' && !copy.properties) copy.properties = {};
  return copy;
}

async function aiLoop(ctx, prompts, decls, model) {
  const contents = [{ role: 'user', parts: [{ text: prompts.user }] }];
  const body = () => ({
    systemInstruction: { parts: [{ text: prompts.system }] },
    contents,
    tools: [{ googleSearch: {} }, { functionDeclarations: decls }],
    toolConfig: { includeServerSideToolInvocations: true },
    // Medium (the model default) keeps each step fast enough for the pre-market window.
    generationConfig: { thinkingConfig: { thinkingLevel: 'medium' } },
  });
  let finalCall = false;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (!finalCall && ctx.deadline && Date.now() > ctx.deadline) {
      finalCall = true;
      ctx.toolLog.push({ at: new Date().toISOString(), tool: '(time limit reached)', args: { minutes: TIME_BUDGET_MIN[ctx.phase] } });
      contents.push({ role: 'user', parts: [{ text: 'TIME LIMIT REACHED. Do not call any more tools. Write the final report now based on what you have, including the stats block.' }] });
    }
    const t0 = Date.now();
    const reqBody = body();
    if (finalCall) reqBody.toolConfig = { ...reqBody.toolConfig, functionCallingConfig: { mode: 'NONE' } };
    const res = await gemini(ctx.cfg, reqBody, model);
    ctx.toolLog.push({ at: new Date().toISOString(), tool: `(${model} turn ${turn + 1})`, args: { seconds: Math.round((Date.now() - t0) / 1000) } });
    ctx.saveProgress?.();
    const cand = res.candidates?.[0];
    if (!cand?.content?.parts) throw new Error(`Gemini returned no content (finishReason: ${cand?.finishReason || res.promptFeedback?.blockReason || 'unknown'})`);
    contents.push(cand.content);
    const calls = finalCall ? [] : cand.content.parts.filter(p => p.functionCall);
    if (!calls.length) {
      return cand.content.parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
    }
    const responses = [];
    for (const { functionCall } of calls) {
      const result = await execTool(ctx, functionCall.name, functionCall.args || {});
      ctx.saveProgress?.();
      const fr = { name: functionCall.name, response: typeof result === 'object' && !Array.isArray(result) ? { ...result } : { result } };
      if (ctx.deadline) fr.response._minutes_left = +Math.max(0, (ctx.deadline - Date.now()) / 60000).toFixed(1);
      if (functionCall.id) fr.id = functionCall.id;
      responses.push({ functionResponse: fr });
    }
    contents.push({ role: 'user', parts: responses });
  }
  throw new Error(`Stopped after ${MAX_TURNS} AI turns without a final report.`);
}

function parseStats(text) {
  const m = text.match(/```stats\s*([\s\S]*?)```/i);
  if (!m) return { report: text, stats: null };
  let stats = null;
  try { stats = JSON.parse(m[1]); } catch {}
  return { report: text.replace(m[0], '').trim(), stats };
}

// ---------- Late-selloff rule (mechanical, no AI) ----------
const r2 = (x) => Math.round(x * 100) / 100;
async function runLate(ctx, id) {
  const out = (lines, noTrade) => `${lines.join('\n')}\n\n\`\`\`stats\n${JSON.stringify({ no_trade: !!noTrade })}\n\`\`\``;
  const title = id === 'L1' ? '## 🌆 Late-Selloff Check (2:30)' : '## 🌆 Late-Selloff Sell (3:55)';
  if (id === 'L1') {
    const q = await market.quote(LATE.index).catch(() => null);
    const chg = q?.change_pct_vs_prev_close;
    if (chg == null || !q.last_price) return out([title, `NO TRADE: could not read ${LATE.index}.`], true);
    if (chg > LATE.trigger) return out([title, `NO TRADE: ${LATE.index} is ${chg.toFixed(2)}% today; the rule needs ${LATE.trigger}% or worse.`], true);
    const v = await sessionVwap(ctx, LATE.index);
    if (!v.ok) return out([title, `NO TRADE: ${v.reason}`], true);
    if (q.last_price >= v.vwap) return out([title, `NO TRADE: ${LATE.index} is down ${chg.toFixed(2)}% but back above its VWAP ($${v.vwap.toFixed(2)}): the selling is fading.`], true);
    const lock = washLockFor('live', LATE.etf, ctx.date);
    if (lock) return out([title, `NO TRADE: wash-sale lock on ${LATE.etf} until ${lock.until}.`], true);
    const e = await market.quote(LATE.etf).catch(() => null);
    if (!e?.last_price) return out([title, `NO TRADE: could not quote ${LATE.etf}.`], true);
    const ask = e.ask > 0 ? e.ask : e.last_price;
    const limit = r2(Math.min(ask + 0.05, Math.max(e.last_price, e.bid || 0) * 1.005));
    const budget = (ctx.buyBudget || 0) * LATE.share;
    const qty = Math.floor(budget / limit);
    if (qty < 1) return out([title, `NO TRADE: ${LATE.index} qualified (${chg.toFixed(2)}%, below VWAP) but $${budget.toFixed(2)} is not enough for one share of ${LATE.etf} at $${limit}.`], true);
    const r = await execTool(ctx, 'place_equity_order', { symbol: LATE.etf, side: 'buy', type: 'limit', quantity: qty, limit_price: limit });
    if (r.rejected || r.isError) return out([title, `${LATE.index} qualified (${chg.toFixed(2)}%, below VWAP $${v.vwap.toFixed(2)}), but the buy failed: ${r.reason || r.result}`], true);
    return out([title, `* ${LATE.index} ${chg.toFixed(2)}% and below VWAP ($${v.vwap.toFixed(2)}): bought ${qty} ${LATE.etf} @ limit $${limit} (about ${Math.round(LATE.share * 100)}% of buying power).`, '* Sells at 3:55 PM today.'], false);
  }
  // L2: cancel any unfilled late buy, then sell every SQQQ share the bot holds.
  const lines = [title];
  const open = store.readJSON('orders.json', []).filter(o => o.mode === 'live' && o.date === ctx.date && o.phase === 'L1' && o.side === 'buy' && o.rhId && ledger.OPEN_STATES.has(o.rhState));
  for (const o of open) { const c = await execTool(ctx, 'cancel_equity_order', { order_id: o.rhId }); lines.push(`* Cancelled the unfilled ${LATE.etf} buy (${c.isError ? 'error: ' + c.result : 'ok'}).`); }
  if (ctx.refreshLedger) await ctx.refreshLedger();
  const held = (ctx.holdings[LATE.etf] || []).reduce((a, l) => a + (Number(l.qty) || 0), 0), free = held - (ctx.reserved?.[LATE.etf] || 0);
  if (free < 1) { lines.push(held ? `* ${held} ${LATE.etf} already has an open sell order.` : `* No ${LATE.etf} held: nothing to sell.`); return out(lines, true); }
  const e = await market.quote(LATE.etf).catch(() => null);
  if (!e?.last_price) { lines.push(`* Could not quote ${LATE.etf}; the 11:30 AM close-out check will sell it tomorrow if needed.`); return out(lines, true); }
  const bid = e.bid > 0 ? e.bid : e.last_price;
  const limit = r2(Math.max(bid - 0.02, e.last_price * 0.995));
  const r = await execTool(ctx, 'place_equity_order', { symbol: LATE.etf, side: 'sell', type: 'limit', quantity: free, limit_price: limit });
  lines.push(r.rejected || r.isError ? `* Sell failed: ${r.reason || r.result}` : `* Sold ${free} ${LATE.etf} @ limit $${limit}.`);
  return out(lines, false);
}

// ---------- Weak-close rule (mechanical, no AI) ----------
// Trading days the bot has held its current TQQQ (counted from the oldest open lot's buy date).
function weakDaysHeld(lots, today) {
  const first = lots.map(l => l.date).filter(Boolean).sort()[0];
  if (!first) return 0;
  let n = 0, d = first;
  while (d < today && n < 30) { d = market.nextTradingDay(d) || today; n++; }
  return n;
}
async function runWeak(ctx) {
  const out = (lines, noTrade) => `${lines.join('\n')}\n\n\`\`\`stats\n${JSON.stringify({ no_trade: !!noTrade })}\n\`\`\``;
  const lines = ['## 🌙 Weak-Close Check (3:50)'];
  const lots = ctx.holdings[WEAK.etf] || [];
  const held = lots.reduce((a, l) => a + (Number(l.qty) || 0), 0), free = held - (ctx.reserved?.[WEAK.etf] || 0);
  const days = held ? weakDaysHeld(lots, ctx.date) : 0;
  // Today's QQQ range and where it sits in it (0 = at the low, 1 = at the high).
  const q = await market.quote(WEAK.index).catch(() => null);
  const s = await sessionVwap(ctx, WEAK.index);
  let ibs = null;
  if (q?.last_price && s.ok) { const hi = Math.max(s.hi, q.last_price), lo = Math.min(s.lo, q.last_price); if (hi > lo) ibs = (q.last_price - lo) / (hi - lo); }
  const weak = ibs != null && ibs < WEAK.ibs;
  const where = ibs == null ? `could not read ${WEAK.index}'s range` : `${WEAK.index} is ${Math.round(ibs * 100)}% of the way up today's range`;
  const sell = async (why) => {
    if (free < 1) { lines.push(`* ${why}, but all ${held} ${WEAK.etf} already have an open sell order.`); return out(lines, true); }
    const e = await market.quote(WEAK.etf).catch(() => null);
    if (!e?.last_price) { lines.push(`* ${why}, but could not quote ${WEAK.etf}; tomorrow's 3:50 check will sell it.`); return out(lines, true); }
    const limit = r2(Math.max((e.bid > 0 ? e.bid : e.last_price) - 0.02, e.last_price * 0.995));
    const r = await execTool(ctx, 'place_equity_order', { symbol: WEAK.etf, side: 'sell', type: 'limit', quantity: free, limit_price: limit });
    lines.push(r.rejected || r.isError ? `* ${why}; the sell failed: ${r.reason || r.result}` : `* ${why}: sold ${free} ${WEAK.etf} @ limit $${limit}.`);
    return out(lines, !!(r.rejected || r.isError));
  };
  if (held > 0) {
    if (days >= WEAK.maxDays) return sell(`Held ${days} trading days (the limit is ${WEAK.maxDays})`);
    if (weak) { lines.push(`* ${where}: closing weak again, so holding ${held} ${WEAK.etf} another day (day ${days + 1} of ${WEAK.maxDays} at most).`); return out(lines, true); }
    return sell(ibs == null ? `Holding ${held} ${WEAK.etf} and ${where}` : `${where}: no longer weak`);
  }
  if (!weak) { lines.push(`NO TRADE: ${where}; the rule needs the bottom ${Math.round(WEAK.ibs * 100)}%.`); return out(lines, true); }
  // A forced sell today must not be followed by a buy on the same check (the backtest waits for a new weak close).
  if (store.readJSON('orders.json', []).some(o => o.mode === 'live' && o.date === ctx.date && o.phase === 'W1' && o.side === 'sell' && o.status === 'sent')) { lines.push('NO TRADE: TQQQ was sold today at the hold limit; waiting for a new weak close.'); return out(lines, true); }
  const e = await market.quote(WEAK.etf).catch(() => null);
  if (!e?.last_price) { lines.push(`NO TRADE: ${where}, but could not quote ${WEAK.etf}.`); return out(lines, true); }
  const ask = e.ask > 0 ? e.ask : e.last_price;
  const limit = r2(Math.min(ask + 0.05, Math.max(e.last_price, e.bid || 0) * 1.005));
  const budget = (ctx.buyBudget || 0) * WEAK.share, qty = Math.floor(budget / limit);
  if (qty < 1) { lines.push(`NO TRADE: ${where} (weak), but $${budget.toFixed(2)} is not enough for one ${WEAK.etf} share at $${limit}.`); return out(lines, true); }
  const r = await execTool(ctx, 'place_equity_order', { symbol: WEAK.etf, side: 'buy', type: 'limit', quantity: qty, limit_price: limit });
  if (r.rejected || r.isError) { lines.push(`${where} (weak), but the buy failed: ${r.reason || r.result}`); return out(lines, true); }
  lines.push(`* ${where} (weak close): bought ${qty} ${WEAK.etf} @ limit $${limit} (about ${Math.round(WEAK.share * 100)}% of buying power).`, `* Sells at a 3:50 check once ${WEAK.index} stops closing weak, ${WEAK.maxDays} trading days at most.`);
  return out(lines, false);
}

// ---------- Weak-close stocks rule (W2, mechanical, no AI) ----------
// Universe: the 50 most-traded stocks (20-day average dollar volume, prior close $2-$250), refreshed each morning
// from Alpaca daily bars for the lab's stock list; W2 then looks only at the ones priced $60 or less.
const UNIV_FILE = 'w2-universe.json';
let univBusy = null, univTried = 0;
async function refreshStockUniverse(date, { force = false } = {}) {
  const u = store.readJSON(UNIV_FILE, null);
  if (u && u.date === date) return u;
  if (univBusy) return univBusy;
  if (!force && Date.now() - univTried < 10 * 60000) return null; // a failed refresh retries every 10 minutes
  univTried = Date.now();
  univBusy = (async () => {
    const C = require('./lab/common');
    let syms = store.readJSON('w2-symbols.json', null);
    if (!syms) { syms = Object.keys(C.readGz(C.metaFile()).daily).filter(s => !C.ETFS.includes(s)); store.writeJSON('w2-symbols.json', syms); }
    const bars = {};
    for (let i = 0; i < syms.length; i += 200) Object.assign(bars, await C.bars(syms.slice(i, i + 200), '1Day', ledger.addDays(date, -45), ledger.addDays(date, -1), C.keys()));
    const list = [];
    for (const [s, b] of Object.entries(bars)) {
      const x = (b || []).filter(z => z.t.slice(0, 10) < date).slice(-20);
      if (x.length < 10) continue;
      const pc = x.at(-1).c; if (!(pc >= 2 && pc <= 250)) continue;
      const adv = x.reduce((a, z) => a + z.c * z.v, 0) / x.length; if (adv < 20e6) continue;
      list.push({ s, pc, adv });
    }
    list.sort((a, b) => b.adv - a.adv);
    const top = list.slice(0, STOCKW.top);
    const out = { date, at: new Date().toISOString(), top: top.map(x => x.s), candidates: top.filter(x => x.pc <= STOCKW.maxPx).map(x => ({ s: x.s, pc: x.pc })) };
    if (top.length >= 20) store.writeJSON(UNIV_FILE, out);
    return out;
  })().finally(() => { univBusy = null; });
  return univBusy;
}
// Today's high, low and latest price from Robinhood 5-minute bars, for several symbols.
async function intraday(ctx, syms) {
  const out = {};
  const take = (sym, bars) => {
    const b = (bars || []).filter(x => !x.interpolated && Number(x.volume) > 0 && ledger.etDate(x.begins_at) === ctx.date);
    if (b.length < 2) return;
    out[sym] = { hi: Math.max(...b.map(x => +x.high_price)), lo: Math.min(...b.map(x => +x.low_price)), last: +b.at(-1).close_price };
  };
  try {
    const r = await ctx.rhSession.callTool('get_equity_historicals', { symbols: syms, interval: '5minute', start_time: `${ctx.date}T13:00:00Z`, bounds: 'regular' });
    const res = JSON.parse(r.text).data?.results || [];
    res.forEach((x, i) => take(String(x.symbol || syms[i] || '').toUpperCase(), x.bars));
  } catch {}
  for (const s of syms.filter(s => !out[s])) {
    try { const r = await ctx.rhSession.callTool('get_equity_historicals', { symbols: [s], interval: '5minute', start_time: `${ctx.date}T13:00:00Z`, bounds: 'regular' }); take(s, JSON.parse(r.text).data?.results?.[0]?.bars); } catch {}
  }
  return out;
}
async function runWeakStocks(ctx) {
  const out = (lines, noTrade) => `${lines.join('\n')}\n\n\`\`\`stats\n${JSON.stringify({ no_trade: !!noTrade })}\n\`\`\``;
  const lines = ['## 🏙️ Weak-Close Stocks (3:52)'];
  const own = Object.entries(ctx.holdings).map(([s, lots]) => ({ s, lots: lots.filter(l => l.phase === 'W2') })).filter(x => x.lots.length);
  // 1) Today's picks among the most-traded stocks priced $60 or less.
  let u = null;
  try { u = await refreshStockUniverse(ctx.date, { force: true }); } catch (e) { lines.push(`* Could not load the stock list (${e.message}).`); }
  const picks = [];
  let scanned = 0;
  if (u?.candidates?.length) {
    const bars = await intraday(ctx, u.candidates.map(c => c.s));
    for (const c of u.candidates) {
      const b = bars[c.s]; if (!b || !(b.hi > b.lo)) continue;
      scanned++;
      const ibs = (b.last - b.lo) / (b.hi - b.lo), r = b.last / c.pc - 1;
      if (ibs < STOCKW.ibsMax && r <= STOCKW.dn) picks.push({ s: c.s, ibs, r, last: b.last });
    }
    picks.sort((a, b) => a.ibs - b.ibs);
  }
  const top = picks.slice(0, STOCKW.picks), keep = new Set();
  // 2) Sell yesterday's positions, unless one is today's pick again (then hold it, 3 trading days at most).
  let sold = 0;
  for (const h of own) {
    const qty = h.lots.reduce((a, l) => a + (Number(l.qty) || 0), 0), free = Math.min(qty, qty - (ctx.reserved?.[h.s] || 0));
    const days = weakDaysHeld(h.lots, ctx.date);
    if (top.some(p => p.s === h.s) && days < STOCKW.maxDays) { keep.add(h.s); lines.push(`* ${h.s} closed weak again: holding ${qty} another day (day ${days + 1} of ${STOCKW.maxDays} at most).`); continue; }
    if (free < 1) { lines.push(`* ${h.s}: all ${qty} shares already have an open sell order.`); continue; }
    const e = await market.quote(h.s).catch(() => null);
    if (!e?.last_price) { lines.push(`* ${h.s}: could not get a quote; tomorrow's 3:52 check will sell it.`); continue; }
    const limit = r2(Math.max((e.bid > 0 ? e.bid : e.last_price) - 0.02, e.last_price * 0.995));
    const r = await execTool(ctx, 'place_equity_order', { symbol: h.s, side: 'sell', type: 'limit', quantity: free, limit_price: limit });
    if (r.rejected || r.isError) lines.push(`* ${h.s}: the sell failed: ${r.reason || r.result}`);
    else { sold++; lines.push(`* Sold ${free} ${h.s} @ limit $${limit} (bought ${days} trading day${days === 1 ? '' : 's'} ago).`); }
  }
  // 3) Buy the new picks (not ones just sold, already held or wash-locked).
  const ownSet = new Set(own.map(h => h.s));
  const want = top.filter(p => !ownSet.has(p.s) && !washLockFor('live', p.s, ctx.date)).slice(0, STOCKW.picks - keep.size);
  if (!want.length) {
    lines.push(picks.length ? `* Weak today: ${picks.map(p => `${p.s} (${Math.round(p.ibs * 100)}% of range, ${(p.r * 100).toFixed(1)}%)`).join(', ')}; nothing new to buy.`
      : `NO TRADE: none of the ${scanned} most-traded stocks priced $${STOCKW.maxPx} or less closed weak (bottom ${Math.round(STOCKW.ibsMax * 100)}% of the day's range and down ${Math.abs(STOCKW.dn * 100)}%+).`);
    return out(lines, sold === 0);
  }
  // Buying power after the sells (they usually fill at once).
  let bp = ctx.buyingPower || 0;
  if (sold) {
    await new Promise(r => setTimeout(r, 3000));
    try { const pf = await ctx.rhSession.callTool('get_portfolio', { account_number: ctx.account }); const v = Number(JSON.parse(pf.text).data?.buying_power?.buying_power); if (v >= 0) bp = v; } catch {}
  }
  let budget = Math.max(0, bp * 0.98 - (Number(ctx.cfg?.reserveCash) || 0)) * STOCKW.share;
  const per = budget / STOCKW.picks; // one slot per pick, so a kept position doesn't double the next one
  ctx.w2Allowed = new Set(want.map(p => p.s));
  let bought = 0;
  for (const p of want) {
    const e = await market.quote(p.s).catch(() => null);
    if (!e?.last_price) { lines.push(`* ${p.s}: weak close, but no quote; skipped.`); continue; }
    const ask = e.ask > 0 ? e.ask : e.last_price;
    const limit = r2(Math.min(ask + 0.05, Math.max(e.last_price, e.bid || 0) * 1.005));
    let qty = Math.floor(per / limit);
    if (qty < 1 && budget >= limit) qty = 1;
    if (qty < 1) { lines.push(`* ${p.s}: weak close, but $${budget.toFixed(2)} is not enough for one share at $${limit}.`); continue; }
    const r = await execTool(ctx, 'place_equity_order', { symbol: p.s, side: 'buy', type: 'limit', quantity: qty, limit_price: limit });
    if (r.rejected || r.isError) { lines.push(`* ${p.s}: the buy failed: ${r.reason || r.result}`); continue; }
    budget -= qty * limit; bought++;
    lines.push(`* Bought ${qty} ${p.s} @ limit $${limit}: down ${Math.abs(p.r * 100).toFixed(1)}% and ${Math.round(p.ibs * 100)}% of the way up today's range.`);
  }
  if (bought) lines.push(`* Sells at tomorrow's 3:52 check (held longer only if it closes weak again, ${STOCKW.maxDays} trading days at most).`);
  return out(lines, !bought && !sold);
}

// ---------- Run a phase ----------
async function runPhase(phaseId, { trigger = 'schedule', test = false } = {}) {
  const phase = PHASE_BY_ID[phaseId];
  if (!phase) throw new Error('Unknown phase');
  const release = store.acquireLock('run');
  if (!release) return { started: false, reason: 'Another phase is already running.' };

  const cfg = getConfig();
  // Test runs always use the paper broker and never touch the day's schedule.
  if (test) { cfg.mode = 'paper'; trigger = 'test'; }
  // The afternoon strategy always runs on its own simulated account, in any mode.
  if (phase.shadow) cfg.mode = 'shadow';
  else if (phase.paperOnly && cfg.mode === 'live') cfg.mode = 'paper';
  const setPhase = test ? () => {} : setPhaseReal;
  const now = market.etNow();
  const id = `${now.date}-${phaseId}-${Date.now().toString(36)}`;
  const run = { id, date: now.date, phase: phaseId, phaseName: phase.name, mode: cfg.mode, trigger, model: cfg.model, startedAt: new Date().toISOString(), status: 'running', toolLog: [] };
  setPhase(now.date, phaseId, { status: 'running', at: run.startedAt, runId: id, trigger });
  store.update('runs.json', [], l => { l.push({ id, date: now.date, phase: phaseId, phaseName: phase.name, mode: cfg.mode, trigger, startedAt: run.startedAt, status: 'running' }); return l.slice(-300); });

  const ctx = {
    runId: id, cfg, mode: cfg.mode, phase: phaseId, date: now.date, toolLog: run.toolLog, ordersThisRun: 0,
    holdings: isPaper(cfg.mode) ? botHoldings(cfg.mode) : withoutRule(botHoldings(cfg.mode), phaseId), reserved: {}, todayBuys: buysToday(cfg.mode, now.date), rhTools: new Set(), rhSession: null,
    boughtThisRun: new Set(), hedgeSpent: 0, declared: phaseId === 'P1' ? {} : undefined,
  };
  const locks = washLocks(cfg.mode, now.date);
  ctx.washText = locks.length ? locks.map(l => `${washFamily(l.symbol).join('/')} until ${l.until}`).join('; ') : 'none';
  ctx.deadline = Date.now() + (TIME_BUDGET_MIN[phaseId] || 6) * 60000;
  let lastSave = 0;
  ctx.saveProgress = () => { if (Date.now() - lastSave > 5000) { lastSave = Date.now(); try { store.saveRun(run); } catch {} } };
  let rhStatus = 'not connected';
  // The host stops the app after 5 idle minutes; ping ourselves so a long run is not cut off.
  const selfUrl = (store.readJSON('secrets.json', {}).publicUrl || process.env.PUBLIC_URL || 'https://stocks.dldesi6n.com').replace(/\/$/, '');
  const keepAlive = setInterval(() => { fetch(`${selfUrl}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {}); }, 45000);
  try {
    if (!cfg.geminiKey) throw new Error('Gemini API key is not set (Settings).');
    let decls = [...MARKET_TOOLS];
    if (rh.status().connected) {
      try {
        ctx.rhSession = await rh.connect();
        rhStatus = 'connected';
      } catch (e) {
        rhStatus = `error: ${e.message}`;
        if (cfg.mode === 'live') throw new Error(`Robinhood connection failed: ${e.message}`);
      }
    } else if (cfg.mode === 'live') {
      throw new Error('Live mode needs Robinhood connected. Connect it on the dashboard or switch to Paper.');
    }
    if (ctx.rhSession) {
      market.setQuoteProvider(robinhoodQuoteProvider(ctx.rhSession));
      decls = []; // Yahoo is rate-limited from the server; Robinhood market data replaces it.
      const acc = await ctx.rhSession.callTool('get_accounts', {});
      try { ctx.account = (JSON.parse(acc.text).data?.accounts || []).find(a => a.agentic_allowed)?.account_number || null; } catch {}
      if (cfg.mode === 'live' && !ctx.account) throw new Error('No Robinhood account is open to the bot (agentic account not found).');
      if (cfg.mode === 'live') {
        // Sync with Robinhood's real fills before deciding anything: positions, open sells, wash locks.
        ctx.refreshLedger = async () => {
          try { const l = await ledger.reconcile(ctx.rhSession, ctx.account); ctx.holdings = withoutRule(l.holdings, phaseId); ctx.ruleHeld = w2Held(l.holdings); ctx.reserved = { ...l.reserved }; ctx.ledgerOk = true; }
          catch (e) { ctx.toolLog.push({ at: new Date().toISOString(), tool: '(ledger sync)', args: {}, error: e.message }); }
        };
        await ctx.refreshLedger();
        if (!ctx.ledgerOk) { ctx.holdings = withoutRule(botHoldings('live'), phaseId); ctx.ruleHeld = w2Held(botHoldings('live')); ctx.reserved = ledger.compute().reserved; }
        ctx.todayBuys = buysToday('live', now.date);
        const locks2 = washLocks('live', now.date);
        ctx.washText = locks2.length ? locks2.map(l => `${washFamily(l.symbol).join('/')} until ${l.until}`).join('; ') : 'none';
      }
      if (cfg.mode === 'live' && BUY_PHASES.includes(phaseId)) {
        const pf = await ctx.rhSession.callTool('get_portfolio', { account_number: ctx.account });
        let bp = null; try { bp = Number(JSON.parse(pf.text).data?.buying_power?.buying_power); } catch {}
        if (!(bp >= 0)) throw new Error('Could not read buying power from Robinhood.');
        ctx.buyingPower = bp;
        // Bot capital = buying power + cost of the shares the bot already holds (for the hedge cap).
        ctx.capital = Math.max(0, bp - (Number(cfg.reserveCash) || 0)) + Object.values(ctx.holdings).flat().reduce((a, l) => a + (l.qty || 0) * (l.limit || 0), 0);
        const avail = Math.max(0, bp * 0.98 - (Number(cfg.reserveCash) || 0));
        ctx.buyBudget = phaseId === 'P1' ? avail * P1_MAX_SHARE : avail; // P2B gets whatever is left
      }
      for (const t of ctx.rhSession.tools) {
        const allowed = RH_READ_TOOLS.has(t.name) || (cfg.mode === 'live' && (RH_ORDER_TOOLS.has(t.name) || RH_CANCEL_TOOLS.has(t.name)));
        if (!allowed || (isPaper(cfg.mode) && RH_PRIVATE.has(t.name))) continue;
        ctx.rhTools.add(t.name);
        decls.push({ name: t.name, description: (t.description || '').slice(0, 1500), parametersJsonSchema: sanitizeSchema(t.inputSchema) });
      }
    }
    if (isPaper(cfg.mode)) {
      decls = decls.concat(PAPER_TOOLS);
      if (BUY_PHASES.includes(phaseId)) { try { ctx.capital = (await paperSnapshot(cfg, cfg.mode)).portfolio_value; } catch {} }
    }

    if (phaseId === 'P1') decls.push(DECLARE_TOOL);
    const pullSyms = pullbackSymbols(cfg.mode, now.date, ctx.holdings);
    if (phaseId === 'P3') ctx.sellExclude = pullSyms;
    if (phaseId === 'P2C' || PULLBACK_PHASES.includes(phaseId)) ctx.sellOnly = pullSyms;
    if (phaseId === 'P2D') ctx.p2dMode = p2dMode(cfg.mode, now.date, ctx.holdings) || 'check';
    if (PULLBACK_PHASES.includes(phaseId) || phaseId === 'A1') {
      // The afternoon test uses the morning's candidates from the real (live or paper) 7:40 run.
      const p1 = store.readJSON('runs.json', []).filter(r => r.date === now.date && r.phase === 'P1' && ((phaseId === 'A1' || phase.paperOnly) ? r.mode !== 'shadow' : r.mode === cfg.mode) && (test || r.trigger !== 'test')).at(-1);
      const s = p1 ? store.loadRun(p1.id)?.stats : null;
      ctx.watch = [...new Set([...(s?.watch || []), ...(s?.picks || []).map(k => k?.symbol)].filter(Boolean).map(x => String(x).toUpperCase()))].slice(0, 12);
    }
    const prompts = phase.mechanical ? null : buildPrompts(ctx);
    let text;
    run.modelUsed = cfg.model;
    if (phase.mechanical) {
      if (cfg.mode !== 'live' || !ctx.account) throw new Error('The fixed-rule phases run only in live mode with Robinhood connected.');
      text = phaseId === 'W1' ? await runWeak(ctx) : phaseId === 'W2' ? await runWeakStocks(ctx) : await runLate(ctx, phaseId);
    } else if (PULLBACK_PHASES.includes(phaseId) && !(phaseId === 'P2D' && ctx.p2dMode === 'check') && ctx.buyBudget != null && ctx.buyBudget < 5) {
      text = `## 🔁 Pullback Buys\nNO TRADE: only $${ctx.buyBudget.toFixed(2)} of buying power is left after the 7:40 buys.`;
    } else try {
      text = await aiLoop(ctx, prompts, decls, cfg.model);
    } catch (e) {
      // Fall back to the second model, but only if nothing was traded yet (never repeat orders).
      if (!cfg.fallbackModel || cfg.fallbackModel === cfg.model || ctx.ordersThisRun > 0) throw e;
      run.fallbackReason = e.message;
      run.modelUsed = cfg.fallbackModel;
      ctx.toolLog.push({ at: new Date().toISOString(), tool: '(switch model)', args: { from: cfg.model, to: cfg.fallbackModel, reason: e.message } });
      text = await aiLoop(ctx, prompts, decls, cfg.fallbackModel);
    }
    const { report, stats } = parseStats(text);
    run.report = report;
    run.stats = stats;
    if (isPaper(cfg.mode)) {
      const s = await paperSnapshot(cfg, cfg.mode);
      run.stats = { ...(stats || {}), portfolio_value: s.portfolio_value, buying_power: s.buying_power, positions: s.positions, realized_pnl: +s.p.realized.toFixed(2) };
    }
    run.status = 'done';
    run.noTrade = /NO TRADE/i.test(report) || run.stats?.no_trade === true;
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
  } finally {
    if (ctx.refreshLedger && ctx.ordersThisRun > 0) await ctx.refreshLedger(); // record fills from this run
    market.setQuoteProvider(null);
    run.finishedAt = new Date().toISOString();
    run.robinhood = rhStatus;
    run.orders = store.readJSON('orders.json', []).filter(o => o.runId === id);
    store.saveRun(run);
    store.update('runs.json', [], l => {
      const r = l.find(x => x.id === id);
      if (r) Object.assign(r, { status: run.status, finishedAt: run.finishedAt, error: run.error, noTrade: run.noTrade, orders: ctx.ordersThisRun, model: run.modelUsed, fellBack: !!run.fallbackReason });
      return l;
    });
    // Live account value comes straight from Robinhood (Dec 9: the AI's own number was stale); paper from the simulator.
    if (cfg.mode === 'live' && !test) refreshAccountValue({ force: true }).catch(() => {});
    else if (run.stats && typeof run.stats.portfolio_value === 'number') {
      store.update('equity.json', [], l => { l.push({ at: run.finishedAt, date: now.date, phase: phaseId, mode: cfg.mode, value: run.stats.portfolio_value, buying_power: run.stats.buying_power ?? null }); return l.slice(-2000); });
    }
    setPhase(now.date, phaseId, { status: run.status, finishedAt: run.finishedAt, error: run.error });
    clearInterval(keepAlive);
    release();
  }
  if (!test && cfg.mode === 'live' && phaseId === 'P1' && run.status === 'done' && ctx.ordersThisRun > 0) {
    try { await sendPicks(id); } catch {}
  }
  return { started: true, id, status: run.status, error: run.error };
}

// ---------- Scheduler ----------
function plan(date, nowMin) {
  const day = getDay(date);
  return PHASES.map(p => {
    const st = day.phases[p.id] || {};
    let due = p.time;
    if (p.after && p.delayMin && day.phases[p.after]?.finishedAt) {
      const f = market.etNow(new Date(day.phases[p.after].finishedAt));
      due = Math.max(p.time, f.minutes + p.delayMin);
    }
    return { ...p, due, status: st.status || (nowMin > p.windowEnd ? 'not run' : 'pending'), runId: st.runId, error: st.error, note: st.note };
  });
}

// The host stops the app after 5 minutes without a request. The 5-minute cron tick landed right on that edge and
// killed runs the app's own 30-second timer had just started (Dec 8: 9:45 and 10:15). Ping ourselves every minute
// from 7:20 AM to 4:10 PM ET on trading days so the app stays up all session.
let awake = null;
function keepAwake(now) {
  const on = market.tradingDayInfo(now.date).trading && now.minutes >= hm(7, 20) && now.minutes < hm(16, 10);
  if (on && !awake) {
    const selfUrl = (store.readJSON('secrets.json', {}).publicUrl || process.env.PUBLIC_URL || 'https://stocks.dldesi6n.com').replace(/\/$/, '');
    awake = setInterval(() => {
      const n = market.etNow();
      if (n.minutes >= hm(16, 10) || n.minutes < hm(7, 20)) { clearInterval(awake); awake = null; return; }
      fetch(`${selfUrl}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {});
    }, 60000);
  } else if (!on && awake) { clearInterval(awake); awake = null; }
}

// Why a phase was missed, so the dashboard says what really happened (Dec 9: W2 was added at 6 PM and got
// reported as "server not awake" for 3:52).
let firstTick = null, lastBusy = null;
function missedWhy(p, now) {
  const span = `${market.fmtMin(p.due)}–${market.fmtMin(p.windowEnd)}`;
  if (lastBusy && lastBusy.date === now.date && lastBusy.m >= p.due && lastBusy.m <= p.windowEnd) return `An earlier phase was still running through its window (${span})`;
  if (firstTick && firstTick.date === now.date && firstTick.m > p.windowEnd) return `The app started after its window (${span}): restarted or newly added`;
  return `Server was not awake between ${market.fmtMin(p.due)} and ${market.fmtMin(p.windowEnd)}`;
}

let ticking = false;
async function tick(source = 'timer') {
  if (ticking) return { action: 'busy' };
  ticking = true;
  try {
    const cfg = getConfig();
    const now = market.etNow();
    if (!cfg.enabled) return { action: 'off' };
    keepAwake(now);
    if (cfg.mode === 'live') refreshAccountValue().catch(() => {});
    if (cfg.mode === 'live' && now.minutes >= hm(7, 20) && market.tradingDayInfo(now.date).trading) refreshStockUniverse(now.date).catch(() => {});
    const td = market.tradingDayInfo(now.date);
    if (!td.trading) return { action: 'idle', reason: td.reason };
    if (cfg.mode === 'live') { if (now.minutes >= DAILY_AT - 10) scheduleDaily(now); else catchUpDaily(now); }
    if (cfg.mode === 'live' && !rh.status().connected) return { action: 'idle', reason: 'Robinhood not connected' };
    clearDeadRunLock();
    if (!firstTick || firstTick.date !== now.date) firstTick = { date: now.date, m: now.minutes };
    if (store.isLocked('run')) { lastBusy = { date: now.date, m: now.minutes }; return { action: 'running' }; }
    const release = store.acquireLock('tick', 2 * 60 * 1000);
    if (!release) return { action: 'busy' };
    try {
      // A phase marked running with no run lock was interrupted (server restart).
      for (const [pid, st] of Object.entries(getDay(now.date).phases)) {
        if (st.status === 'running') setPhase(now.date, pid, { status: 'failed', error: 'Interrupted (server restarted mid-run)', finishedAt: new Date().toISOString() });
      }
      const day = getDay(now.date);
      for (const p of plan(now.date, now.minutes)) {
        let st = day.phases[p.id]?.status;
        // A phase cut off by a server restart gets one retry while its window is open.
        if (st === 'failed' && canRetry(p, day.phases[p.id], now.minutes)) {
          setPhase(now.date, p.id, { status: undefined, error: undefined, retried: true, note: 'Retried after the server restarted mid-run' });
          st = undefined;
        }
        if (st) continue; // already ran / skipped / missed
        if (now.minutes < p.due) return { action: 'waiting', next: p.id, at: market.fmtMin(p.due) };
        if (p.after) {
          const prev = day.phases[p.after]?.status;
          if (prev === 'running') return { action: 'waiting', next: p.id };
          if (!p.soft && (!prev || prev === 'missed' || prev === 'skipped' || prev === 'failed')) {
            if (now.minutes >= p.due) { setPhase(now.date, p.id, { status: 'skipped', note: `${PHASE_BY_ID[p.after].name} did not complete` }); continue; }
          }
        }
        const pm = p.shadow ? 'shadow' : (p.paperOnly && cfg.mode === 'live' ? 'paper' : cfg.mode); // paper tests have their own simulated accounts
        if (p.needsBuys && buysToday(pm, now.date).length === 0) { setPhase(now.date, p.id, { status: 'skipped', note: 'No buys placed today' }); continue; }
        if (p.mechanical && pm !== 'live') { setPhase(now.date, p.id, { status: 'skipped', note: 'Live mode only' }); continue; }
        if (p.needsLate && !buysToday(pm, now.date).some(o => o.phase === 'L1') && !botHoldings(pm)[LATE.etf]) { setPhase(now.date, p.id, { status: 'skipped', note: 'No late-selloff trade today' }); continue; }
        if (p.needsPullbacks && pullbackSymbols(pm, now.date).size === 0) { setPhase(now.date, p.id, { status: 'skipped', note: 'No pullback positions to check' }); continue; }
        if (p.needsWork && !hasOpenWork(pm, now.date)) { setPhase(now.date, p.id, { status: 'skipped', note: 'All flat: nothing left to sell or cancel' }); continue; }
        if (p.id === 'P2D' && !p2dMode(pm, now.date)) { setPhase(now.date, p.id, { status: 'skipped', note: 'The 9:45 trade already closed' }); continue; }
        if (now.minutes > p.windowEnd) { setPhase(now.date, p.id, { status: 'missed', note: missedWhy(p, now) }); continue; }
        // Start it without blocking the caller.
        setPhase(now.date, p.id, { status: 'running', at: new Date().toISOString(), trigger: source });
        runPhase(p.id, { trigger: source })
          .then(r => { if (!r.started) setPhase(now.date, p.id, { status: undefined }); })
          .catch(e => setPhase(now.date, p.id, { status: 'failed', error: e.message }));
        return { action: 'started', phase: p.id };
      }
      return { action: 'done-for-today' };
    } finally { release(); }
  } finally { ticking = false; }
}

// ---------- Dashboard data ----------
function summary() {
  const cfg = getConfig();
  const now = market.etNow();
  const td = market.tradingDayInfo(now.date);
  const runs = store.readJSON('runs.json', []).slice(-40).reverse();
  const orders = store.readJSON('orders.json', []).filter(o => o.mode === cfg.mode).slice(-60).reverse();
  const equity = store.readJSON('equity.json', []).filter(e => e.mode === cfg.mode);
  const allOrders = store.readJSON('orders.json', []).filter(o => o.mode === cfg.mode && ['sent', 'simulated'].includes(o.status) && !o.manual);

  // Realized P&L: live from Robinhood's fill prices (FIFO), paper from simulated fills.
  let realized = null, wins = 0, losses = 0;
  const led = cfg.mode === 'live' ? ledger.compute() : null;
  if (led) {
    const by = {};
    for (const t of led.trades) by[`${t.date}:${t.symbol}`] = (by[`${t.date}:${t.symbol}`] || 0) + t.pnl;
    realized = +led.trades.reduce((a, t) => a + t.pnl, 0).toFixed(2);
    for (const v of Object.values(by)) { if (v >= 0) wins++; else losses++; }
  }
  if (cfg.mode === 'paper') {
    const p = store.readJSON('paper.json', null);
    if (p) {
      realized = +p.realized.toFixed(2);
      const bySym = {};
      for (const f of p.fills) {
        const k = `${f.date}:${f.symbol}`;
        (bySym[k] ||= { buy: 0, bq: 0, sell: 0, sq: 0 });
        if (f.side === 'buy') { bySym[k].buy += f.qty * f.fillPrice; bySym[k].bq += f.qty; } else { bySym[k].sell += f.qty * f.fillPrice; bySym[k].sq += f.qty; }
      }
      for (const v of Object.values(bySym)) if (v.sq && v.bq) { const pnl = v.sell - (v.buy / v.bq) * v.sq; if (pnl >= 0) wins++; else losses++; }
    }
  }
  const tradingDays = new Set(store.readJSON('runs.json', []).filter(r => r.mode === cfg.mode && r.status === 'done').map(r => r.date)).size;
  const first = equity[0]?.value, last = equity.at(-1)?.value;
  const nextDay = td.trading && now.minutes < hm(11, 30) ? now.date : market.nextTradingDay(now.date);

  return {
    now: { ...now, trading: td.trading, reason: td.reason, nextTradingDay: nextDay },
    config: { enabled: cfg.enabled, mode: cfg.mode, model: cfg.model, fallbackModel: cfg.fallbackModel, reserveCash: cfg.reserveCash, washMinLoss: washMin(cfg), hasGeminiKey: !!cfg.geminiKey, geminiKeyHint: cfg.geminiKey ? `…${cfg.geminiKey.slice(-4)}` : '', hasAlpaca: !!(cfg.alpacaKeyId && cfg.alpacaSecret), alpacaHint: cfg.alpacaKeyId ? `…${String(cfg.alpacaKeyId).slice(-4)}` : '', paperCapital: cfg.paperCapital },
    robinhood: rh.status(),
    running: store.isLocked('run'),
    schedule: plan(now.date, now.minutes).map(p => ({ id: p.id, name: p.name, time: market.fmtMin(p.due), status: td.trading ? p.status : 'no market', runId: p.runId, error: p.error, note: p.note, shadow: !!p.shadow })),
    lastTick: store.readJSON('heartbeat.json', null),
    stats: {
      portfolioValue: last ?? null, startValue: first ?? null,
      changePct: first && last ? +(((last - first) / first) * 100).toFixed(2) : null,
      realized, wins, losses, tradingDays,
      ordersPlaced: allOrders.length,
      buys: allOrders.filter(o => o.side === 'buy').length,
      sells: allOrders.filter(o => o.side === 'sell').length,
      rejected: store.readJSON('orders.json', []).filter(o => o.mode === cfg.mode && o.status === 'rejected').length,
    },
    equity: equity.slice(-200).map(e => ({ at: e.at, value: e.value })),
    runs, orders,
    holdings: led ? led.holdings : botHoldings(cfg.mode),
    reserved: led ? led.reserved : {},
    washLocks: washLocks(cfg.mode, now.date),
    email: { ...mailer.settings(), ...mailer.status() },
  };
}

// ---------- Emails ----------
async function liveSession() {
  const s = await rh.connect();
  const acc = await s.callTool('get_accounts', {});
  const account = (JSON.parse(acc.text).data?.accounts || []).find(a => a.agentic_allowed)?.account_number;
  if (!account) throw new Error('No agentic account found.');
  return { s, account };
}
async function syncLedger() {
  if (!rh.status().connected) return false;
  try { const { s, account } = await liveSession(); await ledger.reconcile(s, account); return true; } catch { return false; }
}
// Account value straight from Robinhood's get_portfolio (total_value), at most every 15 minutes unless forced.
// Catches everything the bot's own trades don't explain (deposits, interest, manual trades).
let acctBusy = false;
async function refreshAccountValue({ force = false } = {}) {
  if (getConfig().mode !== 'live' || !rh.status().connected || acctBusy) return null;
  const last = store.readJSON('equity.json', []).filter(e => e.mode === 'live').at(-1);
  if (!force && last && Date.now() - Date.parse(last.at) < 15 * 60000) return last.value;
  acctBusy = true;
  try {
    const { s, account } = await liveSession();
    const d = JSON.parse((await s.callTool('get_portfolio', { account_number: account })).text).data || {};
    const v = Number(d.total_value), bp = Number(d.buying_power?.buying_power);
    if (!(v >= 0)) return null;
    store.update('equity.json', [], l => { l.push({ at: new Date().toISOString(), date: market.etNow().date, phase: 'sync', mode: 'live', value: +v.toFixed(2), buying_power: bp >= 0 ? +bp.toFixed(2) : null, source: 'robinhood' }); return l.slice(-2000); });
    return v;
  } catch { return null; } finally { acctBusy = false; }
}
const mondayOf = (date) => ledger.addDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));

// ---------- Paper tests in the 4 PM recap (added Dec 10, 2026) ----------
// Each paper test trades a simulated account. The recap shows today's simulated trades and the running total
// since the test started, so the results can be judged without opening the dashboard.
const PAPER_TESTS = [
  { mode: 'paper', name: '9:45 pullback buys + hedge', phases: ['P2B', 'P2D', 'P2C', 'P3B'], buyPhases: ['P2B', 'P2D'], since: '2026-12-08',
    note: 'Moved to paper on Dec 8 after the 2-year backtest showed it losing money.' },
  { mode: 'shadow', name: 'Afternoon power hour (2:30 buy, 3:40 sell-all)', phases: ['A1', 'A2', 'A3'], buyPhases: ['A1'], since: '2026-12-04',
    review: { trades: 15, by: '2027-01-08' } },
];
function paperTestsData(date) {
  const now = market.etNow();
  const allRuns = store.readJSON('runs.json', []);
  const testRunIds = new Set(allRuns.filter(r => r.trigger === 'test').map(r => r.id));
  const orders = store.readJSON('orders.json', []);
  const testOrderIds = new Set(orders.filter(o => testRunIds.has(o.runId)).map(o => o.id));
  const out = [];
  for (const t of PAPER_TESTS) {
    if (date < t.since) continue;
    const acct = store.readJSON(paperFile(t.mode), null);
    const fills = (acct?.fills || [])
      .filter(f => !testOrderIds.has(f.id) && t.phases.includes(f.phase) && f.date >= t.since && f.date <= date)
      .sort((a, b) => String(a.filledAt).localeCompare(String(b.filledAt)));
    // Average-cost P&L, booked on the sell's date.
    const pos = {}, closed = [];
    for (const f of fills) {
      const px = Number(f.fillPrice ?? f.limit), q = Number(f.qty) || 0;
      const ps = (pos[f.symbol] ||= { qty: 0, avg: 0, buyAt: null });
      if (f.side === 'buy') { ps.avg = (ps.avg * ps.qty + px * q) / (ps.qty + q || 1); ps.qty += q; ps.buyAt ||= f.filledAt; }
      else {
        const sq = Math.min(q, ps.qty);
        if (sq > 0) closed.push({ date: f.date, symbol: f.symbol, qty: sq, buy: ps.avg, sell: px, pnl: sq * (px - ps.avg), buyAt: ps.buyAt, sellAt: f.filledAt });
        ps.qty -= sq; if (ps.qty <= 0) delete pos[f.symbol];
      }
    }
    const group = (list) => {
      const by = {};
      for (const c of list) {
        const g = (by[`${c.date}:${c.symbol}`] ||= { date: c.date, symbol: c.symbol, qty: 0, cost: 0, proceeds: 0, pnl: 0, buyAt: c.buyAt, sellAt: c.sellAt });
        g.qty += c.qty; g.cost += c.buy * c.qty; g.proceeds += c.sell * c.qty; g.pnl += c.pnl;
        if (c.sellAt && (!g.sellAt || c.sellAt > g.sellAt)) g.sellAt = c.sellAt;
      }
      return Object.values(by).map(g => ({ date: g.date, symbol: g.symbol, qty: g.qty, buyAvg: g.cost / g.qty, sellAvg: g.proceeds / g.qty, pnl: +g.pnl.toFixed(2), pct: g.cost ? (g.pnl / g.cost) * 100 : null, buyAt: g.buyAt, sellAt: g.sellAt }));
    };
    const all = group(closed), today = all.filter(x => x.date === date);
    const open = Object.entries(pos).map(([symbol, p]) => ({ symbol, qty: p.qty, avg: p.avg }));

    // What happened today: the buy phase's status from the day plan (or from the run log for older dates).
    const runs = allRuns.filter(r => r.mode === t.mode && r.trigger !== 'test' && r.date === date && t.buyPhases.includes(r.phase));
    let status;
    const isToday = date === now.date;
    if (isToday || store.readJSON('day.json', {}).date === date) {
      const pl = plan(date, isToday ? now.minutes : 24 * 60).filter(p => t.buyPhases.includes(p.id));
      const ran = pl.find(p => p.status === 'done');
      status = ran ? 'done' : (pl[0]?.status || 'not run');
      if (!ran && pl[0]?.note) status += ` (${pl[0].note})`;
      if (!ran && pl[0]?.error) status += ` (${pl[0].error})`;
    } else status = runs.some(r => r.status === 'done') ? 'done' : (runs.at(-1)?.status || 'not run');
    const placed = orders.filter(o => o.mode === t.mode && o.date === date && o.side === 'buy' && o.status === 'simulated' && t.buyPhases.includes(o.phase) && !testRunIds.has(o.runId)).length;
    let summary;
    if (today.length) summary = null;
    else if (status === 'done') summary = placed ? `Placed ${placed} simulated buy order${placed === 1 ? '' : 's'}, but none filled.` : 'Ran normally; Gemini found no setup worth buying.';
    else summary = `Did not run today: ${status}.`;

    const wins = all.filter(x => x.pnl >= 0).length;
    const total = +all.reduce((a, x) => a + x.pnl, 0).toFixed(2);
    const days = new Set(allRuns.filter(r => r.mode === t.mode && r.trigger !== 'test' && r.date >= t.since && r.date <= date && t.buyPhases.includes(r.phase) && r.status === 'done').map(r => r.date)).size;
    out.push({
      name: t.name, note: t.note || '', since: t.since, today, summary, open,
      dayPnl: +today.reduce((a, x) => a + x.pnl, 0).toFixed(2),
      totals: { trades: all.length, wins, losses: all.length - wins, pnl: total, daysRun: days, avgPct: all.length ? all.reduce((a, x) => a + (x.pct || 0), 0) / all.length : null },
      review: t.review || null,
    });
  }
  return out;
}

function dailyData(date) {
  const now = market.etNow();
  const orders = store.readJSON('orders.json', []);
  const led = ledger.compute(orders);
  const runs = store.readJSON('runs.json', []).filter(r => r.mode === 'live' && r.trigger !== 'test' && r.date === date);
  const p1 = runs.filter(r => r.phase === 'P1').at(-1);
  const why = {};
  for (const r of runs.filter(x => BUY_PHASES.includes(x.phase))) {
    for (const k of store.loadRun(r.id)?.stats?.picks || []) if (k?.symbol && k.why) why[String(k.symbol).toUpperCase()] ||= `${/^[AB]$/i.test(k.grade || '') ? `${String(k.grade).toUpperCase()}-grade · ` : ''}${PULLBACK_PHASES.includes(r.phase) ? `${r.phase === 'P2D' ? '10:00' : '9:45'} ${INVERSE_ETFS.includes(String(k.symbol).toUpperCase()) ? 'hedge' : 'pullback'} · ` : ''}${k.why}`;
  }

  if (!why[LATE.etf]) { const r = lateData(date).reason; if (r) why[LATE.etf] = `2:30 late-selloff rule · ${r}`; }
  why[WEAK.etf] ||= '3:50 weak-close rule · bought after QQQ closed near its low, sold at a later 3:50 check';
  for (const t of led.trades.filter(t => t.date === date && t.phase === 'W2')) why[t.symbol] ||= '3:52 weak-close stocks rule · bought after it closed near its low, sold at a later 3:52 check';
  for (const t of led.trades.filter(t => t.date === date && t.phase === 'MANUAL')) why[t.symbol] = 'Bought by the bot, sold early by you in the Robinhood app (P&L uses your fill price)';
  const by = {};
  for (const t of led.trades.filter(t => t.date === date)) {
    const g = (by[t.symbol] ||= { symbol: t.symbol, qty: 0, cost: 0, proceeds: 0, pnl: 0, buyAt: t.buyAt, sellAt: t.sellAt });
    g.qty += t.qty; g.cost += t.buyAvg * t.qty; g.proceeds += t.sellAvg * t.qty; g.pnl += t.pnl;
    if (t.sellAt && (!g.sellAt || t.sellAt > g.sellAt)) g.sellAt = t.sellAt;
  }
  const trades = Object.values(by).map(g => ({ symbol: g.symbol, qty: g.qty, buyAvg: g.cost / g.qty, sellAvg: g.proceeds / g.qty, pnl: +g.pnl.toFixed(2), pct: (g.pnl / g.cost) * 100, buyAt: g.buyAt, sellAt: g.sellAt, why: why[g.symbol] }));
  const dayPnl = +trades.reduce((a, t) => a + t.pnl, 0).toFixed(2);
  const traded = trades.reduce((a, t) => a + t.buyAvg * t.qty, 0);
  const mon = mondayOf(date);
  const week = led.trades.filter(t => t.date >= mon && t.date <= date);
  const firstLive = orders.filter(o => o.mode === 'live' && o.status === 'sent').map(o => o.date).sort()[0] || null;
  const eq = store.readJSON('equity.json', []).filter(e => e.mode === 'live' && e.date === date).at(-1);

  const isToday = date === now.date;
  // day.json still holds yesterday until the first phase of the new day (used by the morning catch-up recap).
  const schedule = (isToday || store.readJSON('day.json', {}).date === date)
    ? plan(date, isToday ? now.minutes : 24 * 60).filter(p => !p.shadow).map(p => ({ name: p.name, time: market.fmtMin(p.due), status: p.status, note: p.error || p.note || '' }))
    : PHASES.filter(p => !p.shadow).map(p => { const r = runs.filter(x => x.phase === p.id).at(-1); return { name: p.name, time: market.fmtMin(p.time), status: r?.status || 'not run', note: r?.error || '' }; });

  const issues = [];
  for (const p of schedule) {
    if (['failed', 'missed', 'not run', 'pending', 'running'].includes(p.status) || (p.status === 'skipped' && !/No buys placed|No 9:45 positions|No pullback positions|nothing left to sell|already closed|No late-selloff trade|Live mode only/i.test(p.note))) issues.push(`${p.name}: ${p.status}${p.note ? ` (${p.note})` : ''}`);
  }
  const overnight = [];
  for (const [sym, all] of Object.entries(led.holdings)) {
    const w2 = all.filter(l => l.phase === 'W2'), lots = all.filter(l => l.phase !== 'W2');
    if (w2.length) {
      const q = w2.reduce((a, l) => a + l.qty, 0), dd = weakDaysHeld(w2, date);
      if (dd >= STOCKW.maxDays) issues.push(`${sym} (weak-close stocks rule) has been held ${dd} trading days; the 3:52 check should have sold it. Check Robinhood.`);
      else overnight.push({ symbol: sym, qty: q, day: dd + 1, rule: 'weak-close stocks rule', when: '3:52' });
    }
    if (!lots.length) continue;
    const q = lots.reduce((a, l) => a + l.qty, 0);
    if (sym === WEAK.etf) { const dd = weakDaysHeld(lots, date); if (dd >= WEAK.maxDays) issues.push(`${WEAK.etf} has been held ${dd} trading days; the 3:50 check should have sold it. Check Robinhood.`); else overnight.push({ symbol: sym, qty: q, day: dd + 1, rule: 'weak-close TQQQ rule', when: '3:50' }); continue; }
    issues.push(`Still holding ${q} ${sym} share(s) the bot bought. Check Robinhood.`);
  }
  for (const [sym, q] of Object.entries(led.reserved)) if (q > 0) issues.push(`A bot sell order for ${q} ${sym} share(s) is still open.`);
  const dayOrders = orders.filter(o => o.mode === 'live' && o.date === date);
  for (const o of dayOrders) {
    if (o.status === 'error') issues.push(`Robinhood refused a ${o.side} order for ${o.symbol}: ${String(o.reason || '').slice(0, 120)}`);
    if (o.status === 'sent' && o.side === 'buy' && o.rhState && !ledger.OPEN_STATES.has(o.rhState) && !(o.filledQty > 0)) issues.push(`The ${o.symbol} buy never filled (${o.rhState}).`);
  }
  const unsynced = dayOrders.filter(o => o.status === 'sent' && !o.rhState).length;
  if (unsynced) issues.push(`Couldn't confirm ${unsynced} order(s) with Robinhood, so their fills aren't counted.`);

  return {
    date, mode: 'live', trades, dayPnl, traded, dayPct: traded ? (dayPnl / traded) * 100 : null,
    weekPnl: +week.reduce((a, t) => a + t.pnl, 0).toFixed(2), weekTrades: new Set(week.map(t => `${t.date}:${t.symbol}`)).size,
    allPnl: +led.trades.reduce((a, t) => a + t.pnl, 0).toFixed(2), since: firstLive,
    accountValue: eq?.value ?? null, buyingPower: eq?.buying_power ?? null,
    schedule, issues, overnight, washNew: washLocks('live', date).filter(l => l.soldOn === date),
    noTradeReason: p1?.noTrade ? 'No trades today: nothing passed the bot\'s entry rules at 7:40 AM.' : null,
    paperTests: (() => { try { return paperTestsData(date); } catch { return []; } })(),
  };
}

function picksData(run) {
  const orders = store.readJSON('orders.json', []).filter(o => o.runId === run.id && o.side === 'buy' && o.status === 'sent');
  const meta = {};
  for (const k of run.stats?.picks || []) if (k?.symbol) meta[String(k.symbol).toUpperCase()] = k;
  const by = {};
  for (const o of orders) {
    const m = meta[o.symbol] || {};
    const filled = o.filledQty > 0;
    by[o.symbol] ||= { symbol: o.symbol, entry: filled ? o.avgPrice : o.limit, filled, target: Number(m.target) > 0 ? Number(m.target) : null, why: m.why ? String(m.why).slice(0, 200) : '' };
  }
  const first = orders.map(o => o.at || o.placedAt).filter(Boolean).sort()[0];
  const time = first ? `${new Date(first).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET` : (orders[0]?.time || '');
  return { date: run.date, time, picks: Object.values(by), sentiment: run.stats?.market ? String(run.stats.market).slice(0, 240) : '' };
}

async function sendPicks(runId, { test = false } = {}) {
  const em = mailer.settings();
  if (!test && !em.picksOn) return { skipped: 'Picks email is off.' };
  const run = store.loadRun(runId);
  if (!run) return { skipped: 'Run not found.' };
  const data = picksData(run);
  if (!data.picks.length) return { skipped: 'No buy orders in that run.' };
  if (!test && !mailer.claim(`picks:${run.date}`)) return { skipped: 'Already sent today.' };
  const m = mailer.picksEmail(data, { test });
  return mailer.enqueue({ kind: test ? 'picks-test' : 'picks', to: [em.owner], bcc: test ? [] : em.friends.filter(f => f !== em.owner), ...m });
}

// The daily recap goes out once, at 4:00 PM ET, after the late-selloff sell (it covers the whole day).
const DAILY_AT = hm(16, 0);
let dailyTimer = null;
function scheduleDaily(now) {
  if (dailyTimer) return;
  const run = async () => {
    // Wait for a running phase (the 3:55 sell) to finish, up to 10 minutes.
    for (let i = 0; i < 20 && store.isLocked('run'); i++) await new Promise(r => setTimeout(r, 30000));
    await maybeDaily(market.etNow(), { force: true });
  };
  const wait = Math.max(0, (DAILY_AT - now.minutes) * 60000 - (new Date().getSeconds() * 1000) + 30000);
  // The host stops the app after 5 idle minutes; ping ourselves until the email is queued.
  const selfUrl = (store.readJSON('secrets.json', {}).publicUrl || process.env.PUBLIC_URL || 'https://stocks.dldesi6n.com').replace(/\/$/, '');
  const keepAlive = setInterval(() => { fetch(`${selfUrl}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {}); }, 45000);
  dailyTimer = setTimeout(() => { run().catch(() => {}).finally(() => { clearInterval(keepAlive); dailyTimer = null; }); }, wait);
}
// If yesterday's 4 PM recap never went out (server asleep), send it with the next morning's first tick.
function catchUpDaily(now) {
  let d = now.date;
  for (let i = 0; i < 7; i++) { d = addDays(d, -1); if (market.tradingDayInfo(d).trading) break; }
  const ran = store.readJSON('runs.json', []).some(r => r.date === d && r.mode === 'live' && r.trigger !== 'test');
  if (!ran || store.readJSON('mail.json', { keys: {} }).keys?.[`daily:${d}`]) return;
  maybeDaily({ date: d }, { force: true }).catch(() => {});
}

let dailyBusy = false;
async function maybeDaily(now, { force = false } = {}) {
  const em = mailer.settings();
  if (!em.dailyOn || dailyBusy || (!force && store.isLocked('run'))) return;
  const key = `daily:${now.date}`;
  if (!mailer.claim(key)) return;
  dailyBusy = true;
  try {
    await syncLedger();
    if (now.date === market.etNow().date) await refreshAccountValue({ force: true });
    const m = mailer.dailyEmail(dailyData(now.date));
    await mailer.enqueue({ kind: 'daily', to: [em.owner], bcc: em.recapFriends ? em.friends.filter(f => f !== em.owner) : [], ...m });
  } catch (e) { mailer.unclaim(key); }
  finally { dailyBusy = false; }
}

// 4 PM note after the late-selloff sell. Goes to Devon only (it shows the account value).
function lateData(date) {
  const led = ledger.compute(store.readJSON('orders.json', []));
  const ts = led.trades.filter(t => t.date === date && t.symbol === LATE.etf);
  let trade = null;
  if (ts.length) {
    const qty = ts.reduce((a, t) => a + t.qty, 0), cost = ts.reduce((a, t) => a + t.buyAvg * t.qty, 0), proceeds = ts.reduce((a, t) => a + t.sellAvg * t.qty, 0);
    const pnl = +ts.reduce((a, t) => a + t.pnl, 0).toFixed(2);
    trade = { qty, buyAvg: cost / qty, sellAvg: proceeds / qty, pnl, pct: (pnl / cost) * 100, buyAt: ts[0].buyAt, sellAt: ts.map(t => t.sellAt).filter(Boolean).sort().at(-1) };
  }
  const held = (led.holdings[LATE.etf] || []).reduce((a, l) => a + (Number(l.qty) || 0), 0);
  const l1 = store.readJSON('runs.json', []).filter(r => r.mode === 'live' && r.trigger !== 'test' && r.date === date && r.phase === 'L1').at(-1);
  const line = String(l1 ? store.loadRun(l1.id)?.report || '' : '').split('\n').find(x => /^\* /.test(x)) || '';
  const eq = store.readJSON('equity.json', []).filter(e => e.mode === 'live' && e.date === date).at(-1);
  return { date, etf: LATE.etf, trade, held, sellPending: !trade && held > 0, reason: line.replace(/^\* /, ''), accountValue: eq?.value ?? null };
}

async function sendLate(date, { wait = 20000 } = {}) {
  const em = mailer.settings();
  if (!em.dailyOn) return { skipped: 'Recap emails are off.' };
  const bought = store.readJSON('orders.json', []).some(o => o.mode === 'live' && o.date === date && o.phase === 'L1' && o.side === 'buy' && o.status === 'sent');
  if (!bought) return { skipped: 'No late-selloff buy today.' };
  if (!mailer.claim(`late:${date}`)) return { skipped: 'Already sent today.' };
  try {
    if (wait) await new Promise(r => setTimeout(r, wait)); // give the 3:55 sell a moment to fill
    await syncLedger();
    const m = mailer.lateEmail(lateData(date));
    return await mailer.enqueue({ kind: 'late', to: [em.owner], bcc: [], ...m });
  } catch (e) { mailer.unclaim(`late:${date}`); throw e; }
}

// Test sends always go only to the owner address.
async function sendTestEmail(kind) {
  const em = mailer.settings();
  await syncLedger();
  if (kind === 'daily') {
    const dates = ledger.compute().trades.map(t => t.date).sort();
    const date = dates.at(-1) || market.etNow().date;
    const m = mailer.dailyEmail(dailyData(date), { test: true });
    const r = await mailer.enqueue({ kind: 'daily-test', to: [em.owner], bcc: [], ...m });
    return { ok: true, date, ...r };
  }
  if (kind === 'picks') {
    const run = store.readJSON('runs.json', []).filter(r => r.mode === 'live' && r.phase === 'P1' && r.status === 'done' && r.orders > 0 && r.trigger !== 'test').at(-1);
    if (!run) throw new Error('No live buy run with orders yet.');
    const r = await sendPicks(run.id, { test: true });
    if (r.skipped) throw new Error(r.skipped);
    return { ok: true, date: run.date, ...r };
  }
  throw new Error('Unknown email type');
}

function resetPaper() {
  const cfg = getConfig();
  store.writeJSON('paper.json', { cash: Number(cfg.paperCapital) || 1000, startCapital: Number(cfg.paperCapital) || 1000, positions: {}, openOrders: [], realized: 0, fills: [] });
  store.update('equity.json', [], l => l.filter(e => e.mode !== 'paper'));
  store.update('orders.json', [], l => l.filter(o => o.mode !== 'paper'));
}

module.exports = { paperTestsData, PAPER_TESTS, refreshAccountValue, refreshStockUniverse, runWeakStocks, withoutRule, STOCKW, runLate, runWeak, weakDaysHeld, buildPrompts, WEAK, lateData, sendLate, pullbackSymbols, sendTestEmail, sendPicks, maybeDaily, dailyData, picksData, syncLedger, recoverInterrupted, RH_READ_TOOLS, RH_ORDER_TOOLS, RH_CANCEL_TOOLS, parseRhQuote, BLOCKED_TOOL, washLockFor, noteLossSale, PHASES, PHASE_BY_ID, getConfig, defaultConfig, runPhase, tick, summary, resetPaper, normalizeOrder, guardOrder, isOrderTool, isCancelTool, parseStats, plan };
