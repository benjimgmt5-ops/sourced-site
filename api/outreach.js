// Outreach sender. Vercel Cron calls this every 10 minutes (see vercel.json).
// It sends any emails in api/_outreach.json that haven't been sent yet, from the
// verified Sourced. domain, with replies going to the admin inbox. Each email is
// sent once: a record is saved in Blob storage under outreach/sent/<id>.json.
//
// To queue emails, add entries to api/_outreach.json: { "id", "to", "subject", "text" }.
// api/_suppress.json lists addresses (or "@domain") that must never be emailed, e.g. after a "remove" reply.
// Env: RESEND_API_KEY, NOTIFY_FROM (e.g. "Sourced. <hello@wearesourced.co.uk>"),
//      NOTIFY_EMAIL (reply-to, default sourced.admin@gmail.com), BLOB_READ_WRITE_TOKEN.
import { put, list, del } from '@vercel/blob';
import queue from './_outreach.json' with { type: 'json' };
import suppress from './_suppress.json' with { type: 'json' };
import replied from './_replied.json' with { type: 'json' };
import config from './_config.json' with { type: 'json' };
import { finish } from './_footer.js';

// Follow-ups: sent automatically to anyone who hasn't replied (api/_replied.json) or asked to be removed.
const FOLLOWUPS = [
  { step: 'f1', days: 2, after: '' },
  { step: 'f2', days: 7, after: 'f1' }
];
const SIG = "\n\nBest,\n\nBenji\nSourced.\nSee it. Say it. Sourced.\nwww.wearesourced.co.uk | 07590 474421 | sourced.admin@gmail.com\n\nIf you'd rather not hear from us, just reply \"remove\" and we won't contact you again.";
function followText(m, step) {
  const greet = (m.text.split('\n')[0] || 'Hi,').trim();
  const supplier = /^Bookings|^Film and music video bookings|bookings for your/i.test(m.subject) || /Bookings from productions/i.test(m.subject);
  if (step === 'f1') return greet + '\n\n' + (supplier
    ? "Just following up on my note from the other day. We're building our list of partners for upcoming shoots and events, and I'd love to include you. Your first 3 months are free, you set your own rates and you approve every booking.\n\nIt takes two minutes at www.wearesourced.co.uk/partners/ or just reply here."
    : "Just following up on my email from the other day. If you've got any shoots, shows or events coming up, I'd be glad to quote on locations, cars, transport, security or anything else you need, even at short notice.\n\nA brief takes two minutes at www.wearesourced.co.uk, or just reply with what you need.") + SIG;
  return greet + '\n\n' + (supplier
    ? "Last note from me. If working with Sourced. on future bookings is of interest, you can join at www.wearesourced.co.uk/partners/ whenever suits. Thanks for your time."
    : "Last note from me, I promise. Whenever a job comes up that needs a location, hero cars, talent transport or security sorted fast, we're one brief away at www.wearesourced.co.uk. Thanks for your time.") + SIG;
}

const PER_RUN = 5;
const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const replyTo = () => (process.env.NOTIFY_EMAIL || 'sourced.admin@gmail.com').split(',')[0].trim();
const replyToList = () => (config.outreachReplyTo && config.outreachReplyTo.length ? config.outreachReplyTo : [replyTo()]);

function html(text) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const blocks = text.split(/\n{2,}/).map(b => {
    const lines = b.split('\n');
    if (lines.every(l => l.startsWith('- '))) return '<ul style="padding-left:20px;margin:0 0 14px">' + lines.map(l => `<li>${esc(l.slice(2))}</li>`).join('') + '</ul>';
    return `<p style="margin:0 0 14px">${lines.map(esc).join('<br>')}</p>`;
  });
  return `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#000;max-width:600px">${blocks.join('')}</div>`
    .replace(/www\.wearesourced\.co\.uk(\/[A-Za-z0-9\-\/]*)?/g, (u, p) => `<a href="https://www.wearesourced.co.uk${p || ''}" style="color:#000">${u}</a>`);
}

// One-off clean-up: emails that "failed" only because of Resend's sending limit were never sent.
// GET /api/outreach?task=requeue clears those records so the normal runs send them again.
async function requeueLimited(blobs, from = 0) {
  let cleared = 0, checked = 0;
  const start = Date.now();
  blobs = [...blobs].sort((a, b) => a.pathname.localeCompare(b.pathname)).slice(from);
  for (let i = 0; i < blobs.length && Date.now() - start < 20000; i += 25) {
    await Promise.all(blobs.slice(i, i + 25).map(async b => {
      checked++;
      try {
        const d = await fetch(b.url, { cache: 'no-store' }).then(r => r.json());
        if (d.status === 'failed' && /quota|429|rate limit|too many requests/i.test(d.detail || '')) { await del(b.url); cleared++; }
      } catch (_) {}
    }));
  }
  return { from, checked, next: from + checked, remaining: blobs.length - checked, cleared };
}

export default async function handler(req, res) {
  const from = process.env.NOTIFY_FROM;
  if (!process.env.RESEND_API_KEY || !from || /resend\.dev/i.test(from) || !process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(200).json({ ok: false, reason: 'Sender not configured' });
  }
  let blobs = [], cursor;
  do {
    const r = await list({ prefix: 'outreach/sent/', limit: 1000, cursor });
    blobs = blobs.concat(r.blobs); cursor = r.hasMore ? r.cursor : null;
  } while (cursor);
  const task = (req.query && req.query.task) || new URL(req.url, 'http://x').searchParams.get('task');
  if (task === 'stats') {
    // Counts only (no addresses): how many outreach emails were recorded per UK day.
    const byDay = {};
    for (const b of blobs) { const d = new Date(b.uploadedAt).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); byDay[d] = (byDay[d] || 0) + 1; }
    const days = Object.keys(byDay).sort().slice(-7);
    const recent = blobs.filter(b => Date.now() - new Date(b.uploadedAt).getTime() < 2 * 864e5);
    const statuses = {}; const hours = {};
    for (let i = 0; i < recent.length; i += 25) {
      await Promise.all(recent.slice(i, i + 25).map(async b => {
        try { const d = await (await fetch(b.url)).json(); statuses[d.status || '?'] = (statuses[d.status || '?'] || 0) + 1;
          if (d.status === 'failed') { const k = (d.detail || '').slice(0, 80); statuses['why: ' + k] = (statuses['why: ' + k] || 0) + 1; } } catch (e) { statuses.unreadable = (statuses.unreadable || 0) + 1; }
        const h = new Date(b.uploadedAt).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false, day: '2-digit' }); hours[h] = (hours[h] || 0) + 1;
      }));
    }
    let limit = null; try { const lb = (await list({ prefix: 'outreach/limit/' })).blobs[0]; if (lb) limit = await (await fetch(lb.url + '?t=' + Date.now())).json(); } catch (e) {}
    return res.status(200).json({ ok: true, lastSendingLimit: limit, last48h: { statuses, byHour: hours }, totalRecorded: blobs.length, lastRecorded: blobs.map(b => b.uploadedAt).sort().pop() || null, byDay: Object.fromEntries(days.map(d => [d, byDay[d]])) });
  }
  // Pause switch: set "paused": true in api/_config.json to stop all sends and follow-ups.
  if (config.paused) return res.status(200).json({ ok: true, paused: true, sent: 0 });
  if (task === 'requeue') return res.status(200).json({ ok: true, ...(await requeueLimited(blobs, Number((req.query && req.query.from) || new URL(req.url, 'http://x').searchParams.get('from') || 0))) });
  const sentAt = new Map(blobs.map(b => [b.pathname.replace('outreach/sent/', '').replace('.json', ''), new Date(b.uploadedAt).getTime()]));
  const done = new Set(sentAt.keys());
  const blocked = new Set([...suppress, ...replied].map(x => String(x).toLowerCase()));
  const isBlocked = to => { const e = to.toLowerCase(); return blocked.has(e) || blocked.has('@' + e.split('@')[1]); };
  const blockedSuppress = new Set(suppress.map(x => String(x).toLowerCase()));
  const isSuppressed = to => { const e = to.toLowerCase(); return blockedSuppress.has(e) || blockedSuppress.has('@' + e.split('@')[1]); };
  const fresh = queue.filter(m => m.id && !done.has(m.id) && VALID_EMAIL.test(m.to) && (m.priority ? !isSuppressed(m.to) : !isBlocked(m.to)));
  const now = Date.now(), DAY = 864e5;
  const follow = [];
  for (const m of queue) {
    if (!m.id || m.priority || !sentAt.has(m.id) || isBlocked(m.to) || !VALID_EMAIL.test(m.to)) continue;
    for (const f of FOLLOWUPS) {
      const fid = m.id + '-' + f.step;
      if (done.has(fid)) continue;
      const base = f.after ? sentAt.get(m.id + '-' + f.after) : sentAt.get(m.id);
      if (!base || now - sentAt.get(m.id) < f.days * DAY) break;
      follow.push({ id: fid, to: m.to, subject: 'Re: ' + m.subject.replace(/^Re: /, ''), text: followText(m, f.step) });
      break;
    }
  }
  // New emails first, then follow-ups, within the per-run cap.
  // Lead replies (priority: true) go first, then new emails, then follow-ups.
  const todo = [...fresh.filter(m => m.priority), ...fresh.filter(m => !m.priority), ...follow].slice(0, PER_RUN);
  const results = [];
  for (const m of todo) {
    // Claim first, so an overlapping run can't send the same email twice.
    await put(`outreach/sent/${m.id}.json`, JSON.stringify({ to: m.to, subject: m.subject, at: new Date().toISOString(), status: 'sending' }),
      { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true });
    let status = 'sent', detail = '';
    const out = finish(m.text, html, { unsub: !m.priority });
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from, to: [m.to], reply_to: replyToList(), subject: m.subject, text: out.text, html: out.html,
          ...(m.cc ? { cc: [].concat(m.cc) } : {}),
          headers: { ...(m.priority ? {} : { 'List-Unsubscribe': `<mailto:${replyTo()}?subject=remove>` }), ...(m.headers || {}) }
        }),
        signal: AbortSignal.timeout(10000)
      });
      if (!r.ok) { status = 'failed'; detail = (await r.text()).slice(0, 300); if (r.status === 429) { status = 'limit'; await put('outreach/limit/latest.json', JSON.stringify({ at: new Date().toISOString(), detail }), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true }).catch(() => {}); } }
    } catch (e) { status = 'failed'; detail = String(e).slice(0, 300); }
    // Resend's sending limit reached: nothing was sent, so clear the claim (it retries on a later run) and stop this run.
    if (status === 'limit') { await del(`outreach/sent/${m.id}.json`).catch(() => {}); results.push({ id: m.id, to: m.to, status: 'waiting (sending limit)' }); break; }
    await put(`outreach/sent/${m.id}.json`, JSON.stringify({ to: m.to, subject: m.subject, at: new Date().toISOString(), status, detail }),
      { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true });
    results.push({ id: m.id, to: m.to, status });
    await new Promise(r => setTimeout(r, 1500));
  }
  let report = null;
  try { report = await dailyReport(from, blobs, fresh.length - results.length, follow.length); } catch (e) { report = 'error: ' + String(e).slice(0, 200); }
  res.status(200).json({ ok: true, sentNow: results, newWaiting: Math.max(0, fresh.length - results.length), followupsDue: follow.length, report });
}

// Once a day, on the first run after 18:00 UK time, email the admin inbox a summary of today's sends,
// so Benji can see the sender is working without opening Vercel. If this email doesn't arrive, the sender isn't running.
async function dailyReport(from, blobs, waiting, followDue) {
  const tz = 'Europe/London';
  const day = d => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date()));
  if (hour < 18) return null;
  const today = day(new Date());
  const key = `outreach/report/${today}.json`;
  const existing = await list({ prefix: key, limit: 1 });
  if (existing.blobs.length) return 'already sent';
  await put(key, JSON.stringify({ at: new Date().toISOString() }), { access: 'public', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true });
  const todays = blobs.filter(b => day(new Date(b.uploadedAt)) === today);
  let sent = 0, followSent = 0; const failed = [];
  for (const b of todays.slice(0, 200)) {
    const id = b.pathname.replace('outreach/sent/', '').replace('.json', '');
    let rec = {};
    try { rec = await (await fetch(b.url, { cache: 'no-store', signal: AbortSignal.timeout(5000) })).json(); } catch (e) {}
    if (rec.status === 'failed') failed.push(`- ${rec.to || id}: ${(rec.detail || '').slice(0, 120)}`);
    else if (/-f[12]$/.test(id)) followSent++;
    else sent++;
  }
  const queuedToday = queue.filter(m => m.id && m.id.startsWith(today)).length;
  const text = `Sourced. outreach report for ${today}\n\n` +
    `- New contacts queued today: ${queuedToday}\n- New emails sent today: ${sent}\n- Follow-ups sent today: ${followSent}\n- Failed today: ${failed.length}\n- Still waiting to send: ${Math.max(0, waiting)}\n- Follow-ups due: ${followDue}` +
    (failed.length ? `\n\nFailures:\n\n${failed.slice(0, 20).join('\n')}` : '') +
    `\n\nThis report is sent automatically once a day by the website's outreach sender.`;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: replyToList(), subject: `Sourced. outreach: ${sent} sent today, ${failed.length} failed`, text, html: html(text) }),
    signal: AbortSignal.timeout(10000)
  });
  return r.ok ? 'sent' : 'failed: ' + (await r.text()).slice(0, 200);
}
