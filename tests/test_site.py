# Smoke + layout tests. Needs: pip install playwright && playwright install chromium
# Run from the repo root:  python tests/test_site.py      (screenshots go to tests/shots/)
import http.server, threading, functools, os, sys, json
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SHOTS = os.path.join(ROOT, 'tests', 'shots'); os.makedirs(SHOTS, exist_ok=True)
H = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
http.server.SimpleHTTPRequestHandler.log_message = lambda *a: None
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H); PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{PORT}/'
NOW = 'now=2026-12-04T10:00'
fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)

# chips must stay inside their tile and not overlap each other
LAYOUT_JS = '''() => { const out=[]; document.querySelectorAll('.tile').forEach((t,ti)=>{ const tr=t.getBoundingClientRect();
  const cs=[...t.querySelectorAll('.chip')].map(c=>({n:c.textContent,r:c.getBoundingClientRect()}));
  cs.forEach(c=>{ if(c.r.left<tr.left-1||c.r.right>tr.right+1||c.r.top<tr.top-1||c.r.bottom>tr.bottom+1) out.push('outside tile '+ti+': '+c.n); });
  for(let i=0;i<cs.length;i++)for(let j=i+1;j<cs.length;j++){const a=cs[i].r,b=cs[j].r;
    if(!(a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top)) out.push('overlap tile '+ti+': '+cs[i].n+' / '+cs[j].n);} });
  return out; }'''

with sync_playwright() as p:
    b = p.chromium.launch()
    def page(w=390, h=844):
        pg = b.new_page(viewport={'width': w, 'height': h}, device_scale_factor=1)
        pg.errors = []; pg.on('pageerror', lambda e: pg.errors.append(str(e)))
        pg.on('console', lambda m: m.type == 'error' and 'Failed to load resource' not in m.text and pg.errors.append(m.text))
        # block web fonts so tests run offline; fallback fonts are used
        pg.route('**/fonts.g*/**', lambda r: r.abort())
        return pg

    # ---- page 1 ----
    pg = page(); pg.goto(BASE + '?' + NOW + '&mode=day'); pg.wait_for_selector('.ticket')
    exp = sum(r['date'] >= '2026-12-04' for r in json.load(open(os.path.join(ROOT, 'data', 'runs.json')))['runs'])
    up = pg.locator('section.list > a.ticket').count(); check(up == exp, f'page 1 shows {exp} upcoming tickets (got {up})')
    check('DEC 4' in pg.locator('section.list > h2.day').first.inner_text().upper(), 'today first, under its day divider')
    check(pg.locator('section.list > h2.day').count() == len({r['date'] for r in json.load(open(os.path.join(ROOT, 'data', 'runs.json')))['runs'] if r['date'] >= '2026-12-04'}), 'one day divider per day')
    check('(20)' in pg.locator('.earlier summary').inner_text(), 'Earlier trips (20) bar')
    check(not pg.locator('.earlier').get_attribute('open'), 'earlier trips collapsed by default')
    pg.screenshot(path=f'{SHOTS}/p1_day.png', full_page=True)
    pg.click('#q'); check(pg.locator('#help').is_visible() and "How to ride 'em all" in pg.inner_text('#help') and pg.locator('#help .hk').count() == 2 and pg.locator('#help .hi').count() == 2, 'help card opens')
    pg.screenshot(path=f'{SHOTS}/p1_help.png'); pg.keyboard.press('Escape'); check(not pg.locator('#help').is_visible(), 'help card closes on Escape')
    pg.click('.earlier summary'); pg.screenshot(path=f'{SHOTS}/p1_day_history.png', full_page=True)
    # open a ticket and go back
    pg.goto(BASE + '?' + NOW + '&mode=day#run-r-1215a'); pg.wait_for_selector('.tile')
    check(pg.locator('.chip').count() == 33, f'red full run has 33 chips (got {pg.locator(".chip").count()})')
    first = pg.locator('.chip.o').inner_text(); check('2:43' in first and 'Howard' in first, 'origin chip Howard at 2:43')
    check('3:50' in pg.text_content('.stops'), '95th at 3:50 in list (2:43 + 67 min)')
    pg.click('#back'); pg.wait_for_selector('.p1'); check('#run' not in pg.url, 'back returns to list')
    check(not pg.errors, 'no console errors: ' + '; '.join(pg.errors)); pg.close()

    pg = page(); pg.goto(BASE + '?' + NOW + '&mode=night'); pg.wait_for_selector('.ticket'); pg.click('.earlier summary')
    pg.screenshot(path=f'{SHOTS}/p1_night_history.png', full_page=True); pg.close()

    # ---- page 2: each run, day + night, layout checks ----
    runs = json.load(open(os.path.join(ROOT, 'data', 'runs.json')))['runs']
    for r in runs:
        for mode in ('day', 'night'):
            pg = page(); pg.goto(f'{BASE}?{NOW}&mode={mode}#run={r["id"]}'); pg.wait_for_selector('.tile')
            pg.wait_for_function('[...document.images].every(i=>i.complete)')
            mono = pg.evaluate('''() => { const ys=[...document.querySelectorAll('.parts .chip')].map(c=>({n:c.textContent,y:c.getBoundingClientRect().top}));
              const list=[...document.querySelectorAll('.stops li span')].map(s=>s.textContent);
              const y=list.map(n=>{const c=ys.find(c=>c.n.endsWith(n)||c.n.includes(n));return c?c.y:null}).filter(v=>v!==null);
              let up=0,down=0; for(let k=1;k<y.length;k++){ if(y[k]>y[k-1]) down++; else if(y[k]<y[k-1]) up++; } return [up,down]; }''')
            check('then' in r or min(mono) <= max(1, (mono[0] + mono[1]) // 10), f'{r["id"]} {mode}: train reads one way on the page (up {mono[0]}, down {mono[1]})')
            bad = pg.evaluate(LAYOUT_JS)
            check(not bad, f'{r["id"]} {mode}: chips inside tiles, no overlaps ' + ('; '.join(bad[:4]) if bad else ''))
            check(pg.evaluate('[...document.images].every(i=>i.naturalWidth>0)'), f'{r["id"]} {mode}: map image loads')
            check(not pg.errors, f'{r["id"]} {mode}: no console errors ' + '; '.join(pg.errors))
            if mode == 'day' and r['date'] >= '2026-12-04': pg.screenshot(path=f'{SHOTS}/p2_{r["id"]}_{mode}.png', full_page=True)
            pg.close()

    # reversed run: origin is Howard and order is north -> south
    pg = page(); pg.goto(f'{BASE}?{NOW}&mode=day#run=r-1215a'); pg.wait_for_selector('.tile')
    items = pg.locator('.stops li').all_text_contents(); check(items[0].startswith('Howard') and items[-1].startswith('95th'), 'reversed run lists Howard first')
    pg.close()
    LOOPS = ['Washington/Wells', 'Quincy', 'LaSalle/Van Buren', 'Harold Washington Library', 'Clark/Lake', 'Washington/Wabash', 'Adams/Wabash']
    def stops(): return pg.locator('.stops li span').all_text_contents()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run=ob-1204a'); pg.wait_for_selector('.tile'); it = stops()
    check(it[-2:] == ['Roosevelt', 'Adams/Wabash'] and pg.locator('.chip.sk').count() == 6, 'orange to Loop: Roosevelt > Adams/Wabash, 6 Loop stations NO STOP')
    check(pg.locator('.skt polyline.on').count() >= 1 and pg.locator('.skt polyline:not(.on):not(.oe)').count() >= 4, 'orange to Loop: bypassed track grey, shortcut in line colour')
    check('Brown Line to Kimball' in pg.inner_text('a.linked.next'), 'orange to Loop: linked to the brown trip'); pg.click('a.linked.next'); pg.wait_for_function("location.hash.includes('ob-1204a-2')")
    pg.wait_for_selector('a.linked.prev'); it = stops()
    check(it[:4] == ['Adams/Wabash', 'Washington/Wabash', 'Clark/Lake', 'Merchandise Mart'] and it[-1] == 'Kimball' and pg.locator('.chip.sk').count() == 4, 'brown from Adams/Wabash: round to Merchandise Mart, 4 NO STOP')
    check('4:19' in pg.text_content('.stops') and 'Orange Line from Midway' in pg.inner_text('a.linked.prev'), 'linked brown trip: starts when the orange one arrives, links back'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run=bo-1204b-2'); pg.wait_for_selector('.tile'); it = stops()
    check(it[:4] == ['Clark/Lake', 'Washington/Wabash', 'Adams/Wabash', 'Roosevelt'] and pg.locator('.chip.sk').count() == 4, 'orange from Clark/Lake: via Wabash to Roosevelt, 4 NO STOP'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run=bo-1204b'); pg.wait_for_selector('.tile'); it = stops()
    check(it[-2:] == ['Merchandise Mart', 'Clark/Lake'] and pg.locator('.chip.sk').count() == 6, 'brown to Loop: Merchandise Mart > Clark/Lake, 6 NO STOP'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run=pk-1208b'); pg.wait_for_selector('.tile')
    items = pg.locator('.stops li span').all_text_contents()
    check(items[:8] == ['Clark/Lake', 'Washington/Wabash', 'Adams/Wabash', 'Harold Washington Library', 'LaSalle/Van Buren', 'Quincy', 'Washington/Wells', 'Clinton'], 'pink from Clark/Lake goes round the Loop to Clinton'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run-g-1127b'); pg.wait_for_selector('.tile')
    items = pg.locator('.stops li').all_text_contents()
    check('Garfield' in items[-3] and 'King Drive' in items[-2] and 'Halsted' not in ' '.join(items), 'green branch route skips the Ashland/63rd branch')
    pg.goto(f'{BASE}?{NOW}#run-g-1128a'); pg.wait_for_selector('.tile'); items = pg.locator('.stops li').all_text_contents()
    check(items[0].startswith('Harlem') and items[-1].startswith('Ashland/63rd'), 'green run to the Ashland/63rd branch')
    pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}#run=nope'); pg.wait_for_selector('.back'); check('not in the schedule' in pg.inner_text('main'), 'unknown run shows message'); pg.close()

    # ---- holiday theme ----
    pg = page(); pg.goto(BASE + '?' + NOW + '&theme=holiday&mode=day'); pg.wait_for_selector('.ticket')
    check('ALREADY UNWRAPPED (20)' in pg.inner_text('.earlier summary'), 'holiday wording on earlier bar')
    check('(or Santa)' in pg.inner_text('.foot'), 'holiday footer'); pg.click('.earlier summary')
    check('OPENED' in pg.inner_text('.earlier'), 'holiday OPENED stamp')
    pg.screenshot(path=f'{SHOTS}/p1_holiday.png', full_page=True)
    tag = pg.locator('a[href="#run-r-1219a"] .santa').inner_text()
    check('Santa' in tag and '11:15am' in tag and 'Howard' in tag, 'holiday: Santa photo tag on ticket ' + tag)
    check(pg.locator('section.list .santa').count() == 7, 'holiday: only flagged trains get the Santa tag')
    check(pg.evaluate("[...document.querySelectorAll('.santa span')].every(s=>s.scrollWidth<=s.clientWidth+1)"), 'holiday phone: Santa tag text not cut off')
    pg.click('#q'); check('Reindeer not included.' in pg.inner_text('#help .fine') and 'Find Santa.' in pg.inner_text('#help'), 'holiday help: Santa line + small print'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}&theme=holiday#run-r-1219a'); pg.wait_for_selector('.tile')
    check(pg.locator('.side .santa-t.sr').count() == 1 and pg.locator('.chip.hs > .sw').count() == 1 and pg.locator('.chip .hat').count() == 1, 'holiday: Santa banner + hat on the Howard chip'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}&theme=holiday&mode=day#run-ob-1205b'); pg.wait_for_selector('.tile')
    lab = pg.locator('.chip:has(.hat)').inner_text(); check('Midway' in lab and '2:25–3:45pm' in lab, 'holiday: the hat on a stop comes with its photo window, not alone beside the train time (' + lab.replace(chr(10), ' ') + ')')
    check(not pg.evaluate(LAYOUT_JS), 'holiday: labels with photo windows still fit, no overlaps'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}&theme=default'); pg.wait_for_selector('.ticket')
    check(pg.locator('.santa').count() == 0, 'default theme: no Santa tags'); pg.close()
    for mode, rid in (('night', 'r-1219a'), ('day', 'ob-1204a')):
        pg = page(); pg.goto(f'{BASE}?{NOW}&theme=holiday&mode={mode}'); pg.wait_for_selector('.ticket')
        check(pg.locator('.decor .t').is_visible() and pg.locator('.decor .l').is_visible(), f'holiday {mode}: light frame visible')
        pg.screenshot(path=f'{SHOTS}/p1_holiday_{mode}.png')
        pg.goto(f'{BASE}?{NOW}&theme=holiday&mode={mode}#run={rid}'); pg.wait_for_selector('.tile'); pg.wait_for_timeout(200)
        bad = pg.evaluate(LAYOUT_JS); check(not bad, f'holiday {mode} {rid}: layout ok ' + '; '.join(bad[:3]))
        pg.screenshot(path=f'{SHOTS}/p2_holiday_{rid}_{mode}.png'); pg.close()
    pg = page(); pg.goto(BASE + '?' + NOW + '&theme=default&mode=day'); pg.wait_for_selector('.ticket')
    check(not pg.locator('.decor').is_visible(), 'default theme: no light frame'); pg.close()

    # ---- MVP2: train position + status banner (trip b-1210a, Blue, Dec 10 3:17 PM) ----
    T8 = 'now=2026-12-10T15:45&mode=day'
    def p2(q):
        pg = page(); pg.goto(f'{BASE}?{q}#run-b-1210a'); pg.wait_for_selector('#tbar'); pg.wait_for_timeout(600); return pg
    pg = p2(T8)
    check(pg.locator('#tbar .stub').inner_text() == 'TIMETABLE' and 'Not live' in pg.inner_text('#tbar'), 'timetable banner')
    check(pg.locator('.tile #train').count() == 1, 'train icon is drawn inside a map part')
    check(pg.locator('#lnote').count() == 0, 'trip day: "not live" note left out (banner explains)')
    check(not pg.errors, 'mvp2 timetable: no console errors ' + '; '.join(pg.errors)); pg.screenshot(path=f'{SHOTS}/mvp2_timetable.png'); pg.close()
    pg = p2(T8 + '&live=mock&delay=4')
    t = pg.inner_text('#tbar'); check(pg.locator('#tbar .stub').inner_text() == 'LIVE' and ('Next:' in t or 'Arriving at' in t) and '4 min late' in t, 'live banner: next stop, time, delay')
    chips = pg.locator('.chip').all_inner_texts(); check(not any('~' in c or '✓' in c for c in chips), 'live: map chips keep timetable look')
    pg.screenshot(path=f'{SHOTS}/mvp2_live.png'); pg.close()
    pg = p2(T8 + '&live=mock&age=150'); check(pg.locator('#tbar .stub').inner_text() == 'LAST SEEN', 'stale data shows LAST SEEN'); pg.close()
    pg = p2(T8 + '&live=mock&fault=1'); check(pg.locator('#tbar .stub').inner_text() == 'TIMETABLE', 'fault flag falls back to timetable'); pg.close()
    pg = p2(T8 + '&live=mock&sch=1'); check(pg.locator('#tbar .stub').inner_text() == 'TIMETABLE', 'not-yet-departed (isSch) stays timetable'); pg.close()
    pg = p2('now=2026-12-10T15:07&mode=day'); check('Leaves in 10 min' in pg.inner_text('#tbar'), 'before departure: leaves in N min'); pg.close()
    pg = p2('now=2026-12-10T15:45&mode=night&live=mock')
    bg = pg.evaluate("getComputedStyle(document.querySelector('#tbar')).backgroundColor"); check(bg == 'rgb(241, 235, 221)', f'night banner is a cream panel ({bg})'); pg.close()
    pg = page(); pg.goto(f'{BASE}?now=2026-12-11T08:30#run-b-1210a'); pg.wait_for_selector('.tile'); pg.wait_for_timeout(400)
    check(pg.locator('#tbar').count() == 0 and pg.locator('#lnote').count() == 0, 'past trip: no train, no banner, no note'); pg.close()
    pg = page(); pg.goto(f'{BASE}?now=2026-12-08T09:00&live=mock#run-b-1210a'); pg.wait_for_selector('.tile')
    check(pg.inner_text('#lnote') == 'Estimated times · live here Thu Dec 10, once the train leaves.' and pg.locator('#tbar').count() == 0, 'future trip, live possible: says when it goes live'); pg.close()
    pg = page(); pg.goto(f'{BASE}?now=2026-12-08T09:00#run-b-1210a'); pg.wait_for_selector('.tile')
    check(pg.inner_text('#lnote') == 'Estimated times.', 'future trip, no live relay: no live promise'); pg.close()
    pg = p2('now=2026-12-10T15:07&mode=day&live=mock'); t = pg.inner_text('#tbar'); check('Leaves in 10 min' in t and "Goes live once it's moving" in t and 'Not live' not in t, 'trip day before leaving: goes live once moving'); pg.close()
    pg = page(); pg.goto(f'{BASE}?now=2026-12-10T15:45'); pg.wait_for_selector('.ticket')
    check('NOW' in pg.locator('section.list > a.ticket').first.inner_text(), 'page 1: running trip gets NOW tag'); pg.close()

    # ---- live quirks (trip bo-1204b: Brown Kimball 4:41 PM -> Clark/Lake, continues as Orange) ----
    def lv(q, wait=900):
        pg = page(); pg.goto(f'{BASE}?mode=day&theme=default&live=mock&{q}#run-bo-1204b'); pg.wait_for_selector('#tbar'); pg.wait_for_timeout(wait)
        t = pg.inner_text('#tbar'); return pg, t
    pg, t = lv('now=2026-12-04T16:50&late=12'); check('TIMETABLE' in t and 'Should have left 4:41' in t and 'Waiting for live data' in t, 'late start: waits at the first stop, says it should have left'); pg.close()
    pg, t = lv('now=2026-12-04T16:50&late=12&delay=0&sch=1'); check('expects it to leave about 4:53' in t, 'late start: CTA not-left-yet estimate shown'); pg.close()
    pg, t = lv('now=2026-12-04T16:58&late=12&delay=0'); check('LIVE' in t and '12 min late' in t, 'late start: switches to LIVE when data arrives, times shifted by the real delay'); pg.close()
    pg, t1 = lv('now=2026-12-04T17:00&delay=0'); pg.close(); pg, t2 = lv('now=2026-12-04T17:00&delay=0&wrap=1'); pg.close()
    check('LIVE' in t2 and t1.split('\n')[1] == t2.split('\n')[1], f'round-trip list out of order: same next stop ({t2.splitlines()[1]})')
    pg, t = lv('now=2026-12-04T16:45&speed=60&delay=0&age=0&gap=5-40', 600); a1 = pg.evaluate("document.querySelector('#train').style.transform")
    pg.wait_for_timeout(6500); t = pg.inner_text('#tbar'); a2 = pg.evaluate("document.querySelector('#train').style.transform")
    check('LAST SEEN' in t and 'Estimated' in t and a1 != a2, 'gap of errors: keeps last answer, LAST SEEN, train keeps moving on CTA times'); pg.close()
    pg, t = lv('now=2026-12-04T17:25&switch=1&delay=0'); check('ARRIVED' in t and 'Clark/Lake' in t and 'Orange Line' in t, 'line change at the end: arrived, continues as Orange'); pg.close()

    # ---- CTA Train Tracker link (config ctaRun 1225): banner only, when not live ----
    pg = page(); pg.goto(f'{BASE}?mode=day&theme=default&now=2026-12-04T10:00#run-bo-1204b'); pg.wait_for_selector('.tile')
    check(pg.locator('.meta a[href*="traintracker"]').count() == 0, 'CTA link not in the notes (declutter)'); pg.close()
    pg, t = lv('now=2026-12-04T16:50&late=12')
    check('Check CTA Train Tracker' in t and 'rn=1225' in pg.get_attribute('#tbar a', 'href') and pg.get_attribute('#tbar a', 'target') == '_blank', 'waiting banner offers CTA Train Tracker (rn=1225, new tab)')
    check('guess' in pg.get_attribute('#train', 'class'), 'waiting: train icon is a hollow ring (a guess)')
    pg.click('#tbar .go'); check(pg.locator('#train').count() == 1, 'banner "show train" button still works'); pg.close()
    pg, t = lv('now=2026-12-04T17:00&delay=0'); check('Check CTA Train Tracker' not in t and 'guess' not in (pg.get_attribute('#train', 'class') or ''), 'LIVE: clean banner, solid train icon'); pg.close()
    pg, t = lv('now=2026-12-04T17:00&delay=0&age=150'); check('guess' in pg.get_attribute('#train', 'class'), 'LAST SEEN: hollow train icon'); pg.close()

    # ---- replay of a recorded CTA log (data/replay-sample.json, trip bo-1204b) ----
    def rp(q, wait=1000):
        pg = page(); pg.goto(f'{BASE}?mode=day&theme=default&live=replay&log=data/replay-sample.json&{q}#run-bo-1204b'); pg.wait_for_selector('#tbar'); pg.wait_for_timeout(wait); return pg
    pg = rp('now=2026-12-04T16:45'); t = pg.inner_text('#tbar'); check('Should have left 4:41' in t, 'replay: CTA "no trains" before the late start -> waiting'); pg.close()
    pg = rp('now=2026-12-04T16:55'); t = pg.inner_text('#tbar'); check('LIVE' in t and '9 min late' in t, 'replay: first real answer -> LIVE, 9 min late'); pg.close()
    pg = rp('now=2026-12-04T16:58'); t = pg.inner_text('#tbar'); check('Next: Montrose' in t or 'Arriving at Montrose' in t, 'replay: round-trip list with nearest stop last -> right next stop'); pg.close()
    pg = rp('now=2026-12-04T17:03&speed=60', 4800); t = pg.inner_text('#tbar'); check('LAST SEEN' in t and 'Estimated' in t, 'replay: CTA outage -> LAST SEEN, keeps estimating'); pg.close()
    pg = rp('now=2026-12-04T17:34'); t = pg.inner_text('#tbar'); check('ARRIVED' in t and 'Orange Line' in t, 'replay: run turns Orange at Clark/Lake -> arrived, continues'); pg.close()

    # ---- skipped stops (data/skips.json) ----
    FIX = json.dumps({'skip': [{'stations': ['Belmont'], 'lines': ['red'], 'note': 'Track work.'}]})
    pg = page(); pg.route('**/data/skips.json', lambda r: r.fulfill(status=200, content_type='application/json', body=FIX))
    pg.goto(f'{BASE}?{NOW}&mode=day&theme=default#run-r-1215a'); pg.wait_for_selector('.tile')
    check('No stop at Belmont' in pg.inner_text('.sknote'), 'skip: short note under the ticket')
    check(pg.locator('.chip.sk').count() == 1 and 'NO STOP' in pg.locator('.chip.sk').inner_text(), 'skip: Belmont chip says NO STOP')
    check('NO STOP' in pg.locator('.stops li.sk').text_content(), 'skip: list says NO STOP')
    check(pg.locator('.tile .skt polyline').count() >= 2, 'skip: grey track drawn on both sides of Belmont')
    check(pg.locator('.nb.map.sk, .dot.sk').count() == 1, 'skip: station marker greyed on the map')
    check(not pg.evaluate(LAYOUT_JS), 'skip: layout ok'); pg.close()
    for rid in ('ob-1204a', 'g-1127b', 'go-1127c', 'pk-1208b', 'p-1216b'):
        pg = page(); pg.goto(f'{BASE}?{NOW}&mode=day#run-{rid}'); pg.wait_for_selector('.tile')
        check('State/Lake' not in pg.text_content('.tiles'), f'{rid}: State/Lake removed'); pg.close()
    pg = page(); pg.goto(f'{BASE}?{NOW}&mode=day#run-r-1215a'); pg.wait_for_selector('.tile')
    check(pg.locator('.sknote').count() == 0 and pg.locator('.chip.sk').count() == 0, 'skip: lines without skipped stops unchanged'); pg.close()

    # ---- usage counts (config hitEndpoint on; nothing personal sent) ----
    pg = page(); sent = []
    pg.route('**/config.json', lambda r: r.fulfill(status=200, content_type='application/json', body=json.dumps({**json.load(open(os.path.join(ROOT, 'config.json'))), 'hitEndpoint': '/api/hit'})))
    pg.route('**/api/hit', lambda r: (sent.append(json.loads(r.request.post_data)), r.fulfill(status=204)))
    pg.goto(f'{BASE}?{NOW}&track=1&src=facebook'); pg.wait_for_selector('.ticket'); pg.click('a[href="#run-ob-1204a"]'); pg.wait_for_selector('.tile')
    pg.click('a.linked.next'); pg.wait_for_selector('a.linked.prev'); pg.click('.stops summary'); pg.click('#back'); pg.wait_for_selector('.p1'); pg.click('#q'); pg.wait_for_timeout(600)
    ev = [x['e'] for x in sent]
    check({'src', 'view', 'trip_open', 'linked_tap', 'list_open', 'help_open'} <= set(ev), 'usage: events sent ' + ','.join(ev))
    check(any(x == {'e': 'trip_open', 'line': 'orange', 'when': 'today', 'via': 'list'} for x in sent) and any(x.get('e') == 'trip_open' and x.get('via') == 'linked' and x.get('line') == 'brown' for x in sent), 'usage: trip_open records line, day bucket and how it was opened')
    check('src=' not in pg.url, 'usage: ?src tag removed from the address after counting')
    check(all(set(x) <= {'e', 'page', 'ref', 'w', 'tag', 'line', 'when', 'via', 'from', 'to', 'mode', 'reason', 'at'} for x in sent), 'usage: only fixed fields, nothing personal')
    pg.close()
    pg = page(); sent2 = []
    pg.route('**/config.json', lambda r: r.fulfill(status=200, content_type='application/json', body=json.dumps({**json.load(open(os.path.join(ROOT, 'config.json'))), 'hitEndpoint': '/api/hit'})))
    pg.route('**/api/hit', lambda r: (sent2.append(1), r.fulfill(status=204)))
    pg.goto(f'{BASE}?{NOW}'); pg.wait_for_selector('.ticket'); pg.wait_for_timeout(400)
    check(not sent2, 'usage: demo links (?now=) are not counted'); pg.close()

    # ---- desktop ----
    pg = page(1280, 900); pg.goto(BASE + '?' + NOW + '&theme=holiday&mode=day'); pg.wait_for_selector('.ticket')
    hs = pg.evaluate("[...document.querySelectorAll('section.list a.ticket')].map(t=>t.getBoundingClientRect().height)")
    check(pg.evaluate("[...document.querySelectorAll('.santa span')].every(s=>s.scrollWidth<=s.clientWidth+1)"), 'desktop holiday: Santa tag text not cut off')
    check(max(hs) - min(hs) < 1, f'desktop holiday: Santa tag does not make tickets taller ({min(hs):.0f}-{max(hs):.0f}px)')
    pg.close()
    pg = page(1280, 900); pg.goto(BASE + '?' + NOW + '&mode=day'); pg.wait_for_selector('.ticket')
    cols = pg.evaluate("getComputedStyle(document.querySelector('.list')).gridTemplateColumns.split(' ').length")
    check(cols >= 3, f'desktop grid has >= 3 columns (got {cols})'); pg.screenshot(path=f'{SHOTS}/desk_p1.png', full_page=True)
    pg.goto(BASE + '?' + NOW + '&mode=night#run=b-1210a'); pg.wait_for_selector('.tile'); pg.wait_for_timeout(300)
    check(not pg.evaluate(LAYOUT_JS), 'desktop blue layout ok'); pg.screenshot(path=f'{SHOTS}/desk_p2_blue_night.png'); pg.close()
    b.close()
srv.shutdown()
print('\n%d failure(s)' % len(fails)); sys.exit(1 if fails else 0)
