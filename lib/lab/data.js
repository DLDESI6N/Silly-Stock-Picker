'use strict';
// Builds the lab's local market-data cache from Alpaca (data only; the key never trades).
// meta.json.gz: trading calendar + daily bars for every stock that was liquid at some point in the
// window (delisted stocks included, to cut survivorship bias). days/DATE.json.gz: one file per day with
// pre-market, 9:30-10:00 and 30-minute snapshots for every liquid stock plus full 5-minute bars for the
// candidates the strategies can pick. Resumable: finished days are skipped; pauses in market hours.
const C = require('./common');
const { lists, listSymbols } = require('./strats');

let job = null; // { running, phase, done, of, day, log[], error }
const status = () => job || { running: false };
const say = (msg) => { if (!job) return; job.log = [...job.log, `${new Date().toISOString().slice(11, 19)} ${msg}`].slice(-25); };
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

async function buildMeta(k, start, end) {
  const fetchFrom = addDays(start, -70);
  const spy = await C.bars(['SPY'], '1Day', fetchFrom, end, k);
  const cal = spy.SPY.map(b => b.t.slice(0, 10));
  const idx = new Map(cal.map((d, i) => [d, i]));
  const assets = [];
  for (const st of ['active', 'inactive']) {
    const a = await C.api(`${C.TRADE}/assets`, { status: st, asset_class: 'us_equity' }, k);
    assets.push(...a.filter(x => ['NYSE', 'NASDAQ', 'AMEX'].includes(x.exchange) && /^[A-Z]{1,5}$/.test(x.symbol)));
  }
  const names = {};
  for (const a of assets) if (!names[a.symbol]) names[a.symbol] = a.name || '';
  const syms = Object.keys(names);
  say(`${syms.length} stocks listed now or delisted; loading daily bars`);
  const daily = {};
  for (let i = 0; i < syms.length; i += 200) {
    const b = await C.bars(syms.slice(i, i + 200), '1Day', fetchFrom, end, k);
    for (const [s, l] of Object.entries(b)) {
      const o = [], h = [], lo = [], c = [], v = [];
      let liquid = false;
      for (const x of l) {
        const j = idx.get(x.t.slice(0, 10)); if (j == null) continue;
        o[j] = C.r4(x.o); h[j] = C.r4(x.h); lo[j] = C.r4(x.l); c[j] = C.r4(x.c); v[j] = x.v;
        if (x.c >= 2 && x.c <= 250 && x.c * x.v >= 20e6) liquid = true;
      }
      if (liquid || C.ETFS.includes(s)) daily[s] = { o, h, l: lo, c, v };
    }
    job.done = Math.min(i + 200, syms.length); job.of = syms.length;
  }
  for (const s of C.ETFS) {
    if (daily[s]) continue;
    const l = (await C.bars([s], '1Day', fetchFrom, end, k))[s] || [];
    const z = daily[s] = { o: [], h: [], l: [], c: [], v: [] };
    for (const x of l) { const j = idx.get(x.t.slice(0, 10)); if (j != null) { z.o[j] = x.o; z.h[j] = x.h; z.l[j] = x.l; z.c[j] = x.c; z.v[j] = x.v; } }
  }
  const meta = { built: new Date().toISOString(), start, end, cal, names: Object.fromEntries(Object.keys(daily).map(s => [s, names[s] || ''])), daily };
  C.writeGz(C.metaFile(), meta);
  say(`daily bars: ${Object.keys(daily).length} stocks were liquid at some point; ${cal.filter(d => d >= start).length} trading days`);
  return meta;
}

// Liquid stocks as of the morning of cal[k]: prior close $2-$250, 20-day average dollar volume >= $20M.
function eligible(meta, k, max = 900) {
  const out = [];
  for (const [s, D] of Object.entries(meta.daily)) {
    if (C.ETFS.includes(s)) continue;
    const pc = D.c[k - 1]; if (!(pc >= 2 && pc <= 250)) continue;
    let dv = 0, sh = 0, n = 0;
    for (let j = Math.max(0, k - 20); j < k; j++) if (D.c[j] != null) { dv += D.c[j] * D.v[j]; sh += D.v[j]; n++; }
    if (n < 10 || dv / n < 20e6) continue;
    out.push({ s, pc, adv: dv / n, avgv: sh / n });
  }
  return out.sort((a, b) => b.adv - a.adv).slice(0, max);
}

async function buildDay(meta, k, kk) {
  const d = meta.cal[k], off = C.etOffset(d);
  const el = eligible(meta, k);
  const D = { d, elig: el.map(x => x.s), prev: {}, avgv: {}, open: {}, pm: {}, q: {}, full: {} };
  for (const x of el) { D.prev[x.s] = x.pc; D.avgv[x.s] = x.avgv; const o = meta.daily[x.s].o[k]; if (o != null) D.open[x.s] = o; }
  for (const s of C.ETFS) { const pc = meta.daily[s]?.c[k - 1]; if (pc) D.prev[s] = pc; }
  const chunks = (a, n) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); return r; };
  for (const part of chunks(D.elig, 350)) {
    // Pre-market 4:00-7:40 in 20-minute bars: price at 7:40, dollar volume, high.
    const pm = await C.bars(part, '20Min', C.utc(d, 4, 0, off), C.utc(d, 7, 20, off), kk);
    for (const [s, l] of Object.entries(pm)) {
      const B = C.toB(C.compact(l, off)), p = C.priceAt(B, 460, 20);
      if (p) D.pm[s] = [p, Math.round(C.dollarVol(B, 240, 460, 20)), C.highBetween(B, 240, 460, 20)];
    }
    // Regular session in 15-minute bars to 2:30 PM, kept as: the 9:30 bar, the 9:45 bar, and a 9:30-2:30 summary
    // [close at 2:30, volume, dollar volume, high, low].
    const q = await C.bars(part, '15Min', C.utc(d, 9, 30, off), C.utc(d, 14, 15, off), kk);
    for (const [s, l] of Object.entries(q)) {
      const B = C.compact(l, off), b1 = B.find(b => b[0] === 570) || null, b2 = B.find(b => b[0] === 585) || null;
      const upto = B.filter(b => b[0] >= 570 && b[0] + 15 <= 870);
      const last = upto.at(-1);
      D.q[s] = [b1, b2, last && last[0] === 855 ? [last[4], upto.reduce((a, b) => a + b[5], 0), Math.round(upto.reduce((a, b) => a + b[4] * b[5], 0)), Math.max(...upto.map(b => b[2])), Math.min(...upto.map(b => b[3]))] : null];
    }
  }
  const want = [...new Set([...listSymbols(lists(D)), ...C.ETFS])];
  for (const part of chunks(want, 150)) {
    const f = await C.bars(part, '5Min', C.utc(d, 7, 0, off), C.utc(d, 15, 55, off), kk);
    for (const [s, l] of Object.entries(f)) D.full[s] = C.compact(l, off);
  }
  C.writeGz(C.dayFile(d), D);
  return D;
}

async function build({ years = 2, rebuildMeta = false } = {}) {
  if (job?.running) throw new Error('The data cache is already building.');
  job = { running: true, phase: 'starting', done: 0, of: 0, log: [], startedAt: new Date().toISOString() };
  const stop = C.keepAlive();
  try {
    const k = C.keys();
    const end = addDays(new Date().toISOString().slice(0, 10), -1);
    const start = addDays(end, -Math.round(365.25 * years));
    let meta = null;
    try { if (!rebuildMeta) meta = C.readGz(C.metaFile()); } catch {}
    if (!meta || meta.start > start) { job.phase = 'daily bars'; meta = await buildMeta(k, start, end); }
    const have = new Set(C.cachedDays());
    const todo = meta.cal.map((d, i) => [d, i]).filter(([d]) => d >= start && d <= meta.end && !have.has(d));
    job.phase = 'intraday days'; job.done = 0; job.of = todo.length;
    say(`${have.size} days already cached, ${todo.length} to fetch`);
    try { require('fs').rmSync(C.OLD_DAYS_DIR, { recursive: true, force: true }); } catch {}
    let next = 0;
    const worker = async () => {
      while (next < todo.length && job.phase !== 'paused') {
        if (C.inTradingWindow()) { say('paused for market hours; run build again after 12:30 PM ET'); job.phase = 'paused'; return; }
        const [d, i] = todo[next++];
        await buildDay(meta, i, k);
        job.done++; job.day = d;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (job.phase !== 'paused') { job.phase = 'done'; say(`cache ready: ${C.cachedDays().length} days, ${(C.cacheBytes() / 1e6).toFixed(0)} MB`); }
  } catch (e) {
    job.error = e.message; job.phase = 'failed'; say(`failed: ${e.message}`);
  } finally {
    job.running = false; job.finishedAt = new Date().toISOString(); stop();
  }
}

// New candidate lists can need symbols an older cached day lacks: fetch just those and update the day.
async function augment() {
  if (job?.running) throw new Error('The data cache is busy.');
  job = { running: true, phase: 'augment', done: 0, of: 0, log: [], startedAt: new Date().toISOString() };
  const stop = C.keepAlive();
  try {
    const k = C.keys(), days = C.cachedDays();
    job.of = days.length;
    let added = 0, next = 0;
    const worker = async () => {
      while (next < days.length && job.phase !== 'paused') {
        if (C.inTradingWindow()) { job.phase = 'paused'; say('paused for market hours'); return; }
        const d = days[next++], D = C.readGz(C.dayFile(d)), off = C.etOffset(d);
        const miss = listSymbols(lists(D)).filter(s => !D.full[s]);
        if (miss.length) {
          const f = await C.bars(miss, '5Min', C.utc(d, 7, 0, off), C.utc(d, 15, 55, off), k);
          for (const [s, l] of Object.entries(f)) D.full[s] = C.compact(l, off);
          C.writeGz(C.dayFile(d), D); added += miss.length;
        }
        job.done++; job.day = d;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (job.phase !== 'paused') { job.phase = 'done'; say(`augment done: ${added} symbol-days added, ${(C.cacheBytes() / 1e6).toFixed(0)} MB`); }
  } catch (e) { job.error = e.message; job.phase = 'failed'; say(`failed: ${e.message}`); }
  finally { job.running = false; job.finishedAt = new Date().toISOString(); stop(); }
}

module.exports = { build, augment, status, eligible, buildDay };
