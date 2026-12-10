// Stop by Stop - Cloudflare Worker.
// Serves the static site (assets) and counts anonymous usage events.
//   POST /api/hit           one event {e, ...fixed fields}; only allow-listed values are kept
//   GET  /admin/stats       tap % by design version and by day, then totals (needs ?key=ADMIN_KEY); &format=csv to export, &days=N
//   GET  /api/live?trip=ID  CTA "follow this train" for the trip's run number (runs.json "live"), at most one CTA call per run per 30 s;
//                           keeps the last good answer 10 min so short CTA errors don't blank the train. Needs secret CTA_KEY.
//   GET  /api/ran?trip=ID   when the trip's train really passed each station (from the CTA log), for "ran N min late"
//   GET  /admin/log         raw CTA answers by day and run (needs ?key=); &day=&run= one run; &format=json to export or replay
//   cron every minute       polls CTA for runs whose trips are in their window (logs, passed times) even if nobody is watching
//                           and logs CTA train locations (ttpositions) for those runs as run "<rn>:pos" (test logging, not used by the app)
//                           plus every train on each line with a holiday trip in its window, as run "<line>:line" (finds the
//                           holiday train even under another run number, e.g. Yellow's several 2-car trains on Dec 22)
//   cron daily              deletes counts older than 400 days, CTA log older than 60 days
// Privacy: no cookies, no IDs, no IP addresses, no timestamps finer than the day. See claude/usage-analytics.md.

const DAILY = '17 9 * * *';
const LINES = ['red', 'blue', 'brown', 'green', 'orange', 'pink', 'purple', 'yellow'];
const MODES = ['timetable', 'live', 'last_seen'];
const pick = list => v => (list.includes(v) ? v : null);
const domain = v => (typeof v === 'string' && /^[a-z0-9.-]{0,40}$/.test(v) ? v : null);

// event -> field -> validator (returns the value to keep, or null to drop the whole event)
export const EVENTS = {
  view: { page: pick(['list', 'trip']), ref: domain, w: pick(['s', 'm', 'l']) },
  src: { tag: null },                                    // checked against SRC_TAGS (else "other")
  trip_open: { line: pick(LINES), when: pick(['past', 'today', '1-7d', '8d+']), via: pick(['list', 'linked', 'direct']) },
  linked_tap: { from: pick(LINES), to: pick(LINES) },
  banner_tap: { mode: pick(MODES) },
  live_seen: { mode: pick(MODES), reason: pick(['none', 'fault', 'line', 'dest', 'stop']) },
  list_open: {},
  help_open: {},
  dead_tap: { el: pick(['station', 'map', 'train', 'date', 'ticket_text', 'other']) },
  map_use: { line: pick(LINES) },
  js_error: { at: v => (typeof v === 'string' && /^[\w.-]{1,30}:\d{1,6}$/.test(v) ? v : null) },
};

// design version (config.json "version"): digits and dots, up to 8 characters; anything else (or none) counts as "other"
export const ver = v => (typeof v === 'string' && /^[0-9.]{1,8}$/.test(v) ? v : 'other');

// Returns {event, key} to count, or null to drop. key = "field=value|..." in a fixed order, always ending in "|v=<version>".
export function clean(body, srcTags = [], country = '') {
  if (!body || typeof body !== 'object' || !EVENTS[body.e]) return null;
  const spec = EVENTS[body.e], parts = [];
  for (const [f, check] of Object.entries(spec)) {
    let v = body[f];
    if (body.e === 'src' && f === 'tag') v = typeof v === 'string' && srcTags.includes(v) ? v : 'other';
    else { v = check(v); if (v === null || v === undefined) return null; }
    parts.push(`${f}=${v}`);
  }
  if (body.e === 'view' && /^[A-Z]{2}$/.test(country)) parts.push(`c=${country}`);
  parts.push(`v=${ver(body.v)}`);
  return { event: body.e, key: parts.join('|') };
}

// service day in Chicago time, so a late-evening ride counts on the right day
export const day = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/hit') {
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const text = await req.text();
      if (text.length > 400) return new Response(null, { status: 413 });
      let body; try { body = JSON.parse(text); } catch (e) { return new Response(null, { status: 400 }); }
      const tags = String(env.SRC_TAGS || '').split(',').map(s => s.trim()).filter(Boolean);
      const c = clean(body, tags, (req.cf && req.cf.country) || '');
      if (c && env.DB) {
        await env.DB.prepare('INSERT INTO counts (day, event, k, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, event, k) DO UPDATE SET n = n + 1')
          .bind(day(), c.event, c.key).run();
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/live') return live(url, env);
    if (url.pathname === '/api/ran') return ran(url, env);
    if (url.pathname === '/admin/log') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Not found', { status: 404 });
      return logPage(url, env);
    }
    if (url.pathname === '/admin/stats') {
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('Not found', { status: 404 });
      const days = Math.min(400, Math.max(1, +url.searchParams.get('days') || 30));
      const since = day(new Date(Date.now() - days * 864e5));
      const { results } = await env.DB.prepare('SELECT day, event, k, n FROM counts WHERE day >= ? ORDER BY event, k, day').bind(since).all();
      if (url.searchParams.get('format') === 'csv') {
        const q = v => `"${String(v).replace(/"/g, '""')}"`;
        return new Response('day,v,event,fields,count\n' + results.map(r => { const { v, rest } = splitV(r.k); return [r.day, v, r.event, rest, r.n].map(q).join(','); }).join('\n'),
          { headers: { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="stop-by-stop-counts-${day()}.csv"` } });
      }
      return new Response(statsPage(results, days, url.searchParams.get('key')), { headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex' } });
    }
    const res = await env.ASSETS.fetch(req);
    if (url.pathname === '/' || url.pathname === '/index.html') return shareLinks(res, url.origin);
    return res;
  },
  async scheduled(event, env) {
    if (event.cron === DAILY) {           // keep counts about 13 months, the CTA log 60 days
      if (!env.DB) return;
      await env.DB.prepare('DELETE FROM counts WHERE day < ?').bind(day(new Date(Date.now() - 400 * 864e5))).run();
      await env.DB.prepare('DELETE FROM cta_log WHERE day < ?').bind(day(new Date(Date.now() - 60 * 864e5))).run();
      await env.DB.prepare('DELETE FROM passed WHERE day < ?').bind(day(new Date(Date.now() - 400 * 864e5))).run();
      return;
    }
    await pollDue(env);                   // every minute
  },
};

// "line=brown|v=13" -> {v: "13", rest: "line=brown"}; rows counted before versions existed have no v ("-")
export const splitV = k => { const p = String(k).split('|'), i = p.findIndex(x => x.startsWith('v='));
  return i < 0 ? { v: '-', rest: k } : { v: p[i].slice(2), rest: p.filter((x, j) => j !== i).join('|') }; };

// list views, trips opened from the list, tap %, trips opened, map_use, dead taps - per version and per day
export function summary(rows) {
  const blank = () => ({ views: 0, fromList: 0, trips: 0, map: 0, dead: 0, el: {} }), byV = {}, byD = {};
  for (const r of rows) {
    const { v, rest } = splitV(r.k), f = Object.fromEntries(rest.split('|').filter(Boolean).map(x => x.split('=')));
    for (const t of [(byV[v] = byV[v] || blank()), (byD[r.day] = byD[r.day] || blank())]) {
      if (r.event === 'view' && f.page === 'list') t.views += r.n;
      if (r.event === 'trip_open') { t.trips += r.n; if (f.via === 'list') t.fromList += r.n; }
      if (r.event === 'map_use') t.map += r.n;
      if (r.event === 'dead_tap') { t.dead += r.n; t.el[f.el] = (t.el[f.el] || 0) + r.n; }
    }
  }
  return { byV, byD };
}

function statsPage(rows, days, key) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = (a, b) => (b ? Math.round(100 * a / b) + ' %' : '–');
  const { byV, byD } = summary(rows);
  const vSort = Object.keys(byV).sort((a, b) => (b === '-' || b === 'other') - (a === '-' || a === 'other') || b.localeCompare(a, 'en', { numeric: true }));
  const head = cols => `<tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr>`;
  const tapRow = (label, t) => `<tr><td>${esc(label)}</td><td>${t.views}</td><td>${t.fromList}</td><td>${pct(t.fromList, t.views)}</td></tr>`;
  const ver = vSort.length ? `<h2>By version</h2><table>${head(['version', 'list views', 'opened from list', 'tap %'])}${vSort.map(v => tapRow(v, byV[v])).join('')}</table>
<h2>Map and dead taps by version</h2><table>${head(['version', 'trips opened', 'map_use', 'map %', 'dead taps'])}${vSort.map(v => { const t = byV[v];
    return `<tr><td>${esc(v)}</td><td>${t.trips}</td><td>${t.map}</td><td>${pct(t.map, t.trips)}</td><td>${t.dead}${t.dead ? '<br><small>' + Object.entries(t.el).sort((a, b) => b[1] - a[1]).map(([e, n]) => esc(e) + ' ' + n).join(', ') + '</small>' : ''}</td></tr>`; }).join('')}</table>
<h2>By day</h2><table>${head(['day', 'list views', 'opened from list', 'tap %'])}${Object.keys(byD).sort().reverse().map(d => tapRow(d, byD[d])).join('')}</table>` : '';
  const by = {};
  for (const r of rows) { const t = (by[r.event] = by[r.event] || {}); t[r.k] = (t[r.k] || 0) + r.n; }
  const tables = Object.entries(by).map(([ev, t]) => `<h2>${esc(ev)} <small>${Object.values(t).reduce((a, b) => a + b, 0)}</small></h2><table>` +
    Object.entries(t).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<tr><td>${esc(k || '(all)')}</td><td>${n}</td></tr>`).join('') + '</table>').join('');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Stop by Stop counts</title>
<style>body{font:16px/1.4 system-ui,sans-serif;background:#F1EBDD;color:#1E1A14;max-width:760px;margin:0 auto;padding:20px}h2{margin:26px 0 6px;font-size:18px}small{color:#5A5143}
table{border-collapse:collapse;width:100%}td,th{padding:5px 6px;border-bottom:1px dashed #BDB19A;vertical-align:top}th{text-align:left;font-size:13px;color:#5A5143}td:last-child{text-align:right;font-family:monospace}td small{font-family:system-ui,sans-serif}a{color:#1E1A14}</style>
<h1>Counts, last ${days} days</h1><p>Totals per event and value. No personal data is stored. <a href="?key=${encodeURIComponent(key)}&days=${days}&format=csv">Download CSV (per day)</a> · <a href="?key=${encodeURIComponent(key)}&days=7">7 days</a> · <a href="?key=${encodeURIComponent(key)}&days=30">30 days</a> · <a href="?key=${encodeURIComponent(key)}&days=400">all</a></p>
${ver}${ver ? '<h2>All events</h2>' : ''}${tables || '<p>No counts yet.</p>'}`;
}


// ---------- live relay, CTA log, timer ----------
const J = (o, ttl = 15) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` } });
const tzOff = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(ms).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms; };
export const chicagoMs = s => { const g = Date.parse(s + 'Z'); return g - tzOff(g); };            // CTA local "YYYY-MM-DDTHH:MM:SS" -> epoch ms
export const chiLocal = (ms = Date.now()) => new Date(ms + tzOff(ms)).toISOString().slice(0, 19);  // epoch ms -> Chicago local, same format
const getAsset = async (env, base, p) => (await env.ASSETS.fetch(new Request(new URL(p, base)))).json();
// a trip is tracked with its own "live" {run, date}, else its "ctaRun" (or config ctaRun) on the trip's date; "ctaRun": "" turns it off
const loadRuns = async (env, base) => { const runs = (await getAsset(env, base, '/data/runs.json')).runs || [], cfg = await getAsset(env, base, '/config.json').catch(() => ({}));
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
const ODD = /http:|notjson|unsorted|lines:|fault|notours/;           // notours: a line's trains logged, our run not among them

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

// timer: every minute, poll runs whose trips are within 30 min before departure to 150 min after
// (ttfollow for tracked runs; train locations for those runs and for every line with a trip in that window, tracked or not)
export async function pollDue(env, nowMs = Date.now()) {
  if (!env.CTA_KEY || !env.DB) return 0;
  const runs = await loadRuns(env, 'https://site.local/'), at = chiLocal(nowMs), today = at.slice(0, 10), m = hm(at.slice(11, 16)), due = {}, lines = {};
  const dep = r => r.depart ? hm(r.depart) : (r.after && runs.find(x => x.id === r.after) || {}).depart ? hm(runs.find(x => x.id === r.after).depart) : null;
  for (const r of runs) { const d = dep(r);
    if (r.date !== today && !(r.live && r.live.date === today) || d == null || m < d - 30 || m > d + 150) continue;
    if (RT_OF[r.line]) (lines[r.line] = lines[r.line] || []).push(r.id);
    if (r.live && r.live.run && r.live.date === today) (due[r.live.run] = due[r.live.run] || []).push(r.id); }
  for (const [rn, ids] of Object.entries(due)) await fresh(env, rn, ids.join(','), 'cron');
  if (Object.keys(due).length || Object.keys(lines).length) await logPositions(env, due, lines).catch(() => {});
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

// Link previews need full addresses: turn the home page's og:url / og:image paths into
// https://<this host>/..., so they stay right on workers.dev and after the move to a domain.
export async function shareLinks(res, origin) {
  if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
  const html = (await res.text()).replace(/(<meta property="og:(?:url|image)" content=")\//g, `$1${origin}/`);
  const headers = new Headers(res.headers); headers.delete('content-length');
  return new Response(html, { status: res.status, headers });
}
