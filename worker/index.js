// Stop by Stop - Cloudflare Worker.
// Serves the static site (assets) and counts anonymous usage events.
//   POST /api/hit           one event {e, ...fixed fields}; only allow-listed values are kept
//   GET  /admin/stats       7-day summary, tap % by design version and by day, then totals (needs ?key=ADMIN_KEY);
//                           &format=csv to export, &days=N, &v=29 (that version and later), &pod=pm,eve (parts of the day)
//   POST /api/feedback      a rider's letter {text (1-1000 chars), email (optional), page (list | trip id), hp (honeypot), v}; stored in D1 table feedback
//   GET  /admin/feedback    the letters, newest first (needs ?key=ADMIN_KEY)
//   GET  /admin/export      everything, all days, as one JSON download (needs ?key=); &tables=counts,passed,cta_log; &format=csv = counts only
//   GET  / and /og/*        the site, with share_preview counted when a chat app's link-preview fetcher asks (wrangler.toml run_worker_first);
//                           / also gets full canonical/og/JSON-LD addresses and a plain-text block (trips, stations) inside #app for search
//                           /?stop=<line>:<slug> and /?run=<id> get their own og/twitter title, description and og:url (preview(); dates only)
//   GET  /robots.txt, /sitemap.xml   made here so the domain is never hardcoded
//   GET  /api/live?trip=ID  CTA "follow this train" for the trip's run number (runs.json "live"), at most one CTA call per run per 30 s;
//                           keeps the last good answer 10 min so short CTA errors don't blank the train. Needs secret CTA_KEY.
//   GET  /api/ran?trip=ID   when the trip's train really passed each station (from the CTA log), for "ran N min late"
//   GET  /admin/log         raw CTA answers by day and run (needs ?key=); &day=&run= one run; &format=json to export or replay
//   cron every minute       polls CTA for runs whose trips are in their window (logs, passed times) even if nobody is watching
//                           and logs CTA train locations (ttpositions) for those runs as run "<rn>:pos" (test logging, not used by the app)
//                           plus every train on each line with a holiday trip in its window, as run "<line>:line" (finds the
//                           holiday train even under another run number, e.g. Yellow's several 2-car trains on Dec 22)
//   cron daily              deletes counts older than 400 days, CTA log older than 60 days
// Privacy: no cookies, no IDs, no IP addresses, no timestamps finer than the part of day (am, mid, pm, eve, night).
// User agents are checked (bots, link previews), never stored. See docs/research/usage-analytics-additions.md.

const DAILY = '17 9 * * *';
const LINES = ['red', 'blue', 'brown', 'green', 'orange', 'pink', 'purple', 'yellow'];
const MODES = ['timetable', 'live', 'last_seen', 'lost', 'fault'];   // lost: "Lost the signal"; fault: CTA reports a problem. Never remove old values: old rows use them
const pick = list => v => (list.includes(v) ? v : null);
const opt = check => v => (v === undefined || v === null ? '-' : check(v));   // optional field: missing (an old cached app.js) = "-", a bad value still drops the event
const domain = v => (typeof v === 'string' && /^[a-z0-9.-]{0,40}$/.test(v) ? v : null);

// event -> field -> validator (returns the value to keep, or null to drop the whole event)
export const EVENTS = {
  view: { page: pick(['list', 'trip']), ref: domain, w: pick(['s', 'm', 'l']),
    first: opt(pick(['ever', 'today', 'no'])), inst: opt(pick(['y', 'n'])), pin: opt(pick(['y', 'n'])), dim: opt(pick(['0', '1', '2+'])) },
  src: { tag: null },                                    // checked against SRC_TAGS (else "other")
  trip_open: { line: pick(LINES), when: pick(['past', 'today', '1-7d', '8d+']), via: pick(['list', 'card', 'linked', 'direct']), state: opt(pick(['normal', 'glow', 'dim'])) },
  linked_tap: { from: pick(LINES), to: pick(LINES) },
  banner_tap: { mode: pick([...MODES, 'paused']) },
  live_seen: { mode: pick(MODES), reason: pick(['none', 'fault', 'line', 'dest', 'stop']) },
  list_open: {},
  help_open: {},
  dead_tap: { el: pick(['station', 'map', 'train', 'date', 'ticket_text', 'other', 'past_stop', 'dim_text', 'time_chip', 'day_label']) },
  map_use: { line: pick(LINES) },
  js_error: { at: v => (typeof v === 'string' && /^[\w.-]{1,30}:\d{1,6}$/.test(v) ? v : null) },
  pin_set: { line: pick(LINES), act: pick(['set', 'clear', 'change']) },
  card_tap: { line: pick(LINES), state: pick(['live', 'scheduled']) },
  back: { how: pick(['button', 'browser']) },
  cta_follow: { line: pick(LINES) },
  fade_change: { to: pick(['dim', 'hide', 'undim', 'unhide']), why: pick(['clock', 'done', 'next_leg', 'live']) },
  engaged: { page: pick(['list', 'trip']) },
  share: { page: pick(['list', 'trip', 'stop']), line: opt(pick(LINES)) },   // the Share button (Dec 13); shared links come back as src tag "share". stop (Dec 15): page 1 with a pinned stop, its line only, never the station
  feedback_open: { page: pick(['list', 'trip']) },       // the letter opened; counts only, never the words
  feedback_sent: { page: pick(['list', 'trip']) },
};                                                       // share_preview is counted by the Worker only, so it isn't here: /api/hit drops it

// design version (config.json "version"): digits and dots, up to 8 characters; anything else (or none) counts as "other"
export const ver = v => (typeof v === 'string' && /^[0-9.]{1,8}$/.test(v) ? v : 'other');

// Returns {event, key} to count, or null to drop. key = "field=value|..." in a fixed order, then "|pod=<part of day>", always ending in "|v=<version>".
export function clean(body, srcTags = [], country = '', part = '') {
  if (!body || typeof body !== 'object' || !Object.hasOwn(EVENTS, body.e)) return null;
  const spec = EVENTS[body.e], parts = [];
  for (const [f, check] of Object.entries(spec)) {
    let v = body[f];
    if (body.e === 'src' && f === 'tag') v = typeof v === 'string' && srcTags.includes(v) ? v : 'other';
    else { v = check(v); if (v === null || v === undefined) return null; }
    parts.push(`${f}=${v}`);
  }
  if (body.e === 'view' && /^[A-Z]{2}$/.test(country)) parts.push(`c=${country}`);
  if (part) parts.push(`pod=${part}`);
  parts.push(`v=${ver(body.v)}`);
  return { event: body.e, key: parts.join('|') };
}

// service day in Chicago time, so a late-evening ride counts on the right day
export const day = (d = new Date(Date.now())) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
// part of day in Chicago: a bucket, not a timestamp
export const PODS = ['am', 'mid', 'pm', 'eve', 'night'];
export const pod = (d = new Date(Date.now())) => { const h = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', hour: '2-digit' }).format(d);
  return h < 5 || h >= 21 ? 'night' : h < 11 ? 'am' : h < 14 ? 'mid' : h < 17 ? 'pm' : 'eve'; };

// crawlers and headless browsers (same list as the app's own check); "Cubot" is a phone brand
export const isBot = ua => /HeadlessChrome|bot|crawl|spider|Lighthouse/i.test(String(ua || '').replace(/cubot/gi, ''));
// the app whose link-preview fetcher this is, or '' (people and search engines). iMessage says it is Facebook and Twitter at once.
export function previewApp(ua) {
  ua = String(ua || '');
  return /facebookexternalhit.*Twitterbot/i.test(ua) || /Applebot/i.test(ua) ? 'apple' : /WhatsApp\//i.test(ua) ? 'whatsapp' : /facebookexternalhit/i.test(ua) ? 'facebook'
    : /Slackbot|Slack-ImgProxy/i.test(ua) ? 'slack' : /Discordbot/i.test(ua) ? 'discord' : /TelegramBot/i.test(ua) ? 'telegram' : /Twitterbot/i.test(ua) ? 'x' : /LinkedInBot/i.test(ua) ? 'linkedin'
    : /SkypeUriPreview|redditbot|Pinterestbot|Snapchat.*bot|Embedly|Iframely|Bluesky|Mastodon|LinkPreview/i.test(ua) ? 'other' : '';
}
const isHome = p => p === '/' || p === '/index.html';
const count = (env, event, key) => env.DB.prepare('INSERT INTO counts (day, event, k, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, event, k) DO UPDATE SET n = n + 1').bind(day(), event, key).run();
// a shared link seen by a preview fetcher: app, and whether it took the page or the picture (one share often asks for both; stats count the larger)
async function sharePreview(url, app, env) {
  try { const cfg = await getAsset(env, url.origin, '/config.json').catch(() => ({}));
    await count(env, 'share_preview', `app=${app}|what=${isHome(url.pathname) ? 'page' : 'image'}|pod=${pod()}|v=${ver(cfg.version)}`);
  } catch (e) { /* counting never breaks the page */ }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/hit') {
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const text = await req.text();
      if (text.length > 400) return new Response(null, { status: 413 });
      let body; try { body = JSON.parse(text); } catch (e) { return new Response(null, { status: 400 }); }
      const tags = String(env.SRC_TAGS || '').split(',').map(s => s.trim()).filter(Boolean);
      const c = isBot(req.headers.get('user-agent')) ? null : clean(body, tags, (req.cf && req.cf.country) || '', pod());
      if (c && env.DB) await count(env, c.event, c.key);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/feedback') return feedback(req, env);
    if (url.pathname === '/admin/feedback') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Not found', { status: 404 });
      return letters(env);
    }
    if (url.pathname === '/api/live') return live(url, env);
    if (url.pathname === '/api/ran') return ran(url, env);
    if (url.pathname === '/admin/log') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Not found', { status: 404 });
      return logPage(url, env);
    }
    if (url.pathname === '/admin/stats') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Not found', { status: 404 });
      return stats(url, env);
    }
    if (url.pathname === '/admin/export') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Forbidden', { status: 403 });
      return exportAll(url, env);
    }
    // me=1 (the owner testing a pasted link, Dec 15): served as usual, never counted; the page's og:image carries it too, so the picture isn't counted either
    const me = url.searchParams.get('me') === '1';
    const app = req.method === 'GET' && env.DB && !me && (isHome(url.pathname) || url.pathname.startsWith('/og/')) ? previewApp(req.headers.get('user-agent')) : '';
    if (app) { const p = sharePreview(url, app, env); if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p; }
    if (url.pathname === '/robots.txt') return new Response(robots(url.origin), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'max-age=3600' } });
    if (url.pathname === '/sitemap.xml') return new Response(sitemap(url.origin), { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'max-age=3600' } });
    const res = await env.ASSETS.fetch(req);
    if (isHome(url.pathname)) {
      const block = req.method === 'GET' ? await homeBlock(env, url.origin).catch(() => '') : '';
      const pv = req.method === 'GET' && (url.searchParams.has('stop') || url.searchParams.has('run')) ? await homePreview(env, url).catch(() => null) : null;
      return shareLinks(res, url.origin, block, pv, me);
    }
    return res;
  },
  async scheduled(event, env) {
    if (event.cron === DAILY) {           // keep counts about 13 months, the CTA log 60 days
      if (!env.DB) return;
      await env.DB.prepare('DELETE FROM counts WHERE day < ?').bind(day(new Date(Date.now() - 400 * 864e5))).run();
      await env.DB.prepare('DELETE FROM cta_log WHERE day < ?').bind(day(new Date(Date.now() - 60 * 864e5))).run();
      await env.DB.prepare('DELETE FROM passed WHERE day < ?').bind(day(new Date(Date.now() - 400 * 864e5))).run();
      await env.DB.prepare('DELETE FROM feedback WHERE day < ?').bind(day(new Date(Date.now() - 400 * 864e5))).run().catch(() => {});
      return;
    }
    await pollDue(env);                   // every minute
  },
};

// "line=brown|v=13" -> {v: "13", rest: "line=brown"}; rows counted before versions existed have no v ("-")
export const splitV = k => { const p = String(k).split('|'), i = p.findIndex(x => x.startsWith('v='));
  return i < 0 ? { v: '-', rest: k } : { v: p[i].slice(2), rest: p.filter((x, j) => j !== i).join('|') }; };

// one counts row -> its version, part of day and fields ("-" where an old row has none)
const fieldsOf = r => { const { v, rest } = splitV(r.k), f = Object.fromEntries(rest.split('|').filter(Boolean).map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }));
  return { v, pod: f.pod || '-', f, fields: rest.split('|').filter(x => !x.startsWith('pod=')).join('|') }; };

// everything the stats page shows, added up for one group of rows (a version, a day, a week)
const blank = () => ({ views: 0, fromList: 0, card: 0, trips: 0, today: 0, dimOpen: 0, map: 0, dead: 0, el: {}, help: 0, back: 0, pinSet: 0, pinY: 0, pinN: 0,
  ever: 0, again: 0, firstNo: 0, engaged: 0, live: {}, inst: 0, err: 0, src: {}, share: {}, fade: {}, why: {}, podV: {}, podT: {} });
const inc = (o, k, n) => { o[k] = (o[k] || 0) + n; };
function add(t, r, p = fieldsOf(r)) {
  const { f } = p, n = r.n;
  if (r.event === 'view') {
    if (f.page === 'list') { t.views += n; if (f.pin === 'y') t.pinY += n; if (f.pin === 'n') t.pinN += n; }
    if (f.first === 'ever') t.ever += n; if (f.first === 'today') t.again += n; if (f.first === 'no') t.firstNo += n;
    if (f.first === 'ever' || f.first === 'today') { inc(t.podV, p.pod, n); if (f.inst === 'y') t.inst += n; }
  }
  if (r.event === 'trip_open') { t.trips += n; inc(t.podT, p.pod, n); if (f.when === 'today') t.today += n; if (f.state === 'dim') t.dimOpen += n;
    if (f.via === 'list' || f.via === 'card') t.fromList += n;      // before v32 a stop card tap counted as "list": keep tap % comparable
    if (f.via === 'card') t.card += n; }
  if (r.event === 'map_use') t.map += n;
  if (r.event === 'dead_tap') { t.dead += n; inc(t.el, f.el, n); }
  if (r.event === 'help_open') t.help += n;
  if (r.event === 'back') t.back += n;
  if (r.event === 'pin_set' && f.act === 'set') t.pinSet += n;
  if (r.event === 'engaged') t.engaged += n;
  if (r.event === 'live_seen') inc(t.live, f.mode, n);
  if (r.event === 'js_error') t.err += n;
  if (r.event === 'src') inc(t.src, f.tag, n);
  if (r.event === 'fade_change') { inc(t.fade, f.to, n); inc(t.why[f.to] = t.why[f.to] || {}, f.why, n); }
  if (r.event === 'share_preview') inc(t.share[r.day + '|' + f.app] = t.share[r.day + '|' + f.app] || {}, f.what, n);
  return t;
}
const total = rows => rows.reduce((t, r) => add(t, r), blank());
// visitors who hadn't been counted that day; null = not measured (nothing in these rows says "first")
const visitors = t => (t.ever + t.again + t.firstNo ? t.ever + t.again : null);
// shares by app: one share asks for the page, the picture or both, so each day and app counts the larger of the two (a floor)
export function shares(t) { const by = {}; for (const [k, w] of Object.entries(t.share)) inc(by, k.split('|')[1], Math.max(...Object.values(w))); return by; }
const sum = o => Object.values(o).reduce((a, b) => a + b, 0), top = o => Object.entries(o).sort((a, b) => b[1] - a[1]);

// per version and per day
export function summary(rows) {
  const byV = {}, byD = {};
  for (const r of rows) { const p = fieldsOf(r); add(byV[p.v] = byV[p.v] || blank(), r, p); add(byD[r.day] = byD[r.day] || blank(), r, p); }
  return { byV, byD };
}

const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const cmpV = (a, b) => a.localeCompare(b, 'en', { numeric: true });
// the last 7 days against the 7 before: [{name, now, was, unit}], and one line of text to copy
export function week(rows, today = day()) {
  const part = (from, to) => total(rows.filter(r => r.day >= from && r.day <= to)), t = part(addDays(today, -6), today), w = part(addDays(today, -13), addDays(today, -7));
  const rate = (a, b) => (b ? Math.round(100 * a / b) : null), line = (name, f, unit = '') => ({ name, now: f(t), was: f(w), unit });
  const src = x => (top(x.src)[0] || [null])[0], by = shares(t);
  const lines = [line('Visitor-days (real)', visitors), line('Returning share', x => rate(x.again, x.again + x.ever), '%'), line('Engaged visits', x => visitors(x) == null ? null : x.engaged), line('Trips opened', x => x.trips),
    line('Trips followed live', x => x.live.live || 0), { ...line('Shares (at least)', x => sum(shares(x))), note: top(by).map(([a, n]) => a + ' ' + n).join(', ') }, line('Saved to home screen', x => visitors(x) == null ? null : x.inst),
    line('Top source', src), line('Errors per 100 visits', x => rate(x.err, visitors(x)))];
  const d = x => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(x + 'T12:00:00Z')), a = d(addDays(today, -6)), b = d(today);
  const v = i => lines[i].now ?? '–', range = a.split(' ')[0] === b.split(' ')[0] ? `${a}–${b.split(' ')[1]}` : `${a} – ${b}`;
  return { lines, text: `${range}: ${v(0)} visitors (${v(1)}% returning), ${v(2)} engaged, ${v(3)} trips opened, ${v(4)} followed live, ${v(5)} shares. Top source: ${v(7) === '–' ? 'none' : v(7)}.` };
}

const CSV = { 'content-type': 'text/csv', 'x-robots-tag': 'noindex' };
function csv(rows) {
  const q = v => `"${String(v).replace(/"/g, '""')}"`;
  return 'day,pod,v,event,fields,count\n' + rows.map(r => { const p = fieldsOf(r); return [r.day, p.pod, p.v, r.event, p.fields, r.n].map(q).join(','); }).join('\n');
}

// everything, all days: {exported_at, version_of_export, tables: {counts, passed, cta_log}, rows: {table: how many}}. Streamed page by page
// (by rowid, so rows the timer adds meanwhile can't shift a page); a cut-off download isn't valid JSON, so it can't pass for a full one.
const TABLES = { counts: 5000, passed: 5000, cta_log: 1000, feedback: 1000 };   // rows per page: cta_log rows are big (D1 answers stay well under 50 MB)
function exportAll(url, env) {
  const want = (url.searchParams.get('tables') || '').split(',').filter(t => Object.hasOwn(TABLES, t)), csvOut = url.searchParams.get('format') === 'csv', enc = new TextEncoder();
  const list = csvOut ? ['counts'] : want.length ? want : Object.keys(TABLES), rows = {}; let i = 0, last = 0, started = false;
  const next = async () => { const t = list[i], { results } = await env.DB.prepare(`SELECT rowid AS _r, * FROM ${t} WHERE rowid > ? ORDER BY rowid LIMIT ${TABLES[t]}`).bind(last).all();
    if (results.length) last = results[results.length - 1]._r;
    return { t, end: results.length < TABLES[t], out: results.map(({ _r, ...r }) => r) }; };
  const body = new ReadableStream({ async pull(c) {
    const { t, end, out } = await next(); let s = '';
    if (csvOut) { const x = csv(out); s = (started ? x.slice(x.indexOf('\n') + 1) : x) + (end || !out.length ? '' : '\n'); started = true; }
    else {
      if (!started) { s = `{"exported_at":${JSON.stringify(new Date().toISOString())},"version_of_export":1,"tables":{`; started = true; }
      if (rows[t] === undefined) { s += (i ? ',' : '') + `"${t}":[`; rows[t] = 0; }
      for (const r of out) s += (rows[t]++ ? ',\n' : '\n') + JSON.stringify(r);
      if (end) s += ']';
    }
    if (end) { i++; last = 0; }
    const over = i >= list.length; if (over && !csvOut) s += `},"rows":${JSON.stringify(rows)}}`;
    c.enqueue(enc.encode(s)); if (over) c.close();
  } });
  const name = `stop-by-stop-${csvOut ? 'counts-all' : 'export'}-${day()}`;
  return new Response(body, { headers: { ...(csvOut ? CSV : { 'content-type': 'application/json', 'x-robots-tag': 'noindex' }), 'content-disposition': `attachment; filename="${name}.${csvOut ? 'csv' : 'json'}"` } });
}

async function stats(url, env) {
  const P = url.searchParams, days = Math.min(400, Math.max(1, +P.get('days') || 30)), today = day(), since = day(new Date(Date.now() - days * 864e5));
  const minV = /^[0-9.]{1,8}$/.test(P.get('v') || '') ? P.get('v') : '', pods = (P.get('pod') || '').split(',').filter(x => PODS.includes(x));
  const from = addDays(today, -13), { results } = await env.DB.prepare('SELECT day, event, k, n FROM counts WHERE day >= ? ORDER BY event, k, day').bind(since < from ? since : from).all();
  const keep = results.filter(r => { const p = fieldsOf(r); return (!minV || (/^[0-9.]+$/.test(p.v) && cmpV(p.v, minV) >= 0)) && (!pods.length || pods.includes(p.pod)); });
  const rows = keep.filter(r => r.day >= since);
  if (P.get('format') === 'csv') return new Response(csv(rows), { headers: { ...CSV, 'content-disposition': `attachment; filename="stop-by-stop-counts-${today}.csv"` } });
  const firstDay = {}; for (const r of (await env.DB.prepare('SELECT k, MIN(day) AS d FROM counts GROUP BY k').all()).results) { const { v } = splitV(r.k); if (!firstDay[v] || r.d < firstDay[v]) firstDay[v] = r.d; }
  const runs = await getAsset(env, url.origin, '/data/runs.json').then(j => j.runs || [], () => []), train = new Set(runs.map(r => r.date));
  return new Response(statsPage({ rows, wk: week(keep, today), days, key: P.get('key'), minV, pods, firstDay, train }), { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } });
}

function statsPage({ rows, wk, days, key, minV, pods, firstDay, train }) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = (a, b) => (b ? Math.round(100 * a / b) + ' %' : '–'), dash = v => (v == null ? '–' : v), small = s => (s ? `<br><small>${esc(s)}</small>` : '');
  const { byV, byD } = summary(rows);
  const vSort = Object.keys(byV).sort((a, b) => (a === '-' || a === 'other') - (b === '-' || b === 'other') || cmpV(b, a)), dSort = Object.keys(byD).sort().reverse();
  const table = (title, cols, body, note = '') => `<h2>${title}</h2>${note ? `<p><small>${note}</small></p>` : ''}<div class="t"><table><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr>${body.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>`;
  const tap = t => [t.views, t.fromList, pct(t.fromList, t.views)], list = o => top(o).map(([e, n]) => e + ' ' + n).join(', ');
  const known = t => t.pinY + t.pinN > 0;   // counted since version 32: older versions show "–", not 0
  const change = ({ now, was, unit }) => (typeof now !== 'number' || typeof was !== 'number' ? '' : unit === '%' ? `${now - was > 0 ? '+' : ''}${now - was} pts` : !was ? '' : `${now - was > 0 ? '+' : ''}${Math.round(100 * (now - was) / was)} %`);
  const val = (v, unit) => (v == null ? '–' : esc(v) + (unit ? ' ' + unit : ''));
  const sumT = table('Last 7 days', ['', 'last 7 days', '7 days before', 'change'], wk.lines.map(l => [esc(l.name) + small(l.note), val(l.now, l.unit), val(l.was, l.unit), change(l) || '–'])) + `<p class="copy">${esc(wk.text)}</p>
<p><small>Visitor-days: each browser once a day. The same person in two browsers counts twice; private tabs and cleared storage look new. Days before version 32 show –. Shares are a floor: apps reuse a preview for days.</small></p>`;
  const ver = !vSort.length ? '' : table('By version', ['version', 'first day', 'list views', 'opened from list', 'tap %'], vSort.map(v => [esc(v), esc(firstDay[v] || '–'), ...tap(byV[v])]), 'Opened from list includes the stop card.')
    + table('What riders do, by version', ['version', 'picked a stop', 'card → trip', 'back', 'help', 'dead taps per 100', 'dim opens'], vSort.map(v => { const t = byV[v], k = known(t);
      return [esc(v), k ? pct(t.pinSet, t.views) : '–', k ? pct(t.card, t.pinY) : '–', k ? pct(t.back, t.trips) : '–', pct(t.help, t.views), t.views ? Math.round(100 * t.dead / t.views) : '–', k ? `${t.dimOpen} (${pct(t.dimOpen, t.today)})` : '–']; }),
      'Picked a stop, help and dead taps: of list views. Card → trip: of list views with a stop picked. Back: of trips opened. Dim opens: of today’s trips opened.')
    + table('Map and dead taps by version', ['version', 'trips opened', 'map_use', 'map %', 'dead taps'], vSort.map(v => { const t = byV[v]; return [esc(v), t.trips, t.map, pct(t.map, t.trips), t.dead + small(list(t.el))]; }))
    + table('Live states by version', ['version', 'today’s trips opened', 'live', 'last seen', 'lost', 'fault', 'timetable'], vSort.map(v => { const t = byV[v];
      return [esc(v), t.today, ...['live', 'last_seen', 'lost', 'fault', 'timetable'].map(m => pct(t.live[m] || 0, t.today))]; }), 'Of today’s trips opened. Live, last seen and timetable: after 30 seconds on the page. Lost and fault: any time on the page.')
    + table('By day', ['day', 'list views', 'opened from list', 'tap %', 'visitor-days', 'engaged'], dSort.map(d => { const t = byD[d], n = visitors(t); return [esc(d) + (train.has(d) ? '<br><small>train day</small>' : ''), ...tap(t), dash(n), n == null ? '–' : t.engaged]; }))
    + table('Part of day: visitor-days / trips opened', ['day', 'am<br>5–11', 'mid<br>11–2', 'pm<br>2–5', 'eve<br>5–9', 'night<br>9–5'], dSort.filter(d => PODS.some(p => byD[d].podV[p] || byD[d].podT[p])).map(d => [esc(d) + (train.has(d) ? '<br><small>train day</small>' : ''), ...PODS.map(p => `${byD[d].podV[p] || 0} / ${byD[d].podT[p] || 0}`)]), 'Chicago time. Counted since version 32.')
    + table('Finished tickets on page 1', ['day', 'dim', 'hide', 'undim', 'unhide'], dSort.filter(d => sum(byD[d].fade)).map(d => [esc(d), ...['dim', 'hide', 'undim', 'unhide'].map(x => (byD[d].fade[x] || 0) + small(list(byD[d].why[x] || {})))]), 'Undim and unhide = we were wrong. If unhide rises, the 60-minute rule is too eager.');
  const by = {};
  for (const r of rows) { const t = (by[r.event] = by[r.event] || {}); t[r.k] = (t[r.k] || 0) + r.n; }
  const tables = Object.entries(by).map(([ev, t]) => `<h2>${esc(ev)} <small>${sum(t)}</small></h2><table>` +
    top(t).map(([k, n]) => `<tr><td class="k">${esc(k || '(all)')}</td><td>${n}</td></tr>`).join('') + '</table>').join('');
  const K = encodeURIComponent(key), link = (o, txt) => { const q = new URLSearchParams({ days, ...(minV ? { v: minV } : {}), ...(pods.length ? { pod: pods.join(',') } : {}), ...o }); for (const [k, v] of [...q]) if (!v) q.delete(k); return `<a href="?key=${K}&amp;${esc(q)}">${txt}</a>`; };
  const on = [minV ? `version ${minV} and later` : '', pods.length ? `part of day ${pods.join(', ')}` : ''].filter(Boolean).join(' · ');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Stop by Stop counts</title>
<style>body{font:16px/1.4 system-ui,sans-serif;background:#F1EBDD;color:#1E1A14;max-width:760px;margin:0 auto;padding:20px}h2{margin:26px 0 6px;font-size:18px}small{color:#5A5143}p{margin:8px 0}
.t{overflow-x:auto}table{border-collapse:collapse;width:100%}td,th{padding:5px 6px;border-bottom:1px dashed #BDB19A;vertical-align:top}th{text-align:left;font-size:13px;color:#5A5143}td:last-child{text-align:right;font-family:monospace}th:last-child{text-align:right}td small{font-family:system-ui,sans-serif}td.k{overflow-wrap:anywhere}.copy{background:#FBF7EC;padding:10px;user-select:all}a{color:#1E1A14}</style>
<h1>Counts, last ${days} days</h1><p><a href="/admin/export?key=${K}"><b>Download everything (JSON)</b></a></p>
<p>Totals per event and value. No personal data is stored. ${link({ format: 'csv' }, 'Download CSV (per day)')} · ${link({ days: 7 }, '7 days')} · ${link({ days: 30 }, '30 days')} · ${link({ days: 400 }, 'all')} · ${link({ pod: 'pm,eve' }, 'train hours')}</p>
${on ? `<p>Showing only ${esc(on)}. ${link({ v: '', pod: '' }, 'Show everything')}</p>` : ''}${sumT}${ver}${ver ? '<h2>All events</h2>' : ''}${tables || '<p>No counts yet.</p>'}`;
}


// ---------- live relay, CTA log, timer ----------
const J = (o, ttl = 15) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` } });
const tzOff = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(ms).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms; };
export const chicagoMs = s => { const g = Date.parse(s + 'Z'); return g - tzOff(g); };            // CTA local "YYYY-MM-DDTHH:MM:SS" -> epoch ms
export const chiLocal = (ms = Date.now()) => new Date(ms + tzOff(ms)).toISOString().slice(0, 19);  // epoch ms -> Chicago local, same format
const getAsset = async (env, base, p) => (await env.ASSETS.fetch(new Request(new URL(p, base)))).json();
// a trip is tracked with its own "live" {run, date}, else its "ctaRun" (or config ctaRun) on the trip's date; "ctaRun": "" turns it off
// a time window (runs.json kind "window": every Yellow train on Dec 22): no single train, so no run number; depart / from / to and the last
// departure (until) come from its ends, as winRuns() in app.js does. Unknown kinds and broken windows are left out.
const HMOK = /^([01]\d|2[0-3]):[0-5]\d$/;
export const runsOf = j => ((j && j.runs) || []).filter(r => r.kind == null || (r.kind === 'window' && Array.isArray(r.ends) && r.ends.length > 0 && r.ends.every(e => e && e.station && e.toward && HMOK.test(e.from) && HMOK.test(e.until) && e.from < e.until)))
  .map(r => r.kind == null ? r : { ...r, ctaRun: '', live: undefined, depart: r.ends.map(e => e.from).sort()[0], until: r.ends.map(e => e.until).sort().pop(), from: r.from || r.ends[0].station, to: r.to || r.ends[0].toward });
const loadRuns = async (env, base) => { const runs = runsOf(await getAsset(env, base, '/data/runs.json')), cfg = await getAsset(env, base, '/config.json').catch(() => ({}));
  return runs.map(r => { const rn = r.ctaRun ?? cfg.ctaRun; return r.live || !rn ? r : Object.assign({}, r, { live: { run: String(rn), date: r.date } }); }); };
const hm = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s)))].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');

// quick flags so odd answers stand out in the log browser
export function flags(status, j) {
  if (status !== 200) return 'http:' + status;
  const c = (j && j.ctatt) || {}, f = [], eta = [].concat(c.eta || []);
  if (!j) f.push('notjson');
  if (c.errCd && c.errCd !== '0') f.push('err:' + c.errCd);
  if (eta.length) {
    const t = eta.map(e => e.arrT); if (t.some((x, i) => i && x < t[i - 1])) f.push('unsorted');
    const rts = [...new Set(eta.map(e => e.rt).filter(Boolean))]; if (rts.length > 1) f.push('lines:' + rts.join('+'));
    if (eta.every(e => e.isSch === '1')) f.push('sched');
    if (eta.some(e => e.isFlt === '1')) f.push('fault');
    f.push('n=' + eta.length);
  }
  return f.join(' ');
}
const ODD = /http:|notjson|notpb|unsorted|lines:|fault|notours|wrongroute/; // notours: a line's trains logged, our run not among them; wrongroute: GTFS puts our run on another line

async function logAnswer(env, rn, trips, src, status, ms, raw, note) {
  const at = chiLocal(), d = at.slice(0, 10), h = await sha(status + raw.replace(/"tmst":"[^"]*"/, ''));
  const prev = await env.DB.prepare('SELECT id, hash FROM cta_log WHERE day = ? AND run = ? ORDER BY id DESC LIMIT 1').bind(d, rn).first();
  if (prev && prev.hash === h) return env.DB.prepare('UPDATE cta_log SET repeats = repeats + 1, last_at = ? WHERE id = ?').bind(at, prev.id).run();
  return env.DB.prepare('INSERT INTO cta_log (at, last_at, day, run, trips, src, status, ms, hash, note, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(at, at, d, rn, trips, src, status, ms, h, note, raw.slice(0, 30000)).run();
}

// when CTA made the oldest prediction in its answer (prdt, Chicago local) as epoch ms, or null. CTA keeps resending an old prediction with
// a new tmst (Dec 9: 4:53 answers made 4:45), sometimes mixed with newer ones for later stops, so freshness is judged by the oldest,
// not by when we asked (time audit F4).
export const madeMs = eta => { const t = eta.map(e => e.prdt).filter(Boolean).sort()[0]; return t ? chicagoMs(t) : null; };
// seconds since the prediction was made (prdt), else since CTA answered (tmst); on the server clock
export const ageOf = (d, nowMs = Date.now()) => Math.max(0, Math.round((nowMs - (d.prdtMs || d.tmstMs)) / 1000));

// one CTA call: logged exactly as received, then reduced to what the app needs
async function callCTA(env, rn, trips, src) {
  const t0 = Date.now(); let status = 0, raw = '', j = null;
  try {
    const r = await fetch(`https://lapi.transitchicago.com/api/1.0/ttfollow.aspx?key=${encodeURIComponent(env.CTA_KEY)}&runnumber=${encodeURIComponent(rn)}&outputType=JSON`);
    status = r.status; raw = await r.text(); try { j = JSON.parse(raw); } catch (e) { /* kept raw */ }
  } catch (e) { raw = String(e).slice(0, 200); }
  if (env.DB) await logAnswer(env, rn, trips, src, status, Date.now() - t0, raw, flags(status, j)).catch(() => {});
  if (status !== 200 || !j) return { ok: false, err: 'cta' };
  const c = j.ctatt || {};
  if (c.errCd && c.errCd !== '0') return { ok: false, err: 'notrun' };          // CTA answers an error when the run is not in service
  const eta = [].concat(c.eta || []).map(e => ({ staNm: e.staNm, arrT: e.arrT, prdt: e.prdt, isApp: e.isApp, isSch: e.isSch, isDly: e.isDly, isFlt: e.isFlt, rt: e.rt, destNm: e.destNm }));
  return eta.length ? { ok: true, tmstMs: chicagoMs(c.tmst), prdtMs: madeMs(eta), eta } : { ok: false, err: 'notrun' };
}

// a station that was listed and due, and is gone from the next answer, has been passed
async function recordPassed(env, rn, prev, cur) {
  if (!env.DB || !prev || !prev.ok || !cur.ok) return;
  const still = new Set(cur.eta.map(e => e.staNm)), now = chiLocal();
  for (const e of prev.eta) if (!still.has(e.staNm) && e.arrT <= now)
    await env.DB.prepare('INSERT OR IGNORE INTO passed (day, run, station, at) VALUES (?, ?, ?, ?)').bind(now.slice(0, 10), rn, e.staNm, e.arrT).run();
}

// latest answer for a run: from the shared store if under 30 s old, else one CTA call (riders and the timer share it)
async function fresh(env, rn, trips, src) {
  const t = Date.now(), row = env.DB ? await env.DB.prepare('SELECT * FROM live_cache WHERE run = ?').bind(rn).first() : null;
  if (row && t - row.now_ms < 30000) return JSON.parse(row.now_data);
  let d = await callCTA(env, rn, trips, src), keep = d.ok;
  const last = row && row.last_data && t - row.last_ms < 600000 ? JSON.parse(row.last_data) : null;
  if (d.ok) await recordPassed(env, rn, last, d).catch(() => {});
  else if (d.err === 'cta' && last) d = last;                                   // short CTA trouble: serve the last good answer
  if (env.DB) await env.DB.prepare(`INSERT INTO live_cache (run, now_ms, now_data, last_ms, last_data) VALUES (?1, ?2, ?3, ?2, ?3)
      ON CONFLICT(run) DO UPDATE SET now_ms = ?2, now_data = ?3, last_ms = CASE WHEN ?4 THEN ?2 ELSE last_ms END, last_data = CASE WHEN ?4 THEN ?3 ELSE last_data END`)
    .bind(rn, t, JSON.stringify(d), keep ? 1 : 0).run();
  return d;
}

async function live(url, env) {
  const runs = await loadRuns(env, url), run = runs.find(r => r.id === url.searchParams.get('trip'));
  if (!run || !run.live || !run.live.run) return J({ ok: false, err: 'norun' }, 300);
  if (run.live.date !== day()) return J({ ok: false, err: 'notoday' }, 300);
  if (!env.CTA_KEY) return J({ ok: false, err: 'nokey' }, 60);
  const trips = runs.filter(r => r.live && r.live.run === run.live.run && r.live.date === run.live.date).map(r => r.id).join(',');
  const d = await fresh(env, run.live.run, trips, 'relay');
  // age (of CTA's prediction, prdt) is measured here, on the server clock, so a phone set to another time zone still gets it right
  return J(d.ok ? { ok: true, ageSec: ageOf(d), eta: d.eta } : { ok: false, err: d.err }, 10);
}

// when the train actually passed each station, worked out from the logged CTA answers (repeat passes kept, unlike the passed table;
// reworked from the Dec 8 log): each answer sorted by time;
// a stop listed ahead of the next answer's soonest stop (by name, else by time), and due by then (+1 min), has been passed, at its last predicted time
// (no earlier than that answer, no later than the next one). Matched by order and time, not by name: one answer lists both legs of a
// round trip (Pink: Clinton, Morgan, Ashland twice), and repeats are kept (Clark/Lake each time the train comes back).
// A cut-short answer (Dec 8 3:30 PM: 7 stops between answers of ~18) and a lone "not in service" mid-trip tell nothing: skipped
// when they have under 60% of the stops of both the answer before and the one after (within 2.5 min). Out of service = all due stops passed.
// CTA trouble (non-200) tells nothing and is skipped.
export function passings(rows) {
  const A = [];
  for (const r of rows) {
    if (r.status !== 200) continue;
    let c; try { c = (typeof r.body === 'string' ? JSON.parse(r.body) : r.body || {}).ctatt || {}; } catch (e) { continue; }   // not JSON
    const eta = c.errCd && c.errCd !== '0' ? [] : [].concat(c.eta || []).filter(e => e && e.isFlt !== '1' && e.arrT);
    A.push({ at: r.at, last: r.last_at || r.at, eta: eta.map((e, i) => [e, i]).sort((x, y) => x[0].arrT < y[0].arrT ? -1 : x[0].arrT > y[0].arrT ? 1 : x[1] - y[1]).map(x => x[0]) });
  }
  const out = [], sec = t => Date.parse(t + 'Z') / 1000, plus = (t, s) => new Date((sec(t) + s) * 1000).toISOString().slice(0, 19);
  let P = null;
  A.forEach((a, i) => {
    const n = a.eta.length, nx = A[i + 1];
    if (P && n < 0.6 * P.eta.length && nx && n < 0.6 * nx.eta.length && sec(nx.at) - sec(a.last) <= 150) return;   // cut short: skip
    if (P) {
      const f = a.eta[0], m = f ? P.eta.findIndex(e => e.staNm === f.staNm) : -1, lim = plus(a.at, 60);
      const k = !f ? P.eta.length : m >= 0 ? m : P.eta.filter(e => e.arrT < f.arrT).length;   // the soonest stop now; not listed before: by time
      for (const e of P.eta.slice(0, k)) if (e.arrT <= lim) out.push([e.staNm, (e.arrT < P.last ? P.last : e.arrT > a.at ? a.at : e.arrT).slice(11, 19)]);
    }
    P = a;
  });
  return out;
}

// /api/ran?trip=: the day's station passings for the trip's run, so a finished trip can say how late it really ran.
// Today and the last 14 days (the log keeps 60). Train data only, nothing about riders.
async function ran(url, env) {
  const runs = await loadRuns(env, url), run = runs.find(r => r.id === url.searchParams.get('trip'));
  if (!run || !run.live || !run.live.run) return J({ ok: false, err: 'norun' }, 300);
  const d = run.live.date, today = day();
  if (d > today || d < day(new Date(Date.now() - 14 * 864e5))) return J({ ok: false, err: 'range' }, 3600);
  if (!env.DB) return J({ ok: false, err: 'nodb' }, 60);
  const { results } = await env.DB.prepare('SELECT at, last_at, status, body FROM cta_log WHERE day = ? AND run = ? ORDER BY id').bind(d, run.live.run).all();
  return J({ ok: true, day: d, run: run.live.run, passed: passings(results) }, d < today ? 86400 : 120);
}

// test logging only (the app does not use it yet): CTA "train locations" (ttpositions) once per timer tick.
// Logged as run "<rn>:pos" (our run's trains only), src "positions", so the run's own log, its JSON export and replay stay ttfollow-only.
// Also, for each line with a holiday trip in its window (tracked or not), every train on that line, trimmed, as run "<line>:line":
// if CTA runs a holiday train under another run number, or several at once (Yellow, Dec 22), its stop times are still in the log,
// and the line's regular trains show how late the whole line ran. Train data only, nothing about riders.
const POS_RT = 'Red,Blue,Brn,G,Org,P,Pink,Y';
export const RT_OF = { red: 'red', blue: 'blue', brown: 'brn', green: 'g', orange: 'org', purple: 'p', pink: 'pink', yellow: 'y' };
const TRAIN_KEYS = ['rn', 'destNm', 'trDr', 'nextStaNm', 'prdt', 'arrT', 'isApp', 'isDly', 'flags', 'lat', 'lon', 'heading'];
const trim = t => Object.fromEntries(TRAIN_KEYS.filter(k => t[k] != null && t[k] !== '').map(k => [k, t[k]]));
export async function logPositions(env, due, lines = {}) {
  const t0 = Date.now(); let status = 0, raw = '', j = null;
  try {
    const r = await fetch(`https://lapi.transitchicago.com/api/1.0/ttpositions.aspx?key=${encodeURIComponent(env.CTA_KEY)}&rt=${POS_RT}&outputType=JSON`);
    status = r.status; raw = await r.text(); try { j = JSON.parse(raw); } catch (e) { /* kept raw */ }
  } catch (e) { raw = String(e).slice(0, 200); }
  raw = raw.split(env.CTA_KEY).join('KEY');
  const ms = Date.now() - t0, c = (j && j.ctatt) || {}, routes = [].concat(c.route || []);
  const bad = status !== 200 ? 'http:' + status : !j ? 'notjson' : c.errCd && c.errCd !== '0' ? 'err:' + c.errCd : '';
  const save = (run, ids, route, note) => logAnswer(env, run, ids.join(','), 'positions', status, ms,
    j ? JSON.stringify({ ctatt: { tmst: c.tmst, errCd: c.errCd, errNm: c.errNm, route } }) : raw.slice(0, 2000), bad || note);
  for (const [rn, ids] of Object.entries(due)) {
    const route = routes.map(x => ({ '@name': x['@name'], train: [].concat(x.train || []).filter(t => t && String(t.rn) === rn) })).filter(x => x.train.length);
    await save(rn + ':pos', ids, route, 'pos n=' + route.reduce((k, x) => k + x.train.length, 0));
  }
  for (const [line, ids] of Object.entries(lines)) {
    const route = routes.filter(x => String(x['@name']).toLowerCase() === RT_OF[line]).map(x => ({ '@name': x['@name'], train: [].concat(x.train || []).filter(Boolean).map(trim) }));
    const runs = Object.keys(due).filter(rn => due[rn].some(id => ids.includes(id))), n = route.reduce((k, x) => k + x.train.length, 0);
    const ours = route.some(x => x.train.some(t => runs.includes(String(t.rn))));
    await save(line + ':line', ids, route, `line n=${n}` + (runs.length ? (ours ? ' ours' : ' notours') : ''));
  }
}

// GTFS Realtime research log (docs/research/2026-12-16-gtfs-logging-handoff.md): CTA's own Vehicle Positions and Trip Updates (JSON)
// for the holiday run and its lines, saved next to ttfollow so both feeds can be compared for the same train and minute.
// CTA's feeds are protobuf (.pb), read by gtfsPb(); JSON is read too. Log only: the app, relay, /api/ran and replay never read these rows. An empty GTFS_VP_URL / GTFS_TU_URL turns that feed off.
// Key: CTA_GTFS_KEY, else CTA_KEY, added as ?key= and cut out of everything saved. JSON field names may be snake_case or camelCase.
// CTA serves GTFS Realtime as protobuf only (no JSON, checked Dec 16). gtfsPb() reads the standard gtfs-realtime.proto fields we log
// into the same snake_case JSON the feed spec uses (enums as names); unknown fields and CTA extensions are skipped. No packages.
const TRIP_SR = ['SCHEDULED', 'ADDED', 'UNSCHEDULED', 'CANCELED', , 'REPLACEMENT', 'DUPLICATED', 'DELETED'], STOP_SR = ['SCHEDULED', 'SKIPPED', 'NO_DATA', 'UNSCHEDULED'];
const PB = {
  FeedMessage: { 1: ['header', 'FeedHeader'], 2: ['entity', 'FeedEntity', 1] },
  FeedHeader: { 1: ['gtfs_realtime_version', 's'], 3: ['timestamp', 'u'] },
  FeedEntity: { 1: ['id', 's'], 2: ['is_deleted', 'b'], 3: ['trip_update', 'TripUpdate'], 4: ['vehicle', 'VehiclePosition'] },
  TripUpdate: { 1: ['trip', 'TripDescriptor'], 2: ['stop_time_update', 'StopTimeUpdate', 1], 3: ['vehicle', 'VehicleDescriptor'], 4: ['timestamp', 'u'], 5: ['delay', 'i'] },
  StopTimeUpdate: { 1: ['stop_sequence', 'u'], 2: ['arrival', 'StopTimeEvent'], 3: ['departure', 'StopTimeEvent'], 4: ['stop_id', 's'], 5: ['schedule_relationship', STOP_SR] },
  StopTimeEvent: { 1: ['delay', 'i'], 2: ['time', 'i'], 3: ['uncertainty', 'i'] },
  TripDescriptor: { 1: ['trip_id', 's'], 2: ['start_time', 's'], 3: ['start_date', 's'], 4: ['schedule_relationship', TRIP_SR], 5: ['route_id', 's'], 6: ['direction_id', 'u'] },
  VehicleDescriptor: { 1: ['id', 's'], 2: ['label', 's'] },
  VehiclePosition: { 1: ['trip', 'TripDescriptor'], 2: ['position', 'Position'], 3: ['current_stop_sequence', 'u'], 4: ['current_status', ['INCOMING_AT', 'STOPPED_AT', 'IN_TRANSIT_TO']],
    5: ['timestamp', 'u'], 7: ['stop_id', 's'], 8: ['vehicle', 'VehicleDescriptor'] },
  Position: { 1: ['latitude', 'f'], 2: ['longitude', 'f'], 3: ['bearing', 'f'], 5: ['speed', 'f'] },
};
const UTF8 = new TextDecoder();
export function gtfsPb(buf, type = 'FeedMessage', start = 0, end = buf.length) {
  const out = {}, dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), spec = PB[type]; let p = start;
  const varint = () => { let v = 0, m = 1, b, n = 0, s = p; do { if (p >= end) throw new Error('pb: cut short'); b = buf[p++]; v += (b & 127) * m; m *= 128; n++; } while (b & 128 && n < 10);
    if (n < 8) return v;                  // past 7 bytes a Number loses digits: redo it exactly (negative ints are 10 bytes)
    let x = 0n; for (let i = p - 1; i >= s; i--) x = (x << 7n) | BigInt(buf[i] & 127); return Number(BigInt.asIntN(64, x)); };
  while (p < end) {
    const tag = varint(), no = Math.floor(tag / 8), wt = tag % 8, f = spec[no];
    let val;
    if (wt === 0) val = varint();
    else if (wt === 1) { if (p + 8 > end) throw new Error('pb: cut short'); val = dv.getFloat64(p, true); p += 8; }
    else if (wt === 5) { if (p + 4 > end) throw new Error('pb: cut short'); val = dv.getFloat32(p, true); p += 4; }
    else if (wt === 2) { const n = varint(); if (p + n > end) throw new Error('pb: cut short'); val = [p, p + n]; p += n; }
    else throw new Error('pb: wire type ' + wt);
    if (!f) continue;
    const [name, t, rep] = f;
    if (wt === 2) val = t === 's' ? UTF8.decode(buf.subarray(val[0], val[1])) : PB[t] ? gtfsPb(buf, t, val[0], val[1]) : null;
    else if (Array.isArray(t)) val = t[val] ?? val;
    else if (t === 'b') val = !!val;
    else if (t === 'f') val = Math.round(val * 1e5) / 1e5;   // float32: ~1 m on lat/lon
    if (val == null) continue;
    if (rep) (out[name] = out[name] || []).push(val); else out[name] = val;
  }
  return out;
}
const g = (o, ...ks) => { for (const k of ks) if (o && o[k] != null) return o[k]; return undefined; };
const vehOf = e => g(e, 'vehicle') || {}, tuOf = e => g(e, 'trip_update', 'tripUpdate') || {};
const tripOf = x => g(x, 'trip') || {}, vidOf = x => g(x, 'vehicle') || {};
const isRun = (v, rn) => [g(v, 'id'), g(v, 'label')].some(x => x != null && (String(x) === rn || new RegExp(`(^|\\D)${rn}$`).test(String(x))));
// CTA's GTFS feeds carry buses too, and a bus can have our run's number (Dec 17-19: a bus 1225 on routes 84, 85, 80): rail routes only
const RAIL = new Set(Object.values(RT_OF)), isRail = t => RAIL.has(String(g(t, 'route_id', 'routeId') || '').toLowerCase());
const TU_DELAY = /"delay"\s*:/;
async function gtfsFeed(env, url) {
  const key = env.CTA_GTFS_KEY || env.CTA_KEY || '', t0 = Date.now(); let status = 0, raw = '', j = null, bad = '';
  try {
    const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key));
    status = r.status; const buf = new Uint8Array(await r.arrayBuffer()), ct = r.headers.get('content-type') || '';
    if (status !== 200 || /json|text|html/.test(ct) || [0x7b, 0x3c, 0x20].includes(buf[0])) {   // JSON, or an error / HTML page: read as text
      raw = UTF8.decode(buf); try { j = JSON.parse(raw); } catch (e) { bad = 'notjson'; }
    } else { try { j = gtfsPb(buf); } catch (e) { bad = 'notpb'; raw = String(e.message).slice(0, 200); } }
  } catch (e) { raw = String(e).slice(0, 200); }
  if (key) raw = raw.split(key).join('KEY').split(encodeURIComponent(key)).join('KEY');
  bad = status !== 200 ? 'http:' + status : bad || (!j || typeof j !== 'object' ? 'notjson' : '');
  const ents = bad ? [] : [].concat(g(j, 'entity') || []).filter(Boolean), head = (j && g(j, 'header')) || {};
  return { status, ms: Date.now() - t0, bad, ents, tmst: String(g(head, 'timestamp') ?? ''), raw };
}
export async function logGtfs(env, due, lines = {}) {
  const vpUrl = (env.GTFS_VP_URL || '').trim(), tuUrl = (env.GTFS_TU_URL || '').trim();
  if (!vpUrl && !tuUrl) return;
  const vp = vpUrl ? await gtfsFeed(env, vpUrl) : null, tu = tuUrl ? await gtfsFeed(env, tuUrl) : null;
  // tmst first: logAnswer leaves it out of the hash, so an unchanged train folds into one row with a repeat count
  const save = (f, run, ids, entity, note) => logAnswer(env, run, ids.join(','), 'gtfs', f.status, f.ms,
    f.bad ? f.raw.slice(0, 2000) : JSON.stringify({ tmst: f.tmst, entity }), f.bad || note);
  const lineOf = rn => Object.keys(lines).filter(l => (lines[l] || []).some(id => due[rn].includes(id)));
  const routeOk = (rn, route) => !route || lineOf(rn).some(l => String(route).toLowerCase() === RT_OF[l]);
  const tag = (rn, trip) => { const id = g(trip, 'trip_id', 'tripId'), route = g(trip, 'route_id', 'routeId');
    return (id ? ' trip:' + id : '') + (route ? ' route:' + route : '') + (routeOk(rn, route) ? '' : ' wrongroute'); };
  for (const [rn, ids] of Object.entries(due)) {
    let tripIds = [];
    if (vp) {
      const mine = vp.ents.filter(e => isRail(tripOf(vehOf(e))) && isRun(vidOf(vehOf(e)), rn)), t = tripOf(vehOf(mine[0]));
      tripIds = mine.map(e => g(tripOf(vehOf(e)), 'trip_id', 'tripId')).filter(Boolean);
      await save(vp, rn + ':gtfs-vp', ids, mine, `vp n=${mine.length}` + (mine.length ? tag(rn, t) : ''));
    }
    if (tu) {
      const mine = tu.ents.filter(e => { const u = tuOf(e); return isRail(tripOf(u)) && (isRun(vidOf(u), rn) || tripIds.includes(g(tripOf(u), 'trip_id', 'tripId'))); });
      const t = tripOf(tuOf(mine[0])), body = JSON.stringify(mine);
      await save(tu, rn + ':gtfs-tu', ids, mine, `tu n=${mine.length}` + (mine.length ? tag(rn, t) + (TU_DELAY.test(body) ? '' : ' nodelay') : ''));
    }
  }
  if (!vp) return;
  for (const [line, ids] of Object.entries(lines)) {     // every train on the line: catches the holiday train under another run number
    const runs = Object.keys(due).filter(rn => due[rn].some(id => ids.includes(id)));
    const trains = vp.ents.filter(e => String(g(tripOf(vehOf(e)), 'route_id', 'routeId') || '').toLowerCase() === RT_OF[line]).map(e => {
      const v = vehOf(e), t = tripOf(v), d = vidOf(v), p = g(v, 'position') || {};
      return Object.fromEntries(Object.entries({ id: g(d, 'id'), label: g(d, 'label'), trip_id: g(t, 'trip_id', 'tripId'), route_id: g(t, 'route_id', 'routeId'),
        stop_id: g(v, 'stop_id', 'stopId'), current_status: g(v, 'current_status', 'currentStatus'), timestamp: g(v, 'timestamp'),
        lat: g(p, 'latitude'), lon: g(p, 'longitude') }).filter(([, x]) => x != null && x !== '')); });
    const ours = trains.some(t => runs.some(rn => isRun(t, rn)));
    await save(vp, line + ':gtfs-line', ids, trains, `gtfs-line n=${trains.length}` + (runs.length ? (ours ? ' ours' : ' notours') : ''));
  }
}

// timer: every minute, poll runs whose trips are within 30 min before departure to 150 min after
// (ttfollow for tracked runs; train locations for those runs and for every line with a trip in that window, tracked or not)
export async function pollDue(env, nowMs = Date.now()) {
  if (!env.CTA_KEY || !env.DB) return 0;
  const runs = await loadRuns(env, 'https://site.local/'), at = chiLocal(nowMs), today = at.slice(0, 10), m = hm(at.slice(11, 16)), due = {}, lines = {};
  const dep = r => r.depart ? hm(r.depart) : (r.after && runs.find(x => x.id === r.after) || {}).depart ? hm(runs.find(x => x.id === r.after).depart) : null;
  for (const r of runs) { const d = dep(r);
    if (r.date !== today && !(r.live && r.live.date === today) || d == null || m < d - 30 || m > (r.until ? hm(r.until) + 60 : d + 150)) continue;   // a window: until an hour after its last departure
    if (RT_OF[r.line]) (lines[r.line] = lines[r.line] || []).push(r.id);
    if (r.live && r.live.run && r.live.date === today) (due[r.live.run] = due[r.live.run] || []).push(r.id); }
  for (const [rn, ids] of Object.entries(due)) await fresh(env, rn, ids.join(','), 'cron');
  if (Object.keys(due).length || Object.keys(lines).length) {
    await logPositions(env, due, lines).catch(() => {});
    await logGtfs(env, due, lines).catch(() => {});   // research log only (GTFS Realtime); never stops the rest
  }
  return Object.keys(due).length;
}

// log browser: runs by day, one run's answers in order, JSON export (also used by the app's replay mode)
async function logPage(url, env) {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const key = url.searchParams.get('key'), d = url.searchParams.get('day'), rn = url.searchParams.get('run'), K = encodeURIComponent(key);
  const head = t => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(t)}</title>
<style>body{font:15px/1.4 system-ui,sans-serif;background:#F1EBDD;color:#1E1A14;max-width:980px;margin:0 auto;padding:18px}table{border-collapse:collapse;width:100%}td,th{padding:5px 6px;border-bottom:1px dashed #BDB19A;text-align:left;vertical-align:top}
.odd{background:#F7D9C4}pre{white-space:pre-wrap;font-size:12px;max-height:340px;overflow:auto;background:#FBF7EC;padding:8px}a{color:#1E1A14}code{font-size:13px}</style><h1>${esc(t)}</h1>`;
  if (!d || !rn) {
    const { results } = await env.DB.prepare(`SELECT day, run, MAX(trips) trips, COUNT(*) rows_, SUM(repeats) calls, MIN(at) first, MAX(last_at) last,
      SUM(CASE WHEN note LIKE '%http:%' OR note LIKE '%notjson%' OR note LIKE '%unsorted%' OR note LIKE '%lines:%' OR note LIKE '%fault%' OR note LIKE '%notours%' THEN 1 ELSE 0 END) odd
      FROM cta_log GROUP BY day, run ORDER BY day DESC, first DESC LIMIT 300`).all();
    return new Response(head('CTA log') + '<p>Raw CTA answers per run. Rows with odd answers are highlighted. Kept 60 days.</p><table><tr><th>Day</th><th>Run</th><th>Trips</th><th>From–to</th><th>Calls</th><th>Odd</th></tr>' +
      results.map(r => `<tr class="${r.odd ? 'odd' : ''}"><td>${esc(r.day)}</td><td><a href="?key=${K}&day=${esc(r.day)}&run=${encodeURIComponent(r.run)}">${esc(r.run)}</a></td><td>${esc(r.trips)}</td><td>${esc(r.first.slice(11, 16))}–${esc(r.last.slice(11, 16))}</td><td>${r.calls}</td><td>${r.odd}</td></tr>`).join('') + '</table>',
      { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } });
  }
  const { results } = await env.DB.prepare('SELECT at, last_at, src, status, ms, repeats, note, trips, body FROM cta_log WHERE day = ? AND run = ? ORDER BY id').bind(d, rn).all();
  const passed = (await env.DB.prepare('SELECT station, at FROM passed WHERE day = ? AND run = ? ORDER BY at').bind(d, rn).all()).results;
  const parse = b => { try { return JSON.parse(b); } catch (e) { return b; } };
  if (url.searchParams.get('format') === 'json')
    return new Response(JSON.stringify({ day: d, run: rn, trips: (results[0] || {}).trips || '', passed, rows: results.map(r => ({ at: r.at, last_at: r.last_at, src: r.src, status: r.status, ms: r.ms, repeats: r.repeats, note: r.note, body: parse(r.body) })) }, null, 1),
      { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="cta-${d}-run${rn}.json"` } });
  const trip = ((results[0] || {}).trips || '').split(',')[0], json = `/admin/log?key=${K}&day=${d}&run=${encodeURIComponent(rn)}&format=json`;
  return new Response(head(`Run ${rn}, ${d}`) + `<p><a href="?key=${K}">‹ All runs</a> · <a href="${esc(json)}">Download JSON</a>` +
    (trip && results.length && !rn.includes(':') ? ` · <a href="/?live=replay&log=${encodeURIComponent(json)}&now=${esc(results[0].at.slice(0, 16))}&speed=10#run-${encodeURIComponent(trip)}">Replay in the app (10×)</a>` : '') + `</p>` +
    (passed.length ? `<p>Passed: ${passed.map(p => `${esc(p.station)} ${esc(p.at.slice(11, 16))}`).join(' · ')}</p>` : '') +
    '<table><tr><th>Time</th><th>×</th><th>HTTP / ms</th><th>Flags</th><th>Answer</th></tr>' +
    results.map(r => `<tr class="${ODD.test(r.note || '') ? 'odd' : ''}"><td>${esc(r.at.slice(11))}${r.repeats > 1 ? `<br><small>to ${esc(r.last_at.slice(11))}</small>` : ''}<br><small>${esc(r.src)}</small></td><td>${r.repeats}</td><td>${r.status} / ${r.ms}</td><td><code>${esc(r.note)}</code></td>
      <td><details><summary>${esc(String(r.body).slice(0, 60))}…</summary><pre>${esc(JSON.stringify(parse(r.body), null, 1))}</pre></details></td></tr>`).join('') + '</table>',
    { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } });
}

// Link previews and search need full addresses: turn the home page's og:url / og:image / canonical / JSON-LD "url"
// paths into https://<this host>/..., so they stay right on workers.dev and after the move to a domain.
// The canonical is always <origin>/ : query strings (?src=, ?theme=, ?me=) never reach it.
// block: plain HTML for search engines and no-JS visitors, put inside the empty <main id="app"> (app.js replaces it).
// pv: a shared stop or trip link's own preview {title, desc, url} (preview()), else the site's card as written in index.html.
export async function shareLinks(res, origin, block = '', pv = null, me = false) {
  if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
  let html = (await res.text()).replace(/(<meta property="og:(?:url|image)" content=")\//g, `$1${origin}/`)
    .replace(/(<link rel="canonical" href=")\//, `$1${origin}/`).replace(/("url":\s*")\/(")/, `$1${origin}/$2`);
  if (pv) { const set = (attr, v) => { html = html.replace(new RegExp(`(<meta ${attr}=")[^"]*(")`), (m, a, b) => a + escH(v) + b); };
    set('property="og:title" content', pv.title); set('name="twitter:title" content', pv.title);
    set('property="og:description" content', pv.desc); set('name="twitter:description" content', pv.desc); set('property="og:url" content', origin + pv.url); }
  if (me) html = html.replace(/(<meta property="og:image" content="[^"?]*)(")/, '$1?me=1$2');   // owner's test link: the picture fetch isn't counted either
  if (block) html = html.replace('<main id="app"></main>', () => `<main id="app">${block}</main>`);
  const headers = new Headers(res.headers); headers.delete('content-length');
  return new Response(html, { status: res.status, headers });
}

// ---------- search engines (docs/research/seo-plan-handoff.md) ----------
// /data/ stays open: Google renders the page with JS, and the app needs /data/*.json to draw anything.
export const robots = origin => `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\n\nSitemap: ${origin}/sitemap.xml\n`;
export const sitemap = origin => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc></url>\n</urlset>\n`;

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDay = d => { const [y, m, dd] = d.split('-').map(Number); return `${WD[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()]} ${MON[m - 1]} ${dd}`; };
const fmtTime = t => { const [h, m] = String(t).split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const escH = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// The home page's static text: what the site is, how to use it, upcoming trips (today on, Chicago date) and the stations of their lines.
// Pure function of the data so it can be tested; homeBlock() loads the files.
export function seoBlock(runs, stations, lines, str, today) {
  const byId = Object.fromEntries(runs.map(r => [r.id, r]));
  const start = r => (r.after && byId[r.after] ? byId[r.after].to : r.from);
  const lineName = l => { const lb = (lines[l] && lines[l].label) || l; return lb.charAt(0) + lb.slice(1).toLowerCase() + ' Line'; };
  const key = r => r.after && byId[r.after] ? key(byId[r.after]) + '+' : r.date + (r.depart || '99');   // a linked trip right after the one it continues
  const up = runs.filter(r => r.date >= today).sort((a, b) => key(a).localeCompare(key(b)));
  const trip = r => r.until ? `${lineName(r.line)} · every train between ${escH(r.from)} and ${escH(r.to)}, ${fmtTime(r.depart)} to ${fmtTime(r.until)}` : r.parked ? `${lineName(r.line)} · parked at ${escH(r.to)}${r.depart ? ` from ${fmtTime(r.depart)}` : ''}`
    : `${lineName(r.line)} · ${escH(start(r) || '')} to ${escH(r.toLabel || r.to)}${r.after ? `, same train goes on from the ${lineName(byId[r.after] ? byId[r.after].line : r.line)}` : r.depart ? `, leaves ${fmtTime(r.depart)}` : ''}`;
  const used = [...new Set((up.length ? up : runs).map(r => r.line))].filter(l => stations[l]);
  const help = (str.help || []).slice(0, 3).map(([a, b]) => `<p><b>${escH(a)}</b> ${escH(b)}</p>`).join('');
  return '<div class="wrap seo"><h1>Chicago Holiday Train schedule at every station</h1>' +
    '<p>See when Chicago\'s CTA Holiday Train reaches every station, on a map of the line. Times are estimates from the timetable; on the day, follow the train live.</p>' + help +
    '<h2>Upcoming trips</h2>' + (up.length ? `<ul>${up.map(r => `<li><b>${fmtDay(r.date)}</b> · ${trip(r)}</li>`).join('')}</ul>` : '<p>No more trips this season.</p>') +
    '<h2>Stations</h2>' + used.map(l => `<h3>${lineName(l)}</h3><p>${stations[l].map(escH).join(' · ')}</p>`).join('') +
    '<noscript><p>Turn on JavaScript to see the map. Times above are from the timetable.</p></noscript>' +
    `<p class="foot">${escH(str.footer || 'Not made or endorsed by the CTA.')}</p></div>`;
}
async function homeBlock(env, base) {
  const [runsJ, lines, str] = await Promise.all([getAsset(env, base, '/data/runs.json'), getAsset(env, base, '/data/lines.json'), getAsset(env, base, '/themes/default/strings.json')]);
  const runs = runsOf(runsJ), today = day(), up = runs.filter(r => r.date >= today), ls = [...new Set((up.length ? up : runs).map(r => r.line))];
  const stations = Object.fromEntries(await Promise.all(ls.map(async l => [l, ((await getAsset(env, base, `/data/stations_${l}.json`).catch(() => ({}))).stations || []).map(s => s.name)])));
  return seoBlock(runs, stations, lines, str, today);
}

// ---------- previews for shared stop and trip links (docs/research/share-links-handoff.md 5) ----------
// /?stop=<line>:<slug> -> "Holiday Train at Belmont" + the dates of the trains still to pass there (dates only, no times: the Worker keeps no copy
// of the app's timing); /?run=<id> -> "Red Line Holiday Train · Sat Dec 19" + where and when it leaves. Unknown line, station or trip: null (the
// site card). The stop value is only read here, never stored or counted. Same picture for every preview.
export const slug = n => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');   // same as app.js
const fmtPM = t => fmtTime(t).replace(/[ap]m$/, m => m.toUpperCase());
const listAnd = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
// stations: line -> names in route order; skips: data/skips.json "skip" list
export function preview(q, runs, stations, lines, skips, today) {
  const byId = Object.fromEntries(runs.map(r => [r.id, r])), from = r => (r.after && byId[r.after] ? byId[r.after].to : r.from);
  const lineName = l => { const lb = (lines[l] && lines[l].label) || l; return lb.charAt(0) + lb.slice(1).toLowerCase() + ' Line'; };
  const st = q.get('stop'), id = q.get('run');
  if (st) {
    const [l, sl] = st.toLowerCase().split(':'), names = LINES.includes(l) && stations[l] || [], name = sl && names.find(n => slug(n) === sl);
    if (!name) return null;
    const at = n => names.reduce((a, x, i) => (x === n ? a.concat(i) : a), []);
    const skipped = r => skips.some(k => [].concat(k.stations || []).includes(name) && (k.lines === 'all' || [].concat(k.lines || []).includes(l)) && (!k.from || r.date >= k.from) && (!k.to || r.date <= k.to));
    // a trip passes the stop when it runs on that line between its first and last stop (index order; the Loop trips run in it too) or names it in via
    const passes = r => r.line === l && !skipped(r) && (r.parked ? r.to === name : (() => { const a = at(from(r)), b = at(r.to); if (!a.length || !b.length) return false;
      const lo = Math.min(a[0], b[0]), hi = Math.max(a[0], b[0]); return at(name).some(i => i >= lo && i <= hi) || [].concat(r.via || []).includes(name); })());
    const ds = [...new Set(runs.filter(r => r.date >= today && passes(r)).map(r => r.date))].sort();
    return { title: `Holiday Train at ${name}`, desc: ds.length ? `Trains on ${listAnd(ds.map(fmtDay))}` : 'No more trains this season.', url: `/?stop=${l}:${sl}` };
  }
  const r = id && (byId[id] || runs.find(x => (x.aka || []).includes(id))); if (!r) return null;
  const desc = r.until ? `Every train is decorated, ${fmtPM(r.depart)} to ${fmtPM(r.until)}.` : r.parked ? `Parked at ${r.to}${r.depart ? ` from ${fmtPM(r.depart)}` : ''}.` : r.after ? `From ${from(r)} to ${r.toLabel || r.to}. Every stop on the map.`
    : `Leaves ${r.from}${r.depart ? ' ' + fmtPM(r.depart) : ''}. Every stop on the map.`;
  return { title: `${lineName(r.line)} Holiday Train · ${fmtDay(r.date)}`, desc, url: `/?run=${encodeURIComponent(r.id)}` };
}
async function homePreview(env, url) {
  const base = url.origin, [runsJ, lines, skipsJ] = await Promise.all([getAsset(env, base, '/data/runs.json'), getAsset(env, base, '/data/lines.json'), getAsset(env, base, '/data/skips.json').catch(() => ({}))]);
  const l = String(url.searchParams.get('stop') || '').toLowerCase().split(':')[0], stations = {};
  if (LINES.includes(l)) stations[l] = ((await getAsset(env, base, `/data/stations_${l}.json`).catch(() => ({}))).stations || []).map(s => s.name);
  return preview(url.searchParams, runsOf(runsJ), stations, lines, skipsJ.skip || [], day());
}

// ---------- letters from riders ("Write to us", docs/research/2026-12-13-share-feedback-handoff.md) ----------
// Kept: the words, an optional email to write back, the page, the design version and the Chicago day. Nothing about the sender
// (no IP, no user agent). Spam: a hidden honeypot field (a filled one is answered "ok" and dropped) and a per-device cap in the app.
export function checkLetter(b) {
  if (!b || typeof b !== 'object') return { err: 'bad' };
  const text = typeof b.text === 'string' ? b.text.trim() : '', email = typeof b.email === 'string' ? b.email.trim() : '';
  if (!text || text.length > 1000) return { err: 'text' };
  if (email && (email.length > 254 || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email))) return { err: 'email' };
  const page = typeof b.page === 'string' && /^(list|[\w-]{1,40})$/.test(b.page) ? b.page : null;
  if (!page) return { err: 'page' };
  return { text, email, page, v: ver(b.v), spam: typeof b.hp === 'string' && b.hp.trim() !== '' };
}
async function feedback(req, env) {
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  const raw = await req.text(); if (raw.length > 6000) return J({ ok: false, err: 'size' }, 413);
  let body; try { body = JSON.parse(raw); } catch (e) { return J({ ok: false, err: 'json' }, 400); }
  const c = checkLetter(body); if (c.err) return J({ ok: false, err: c.err }, 400);
  if (c.spam || isBot(req.headers.get('user-agent'))) return J({ ok: true });   // looks sent, isn't kept
  if (!env.DB) return J({ ok: false, err: 'store' }, 503);
  await env.DB.prepare('INSERT INTO feedback (day, text, email, page, v) VALUES (?, ?, ?, ?, ?)').bind(day(), c.text, c.email, c.page, c.v).run();
  return J({ ok: true });
}
async function letters(env) {
  const { results } = await env.DB.prepare('SELECT id, day, text, email, page, v FROM feedback ORDER BY id DESC LIMIT 500').all();
  const rows = results.map(r => `<tr><td>${escH(r.day)}</td><td>${escH(r.page)}</td><td style="white-space:pre-wrap">${escH(r.text)}</td><td>${r.email ? `<a href="mailto:${escH(r.email)}">${escH(r.email)}</a>` : ''}</td><td>${escH(r.v)}</td></tr>`).join('');
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Letters</title>
<style>body{font:15px/1.4 system-ui,sans-serif;margin:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ccc;padding:6px;text-align:left;vertical-align:top}</style>
<h1>Letters (${results.length})</h1>${results.length ? `<table><tr><th>Day</th><th>Page</th><th>Letter</th><th>Write back to</th><th>v</th></tr>${rows}</table>` : '<p>No letters yet.</p>'}`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex', 'cache-control': 'no-store' } });
}
