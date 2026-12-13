'use strict';
// Shared helpers for the strategy lab: Alpaca calls, bar math, file cache.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('../store');

const DIR = path.join(store.DATA_DIR, 'lab');
const DAYS_DIR = path.join(DIR, 'days2');
const OLD_DAYS_DIR = path.join(DIR, 'days');
const DATA = 'https://data.alpaca.markets';
const TRADE = 'https://paper-api.alpaca.markets/v2';
const ETFS = ['SPY', 'QQQ', 'IWM', 'PSQ', 'SH', 'TQQQ', 'SQQQ'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function keys() {
  const cfg = store.readJSON('config.json', {});
  if (!cfg.alpacaKeyId || !cfg.alpacaSecret) throw new Error('Alpaca key is not set (dashboard Settings).');
  return { id: cfg.alpacaKeyId, secret: cfg.alpacaSecret };
}

let lastCall = 0;
async function api(url, params, k) {
  const qs = new URLSearchParams(params).toString();
  for (let attempt = 0; attempt < 6; attempt++) {
    const slot = Math.max(Date.now(), lastCall + 320); // reserve a slot: under 200 calls/min across workers
    lastCall = slot;
    if (slot > Date.now()) await sleep(slot - Date.now());
    let r;
    try { r = await fetch(`${url}?${qs}`, { headers: { 'APCA-API-KEY-ID': k.id, 'APCA-API-SECRET-KEY': k.secret }, signal: AbortSignal.timeout(60000) }); }
    catch { await sleep(3000 * (attempt + 1)); continue; }
    if (r.status === 429 || r.status >= 500) { await sleep(4000 * (attempt + 1)); continue; }
    const text = await r.text();
    if (!r.ok) { const e = new Error(`Alpaca ${url.split('.markets')[1]} ${r.status}: ${text.slice(0, 200)}`); e.status = r.status; throw e; }
    return JSON.parse(text);
  }
  throw new Error('Alpaca: gave up after retries');
}

// Multi-symbol bars, all pages. Returns { SYM: [rawBar...] }.
async function bars(symbols, timeframe, start, end, k, adjustment = 'split') {
  const out = {};
  if (!symbols.length) return out;
  let token = null;
  do {
    const p = { symbols: symbols.join(','), timeframe, start, end, limit: 10000, adjustment, feed: 'sip' };
    if (token) p.page_token = token;
    const j = await api(`${DATA}/v2/stocks/bars`, p, k);
    for (const [s, list] of Object.entries(j.bars || {})) (out[s] ||= []).push(...list);
    token = j.next_page_token;
  } while (token);
  return out;
}

// ET offset (hours behind UTC) for a date: 5 in winter, 4 in summer.
function etOffset(date) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(new Date(`${date}T12:00:00Z`)));
  return 12 - h;
}
const utc = (d, h, m, off = etOffset(d)) => `${d}T${String(h + off).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
const r4 = (x) => Math.round(x * 10000) / 10000;
// Compact bar: [m, o, h, l, c, v], m = minutes after midnight ET; the bar covers [m, m + size).
function compact(list, off) {
  return (list || []).map(b => { const t = new Date(b.t); return [t.getUTCHours() * 60 + t.getUTCMinutes() - off * 60, r4(b.o), r4(b.h), r4(b.l), r4(b.c), b.v]; }).sort((a, b) => a[0] - b[0]);
}
const toB = (arr) => (arr || []).map(([m, o, h, l, c, v]) => ({ m, o, h, l, c, v }));

// Bar math. size = bar length in minutes (5 unless stated). Only completed bars count.
const priceAt = (B, m, size = 5) => { let p = null; for (const b of B) { if (b.m + size <= m) p = b.c; else break; } return p; };
const barFrom = (B, m) => B.find(b => b.m >= m) || null;
function vwapAt(B, m, size = 5) {
  let pv = 0, v = 0;
  for (const b of B) { if (b.m >= 570 && b.m + size <= m) { pv += ((b.h + b.l + b.c) / 3) * b.v; v += b.v; } }
  return v ? pv / v : null;
}
const sumBars = (B, a, z, f, size = 5) => B.reduce((s, b) => (b.m >= a && b.m + size <= z ? s + f(b) : s), 0);
const dollarVol = (B, a, z, size = 5) => sumBars(B, a, z, b => b.c * b.v, size);
const volume = (B, a, z, size = 5) => sumBars(B, a, z, b => b.v, size);
const highBetween = (B, a, z, size = 5) => B.reduce((h, b) => (b.m >= a && b.m + size <= z ? Math.max(h, b.h) : h), 0);
const lowBetween = (B, a, z, size = 5) => B.reduce((l, b) => (b.m >= a && b.m + size <= z ? Math.min(l, b.l) : l), Infinity);

function readGz(file) { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')); }
function writeGz(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(obj), { level: 6 }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const dayFile = (d) => path.join(DAYS_DIR, `${d}.json.gz`);
const metaFile = () => path.join(DIR, 'meta.json.gz');
function cachedDays() { try { return fs.readdirSync(DAYS_DIR).filter(f => f.endsWith('.json.gz')).map(f => f.slice(0, 10)).sort(); } catch { return []; } }
function cacheBytes() {
  let n = 0;
  for (const f of [metaFile(), ...cachedDays().map(dayFile)]) { try { n += fs.statSync(f).size; } catch {} }
  return n;
}

// Market-hours guard: heavy jobs pause 6:30 AM-12:30 PM ET on trading days so the live bot has the server.
function inTradingWindow() {
  const market = require('../market');
  const n = market.etNow(), td = market.tradingDayInfo(n.date);
  return td.trading && n.minutes >= market.hm(6, 30) && n.minutes < market.hm(12, 30);
}

// Keep Passenger from idling the app out during long jobs.
function keepAlive() {
  const url = (store.readJSON('secrets.json', {}).publicUrl || process.env.PUBLIC_URL || 'https://stocks.dldesi6n.com').replace(/\/$/, '');
  const t = setInterval(() => { fetch(`${url}/healthz`, { signal: AbortSignal.timeout(10000) }).catch(() => {}); }, 45000);
  return () => clearInterval(t);
}

module.exports = { DIR, DAYS_DIR, OLD_DAYS_DIR, DATA, TRADE, ETFS, sleep, keys, api, bars, etOffset, utc, compact, toB, r4, priceAt, barFrom, vwapAt, dollarVol, volume, highBetween, lowBetween, readGz, writeGz, dayFile, metaFile, cachedDays, cacheBytes, inTradingWindow, keepAlive };
