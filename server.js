'use strict';
// Silly Stock Selector V5 — server + secure dashboard.
// No npm dependencies (Node 20+). Runs as a cPanel "Setup Node.js App" (Passenger).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/store');
const bot = require('./lib/bot');
const rh = require('./lib/robinhood');
const market = require('./lib/market');
const mailer = require('./lib/mailer');
const backtest = require('./lib/backtest');
const lab = require('./lib/lab');

store.ensureDirs();
const secrets = store.importSeed(__dirname);
// One-time email settings dropped in through seed.json by someone with server file access.
if (secrets.seedEmail) {
  const se = secrets.seedEmail, e = {};
  if (se.friends) e.friends = mailer.cleanEmails(se.friends).list;
  if (typeof se.recapFriends === 'boolean') e.recapFriends = se.recapFriends;
  store.update('config.json', {}, c => ({ ...c, email: { ...mailer.settings(), ...e } }));
  delete secrets.seedEmail;
  store.writeJSON('secrets.json', secrets);
}
bot.recoverInterrupted();
const PUBLIC_URL = (process.env.PUBLIC_URL || secrets.publicUrl || '').replace(/\/$/, '');
const SESSION_DAYS = 7;
const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');

// ---------- helpers ----------
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const hmac = (v) => crypto.createHmac('sha256', secrets.sessionSecret).update(v).digest('base64url');
const auth = () => store.readJSON('auth.json', {});

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPassword(pw) {
  const a = auth();
  if (!a.hash) return false;
  return safeEq(crypto.scryptSync(pw, a.salt, 64).toString('hex'), a.hash);
}
function makeSession() {
  const exp = Date.now() + SESSION_DAYS * 86400000;
  const gen = auth().generation || 1;
  const body = `${exp}.${gen}.${crypto.randomBytes(12).toString('base64url')}`;
  return `${body}.${hmac(body)}`;
}
function validSession(req) {
  const c = Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(p => p.length === 2));
  const v = c.sss;
  if (!v) return false;
  const i = v.lastIndexOf('.');
  const body = v.slice(0, i), sig = v.slice(i + 1);
  if (!safeEq(sig, hmac(body))) return false;
  const [exp, gen] = body.split('.');
  return Number(exp) > Date.now() && Number(gen) === (auth().generation || 1);
}
const cookie = (val, maxAge) => `sss=${val}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

function securityHeaders(res, nonce) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://dldesi6n.com; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
}
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 65536) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
}
function sameOrigin(req) {
  if (req.headers['x-sss'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
}
function clientIp(req) { return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }

// Login throttling: 5 failures per 15 min per IP, plus a global slowdown.
const fails = new Map();
function throttled(ip) {
  const f = fails.get(ip);
  return f && f.count >= 5 && Date.now() - f.first < 15 * 60 * 1000;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60 * 1000) fails.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

function page(res, nonce, title, inner) {
  send(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#050505"><title>${title}</title>
<link rel="icon" type="image/png" href="https://dldesi6n.com/img/favicon-32.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;--bg:#050505;--card:#121417;--text:#f5f5f5;--muted:#b8b8b8;--accent:#03a9fc;--accent-2:#00e0ff;--border:rgba(255,255,255,.1)}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:300 16px/1.6 Poppins,system-ui,sans-serif;overflow:hidden}
body::before{content:"";position:fixed;top:-20%;left:-10%;width:120%;height:90%;background-image:linear-gradient(rgba(3,169,252,.22) 1px,transparent 1px),linear-gradient(90deg,rgba(3,169,252,.22) 1px,transparent 1px);background-size:60px 60px;transform:rotate(-10deg);-webkit-mask-image:radial-gradient(#000 20%,transparent 70%);mask-image:radial-gradient(#000 20%,transparent 70%);pointer-events:none}
form{position:relative;width:min(380px,90vw);background:var(--card);border:1px solid var(--border);border-top:3px solid var(--accent);border-radius:8px;padding:30px;box-shadow:0 30px 60px -30px rgba(3,169,252,.55)}
.logo{height:30px;display:block;margin-bottom:22px}
.tag{font:600 11px/1 'JetBrains Mono',monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
h1{font-size:26px;font-weight:800;margin:6px 0 4px;line-height:1.15}h1 span{font-weight:400}p{color:var(--muted);font-size:14px;margin:0 0 18px}
label{display:block;font-size:12px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:14px 0 6px}
input{width:100%;padding:12px 14px;border-radius:8px;border:1px solid var(--border);background:#0a0b0d;color:var(--text);font:400 16px 'JetBrains Mono',monospace}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(3,169,252,.2)}
button{margin-top:20px;width:100%;padding:13px;border:0;border-radius:8px;background:var(--accent);color:#03141c;font:700 15px Poppins,sans-serif;cursor:pointer;transition:box-shadow .3s}
button:hover{box-shadow:0 0 24px rgba(3,169,252,.55)}.err{color:#f87171;font-size:14px;min-height:20px;margin-top:12px}
</style></head>
<body>${inner}<script nonce="${nonce}">
document.querySelector('form').addEventListener('submit',async e=>{e.preventDefault();const f=new FormData(e.target);const r=await fetch(e.target.dataset.action,{method:'POST',headers:{'Content-Type':'application/json','X-SSS':'1'},body:JSON.stringify(Object.fromEntries(f))});const j=await r.json().catch(()=>({}));if(r.ok)location.href='/';else document.querySelector('.err').textContent=j.error||'Something went wrong';});
</script></body></html>`, 'text/html; charset=utf-8');
}

// ---------- phone widget summary ----------
function widgetData() {
  const sm = bot.summary();
  const c = sm.config, now = sm.now;
  let day = null;
  if (c.mode === 'live') { try { day = bot.dailyData(now.date); } catch {} }
  const holdings = Object.entries(sm.holdings || {})
    .map(([symbol, lots]) => ({ symbol, qty: (Array.isArray(lots) ? lots : []).reduce((a, l) => a + (Number(l.qty) || 0), 0) }))
    .filter(h => h.qty > 0);
  const sched = now.trading ? (sm.schedule || []) : [];
  const ran = sched.filter(s => !['pending', 'not run', 'no market'].includes(s.status));
  const last = ran.at(-1) || null;
  const up = sched.find(s => s.status === 'pending' || s.status === 'running');
  const first = bot.PHASES[0];
  const next = up ? { name: up.name, time: up.time, day: now.date, running: up.status === 'running' }
    : { name: first.name, time: market.fmtMin(first.time), day: now.nextTradingDay, running: false };
  return {
    ok: true, at: new Date().toISOString(), et: now.label, date: now.date,
    enabled: !!c.enabled, mode: c.mode, robinhood: !!(sm.robinhood && sm.robinhood.connected), running: !!sm.running,
    trading: !!now.trading, marketNote: now.trading ? '' : (now.reason || 'Market closed'),
    today: day ? { pnl: day.dayPnl, pct: day.dayPct, trades: day.trades.length, noTrade: !!day.noTradeReason } : null,
    week: day ? day.weekPnl : null,
    allTime: day ? day.allPnl : sm.stats.realized,
    accountValue: (day && day.accountValue != null) ? day.accountValue : sm.stats.portfolioValue,
    wins: sm.stats.wins, losses: sm.stats.losses,
    problems: sched.filter(s => !s.shadow && (s.status === 'failed' || s.status === 'missed')).map(s => `${s.name}: ${s.status}`),
    holdings,
    last: last ? { name: last.name, time: last.time, status: last.status } : null,
    next,
    lastTick: sm.lastTick ? sm.lastTick.at : null,
  };
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const nonce = crypto.randomBytes(16).toString('base64');
  securityHeaders(res, nonce);

  // Scheduler wake-up (Make.com / cron). Token-protected, returns no private data.
  if (p === '/api/tick') {
    const token = req.headers['x-tick-token'] || url.searchParams.get('token') || '';
    if (!safeEq(token, secrets.tickToken)) return send(res, 403, { ok: false });
    store.writeJSON('heartbeat.json', { at: new Date().toISOString(), source: 'external' });
    const r = await bot.tick('external');
    return send(res, 200, { ok: true, action: r.action, phase: r.phase || r.next || null });
  }
  if (p === '/healthz') return send(res, 200, { ok: true });
  // Phone widget feed: read-only summary, its own token (header only). Can't run, trade or change anything.
  if (p === '/api/widget') {
    const token = req.headers['x-widget-token'] || url.searchParams.get('wt') || '';
    if (!secrets.widgetToken || !safeEq(token, secrets.widgetToken)) return send(res, 403, { ok: false });
    try { return send(res, 200, widgetData()); } catch (e) { return send(res, 500, { ok: false, error: 'Could not build the summary' }); }
  }
  // Outbox for the Make.com mail scenario (token-protected): returns and removes the next queued email.
  if (p === '/api/email/next') {
    const token = req.headers['x-tick-token'] || '';
    if (!safeEq(token, secrets.tickToken)) return send(res, 403, { ok: false });
    return send(res, 200, { ok: true, ...mailer.next() });
  }

  // Read-only diagnostics (token-protected): Robinhood tool schemas, market data reachability,
  // and optionally one read-only Robinhood tool call. Never places or cancels orders.
  if (p === '/api/diag') {
    const token = req.headers['x-tick-token'] || url.searchParams.get('token') || '';
    if (!safeEq(token, secrets.tickToken)) return send(res, 403, { ok: false });
    const out = { at: new Date().toISOString(), et: market.etNow().label };
    { const sm = bot.summary(); const c = sm.config;
      out.bot = { enabled: c.enabled, mode: c.mode, model: c.model, fallbackModel: c.fallbackModel, hasGeminiKey: c.hasGeminiKey, reserveCash: c.reserveCash,
        robinhoodConnected: sm.robinhood.connected, lastTick: sm.lastTick, today: sm.now, schedule: sm.schedule,
        runs: sm.runs.slice(0, 8).map(r => ({ id: r.id, phase: r.phase, mode: r.mode, status: r.status, trigger: r.trigger, model: r.model, fellBack: r.fellBack, orders: r.orders, error: r.error, startedAt: r.startedAt })),
        orders: sm.orders.slice(0, 10).map(o => ({ date: o.date, time: o.time, phase: o.phase, mode: o.mode, side: o.side, symbol: o.symbol, qty: o.qty, limit: o.limit, status: o.status, reason: o.reason })),
        washLocks: sm.washLocks, holdings: sm.holdings }; }
    // Rule backtest on Alpaca history: ?backtest=start[&years=2] | status | full. Never during trading hours.
    const bt = url.searchParams.get('backtest');
    if (bt === 'start') {
      const n = market.etNow(), td = market.tradingDayInfo(n.date);
      if (td.trading && n.minutes >= market.hm(6, 30) && n.minutes < market.hm(12, 30)) out.backtest = { started: false, reason: 'Backtests only run outside 6:30 AM-12:30 PM ET on trading days.' };
      else if (backtest.status().running) out.backtest = { started: false, reason: 'Already running.' };
      else { const years = Math.min(5, Math.max(0.25, Number(url.searchParams.get('years')) || 2)); backtest.run({ years }).catch(() => {}); out.backtest = { started: true, years }; }
    } else if (bt === 'status' || bt === 'full') out.backtest = backtest.status({ full: bt === 'full' });
    // Reset the paper account used by the 9:45 pullback/hedge paper test: ?paperreset=250
    const pr = Number(url.searchParams.get('paperreset'));
    if (pr >= 100 && pr <= 100000) { store.update('config.json', {}, c => ({ ...c, paperCapital: Math.round(pr) })); bot.resetPaper(); out.paperReset = { ok: true, capital: Math.round(pr) }; }
    // Strategy lab: ?lab=build[&years=2] | run | gemini[&every=3&max=200] | status | full. Jobs never start 6:30 AM-12:30 PM ET on trading days.
    const lb = url.searchParams.get('lab');
    if (lb) {
      const n2 = market.etNow(), td2 = market.tradingDayInfo(n2.date);
      const busy = td2.trading && n2.minutes >= market.hm(6, 30) && n2.minutes < market.hm(12, 30);
      const go = (fn) => (busy ? { started: false, reason: 'Lab jobs only run outside 6:30 AM-12:30 PM ET on trading days.' } : (fn().catch(() => {}), { started: true }));
      if (lb === 'build') out.lab = go(() => lab.build({ years: Math.min(5, Math.max(0.5, Number(url.searchParams.get('years')) || 2)) }));
      else if (lb === 'run') out.lab = go(() => lab.runAll());
      else if (lb === 'augment') out.lab = go(() => lab.augment().then(() => lab.runAll()));
      // Long-history earnings-drop bounce check (2016-2024): ?lab=longearn starts it, ?lab=le reads its status/results.
      else if (lb === 'longearn') out.lab = go(() => require('./lib/lab/longEarn').run());
      else if (lb === 'le') out.lab = require('./lib/lab/longEarn').status();
      else if (lb === 'gemini') out.lab = go(() => lab.replay({ every: Math.max(1, Number(url.searchParams.get('every')) || 3), max: Math.min(500, Number(url.searchParams.get('max')) || 200) }));
      else out.lab = lab.status({ full: lb === 'full' });
    }
    // Weekly review data (read-only): ?week=YYYY-MM-DD gives that day + 6 days.
    const wk = url.searchParams.get('week');
    if (wk && /^\d{4}-\d{2}-\d{2}$/.test(wk)) {
      const end = new Date(Date.parse(`${wk}T12:00:00Z`) + 6 * 86400000).toISOString().slice(0, 10);
      const inWk = (d) => d >= wk && d <= end;
      const runs = store.readJSON('runs.json', []).filter(r => r.mode === 'live' && r.trigger !== 'test' && inWk(r.date));
      const days = [...new Set(runs.map(r => r.date))].sort();
      out.week = { from: wk, to: end,
        days: days.map(d => { const x = bot.dailyData(d); return { date: d, dayPnl: x.dayPnl, traded: x.traded, trades: x.trades, issues: x.issues, accountValue: x.accountValue }; }),
        runs: runs.map(r => ({ id: r.id, date: r.date, phase: r.phase, status: r.status, error: r.error, orders: r.orders, noTrade: r.noTrade, fellBack: r.fellBack })),
        orders: store.readJSON('orders.json', []).filter(o => o.mode === 'live' && inWk(o.date)).map(o => ({ date: o.date, time: o.time, phase: o.phase, side: o.side, symbol: o.symbol, qty: o.qty, limit: o.limit, status: o.status, reason: o.reason, rhState: o.rhState, filledQty: o.filledQty, avgPrice: o.avgPrice })),
        washLocks: bot.summary().washLocks, email: mailer.status().log };
      // Afternoon paper test ("shadow" account): runs, simulated orders and fills for the week.
      const sh = store.readJSON('shadow.json', null);
      out.week.shadow = {
        runs: store.readJSON('runs.json', []).filter(r => r.mode === 'shadow' && r.trigger !== 'test' && inWk(r.date)).map(r => ({ id: r.id, date: r.date, phase: r.phase, status: r.status, error: r.error, orders: r.orders, noTrade: r.noTrade })),
        orders: store.readJSON('orders.json', []).filter(o => o.mode === 'shadow' && inWk(o.date)).map(o => ({ date: o.date, time: o.time, phase: o.phase, side: o.side, symbol: o.symbol, qty: o.qty, limit: o.limit, status: o.status, reason: o.reason })),
        account: sh ? { startCapital: sh.startCapital, cash: +Number(sh.cash).toFixed(2), realized: +Number(sh.realized).toFixed(2), positions: sh.positions, openOrders: sh.openOrders, fills: (sh.fills || []).filter(f => inWk(f.date)).map(f => ({ date: f.date, phase: f.phase, side: f.side, symbol: f.symbol, qty: f.qty, price: f.fillPrice, at: f.filledAt })) } : null };
    }
    try {
      const s = await rh.connect();
      try { const q = await s.callTool('get_equity_quotes', { symbols: ['SPY'] }); out.quote = bot.parseRhQuote(q.text, 'SPY'); } catch (e) { out.quote = { error: e.message }; }
      out.robinhood = { ok: true, tools: url.searchParams.get('schemas') ? s.tools.map(t => ({ name: t.name, inputSchema: t.inputSchema })) : s.tools.map(t => `${t.name}:${bot.RH_ORDER_TOOLS.has(t.name) ? 'ORDER' : bot.RH_CANCEL_TOOLS.has(t.name) ? 'CANCEL' : bot.RH_READ_TOOLS.has(t.name) ? 'read' : 'hidden'}`) };
      const tr = url.searchParams.get('testrun');
      if (tr && bot.PHASE_BY_ID[tr]) {
        if (store.isLocked('run')) out.testrun = { started: false, reason: 'A run is in progress.' };
        else { const p = bot.runPhase(tr, { test: true }); out.testrun = { started: true }; p.catch(() => {}); }
      }
      const rid = url.searchParams.get('run');
      if (rid) { const r = store.loadRun(rid); out.run = r ? { status: r.status, error: r.error, modelUsed: r.modelUsed, fallbackReason: r.fallbackReason, report: r.report, stats: r.stats, orders: r.orders, tools: r.toolLog.map(t => `${t.tool}${t.guard ? ' ⛔ ' + t.guard : ''}${t.error ? ' ⚠ ' + t.error : ''}`) } : null; }
      const call = url.searchParams.get('call');
      if (call) {
        if (!bot.RH_READ_TOOLS.has(call) || call === 'review_equity_order' || !s.tools.some(t => t.name === call)) out.call = { error: 'Not an allowed read-only tool' };
        else { let args = {}; try { args = JSON.parse(url.searchParams.get('args') || '{}'); } catch {} out.call = { name: call, result: await s.callTool(call, args) }; }
      }
    } catch (e) { out.robinhood = { ok: false, error: e.message }; }
    return send(res, 200, out);
  }

  const isSetup = !!auth().hash;

  if (p === '/setup' && req.method === 'POST') {
    if (isSetup || !sameOrigin(req)) return send(res, 403, { error: 'Already set up.' });
    const ip = clientIp(req);
    if (throttled(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const b = await readBody(req);
    if (!secrets.setupCode || !safeEq(String(b.code || '').trim(), secrets.setupCode)) { noteFail(ip); return send(res, 401, { error: 'Setup code is wrong.' }); }
    if (String(b.password || '').length < 10) return send(res, 400, { error: 'Use at least 10 characters.' });
    store.writeJSON('auth.json', { ...hashPassword(String(b.password)), generation: 1, createdAt: new Date().toISOString() });
    res.setHeader('Set-Cookie', cookie(makeSession(), SESSION_DAYS * 86400));
    return send(res, 200, { ok: true });
  }
  if (p === '/login' && req.method === 'POST') {
    if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    const ip = clientIp(req);
    if (throttled(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const b = await readBody(req);
    await new Promise(r => setTimeout(r, 400));
    if (!checkPassword(String(b.password || ''))) { noteFail(ip); return send(res, 401, { error: 'Wrong password.' }); }
    fails.delete(ip);
    res.setHeader('Set-Cookie', cookie(makeSession(), SESSION_DAYS * 86400));
    return send(res, 200, { ok: true });
  }
  if (p === '/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', cookie('', 0));
    return send(res, 200, { ok: true });
  }

  const authed = isSetup && validSession(req);
  if (!authed) {
    if (p.startsWith('/api/') || p.startsWith('/oauth/')) return send(res, 401, { error: 'Not signed in' });
    if (!isSetup) {
      return page(res, nonce, 'Set up · Stock Selector', `<form data-action="/setup"><img class="logo" src="https://dldesi6n.com/img/logo.png" alt="DLDesi6n"><div class="tag">// First-time setup</div><h1><span>Stock</span> Selector</h1><p>Enter the one-time setup code, then choose a password.</p>
<label>Setup code</label><input name="code" autocomplete="off" required><label>New password (10+ characters)</label><input name="password" type="password" autocomplete="new-password" minlength="10" required>
<button>Create password</button><div class="err"></div></form>`);
    }
    return page(res, nonce, 'Sign in · Stock Selector', `<form data-action="/login"><img class="logo" src="https://dldesi6n.com/img/logo.png" alt="DLDesi6n"><div class="tag">// Secure access</div><h1><span>Stock</span> Selector</h1><p>Private trading desk</p>
<label>Password</label><input name="password" type="password" autocomplete="current-password" autofocus required><button>Sign in</button><div class="err"></div></form>`);
  }

  // ----- signed-in routes -----
  if (p === '/') return send(res, 200, DASHBOARD_HTML.replaceAll('{{NONCE}}', nonce), 'text/html; charset=utf-8');

  if (p === '/api/status') return send(res, 200, bot.summary());

  if (p.startsWith('/api/run/') && req.method === 'GET') {
    const run = store.loadRun(p.slice('/api/run/'.length));
    return run ? send(res, 200, run) : send(res, 404, { error: 'Not found' });
  }

  if (p === '/oauth/start') {
    try {
      const to = await rh.beginAuth();
      res.writeHead(302, { Location: to });
      return res.end();
    } catch (e) {
      return send(res, 502, `<p style="font-family:system-ui">Could not start Robinhood sign-in: ${String(e.message).replace(/</g, '&lt;')}</p><p><a href="/">Back</a></p>`, 'text/html; charset=utf-8');
    }
  }
  if (p === '/oauth/callback') {
    const err = url.searchParams.get('error');
    let msg = 'Robinhood connected.';
    try {
      if (err) throw new Error(`${err}: ${url.searchParams.get('error_description') || ''}`);
      await rh.finishAuth({ code: url.searchParams.get('code'), state: url.searchParams.get('state') });
    } catch (e) { msg = `Robinhood sign-in failed: ${e.message}`; }
    res.writeHead(302, { Location: `/?msg=${encodeURIComponent(msg)}` });
    return res.end();
  }

  if (req.method === 'POST' && p.startsWith('/api/')) {
    if (!sameOrigin(req)) return send(res, 403, { error: 'Forbidden' });
    const b = await readBody(req);

    if (p === '/api/settings') {
      const patch = {};
      if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
      if (b.mode === 'paper' || b.mode === 'live') {
        patch.mode = b.mode;
      }
      if (typeof b.model === 'string' && /^[\w.\-]{3,60}$/.test(b.model)) patch.model = b.model;
      if (typeof b.fallbackModel === 'string' && /^[\w.\-]{0,60}$/.test(b.fallbackModel)) patch.fallbackModel = b.fallbackModel;
      if (typeof b.geminiKey === 'string' && b.geminiKey.trim()) patch.geminiKey = b.geminiKey.trim();
      if (typeof b.alpacaKeyId === 'string' && /^[A-Za-z0-9]{10,64}$/.test(b.alpacaKeyId.trim())) patch.alpacaKeyId = b.alpacaKeyId.trim();
      if (typeof b.alpacaSecret === 'string' && /^[A-Za-z0-9/+]{20,128}$/.test(b.alpacaSecret.trim())) patch.alpacaSecret = b.alpacaSecret.trim();
      if (b.reserveCash !== undefined && Number(b.reserveCash) >= 0) patch.reserveCash = Math.round(Number(b.reserveCash) * 100) / 100;
      if (b.paperCapital !== undefined && Number(b.paperCapital) >= 100) patch.paperCapital = Math.round(Number(b.paperCapital));
      if (b.washMinLoss !== undefined && Number(b.washMinLoss) >= 0 && Number(b.washMinLoss) <= 1000) patch.washMinLoss = Math.round(Number(b.washMinLoss) * 100) / 100;
      if (b.email && typeof b.email === 'object') {
        const cur = mailer.settings(), e = {};
        if (typeof b.email.dailyOn === 'boolean') e.dailyOn = b.email.dailyOn;
        if (typeof b.email.picksOn === 'boolean') e.picksOn = b.email.picksOn;
        if (typeof b.email.recapFriends === 'boolean') e.recapFriends = b.email.recapFriends;
        if (b.email.owner !== undefined) {
          const o = String(b.email.owner).trim().toLowerCase();
          if (!mailer.EMAIL_RE.test(o)) return send(res, 400, { error: 'Your email address looks wrong.' });
          e.owner = o;
        }
        if (b.email.friends !== undefined) {
          const { list, bad } = mailer.cleanEmails(b.email.friends);
          if (bad.length) return send(res, 400, { error: `These don't look like email addresses: ${bad.slice(0, 3).join(', ')}` });
          e.friends = list;
        }
        patch.email = { ...cur, ...e };
      }
      store.update('config.json', {}, c => ({ ...c, ...patch }));
      return send(res, 200, { ok: true });
    }
    if (p === '/api/run') {
      const phase = bot.PHASE_BY_ID[b.phase];
      if (!phase) return send(res, 400, { error: 'Unknown phase' });
      const cfg = bot.getConfig();
      const now = market.etNow();
      if (cfg.mode === 'live') {
        const td = market.tradingDayInfo(now.date);
        if (!td.trading || now.minutes < market.hm(7, 0) || now.minutes >= market.hm(16, 0)) {
          return send(res, 400, { error: 'Live manual runs are only allowed on trading days between 7:00 AM and 4:00 PM ET.' });
        }
      }
      if (store.isLocked('run')) return send(res, 409, { error: 'A phase is already running.' });
      bot.runPhase(b.phase, { trigger: 'manual' }).catch(() => {});
      return send(res, 200, { ok: true });
    }
    if (p === '/api/test-order') {
      // End-to-end check of the live order path without risk: a 1-share SH limit buy 5% below the bid
      // (cannot fill at today's prices), confirm Robinhood accepted it, then cancel it right away.
      const now = market.etNow();
      if (!market.tradingDayInfo(now.date).trading || now.minutes < market.hm(7, 0) || now.minutes >= market.hm(19, 30)) return send(res, 400, { error: 'Run the test order on a trading day between 7:00 AM and 7:30 PM ET.' });
      const steps = [];
      try {
        const s = await rh.connect();
        const accs = JSON.parse((await s.callTool('get_accounts', {})).text).data.accounts;
        const account = accs.find(a => a.agentic_allowed)?.account_number;
        if (!account) throw new Error('No agentic account found.');
        steps.push(`Agentic account ••••${String(account).slice(-4)}`);
        const q = bot.parseRhQuote((await s.callTool('get_equity_quotes', { symbols: ['SH'] })).text, 'SH');
        const limit = (Math.floor((q.bid || q.last_price) * 0.95 * 100) / 100).toFixed(2);
        steps.push(`SH bid $${q.bid} / ask $${q.ask}; test limit $${limit} (5% below bid)`);
        const args = { account_number: account, symbol: 'SH', side: 'buy', type: 'limit', quantity: '1', limit_price: limit, time_in_force: 'gfd',
          market_hours: now.minutes >= market.hm(9, 30) && now.minutes < market.hm(16, 0) ? 'regular_hours' : 'extended_hours', ref_id: `sss-test-${Date.now()}` };
        const rev = await s.callTool('review_equity_order', args);
        steps.push(`Review: ${rev.isError ? 'ERROR ' : ''}${rev.text.slice(0, 300)}`);
        if (rev.isError) throw new Error('Robinhood rejected the order review.');
        const placed = await s.callTool('place_equity_order', args);
        steps.push(`Place: ${placed.isError ? 'ERROR ' : ''}${placed.text.slice(0, 300)}`);
        if (placed.isError) throw new Error('Robinhood rejected the test order.');
        let orderId = (placed.text.match(/"(?:order_id|id)"\s*:\s*"([0-9a-f-]{36})"/i) || [])[1];
        if (!orderId) {
          const open = JSON.parse((await s.callTool('get_equity_orders', { account_number: account, state_group: 'open', symbol: 'SH' })).text);
          orderId = (open.data?.orders || []).find(o => String(o.price || o.limit_price) === limit || o.ref_id === args.ref_id)?.id;
        }
        if (!orderId) throw new Error('Order placed but its id was not found. Cancel the SH test order in the Robinhood app.');
        const cancel = await s.callTool('cancel_equity_order', { account_number: account, order_id: orderId });
        steps.push(`Cancel: ${cancel.isError ? 'ERROR ' : ''}${cancel.text.slice(0, 200)}`);
        if (cancel.isError) throw new Error('Cancel failed. Cancel the SH test order in the Robinhood app.');
        return send(res, 200, { ok: true, steps });
      } catch (e) { return send(res, 200, { ok: false, error: e.message, steps }); }
    }
    if (p === '/api/test-run') {
      if (store.isLocked('run')) return send(res, 409, { error: 'A phase is already running.' });
      bot.runPhase(bot.PHASE_BY_ID[b.phase] ? b.phase : 'P1', { test: true }).catch(() => {});
      return send(res, 200, { ok: true });
    }
    if (p === '/api/paper/reset') { bot.resetPaper(); return send(res, 200, { ok: true }); }
    if (p === '/api/email/test') {
      if (!['daily', 'picks'].includes(b.kind)) return send(res, 400, { error: 'Unknown email type' });
      try { return send(res, 200, await bot.sendTestEmail(b.kind)); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/api/robinhood/finish') {
      try { await rh.finishFromUrl(b.url); return send(res, 200, { ok: true }); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/api/robinhood/disconnect') { rh.disconnect(); store.update('config.json', {}, c => ({ ...c, mode: 'paper' })); return send(res, 200, { ok: true }); }
    if (p === '/api/password') {
      if (!checkPassword(String(b.current || ''))) return send(res, 401, { error: 'Current password is wrong.' });
      if (String(b.next || '').length < 10) return send(res, 400, { error: 'Use at least 10 characters.' });
      const gen = (auth().generation || 1) + 1; // signs out every other session
      store.writeJSON('auth.json', { ...hashPassword(String(b.next)), generation: gen, createdAt: new Date().toISOString() });
      res.setHeader('Set-Cookie', cookie(makeSession(), SESSION_DAYS * 86400));
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { try { send(res, 500, { error: e.message }); } catch {} });
});
server.listen(process.env.PORT || 3000);

// In-process scheduler (backup to the external wake-up pings).
setInterval(() => { bot.tick('timer').catch(() => {}); }, 30000).unref();
