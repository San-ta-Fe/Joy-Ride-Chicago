// Worker tests without Cloudflare: node tests/worker_test.mjs  (needs Node 22+ for node:sqlite)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { clean, chicagoMs, chiLocal, day, flags, pollDue } from '../worker/index.js';
let fails = 0; const check = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const db = new DatabaseSync(':memory:'); for (const f of ['0001_counts.sql', '0002_cta_log.sql']) db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
const Q = (sql, a) => ({ run: async () => db.prepare(sql).run(...a), first: async () => db.prepare(sql).get(...a) ?? null, all: async () => ({ results: db.prepare(sql).all(...a) }) });
const D1 = { prepare: sql => Object.assign(Q(sql, []), { bind: (...a) => Q(sql, a) }) };
const env = { DB: D1, ADMIN_KEY: 'k3y', SRC_TAGS: 'qr-poster,facebook', ASSETS: { fetch: async () => new Response('site') } };
const hit = async (body, cf) => { const r = new Request('https://x.dev/api/hit', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }); if (cf) Object.defineProperty(r, 'cf', { value: cf }); return worker.fetch(r, env); };

check(clean({ e: 'trip_open', line: 'brown', when: 'today', via: 'list' }).key === 'line=brown|when=today|via=list', 'trip_open kept with fixed field order');
check(clean({ e: 'trip_open', line: 'mauve', when: 'today', via: 'list' }) === null, 'unknown line dropped');
check(clean({ e: 'nope' }) === null && clean(null) === null, 'unknown event dropped');
check(clean({ e: 'src', tag: 'facebook' }, ['facebook']).key === 'tag=facebook' && clean({ e: 'src', tag: 'evil.com/x' }, ['facebook']).key === 'tag=other', 'src tags allow-listed, else "other"');
check(clean({ e: 'view', page: 'trip', ref: 'facebook.com', w: 's' }, [], 'US').key === 'page=trip|ref=facebook.com|w=s|c=US', 'view keeps referrer domain, width bucket, country');
check(clean({ e: 'view', page: 'trip', ref: 'https://a.com/path?x=1', w: 's' }) === null, 'full addresses refused');
check(clean({ e: 'js_error', at: 'app.js:120' }).key === 'at=app.js:120' && clean({ e: 'js_error', at: 'a b' }) === null, 'js_error only file:line');
check(!('ip' in (clean({ e: 'help_open', ip: '1.2.3.4' }) || {})) && clean({ e: 'help_open', ip: '1.2.3.4' }).key === '', 'extra fields ignored');

for (let i = 0; i < 3; i++) await hit({ e: 'trip_open', line: 'orange', when: 'today', via: 'list' });
await hit({ e: 'view', page: 'list', ref: '', w: 'm' }, { country: 'US' });
check((await hit('not json')).status === 400 && (await hit('x'.repeat(500))).status === 413, 'bad or oversized bodies rejected');
check((await hit({ e: 'trip_open', line: 'zzz' })).status === 204, 'invalid events answered quietly (204) and not stored');
const rows = db.prepare('SELECT * FROM counts').all();
check(rows.length === 2 && rows.find(r => r.event === 'trip_open').n === 3, 'counts add up per day + event + values');
check(!JSON.stringify(rows).match(/\d+\.\d+\.\d+\.\d+/), 'no IP-like data stored');

const s1 = await worker.fetch(new Request('https://x.dev/admin/stats'), env);
check(s1.status === 404, 'stats page hidden without key');
const s2 = await (await worker.fetch(new Request('https://x.dev/admin/stats?key=k3y'), env)).text();
check(s2.includes('trip_open') && s2.includes('line=orange|when=today|via=list') && s2.includes('noindex'), 'stats page lists totals');
const csv = await (await worker.fetch(new Request('https://x.dev/admin/stats?key=k3y&format=csv'), env)).text();
check(csv.startsWith('day,event,fields,count') && csv.includes('"3"'), 'CSV export');
db.prepare("INSERT INTO counts VALUES ('2020-01-01','view','page=list',5)").run();
await worker.scheduled({ cron: '17 9 * * *' }, env);
check(!db.prepare("SELECT * FROM counts WHERE day='2020-01-01'").all().length, 'daily cleanup removes counts older than ~13 months');
check(await (await worker.fetch(new Request('https://x.dev/index.html'), env)).text() === 'site', 'other paths serve the site');
// ---- live relay, CTA log, timer (t1-2 has no "live": it gets run 123 from config ctaRun) ----
const today = day(), hhmm = ms => chiLocal(ms).slice(11, 16), depart = hhmm(Date.now() - 10 * 60000);
const runsJson = JSON.stringify({ runs: [{ id: 't1', line: 'brown', date: today, depart, from: 'Kimball', to: 'Clark/Lake', live: { run: '123', date: today } },
  { id: 't1-2', line: 'orange', date: today, after: 't1', to: 'Midway' },
  { id: 't2', line: 'brown', date: '2020-01-01', depart: '15:00', to: 'Clark/Lake', live: { run: '9', date: '2020-01-01' } }] });
const env2 = { ...env, CTA_KEY: 'abc', ASSETS: { fetch: async r => new Response({ '/data/runs.json': runsJson, '/config.json': '{"ctaRun":"123"}' }[new URL(r.url).pathname] || 'site') } };
let ctaCalls = 0, ctaMode = 'ok', etaNow = [];
const chi = (off = 0) => chiLocal(Date.now() + off);
const E = (st, offMin, rt = 'Brn') => ({ staNm: st, arrT: chi(offMin * 60000), isApp: '0', isSch: '0', isDly: '0', isFlt: '0', rt, destNm: 'Loop', extra: 'x' });
globalThis.fetch = async u => { ctaCalls++; if (!String(u).includes('runnumber=123')) throw new Error('unexpected ' + u);
  if (ctaMode === 'down') return new Response('Service Unavailable', { status: 503 });
  if (ctaMode === 'notrun') return new Response(JSON.stringify({ ctatt: { tmst: chi(), errCd: '501', errNm: 'No trains' } }));
  return new Response(JSON.stringify({ ctatt: { tmst: chi(-20000), errCd: '0', eta: etaNow } })); };
const L = async id => (await worker.fetch(new Request('https://x.dev/api/live?trip=' + id), env2)).json();
const expire = () => db.prepare('UPDATE live_cache SET now_ms = 0').run();
check(Math.abs(chicagoMs(chi(-20000)) - (Date.now() - 20000)) < 2000, 'CTA local time <-> Chicago time zone');
etaNow = [E('Merchandise Mart', 2), E('Washington/Wells', 3)];
let r = await L('t1'); check(r.ok && r.eta[0].staNm === 'Merchandise Mart' && !('extra' in r.eta[0]) && r.ageSec >= 15 && r.ageSec <= 30, 'relay: CTA answer passed on, trimmed, server-measured age');
await L('t1'); await L('t1-2'); check(ctaCalls === 1, 'relay: riders within 30 s (any trip on the run) share one CTA call');
expire(); ctaMode = 'down'; r = await L('t1'); check(r.ok && r.eta.length === 2, 'relay: CTA error -> last good answer served');
let lrows = db.prepare('SELECT * FROM cta_log ORDER BY id').all();
check(lrows.length === 2 && lrows[0].body.includes('"extra":"x"') && lrows[1].status === 503 && lrows[1].note === 'http:503' && lrows[0].trips === 't1,t1-2', 'log: raw answers kept exactly, with status, flags and trips');
expire(); r = await L('t1'); expire(); r = await L('t1'); lrows = db.prepare('SELECT * FROM cta_log ORDER BY id').all();
check(lrows.length === 2 && lrows[1].repeats === 3, 'log: identical repeats folded into one row with a count');
ctaMode = 'ok'; etaNow = [E('Washington/Wells', 1), E('Quincy', 3), E('Kimball', 50), E('Merchandise Mart', -1)];
check(flags(200, { ctatt: { errCd: '0', eta: etaNow } }) === 'unsorted n=4', 'flags: out-of-order list spotted');
check(flags(200, { ctatt: { errCd: '0', eta: [E('A', 1), E('B', 2, 'Org')] } }) === 'lines:Brn+Org n=2' && flags(200, { ctatt: { errCd: '501' } }) === 'err:501', 'flags: line change and CTA error codes spotted');
etaNow = [E('Merchandise Mart', -0.5), E('Clark/Lake', 2)]; expire(); await L('t1');
etaNow = [E('Clark/Lake', 1)]; expire(); await L('t1');
check(db.prepare("SELECT station FROM passed").all().map(x => x.station).join() === 'Merchandise Mart', 'passed: station gone from the list after it was due is recorded');
db.prepare('DELETE FROM live_cache').run(); ctaMode = 'notrun'; r = await L('t1'); check(!r.ok && r.err === 'notrun', 'relay: train not in service yet -> notrun');
check((await L('t2')).err === 'notoday' && (await L('nope')).err === 'norun', 'relay: wrong day / unknown trip refused without calling CTA');
ctaMode = 'ok'; etaNow = [E('Clark/Lake', 1)]; db.prepare('DELETE FROM live_cache').run(); const before = ctaCalls;
check(await pollDue(env2) === 1 && ctaCalls === before + 1, 'timer: polls each due run once (trips sharing a run number counted once)');
check(await pollDue(env2, Date.now() + 5 * 3600e3) === 0, 'timer: leaves runs alone outside their window');
check(db.prepare("SELECT src FROM cta_log ORDER BY id DESC LIMIT 1").get().src === 'cron', 'timer: its calls are logged as cron');
const lg = u => worker.fetch(new Request('https://x.dev/admin/log' + u), env2);
check((await lg('')).status === 404, 'log browser hidden without key');
const list = await (await lg('?key=k3y')).text(); check(list.includes('>123<') && list.includes('t1,t1-2') && list.includes('class="odd"'), 'log browser: runs by day, odd ones highlighted');
const one = await (await lg(`?key=k3y&day=${today}&run=123`)).text(); check(one.includes('Download JSON') && one.includes('live=replay') && one.includes('Passed: Merchandise Mart'), 'log browser: one run with JSON, replay link and passed times');
const js = await (await lg(`?key=k3y&day=${today}&run=123&format=json`)).json(); check(js.rows.length >= 3 && typeof js.rows[0].body === 'object' && js.rows[0].body.ctatt, 'log export: JSON with parsed answers');
db.prepare("INSERT INTO cta_log (at, last_at, day, run, status, body) VALUES ('2020-01-01T10:00:00','2020-01-01T10:00:00','2020-01-01','9',200,'{}')").run();
await worker.scheduled({ cron: '17 9 * * *' }, env2); check(!db.prepare("SELECT * FROM cta_log WHERE day = '2020-01-01'").all().length, 'daily cleanup: CTA log older than 60 days deleted');

console.log(`\n${fails} failure(s)`); process.exit(fails ? 1 : 0);
