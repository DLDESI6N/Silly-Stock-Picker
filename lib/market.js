'use strict';
// Eastern-time helpers, NYSE trading calendar, and Yahoo Finance market data.

// ---------- Eastern time ----------
const ET_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hour12: false,
});

function etNow(date = new Date()) {
  const parts = Object.fromEntries(ET_FMT.formatToParts(date).map(p => [p.type, p.value]));
  const hour = parseInt(parts.hour, 10) % 24;
  const minute = parseInt(parts.minute, 10);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    year: parseInt(parts.year, 10),
    hour, minute,
    minutes: hour * 60 + minute,
    weekday: parts.weekday, // Mon, Tue, ...
    label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ET`,
  };
}

const hm = (h, m) => h * 60 + m;
const fmtMin = (mins) => {
  const h = Math.floor(mins / 60), m = mins % 60;
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

// ---------- NYSE holiday calendar ----------
function ymd(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
function dow(y, m, d) { return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); } // 0 = Sun
function nthWeekday(y, m, weekday, n) {
  let d = 1;
  while (dow(y, m, d) !== weekday) d++;
  return d + (n - 1) * 7;
}
function lastWeekday(y, m, weekday) {
  let d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  while (dow(y, m, d) !== weekday) d--;
  return d;
}
function easter(y) { // Anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}
function observed(y, m, d, { skipSaturday = false } = {}) {
  const wd = dow(y, m, d);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (wd === 6) { if (skipSaturday) return null; dt.setUTCDate(dt.getUTCDate() - 1); }
  if (wd === 0) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

const holidayCache = new Map();
function nyseHolidays(y) {
  if (holidayCache.has(y)) return holidayCache.get(y);
  const list = {};
  const add = (date, name) => { if (date) list[date] = name; };
  // NYSE does not observe New Year's Day on the prior Friday when Jan 1 is a Saturday.
  add(observed(y, 1, 1, { skipSaturday: true }), "New Year's Day");
  add(ymd(y, 1, nthWeekday(y, 1, 1, 3)), 'Martin Luther King Jr. Day');
  add(ymd(y, 2, nthWeekday(y, 2, 1, 3)), "Washington's Birthday");
  const e = easter(y);
  const gf = new Date(Date.UTC(y, e.month - 1, e.day - 2)).toISOString().slice(0, 10);
  add(gf, 'Good Friday');
  add(ymd(y, 5, lastWeekday(y, 5, 1)), 'Memorial Day');
  if (y >= 2022) add(observed(y, 6, 19), 'Juneteenth');
  add(observed(y, 7, 4), 'Independence Day');
  add(ymd(y, 9, nthWeekday(y, 9, 1, 1)), 'Labor Day');
  add(ymd(y, 11, nthWeekday(y, 11, 4, 4)), 'Thanksgiving Day');
  add(observed(y, 12, 25), 'Christmas Day');
  holidayCache.set(y, list);
  return list;
}

function tradingDayInfo(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = dow(y, m, d);
  if (wd === 0 || wd === 6) return { trading: false, reason: 'Weekend' };
  const hol = nyseHolidays(y)[dateStr];
  if (hol) return { trading: false, reason: `Market holiday: ${hol}` };
  return { trading: true, reason: 'Trading day' };
}

function nextTradingDay(dateStr) {
  const dt = new Date(`${dateStr}T12:00:00Z`);
  for (let i = 0; i < 10; i++) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const s = dt.toISOString().slice(0, 10);
    if (tradingDayInfo(s).trading) return s;
  }
  return null;
}

// ---------- Yahoo Finance (chart endpoint needs no cookie/crumb) ----------
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const SYMBOL_RE = /^[A-Za-z0-9.\-=^]{1,15}$/;

async function yahooChart(symbol, { range = '1d', interval = '1m', prePost = true } = {}) {
  if (!SYMBOL_RE.test(symbol)) throw new Error(`Bad symbol: ${symbol}`);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=${prePost}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
  const json = await res.json();
  const r = json?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo ${symbol}: ${json?.chart?.error?.description || 'no data'}`);
  return r;
}

const round = (n, d = 2) => (n == null || !isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

let quoteProvider = null;
function setQuoteProvider(fn) { quoteProvider = fn; }

async function quote(symbol) {
  if (quoteProvider) return quoteProvider(symbol);
  return yahooQuote(symbol);
}

async function yahooQuote(symbol) {
  const r = await yahooChart(symbol, { range: '1d', interval: '1m', prePost: true });
  const m = r.meta || {};
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  let lastIdx = -1;
  for (let i = closes.length - 1; i >= 0; i--) if (closes[i] != null) { lastIdx = i; break; }
  const last = lastIdx >= 0 ? closes[lastIdx] : m.regularMarketPrice;
  const lastTime = lastIdx >= 0 ? new Date(ts[lastIdx] * 1000).toISOString() : null;
  const prevClose = m.chartPreviousClose ?? m.previousClose ?? null;
  const tp = m.currentTradingPeriod || {};
  const nowSec = Date.now() / 1000;
  let session = 'closed';
  if (tp.pre && nowSec >= tp.pre.start && nowSec < tp.pre.end) session = 'pre-market';
  else if (tp.regular && nowSec >= tp.regular.start && nowSec < tp.regular.end) session = 'regular';
  else if (tp.post && nowSec >= tp.post.start && nowSec < tp.post.end) session = 'after-hours';
  return {
    symbol: m.symbol || symbol,
    last_price: round(last, 4),
    last_trade_time: lastTime,
    previous_close: round(prevClose, 4),
    change_pct_vs_prev_close: prevClose ? round(((last - prevClose) / prevClose) * 100, 3) : null,
    regular_market_price: round(m.regularMarketPrice, 4),
    day_high: round(m.regularMarketDayHigh, 4),
    day_low: round(m.regularMarketDayLow, 4),
    regular_volume: m.regularMarketVolume ?? null,
    session,
    currency: m.currency,
    exchange: m.exchangeName,
  };
}

async function quotes(symbols) {
  const list = [...new Set(String(symbols).split(/[\s,]+/).filter(Boolean).map(s => s.toUpperCase()))].slice(0, 25);
  const out = await Promise.all(list.map(s => quote(s).catch(e => ({ symbol: s, error: e.message }))));
  return { quotes: out, note: 'Yahoo prices include pre/after-hours trades. Bid/ask is not included; use the Robinhood quote tool for bid/ask if available.' };
}

function sma(arr, n) { if (arr.length < n) return null; const s = arr.slice(-n); return s.reduce((a, b) => a + b, 0) / n; }
function rsi(closes, n = 14) {
  if (closes.length <= n) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) gain += d; else loss -= d; }
  gain /= n; loss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function atr(h, l, c, n = 14) {
  if (c.length <= n) return null;
  const trs = [];
  for (let i = 1; i < c.length; i++) trs.push(Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])));
  return sma(trs, n);
}

async function history(symbol, range = '6mo', interval = '1d') {
  const okRange = ['5d', '1mo', '3mo', '6mo', '1y'];
  const okInt = ['1d', '1h', '30m', '15m', '5m'];
  if (!okRange.includes(range)) range = '6mo';
  if (!okInt.includes(interval)) interval = '1d';
  const r = await yahooChart(symbol.toUpperCase(), { range, interval, prePost: false });
  const q = r.indicators?.quote?.[0] || {};
  const rows = (r.timestamp || []).map((t, i) => ({ t, o: q.open?.[i], h: q.high?.[i], l: q.low?.[i], c: q.close?.[i], v: q.volume?.[i] }))
    .filter(x => x.c != null && x.h != null && x.l != null);
  const c = rows.map(x => x.c), h = rows.map(x => x.h), l = rows.map(x => x.l), v = rows.map(x => x.v || 0);
  const last20 = rows.slice(-20);
  return {
    symbol: symbol.toUpperCase(), range, interval, bars: rows.length,
    last_close: round(c.at(-1), 4),
    sma20: round(sma(c, 20), 4), sma50: round(sma(c, 50), 4), sma200: round(sma(c, 200), 4),
    rsi14: round(rsi(c), 2), atr14: round(atr(h, l, c), 4),
    high_20: round(Math.max(...last20.map(x => x.h)), 4), low_20: round(Math.min(...last20.map(x => x.l)), 4),
    avg_volume_20: Math.round(sma(v, 20) || 0),
    recent_bars: rows.slice(-10).map(x => ({
      time: new Date(x.t * 1000).toISOString().slice(0, interval === '1d' ? 10 : 16),
      open: round(x.o), high: round(x.h), low: round(x.l), close: round(x.c), volume: x.v,
    })),
  };
}

module.exports = { setQuoteProvider, etNow, hm, fmtMin, nyseHolidays, tradingDayInfo, nextTradingDay, quote, quotes, history };
