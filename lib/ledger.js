'use strict';
// Live trade ledger. Robinhood's own records of the bot's orders (state, filled quantity, average
// fill price) are matched to the bot's order log. From those fills it builds FIFO positions, realized
// P&L and fill-based wash-sale locks, so nothing depends on limit prices or on assumed fills.
const store = require('./store');

const OPEN_STATES = new Set(['queued', 'unconfirmed', 'confirmed', 'partially_filled', 'pending', 'new']);
const FINAL_STATES = new Set(['filled', 'cancelled', 'canceled', 'rejected', 'failed', 'expired']);
const WASH_DAYS = 31;

const etDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const etDate = (iso) => etDateFmt.format(new Date(iso));
function addDays(dateStr, n) { const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function parseOrders(text) {
  try { const j = JSON.parse(text); return { orders: j.data?.orders || [], next: j.data?.next || j.next || null }; }
  catch { return { orders: [], next: null }; }
}

async function fetchRhOrders(session, account, maxPages = 3) {
  const all = [];
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const r = await session.callTool('get_equity_orders', cursor ? { account_number: account, cursor } : { account_number: account });
    if (r.isError) throw new Error(`get_equity_orders failed: ${String(r.text || '').slice(0, 200)}`);
    const { orders, next } = parseOrders(r.text);
    all.push(...orders);
    const oldest = orders.at(-1)?.created_at;
    if (!next || (oldest && Date.now() - Date.parse(oldest) > 10 * 86400000)) break;
    cursor = next;
  }
  return all;
}

// Copy Robinhood's state onto the bot's live order records. Matches by Robinhood id, then by the
// ref_id the server set, then (for older records) by symbol/side/qty/limit/date.
function applyRh(list, rhOrders) {
  const used = new Set(list.filter(o => o.rhId).map(o => o.rhId));
  let changed = 0;
  for (const o of list) {
    if (o.mode !== 'live' || o.status !== 'sent') continue;
    if (o.rhState && FINAL_STATES.has(o.rhState)) continue;
    let ro = (o.rhId && rhOrders.find(x => x.id === o.rhId)) || (o.refId && rhOrders.find(x => x.ref_id === o.refId)) || null;
    if (!ro && !o.rhId) {
      ro = rhOrders.find(x => !used.has(x.id) && x.agent_initiated !== false && x.symbol === o.symbol && x.side === o.side
        && Number(x.quantity) === Number(o.qty) && Math.abs(Number(x.price) - Number(o.limit)) < 0.0001 && etDate(x.created_at) === o.date);
    }
    if (!ro) continue;
    used.add(ro.id);
    const upd = { rhId: ro.id, rhState: ro.state, filledQty: num(ro.cumulative_quantity) || 0, avgPrice: num(ro.average_price), placedAt: ro.created_at || null, lastAt: ro.last_transaction_at || null };
    if (Object.keys(upd).some(k => o[k] !== upd[k])) { Object.assign(o, upd); changed++; }
  }
  return changed;
}

// Devon (Dec 11): a sell he places himself in the Robinhood app for shares the bot bought (closing a bot
// position early) counts as the bot's sell, at Robinhood's real fill price. Without this the ledger kept
// those shares as "still held", left their profit out of realized P&L and tried to sell them again.
// Only filled, user-placed sells, only up to the bot shares held before that sell (FIFO), each adopted once.
function adoptManualSells(list, rhOrders) {
  const known = new Set(list.filter(o => o.rhId).map(o => o.rhId));
  const manual = rhOrders
    .filter(x => x.side === 'sell' && x.agent_initiated === false && x.state === 'filled' && Number(x.cumulative_quantity) > 0 && Number(x.average_price) > 0 && !known.has(x.id))
    .sort((a, b) => String(a.last_transaction_at || a.created_at).localeCompare(String(b.last_transaction_at || b.created_at)));
  let added = 0;
  for (const x of manual) {
    const at = x.last_transaction_at || x.created_at;
    const lots = (compute(list).holdings[x.symbol] || []).filter(l => !l.at || l.at <= at);
    const qty = Math.min(Number(x.cumulative_quantity), lots.reduce((a, l) => a + l.qty, 0));
    if (!(qty > 0)) continue;
    const time = new Date(at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
    list.push({ id: `man_${x.id}`, date: etDate(at), time: `${time} ET`, phase: 'MANUAL', mode: 'live', side: 'sell', symbol: x.symbol, qty, limit: Number(x.average_price),
      status: 'sent', manual: true, reason: 'Sold by you in the Robinhood app (counted at your fill price)', rhId: x.id, rhState: 'filled', filledQty: qty, avgPrice: Number(x.average_price), placedAt: x.created_at || null, lastAt: at });
    added++;
  }
  return added;
}

const sortKey = (o) => (o.filledQty > 0 && o.lastAt) || o.placedAt || o.at || `${o.date}T${String(o.time || '').slice(0, 5)}`;

// FIFO positions, open sell reservations and realized round trips for the bot's live orders.
function compute(orders = store.readJSON('orders.json', [])) {
  const live = orders.filter(o => o.mode === 'live' && o.status === 'sent').slice().sort((a, b) => String(sortKey(a)).localeCompare(String(sortKey(b))));
  const lots = {}, reserved = {}, trades = [], pendingBuys = [];
  for (const o of live) {
    const filled = Number(o.filledQty) || 0;
    const open = !o.rhState || OPEN_STATES.has(o.rhState);
    if (o.side === 'buy') {
      if (filled > 0) (lots[o.symbol] ||= []).push({ date: o.date, qty: filled, cost: o.avgPrice ?? o.limit, at: o.lastAt || o.placedAt || null, phase: o.phase });
      if (open && Number(o.qty) - filled > 0) pendingBuys.push({ symbol: o.symbol, qty: Number(o.qty) - filled, limit: o.limit, date: o.date, unconfirmed: !o.rhState });
      continue;
    }
    if (open) reserved[o.symbol] = (reserved[o.symbol] || 0) + Math.max(0, Number(o.qty) - filled);
    if (filled > 0) {
      const q = lots[o.symbol] || [];
      let left = filled, cost = 0, matched = 0, firstBuyAt = q[0]?.at || null;
      while (left > 0 && q.length) {
        const l = q[0], take = Math.min(left, l.qty);
        cost += take * l.cost; matched += take; l.qty -= take; left -= take;
        if (l.qty <= 0) q.shift();
      }
      const sellAvg = o.avgPrice ?? o.limit;
      if (matched > 0) {
        trades.push({ date: o.date, symbol: o.symbol, qty: matched, buyAvg: cost / matched, sellAvg, pnl: Math.round((sellAvg * matched - cost) * 10000) / 10000, buyAt: firstBuyAt, sellAt: o.lastAt || o.placedAt || null, phase: o.phase });
      }
    }
  }
  const holdings = {};
  for (const [sym, q] of Object.entries(lots)) {
    const left = q.filter(l => l.qty > 0);
    if (left.length) holdings[sym] = left.map(l => ({ date: l.date, qty: l.qty, limit: +Number(l.cost).toFixed(4), at: l.at, phase: l.phase }));
  }
  return { holdings, reserved, trades, pendingBuys };
}

// Wash-sale locks from real fills: a ticker locks only when a sell actually filled below the FIFO cost
// of the shares it closed. A sell still open below cost keeps a provisional lock until it resolves.
// Only losses larger than minLoss (config washMinLoss, default $5) lock a ticker; smaller ones are not
// worth a month out of the stock (a wash sale defers the loss into the new shares' cost basis).
// Devon (Dec 8): the weak-close rule's TQQQ never locks (it re-buys often; a wash sale only defers the loss).
const NO_LOCK = new Set(['TQQQ']);
const minLossCfg = () => { const v = Number(store.readJSON('config.json', {}).washMinLoss); return Number.isFinite(v) && v >= 0 ? v : 5; };
function rebuildWash(orders = store.readJSON('orders.json', []), minLoss = minLossCfg()) {
  const led = compute(orders);
  const locks = new Map();
  const day = {};
  for (const t of led.trades) {
    const d = (day[`${t.date}|${t.symbol}`] ||= { date: t.date, symbol: t.symbol, pnl: 0, qty: 0, cost: 0, proceeds: 0 });
    d.pnl += t.pnl; d.qty += t.qty; d.cost += t.buyAvg * t.qty; d.proceeds += t.sellAvg * t.qty;
  }
  for (const d of Object.values(day).sort((a, b) => a.date.localeCompare(b.date))) {
    if (NO_LOCK.has(d.symbol)) continue;
    if (d.pnl < -Math.max(0.005, minLoss)) locks.set(d.symbol, { mode: 'live', symbol: d.symbol, soldOn: d.date, until: addDays(d.date, WASH_DAYS), basis: 'fill', sellAvg: +(d.proceeds / d.qty).toFixed(4), cost: +(d.cost / d.qty).toFixed(4), loss: +d.pnl.toFixed(2) });
  }
  for (const o of orders) {
    if (o.mode !== 'live' || o.status !== 'sent' || o.side !== 'sell' || NO_LOCK.has(o.symbol)) continue;
    if (o.rhState && !OPEN_STATES.has(o.rhState)) continue;
    const lots = led.holdings[o.symbol];
    if (!lots) continue;
    const q = lots.reduce((a, l) => a + l.qty, 0), cost = lots.reduce((a, l) => a + l.qty * l.limit, 0) / q;
    if ((o.limit - cost) * Math.min(q, Number(o.qty) - (Number(o.filledQty) || 0)) < -Math.max(0.005, minLoss) && !locks.has(o.symbol)) locks.set(o.symbol, { mode: 'live', symbol: o.symbol, soldOn: o.date, until: addDays(o.date, WASH_DAYS), basis: 'pending', sellLimit: o.limit, cost: +cost.toFixed(4) });
  }
  const today = etDate(new Date().toISOString());
  store.update('wash.json', [], list => [...list.filter(l => l.mode !== 'live'), ...[...locks.values()].filter(l => l.until >= addDays(today, -60))]);
  return [...locks.values()];
}

// Pull Robinhood's records, update the order log and wash locks, and return the fresh ledger.
async function reconcile(session, account) {
  const rhOrders = await fetchRhOrders(session, account);
  let changed = 0;
  store.update('orders.json', [], list => { changed = applyRh(list, rhOrders); changed += adoptManualSells(list, rhOrders); return list; });
  const orders = store.readJSON('orders.json', []);
  rebuildWash(orders);
  return { changed, ...compute(orders) };
}

module.exports = { reconcile, compute, rebuildWash, applyRh, parseOrders, etDate, addDays, OPEN_STATES, FINAL_STATES, WASH_DAYS };
