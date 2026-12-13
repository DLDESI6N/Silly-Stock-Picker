'use strict';
// Gemini replay: on sampled past days, Gemini sees only what the 7:40 AM buy step could have known
// (pre-market movers, recent trend, overnight headlines, index futures proxy) with tickers, company
// names, dates and years hidden so it can't recall what happened next. No web search. Its picks are
// then traded with the bot's exit rules (+2% target, sell 10:15) and compared on the same days with
// the mechanical pick (top 2 by pre-market volume) and with picking at random from the same sheet.
const store = require('../store');
const C = require('./common');
const { lists, simulate, mean, sd } = require('./strats');

const FILE = 'lab-gemini.json';
const GEMINI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
let job = { running: false };

const pct = (x, d = 1) => (x == null || !isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function nameTokens(name, sym) {
  let n = String(name || '').replace(/\b(Common Stock|Class [A-C]\b.*|Ordinary Shares?.*|American Depositary Shares?.*|Depositary Shares?.*|Units?\b.*|Warrants?\b.*)$/i, '');
  n = n.replace(/[,.]?\s*\b(Inc|Incorporated|Corp|Corporation|Co|Company|Ltd|Limited|Holdings?|Group|plc|N\.?V|S\.?A|AG|SE|LP|L\.P|Trust)\b\.?/gi, ' ').replace(/[,.]+$/g, '').replace(/\s+/g, ' ').trim();
  const t = [sym];
  if (n.length >= 3) t.push(n);
  const first = n.split(' ')[0];
  if (first && first.length >= 4 && n.includes(' ')) t.push(first);
  return t;
}
function redactor(cands) {
  const pairs = cands.flatMap(c => nameTokens(c.name, c.sym).map(tok => [new RegExp(`\\$?\\b${escapeRe(tok)}\\b('s)?`, 'gi'), `[Stock ${c.label}]`]));
  return (text) => {
    let t = String(text || '');
    for (const [re, rep] of pairs) t = t.replace(re, rep);
    return t.replace(/\b20[12]\d\b/g, '[year]');
  };
}

async function news(symbols, start, end, k) {
  const j = await C.api(`${C.DATA}/v1beta1/news`, { symbols: symbols.join(','), start, end, limit: 50, sort: 'desc', include_content: 'false' }, k);
  return j.news || [];
}

function dailyStats(meta, s, k) {
  const D = meta.daily[s]; if (!D) return {};
  const c = (j) => D.c[j];
  const ret = (n) => (c(k - 1) && c(k - 1 - n) ? c(k - 1) / c(k - 1 - n) - 1 : null);
  let atr = 0, n = 0;
  for (let j = k - 14; j < k; j++) if (D.h[j] != null && c(j)) { atr += (D.h[j] - D.l[j]) / c(j); n++; }
  let dv = 0, m = 0;
  for (let j = k - 20; j < k; j++) if (c(j)) { dv += c(j) * D.v[j]; m++; }
  return { r1: ret(1), r5: ret(5), r20: ret(20), atr: n ? atr / n : null, adv: m ? dv / m : null };
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    market: { type: 'STRING' },
    picks: { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'STRING' }, grade: { type: 'STRING', enum: ['A', 'B'] }, why: { type: 'STRING' } }, required: ['id', 'grade', 'why'] } },
    alt_picks: { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'STRING' }, grade: { type: 'STRING', enum: ['A', 'B'] }, why: { type: 'STRING' } }, required: ['id', 'grade', 'why'] } },
  },
  required: ['market', 'picks', 'alt_picks'],
};

const SYSTEM = `You are the "Silly Stock Selector", a rules-based day-trading assistant, replaying a past pre-market session.
It is 7:40 AM ET. Tickers, company names and dates are hidden; each stock has a letter. You cannot search the web: decide only from the sheet.
The account buys at 7:40 AM with limit orders, sells at +2% take-profit if reached, and sells everything at 10:15 AM regardless. Long only.
RULES (same as the live bot):
- Pick 0, 1 or 2 stocks most likely to gain 2% before 10:15 AM. Quality over quantity: if nothing is convincing, return no picks.
- NO CHASING: main "picks" must be up no more than 4.0% vs yesterday's close at 7:40.
- Prefer a fresh, specific catalyst in the overnight headlines, strong pre-market dollar volume, and price holding near the pre-market high. Avoid fading moves, vague or stale news, and reports due later today.
- If SPY or QQQ is down 0.75% or more pre-market, take only a very strict A-grade setup or none.
- Grade each pick A (high conviction: specific fresh catalyst, strong volume, clean action) or B.
- "alt_picks": separately, your best 0-2 picks if the 4% no-chasing rule did not exist (up to 15%). They may repeat main picks.
Answer with JSON only: {"market": one short sentence on the mood, "picks": [{"id": letter, "grade": "A"|"B", "why": one sentence}], "alt_picks": [...]}`;

function sheet(D, meta, k, cands, items, newsOn) {
  const spy = D.full.SPY ? C.toB(D.full.SPY) : [], qqq = D.full.QQQ ? C.toB(D.full.QQQ) : [];
  const ich = (B, s) => { const p = C.priceAt(B, 460); return p && D.prev[s] ? p / D.prev[s] - 1 : null; };
  const sSpy = dailyStats(meta, 'SPY', k);
  const wd = new Date(`${D.d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const red = redactor(cands);
  const lines = [`Day: a ${wd}. Market at 7:40 AM: SPY ${pct(ich(spy, 'SPY'), 2)} pre-market, QQQ ${pct(ich(qqq, 'QQQ'), 2)}. SPY last 5 days ${pct(sSpy.r5)}, last 20 days ${pct(sSpy.r20)}.`, '', 'PRE-MARKET SHEET (sorted by pre-market dollar volume):'];
  for (const c of cands) {
    const st = dailyStats(meta, c.sym, k);
    lines.push(`Stock ${c.label}: price $${c.p < 10 ? c.p.toFixed(2) : c.p.toFixed(0)}, ${pct(c.gap)} vs yesterday's close, pre-market $${(c.dv / 1e6).toFixed(1)}M traded, ${pct(c.p / c.hi - 1)} from its pre-market high | yesterday ${pct(st.r1)}, 5 days ${pct(st.r5)}, 20 days ${pct(st.r20)} | avg daily range ${pct(st.atr)} | avg $${((st.adv || 0) / 1e6).toFixed(0)}M/day`);
    if (newsOn) {
      const hs = items.filter(n => (n.symbols || []).includes(c.sym)).slice(0, 4);
      for (const h of hs) lines.push(`   - (${Math.max(0, Math.round((Date.parse(C.utc(D.d, 7, 40)) - Date.parse(h.created_at)) / 3.6e6))}h ago) ${red(h.headline)}`);
      if (!hs.length) lines.push('   - (no headlines since yesterday\'s close)');
    }
  }
  return lines.join('\n');
}

async function askGemini(cfg, user, model) {
  const body = { systemInstruction: { parts: [{ text: SYSTEM }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, thinkingConfig: { thinkingLevel: 'medium' } } };
  let last;
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        const text = (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('');
        return { out: JSON.parse(text), tokens: j.usageMetadata?.totalTokenCount || 0 };
      }
      last = new Error(`Gemini ${r.status}: ${j?.error?.message || ''}`.slice(0, 200));
      if (![429, 500, 502, 503, 504].includes(r.status)) throw last;
    } catch (e) { last = e; if (/Gemini 4(0\d|1\d)/.test(e.message)) throw e; }
    await C.sleep(5000 * (a + 1));
  }
  throw last;
}

const s1 = (D, sym, raw) => { const B = D.full[sym] && C.toB(D.full[sym]); if (!B) return null; const r = simulate(B, { sym, entryM: 460, raw, pre: true, tp: 0.02, tpFrom: 470, exitM: 615 }); return r && { sym, ret: r.ret, why: r.why }; };

async function oneDay(meta, ci, d, cfg, k, state) {
  const D = C.readGz(C.dayFile(d)), kIdx = ci.get(d), L = lists(D);
  const cands = L.gem.map((x, i) => ({ label: LETTERS[i], sym: x.s, p: x.p, dv: x.dv, hi: x.hi, gap: x.gap, name: meta.names[x.s] }));
  const rec = { d, n: cands.length, cands: cands.map(c => ({ label: c.label, sym: c.sym, gap: +c.gap.toFixed(4) })) };
  const inBand = (lo, hi) => cands.filter(c => c.gap >= lo && c.gap <= hi).map(c => s1(D, c.sym, c.p)).filter(Boolean);
  rec.mech = L.pm14.slice(0, 2).map(x => s1(D, x.s, x.p)).filter(Boolean);
  rec.rnd = inBand(0.01, 0.04); rec.rndAlt = inBand(0.01, 0.15);
  if (!cands.length) return rec;
  let items = [];
  if (state.newsOn) {
    try { items = await news(cands.map(c => c.sym), C.utc(meta.cal[kIdx - 1], 16, 0), C.utc(d, 7, 40), k); }
    catch (e) { if (e.status === 401 || e.status === 403) state.newsOn = false; else throw e; }
  }
  rec.news = state.newsOn;
  const user = sheet(D, meta, kIdx, cands, items, state.newsOn);
  const { out, tokens } = await askGemini(cfg, user, cfg.model || 'gemini-3.8-flash');
  const byLabel = new Map(cands.map(c => [c.label, c]));
  const take = (list, maxGap) => (list || []).map(p => ({ ...p, c: byLabel.get(String(p.id).replace(/^Stock\s*/i, '').trim().toUpperCase()) }))
    .filter(p => p.c && p.c.gap <= maxGap).slice(0, 2).map(p => { const t = s1(D, p.c.sym, p.c.p); return t && { ...t, grade: p.grade, reason: String(p.why || '').slice(0, 160) }; }).filter(Boolean);
  rec.market = String(out.market || '').slice(0, 200);
  rec.gem = take(out.picks, 0.04); rec.gemAlt = take(out.alt_picks, 0.15); rec.tokens = tokens;
  return rec;
}

function summarize(daysObj) {
  const recs = Object.values(daysObj).filter(r => r.gem);
  const sum = (key, sized, filt) => {
    const t = recs.flatMap(r => (r[key] || []).filter(z => !filt || filt(z)));
    let eq = 1;
    for (const r of recs) {
      const x = (r[key] || []).filter(z => !filt || filt(z)); if (!x.length) continue;
      const w = sized ? (x.some(z => z.grade === 'A') ? 0.85 : 0.6) : 1;
      eq *= 1 + w * mean(x.map(z => z.ret));
    }
    const rets = t.map(z => z.ret), sdv = sd(rets);
    const yr = (y) => { let e = 1; for (const r of recs) { if (!String(r.d || '').startsWith(y)) continue; const x = (r[key] || []).filter(z => !filt || filt(z)); if (x.length) e *= 1 + mean(x.map(z => z.ret)); } return +(e - 1).toFixed(4); };
    return { trades: t.length, daysTraded: recs.filter(r => (r[key] || []).length).length, avgTrade: t.length ? mean(rets) : null,
      winRate: t.length ? t.filter(z => z.ret > 0).length / t.length : null, tpHits: t.filter(z => z.why === 'tp').length, end250: +(250 * eq).toFixed(2),
      tStat: t.length > 2 && sdv ? mean(rets) / (sdv / Math.sqrt(t.length)) : 0, y2025: yr('2025'), y2026: yr('2026') };
  };
  const gradeA = recs.flatMap(r => (r.gem || []).filter(z => z.grade === 'A'));
  const gradeB = recs.flatMap(r => (r.gem || []).filter(z => z.grade === 'B'));
  return {
    days: recs.length, newsUsed: recs.some(r => r.news),
    gemini: { ...sum('gem'), live_sizing: sum('gem', true).end250 },
    geminiNoCap: sum('gemAlt'),
    geminiAonly: sum('gem', false, z => z.grade === 'A'),
    geminiNoCapAonly: sum('gemAlt', false, z => z.grade === 'A'),
    mechanical: sum('mech'),
    randomFromSheet_1to4: sum('rnd'), randomFromSheet_1to15: sum('rndAlt'),
    byGrade: { A: { n: gradeA.length, avg: gradeA.length ? mean(gradeA.map(z => z.ret)) : null }, B: { n: gradeB.length, avg: gradeB.length ? mean(gradeB.map(z => z.ret)) : null } },
  };
}

async function replay({ every = 3, max = 200, concurrency = 3 } = {}) {
  if (job.running) throw new Error('Gemini replay already running.');
  const cfg = store.readJSON('config.json', {});
  if (!cfg.geminiKey) throw new Error('Gemini key is not set.');
  job = { running: true, startedAt: new Date().toISOString(), done: 0, errors: 0, log: [] };
  const stop = C.keepAlive();
  try {
    const k = C.keys(), meta = C.readGz(C.metaFile());
    const ci = new Map(meta.cal.map((d, i) => [d, i]));
    const saved = store.readJSON(FILE, { days: {} });
    const sample = C.cachedDays().filter((_, i) => i % every === 0).slice(-max).filter(d => !saved.days[d]?.gem);
    job.of = sample.length;
    const state = { newsOn: true };
    let i = 0;
    const worker = async () => {
      while (i < sample.length) {
        if (C.inTradingWindow()) { job.paused = true; return; }
        const d = sample[i++];
        try { saved.days[d] = await oneDay(meta, ci, d, cfg, k, state); }
        catch (e) { job.errors++; job.log = [...job.log, `${d}: ${e.message}`].slice(-10); if (/Gemini 4(0\d|1\d)/.test(e.message)) { job.fatal = e.message; i = sample.length; } }
        job.done++;
        if (job.done % 5 === 0) store.writeJSON(FILE, { ...saved, summary: summarize(saved.days), updatedAt: new Date().toISOString() });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    store.writeJSON(FILE, { ...saved, summary: summarize(saved.days), updatedAt: new Date().toISOString(), newsAvailable: state.newsOn });
  } finally {
    job.running = false; job.finishedAt = new Date().toISOString(); stop();
  }
}

function status({ full = false } = {}) {
  const s = store.readJSON(FILE, null);
  return { job, summary: s?.summary || null, newsAvailable: s?.newsAvailable, sample: full && s ? Object.values(s.days).filter(r => r.gem).slice(-12) : undefined };
}

module.exports = { replay, status, nameTokens, redactor, summarize, sheet };
