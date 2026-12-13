'use strict';
// Email: settings, an outbox queue and the two email templates (4 PM recap, morning picks).
// The server never holds mail credentials. When a message is queued it pings a Make.com webhook;
// that scenario fetches the next message from /api/email/next (tick-token protected) and sends it
// with Devon's Gmail connection. Anyone who finds the webhook can only make Make fetch the queue.
const crypto = require('crypto');
const store = require('./store');

const DASH = (process.env.PUBLIC_URL || 'https://stocks.dldesi6n.com').replace(/\/$/, '');
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;

function settings() {
  const c = store.readJSON('config.json', {}).email || {};
  // Owner address: set it in the dashboard (Emails panel) or with the SSS_OWNER_EMAIL environment variable.
  return { owner: process.env.SSS_OWNER_EMAIL || '', dailyOn: true, picksOn: true, recapFriends: true, friends: [], ...c };
}
function cleanEmails(input, max = 25) {
  const list = (Array.isArray(input) ? input : String(input || '').split(/[\s,;]+/)).map(s => String(s).trim().toLowerCase()).filter(Boolean);
  const bad = list.filter(e => !EMAIL_RE.test(e));
  return { list: [...new Set(list.filter(e => EMAIL_RE.test(e)))].slice(0, max), bad };
}

const empty = () => ({ queue: [], log: [], keys: {} });
// Once-per-day guard: returns true the first time a key is claimed.
function claim(key) {
  let ok = false;
  store.update('mail.json', empty, s => { s.keys ||= {}; if (!s.keys[key]) { s.keys[key] = new Date().toISOString(); ok = true; } return s; });
  return ok;
}
function unclaim(key) { store.update('mail.json', empty, s => { if (s.keys) delete s.keys[key]; return s; }); }

async function notify() {
  const hook = store.readJSON('secrets.json', {}).mailHook;
  if (!hook) return false;
  try {
    const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'mail' }), signal: AbortSignal.timeout(15000) });
    return r.ok;
  } catch { return false; }
}

async function enqueue(msg) {
  const item = { id: crypto.randomBytes(6).toString('hex'), queuedAt: new Date().toISOString(), ...msg };
  store.update('mail.json', empty, s => { s.queue.push(item); s.queue = s.queue.slice(-20); return s; });
  const notified = await notify();
  return { id: item.id, notified };
}

// Hand the oldest queued message to the mail scenario (one per call).
function next() {
  let item = null;
  store.update('mail.json', empty, s => {
    item = s.queue.shift() || null;
    if (item) { s.log.push({ id: item.id, kind: item.kind, subject: item.subject, to: item.to.length, bcc: (item.bcc || []).length, queuedAt: item.queuedAt, sentAt: new Date().toISOString() }); s.log = s.log.slice(-60); }
    return s;
  });
  if (!item) return { email: null };
  return { email: { to: item.to, bcc: item.bcc || [], subject: item.subject, html: item.html }, remaining: store.readJSON('mail.json', empty).queue.length };
}

function status() {
  const s = store.readJSON('mail.json', empty);
  return { hook: !!store.readJSON('secrets.json', {}).mailHook, queued: s.queue.length, log: s.log.slice(-8).reverse() };
}

// ---------- Templates ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, sign = false) => (n == null || isNaN(n) ? '—' : `${sign ? (n > 0 ? '+' : n < 0 ? '−' : '') : n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`);
const px = (n) => (n == null || isNaN(n) ? '—' : `$${Number(n).toFixed(2)}`);
const pct = (n) => (n == null || !isFinite(n) ? '' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}%`);
const color = (n) => (n > 0.004 ? '#0f9d58' : n < -0.004 ? '#d93025' : '#5f6b7a');
const timeEt = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) : '—');
const dayLabel = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

function shell({ preheader, title, kicker, body, footer }) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#eef2f6;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1b2430">
<tr><td style="background:#050b14;padding:22px 26px;border-bottom:3px solid #03a9fc">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="vertical-align:middle"><img src="https://dldesi6n.com/img/logo.png" alt="DLDesi6n" height="28" style="display:block;height:28px;border:0"></td>
    <td align="right" style="vertical-align:middle;font-family:'Courier New',monospace;font-size:11px;letter-spacing:2px;color:#03a9fc;text-transform:uppercase">${esc(kicker)}</td>
  </tr></table>
  <div style="margin-top:16px;font-size:22px;line-height:1.25;color:#ffffff;font-weight:bold">${esc(title)}</div>
</td></tr>
<tr><td style="padding:24px 26px 8px">${body}</td></tr>
<tr><td style="padding:8px 26px 24px;font-size:12px;line-height:1.5;color:#7a8696">${footer}</td></tr>
</table></td></tr></table></body></html>`;
}

const th = (t, align = 'left') => `<th align="${align}" style="padding:8px 6px;border-bottom:2px solid #e3e8ee;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#7a8696;font-weight:bold">${t}</th>`;
const td = (t, align = 'left', extra = '') => `<td align="${align}" style="padding:10px 6px;border-bottom:1px solid #eef1f4;font-size:14px;${extra}">${t}</td>`;
const tile = (label, value, sub, c = '#1b2430') => `<td width="33%" style="padding:12px;background:#f5f8fb;border-radius:10px;vertical-align:top">
  <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#7a8696">${label}</div>
  <div style="margin-top:4px;font-size:20px;font-weight:bold;color:${c}">${value}</div>
  <div style="font-size:12px;color:#7a8696">${sub || '&nbsp;'}</div></td>`;

// Paper tests section for the 4 PM recap (added Dec 10, 2026). d.paperTests comes from bot.paperTestsData().
function paperSection(d) {
  const list = d.paperTests || [];
  if (!list.length) return '';
  const blocks = list.map(t => {
    const T = t.totals;
    const head = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td style="font-size:14px;font-weight:bold;color:#1b2430">${esc(t.name)}</td>
      ${t.today.length ? `<td align="right" style="font-size:14px;font-weight:bold;color:${color(t.dayPnl)}">${money(t.dayPnl, true)} today</td>` : ''}
    </tr></table>`;
    const today = t.today.length
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:6px">
        <tr>${th('Ticker')}${th('Shares', 'right')}${th('Bought', 'right')}${th('Sold', 'right')}${th('P&amp;L', 'right')}</tr>
        ${t.today.map(x => `<tr>${td(`<b>${esc(x.symbol)}</b>`)}${td(x.qty, 'right')}${td(`${px(x.buyAvg)}<div style="font-size:11px;color:#7a8696;white-space:nowrap">${timeEt(x.buyAt)}</div>`, 'right')}${td(`${px(x.sellAvg)}<div style="font-size:11px;color:#7a8696;white-space:nowrap">${timeEt(x.sellAt)}</div>`, 'right')}${td(`<b style="color:${color(x.pnl)}">${money(x.pnl, true)}</b><div style="font-size:11px;color:${color(x.pnl)}">${pct(x.pct)}</div>`, 'right')}</tr>`).join('')}
        </table>`
      : `<div style="margin-top:4px;font-size:13px;color:#3b4654">${esc(t.summary)}</div>`;
    const open = t.open.length
      ? `<div style="margin-top:6px;font-size:13px;color:#5c3b00">Still holding (simulated): ${t.open.map(o => `${esc(o.qty)} ${esc(o.symbol)} at ${px(o.avg)}`).join(', ')}</div>` : '';
    const total = T.trades
      ? `Since ${esc(dayLabel(t.since))}: <b style="color:${color(T.pnl)}">${money(T.pnl, true)}</b> on ${T.trades} trade${T.trades === 1 ? '' : 's'} · ${T.wins} won, ${T.losses} lost${T.avgPct != null ? ` · ${pct(T.avgPct)} average per trade` : ''}`
      : `Since ${esc(dayLabel(t.since))}: no simulated trades yet (ran on ${T.daysRun} day${T.daysRun === 1 ? '' : 's'}).`;
    const review = t.review
      ? (T.trades >= t.review.trades
        ? `Ready for review: ${T.trades} trades logged.`
        : `Review at ${t.review.trades} trades or on ${esc(dayLabel(t.review.by))}, whichever comes first (${T.trades} of ${t.review.trades} so far).`)
      : '';
    return `<div style="margin-top:10px;padding:12px 14px;background:#f5f8fb;border-radius:10px">${head}${today}${open}
      <div style="margin-top:8px;font-size:13px;color:#3b4654">${total}</div>
      ${review ? `<div style="margin-top:3px;font-size:12px;color:#7a8696">${review}</div>` : ''}
      ${t.note ? `<div style="margin-top:3px;font-size:12px;color:#7a8696">${esc(t.note)}</div>` : ''}</div>`;
  }).join('');
  return `<h3 style="margin:24px 0 2px;font-size:15px">Paper tests</h3><p style="margin:0;font-size:12px;color:#7a8696">Simulated money only. Not counted in the numbers above.</p>${blocks}`;
}

// 4 PM recap for Devon. d = bot.dailyData(date)
function dailyEmail(d, { test = false } = {}) {
  const head = d.trades.length ? `${money(d.dayPnl, true)} (${pct(d.dayPct)})` : 'no trades';
  const subject = `${test ? '[Test] ' : ''}Stock bot ${dayLabel(d.date)}: ${head}`;
  const tiles = `<table role="presentation" width="100%" cellpadding="0" cellspacing="6"><tr>
    ${tile('Today', money(d.dayPnl, true), d.trades.length ? `${pct(d.dayPct)} on ${money(d.traded)} traded` : 'No trades', color(d.dayPnl))}
    ${tile('This week', money(d.weekPnl, true), `${d.weekTrades} trade${d.weekTrades === 1 ? '' : 's'}`, color(d.weekPnl))}
    ${tile('Since start', money(d.allPnl, true), d.since ? `since ${dayLabel(d.since)}` : '', color(d.allPnl))}
  </tr></table>`;
  const acct = d.accountValue != null ? `<p style="margin:14px 0 0;font-size:14px;color:#3b4654">Account value: <b>${money(d.accountValue)}</b>${d.buyingPower != null ? ` · cash ${money(d.buyingPower)}` : ''}</p>` : '';
  const trades = d.trades.length ? `<h3 style="margin:24px 0 6px;font-size:15px">Trades</h3>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>${th('Ticker')}${th('Shares', 'right')}${th('Bought', 'right')}${th('Sold', 'right')}${th('P&amp;L', 'right')}</tr>
    ${d.trades.map(t => `<tr>${td(`<b>${esc(t.symbol)}</b>${t.why ? `<div style="font-size:12px;color:#7a8696;margin-top:2px">${esc(t.why)}</div>` : ''}`)}${td(t.qty, 'right')}${td(`${px(t.buyAvg)}<div style="font-size:11px;color:#7a8696;white-space:nowrap">${timeEt(t.buyAt)}</div>`, 'right')}${td(`${px(t.sellAvg)}<div style="font-size:11px;color:#7a8696;white-space:nowrap">${timeEt(t.sellAt)}</div>`, 'right')}${td(`<b style="color:${color(t.pnl)}">${money(t.pnl, true)}</b><div style="font-size:11px;color:${color(t.pnl)}">${pct(t.pct)}</div>`, 'right')}</tr>`).join('')}
    </table>` : `<p style="margin:22px 0 0;font-size:14px;color:#3b4654">${esc(d.noTradeReason || 'The bot found no setups that passed its rules today.')}</p>`;
  const issues = d.issues.length
    ? `<div style="margin-top:22px;padding:12px 14px;background:#fff4e5;border-left:4px solid #f29900;border-radius:6px;font-size:14px;color:#5c3b00"><b>Needs a look</b><ul style="margin:6px 0 0;padding-left:18px">${d.issues.map(i => `<li style="margin:3px 0">${esc(i)}</li>`).join('')}</ul></div>`
    : `<div style="margin-top:22px;padding:10px 14px;background:#e8f5ee;border-left:4px solid #0f9d58;border-radius:6px;font-size:14px;color:#0b5d35">Everything ran normally. ${d.overnight?.length ? 'Apart from the overnight positions below, the account is flat.' : 'The account is flat (no bot positions left open).'}</div>`;
  const hold = (d.overnight || []).map(o => `<p style="margin:14px 0 0;font-size:14px;color:#3b4654">Holding <b>${esc(o.qty)} ${esc(o.symbol)}</b> overnight on purpose (${esc(o.rule)}, day ${esc(o.day)} of 3 at most). It sells at a ${esc(o.when)} PM check.</p>`).join('');
  const sched = `<h3 style="margin:24px 0 6px;font-size:15px">Schedule</h3><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    ${d.schedule.map(p => `<tr>${td(`<span style="font-family:'Courier New',monospace;color:#7a8696">${esc(p.time)}</span> &nbsp;${esc(p.name)}`, 'left', 'font-size:13px')}${td(`<span style="color:${p.status === 'done' ? '#0f9d58' : p.status === 'skipped' ? '#7a8696' : '#d93025'}">${esc(p.status)}</span>${p.note ? `<span style="color:#7a8696"> · ${esc(p.note)}</span>` : ''}`, 'right', 'font-size:13px')}</tr>`).join('')}
    </table>`;
  const wash = d.washNew.length ? `<p style="margin:18px 0 0;font-size:13px;color:#3b4654">Wash-sale lock added: ${d.washNew.map(l => `<b>${esc(l.symbol)}</b> until ${esc(l.until)}`).join(', ')} (sold below cost, so no re-buys for 31 days).</p>` : '';
  const body = tiles + acct + trades + hold + issues + paperSection(d) + sched + wash +
    `<p style="margin:26px 0 6px"><a href="${DASH}" style="display:inline-block;background:#03a9fc;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:11px 20px;border-radius:8px">Open dashboard</a></p>`;
  const footer = `${test ? 'Test email · ' : ''}P&amp;L uses Robinhood's actual fill prices. Silly Stock Selector · ${esc(d.mode)} mode.`;
  const html = shell({ preheader: `${head}. ${d.trades.map(t => `${t.symbol} ${money(t.pnl, true)}`).join(', ')}`, title: `Daily recap · ${dayLabel(d.date)}`, kicker: '// 4 pm recap', body, footer });
  return { subject, html };
}

// Morning picks for friends (BCC) and Devon. No account values or share counts.
function picksEmail(p, { test = false } = {}) {
  const subject = `${test ? '[Test] ' : ''}Today's stock picks · ${dayLabel(p.date)}`;
  const rows = p.picks.map(k => `<tr>${td(`<b style="font-size:15px">${esc(k.symbol)}</b>${k.why ? `<div style="font-size:13px;color:#5f6b7a;margin-top:3px;line-height:1.4">${esc(k.why)}</div>` : ''}`)}${td(`${px(k.entry)}<div style="font-size:11px;color:#7a8696">${k.filled ? 'filled' : 'limit, waiting'}</div>`, 'right')}${td(k.target ? px(k.target) : '—', 'right')}</tr>`).join('');
  const body = `<p style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#3b4654">The bot placed these orders at <b>${esc(p.time)}</b> before the market opened. It plans to sell everything by <b>10:15 AM ET</b> today.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>${th('Ticker')}${th('Entry', 'right')}${th('Target', 'right')}</tr>${rows}</table>
    ${p.sentiment ? `<p style="margin:16px 0 0;font-size:13px;color:#5f6b7a">Market read: ${esc(p.sentiment)}</p>` : ''}
    <p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#7a8696">This is an automated experiment, not financial advice. The bot holds for about two hours and sells by 10:15 AM ET; prices move fast, and results differ if you buy at another price or hold longer.</p>`;
  const html = shell({ preheader: `Today's picks: ${p.picks.map(k => k.symbol).join(', ')}`, title: `Today's picks · ${dayLabel(p.date)}`, kicker: '// stock selector', body, footer: `${test ? 'Test email · ' : ''}Sent by Devon's Silly Stock Selector.` });
  return { subject, html };
}

// 4 PM note on days the late-selloff rule traded. d = bot.lateData(date)
function lateEmail(d, { test = false } = {}) {
  const t = d.trade;
  const head = t ? `${money(t.pnl, true)} (${pct(t.pct)})` : d.sellPending ? 'sell pending' : 'no fill';
  const subject = `${test ? '[Test] ' : ''}Late ${d.etf} trade ${dayLabel(d.date)}: ${head}`;
  const row = t ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>${th('Ticker')}${th('Shares', 'right')}${th('Bought', 'right')}${th('Sold', 'right')}${th('P&amp;L', 'right')}</tr>
    <tr>${td(`<b>${esc(d.etf)}</b>`)}${td(t.qty, 'right')}${td(`${px(t.buyAvg)}<div style="font-size:11px;color:#7a8696">${timeEt(t.buyAt)}</div>`, 'right')}${td(`${px(t.sellAvg)}<div style="font-size:11px;color:#7a8696">${timeEt(t.sellAt)}</div>`, 'right')}${td(`<b style="color:${color(t.pnl)}">${money(t.pnl, true)}</b><div style="font-size:11px;color:${color(t.pnl)}">${pct(t.pct)}</div>`, 'right')}</tr></table>`
    : `<p style="margin:0;font-size:14px;color:#3b4654">${d.sellPending ? `The bot still holds ${esc(d.held)} ${esc(d.etf)} with a sell order open. If it does not fill, the 11:30 AM close-out check sells it tomorrow.` : `The ${esc(d.etf)} buy did not fill, so no trade was made and the order was cancelled.`}</p>`;
  const why = d.reason ? `<p style="margin:16px 0 0;font-size:14px;line-height:1.5;color:#3b4654">Why it traded: ${esc(d.reason)}</p>` : '';
  const acct = d.accountValue != null ? `<p style="margin:12px 0 0;font-size:14px;color:#3b4654">Account value: <b>${money(d.accountValue)}</b></p>` : '';
  const body = row + why + acct +
    `<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#5f6b7a">Backtest for this rule: about 2–3 trades a month, +0.31% average per trade, 66% winners.</p>` +
    `<p style="margin:22px 0 6px"><a href="${DASH}" style="display:inline-block;background:#03a9fc;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:11px 20px;border-radius:8px">Open dashboard</a></p>`;
  const html = shell({ preheader: `Late-selloff rule: ${d.etf} ${head}`, title: `Late-selloff trade · ${dayLabel(d.date)}`, kicker: '// 4 pm note', body, footer: `${test ? 'Test email · ' : ''}P&amp;L uses Robinhood's actual fill prices. Silly Stock Selector · live mode.` });
  return { subject, html };
}

module.exports = { settings, cleanEmails, claim, unclaim, enqueue, next, notify, status, dailyEmail, picksEmail, lateEmail, EMAIL_RE };
