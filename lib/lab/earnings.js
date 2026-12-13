'use strict';
// Earnings calendar for the strategy lab (Dec 2026 batch E1-E5).
// Source: Nasdaq's public earnings calendar, one request per date (no key). Each row: symbol, reported EPS,
// consensus EPS forecast, # of estimates, market cap, and the time of day when Nasdaq supplies it.
// Nasdaq leaves out the time of day for past dates, so the reaction day (the first session that trades on the
// news) is taken from volume: the announcement date or the next trading day, whichever traded more shares.
// Live, the time of day is known in advance, so this only stands in for information the bot would have.
// Revenue and guidance are not in this data: the rules test EPS beats only (guidance is Gemini's job live).
const path = require('path');
const C = require('./common');

const FILE = () => path.join(C.DIR, 'earnings.json.gz');
const HISTORY_DAYS = 400; // extra calendar days before the cache, for each company's beat history

const store = require('../store');
const STATUS = 'lab-earnings-status.json'; // shared file: Passenger can answer status from a different process
let job = null;
const save = () => { try { store.writeJSON(STATUS, job); } catch {} };
const status = () => (job && job.running ? job : store.readJSON(STATUS, null) || job || { running: false });

const num = (v) => {
  if (v == null) return null;
  const s = String(v).trim(); if (!s || s === 'N/A') return null;
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-');
  const n = Number(s.replace(/[()$,\s-]/g, ''));
  return Number.isFinite(n) ? (neg ? -n : n) : null;
};
function parseRows(rows) {
  return (rows || []).map(r => {
    const s = String(r.symbol || '').trim().toUpperCase();
    if (!/^[A-Z]{1,5}$/.test(s)) return null;
    const eps = num(r.eps), fc = num(r.epsForecast), n = num(r.noOfEsts), mcap = num(r.marketCap);
    const t = String(r.time || '');
    return { s, eps, fc, n, mcap, time: t.includes('pre-market') ? 'bmo' : t.includes('after-hours') ? 'amc' : null };
  }).filter(Boolean);
}

async function fetchDate(d) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(`https://api.nasdaq.com/api/calendar/earnings?date=${d}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9', Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' },
        signal: AbortSignal.timeout(30000) });
      if (r.status === 429 || r.status >= 500) { await C.sleep(5000 * (attempt + 1)); continue; }
      if (!r.ok) throw new Error(`Nasdaq ${r.status}`);
      const j = await r.json();
      return parseRows(j?.data?.rows);
    } catch (e) { if (attempt === 3) throw e; await C.sleep(3000 * (attempt + 1)); }
  }
  return [];
}

const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const weekday = (d) => { const w = new Date(`${d}T12:00:00Z`).getUTCDay(); return w > 0 && w < 6; };

// Fetch every weekday from HISTORY_DAYS before the cache to 10 days after it. Resumable; saves as it goes.
async function build() {
  if (job?.running) throw new Error('Earnings download already running.');
  job = { running: true, done: 0, of: 0, startedAt: new Date().toISOString() };
  const stopPing = C.keepAlive(); // keep Passenger from idling the app out during the download
  try {
    const days = C.cachedDays();
    if (!days.length) throw new Error('No cached days yet.');
    let E = { byDate: {} };
    try { E = C.readGz(FILE()); } catch {}
    const want = [];
    for (let d = addDays(days[0], -HISTORY_DAYS); d <= addDays(days.at(-1), 10); d = addDays(d, 1)) if (weekday(d) && !E.byDate[d]) want.push(d);
    job.of = want.length; job.failed = 0; save();
    let since = 0, streakFail = 0;
    for (const d of want) {
      try { E.byDate[d] = await fetchDate(d); streakFail = 0; }
      catch (e) { job.failed++; job.lastError = `${d}: ${e.message}`; if (++streakFail >= 15) throw new Error(`Nasdaq kept failing (${job.lastError})`); }
      job.done++; job.day = d;
      if (++since >= 40) { C.writeGz(FILE(), E); since = 0; save(); }
      await C.sleep(350);
    }
    E.built = new Date().toISOString();
    C.writeGz(FILE(), E);
    job.rows = Object.values(E.byDate).reduce((a, l) => a + l.length, 0);
    job.dates = Object.keys(E.byDate).length;
  } catch (e) { job.error = e.message; throw e; }
  finally { job.running = false; job.finishedAt = new Date().toISOString(); stopPing(); save(); }
}

// ---------- index built once per run from the cache's calendar + daily volume ----------
// IDX = { byReact: {date: [ev]}, byEntry: {date: [ev]}, near: {date: Set(sym)} }
// ev = { s, ann, react, eps, fc, n, mcap, sur, beat, streak (beats in a row before this report), last3 (beat flags of the 3 reports before) }
let IDX = null;
const surprise = (eps, fc) => (eps != null && fc != null && Math.abs(fc) >= 0.01 ? (eps - fc) / Math.abs(fc) : null);

function prepare(meta) {
  IDX = { byReact: {}, byEntry: {}, byNext: {}, near: {} };
  let E; try { E = C.readGz(FILE()); } catch { return IDX; }
  const cal = meta.cal, ci = new Map(cal.map((d, i) => [d, i]));
  const nextTd = (d) => { for (let k = 0; k < 6; k++) { const x = addDays(d, k); if (ci.has(x)) return ci.get(x); } return null; };
  // Every company's reports in date order, for beat history.
  const bySym = {};
  for (const [d, rows] of Object.entries(E.byDate)) for (const r of rows) (bySym[r.s] ||= []).push({ ...r, ann: d });
  for (const [s, list] of Object.entries(bySym)) {
    list.sort((a, b) => (a.ann < b.ann ? -1 : 1));
    // Nasdaq sometimes lists a company twice a few days apart: keep the row that has a reported EPS.
    const clean = [];
    for (const r of list) {
      const last = clean.at(-1);
      if (last && (Date.parse(r.ann) - Date.parse(last.ann)) / 864e5 < 20) { if (r.eps != null && last.eps == null) clean[clean.length - 1] = r; continue; }
      clean.push(r);
    }
    let streak = 0; const hist = [];
    for (const r of clean) {
      const sur = surprise(r.eps, r.fc), beat = sur != null ? sur > 0 : null;
      const ev = { s, ann: r.ann, eps: r.eps, fc: r.fc, n: r.n, mcap: r.mcap, sur, beat, streak, last3: hist.slice(-3) };
      hist.push(beat); streak = beat ? streak + 1 : 0;
      const D = meta.daily[s];
      let i = ci.has(r.ann) ? ci.get(r.ann) : nextTd(r.ann);
      if (i == null) continue;
      let react = i;
      if (ci.has(r.ann)) {
        if (r.time === 'amc') react = i + 1;
        else if (r.time !== 'bmo') {
          const v0 = D?.v[i], v1 = D?.v[i + 1]; if (v0 == null || v1 == null) continue; react = v1 > v0 ? i + 1 : i;
          // Confirm with a volume spike (1.5x the 20-day average); with no spike the listed date is doubtful, so skip it.
          let sv = 0, nv = 0; for (let j = Math.max(0, i - 20); j < i; j++) if (D.v[j] != null) { sv += D.v[j]; nv++; }
          if (nv >= 10 && D.v[react] < 1.5 * (sv / nv)) continue;
        }
      }
      if (!cal[react]) continue;
      ev.react = cal[react];
      // Reaction-day bar (known at that day's close): previous close, open, high, low, close.
      if (D && D.c && D.o && D.c[react] != null && D.c[react - 1] != null) ev.r = { pc: D.c[react - 1], o: D.o[react], h: D.h[react], l: D.l[react], c: D.c[react] };
      (IDX.byReact[ev.react] ||= []).push(ev);
      if (cal[react + 1]) (IDX.byNext[cal[react + 1]] ||= []).push(ev);
      for (const k of [react - 1, react, react + 1]) if (cal[k]) (IDX.near[cal[k]] ||= new Set()).add(s);
      if (react - 4 >= 0) (IDX.byEntry[cal[react - 4]] ||= []).push(ev);
    }
  }
  const evN = Object.values(IDX.byReact).reduce((a, l) => a + l.length, 0);
  try { store.update(STATUS, {}, s => ({ ...s, indexed: { at: new Date().toISOString(), dates: Object.keys(E.byDate).length, reports: evN, reactionDays: Object.keys(IDX.byReact).length } })); } catch {}
  return IDX;
}
const reactions = (d) => (IDX && IDX.byReact[d]) || [];
const entries = (d) => (IDX && IDX.byEntry[d]) || [];
const dayAfter = (d) => (IDX && IDX.byNext[d]) || []; // reports whose reaction day was the trading day before d
const nearReport = (d, s) => !!(IDX && IDX.near[d] && IDX.near[d].has(s));
const ready = () => !!IDX;

module.exports = { build, status, prepare, fetchDate, reactions, entries, dayAfter, nearReport, ready, parseRows, surprise };
