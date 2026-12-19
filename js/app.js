/* Stop by Stop - plain JavaScript, no build step.
   Page 1 (#)            : list of runs as tickets.
   Page 2 (#run-<id>)    : the run's route on the map with the scheduled time at each stop.
   All text lives in themes/<theme>/strings.json, all data in data/*.json, settings in config.json. */
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const getJSON = url => fetch(url, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });
  const params = new URLSearchParams(location.search);
  const S = {}; // state: cfg, str, lines, runs, stations{}, mode, now
  const STALE_S = 180;   // s: a CTA answer older than this is "last seen", not live: ticket, trip page, stop card, pin line (H3, Dec 17)

  // ---------- time helpers ----------
  const hm = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const fmt = min => { const h = Math.floor(min / 60) % 24, m = min % 60; return { t: (h % 12 || 12) + ':' + String(m).padStart(2, '0'), ap: h < 12 ? 'AM' : 'PM' }; };
  const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dayLabel = s => { const [y, m, d] = s.split('-').map(Number); const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + dt.toLocaleDateString('en-US', { month: 'short' }) + ' ' + d; };
  const longLabel = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }); };
  // Chicago date and clock for a moment. Schedule and CTA times are Chicago times: a phone in another zone must not move a train to another
  // day or hour, so every "today" and "minutes now" goes through these two (day/date handoff, Dec 13), never the phone's own zone.
  const CHI_F = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const chiParts = d => Object.fromEntries(CHI_F.formatToParts(d).map(x => [x.type, x.value]));
  const chiYmd = d => { const p = chiParts(d); return p.year + '-' + p.month + '-' + p.day; };
  const chiMin = d => { const p = chiParts(d); return (+p.hour % 24) * 60 + +p.minute + (+p.second || 0) / 60; };   // minutes after midnight
  // ?now=2026-12-10T15:07 (previews, tests) is Chicago time on any machine; with an offset (...-08:00, %2B09:00, Z) it is that exact moment
  const chiDate = v => { if (/(Z|[+-]\d\d:\d\d)$/i.test(v)) return new Date(v); const u = new Date((v.length > 10 ? v : v + 'T00:00') + 'Z');
    return new Date(2 * u - new Date(chiYmd(u) + 'T00:00Z') - chiMin(u) * 60000); };
  const addDay = (s, n) => { const [y, m, d] = s.split('-').map(Number); return ymd(new Date(y, m - 1, d + n)); };
  const wkday = date => dayLabel(date).split(' ')[0].toUpperCase();   // "MON"
  const spokenDay = date => longLabel(date).replace(/,/g, '');          // "Monday December 14"
  // the day header of both lists: "TODAY · SUN DEC 13", "TOMORROW · MON DEC 14", "TUE DEC 15" (day/date handoff, Dec 13)
  function dayHead(date) {
    const s = S.str, t = chiYmd(S.now), l = dayLabel(date).toUpperCase();
    return date === t ? s.today + ' · ' + l : date === addDay(t, 1) ? s.tomorrow + ' · ' + l : l;
  }
  // one time line for the stop card and the ticket: big time, AM/PM, then `extra` on the same baseline; aria-label "3:17 PM, Monday December 14".
  // The day itself is said by the day header (both lists), the weekday after AM/PM (card) and the "DEPARTS · MON 14" line (ticket)
  function timeLine(f, date, cls, extra) {
    return `<span class="${cls} tline" aria-label="${esc((f.say || f.t.replace(/^~/, '') + ' ' + f.ap) + ', ' + spokenDay(date))}"><b>${f.t}</b><small>${f.ap}</small>${extra || ''}</span>`;
  }

  // the small top line, one wording for the ticket and the trip page: "DEPARTS · TUE 15" / "DEPARTS · TODAY"; a parked train "PARKED · SAT 12"
  // (capitals by CSS). The date is bold ink, the word before it quiet.
  const dayShort = date => wkday(date) + ' ' + +date.slice(8);   // "TUE 15"
  function departLine(run) {
    const s = S.str, t = run.date === chiYmd(S.now) ? s.today : dayShort(run.date);
    return `${esc(run.parked ? s.parked : s.departs)} · <b>${esc(t)}</b>`;
  }

  // ---------- skipped stops (data/skips.json) ----------
  // rule: {stations: [...], lines: "all" | [...], from?: "YYYY-MM-DD", to?: "YYYY-MM-DD", note?: "..."}
  const skipRule = (run, name) => (S.skips || []).find(r => (r.stations || []).includes(name) &&
    (r.lines === 'all' || r.lines === '*' || (r.lines || []).includes(run.line)) &&
    (!r.from || run.date >= r.from) && (!r.to || run.date <= r.to));


  // ---------- usage counts (no cookies, no IDs, no IP; see claude/usage-analytics.md) ----------
  // Sends tiny fixed-value events to config.hitEndpoint ("" = off). Skipped when the browser asks not to be tracked.
  // config.version tags every event (owner bumps it on each UX change). ?me=1 on this device = owner, never counted (?me=0 undoes it).
  // Events and what they answer: docs/research/usage-analytics-additions.md (Dec 12 part).
  const Track = (() => {
    let on = false, owner = false, errs = 0, once = {}, trip = false;
    const ME = 'sbs_me', SEEN = 'sbs_seen';
    // a page opened ahead of time or in a background tab counts only once somebody sees it: events wait here until then
    let wait = document.visibilityState === 'visible' ? null : [];
    document.addEventListener('visibilitychange', () => { if (wait && document.visibilityState === 'visible') { const q = wait; wait = null; q.forEach(post); } });
    const send = o => { if (!on) return; if (wait) wait.push(o); else post(o); };
    const post = o => { if (o.e === 'view') o = { ...o, ...first() }; const b = JSON.stringify({ ...o, v: String(S.cfg.version || '') });
      try { if (!navigator.sendBeacon || !navigator.sendBeacon(S.cfg.hitEndpoint, new Blob([b], { type: 'text/plain' }))) fetch(S.cfg.hitEndpoint, { method: 'POST', body: b, keepalive: true }); } catch (e) { /* never break the page */ } };
    // visitors without an ID: the last Chicago date this browser counted a view, kept on the device and never sent. ever = no date yet,
    // today = the date is an earlier day, no = already counted today. Storage blocked = the field is left out.
    const first = () => { try { const d = chiYmd(new Date(S.n0 + (Date.now() - S.t0) * S.speed)), was = localStorage.getItem(SEEN); localStorage.setItem(SEEN, d); return { first: !was ? 'ever' : was === d ? 'no' : 'today' }; } catch (e) { return {}; } };
    const isBot = () => navigator.webdriver === true || /HeadlessChrome|bot|crawl|spider|Lighthouse/i.test(navigator.userAgent.replace(/cubot/gi, ''));   // Cubot: a phone brand; same list in worker/index.js
    const inst = () => { try { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true ? 'y' : 'n'; } catch (e) { return 'n'; } };   // opened from the home screen
    function init() {
      // demo links with ?now= are not counted; &track=1 forces counting (tests)
      let me = false; const m = params.get('me');
      try { if (m === '1') localStorage.setItem(ME, '1'); else if (m === '0') localStorage.removeItem(ME); me = localStorage.getItem(ME) === '1'; } catch (e) { me = m === '1'; }
      owner = me;
      if (m !== null) try { const u = new URL(location.href); u.searchParams.delete('me'); history.replaceState(null, '', u.pathname + u.search + u.hash); } catch (e) { /* ignore */ }
      on = !me && !!S.cfg.hitEndpoint && (params.get('track') === '1' || (navigator.doNotTrack !== '1' && !navigator.globalPrivacyControl && !params.get('now') && !isBot()));
      const src = params.get('src');
      if (src) { send({ e: 'src', tag: src.toLowerCase().slice(0, 20) }); try { const u = new URL(location.href); u.searchParams.delete('src'); history.replaceState(null, '', u.pathname + u.search + u.hash); } catch (e) { /* ignore */ } }
      addEventListener('error', ev => { if (errs++ < 1 && ev.filename) send({ e: 'js_error', at: ev.filename.split('/').pop().split('?')[0] + ':' + ev.lineno }); });
      // dead_tap: a tap on something that looks tappable but does nothing (one per kind per page view). Real controls are ignored.
      document.addEventListener('click', e => { const t = e.target; if (!t.closest || t.closest('a,button,[role=button],summary,input,select,label,textarea,#tbar,#help,#letter,.band,.toast,.dk .stops li,.dk .tile [data-i]')) return;   // desktop: stops on the list and map are linked
        const tr = document.querySelector('#train svg'), r = tr && tr.getBoundingClientRect();   // the icon lets taps through to the map
        const st = t.closest('.chip,.stops li,.dot,.nb'), k = st && st.dataset.i;   // a passed stop: greyed, no time
        const el = r && r.width && Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)) <= 24 ? 'train'
          : st && k && document.querySelector(`.chip[data-i="${k}"][data-st="past"]`) ? 'past_stop' : t.closest('.chip b') ? 'time_chip' : st ? 'station'
          : t.closest('.dt,.dayh') ? 'date' : t.closest('.ticket.dim') ? 'dim_text' : t.closest('.ticket') ? 'ticket_text'
          : t.closest('.zoom,.lchip,.santa-t,.sknote,.change,.pst,.ran') ? 'other' : t.closest('.tile') ? 'map' : '';
        if (el) one('dead_tap', { e: 'dead_tap', el }, el); });
      // engaged: the first real input on a page view (bots almost never send one; a page scrolling by itself isn't input)
      ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(n => addEventListener(n, e => { if (S.page && e.isTrusted) one('engaged', { e: 'engaged', page: S.page === 2 ? 'trip' : 'list' }); }, { capture: true, passive: true }));
      // cta_follow: a tap on the link to CTA's own Train Tracker
      document.addEventListener('click', e => { if (S.cur && e.target.closest && e.target.closest('#tbar a[target="_blank"]')) send({ e: 'cta_follow', line: S.cur.run.line }); }, true);
      // map_use: first pan or zoom the user starts on the trip map (drag, pinch, wheel). Scripted scrolling sends no touch/wheel/pointer events.
      let p0 = null;
      const onMap = t => S.page === 2 && t && t.closest && t.closest('.tiles .leg') && !t.closest('a,button,summary');
      const use = () => S.cur && one('map_use', { e: 'map_use', line: S.cur.run.line });
      addEventListener('wheel', e => { if (onMap(e.target)) use(); }, { passive: true });
      addEventListener('touchstart', e => { p0 = onMap(e.target) ? [e.touches[0].clientX, e.touches[0].clientY] : null; if (p0 && e.touches.length > 1) use(); }, { passive: true });
      addEventListener('touchmove', e => { if (p0 && (e.touches.length > 1 || Math.hypot(e.touches[0].clientX - p0[0], e.touches[0].clientY - p0[1]) > 10)) use(); }, { passive: true });
      addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' && onMap(e.target)) p0 = [e.clientX, e.clientY]; else if (e.pointerType === 'mouse') p0 = null; });
      addEventListener('pointermove', e => { if (p0 && e.pointerType === 'mouse' && e.buttons && Math.hypot(e.clientX - p0[0], e.clientY - p0[1]) > 10) use(); });
      addEventListener('gesturestart', e => { if (onMap(e.target)) use(); });   // Safari pinch
    }
    const one = (kind, o, sub = '') => { if (once[kind + sub]) return; once[kind + sub] = 1; send(o); };
    const ref = () => { try { const h = new URL(document.referrer).hostname.replace(/^www\./, ''); return h && h !== location.hostname ? h.slice(0, 40) : ''; } catch (e) { return ''; } };
    const w = () => innerWidth < 600 ? 's' : innerWidth < 1000 ? 'm' : 'l';
    const when = d => { const t = chiYmd(S.now); if (d < t) return 'past'; if (d === t) return 'today';
      const n = (new Date(d + 'T12:00') - new Date(t + 'T12:00')) / 864e5; return n <= 7 ? '1-7d' : '8d+'; };
    return { init, send, one,
      view: (page, more) => { once = {}; trip = page === 'trip'; send({ e: 'view', page, ref: ref(), w: w(), inst: inst(), ...more }); },
      trip: (run, via, state) => send({ e: 'trip_open', line: run.line, when: when(run.date), via, ...(state ? { state } : {}) }),
      back: how => { if (trip) { trip = false; send({ e: 'back', how }); } },   // trip page -> list, once per trip view
      // owner's own devices only (?me=1): one plain line at the very bottom of both pages, so a test visit can be told from a counted one
      note: () => { if (!owner || $('#own')) return; const p = document.createElement('p'); p.id = 'own'; p.textContent = S.str.ownerMode; $('#app').after(p); } };
  })();

  // ---------- boot ----------
  async function boot() {
    try {
      S.cfg = await getJSON('config.json'); Track.init();
      const theme = params.get('theme') || S.cfg.theme || 'default';
      const [base, over, lines, runs] = await Promise.all([
        getJSON('themes/default/strings.json'),
        theme === 'default' ? {} : getJSON('themes/' + theme + '/strings.json').catch(() => ({})),
        getJSON('data/lines.json'), getJSON('data/runs.json')]);
      S.skips = ((await getJSON('data/skips.json').catch(() => ({}))).skip) || [];
      S.str = Object.assign({}, base, over); Track.note();
      S.lines = lines; S.runs = winRuns(runs.runs);
      if (theme !== 'default') await new Promise(r => { const l = $('#theme-css'); l.onload = l.onerror = r; l.href = 'themes/' + theme + '/theme.css'; });
      document.documentElement.dataset.theme = theme;
      S.now = params.get('now') ? chiDate(params.get('now')) : new Date();
      S.t0 = Date.now(); S.n0 = S.now.getTime(); S.speed = +params.get('speed') || 1;
      dayNight(); setInterval(dayNight, 60000 / (S.speed > 1 ? Math.min(S.speed, 10) : 1));
      document.addEventListener('visibilitychange', () => { if (!document.hidden) dayNight(); });
      S.stations = {}; S.pin = pinGet();
      document.title = S.str.pageTitle || S.str.appName;
      addEventListener('hashchange', route);
      let rt, lastW = innerWidth; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (S.page === 2 && innerWidth !== lastW) { lastW = innerWidth; route(); } }, 150); });
      const today = chiYmd(S.now);
      await Promise.all([...new Set(S.runs.flatMap(r => legsOf(r).map(l => l.line)))].map(l => getJSON('data/stations_' + l + '.json').then(j => { S.stations[l] = j; }).catch(() => {}))
        .concat(getJSON('data/holiday_times.json').then(j => { S.hol = j; }).catch(() => { S.hol = {}; })));   // the holiday train's usual delay (expectedAt)
      await linkTrips();
      await fromLink();
      route();
    } catch (e) {
      $('#app').innerHTML = '<div class="wrap"><p class="note">Could not load the schedule. ' + esc(e.message) +
        '<br>Tip: open this site through a web server (for example GitHub Pages or "python -m http.server"), not as a file.</p></div>';
      console.error(e);
    }
  }

  // day / night. mode auto = the Chicago clock alone: night from 5 PM to 7 AM, on any phone. Re-checked every minute and when the phone shows
  // the page again; a switch swaps the trip map's picture in place (no redraw). Dec 15, Z: "dark mode is on at this time of the day": a phone
  // set to dark forced night at midday (prefers-color-scheme won over the clock), and a page opened in the evening stayed dark the next day.
  function dayNight() {
    const m = params.get('mode') || S.cfg.mode || 'auto', h = Math.floor(chiMin(new Date(S.n0 + (Date.now() - S.t0) * S.speed)) / 60);
    const md = m === 'auto' ? (h >= 17 || h < 7 ? 'night' : 'day') : m;
    if (md === S.mode) return;
    S.mode = md; document.documentElement.classList.toggle('night', md === 'night');
    document.querySelectorAll('meta[name="theme-color"]').forEach(x => { x.content = md === 'night' ? '#1B1712' : '#F1EBDD'; });   // phone's top bar
    document.querySelectorAll('.tile > img[src^="maps/map_"]').forEach(i => { i.src = i.getAttribute('src').replace(/_(day|night)\.svg$/, '_' + md + '.svg'); });
  }

  // how a trip page was reached (for trip_open "via")
  document.addEventListener('click', e => { const a = e.target.closest && e.target.closest('a[href^="#run-"]'); if (!a) return;
    if (a.classList.contains('linked')) { S.via = 'linked'; const to = S.runs.find(r => '#run-' + encodeURIComponent(r.id) === a.getAttribute('href')), fr = S.runs.find(r => r.id === (to && (to.prevId === undefined ? '' : to.prevId)));
      Track.send({ e: 'linked_tap', from: (S.cur && S.cur.run.line) || '', to: (to && to.line) || '' }); }
    else { const run = S.runs.find(r => '#run-' + encodeURIComponent(r.id) === a.getAttribute('href')), c = a.classList;
      S.fromPin = c.contains('pass'); S.via = S.fromPin ? 'card' : 'list';   // the stop card, or a ticket (and how it looked)
      S.look = S.fromPin ? '' : c.contains('dim') ? 'dim' : c.contains('go') ? 'glow' : 'normal';
      if (S.fromPin && run) Track.send({ e: 'card_tap', line: run.line, state: c.contains('k-live') || c.contains('k-here') ? 'live' : 'scheduled' }); } }, true);

  function route() {
    const m = location.hash.match(/^#run[-=](.+)$/);
    if (location.hash === '#pick') { S.pickBack = S.page === 1; if (S.page !== 1) page1(); openPick(); return; }   // came from page 1 = Back undoes the step
    closePick();
    if (m) page2(decodeURIComponent(m[1])); else if (S.page !== 1) { Track.back('browser'); page1(); }
  }

  // ---------- photo with Santa (holiday theme only; runs.json: "santa": {"at", "from", "to"} or a list of them) ----------
  const HAT = '<svg class="hat" width="18" height="16" viewBox="0 0 18 16" aria-hidden="true"><path d="M2 12 C4 5 9 1 14 3 L12 12 Z" fill="#C60C30" stroke="currentColor" stroke-width="1.2"/><circle cx="14.5" cy="3.2" r="2.3" fill="#fff" stroke="currentColor" stroke-width="1"/><rect x="1" y="11" width="13" height="4" rx="2" fill="#fff" stroke="currentColor" stroke-width="1"/></svg>';
  function santa(run, CT) {
    if (!run.santa || !S.str.santa) return [];
    const finalTo = legsOf(run).slice(-1)[0].to;
    return [].concat(run.santa).map(x => {
      const at = x.at || finalTo; let from = x.from && hm(x.from), to = x.to && hm(x.to);
      if (from == null && CT) { const k = CT.order.find(k => CT.info[k].name === at); if (k != null) from = CT.times[k]; }
      if (from == null) return { at, title: S.str.santa, when: at, text: `${S.str.santa}, ${at}` };
      if (to == null) to = from + 30;
      const f = fmt(from), t = fmt(to), when = `${f.t}${f.ap !== t.ap ? f.ap.toLowerCase() : ''}–${t.t}${t.ap.toLowerCase()} · ${at}`;
      return { at, title: S.str.santa, when, range: when.split(' · ')[0], text: `${S.str.santa}, ${when}` };
    });
  }
  const santaTag = L => L.length ? `<div class="santa" title="${esc(L.map(s => s.text).join('; '))}">${HAT}<b>${esc(S.str.santaShort || L[0].title)}</b><span>${esc(L[0].when)}${L.length > 1 ? ' +' + (L.length - 1) : ''}</span></div>` : '';

  // the train bulb (trip page marker, page-1 tickets): glow, paper halo, socket, bulb, glint
  const BULB = '<svg class="bulb" viewBox="-20 -10 40 46" aria-hidden="true"><circle class="glo" cx="0" cy="14" r="17"/><circle class="halo" cx="0" cy="13" r="10"/><rect class="cap" x="-3.5" y="-1" width="7" height="6" rx="1"/><path class="bd" d="M-6 5 C-8.5 12 -6 21 0 23.5 C6 21 8.5 12 6 5 Z"/><ellipse class="gl" cx="-2.2" cy="11" rx="1.5" ry="3"/></svg>';
  // sign-style arrow on the ticket stub: tap the ticket to see every stop
  const ARW = '<svg class="arw" width="34" height="24" viewBox="0 0 34 24" aria-hidden="true"><path d="M2 12h24M18 3l10 9-10 9" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="square" stroke-linejoin="miter"/></svg>';

  // ---------- a time window (runs.json kind "window": Yellow, Dec 22; docs/research/2026-12-18-yellow-window-handoff.md) ----------
  // Every train on the line is a Holiday Train between two times: no single train, so no run number, no live, no times per trip.
  // ends: [{station, toward, label?, from, until}] = first and last departure at each end of the line. The other fields the app sorts and groups by
  // (depart, from, to) come from them here. Unknown kinds and broken windows are left out: the rest of the list still shows.
  const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
  const winOk = r => Array.isArray(r.ends) && r.ends.length > 0 && r.ends.every(e => e && e.station && e.toward && HM.test(e.from) && HM.test(e.until) && hm(e.from) < hm(e.until));
  const winRuns = list => (list || []).filter(r => r.kind == null || (r.kind === 'window' && winOk(r))).map(r => r.kind == null ? r
    : Object.assign({}, r, { win: true, ctaRun: '', live: null, depart: r.ends.map(e => e.from).sort()[0], from: r.from || r.ends[0].station, to: r.to || r.ends[0].toward }));
  // a trip by its id, or by one it replaced (aka: old shared links)
  const findRun = id => S.runs.find(r => r.id === id) || S.runs.find(r => (r.aka || []).includes(id));
  // each station in route order: its departures {to, from, until} in minutes, the last stop of a direction left out (nothing leaves there);
  // end = when the last train gets in. About = worked out from the stop minutes, not published
  function winAt(run) {
    const st = S.stations[run.line], by = {}; let end = 0; if (!st) return null;
    for (const e of run.ends) {
      const T = trip({ line: run.line, from: e.station, to: e.toward, depart: e.from }, st), t0 = T.times[T.origin], dt = hm(e.until) - t0;
      end = Math.max(end, T.times[T.dest] + dt);
      T.order.forEach(i => { const w = by[i] = by[i] || { i, name: st.stations[i].name, dirs: [] }; if (i !== T.dest) w.dirs.push({ to: e.label || e.toward, from: T.times[i], until: T.times[i] + dt, about: i !== T.origin }); });
    }
    const stops = Object.keys(by).map(Number).sort((a, b) => a - b).map(i => { const w = by[i], d = w.dirs;
      return Object.assign(w, { from: Math.min(...d.map(x => x.from)), until: Math.max(...d.map(x => x.until)), about: d.some(x => x.about) }); }).filter(w => w.dirs.length);
    return { stops, from: Math.min(...run.ends.map(e => hm(e.from))), until: Math.max(...run.ends.map(e => hm(e.until))), end };
  }
  // where the clock is (Chicago): soon | on | last (the last train is on its way) | done
  function winStep(run) {
    const W = winAt(run), c = chiNow(); if (!W || run.date > c.day) return 'soon';
    return run.date < c.day || c.min >= W.end ? 'done' : c.min >= W.until ? 'last' : c.min >= W.from ? 'on' : 'soon';
  }
  // "3:08–6:53" + "PM" ("11:08 AM–1:20" + "PM" when they differ)
  const rng = (a, b) => { const f = fmt(Math.round(a)), t = fmt(Math.round(b)); return { t: `${f.t}${f.ap !== t.ap ? ' ' + f.ap : ''}–${t.t}`, ap: t.ap, say: `${f.t} ${f.ap} to ${t.t} ${t.ap}` }; };
  // one station's line: "To Skokie 3:08–6:53" at an end, "About 3:15–7:18, both directions" between; once its last one left "To Skokie ended 6:53"
  function winLine(w, over) {
    const s = S.str, b = x => `<b>${esc(x)}</b>`, many = w.dirs.length > 1, f = fmt(Math.round(w.until)).t, dir = many ? s.winBoth : s.winTo.replace('{to}', w.dirs[0].to);
    if (over) return (w.about ? s.winEndedAbout : s.winEnded).split('{t}').map(esc).join(b(f)).replace('{dir}', esc(dir));
    const r = b(rng(w.from, w.until).t);
    return w.about ? `${esc(s.winAbout)} ${r},<br>${esc(dir.charAt(0).toLowerCase() + dir.slice(1))}` : `${esc(dir)} ${r}`;
  }
  function winTicket(run, past, withDate) {
    const s = S.str, W = winAt(run), L = S.lines[run.line], r = rng(W ? W.from : hm(run.depart), W ? W.until : hm(run.depart)), step = past ? 'done' : winStep(run), today = run.date === chiYmd(S.now);
    const on = step === 'on' || step === 'last', fade = today && !past ? tripFade(run) : 'normal';
    const top = past ? esc(s.completed) : on ? `${esc(s.winRunning)} · <b>${esc(s.winNow)}</b>` : step === 'done' ? `<b>${esc(s.winDone)}</b>` : `${esc(s.winStarts)} · <b>${esc(today ? s.today : dayShort(run.date))}</b>`;
    const pl = past ? '' : pinLine(run), state = past ? s.past : on ? s.winRunning + ' ' + s.winNow : step === 'done' ? s.winDone : '';
    const aria = `${lineNm(run.line)} ${s.lineWord.toLowerCase()}, ${longLabel(run.date)}, ${r.say}. ${s.winEvery}.${state ? ' ' + state + '.' : ''}${pl ? ' ' + pl : ''}`;
    const inner = `<div class="body">${withDate ? `<div class="date">${esc(dayLabel(run.date))}</div>` : ''}<div class="nx"><span class="tb${on ? ' lit' : ''}">${BULB}</span><small>${top}</small></div>
      ${timeLine(r, run.date, 'when win')}<div class="from">${esc(s.winEvery)}</div>${pl ? `<div class="pinl">${esc(pl)}</div>` : ''}</div>${past ? `<span class="stamp" aria-hidden="true">${esc(s.past)}</span>` : ''}
      <div class="stub" style="--lc:${L.color};--lt:${L.text}">${past ? '' : `<div class="vb">${esc(s.stubPreview)}</div>${ARW}`}<div class="ln">${esc(L.label)}</div></div>`;
    return past ? `<div class="ticket past win" role="group" data-run="${esc(run.id)}" aria-label="${esc(aria)}">${inner}</div>`
      : `<a class="ticket win${on ? ' go' : ''}${fade === 'dim' ? ' dim' : ''}" style="--lc:${L.color}" data-fade="${fade}" href="#run-${encodeURIComponent(run.id)}" aria-label="${esc(aria)}">${inner}</a>`;
  }
  // the trip page's loud line and the station plates, redrawn each minute (winTick)
  function winBar(run) {
    const s = S.str, W = winAt(run), step = winStep(run), today = run.date === chiYmd(S.now), tm = m => tmLow(m), dy = today ? s.today : dayShort(run.date);
    const [day, big] = step === 'soon' ? [dy, s.winStartsAt.replace('{t}', tm(W.from))] : step === 'on' ? [s.winNow, s.winUntil.replace('{t}', tm(W.until))]
      : step === 'last' ? [s.winNow, s.winLast] : [dy, today ? s.winDone : s.completed];
    return `<span class="l2"><span class="dep">${esc(s.winEveryTrain)} · <b>${esc(day)}</b></span> <span class="a"><b>${esc(big)}</b></span></span>`;
  }
  function winPlates(run) {
    const c = chiNow(); return winAt(run).stops.map(w => { const over = run.date < c.day || (run.date === c.day && c.min > w.until), my = S.pin && S.pin.line === run.line && S.pin.name === w.name;
      return `<div class="wp${over ? ' over' : ''}" data-i="${w.i}"><h2>${esc(w.name)}</h2>${my ? `<i class="ys">${esc(S.str.yourStopTag)}</i>` : ''}<p>${winLine(w, over)}</p></div>`; }).join('');
  }
  // the line's own short map: the first stop's plate beside it, the others under the track, the one furthest right first, so no leader crosses a plate
  function winMap(run, W) {
    const st = S.stations[run.line].stations, at = winAt(run).stops.map(w => st[w.i]), x0 = Math.min(...at.map(p => p.x)), y0 = Math.min(...at.map(p => p.y)), PX = 22, PY = 30;
    const sx = Math.min(W < 330 ? .4 : .616, (W - 2 * PX) / Math.max(1, Math.max(...at.map(p => p.x)) - x0)), sy = 1.6;
    S.winPos = {}; winAt(run).stops.forEach(w => { const p = st[w.i]; S.winPos[w.i] = { x: PX + (p.x - x0) * sx, y: PY + (p.y - y0) * sy }; });
    return `<div class="tile wmap" style="width:${W}px"><img alt="" src="maps/map_${run.line}_${S.mode}.svg" style="left:0;top:0;transform-origin:0 0;transform:translate(${(PX - x0 * sx).toFixed(1)}px,${(PY - y0 * sy).toFixed(1)}px) scale(${sx.toFixed(3)},${sy})">
      <svg class="ldr" aria-hidden="true"></svg>${Object.values(S.winPos).map(p => `<i class="dot" style="left:${p.x.toFixed(1)}px;top:${p.y.toFixed(1)}px"></i>`).join('')}<div class="wps">${winPlates(run)}</div></div>`;
  }
  function winFit() {
    const t = $('.wmap'); if (!t) return; const W = t.clientWidth, els = [...t.querySelectorAll('.wp')].map(e => ({ e, p: S.winPos[e.dataset.i] })), top = els.reduce((a, b) => b.p.y < a.p.y ? b : a);
    const put = (o, l, y) => { o.e.style.left = Math.max(0, Math.min(l, W - o.e.offsetWidth)) + 'px'; o.e.style.top = y + 'px'; return y + o.e.offsetHeight; };
    const low = Math.max(...els.map(o => o.p.y)); let y = Math.max(put(top, top.p.x + 40, 0), low) + 40, d = '';
    els.filter(o => o !== top).sort((a, b) => b.p.x - a.p.x).forEach(o => { d += `<path d="M${o.p.x.toFixed(1)} ${(o.p.y + 6).toFixed(1)}V${y + 4}"/>`; y = put(o, o.p.x - 13, y) + 24; });
    t.style.height = y - 14 + 'px'; const v = t.querySelector('.ldr'); v.setAttribute('width', W); v.setAttribute('height', y); v.innerHTML = d;
  }
  function winTick() {
    const R = S.cur && S.cur.run; if (S.page !== 2 || !R || !R.win || !$('.wmap')) return clearInterval(S.winT); if (document.hidden) return;
    const b = $('#tbar'), h = winBar(R), w = $('.wps'), p = winPlates(R); if (S.winH === h + p) return; S.winH = h + p; b.innerHTML = h; w.innerHTML = p; winFit();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.cur && S.cur.run.win) winTick(); });

  // ---------- page 1 ----------
  function ticket(run, past, withDate) {
    if (run.win) return winTicket(run, past, withDate);
    const legs = legsOf(run), L = S.lines[run.line] || { label: run.line.toUpperCase(), color: '#565A5C', text: '#fff' };
    const L2 = legs.length > 1 ? S.lines[legs[legs.length - 1].line] : null;
    // Dec 11 risk fixes (docs/pm/hide-to-simplify-plan.md): no glow from the clock alone, only what CTA says (lv); the same train's next trip
    // live (back-to-back legs, nextLive) = this one stops glowing and dims. pk: train parked at one station (photos), no ride, never live
    // past (in the Earlier trips fold: an earlier day, or completed today): the time CTA logged it leaving, else the timetable, as its trip page
    const pk = !!run.parked, lf = past && !pk && S.ranDep ? S.ranDep[run.id] : null, t = fmt(lf != null ? Math.round(lf) : hm(run.depart)), today = run.date === chiYmd(S.now), nl = today && !past && !pk && nextLive(run);
    const lv = today && !past && !pk && !nl && S.lv && S.lv[run.id], go = !!(lv && lv.on);
    const fade = today && !past ? tripFade(run) : 'normal', dimC = fade === 'dim' ? ' dim' : '';   // dim, then hide (Phase 1.4): only finished trips fade
    const shortN = (line, n) => { const x = S.stations[line] && S.stations[line].stations.find(y => y.name === n); return (x && x.shortName) || n; };
    const dest = run.toLabel || legs[legs.length - 1].to, sa = past ? [] : santa(run, run._ct);
    const aria = `${t.t} ${t.ap}, ${longLabel(run.date)}, ${L.label}${L2 ? ' then ' + L2.label : ''} line${pk ? ', parked at ' + dest : `${run.from ? ' from ' + run.from : ''}, to ${dest}${run.express ? ', ' + S.str.express.toLowerCase() : ''}`}${sa.length ? '. ' + sa.map(x => x.text).join('. ') : ''}${dimC ? ', ' + S.str.probDone.toLowerCase() : ''}`;
    // time first (it is the start time, so the start station sits right under it), then "TO" like other tracking apps; the date is a small label
    const from = pk ? '' : run.from || (run._ct ? run._ct.info[run._ct.origin].name : '');
    let nStops = 0; if (!pk) try { const P = plan(run); if (P) nStops = P.CT.order.filter(k => !P.CT.info[k].sk).length; } catch (e) { /* no station data */ }
    // Dec 9 tickets (docs/research/2026-12-09-trip-page-mobile-holiday.md): one height for all. Live (CTA follows the train): lit bulb,
    // "Next stop", station, "in about 3 min"; the ticket glows, the bulb stays still. Stale: "Last seen near X, N min ago", bulb off, no glow
    // (kept once CTA has seen the train today, Dec 11). Not live: unlit bulb, "Departs", the time, the route. Stub verb follows the state.
    const s = S.str, nowM = pageMin(), stale = go && lv.nx && !lv.wait && lvStale(lv);   // H3 (Dec 17): one stale age for ticket, trip page, stop card, pin line (an estimate has no age: stays lit, Z 9.1)
    const live = go && lv.nx && !lv.wait && !stale, waitT = go && lv.nx && lv.wait;
    const lateA = go && !lv.est && !lv.gap && lv.late ? s.runningLate : '';   // Phase 1.2: a plain "Running late", only from a delay CTA showed (data-late: tests/tools)
    const bulb = on => `<span class="tb${on ? ' lit' : ''}">${BULB}</span>`;
    const stub = (verb) => `<div class="stub${L2 ? ' two' : ''}" style="--lc:${L.color};--lt:${L.text}">${verb ? `<div class="vb">${esc(verb)}</div>${ARW}` : past ? '' : ARW}<div class="ln">${esc(L.label)}</div>${L2 ? `<div class="ln2" style="background:${L2.color};color:${L2.text}">+ ${esc(L2.label)}</div>` : ''}${nStops ? `<div class="ns sr">${nStops} ${esc(s.stops)}</div>` : ''}</div>`;
    const date = withDate ? `<div class="date">${esc(dayLabel(run.date))}</div>` : '';
    const route = pk ? '' : `${esc(from ? shortN(run.line, from) + ' → ' : '')}${esc(run.toLabel || shortN(legs[legs.length - 1].line, dest))}${run.express ? ` · ${esc(s.express)}` : ''}`;   // express (runs.json): "Linden → The Loop · Express", plain ink
    // your stop (pick your stop): "Wilson · 7:07 pm" on a trip that stops there; nothing on one that doesn't (Z, Dec 11: no "Doesn't stop at" line,
    // no fade; the stop card already lists the trips that stop there, and dim means finished only)
    const pl = past ? '' : pinLine(run), pinT = pl || '', pinH = pinT ? `<div class="pinl">${esc(pinT)}</div>` : '', pinC = '';
    if (live || stale || waitT) {
      let lb, st, tt, cls = '';
      // Dec 17 (Z, layout D): the live ticket's layout, "LAST SEEN · 3 MIN AGO" / big stop CTA last gave / small grey "Likely moving on"; bulb lit, glow kept (9.1)
      // Dec 18 (Z): the small line names the stop it is likely at now, "Estimated at Wilson" (holiday pace from CTA's last word), and moves on with the minutes
      if (stale) { const ge = gapEst(run, lv.a || { j: lv.j, t: lv.at }); lb = s.lastSeen + ' · ' + s.agoT.replace('{t}', agoMin(lv)); st = lv.nx; tt = ge ? s.estAt.replace('{stop}', ge.name) : s.likelyMoving; cls = ' w'; }
      else if (waitT) { const st0 = !lv.est && lv.start != null && lv.start - hm(run.depart) > 2 ? lv.start : null; lb = s.startsAt; st = lv.nx; tt = st0 != null ? s.around.replace('{t}', fmt(st0).t + ' ' + fmt(st0).ap.toLowerCase()) : s.waitTrain; cls = ' w'; }   // CTA's own leave time only; no carry-over text (1.7)
      else { lb = lv.last ? s.lastStop : s.nextStop; st = lv.nx; const n = Math.round(lv.at - nowM); tt = lv.due || n < 1 ? '' : s.inAbout.replace('{n}', n); }
      const inner = `<div class="body trk">${date}<div class="nx">${bulb(live || stale)}<small>${esc(lb)}</small></div><div class="st">${esc(st).replace(/\//g, '/<wbr>')}</div>${tt ? `<div class="mn${cls}">${esc(tt)}</div>` : ''}${pinH}${stale ? '' : `<span class="tag run sr">${esc(s.onTheWay)}</span>`}</div>${santaTag(sa)}${stub(s.stubTrack)}`;   // Dec 17 (Z): "Track live" in a CTA gap too
      return `<a class="ticket tracking go${sa.length ? ' has-santa' : ''}${pinC}" style="--lc:${L.color}" data-late="${esc(lateA)}" data-fade="${fade}" href="#run-${encodeURIComponent(run.id)}" aria-label="${esc((stale ? s.lastSeenNear.replace('{stop}', lv.nx).replace('{t}', agoMin(lv)) + ', ' + tt.charAt(0).toLowerCase() + tt.slice(1) : s.onTheWay + ', ' + [lb, st, tt].filter(Boolean).join(' ')) + '. ' + aria + (pinT ? '. ' + pinT : ''))}">${inner}</a>`;
    }
    // Phase 1.3: the departure time only (no completion time, no "Ran about N min late"); a trip finished today dims instead.
    // A ticket in the Earlier trips fold (Dec 13, Z): "Completed · left" + the PAST stamp
    // Dec 17 (Z): "Track live" whenever the train is due or running and the trip page can follow it (live data on, past its departure, not
    // dimmed as over): not left yet, CTA quiet or erroring; "See route" before its time, once over, and with live data off
    const due = today && !past && !pk && !nl && fade === 'normal' && canLive(run) && pageMin() >= hm(run.depart);
    const nlT = today && !past && !pk && !go && fade === 'normal' && !!(S.lv && S.lv[run.id] && S.lv[run.id].nl);   // 2.3: CTA says it hasn't left, past its time
    const inner = `<div class="body">${date}<div class="nx">${pk ? '' : bulb(false)}<small>${past && !pk ? esc(s.completed + ' · ' + s.leftLower) : go ? esc(s.scheduledAt) : nlT ? esc(s.notLeft) : departLine(run)}</small></div>
      ${timeLine(t, run.date, 'when', go ? `<span class="tag run">${esc(s.onTheWay)}</span>` : '')}
      <div class="from">${pk ? `<b>${esc(run.toLabel || dest)}</b>` : route}</div>
      ${pinH}</div>${santaTag(sa)}
      ${past ? `<span class="stamp" aria-hidden="true">${esc(s.past)}</span>` : ''}${stub(past ? '' : go || due ? s.stubTrack : s.stubPreview)}`;
    // past: a plain card, not a link (Dec 13, Z): no tap, no keyboard stop, no arrow. Its trip page still opens from an old shared link
    if (past) return `<div class="ticket past" role="group" data-run="${esc(run.id)}" aria-label="${esc(aria + ', ' + s.past.toLowerCase())}">${inner}</div>`;
    return `<a class="ticket${go ? ' go' : ''}${dimC}${sa.length ? ' has-santa' : ''}${pinC}" data-late="${esc(lateA)}" data-fade="${fade}" href="#run-${encodeURIComponent(run.id)}" aria-label="${esc((go ? s.onTheWay + ', ' : nlT ? s.notLeft + ', ' : '') + aria + (pinT ? '. ' + pinT : ''))}">${inner}</a>`;
  }

  // one group per day: the day header, then that day's rows. Used by the ticket list, the Earlier trips fold and the stop card. Each group
  // is its own box so the sticky header holds only while its day is on screen. items: [{date, h}] already in date order
  const dayGroups = items => { const g = []; items.forEach(x => { const l = g[g.length - 1]; if (l && l.d === x.date) l.h += x.h; else g.push({ d: x.date, h: x.h }); });
    return g.map(x => `<div class="dayg"><h3 class="dayh">${esc(dayHead(x.d))}</h3><div class="rows">${x.h}</div></div>`).join(''); };
  const days = (runs, past) => dayGroups(runs.map(r => ({ date: r.date, h: (S.tkH = S.tkH || {})[r.id] = ticket(r, past) })));
  // page 1's list: today's trips that aren't hidden (tripFade) and every later day; the rest sit in the fold under it (earlier())
  const isPast = r => r.date < chiYmd(S.now) || (r.date === chiYmd(S.now) && tripFade(r) === 'hidden');
  const p1Runs = () => { const today = chiYmd(S.now), key = r => r.date + ' ' + r.depart.padStart(5, '0');
    return S.runs.filter(r => r.date >= today && !isPast(r)).sort((a, b) => key(a) < key(b) ? -1 : 1); };
  // "Earlier trips (N)": earlier days' trips and today's completed ones (tripFade 'hidden'), newest first, in a fold closed by default (out with Phase 1.4, back Dec 13, Z).
  // When each one left (CTA's log) is asked only once the fold is opened. Redrawn when a trip moves in or out, or the day changes; an open fold stays open.
  const pastRuns = () => { const key = r => r.date + ' ' + r.depart.padStart(5, '0'); return S.runs.filter(isPast).sort((a, b) => key(a) < key(b) ? 1 : -1); };
  function earlier() {
    const box = $('#past'), past = pastRuns(), k = past.map(r => r.id).join(','), was = $('details.earlier'); if (!box || (was && S.pastKey === k)) return;
    S.pastKey = k; const open = !!(was && was.open);
    box.innerHTML = past.length ? `<details class="earlier"${open ? ' open' : ''}><summary>${esc(S.str.earlier)} (${past.length})</summary><div class="list">${days(past, true)}</div></details>` : '';
    const ed = $('details.earlier'); if (ed) ed.addEventListener('toggle', () => ed.open && p1Ran(past), { once: true });
  }
  // redraw one ticket when what it says changed (keeps keyboard focus on it)
  function redraw(r) {
    const a = $(`.list a[href="#run-${CSS.escape(encodeURIComponent(r.id))}"], .list [data-run="${CSS.escape(r.id)}"]`); if (!a) return; const h = ticket(r, isPast(r));
    if (h === (S.tkH = S.tkH || {})[r.id]) return; S.tkH[r.id] = h; const f = document.activeElement === a; a.outerHTML = h;
    if (f) { const b = $(`.list a[href="#run-${CSS.escape(encodeURIComponent(r.id))}"]`); b && b.focus({ preventScroll: true }); }
  }
  // usage counts: a ticket of today changed step while page 1 was open (each step once per trip and page view). unhide / undim = we were wrong.
  // Back to normal with no sign from CTA = the rule that dimmed it no longer holds: that rule is the reason.
  function fadeSeen() {
    const F = S.fadeP = S.fadeP || {};
    for (const r of S.runs) { if (r.date !== chiYmd(S.now)) continue; const [now, why] = fadeOf(r), o = F[r.id]; F[r.id] = [now, why || (o && o[1]) || 'clock'];
      if (!o || o[0] === now) continue;
      const to = now === 'hidden' ? 'hide' : o[0] === 'hidden' ? 'unhide' : now === 'dim' ? 'dim' : 'undim';
      Track.one('fade_change', { e: 'fade_change', to, why: F[r.id][1] }, r.id + to); }
  }
  // dim / hide re-checked on page 1's refresh (no new timer): a trip that hides or comes back rebuilds the list, else changed tickets redraw
  function p1Fade() {
    if (S.page !== 1) return; const box = $('section.list'); if (!box) return; fadeSeen(); const up = p1Runs(), k = up.map(r => r.id).join(',');
    if (k !== S.p1Key) { S.p1Key = k; box.innerHTML = days(up, false) || `<p class="note">${esc(S.str.empty)}</p>`; }
    else up.filter(r => r.date === chiYmd(S.now)).forEach(redraw);
    earlier(); bandSync();
  }

  // page 1 credits: strings `credits: [{h, p: [text | [before, linkText, https url]]}]`
  function credits(cs) {
    return Array.isArray(cs) && cs.length ? `<div class="credits">${cs.map(c => `<section><h2>${esc(c.h)}</h2>${(c.p || []).map(x => `<p>${Array.isArray(x)
    ? esc(x[0]) + (/^https:\/\//.test(x[2] || '') ? `<a href="${esc(x[2])}" target="_blank" rel="noopener">${esc(x[1])} ↗</a>` : esc(x[1] || '')) + esc(x[3] || '')
    : esc(x)}</p>`).join('')}</section>`).join('')}</div>` : '';
  }
  function page1() {
    S.page = 1; Live.stop(); document.title = S.str.pageTitle || S.str.appName; document.documentElement.dataset.page = '1'; S.navigated = true;
    document.documentElement.classList.add('calm');   // string lights hold still on the lists too (Dec 13 handoff), so a glowing ticket is the only thing that moves
    const today = chiYmd(S.now), up = p1Runs(); S.p1Key = up.map(r => r.id).join(',');
    const nDim = up.filter(r => r.date === today && tripFade(r) === 'dim').length; S.fadeP = {}; fadeSeen();
    Track.view('list', { pin: S.pin ? 'y' : 'n', dim: nDim > 1 ? '2+' : String(nDim) });
    $('#app').innerHTML = `<div class="wrap p1">
      <header class="top"><div><h1>${esc(S.str.heading || S.str.appName)}</h1>${S.str.tagline ? `<p>${esc(S.str.tagline)}</p>` : ''}</div>
        ${shareBtn()}</header>
      ${pinPanel()}
      <section class="list" aria-label="Trips">${days(up, false) || `<p class="note">${esc(S.str.empty)}</p>`}</section>
      <div id="past"></div>
      <footer class="foot">${footLinks()}${credits(S.str.credits)}<p>${esc(S.str.footer)}</p></footer></div>${band()}`;
    bindShare('list'); earlier(); bandSync();
    clearInterval(S.p1poll); clearInterval(S.pinT); if (S.pin) S.pinT = setInterval(pinRefresh, 60000 / (S.speed > 1 ? Math.min(S.speed, 10) : 1)); S.lv = S.lv || {};
    const ended = S.runs.filter(r => r.date === today && Live.ended(r)); ended.forEach(r => { (S.p1End = S.p1End || {})[r.id] = 1; }); p1Ran(ended);   // logged arrivals: hide what's done
    S.p1busy = 0; p1Tick(); S.p1poll = setInterval(p1Tick, 60000 / (S.speed > 1 ? Math.min(S.speed, 10) : 1));   // every visit, relay or not (p1Tick)
    if (S.lastRun) { const a = $(`a[href="#run-${CSS.escape(encodeURIComponent(S.lastRun))}"]`); if (a) a.focus(); else scrollTo(0, 0); S.lastRun = null; }
    else scrollTo(0, 0);
  }

  // page 1's refresh: once a minute, and as soon as the phone shows the page again (Dec 12, Z: "the tickets are not auto refreshing").
  // The timer used to start only when a trip today could be live (relay on + a CTA run), so with no relay, or on a day with no trip CTA
  // follows, nothing ever redrew: finished trips never dimmed or went, and a page left open past midnight kept yesterday as today.
  // Now the clock alone dims / hides (p1Fade) and moves the day; CTA's word (p1Live) when a trip today can be live.
  function p1Tick() {
    if (S.page !== 1) return clearInterval(S.p1poll);
    if (document.hidden || (S.p1busy && Date.now() - S.p1busy < 30000)) return;   // one refresh at a time (a stuck request frees it after 30 s)
    const d = new Date(S.n0 + (Date.now() - S.t0) * S.speed);
    if (chiYmd(d) !== chiYmd(S.now)) { S.now = d; S.p1Key = null; }   // a new day: rebuild the list (today's trips, TODAY / TOMORROW labels)
    const live = S.runs.some(r => r.date === chiYmd(S.now) && canLive(r)), b = S.p1busy = Date.now();
    return Promise.resolve().then(() => live ? p1Live() : (p1Fade(), pinRefresh()))
      .catch(e => console.error(e)).finally(() => { if (S.p1busy === b) S.p1busy = 0; });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.page === 1) p1Tick(); });

  // page 1 glow follows the real train when the relay is on: a late train keeps glowing past its timetable (ticket redrawn only when its state changes)
  async function p1Live() {
    if (S.page !== 1) return;
    if (document.hidden) return;
    const today = chiYmd(S.now);
    for (const r of S.runs.filter(r => r.date === today && canLive(r))) {
      let v = await Live.peek(r); if (S.page !== 1) return;
      let nl0 = !!(v && v.wait && !v.on);   // CTA answered: not running yet / still elsewhere, past its departure (2.3: not left yet)
      if (v && v.on) (S.lvSeen = S.lvSeen || {})[r.id] = 1;
      // Dec 11 risk fix: once CTA has seen the train on this trip today and it isn't over, no word keeps the last state as "last seen" (it ages)
      // instead of dropping it (the glow used to stop while a very late train still ran). Bounded: doneAt / the next leg / tripFade's 60-min rule.
      // ...for up to 15 min (the trip page's GIVEUP: it then says "Probably finished"; ticket = trip page), then dim / hide by the clock
      // (Dec 18: also when CTA says "not running" mid-trip: it was seen on this trip minutes ago, so it isn't "Not left yet")
      { const o = S.lv[r.id]; if ((!v || nl0) && o && o.on && !o.wait && !o.est && o.made != null && lvAge(o) <= 900 && !(S.done && S.done[r.id]) && doneAt(r) == null) { v = o; nl0 = false; } }
      // 2+ answers in a row with the train on this trip's route past its first stop (laterSeen: the trip before it is over)
      { const pv1 = prevOf(r), pf = (S.pf1 = S.pf1 || {}), mv = v && v.on && !v.wait && !v.est && !v.gap && v.j > 0 && v.made != null && !(pv1 && stillOn(pv1.run));
        if (v && !mv) delete pf[r.id]; else if (mv) { const q = pf[r.id]; if (!q) pf[r.id] = { n: 1, key: v.made }; else if (q.key !== v.made) { q.n++; q.key = v.made; } } }
      // a linked trip still waiting for its late train glows while the previous leg was seen running late; else timetable rule
      // (or, opened fresh, CTA's passings show the previous leg ran 5+ min late)
      // ...or seen today and not over by its own timetable yet (CTA can lose it for a while)
      const pg0 = !v && prevOf(r), waitPrev = pg0 && ((S.lv[pg0.run.id] && S.lv[pg0.run.id].on) || (S.lvSeen && S.lvSeen[pg0.run.id] && !Live.ended(pg0.run))) && pageMin() >= hm(r.depart) - 15;   // Dec 9: the 5:15 said "Scheduled" while its train was still 10 min from Clark/Lake on the 4:53
      // CTA's own not-left-yet times for this trip (v.start from its list) win over our carried-over guess
      if ((v && v.wait && v.start == null) || waitPrev) { const pv = (r.prevId && S.runs.find(x => x.id === r.prevId)) || (prevOf(r) || {}).run;   // linked, or the same train's trip before
        let pl = pv && await prevLate(r); if (pl && !(pl.exp > 2)) pl = null;
        const pr = !!(pv && S.lv[pv.id] && S.lv[pv.id].on), first = (() => { try { const c = plan(r).CT; return c.info[c.origin].short; } catch (e) { return r.from; } })();   // pr: its previous trip still glowing = still on it
        // ...only as long as the trip page waits: 15 min + the carried delay after the timetable start, while the previous trip still glows, or while CTA says it's coming
        const inWin = (v && v.on) || pr || pageMin() < hm(r.depart) + 15 + Math.max(pl ? pl.exp : 0, carryExp(r));
        v = pv && inWin && ((S.lvSeen && S.lvSeen[pv.id]) || pr || (await ranLate(pv)) >= 5 || pl) ? { on: true, delay: pl ? pl.exp || null : null, ...(pl && pl.exp > 2 ? { start: Math.round(hm(r.depart) + pl.exp), est: true } : {}),
          nx: first, j: 0, wait: true, ...(pr ? { pr: pl ? pl.late : (S.lv[pv.id].delay || 0) } : {}) } : null; if (S.page !== 1) return; }
      // Phase 2.3 (Dec 11): CTA says the train hasn't left and its departure has gone by: that lateness is seen. The ticket says "Not left yet",
      // the stop card / pin line "4:57 pm or later" (timetable + minutes already late). No glow (CTA hasn't seen it move).
      if (!v && nl0) v = { nl: true };
      if (JSON.stringify(v || null) === JSON.stringify(S.lv[r.id] || null)) continue;
      if (v) S.lv[r.id] = v; else delete S.lv[r.id];
      redraw(r);
    }
    // a trip that ended while this page was open: its ticket says how it finished ("Completed 3:40 pm", "Left …", "Scheduled to finish …")
    const fresh = S.runs.filter(r => r.date === today && !lvFresh(r) && Live.ended(r) && !(S.p1End = S.p1End || {})[r.id]);
    fresh.forEach(r => { S.p1End[r.id] = 1; });
    // ...and keeps looking for its logged arrival (CTA's passing comes in later than the timetable end: Dec 5 4:21 Orange got there 5:07, 19 min late)
    const noEnd = S.runs.filter(r => r.date === today && S.p1End && S.p1End[r.id] && !fresh.includes(r) && !(S.endLog && S.endLog[r.id] != null) && !lvFresh(r) && endWait(r));   // a kept "last seen" still looks for its logged arrival
    if (fresh.length || noEnd.length) await p1Ran(fresh.concat(noEnd));
    p1Fade(); pinRefresh();
  }

  // ---------- pick your stop (docs/research/2026-12-09-pick-your-stop.md) ----------
  // One pinned station (name + line) for this visit only: sessionStorage, never localStorage; the station is never sent anywhere (usage counts get its line only).
  // Page 1: "Plan for Your Stop" panel, or the stop card (one block per pass); tickets say "Wilson · 7:07 pm" or dim with "Doesn't stop at Wilson".
  const PIN = 'sbs_pin';
  const pinGet = () => { try { const p = JSON.parse(sessionStorage.getItem(PIN) || 'null'); return p && p.line && p.name ? p : null; } catch (e) { return null; } };
  const pinSet = p => { const o = S.pin; if (p ? !o || o.line !== p.line || o.name !== p.name : o) Track.send({ e: 'pin_set', line: (p || o).line, act: !p ? 'clear' : o ? 'change' : 'set' });   // the line only, never the station
    try { if (p) sessionStorage.setItem(PIN, JSON.stringify({ line: p.line, name: p.name })); else sessionStorage.removeItem(PIN); } catch (e) { /* private mode: this page only */ } S.pin = p; };
  // shared links (docs/research/share-links-handoff.md): ?stop=<line>:<slug> sets the pin for this visit (as if picked by hand), ?run=<id> opens
  // that trip as #run-<id>; both leave the address like ?src= does, so a reload or a re-share doesn't repeat them. Unknown line, station or trip: page 1.
  const slug = n => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');   // "95th/Dan Ryan" -> "95th-dan-ryan"
  async function fromLink() {
    let u; try { u = new URL(location.href); } catch (e) { return; } const q = u.searchParams, run = q.get('run'), st = q.get('stop');
    if (run === null && st === null) return;
    q.delete('run'); q.delete('stop');
    const R0 = run && findRun(run); if (R0 && !u.hash) u.hash = '#run-' + encodeURIComponent(R0.id);
    const [l, sl] = String(st || '').toLowerCase().split(':');
    if (sl && Object.hasOwn(S.lines, l)) {
      if (!S.stations[l]) await getJSON('data/stations_' + l + '.json').then(j => { S.stations[l] = j; }).catch(() => {});
      const n = ((S.stations[l] || {}).stations || []).map(x => x.name).find(n => slug(n) === sl);
      if (n) pinSet({ line: l, name: n });
    }
    try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch (e) { /* viewer may block */ }
  }
  const lineNm = l => { const L = S.lines[l]; return L ? L.label.charAt(0) + L.label.slice(1).toLowerCase() : l; };
  // every stop of every trip from today on: "line|name" -> [{run, k, j, t}] in date + time order (skipped stops are not passes)
  function passIdx() {
    const today = chiYmd(S.now); if (S.pidx && S.pidx.d === today) return S.pidx.m;
    const m = {}, key = (d, t) => d + String(Math.round(t)).padStart(5, '0');
    for (const run of S.runs.filter(r => r.date >= today)) {
      if (run.win) { const w = winAt(run); if (w) w.stops.forEach((x, j) => (m[run.line + '|' + x.name] = m[run.line + '|' + x.name] || []).push({ run, k: x.i, j, t: x.from, w: x })); continue; }   // one pass: the station's window
      let P; try { P = plan(run); } catch (e) { continue; } if (!P) continue; const C = P.CT;
      C.order.forEach((k, j) => { const I = C.info[k]; if (I.sk) return; (m[I.line + '|' + I.name] = m[I.line + '|' + I.name] || []).push({ run, k, j, t: run.parked ? hm(run.depart) : C.times[k] }); });
    }
    // the station where a linked trip changes lines is one station (Howard: Red and Purple): either line's pick shows both lines' trains
    for (const r of S.runs.filter(x => x.after)) { const a = S.runs.find(x => x.id === r.after); if (!a) continue;
      const A = m[a.line + '|' + a.to], B = m[r.line + '|' + a.to]; if (A === B) continue; m[a.line + '|' + a.to] = m[r.line + '|' + a.to] = (A || []).concat(B || []); }
    Object.values(m).forEach(L => L.sort((a, b) => key(a.run.date, a.t) < key(b.run.date, b.t) ? -1 : 1));
    S.pidx = { d: today, m }; return m;
  }
  const passesAt = p => (p && passIdx()[p.line + '|' + p.name]) || [];
  // one pass now: k = day (not today) | sched | live | here | passed; t = minutes (timetable, or + the live delay)
  function passNow(p) {
    const run = p.run; if (run.date !== chiYmd(S.now)) return { k: 'day', t: p.t };
    if (p.w) return { k: pageMin() >= winAt(run).end ? 'passed' : 'sched', t: p.t, over: pageMin() > p.w.until };   // trains still come in after the last one out
    const lv = S.lv && S.lv[run.id], m = pageMin();
    const rec = S.ranAt && S.ranAt[run.id] && S.ranAt[run.id][p.j];   // CTA's recorded passing there (Dec 9: Clark/Lake 3:40, not the timetable 3:33)
    if (rec != null) return { k: 'passed', t: rec };
    if (lv && lv.on === false) return { k: 'passed', t: p.t };
    const ag = lv && lv.made != null ? Math.max(lv.age || 0, (S.n0 + (Date.now() - S.t0) * S.speed - lv.made) / 1000) : lv && lv.age;   // its age now, as the trip page counts it
    if (lv && lv.on && lv.j != null && !lv.wait && lv.j > p.j) return { k: 'passed', t: lv.tl && lv.tl[p.j] != null ? lv.tl[p.j] : p.t };   // CTA had it past our stop: passed stays passed, CTA quiet or not (Dec 18)
    if (lv && lv.on && lv.j != null && !lv.wait && !lv.gap && !(ag > STALE_S)) {   // CTA follows the train: where it is against our stop (STALE_S: the same age as the ticket and the trip page)
      const d = lv.delay || 0, ct = lv.tl && lv.tl[p.j] != null ? lv.tl[p.j] : p.t + d;   // CTA's time there, as on the trip page (F6: was timetable + one delay)
      if (lv.j === p.j && lv.due) return { k: 'here', t: lv.at };
      return { k: 'live', t: Math.max(lv.j === p.j && lv.at != null ? lv.at : ct, m), n: p.j - lv.j + 1, late: hasHol(run) ? lv.late : d >= 5 ? Math.round(d) : 0 };   // never a time already gone by
    }
    // CTA quiet after it was seen on this trip (Dec 18): our estimate, said as one, "about 6:00", rounded down: from CTA's last word on at the
    // holiday train's pace (no holiday minutes: CTA's last time there). Its time gone by: "about now", from 3 min on "may have passed"; never Passed
    // before M1's 15 min, never "Live" or "N stops away"
    if (lv && lv.on && !lv.wait && lv.j != null && lv.made != null) {
      const a0 = lv.a || { j: lv.j, t: lv.at }, a = a0.j === 0 && a0.t != null ? { j: 0, t: Math.min(Math.max(a0.t, m), a0.t + ESTMAX) } : a0,   // standing at its first stop: as if it left now, at most ESTMAX on
        t0 = Math.floor(Math.max(p.t, hasHol(run) && a.t != null ? paceAt(run, a, p.j) : lv.tl && lv.tl[p.j] != null ? lv.tl[p.j] : p.t + (lv.delay || 0))),
        f5 = Math.floor(t0 / 5) * 5, t = f5 > m ? Math.max(f5, Math.ceil(p.t)) : t0;   // rounded down to 5 min, as every "about" time (decision D); never before the timetable
      return m > Math.max(t, expectedAt(run, p.j) || 0) + 15 ? { k: 'passed', t } : { k: 'about', t, due: m >= t && m < t + 3, gone: m >= t + 3 };
    }
    // stale (no fresh word): the trip page's rule, CTA's last time there when it is 3+ min late, else the timetable (H3: an old early
    // prediction, Dec 9 4:53 "Ashland 5:07", while the page said 5:14)
    const t = lv && lv.on && lv.tl && lv.tl[p.j] != null ? (lv.tl[p.j] - p.t > 2 ? lv.tl[p.j] : p.t) : p.t + (lv && lv.on && lv.delay > 0 ? lv.delay : 0);
    // no word from CTA that it got here: waiting for its train = still to come; else "Passed" only well after the time (Dec 9: the 5:15 said
    // "Passed" at 5:16 while its train, 10 min late on the 4:53, hadn't reached Clark/Lake; a late train must not flip a stop to passed and back)
    // not left yet (2.3): CTA says it hasn't started and its departure is past: the timetable + the minutes already late, "or later"
    if (lv && lv.nl) return { k: 'sched', t: p.t + Math.max(0, Math.floor(m - hm(run.depart))), nl: true, later: m - hm(run.depart) >= 1 };
    // a linked trip whose train is still on the trip before it (Dec 19: the stop card said "4:23 PM · Not left yet" at 4:36): CTA has that train N min
    // late, and it hasn't left by now: the timetable + the larger of the two, "or later". Other waiting trips: + the minutes already gone by
    if (lv && lv.wait && lv.tl == null && (lv.est || lv.start == null)) { const x = Math.max(Math.floor(m - hm(run.depart)), run.after ? lv.pr || 0 : 0); if (x > 2) return { k: 'sched', t: p.t + x, nl: true, later: true }; }
    if (lv && lv.wait) return { k: 'sched', nl: m > hm(run.depart), t: lv.tl && lv.tl[p.j] != null ? (lv.tl[p.j] - p.t > 2 ? lv.tl[p.j] : p.t) : lv.start != null && !lv.est ? p.t + lv.start - hm(run.depart) : p.t };   // our carry-over guess no longer shifts the time (trust rule, Dec 11)   // est: our guess ("~"); CTA's times plain
    // M1 (Dec 17): the grace runs from the holiday train's usual time there (expectedAt; Red's far stops ~20 min after the timetable), never
    // earlier than the time above; lines with no holiday data: expectedAt = the timetable, as before
    const ex = run.parked ? null : expectedAt(run, p.j), g = ex != null && ex - p.t > 0 ? Math.max(t, ex) : t;
    return m > g + 15 ? { k: 'passed', t } : { k: 'sched', t };   // est: waiting on a late train, "~5:30" as its ticket
  }
  const tmLow = t => { const f = fmt(Math.round(t)); return f.t + ' ' + f.ap.toLowerCase(); };
  const destOf = run => run.toLabel || legsOf(run).slice(-1)[0].to;
  // the stop card: header in the line colour (stop name + "Change stop"), then one dark block per pass, each a link to that trip
  function pinPanel() {
    const s = S.str, p = S.pin;
    if (!p) return `<a class="pickp" href="#pick"><span>${s.pickWait ? `<small>${esc(s.pickWait)}</small>` : ''}<b>${esc(s.pickStop)}</b></span><i aria-hidden="true">›</i></a>`;
    const L = S.lines[p.line] || { color: '#565A5C', text: '#fff' }, all = passesAt(p), today = chiYmd(S.now);
    const ps = all.filter(x => x.run.date === today).concat(all.filter(x => x.run.date > today));   // every upcoming pass, none collapsed (day label handoff)
    // today's passes in the order the train gets there (Dec 9: the 5:15 waits for the late 4:53 to reach Clark/Lake at 5:25 first)
    const st0 = ps.map(x => passNow(x)), ord = ps.map((x, i) => i).sort((a, b) => ps[a].run.date !== ps[b].run.date ? (ps[a].run.date < ps[b].run.date ? -1 : 1) : ps[a].run.date !== today ? a - b : Math.round(st0[a].t) - Math.round(st0[b].t) || hm(ps[a].run.depart) - hm(ps[b].run.depart) || a - b);   // same minute: the train comes in on its earlier trip first
    ps.splice(0, ps.length, ...ord.map(i => ps[i])); const st = ord.map(i => st0[i]);
    // Phase 1.8 (abnormal fix 6): passed passes leave the card (an earlier trip's passed time read as the next train)
    for (let i = st.length - 1; i >= 0; i--) if (st[i].k === 'passed') { st.splice(i, 1); ps.splice(i, 1); }
    const lastToday = ps.reduce((a, x, i) => x.run.date === today ? i : a, -1);   // "No more today" on today's last pass
    const blocks = ps.map((x, i) => { const n = st[i], f = x.w ? rng(x.w.from, x.w.until) : fmt(Math.round(n.t)), d = x.run.date, to = x.w ? (x.w.dirs.length > 1 ? s.winBoth : s.winTo.replace('{to}', x.w.dirs[0].to)) : x.run.parked ? s.pinParked : s.pinTo.replace('{to}', destOf(x.run));
      // the status only when it is news: a plain timetable time says nothing more
      const line = x.w ? (n.over ? s.winOver.replace('{t}', tmLow(x.w.until)) : x.w.about ? s.winEst : s.winEveryTrain.toLowerCase()) : n.nl ? (n.later ? s.orLater + ' · ' : '') + s.notLeft : n.k === 'day' || n.k === 'sched' ? '' : n.k === 'about' ? (n.gone ? s.pinMay : s.pinEst) : n.k === 'here' ? s.pinHere.replace('{stop}', p.name)
        : n.k === 'passed' ? (i === lastToday ? s.pinPassedLast : s.pinPassed)
        : (n.n === 1 ? s.pinLive1 : s.pinLiveN.replace('{n}', n.n)) + (n.late ? ', ' + s.pinLate : '');   // plain "running late" (1.2)
      const tm = n.k === 'here' ? `<span class="tm"><b>${esc(s.pinNow)}</b></span>` : n.k === 'about' ? `<span class="tm ab"><small>${esc(s.around.replace('{t}', '').trim())}</small><b>${n.due ? esc(s.pinNow) : f.t}</b>${n.due ? '' : `<small>${f.ap}</small>`}</span>` : timeLine(f, d, x.w ? 'tm win' : 'tm', `<small class="wd" aria-hidden="true">${esc(wkday(d))}</small>`);
      const aria = x.w ? `${f.say}, ${spokenDay(d)}. ${to}${line ? ', ' + line : ''}. ${s.winEvery}` : (x.run.parked ? s.allStopsParked : s.allStopsFor).replace('{t}', f.t + ' ' + f.ap).replace('{to}', destOf(x.run)).replace('{d}', spokenDay(d)) + (line ? '. ' + line : '');
      return `<a class="pass k-${n.k}" href="#run-${encodeURIComponent(x.run.id)}" aria-label="${esc(aria)}">
        <span class="pt">${tm}<span class="pl">${esc(to)}${line ? ' · ' + esc(line) : ''}</span></span><span class="pa" aria-hidden="true">${ARW}</span></a>`; });
    return `<section class="pin" aria-label="${esc(s.yourStop)}" style="--lc:${L.color};--lt:${L.text}"><div class="ph"><h2>${esc(p.name)}<span class="sr"> (${esc(lineNm(p.line))} ${esc(s.lineWord.toLowerCase())})</span></h2><a class="chg" href="#pick">${esc(s.changeStop)}</a></div>
      ${dayGroups(ps.map((x, i) => ({ date: x.run.date, h: blocks[i] }))) || `<p class="none">${esc(all.length ? s.pinNoMore : s.pinNone)}</p>`}</section>`;   // every pass gone by: none left this season
  }
  // the ticket's pin line: "Wilson · 7:07 pm", or null when the trip doesn't stop there (the ticket dims)
  function pinLine(run) {
    if (!S.pin) return ''; const x = passesAt(S.pin).find(q => q.run === run), s = S.str;
    if (!x) return null; if (x.w) { if (passNow(x).over || passNow(x).k === 'passed') return `${S.pin.name} · ${s.winOver.replace('{t}', tmLow(x.w.until))}`; const r = rng(x.w.from, x.w.until); return `${S.pin.name} · ${x.w.about ? s.winAbout.toLowerCase() + ' ' : ''}${r.t} ${r.ap.toLowerCase()}`; }
    const n = passNow(x);
    return `${S.pin.name} · ${n.k === 'here' ? s.pinNow : n.k === 'passed' ? s.pinPassed.toLowerCase() : n.k === 'about' ? (n.gone ? s.pinMay.toLowerCase() : s.around.replace('{t}', n.due ? s.pinNow.toLowerCase() : tmLow(n.t))) : tmLow(n.t) + (n.later ? ' ' + s.orLater : '')}`;
  }
  // redraw the card when its times move on (once a minute; p1Live also calls it after a CTA answer)
  function pinRefresh() {
    if (S.page !== 1) return clearInterval(S.pinT); const c = $('.wrap.p1 > .pin'); if (!c) return;
    const h = pinPanel(); if (c.outerHTML !== h) c.outerHTML = h;
  }

  // the picker: full screen over page 1 at #pick (the phone's Back closes it). Search, or a line -> its stations in route order.
  async function openPick() {
    const s = S.str; let el = $('#pick');
    if (!el) { el = document.createElement('div'); el.id = 'pick'; el.className = 'pick'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'pick-title'); document.body.appendChild(el); }
    document.documentElement.classList.add('picking');
    await Promise.all(Object.keys(S.lines).map(l => S.stations[l] ? 0 : getJSON('data/stations_' + l + '.json').then(j => { S.stations[l] = j; }).catch(() => {})));
    if (location.hash !== '#pick') return;
    el.innerHTML = `<div class="pk-top"><button class="back" id="pback"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>${esc(s.pickBack)}</button><h2 id="pick-title">${esc(s.pickStop)}</h2></div>
      ${S.pin ? `<button class="unpin" id="unpin">${esc(s.removeStop.replace('{name}', S.pin.name))}</button>` : ''}
      <label class="sr" for="pq">${esc(s.pickSearch)}</label><input id="pq" type="search" autocomplete="off" autocapitalize="words" spellcheck="false" placeholder="${esc(s.pickSearch)}">
      <div class="pk-res" id="pres" aria-live="polite"></div>`;
    const q = $('#pq'), res = $('#pres'); let line = null;
    const nextOf = (l, n) => { const x = passesAt({ line: l, name: n }).find(p => passNow(p).k !== 'passed'); if (!x) return s.noTrainHere;
      return (x.run.date === chiYmd(S.now) ? s.pickToday : dayLabel(x.run.date)) + ' · ' + (x.w ? rng(x.w.from, x.w.until).t + ' ' + rng(x.w.from, x.w.until).ap.toLowerCase() : tmLow(x.t)); };
    const row = (l, n) => { const L = S.lines[l]; return `<button class="prow" data-l="${esc(l)}" data-n="${esc(n)}" style="--lc:${L.color}"><span class="nm">${esc(n)}</span><span class="ln">${esc(lineNm(l))}</span><span class="nx">${esc(nextOf(l, n))}</span></button>`; };
    // a stop every trip of the line passes without stopping (an undated skips.json rule: Purple express) is not offered
    const never = (l, n) => (S.skips || []).some(r => !r.from && !r.to && (r.stations || []).includes(n) && (r.lines === 'all' || r.lines === '*' || (r.lines || []).includes(l)));
    const names = l => [...new Set(((S.stations[l] || {}).stations || []).map(x => x.name))].filter(n => !never(l, n));
    const draw = () => { const t = q.value.trim().toLowerCase();
      if (t) { const all = Object.keys(S.lines).flatMap(l => names(l).map(n => [l, n])), lo = n => n.toLowerCase();
        const hits = all.filter(([, n]) => lo(n).startsWith(t)).concat(all.filter(([, n]) => !lo(n).startsWith(t) && lo(n).includes(t))).slice(0, 30);
        res.innerHTML = hits.length ? hits.map(([l, n]) => row(l, n)).join('') : `<p class="note">${esc(s.pickNone)}</p>`; return; }
      res.innerHTML = line ? `<button class="alll" id="alll">‹ ${esc(s.allLines)}</button>${names(line).map(n => row(line, n)).join('')}`
        : `<div class="plines">${Object.keys(S.lines).filter(l => S.stations[l]).map(l => `<button class="pline" data-line="${esc(l)}" style="--lc:${S.lines[l].color};--lt:${S.lines[l].text}">${esc(lineNm(l))}</button>`).join('')}</div>`; };
    q.oninput = draw;
    res.onclick = e => { const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.line) { line = b.dataset.line; draw(); res.querySelector('.prow') && res.querySelector('.prow').focus(); }
      else if (b.id === 'alll') { line = null; draw(); }
      else if (b.dataset.n) { pinSet({ line: b.dataset.l, name: b.dataset.n }); leavePick(); } };
    $('#pback').onclick = leavePick;
    if ($('#unpin')) $('#unpin').onclick = () => { pinSet(null); leavePick(); };
    draw(); scrollTo(0, 0); q.focus({ preventScroll: true });
  }
  // close the picker: undo the #pick step when we added it, else drop it in place; page 1 redrawn with the (new) pin
  function leavePick() {
    closePick();
    try { if (S.pickBack && history.length > 1) history.back(); else history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* viewer may block */ }
    S.pickBack = false; page1();
  }
  const closePick = () => { const el = $('#pick'); if (el) el.remove(); document.documentElement.classList.remove('picking'); };

  // how late a finished trip really ran: CTA's station passings for its run that day (/api/ran, or ?ran=<json> to test),
  // matched to the trip's stops in route order (longest in-order run, -5 … +180 min of the timetable), median of (passed − timetable)
  const ranUrl = run => params.get('ran') || (S.cfg.liveEndpoint && liveOf(run) ? S.cfg.liveEndpoint.replace(/live$/, 'ran') + '?trip=' + encodeURIComponent(run.id) : '');
  // station passings for the trip's run that day, fetched once (today: again after 2 min)
  async function ranGet(run) {
    const u = ranUrl(run), lv = liveOf(run); if (!u || !lv || run.date < chiYmd(new Date(S.now - 14 * 864e5))) return null;
    const key = lv.run + '|' + run.date, q = (S.ranQ = S.ranQ || {})[key];
    if (!q || (run.date === chiYmd(S.now) && Date.now() - q.t > 120000)) S.ranQ[key] = { t: Date.now(), p: getJSON(u).catch(() => null) };
    const a = await S.ranQ[key].p; return a && a.ok && Array.isArray(a.passed) ? a : null;
  }
  // the trip's stops the train passed, in route order: [[stop index, min late]...] (longest in-order run, -5 … +180 min of the timetable)
  async function ranSeq(run) {
    const a = await ranGet(run); if (!a) return null;
    let P; try { P = plan(run); } catch (e) { return null; } if (!P) return null;
    const T = P.CT, O = T.order, toM = t => +t.slice(0, 2) * 60 + +t.slice(3, 5) + (+t.slice(6, 8) || 0) / 60, it = [];
    const nw = new Date(S.n0 + (Date.now() - S.t0) * S.speed), cap = run.date === chiYmd(nw) ? chiMin(nw) : 1e9;   // nothing from the future (test clocks)
    a.passed.map(([n, at]) => [n, toM(at)]).filter(x => x[1] <= cap).sort((x, y) => x[1] - y[1]).forEach(([n, m]) => O.forEach((i, j) => {
      const d = m - T.times[i]; if (!T.info[i].sk && T.info[i].cta === n && d >= -5 && d <= 180) it.push([j, d]); }));
    const L = it.map(() => 1), pv = it.map(() => -1);
    it.forEach((x, k) => { for (let q = 0; q < k; q++) if (it[q][0] < x[0] && L[q] + 1 > L[k]) { L[k] = L[q] + 1; pv[k] = q; } });
    // the trip ends the first time the train reaches our last stop after 3+ of our stops in order: later passings are a later trip on the
    // same stations (Pink runs back and forth: the 4:38's passings fit the 2:46's stops as "124 min late", Dec 8)
    const e0 = it.findIndex((x, k) => x[0] === O.length - 1 && L[k] >= 3); if (e0 >= 0) { it.length = L.length = pv.length = e0 + 1; }
    const walk = k => { const r = []; while (k >= 0) { r.unshift(it[k]); k = pv[k]; } return r; };
    let best = -1, end = -1; it.forEach((x, k) => { if (best < 0 || L[k] > L[best]) best = k; if (x[0] === O.length - 1 && (end < 0 || L[k] > L[end])) end = k; });
    return { all: best < 0 ? [] : walk(best), toEnd: end < 0 ? [] : walk(end) };
  }
  // when the trip got to its last stop by CTA's logged passings (minutes), or null: its passing there, after another of our stops, within an
  // hour of the timetable (Dec 9: Cicero 3:08, then Clark/Lake 3:40, nothing between). One rule for the ticket and the trip page (time
  // audit G2: Dec 5 4:21 Orange, ticket "Scheduled to finish 4:48", page "Completed · last seen at Roosevelt", logged 5:07). Kept in S.endLog.
  async function ranEnd(run) {
    if (S.endLog && S.endLog[run.id] != null) return S.endLog[run.id];
    const q = await ranSeq(run), fe = q && q.toEnd.length >= 2 && q.toEnd[q.toEnd.length - 1][1] <= 60 && q.toEnd[q.toEnd.length - 1]; if (!fe) return null;
    let te; try { const c = plan(run).CT; te = c.times[c.dest] + fe[1]; } catch (e) { return null; }
    (S.endLog = S.endLog || {})[run.id] = te; if (run.date === chiYmd(S.now)) (S.endAt = S.endAt || {})[run.id] = te; return te;
  }
  // the one Completed time for a trip, the same on its ticket and its trip page (time audit H1/H2): CTA's logged passing at our last stop
  // (S.endLog: recorded, the same for everyone), else until it is logged the train seen standing there (S.arr), else CTA's last time for it
  // once that has gone by (S.predEnd, from whichever page saw the train live). null = not known (yet). Caveat: where the train waits at our
  // last stop the logged passing is when it left (Dec 8 2:46: seen standing 3:18, logged 3:24).
  function doneAt(run) {
    const a = S.arr && S.arr[run.id], l = S.endLog && S.endLog[run.id], p = S.predEnd && S.predEnd[run.id];
    return l != null ? l : a != null ? a : p != null && p <= pageMin() ? p : null;
  }
  // page 1 saw the same train live past the first stop of a later trip today, in 2+ CTA answers in a row (Dec 11 risk fix: one answer at the
  // turnaround can fit both legs): this one is over (whatever CTA's passings say). S.pf1[id] = {n, key}: kept by p1Live from each answer.
  function laterSeen(run) {
    const lv = liveOf(run); if (!lv || !S.pf1) return false; let t0; try { const c = plan(run).CT; t0 = c.times[c.origin]; } catch (e) { return false; }
    return S.runs.some(x => { const l = x !== run && x.date === run.date && liveOf(x), v = l && l.run === lv.run && S.pf1[x.id];
      if (!v || !(v.n >= 2)) return false; try { const c = plan(x).CT; return c.times[c.origin] > t0; } catch (e) { return false; } });
  }
  // how old page 1's CTA word for a trip is now (s): a kept "last seen" ages on its own (Dec 11: kept once seen, never deleted on a failed answer)
  // CTA's word for the trip is current (a kept "last seen" over 3 min old is not: its logged arrival is still looked for)
  const lvFresh = r => { const v = S.lv && S.lv[r.id]; return !!(v && v.on && !(v.made != null && lvStale(v))); };
  const agoMin = lv => Math.max(1, Math.round(lvAge(lv) / 60)) + ' min';
  const lvAge = lv => lv.made != null ? Math.max(lv.age || 0, (S.n0 + (Date.now() - S.t0) * S.speed - lv.made) / 1000) : (lv.age || 0);
  // back-to-back legs (Z, Dec 11): the same train's next trip today shows the train on its own route (CTA's fix, an estimate from CTA's
  // times, or logged passings; not CTA's "coming in" times or our carry-over, which show while this trip is still finishing) = this one
  // stops glowing and dims; it goes once laterSeen() (2 answers past that trip's first stop)
  // ...unless CTA's fresh answer still reads as this trip on its way (not over by peek's rules: 2 answers past its last stop, standing there,
  // or a later trip): at the turnaround one answer fits both legs (Dec 10 4:56: Harlem is the 3:17's next-to-last stop and the 4:56's second;
  // Dec 8 3:20: the 2:46 "due" at Clark/Lake is the 3:08's first stop), and its trip page still says Last stop then (ticket = trip page)
  const stillOn = run => { const v = S.lv && S.lv[run.id]; return !!(v && v.on && !v.wait && !v.est && v.made != null && !lvStale(v)); };
  function nextLive(run) {
    if (!S.lv || stillOn(run)) return false;
    return S.runs.some(x => { const v = x !== run && x.date === run.date && S.lv[x.id]; if (!v || !v.on || v.wait || v.pr != null) return false;
      const p = prevOf(x); return !!p && p.run === run; });
  }
  // Chicago date and minutes after midnight now (the page clock, ?now= / speed included): dim and hide use Chicago time, not the phone's zone
  function chiNow() {
    const d = new Date(S.n0 + (Date.now() - S.t0) * S.speed);
    return { day: chiYmd(d), min: chiMin(d) };
  }
  // Page 1, today's trips (Phase 1.4 dim, then hide; docs/research/2026-12-11-dim-then-hide-handoff.md + plan amendments):
  // 'normal' | 'dim' | 'hidden'. One place decides, from the existing checks only. Any missing time, bad date or error = 'normal'.
  // - live wins: a fresh CTA sign (S.lv on: live, waiting, estimate, finishing its last trip) = normal; a kept "last seen" too, until it is
  //   hideAfterMin (config, 60) old and the trip is hideAfterMin past its expected end
  // - hidden: logged arrival or seen standing (strong), CTA's last-stop time gone by in 2 fresh answers (doneAt), the same train seen past the
  //   next leg's first stop in 2 answers (laterSeen), or hideAfterMin+ past the expected end (expEnd: timetable + holiday extra) with no CTA sign
  // - dim: the next leg is live (back-to-back), CTA's answers say it's over (S.done), or past the expected end + 5 (Live.ended's clock) with no sign
  // A trip that crosses midnight belongs to the day it started.
  const tripFade = run => fadeOf(run)[0];
  // a parked train's end: its published photo window there ("12:30–1:20pm"), else unknown (it goes when the day ends)
  const parkEnd = run => { const w = [].concat(run.santa || []).filter(x => x.at === run.to && x.to).map(x => hm(x.to)); return w.length ? Math.max(...w) : null; };
  function fadeOf(run) {   // [step, why]; why (usage counts): clock | done | next_leg | live, '' when nothing applies
    try {
      const c = chiNow(), H = +(S.cfg && S.cfg.hideAfterMin) || 60;
      const m = c.day === run.date ? c.min : c.day === addDay(run.date, 1) ? c.min + 1440 : null; if (m == null) return ['normal', ''];
      const e = run.parked ? parkEnd(run) : expEnd(run); if (e == null || !isFinite(e)) return ['normal', ''];
      if (run.win) return m >= e + H ? ['hidden', 'clock'] : m >= e ? ['dim', 'clock'] : ['normal', ''];   // every train in a window: its published hours, never CTA
      if (run.parked) return m > e + H ? ['hidden', 'clock'] : m > e + 5 ? ['dim', 'clock'] : ['normal', ''];   // no ride, never tracked: the clock alone (Dec 13: the Dec 12 Pink stayed all day)
      if ((S.endLog && S.endLog[run.id] != null) || (S.arr && S.arr[run.id] != null)) return ['hidden', 'done'];   // a logged arrival never un-hides
      if (laterSeen(run)) return ['hidden', 'next_leg'];
      if (nextLive(run)) return [m > e + H ? 'hidden' : 'dim', 'next_leg'];
      const lv = S.lv && S.lv[run.id];
      if (lv && lv.on) { const kept = lv.made != null && lvStale(lv);   // fresh word = normal; a kept "last seen" until it is old
        if (!kept || lvAge(lv) / 60 < H || m <= e + H) return ['normal', 'live']; return ['hidden', 'clock']; }
      if (doneAt(run) != null) return ['hidden', 'done'];
      if (m > e + H) return ['hidden', 'clock'];
      if (S.done && S.done[run.id]) return ['dim', 'done'];
      return m > e + 5 ? ['dim', 'clock'] : ['normal', ''];
    } catch (err) { return ['normal', '']; }
  }
  async function ranLate(run) {
    const q = await ranSeq(run); if (!q || q.all.length < 2) return null;
    const ds = q.all.map(x => x[1]).sort((x, y) => x - y); return Math.round(ds[ds.length >> 1]);
  }
  // finished: CTA saw the train pass 3+ of the trip's stops in order, ending at its last stop
  // opened while CTA's answer doesn't fit the trip: the recorded passings cover it from its first stops to well past halfway (5+ stops, in order)
  // and the soonest stop CTA lists now is off its route -> the train has done this trip (it may skip the last stops: Dec 5's 5:50 at 7:20 PM).
  // Returns the delay from the passings, or null.
  async function ranMostly(run, snap) {
    if (!snap || !snap.ok || !snap.eta || !snap.eta.length) return null;
    const q = await ranSeq(run); if (!q || q.all.length < 5) return null;
    let P; try { P = plan(run); } catch (e) { return null; } const T = P.CT, n = T.order.length, names = new Set(T.order.map(i => T.info[i].cta));
    if (q.all[0][0] > 3 || q.all[q.all.length - 1][0] < 0.6 * (n - 1)) return null;
    const soon = snap.eta.filter(e => e.isFlt !== '1').slice().sort((a, b) => a.arrT < b.arrT ? -1 : 1)[0];
    if (!soon || names.has(soon.staNm)) return null;
    const ds = q.all.map(x => x[1]).sort((x, y) => x - y); return Math.round(ds[ds.length >> 1]);
  }
  async function ranDone(run) { const q = await ranSeq(run); return !!q && q.toEnd.length >= 3; }
  const pageMin = () => chiMin(new Date(S.n0 + (Date.now() - S.t0) * S.speed));
  // no usable answer, but CTA recorded the train passing 2+ of the trip's stops in order, the last one in the past 90 min:
  // {j: stop index, t: when, delay} (where to put the hollow icon and how late it is), else null
  async function ranRecent(run) {
    if (run.date !== chiYmd(new Date(S.n0 + (Date.now() - S.t0) * S.speed))) return null;
    const q = await ranSeq(run); if (!q || q.all.length < 2) return null;
    let P; try { P = plan(run); } catch (e) { return null; } const T = P.CT, [j, d] = q.all[q.all.length - 1], t = T.times[T.order[j]] + d, m = pageMin();
    return j < T.order.length - 1 && m - t <= 90 ? { j, t, delay: Math.round(d) } : null;
  }
  // the trip just before this one on the same train today (linked or not: Pink runs back and forth on one train), or null
  function prevOf(run) {
    const lv = liveOf(run); if (!lv) return null; let t0; try { const c = plan(run).CT; t0 = c.times[c.origin]; } catch (e) { return null; }
    let best = null, bt = -1;
    for (const x of S.runs) { const l = x !== run && x.date === run.date && liveOf(x); if (!l || l.run !== lv.run) continue;
      let c; try { c = plan(x).CT; } catch (e) { continue; } const t = c.times[c.origin]; if (t < t0 && t > bt) { best = { run: x, end: c.times[c.dest] }; bt = t; } }
    if (best) best.exp = expEnd(best.run) ?? best.end;   // when it likely gets there: the holiday train's usual delay (expectedAt)
    return best;
  }
  // minutes the train needs at a stop before it can start its next trip there: turnMin of that station in the stations file, else the
  // line's turnMin, else 0 (Pink, Dec 8 log: 5 at Clark/Lake, where it turns mid-line; 9 at the 54th/Cermak terminal)
  const turnAt = (line, name) => { const st = S.stations[line]; if (!st) return 0; const x = st.stations.find(y => y.name === name); return (x && x.turnMin) ?? st.turnMin ?? 0; };
  // ---------- the holiday train's usual delay (Dec 11; data/holiday_times.json, measured from CTA's logs of run 1225) ----------
  // Riders see regular-train minutes (stations_<line>.json); the holiday train runs slower (Blue ~20 min end to end, Pink 3 in / 9 out).
  // extraOf(run)[j] = minutes it usually runs behind the timetable at the trip's stop j: per step between neighbouring stations, holiday
  // minus regular minutes from the line's table for that direction (toStart = toward station 0, else toEnd); Loop links and lines
  // without data add 0; summed along the trip, never below 0 and never going back down. A station missing from a table is placed by its
  // regular minutes between the nearest measured ones (beyond the last one: no extra).
  // expectedAt(run, j) = timetable + that. Used only inside, never shown as a time: when a trip is likely over (Live.ended/running, peek,
  // how long to look for its logged arrival), how long to wait for a trip whose train is on an earlier trip, and when that next trip can
  // start (prevLate, carry-over). One function for the ticket, the stop card, the pin line and the trip page (time audit round 3 rule).
  function holTab(line, dir) {
    const c = (S.holT = S.holT || {}), key = line + '|' + dir; if (key in c) return c[key];
    const st = S.stations[line], H = S.hol && S.hol[line] && S.hol[line][dir]; if (!st || !H || !Array.isArray(H.stations)) return (c[key] = null);
    const nm = x => x.ctaName || x.name, by = {}; H.stations.forEach(e => { by[nm(e)] = e; });
    const L = st.stations, x0 = L.map(y => y.offsetMin), e = L.map(y => by[nm(y)] || null), ix = e.map((v, i) => v ? i : -1).filter(i => i >= 0);
    if (!ix.length) return (c[key] = null);
    const h = [], r = [];
    L.forEach((y, i) => { if (e[i]) { h[i] = e[i].min; r[i] = e[i].regular; return; }
      const a = ix.filter(k => x0[k] <= x0[i]).pop(), b = ix.find(k => x0[k] >= x0[i]);
      if (a != null && b != null && x0[b] > x0[a]) { const f = (x0[i] - x0[a]) / (x0[b] - x0[a]); h[i] = e[a].min + f * (e[b].min - e[a].min); r[i] = e[a].regular + f * (e[b].regular - e[a].regular); }
      else { const k = a != null ? a : b; h[i] = e[k].min + x0[i] - x0[k]; r[i] = e[k].regular + x0[i] - x0[k]; } });   // past the measured ones: no extra
    return (c[key] = { h, r });
  }
  function extraOf(run) {
    const c = (S.xtra = S.xtra || {}); if (c[run.id]) return c[run.id];
    let P; try { P = plan(run); } catch (e) { return null; } if (!P) return null;
    const x = []; let acc = 0, mx = 0;
    P.legs.forEach((g, k) => { const L = g.st.stations, par = i => L[i].prev ?? i - 1, O = g.T.order;
      O.forEach((i, n) => { if (!n) { if (!k) x.push(0); return; } const p = O[n - 1];
        if (par(i) === p || par(p) === i) { const t = (i < p && holTab(g.run.line, 'toStart')) || holTab(g.run.line, 'toEnd');
          if (t) acc += Math.abs(t.h[i] - t.h[p]) - Math.abs(t.r[i] - t.r[p]); }
        mx = Math.max(mx, acc); x.push(mx); }); });
    return (c[run.id] = x);
  }
  // expected time at the trip's stop j (minutes after midnight); j omitted = its last stop. null = no station data.
  function expectedAt(run, j) {
    let c; try { const P = plan(run); if (!P) return null; c = P.CT; } catch (e) { return null; }
    const L = c.order.length - 1, k = j == null ? L : j, x = extraOf(run);
    return c.times[c.order[k]] + ((x && x[k]) || 0) + linkExtra(run);
  }
  const expEnd = run => run.win ? (winAt(run) || {}).end : expectedAt(run);
  // a linked trip ("after": Red -> Purple, Dec 19) starts when the trip before it usually gets there, so Red's usual ~22 min count for Purple too
  const linkExtra = run => run.after ? carryExp(run) : 0;
  // true when the line has measured holiday minutes for this trip (Blue, Pink, Red)
  const hasHol = run => { const x = extraOf(run); return !!(x && x[x.length - 1] > 0); };
  // "running late" (Dec 18, Z): d = minutes behind the timetable at stop j. On lines with holiday minutes only what is 5+ min behind the holiday
  // train's usual pace there counts (Red runs ~20 min behind the regular timetable on a normal day); other lines: 2+ min, as before. 0 = not late.
  const lateMin = (run, j, d) => { if (!hasHol(run)) return d >= 2 ? Math.round(d) : 0; const x = extraOf(run), l = Math.round(d - (x[j] || 0) - linkExtra(run)); return l >= 5 ? l : 0; };
  // where the train likely is while CTA is quiet (Dec 18, Z's exception to the Dec 11 trust rule, always worded "Estimated at <stop>"): from the
  // last spot CTA gave {j, t} on at the holiday train's usual pace. The last stop whose time has come, never past the trip's last stop; null
  // before the next stop's time, 20+ min after CTA's word, or with no holiday minutes for the line.
  const ESTMAX = 20;
  const paceAt = (run, a, j) => a.t + expectedAt(run, j) - expectedAt(run, a.j);
  // the expected end, moved on when the train is already behind its usual pace: from the last spot CTA gave {j, t} (Dec 19: 30 min late, quiet past
  // Sheridan: "Probably finished" / a made-up next stop 10+ min before Howard). Never earlier than expEnd, and only up to ESTMAX min after CTA's word; null with no data
  const lateEnd = (run, a) => { const e = expEnd(run); return e == null || !a || a.j == null || a.t == null || !hasHol(run) || pageMin() - a.t > ESTMAX ? e : Math.max(e, paceAt(run, a, plan(run).CT.order.length - 1)); };
  function gapEst(run, a) {
    if (!a || a.j == null || a.t == null || !hasHol(run) || a.j === 0) return null; const m = pageMin(); if (m - a.t > ESTMAX) return null;   // a.j 0 = a trip's first stop: the train stands there (Linden Dec 18: 8 min, Howard changing lines), nobody knows how long
    const C = plan(run).CT, O = C.order; let e = -1; for (let j = a.j + 1; j < O.length; j++) if (!C.info[O[j]].sk && paceAt(run, a, j) <= m) e = j;
    return e < 0 ? null : { j: e, name: C.info[O[e]].short };
  }
  // per trip, both pages: CTA's last soonest stop (cta), the stops CTA leaves out of its lists (hole now, ever), and where the train was last
  // known to pass (a)
  const holdOf = id => (S.hz = S.hz || {})[id] = S.hz[id] || { cta: -1, hole: {}, ever: {}, a: null, last: null, key: null };
  // CTA's word is old, or the state comes from a logged passing (gap): "Last seen", never live
  const lvStale = lv => !!lv.gap || lvAge(lv) > STALE_S;
  const extraEnd = run => { const x = extraOf(run); return x && x.length ? x[x.length - 1] : 0; };
  // how late this trip would usually leave because the same train's earlier trip runs at the holiday train's usual pace (carry-over with
  // no word from CTA): wait windows only, never shown
  const carryExp = run => { const pv = prevOf(run); if (!pv) return 0; let c0; try { c0 = plan(run).CT; } catch (e) { return 0; }
    const turn = run.after === pv.run.id ? 0 : turnAt(run.line, c0.info[c0.origin].name); return Math.max(0, pv.exp + turn - c0.times[c0.origin]); };
  // how late this trip can leave because of the same train's trip before it (same run, any line). The train starts this one once it has done
  // that one and turned around (Dec 8 log): start = max(timetable, its arrival at its last stop + turnaround). Arrival: seen (this page saw it
  // standing there, or CTA's passings reach its last stop), else CTA's prediction (live: that trip's reading of this same answer), else its
  // timetable end + its delay (this page's S.late, page 1's S.lv, CTA's last passing; ?prevlate=N with mock). A linked trip ("after") just continues: no turnaround.
  // {late: min late now on that trip, exp: min late we'd expect leaving on this one, running: still on that trip} or null.
  async function prevLate(run, live) {
    const pv = prevOf(run); if (!pv) return null;
    let c0; try { c0 = plan(run).CT; } catch (e) { return null; } const t0 = c0.times[c0.origin];
    let d = params.get('prevlate') != null && params.get('live') === 'mock' ? +params.get('prevlate') : null, arr = null;
    if (d == null && S.arr && S.arr[pv.run.id] != null) arr = S.arr[pv.run.id];
    if (d == null && arr == null) { const q = await ranSeq(pv.run); if (q && q.toEnd.length) arr = pv.end + q.toEnd[q.toEnd.length - 1][1]; }
    if (d == null && arr == null && live) d = live.delay;
    if (d == null && arr == null && S.late && S.late[pv.run.id] != null) d = S.late[pv.run.id];
    if (d == null && arr == null && S.lv && S.lv[pv.run.id] && S.lv[pv.run.id].delay != null) d = S.lv[pv.run.id].delay;
    if (d == null && arr == null) { const q = await ranSeq(pv.run); if (q && q.all.length >= 2) d = q.all[q.all.length - 1][1]; }
    if (d == null && arr == null) return null;
    if (arr == null) arr = Math.max(pv.end + d, pv.exp); else d = arr - pv.end;   // a delay read mid-trip: at least the holiday train's usual arrival (late = what was seen)
    const turn = run.after === pv.run.id ? 0 : turnAt(run.line, c0.info[c0.origin].name);
    return { late: Math.max(0, Math.round(d)), exp: Math.max(0, Math.round(arr + turn - t0)), running: !!(live && live.running) };
  }
  // CTA says "not in service" before this trip, and its passings show the run's earlier trip today reached its last stop: it's between trips
  async function ranLayover(run) {
    const lv = liveOf(run); if (!lv) return false;
    let t0; try { const c = plan(run).CT; t0 = c.times[c.origin]; } catch (e) { return false; }
    for (const x of S.runs) { const l = x !== run && x.date === run.date && liveOf(x); if (!l || l.run !== lv.run) continue;
      let c; try { c = plan(x).CT; } catch (e) { continue; } if (c.times[c.origin] < t0 && await ranDone(x)) return true; }
    return false;
  }
  const endWait = run => { const e = expEnd(run); return e != null && pageMin() <= e + 120; };   // how long to look for a logged arrival
  async function p1Ran(list) {
    for (const r of list) {
      if (lvFresh(r)) continue;
      const n = await ranLate(r); if (S.page !== 1) return;
      const q = await ranSeq(r), f0 = q && q.all.find(x => x[0] === 0); if (S.page !== 1) return;
      if (f0) (S.ranDep = S.ranDep || {})[r.id] = hm(r.depart) + f0[1];   // "Left 3:26 pm" on the ticket = the top of page 2
      const te = await ranEnd(r); if (S.page !== 1) return;   // "Completed 3:40 pm": CTA's passing at the last stop (same rule as the trip page)
      try { const c = plan(r).CT; if (q && q.all.length) (S.ranAt = S.ranAt || {})[r.id] = Object.fromEntries(q.all.map(([j, d]) => [j, c.times[c.order[j]] + d])); } catch (e) { /* no station data */ }   // ranAt: the stop card's passed times
      const eL = q && q.all.length && (() => { try { return q.all.some(x => x[0] === plan(r).CT.order.length - 1); } catch (e) { return false; } })();   // logged at our last stop
      if (!f0 && te == null && !eL && (n == null || n < 5)) continue;
      if (n >= 5) (S.ranN = S.ranN || {})[r.id] = n;
      redraw(r);   // .list only: never the stop card's link to the same trip (Dec 9: it turned into a ticket)
    }
    if (S.page === 1) { p1Fade(); pinRefresh(); }
  }

  // ---------- share, footer links, bottom band, feedback letter (docs/research/2026-12-13-share-feedback-handoff.md) ----------
  // Share replaces "?" in both top bars; help moved to the footer ("How this works"). Shared link (share-links handoff, Dec 15): page 1 = the site
  // root, or ?stop=<line>:<slug> when a stop is pinned ("shares what you see"); a trip page = ?run=<id>; always with ?src=share (counted as a src
  // tag, then dropped from the address by Track.init). text = what SMS and apps with no preview show.
  const SHARE_ICON = '<svg class="si" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 11V2.5M5.5 6 9 2.5 12.5 6M3.5 9.5v5.5h11V9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const shareBtn = () => `<button class="share" id="share" type="button"><i class="str" aria-hidden="true"></i><span class="tg">${SHARE_ICON}<i class="hole" aria-hidden="true"></i><span class="sw">${esc(S.str.share)}</span></span></button>`;
  function bindShare(page) {
    const b = $('#share'); if (!b) return;
    b.onclick = async () => {
      const { pg, url, title, text } = shareWhat(page);
      Track.send({ e: 'share', page: pg, ...(pg === 'stop' ? { line: S.pin.line } : {}) });   // a stop share: its line only, never the station
      if (navigator.share) { try { await navigator.share({ title, text, url }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }   // closed the share sheet: nothing to say
      let ok = false; const all = text + ' ' + url;
      try { await navigator.clipboard.writeText(all); ok = true; } catch (e) {
        try { const t = document.createElement('textarea'); t.value = all; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;opacity:0;top:0'; document.body.appendChild(t); t.select(); ok = document.execCommand('copy'); t.remove(); } catch (e2) { /* nothing more to try */ } }
      toast(ok ? S.str.copied : url);   // copy blocked: show the link itself so it can be copied by hand
    };
  }
  function shareWhat(page) {
    const s = S.str, base = location.origin + location.pathname, R = S.cur && S.cur.run;
    if (page === 'trip' && R) {
      if (R.win) { const w = winAt(R), r = rng(w.from, w.until); return { pg: 'trip', url: base + '?run=' + encodeURIComponent(R.id) + '&src=share', title: document.title, text: s.shareWin.replace('{line}', lineNm(R.line)).replace('{day}', dayLabel(R.date)).replace('{t}', r.t + ' ' + r.ap) }; }
      const f = fmt(hm(R.depart)), from = R.from || legsOf(R)[0].from;
      const text = (R.parked ? s.shareParked : s.shareTrip).replace('{line}', lineNm(R.line)).replace('{day}', dayLabel(R.date)).replace('{from}', from).replace('{t}', f.t + ' ' + f.ap);
      return { pg: 'trip', url: base + '?run=' + encodeURIComponent(R.id) + '&src=share', title: document.title, text };
    }
    const p = S.pin;
    if (page === 'list' && p) {   // the next pass that hasn't gone by, at its timetable time ("about"), + more times when there are more
      const up = passesAt(p).filter(x => passNow(x).k !== 'passed'), x = up[0], f = x && fmt(Math.round(x.t)), title = s.shareStopTitle.replace('{stop}', p.name);
      if (x && x.w) { const r = rng(x.w.from, x.w.until); return { pg: 'stop', url: base + '?stop=' + p.line + ':' + slug(p.name) + '&src=share', title, text: s.shareStopWin.replace('{stop}', p.name).replace('{day}', dayLabel(x.run.date)).replace('{line}', lineNm(x.run.line)).replace('{t}', (x.w.about ? s.winAbout.toLowerCase() + ' ' : '') + r.t + ' ' + r.ap) }; }
      const text = x ? s.shareStop.replace('{stop}', p.name).replace('{day}', dayLabel(x.run.date)).replace('{t}', f.t + ' ' + f.ap).replace('{more}', up.length > 1 ? s.shareMore : '') : title + '.';
      return { pg: 'stop', url: base + '?stop=' + p.line + ':' + slug(p.name) + '&src=share', title, text };
    }
    return { pg: 'list', url: base + '?src=share', title: s.pageTitle || s.appName, text: s.shareList };
  }
  // a short note at the bottom (ink panel), above page 1's band
  function toast(msg) {
    let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false; clearTimeout(S.toastT); S.toastT = setTimeout(() => { t.hidden = true; }, 3500);
  }
  const fbOn = () => !!(S.cfg && S.cfg.feedbackEndpoint);
  // footer links on both pages: "How this works" (help) and "Write to us" (only when the feedback endpoint is set)
  const footLinks = () => `<div class="flinks"><button class="lk" id="howlink" type="button">${esc(S.str.howItWorks)}</button>${fbOn() ? `<button class="lk" data-fb="foot" type="button">${esc(S.str.writeToUs)}</button>` : ''}</div>`;
  document.addEventListener('click', e => { const t = e.target.closest && e.target.closest('#howlink, [data-fb]'); if (!t) return;
    if (t.id === 'howlink') openHelp(); else openLetter(); });
  // page 1's bottom band: the letter button left, "More trains ↓" right (hidden once the last ticket is fully in view); tickets scroll under it
  const ENVELOPE = '<svg class="env" width="48" height="34" viewBox="0 0 48 34" aria-hidden="true"><rect x="1" y="1" width="46" height="32" rx="3" fill="#C60C30"/><path d="M1.5 3 24 20 46.5 3" fill="#9E0A26"/><path d="M1.5 3 24 20 46.5 3" fill="none" stroke="#9E0A26" stroke-width="2" stroke-linejoin="round"/><circle cx="24" cy="19" r="5" fill="#F9E300"/></svg>';
  const band = () => `<div class="band" id="band"><div class="in">${fbOn() ? `<button class="wbtn" data-fb="band" type="button">${ENVELOPE}<span>${esc(S.str.writeToUs)}</span></button>` : '<span></span>'}<button class="more" id="more" type="button">${esc(S.str.moreTrains)}<span aria-hidden="true"> ↓</span></button></div></div>`;
  function bandSync() {
    const m = $('#more'); if (!m) return; const bd = $('#band'), all = document.querySelectorAll('section.list .ticket'), last = all[all.length - 1];
    m.hidden = !last || last.getBoundingClientRect().bottom <= bd.getBoundingClientRect().top + 1;
    m.onclick = () => scrollBy({ top: Math.round(innerHeight * .6), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  addEventListener('scroll', () => { if (S.page === 1) bandSync(); }, { passive: true });
  addEventListener('resize', () => { if (S.page === 1) bandSync(); });
  // trip page: one quiet line under the stop list once the trip shows Completed
  function rodeIt(done) { const r = $('.rode'); if (r) r.hidden = !done; }

  // the letter: a sheet over the page. Closing (button, dimmed area, Escape, phone Back) keeps the words until they are sent.
  const FB_CAP = 3, FB_KEY = 'sbs_fb';   // letters per device and day (privacy: no IPs on the server, so the cap lives here)
  const fbCount = () => { try { const o = JSON.parse(localStorage.getItem(FB_KEY) || '{}'); return o.d === ymd(new Date()) ? o.n || 0 : 0; } catch (e) { return 0; } };
  const fbAdd = () => { try { localStorage.setItem(FB_KEY, JSON.stringify({ d: ymd(new Date()), n: fbCount() + 1 })); } catch (e) { /* storage blocked */ } };
  function letterEl() {
    let el = $('#letter'); if (el) return el; const s = S.str;
    el = document.createElement('div'); el.id = 'letter'; el.className = 'letter'; el.hidden = true;
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'lt-dear');
    el.innerHTML = `<div class="lsheet"><button class="lclose" id="lclose" type="button"><span aria-hidden="true">✕ </span>${esc(s.closeLetter)}</button>
      <form class="paper" id="lform" novalidate><p class="dear" id="lt-dear">${esc(s.dearLine)}</p>
        <label class="sr" for="lt-text">${esc(s.writeToUs)}</label><textarea id="lt-text" maxlength="1000" rows="6"></textarea>
        <p class="cnt" id="lt-cnt" aria-live="polite" hidden></p>
        <p class="wb"><label for="lt-mail">${esc(s.writeBack)}</label><input id="lt-mail" type="email" inputmode="email" autocomplete="email" placeholder="${esc(s.emailOptional)}"></p>
        <p class="hp" aria-hidden="true"><label>Website <input id="lt-web" type="text" name="website" tabindex="-1" autocomplete="off"></label></p>
        <p class="lerr" id="lt-err" role="alert" hidden></p>
        <button class="send" id="lt-send" type="submit">${esc(s.send)}</button></form>
      <div class="paper sent" id="lt-sent" hidden><p class="stampr">${esc(s.sentTitle)}</p><p class="sb">${esc(s.sentBody)}</p><button class="send" id="lt-done" type="button">${esc(s.backToTrains)}</button></div></div>`;
    document.body.appendChild(el);
    const ta = $('#lt-text'), cnt = $('#lt-cnt'), err = $('#lt-err'), mail = $('#lt-mail');
    ta.oninput = () => { const n = ta.value.length; cnt.hidden = n < 900; cnt.textContent = s.letterCount.replace('{n}', n); err.hidden = true; };
    $('#lclose').onclick = () => closeLetter(); $('#lt-done').onclick = () => closeLetter();
    el.onclick = e => { if (e.target === el) closeLetter(); };
    el.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); closeLetter(); } };
    $('#lform').onsubmit = async e => {
      e.preventDefault(); const text = ta.value.trim(), email = mail.value.trim(), say = m => { err.textContent = m; err.hidden = false; };
      if (!text) { say(s.letterEmpty); ta.focus(); return; }
      if (email && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email)) { say(s.emailBad); mail.focus(); return; }
      if (fbCount() >= FB_CAP) { say(s.letterCap); return; }
      const btn = $('#lt-send'); btn.disabled = true;
      try {
        const r = await fetch(S.cfg.feedbackEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, email, page: S.page === 2 && S.cur ? S.cur.run.id : 'list', hp: $('#lt-web').value, v: String(S.cfg.version || '') }) });
        if (!r.ok) throw new Error('status ' + r.status);
        fbAdd(); Track.send({ e: 'feedback_sent', page: S.page === 2 ? 'trip' : 'list' });
        ta.value = ''; mail.value = ''; cnt.hidden = true; err.hidden = true; $('#lform').hidden = true; $('#lt-sent').hidden = false; $('#lt-done').focus();
      } catch (x) { say(s.sendFail); } finally { btn.disabled = false; }
    };
    return el;
  }
  function openLetter() {
    if (!fbOn()) return; const el = letterEl();
    if (!el.hidden) return;
    Track.send({ e: 'feedback_open', page: S.page === 2 ? 'trip' : 'list' });
    $('#lform').hidden = false; $('#lt-sent').hidden = true; $('#lt-err').hidden = true;
    S.letterOpener = document.activeElement; el.hidden = false; document.documentElement.classList.add('lettering');
    requestAnimationFrame(() => el.classList.add('open'));
    try { history.pushState({ letter: 1 }, ''); S.letterPushed = true; } catch (e) { S.letterPushed = false; }   // the phone's Back closes it
    $('#lt-text').focus({ preventScroll: true });
  }
  function closeLetter(fromBack) {
    const el = $('#letter'); if (!el || el.hidden) return;
    el.classList.remove('open'); el.hidden = true; document.documentElement.classList.remove('lettering');
    if (!fromBack && S.letterPushed) { S.letterPushed = false; S.skipPop = true; history.back(); }   // take our history step back off
    S.letterPushed = false; const o = S.letterOpener; if (o && o.isConnected) o.focus({ preventScroll: true });
  }
  addEventListener('popstate', () => { if (S.skipPop) { S.skipPop = false; return; } const el = $('#letter'); if (el && !el.hidden) closeLetter(true); });

  function openHelp() {
    Track.send({ e: 'help_open' });
    const h = $('#help'), s = S.str;
    const tok = t => esc(t).replace(/\{(timetable|live)\}/g, (m, k) => `<span class="hk k-${k}">${esc(k === 'live' ? s.stubLive : s.stubTimetable)}</span>`)
      .replace(/\{(seen|guess)\}/g, (m, k) => `<i class="hi ${k}"></i>`);
    h.innerHTML = `<div class="card"><h2 id="help-title">${esc(s.helpTitle)}</h2>${s.help.map(p => Array.isArray(p) ? `<p><b>${esc(p[0])}</b> ${tok(p[1])}</p>` : `<p>${tok(p)}</p>`).join('')}
      ${s.helpSmall ? `<p class="fine">${s.helpSmall.map(esc).join(' ')}</p>` : ''}<button id="hclose">${esc(s.close)}</button></div>`;
    h.hidden = false; const opener = document.activeElement;
    const close = () => { h.hidden = true; document.removeEventListener('keydown', key); opener && opener.focus(); };
    const key = e => { if (e.key === 'Escape') close(); if (e.key === 'Tab') { e.preventDefault(); $('#hclose').focus(); } };
    $('#hclose').onclick = close; h.onclick = e => { if (e.target === h) close(); };
    document.addEventListener('keydown', key); $('#hclose').focus();
  }

  // ---------- trip math ----------
  // Stations form a graph: each joins its parent ("prev" for branches, else the station before),
  // plus "links": [[a, b, minutes]] in the stations file (Loop connections, e.g. Merchandise Mart - Clark/Lake).
  // A leg goes from -> via... -> to along the quickest path.
  function trip(run, st) {
    const list = st.stations, find = n => { const i = list.findIndex(s => s.name === n); if (i < 0) throw new Error('Unknown station "' + n + '" on the ' + run.line + ' line'); return i; };
    const to = run.toIndex ?? find(run.to);
    const from = run.fromIndex ?? (run.from ? find(run.from) : (to === 0 ? list.length - 1 : 0));
    // offsetOut (optional): the same, measured on trains running toward the first station (Pink: out of the Loop is slower than in);
    // used for a step toward station 0 when both ends have it, else offsetMin
    const adj = list.map(() => []), off = i => list[i].offsetMin, back = (i, p) => list[i].offsetOut != null && list[p].offsetOut != null ? Math.abs(list[i].offsetOut - list[p].offsetOut) : Math.abs(off(i) - off(p));
    list.forEach((s, i) => { const p = s.prev ?? i - 1; if (p >= 0) { adj[i].push([p, back(i, p)]); adj[p].push([i, Math.abs(off(i) - off(p))]); } });
    (st.links || []).forEach(([a, b, w]) => { adj[a].push([b, w]); adj[b].push([a, w]); });
    const path = (a, b) => {   // Dijkstra; tiny cost per hop prefers fewer stops on ties
      const D = list.map(() => Infinity), P = {}, done = new Set(); D[a] = 0;
      for (;;) { let u = -1; D.forEach((d, i) => { if (!done.has(i) && d < Infinity && (u < 0 || d < D[u])) u = i; });
        if (u < 0 || u === b) break; done.add(u);
        adj[u].forEach(([v, w]) => { if (D[u] + w + .001 < D[v]) { D[v] = D[u] + w + .001; P[v] = u; } }); }
      if (D[b] === Infinity) throw new Error('No route to "' + list[b].name + '"');
      const r = [b]; while (r[0] !== a) r.unshift(P[r[0]]); return r; };
    const stops = [from, ...(run.via || []).map(find), to]; let order = [from];
    for (let k = 1; k < stops.length; k++) order = order.concat(path(stops[k - 1], stops[k]).slice(1));
    const times = {}; let m = run.departMin ?? hm(run.depart);
    order.forEach((i, k) => { if (k) { const p = order[k - 1], e = adj[p].find(([v]) => v === i); m += e ? e[1] : Math.abs(off(i) - off(p)); }
      const exact = run.times && run.times[list[i].name]; times[i] = exact ? hm(exact) : m; });
    // a Loop shortcut ("links") bypasses the stations between its ends: they are shown as NO STOP with grey track
    const skip = [], skipPos = {}, links = [], par = i => list[i].prev ?? i - 1;
    order.forEach((i, k) => { if (!k) return; const p = order[k - 1]; if (par(i) === p || par(p) === i) return;
      links.push([p, i]); const lo = Math.min(p, i), hi = Math.max(p, i);
      for (let j = lo + 1; j < hi; j++) if (!order.includes(j) && !skip.includes(j)) { skip.push(j); skipPos[j] = k - 1 + (p < i ? j - lo : hi - j) / (hi - lo); } });
    return { order, times, reversed: order[0] > order[order.length - 1], origin: from, dest: to, skip, skipPos, links };
  }

  // A run can continue on other lines (same train): "then": [{"line", "to", "via"?}, ...]; each leg starts where the one before ended.
  // Stops of the whole run are keyed k*1000 + station index (k = leg number).
  const legsOf = run => [run, ...(run.then || []).map(x => Object.assign({ id: run.id, date: run.date, times: run.times }, x))];
  const loadLines = run => Promise.all(legsOf(run).map(l => S.stations[l.line] ? 0 : getJSON('data/stations_' + l.line + '.json').then(j => { S.stations[l.line] = j; })));
  function plan(run) {
    const legs = [], CT = { order: [], times: {}, info: {} }; let m = hm(run.depart), prevTo = null;
    for (const [k, l0] of legsOf(run).entries()) {
      const st = S.stations[l0.line]; if (!st) return null;
      const lr = k ? Object.assign({}, l0, { from: l0.from || prevTo, departMin: m }) : l0, T = trip(lr, st);
      legs.push({ run: lr, st, T, base: k * 1000 });
      T.order.forEach((i, j) => { if (k && !j) return; const key = k * 1000 + i, s0 = st.stations[i], r = skipRule(lr, s0.name);
        CT.order.push(key); CT.times[key] = T.times[i];
        CT.info[key] = { name: s0.name, cta: s0.ctaName || s0.name, short: s0.shortName || s0.name, sk: r || null, line: lr.line }; });
      m = T.times[T.dest]; prevTo = st.stations[T.dest].name;
    }
    CT.bypass = legs.flatMap(g => g.T.skip.map(j => g.st.stations[j].name));
    CT.origin = CT.order[0]; CT.dest = CT.order[CT.order.length - 1]; return { legs, CT };
  }

  // CTA's own Train Tracker for the train (config ctaRun, or per trip ctaRun in runs.json)
  const liveOf = run => { if (run.live) return run.live; const n = run.ctaRun ?? S.cfg.ctaRun; return n ? { run: String(n), date: run.date } : null; };
  const canLive = run => !run.parked && !run.win && (['mock', 'replay'].includes(params.get('live')) || (!!S.cfg.liveEndpoint && !!liveOf(run)));
  const ctaUrl = run => { const n = run.ctaRun || S.cfg.ctaRun; return n && S.cfg.ctaFollowUrl ? S.cfg.ctaFollowUrl.replace('{run}', encodeURIComponent(n)) : ''; };

  // Linked trips (same train, next line): "after": "<id>" starts where that trip ends, when it gets there.
  const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(Math.round(m % 60)).padStart(2, '0');
  async function linkTrips() {
    const L = S.runs.filter(r => r.after);
    for (const r of L) { const p = S.runs.find(x => x.id === r.after); if (!p) continue;
      await loadLines(p); const P = plan(p); if (!P) continue; const ct = P.CT;
      r.from = r.from || ct.info[ct.dest].name; r.depart = hhmm(ct.times[ct.dest]); p.next = r.id; r.prevId = p.id; }
  }
  function linked(run, which) {
    const a = (id, txt, cls) => { const r = S.runs.find(x => x.id === id), L = r && S.lines[r.line]; return r ? `<a class="linked ${cls}" href="#run-${encodeURIComponent(id)}" style="--lc:${L.color};--lt:${L.text}">${esc(txt.replace('{line}', L.label.charAt(0) + L.label.slice(1).toLowerCase()).replace('{to}', legsOf(r).slice(-1)[0].to).replace('{from}', r.from || ''))}</a>` : ''; };
    return which === 'prev' ? (run.prevId ? a(run.prevId, S.str.linkPrev, 'prev') : '') : (run.next ? a(run.next, S.str.linkNext, 'next') : '');
  }

  // ---------- page 2 ----------
  async function page2(id) {
    S.page = 2; const via = S.via || 'direct', fromPin = !!S.fromPin, look = via === 'list' ? S.look : ''; S.via = null; S.fromPin = false; document.documentElement.classList.add('calm');
    const run = findRun(id), s = S.str;
    const backBtn = `<button class="back" id="back"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>${esc(s.back)}</button>`;
    // show the list directly (history.back is blocked in some embedded viewers), then make the address match without adding a step
    // (docs/research/2026-12-09-back-to-list.md): came from the list = undo that step; shared link = drop #run in place, so the phone's Back leaves
    const bind = () => { $('#back').onclick = () => { Track.back('button'); S.lastRun = id; page1();
      try { if ((via === 'list' || via === 'card') && history.length > 1) history.back(); else history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* viewer may block */ } }; };
    if (!run) { $('#app').innerHTML = `<div class="wrap">${backBtn}<p class="note">${esc(s.notFound)}</p></div>`; bind(); return; }
    const L = S.lines[run.line];
    try { await loadLines(run); } catch (e) { $('#app').innerHTML = `<div class="wrap">${backBtn}<p class="note">No map data for this line yet.</p></div>`; bind(); return; }
    if (run.win) return pageWin(run, backBtn, bind, via, look);
    let P; try { P = plan(run); } catch (e) { $('#app').innerHTML = `<div class="wrap">${backBtn}<p class="note">${esc(e.message)}</p></div>`; bind(); return; }
    const { legs, CT } = P, past = run.date < chiYmd(S.now); run._ct = CT;
    document.documentElement.dataset.page = '2';
    const gut = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter')) || 20;
    const nParts = Math.max(...legs.map(g => (g.st.stretches || [1]).length));
    // desktop (Dec 9 handoff, docs/research/2026-12-09-desktop-layout-handoff.md): two columns, the bar + stop list left (DK px), the map right.
    // Lines with a stations-file "desktop" layout (piece | row | columns) use the whole map column; the others put their parts side by side in it.
    const dk = innerWidth >= 900, DK = 360, mapW = Math.min(Math.min(innerWidth, 1440) - DK - 28 - 24 - 16, 1000);
    const deskL = dk && legs.every(g => g.st.desktop);
    const W = Math.round(deskL ? mapW : Math.max(280, dk ? Math.min(420, (mapW - 20 * (nParts - 1)) / nParts) : Math.min(innerWidth - 2 * gut, 520)));
    document.documentElement.style.setProperty('--W', W + 'px');
    // your stop (pick your stop): "YOUR STOP" on its row and its map chip
    const mine = k => !!S.pin && !CT.info[k].sk && CT.info[k].line === S.pin.line && CT.info[k].name === S.pin.name;
    const listItems = CT.order.map(k => { const f = fmt(CT.times[k]), I = CT.info[k], sk = I.sk;
      return `<li data-i="${k}"${k === CT.origin ? ' data-o="1"' : ''}${sk ? ` class="sk"${sk.note ? ` title="${esc(sk.note)}"` : ''}` : mine(k) ? ' class="mine"' : ''}><span>${esc(I.name)}${mine(k) ? ` <i class="ys">${esc(s.yourStopTag)}</i>` : ''}</span><b>${sk ? esc(s.noStop) : f.t + ' ' + f.ap}</b></li>`; }).join('');
    // one short line per reason: "No stop at Quincy"
    const skBy = {}; CT.order.forEach(k => { const r = CT.info[k].sk; if (r) (skBy[r.note || ''] = skBy[r.note || ''] || []).push(CT.info[k].name); });
    const byN = CT.bypass.length, byNote = byN ? `<span class="sknote" title="${esc(CT.bypass.join(', '))}">${esc(byN > 2 ? s.noStopLoop.replace('{n}', byN) : s.noStopAt + ' ' + CT.bypass.join(', '))}</span>` : '';
    const skNote = byNote + Object.entries(skBy).map(([n, names]) => `<span class="sknote"${n ? ` title="${esc(n)}"` : ''}>${esc(s.noStopAt)} ${esc(names.join(', '))}</span>`).join('');
    S.pos = {}; S.tn = 0; S.cur = { run, CT };
    // legs in travel order; when the maps read upward (train going north), stack them upward too so the trip scrolls one way
    let up = 0; const blocks = [];
    legs.forEach((g, k) => { const LL = S.lines[g.run.line];
      if (k) blocks.push(`<div class="change" style="--lc:${LL.color};--lt:${LL.text}">${esc(s.continuesAs.replace('{line}', LL.label))} · ${esc(g.st.stations[g.T.origin].name)}</div>`);
      blocks.push(`<div class="leg" style="--lc:${LL.color};--lt:${LL.text}">${tiles(g.run, g.st, g.T, W, g.base)}</div>`); up += S.lastD * g.T.order.length; });
    const maps = (up < 0 ? blocks.reverse() : blocks).join('');
    const tf = fmt(hm(run.depart)), tdest = run.toLabel || legsOf(run).slice(-1)[0].to, lg = legsOf(run), L2 = lg.length > 1 ? S.lines[lg[lg.length - 1].line] : null;
    // head (Dec 9 feedback, 2nd round): one sticky bar at the top in the line colour (#dock): Back + "?", then "From Kimball to Clark/Lake" (quiet,
    // riders read a trip from its start; the line name only for screen readers), then the loud line: "Next stop Kimball 1:13 pm" + any problem after it.
    const nm = x => x.label.charAt(0) + x.label.slice(1).toLowerCase(), today = run.date === chiYmd(S.now), cap = x => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase();
    const from0 = run.from || CT.info[CT.origin].name;
    const tripHead = `<h1 class="t0" tabindex="-1"><span class="ln sr">${esc(nm(L))}${L2 ? ` + ${esc(nm(L2))}` : ''} ${esc(cap(s.lineWord))}, </span><span class="ft">${run.parked ? `${esc(cap(s.parkedAt))} ${esc(tdest)}` : `${esc(cap(s.from))} ${esc(from0)} ${esc(s.to.toLowerCase())} ${esc(tdest)}${run.express ? ` · ${esc(s.express)}` : ''}`}</span></h1>`;
    // the bottom bar on days without live tracking (other days, parked trains): same shape as the live one, label · first stop · time, then one small line
    const st0 = run.parked ? tdest : (CT.info[CT.origin].short || CT.info[CT.origin].name), fd = fmt(CT.times[CT.origin] ?? hm(run.depart));
    const sub0 = [today ? '' : dayLabel(run.date), past || today || run.parked ? '' : canLive(run) ? s.liveOnS : s.notLive].filter(Boolean).join(' · ');
    const sBar = today && !run.parked ? '' : `<div id="tbar" class="k-plan" data-static="${past ? 'past' : '1'}"><span class="l2" aria-hidden="true"></span><span class="stub sr">${esc(s.stubTimetable)}</span><span class="tx"><span class="hl t2"><span class="lb">${esc(run.parked ? s.parkedAt : s.scheduledAt)}</span> <b>${esc(st0)}</b> <i class="flap"><s class="sch" hidden></s><span class="tm">${fd.t}</span> <span class="ap">${fd.ap.toLowerCase()}</span></i></span>${sub0 ? `<small class="sub">${esc(sub0)}</small>` : '<small class="sub" hidden></small>'}</span></div>`;
    const sas = santa(run, CT), meta = [skNote,
      sas.map(x => `<span class="santa-t sr">${HAT}${esc(x.text)}</span>`).join(''), run.info ? `<span class="info">${esc(run.info)}</span>` : '',
      holNote(run, past), linked(run, 'prev')]
      .filter(Boolean).join('');
    document.documentElement.dataset.page = '2';
    const dock = `<div id="dock" style="--lc:${L.color};--lt:${L.text}"><div class="nav">${backBtn}${shareBtn()}</div>${tripHead}${sBar}</div>`;
    const side = `<div class="side"><div class="meta">${meta}</div></div>`, mapsN = up < 0 ? linked(run, 'next') + maps : maps + linked(run, 'next');
    const stopsL = `<details class="stops"${dk ? ' open' : ''}><summary>${esc(s.asList)}</summary><p class="lt" hidden></p><ol>${listItems}</ol></details>${fbOn() ? `<p class="rode" hidden><button class="lk" data-fb="rode">${esc(s.rodeIt)}</button></p>` : ''}`;
    const foot = `<footer class="foot">${footLinks()}<p>${esc(s.mapCredit)}</p>${s.dataCredit ? `<p>${esc(s.dataCredit)}</p>` : ''}<p>${esc(s.footer)}</p></footer>`;
    // desktop: the same pieces in two columns: the bar, notes and stop list (travel order, scrolls on its own) left; the map right
    $('#app').innerHTML = dk ? `<div class="wrap p2 dk${up < 0 ? ' up' : ''}${past ? ' past' : ''}" style="--lc:${L.color};--lt:${L.text};--dk:${DK}px"><aside class="lcol">${dock}${side}${stopsL}</aside><div class="tiles">${mapsN}${foot}</div></div>`
      : `${dock}<div class="wrap p2${up < 0 ? ' up' : ''}" style="--lc:${L.color};--lt:${L.text}">${side}<div class="tiles">${mapsN}${stopsL}${foot}</div></div>`;
    syncL2();
    bind(); bindShare('trip'); scrollTo(0, 0); Track.view('trip'); Track.trip(run, via, look);
    if (dk) syncList(); else $('.stops').addEventListener('toggle', e => { if (e.target.open) Track.send({ e: 'list_open' }); });
    document.title = `${dayLabel(run.date)}, ${tf.t} ${tf.ap} ${L.label.charAt(0) + L.label.slice(1).toLowerCase()} ${(run.parked ? s.parkedAt : s.to).toLowerCase()} ${tdest} · ${s.shortName || s.appName}`;
    if (S.navigated) $('#dock h1').focus({ preventScroll: true }); S.navigated = true;
    fitChips(); if (document.fonts) document.fonts.ready.then(fitChips);
    // other days (and parked trains): open on the first stop, the way today's trip opens on the train (Dec 9 feedback)
    // ...or on your stop when its card's block opened the trip
    const pk0 = fromPin ? CT.order.find(mine) : undefined;
    if (!today || run.parked || pk0 != null) { const toStart = () => { const p = S.pos && S.pos[pk0 != null ? pk0 : CT.origin], tile = p && $(`.tile[data-t="${p.t}"]`); if (!tile || S.cur.run !== run || scrollY > 0) return;
      scrollTo(0, Math.max(0, scrollY + tile.getBoundingClientRect().top + p.y - innerHeight * .4)); }; requestAnimationFrame(toStart); }
    if (run.parked) Live.stop(); else Live.start(run, CT);   // parked: no ride, nothing to track
    const subEl = $('#tbar[data-static] .sub');
    // past trip (an earlier day) only: when it really left (CTA's logged passing at the first stop). Phase 1.2 (Dec 11): no "Ran about N min
    // late" and no "~" estimated departure. Today's trips leave this to the live bar.
    if (!run.parked && past && subEl) (async () => {
      const q = await ranSeq(run), f0 = q && q.all.find(x => x[0] === 0), t0 = CT.times[CT.origin];
      if (f0 && S.page === 2 && S.cur && S.cur.run === run) hdrDep(t0, t0 + f0[1], false, true); })();
  }

  // the trip page of a window: the same bar (Back, Share, route, one loud line), one sentence, and the map with each station's own times
  function pageWin(run, backBtn, bind, via, look) {
    const s = S.str, L = S.lines[run.line], W = winAt(run), dk = innerWidth >= 900, gut = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter')) || 20;
    const w = Math.round(dk ? 420 : Math.max(280, Math.min(innerWidth - 2 * gut, 520))), r = rng(W.from, W.until);
    Live.stop(); document.documentElement.dataset.page = '2'; document.documentElement.style.setProperty('--W', w + 'px'); S.pos = {}; S.cur = { run, CT: { order: [], times: {}, info: {} } };
    const dock = `<div id="dock" style="--lc:${L.color};--lt:${L.text}"><div class="nav">${backBtn}${shareBtn()}</div><h1 class="t0" tabindex="-1"><span class="ln sr">${esc(lineNm(run.line))} ${esc(s.lineWord.toLowerCase())}, </span><span class="ft">${esc(s.winBetween.replace('{a}', run.from).replace('{b}', run.to))}</span></h1><div id="tbar" class="k-plan" data-static="win" role="status">${winBar(run)}</div></div>`;
    const say = `<p class="wsay">${esc(s.winAny.replace('{line}', lineNm(run.line)))}</p>`, foot = `<footer class="foot">${footLinks()}<p>${esc(s.mapCredit)}</p><p>${esc(s.footer)}</p></footer>`, map = winMap(run, w);
    $('#app').innerHTML = dk ? `<div class="wrap p2 dk win" style="--lc:${L.color};--lt:${L.text};--dk:360px"><aside class="lcol">${dock}<div class="side">${say}</div></aside><div class="tiles">${map}${foot}</div></div>`
      : `${dock}<div class="wrap p2 win" style="--lc:${L.color};--lt:${L.text}"><div class="side">${say}</div><div class="tiles">${map}${foot}</div></div>`;
    S.winH = winBar(run) + winPlates(run); bind(); bindShare('trip'); scrollTo(0, 0); Track.view('trip'); Track.trip(run, via, look);
    document.title = `${dayLabel(run.date)}, ${r.t} ${r.ap} ${lineNm(run.line)} · ${s.shortName || s.appName}`;
    if (S.navigated) $('#dock h1').focus({ preventScroll: true }); S.navigated = true;
    winFit(); if (document.fonts) document.fonts.ready.then(winFit);
    clearInterval(S.winT); S.winT = setInterval(winTick, 60000 / (S.speed > 1 ? Math.min(S.speed, 60) : 1));
  }

  // one quiet rider line (Dec 11, decision A in docs/pm/hide-to-simplify-plan.md): no number, "Times assume it leaves on time. Get to your
  // stop early." Only where the holiday train usually runs 3+ min behind (its extra at the last stop, expectedAt), before and while the
  // trip runs: never on a past day, parked, or once Completed.
  function holNote(run, past) {
    if (past || run.parked || !S.str.holBehind) return ''; const n = Math.round(extraEnd(run)); if (!(n >= 3)) return '';
    const over = run.date === chiYmd(S.now) && ((S.done && S.done[run.id]) || doneAt(run) != null);
    return `<span class="hol"${over ? ' hidden' : ''}>${esc(S.str.holBehind)}</span>`;
  }
  // trip header (Dec 8 feedback): the big time is when the train really left / leaves (CTA's, or our estimate hatched "~");
  // the timetable time small, faint and struck beside it; on time (late 2 min or less) = the timetable time alone
  // left: dep is when it really left (CTA's passing or times): "Left 3:26 pm" alone, the scheduled time no longer matters (Dec 9 feedback)
  // the loud line of the static bar (other days, parked): "Next stop Kimball 1:13 pm"; past: "Left Kimball 1:26 pm · ran 13 min late". The day sits in the small line on top (Dec 13 handoff), never in the loud line.
  function syncL2() {
    const b = $('#tbar[data-static]'); if (!b) return; const h = b.querySelector('.t2'), s = S.str, lb = h.querySelector('.lb').textContent, ran = b.querySelector('.sub').dataset.ran;
    const tt = h.querySelector('.tm').textContent + ' ' + h.querySelector('.ap').textContent, est = h.querySelector('.flap').classList.contains('est');
    b.querySelector('.l2').innerHTML = b.dataset.static === 'past' && lb !== s.parkedAt ? l2(s.completed, '', s.leftLower + ' ' + tt, [ran ? s.xRan.replace('{n}', ran) : ''], est)   // past: "Completed · left 1:26 pm · ran 13 min late"
      : l2(s.departs, h.querySelector('b').textContent, tt, [], est);   // future, parked: "DEPARTS · TUE 15" (or PARKED), then "Kimball 1:13 pm"
    rodeIt(b.dataset.static === 'past');
  }
  // desktop: stop list and map stay in step. Hover or click a row = ring that stop's dot (a click also scrolls the map to it);
  // click a stop on the map = ring it and scroll the list to its row.
  function syncList() {
    const box = $('.dk .stops'), ol = box && box.querySelector('ol'); if (!ol) return;
    let pin = null; const row = i => ol.querySelector(`li[data-i="${i}"]`); box.onwheel = box.ontouchstart = () => { box._u = 1; };
    const ring = i => { document.querySelectorAll('.ring').forEach(r => r.remove()); ol.querySelectorAll('li.hi').forEach(l => l.classList.remove('hi'));
      const p = i != null && S.pos[i], tile = p && $(`.tile[data-t="${p.t}"]`), li = i != null && row(i); if (li) li.classList.add('hi'); if (!tile) return null;
      const r = document.createElement('i'); r.className = 'ring'; r.style.left = p.x.toFixed(1) + 'px'; r.style.top = p.y.toFixed(1) + 'px'; tile.appendChild(r); return tile; };
    ol.onmouseover = e => { const li = e.target.closest('li[data-i]'); if (li) ring(+li.dataset.i); };
    ol.onmouseleave = () => ring(pin);
    ol.onclick = e => { const li = e.target.closest('li[data-i]'); if (!li) return; pin = +li.dataset.i; const tile = ring(pin); if (!tile) return;
      const y = tile.getBoundingClientRect().top + S.pos[pin].y; if (y < 80 || y > innerHeight - 80) scrollTo({ top: scrollY + y - innerHeight * .45, behavior: 'smooth' }); };
    $('.dk .tiles').onclick = e => { const c = e.target.closest('[data-i]'); if (!c || !c.closest('.tile')) return; pin = +c.dataset.i; ring(pin);
      const li = row(pin); if (li) box.scrollTo({ top: li.offsetTop - box.clientHeight / 2, behavior: 'smooth' }); };
  }
  // one loud line: label, stop, time, then any problem after it ("Next stop Damen 1:20 pm · no signal")
  // not left yet (lb = departs): the ticket's own "DEPARTS · TUE 15" line on top (departLine), then "Howard 2:43 pm" without repeating the word
  function l2(lb, stop, t, xs, est) { const x = (xs || []).filter(Boolean), dep = lb === S.str.departs && S.cur;
    const b = `${t ? `<span class="t${est ? ' est' : ''}">${esc(t)}</span>` : ''}${x.length ? `<span class="x">${t ? ' · ' : ''}${x.map(esc).join(', ')}</span>` : ''}`;
    const lbl = dep ? '' : `<span class="lb">${esc(lb)}${!stop && b && (lb === S.str.completed || !t) ? ' ·' : ''}</span>`;
    return `${dep ? `<span class="dep">${departLine(S.cur.run)}</span> ` : ''}<span class="a">${lbl}${stop ? `${lbl ? ' ' : ''}<b>${esc(stop)}</b>` : ''}</span>${b ? ` <span class="b">${b}</span>` : ''}`; }   // too long for one line: the time + status go to a 2nd line together
  function hdrDep(t0, dep, isEst, left) {
    const h = $('#tbar[data-static] .t2'); if (!h) return;   // the bottom bar (other days); trip day's live bar says it itself
    left = !!left && dep != null && !isEst;
    const late = dep != null && (left || Math.round(dep) - Math.round(t0) > 2), key = late ? Math.round(dep) + (isEst ? '~' : '') + (left ? 'L' : '') : '';
    if (h._dep === key) return; h._dep = key;
    const f0 = fmt(Math.round(t0)), f = late ? fmt(Math.round(dep)) : f0, b = h.querySelector('.tm'), sc = h.querySelector('s.sch');
    h.querySelector('.lb').textContent = left ? S.str.leftAt : S.str.scheduledAt;
    b.textContent = (late && isEst ? '~' : '') + f.t; h.querySelector('.flap').classList.toggle('est', late && !!isEst); h.querySelector('.ap').textContent = f.ap.toLowerCase();
    sc.hidden = !late || left; sc.innerHTML = late && !left ? `${f0.t} ${f0.ap.toLowerCase()}<span class="sr"> ${esc(S.str.scheduled)}</span>` : ''; syncL2();
  }

  // passed track: a stretch mutes once the stop at its far end has receded (chip data-st="past")
  function syncPs() {
    const gone = new Set([...document.querySelectorAll('.chip[data-st="past"]')].map(c => c.dataset.i));
    document.querySelectorAll('.skt .ps').forEach(l => l.classList.toggle('gone', gone.has(l.dataset.i)));
  }
  // After render: measure real chip widths and keep every chip inside its tile.
  function fitChips() {
    document.querySelectorAll('.tile').forEach(t => {
      const tr = t.getBoundingClientRect();
      t.querySelectorAll('.chip').forEach(c => {
        let r = c.getBoundingClientRect();
        if (c.classList.contains('r') && r.right > tr.right - 4) { c.classList.replace('r', 'l'); r = c.getBoundingClientRect(); }
        let dx = 0;
        if (r.right > tr.right - 4) dx = tr.right - 4 - r.right;
        if (r.left + dx < tr.left + 4) dx = tr.left + 4 - r.left;
        if (dx) c.style.left = (parseFloat(c.style.left) + dx).toFixed(1) + 'px';
      });
    });
  }

  // chip width estimate in px (same formula as the p2.py prototype)
  const est = (name, sk) => 50 + 7 * name.length + 16 + (sk ? 22 : 0);
  const CH = 26, GAP = 6;

  // Page 2 map: the route in a few parts (data: stretches). Each part keeps times right beside their stops.
  function tiles(run, st, T, W, base = 0) {
    // desktop layouts (stations file "desktop", docs/research/2026-12-09-desktop-layout-handoff.md), all inside the map column (W):
    // "piece" = the whole line as one map, the Downtown stretch as an inset in an empty corner (Blue); "row" = the main stretch full width,
    // the numbered Loop enlarged under it (Pink); "columns" = each stretch a column, north first in both directions, all at one scale (Red, Purple)
    const desk = innerWidth >= 900 && ['piece', 'row', 'columns'].includes(st.desktop) ? st.desktop : null, GAPX = 20;
    const sa = santa(S.cur.run, S.cur.CT), on = new Set([...T.order, ...(T.skip || [])]), img = `maps/map_${run.line}_${S.mode}.svg`, a0 = fmt(T.times[T.origin]).ap;
    // One direction for the whole route: upright parts fix it (north stays up); turned parts turn left or right to match.
    const G = (st.stretches || [{ mode: 'auto', stations: [0, st.stations.length - 1] }]).map(g => {
      const full = st.stations.slice(g.stations[0], g.stations[1] + 1), zoom = g.mode === 'inset' || g.mode === 'numbered';
      const X = p => zoom ? p.x : p.mx ?? p.x, Y = p => zoom ? p.y : p.my ?? p.y, xs = full.map(X), ys = full.map(Y);
      const rot = !zoom && !(desk && (desk === 'columns' || g.desktopRotate === false)) && (g.rotate ?? ((Math.max(...xs) - Math.min(...xs)) > (Math.max(...ys) - Math.min(...ys)) * 1.3 && full.length > 4));
      const f = full[0], l = full[full.length - 1];
      return { g, rot, n: full.length, dy: Math.sign(Y(l) - Y(f)), dx: Math.sign(X(l) - X(f)), fixed: !rot && g.mode !== 'numbered' };
    });
    let vote = 0; G.forEach(p => { if (p.fixed) vote += p.dy * p.n; });
    const D = vote < 0 ? -1 : 1;   // +1: route order runs down the page, -1: up
    S.lastD = D;
    const P = G.map(({ g }) => {
      const idx = []; for (let i = g.stations[0]; i <= g.stations[1]; i++) if (on.has(i)) idx.push(i);
      const ok = i => T.order.includes(i) ? T.order.indexOf(i) : T.skipPos[i];
      if (g.mode === 'numbered') idx.sort((x, y) => ok(x) - ok(y));
      return idx.map(i => { const p = st.stations[i]; const sw = sa.find(x => x.at === p.name && x.range); const f = fmt(T.times[i]);
        return { i, sk: !!skipRule(run, p.name) || (T.skip || []).includes(i), name: p.shortName || p.name, sw: sw ? sw.range : '', xl: sw ? (sw.range.length + 7) * 7.5 + 10 : 0, x: p.x, y: p.y, mx: p.mx ?? p.x, my: p.my ?? p.y,
          tw: Math.max(run.date === chiYmd(S.now) ? 64 : 0, 16 + 8.4 * f.t.length + (f.ap !== a0 ? 18 : 0)) }; });   // tw: time width (trip day: room for live "12 min")
    });
    const upZ = D * (T.reversed ? -1 : 1) < 0, isZ = g => g.mode === 'inset' || g.mode === 'numbered';
    let parts, C = null, boxH = 0;
    if (desk === 'piece') {
      // the inset stretch's stops frame the map but get their times in the inset; a quiet "Downtown" label marks the spot
      const zk = G.findIndex(p => isZ(p.g)), hid = zk >= 0 ? P[zk] : [];
      const all = P.flatMap((pts, k) => k === zk ? pts.map(p => Object.assign({}, p, { hide: true })) : pts);
      if (hid.length) all.push({ i: -1, note: true, name: S.str.downtown || 'Downtown', mx: hid.reduce((a, p) => a + p.mx, 0) / hid.length, my: hid.reduce((a, p) => a + p.my, 0) / hid.length });
      const m = part(all, W, false, false, null, 4); m.w = W; parts = [m]; boxH = m.h;
      if (hid.length) { const zW = 250, z = zoomed(G[zk].g.mode, hid, zW, upZ); z.w = zW;
        // track pieces between neighbouring stops (prev = branch parent), to keep the inset off the line
        const at = {}; all.forEach((p, k) => { if (p.i >= 0) at[p.i] = m.dots[k]; });
        const segs = all.filter(p => p.i >= 0).map(p => [at[p.i], at[st.stations[p.i].prev ?? p.i - 1]]).filter(x => x[1]);
        const pad = 10, cut = (a, b, l, t, r, bt) => { for (let q = 0; q <= 24; q++) { const x = a.x + (b.x - a.x) * q / 24, y = a.y + (b.y - a.y) * q / 24; if (x > l && x < r && y > t && y < bt) return true; } return false; };
        const free = (l, t) => !m.boxes.some(b => !(b.r + pad <= l || l + zW + pad <= b.l || b.b + pad <= t || t + z.h + pad <= b.t)) && !segs.some(([a, b]) => cut(a, b, l - pad, t - pad, l + zW + pad, t + z.h + pad));
        let top = null; for (let t = Math.floor(m.h - z.h - 8); t >= 8 && top == null; t -= 8) if (free(8, t)) top = t;   // the empty lower-left corner, as low as it fits
        if (top == null) top = m.h + 16;   // no room: under the map
        z.pos = { l: 8, t: top }; boxH = Math.max(m.h, top + z.h); parts.push(z); }
    } else if (desk === 'row') {
      parts = G.map(({ g, rot, dx }, k) => { const pts = P[k]; if (!pts.length) return null;
        const Wk = isZ(g) ? Math.min(W, 380) : W, t = isZ(g) ? zoomed(g.mode, pts, Wk, upZ) : part(pts, Wk, rot, rot && dx !== D, null, 1.5); t.w = Wk; return t; }).filter(Boolean);
    } else if (desk === 'columns') {
      C = G.map((p, k) => ({ g: p.g, pts: P[k] })).filter(c => c.pts.length);
      C.forEach(c => { const us = c.pts.map(p => p.mx); c.minU = Math.min(...us); c.rw = Math.max(Math.max(...us) - c.minU, 1); c.cw = Math.max(...c.pts.map(p => est(p.name, p.sk) + (p.xl || 0))); c.n = Math.min(...c.pts.map(p => p.my)); });
      C.sort((a, b) => a.n - b.n);   // north first, whichever way the train goes
      // a numbered Loop stays the close-up (as on phones): at one scale its stops sit ~10 px apart
      const ZW = 300, M = C.filter(c => !(c.z = c.g.mode === 'numbered'));
      const su = Math.min(Math.max((W - GAPX * (C.length - 1) - (C.length - M.length) * ZW - M.reduce((a, c) => a + 46 + c.cw, 0)) / Math.max(M.reduce((a, c) => a + c.rw, 0), 1), .3), 1.5);
      // one west-east scale for all columns; each column stretches north-south only as far as its own tight stops need
      // (one shared stretch made Red ~2000 px tall: the tightest pair set it for every column)
      parts = C.map(c => { const w = c.z ? ZW : Math.round(22 + c.rw * su + c.cw + 24), t = c.z ? zoomed(c.g.mode, c.pts, w, upZ) : part(c.pts, w, false, false, { su, minU: c.minU, rw: c.rw, cw: c.cw }); t.w = w; return t; });
    } else {
      parts = G.map(({ g, rot, dx }, k) => { const pts = P[k]; if (!pts.length) return null;
        const t = isZ(g) ? zoomed(g.mode, pts, W, upZ) : part(pts, W, rot, rot && dx !== D, null, 1.5); t.w = W; return t; }).filter(Boolean);
      if (D < 0) parts.reverse();
    }
    const chip = c => { if (c.p.note) return `<div class="chip dn" style="left:${c.left.toFixed(1)}px;top:${c.top.toFixed(1)}px"><span>${esc(c.p.name)}</span></div>`;
      const f = fmt(T.times[c.p.i]);
      if (c.p.sk) return `<div class="chip sk${c.cls ? ' ' + c.cls : ''}" data-i="${base + c.p.i}" style="left:${c.left.toFixed(1)}px;top:${c.top.toFixed(1)}px">${c.num ? `<i class="nb">${c.num}</i>` : ''}<b>${esc(S.str.noStop)}</b><span>${esc(c.p.name)}</span></div>`;
      const my = !!S.pin && run.line === S.pin.line && st.stations[c.p.i].name === S.pin.name;
      return `<div class="chip${c.cls ? ' ' + c.cls : ''}${c.p.sw ? ' hs' : ''}${!base && c.p.i === T.origin ? ' o' : ''}${my ? ' mine' : ''}"${my ? ` data-ys="${esc(S.str.yourStopTag)}"` : ''} data-i="${base + c.p.i}" data-plan="${f.t} ${f.ap}" style="left:${c.left.toFixed(1)}px;top:${c.top.toFixed(1)}px">${c.num ? `<i class="nb">${c.num}</i>` : ''}<b>${f.t}${f.ap !== a0 ? `<small>${f.ap}</small>` : ''}</b>${c.t1 ? '' : `<span>${sa.some(x => x.at === st.stations[c.p.i].name) ? HAT : ''}${esc(c.p.name)}</span>${c.p.sw ? `<em class="sw">${esc(S.str.santaShort || 'Santa')} ${esc(c.p.sw)}</em>` : ''}`}</div>`; };
    // track next to a skipped stop: [child station index] whose stored "trk" runs from its parent. A rule with keepTrack (Purple express:
    // the train rides that track, it only doesn't stop) keeps the line colour
    const grey = n => { const r = skipRule(run, n); return !!r && !r.keepTrack; };
    const segs = []; T.order.forEach((i, k) => { const j = T.order[k + 1]; if (j == null) return;
      if (!grey(st.stations[i].name) && !grey(st.stations[j].name)) return;
      const ch = (st.stations[j].prev ?? j - 1) === i ? j : i; if (st.stations[ch].trk) segs.push(st.stations[ch].trk); });
    (T.skip || []).forEach(j => { const a = st.stations[j], b = st.stations[j + 1];
      if (a.trk && !segs.includes(a.trk)) segs.push(a.trk); if (b && (b.prev ?? j) === j && b.trk && !segs.includes(b.trk)) segs.push(b.trk); });
    const lt = st.linkTrk || {}, used = (T.links || []).map(([a, b]) => lt[a + '-' + b] || lt[b + '-' + a]).filter(Boolean);
    // passed track (Dec 9 feedback): each stretch between two stops in a muted line colour once the train has passed its later stop (syncPs)
    const pcs = []; T.order.forEach((j, k) => { if (!k) return; const i = T.order[k - 1], a = st.stations[i], b = st.stations[j];
      const g = (b.prev ?? j - 1) === i ? b.trk : (a.prev ?? i - 1) === j ? a.trk : lt[i + '-' + j] || lt[j + '-' + i];
      if (g && !segs.includes(g)) pcs.push([base + j, g]); });
    const skt = t => { const L = segs.map(g => t.zoom ? g.i : g.m).filter(Boolean), PS = pcs.map(([k, g]) => [k, t.zoom ? g.i : g.m]).filter(x => x[1]); if (!L.length && !PS.length) return '';
      return `<svg class="skt" viewBox="0 0 746.302 1296.9548" width="746.302" height="1296.9548" style="${t.img}${t.zoom ? ';height:' + (t.zh).toFixed(1) + 'px' : ''}">` +
        L.map(pts => `<polyline points="${pts.map(q => q.join(',')).join(' ')}"/>`).join('') +
        used.map(g => t.zoom ? g.i : g.m).filter(Boolean).map(pts => { const P = pts.map(q => q.join(',')).join(' '); return `<polyline class="oe" points="${P}"/><polyline class="on" points="${P}"/>`; }).join('') +
        PS.map(([k, pts]) => `<polyline class="ps" data-i="${k}" points="${pts.map(q => q.join(',')).join(' ')}"/>`).join('') + '</svg>'; };
    const t0 = S.tn; S.tn += parts.length; parts.forEach((t, k) => t.chips.forEach(c => { if (!c.p.note) S.pos[base + c.p.i] = { t: t0 + k, x: c.sx, y: c.sy }; }));
    const html = parts.map((t, k) => `<div class="tile${t.pos ? ' ins' : ''}" data-t="${t0 + k}" style="height:${t.h.toFixed(0)}px${desk ? `;width:${t.w}px${t.pos ? `;left:${t.pos.l}px;top:${t.pos.t}px` : ''}` : ''}" aria-hidden="true">
      <img alt="" src="${img}" style="${t.img}">${skt(t)}
      ${t.tag ? `<div class="zoom">${t.tag}</div>` : ''}
      ${t.listTop ? `<div class="lbg" style="top:${t.listTop.toFixed(0)}px"></div>` : ''}
      ${t.lines ? `<svg class="ldr" width="${t.w || W}" height="${t.h.toFixed(0)}">${t.lines}</svg>` : ''}
      ${t.chips.map(c => (c.dot ? `<i class="dot${!base && c.p.i === T.origin ? ' o' : ''}${c.p.sk ? ' sk' : ''}" data-i="${base + c.p.i}" style="left:${c.sx.toFixed(1)}px;top:${c.sy.toFixed(1)}px"></i>` : '') +
        (c.badge ? `<i class="nb map${c.p.sk ? ' sk' : ''}" data-i="${base + c.p.i}" style="left:${(c.bx ?? c.sx).toFixed(1)}px;top:${(c.by ?? c.sy).toFixed(1)}px">${c.num}</i>` : '') + chip(c)).join('')}</div>`);
    let body = html.join(`<div class="bar" aria-hidden="true">${esc(S.str.continues)}</div>`);
    if (C) {   // columns read like a newspaper: a small heading each, and where the trip goes on at the column ends (direction of travel)
      const s = S.str, pos = i => T.order.includes(i) ? T.order.indexOf(i) : T.skipPos[i] ?? 1e9, first = c => Math.min(...c.pts.map(p => pos(p.i)));
      const ord = C.map((c, k) => k).sort((a, b) => first(C[a]) - first(C[b])), lastLeg = base / 1000 === legsOf(S.cur.run).length - 1;
      const nm = i => st.stations[i].shortName || st.stations[i].name, ttl = k => C[k].g.title || '', N = [];
      ord.forEach((k, j) => { const n = N[k] = {}, nx = ord[j + 1], pv = ord[j - 1];
        n.s = j ? `${D > 0 ? '↓' : '↑'} ${s.colFrom.replace('{name}', ttl(pv)).replace('{n}', pv + 1)}` : base ? '' : s.colStart.replace('{stop}', nm(T.origin));
        n.e = nx != null ? (nx > k ? `${s.colNext.replace('{n}', nx + 1)} →` : `← ${s.colNext.replace('{n}', nx + 1)}`) : lastLeg ? s.colEnd.replace('{stop}', nm(T.dest)) : ''; });
      const cn = x => x ? `<p class="cn">${esc(x)}</p>` : '<p class="cn"></p>';
      body = html.map((h, k) => `<div class="col" style="min-width:${parts[k].w}px"><div class="colh" aria-hidden="true">${k + 1}${ttl(k) ? ' · ' + esc(ttl(k)) : ''}</div>${cn(D > 0 ? N[k].s : N[k].e)}${h}${cn(D > 0 ? N[k].e : N[k].s)}</div>`).join('');
    }
    return `<div class="sr">Map of the route. The same stops and times are in the list below.</div><div class="parts${desk ? ' d-' + desk : ''}"${boxH ? ` style="height:${Math.ceil(boxH)}px"` : ''}>` + body + '</div>';
  }

  const MAG = '<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9.3 9.3L13 13" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const ARROW = '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 7h9M7 3l4 4-4 4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // Downtown zoom (inset of the master map): 'inset' = times beside stops, 'numbered' = numbers on map + list below
  function zoomed(mode, pts, W, upward) {
    // numbered: framed a little right and down (x0, pad) so the badges just outside the Loop fit beside the track and under the zoom tag
    const nb = mode === 'numbered', s = W / 234, x0 = nb ? 51 : 44, y0 = 966, pad = nb ? 10 : 0, mh = 284 * s + pad, chips = [];
    const X = x => (x - x0) * s, Y = y => (y - y0) * s + pad;
    pts.forEach((p, n) => { const sx = X(p.x), sy = Y(p.y);
      if (nb) chips.push({ p, sx, sy, left: 40, top: mh + 12 + (upward ? pts.length - 1 - n : n) * (CH + 8), cls: 'nl', num: n + 1, badge: true });
      else chips.push({ p, sx, sy, left: sx, top: sy, cls: sx + 12 + (est(p.name, p.sk) + (p.xl || 0)) > W - 4 ? 'l' : 'r' }); });
    if (nb) loopChips(chips, X, Y, s, W);
    const h = nb ? mh + 12 + pts.length * (CH + 8) + 6 : mh;
    return { h, chips, zoom: true, zh: 1296.9548 * s, listTop: nb ? mh : 0, tag: MAG + esc(S.str.inset),
      img: `left:${(-x0 * s).toFixed(1)}px;top:${(-y0 * s + pad).toFixed(1)}px;width:${(746.302 * s).toFixed(1)}px` };
  }

  // Loop close-up (Dec 9, docs/research/2026-12-09-loop-labels.md): each numbered stop gets a time chip on the map, on the inside of the
  // Loop ("Quincy 4:12" where it fits, else "4:12"; the list below keeps names and times), and its badge moves just outside the track so
  // our line shows. Phones, and desktop close-ups under 380 px: a name only if it fits in half the inside width.
  const LOOP = { l: 86, r: 251, t: 1015, b: 1205, R: { tl: 0, tr: 30, br: 30, bl: 50 } };   // the Loop's four tracks and its corner radii, master-map units
  function loopChips(chips, X, Y, s, W) {
    const hw = 4.5 * s, g = 8.5 * s + 4, iL = X(LOOP.l) + hw + g, iR = X(LOOP.r) - hw - g, iT = Y(LOOP.t) + hw + g, iB = Y(LOOP.b) - hw - g;
    const lim = W >= 380 ? iR - iL : (iR - iL) / 2, ob = hw + 14;   // ob: badge centre from the track centre (radius 12 + its 2 px ring)
    const side = p => [['l', Math.abs(p.x - LOOP.l)], ['r', Math.abs(p.x - LOOP.r)], ['t', Math.abs(p.y - LOOP.t)], ['b', Math.abs(p.y - LOOP.b)]].sort((a, b) => a[1] - b[1])[0][0];
    // hw + g: clear of the whole shared track band (each line is drawn at its own offset in it, e.g. Orange inside Pink on Wabash) and of the stop marker
    const placed = [], cor = Object.entries(LOOP.R).filter(([, R]) => R).map(([k, R]) => { const rx = k[1] === 'l' ? 1 : -1, ry = k[0] === 't' ? 1 : -1;
      return { rx, ry, x: X(LOOP[k[1]]) + rx * R * s, y: Y(LOOP[k[0]]) + ry * R * s, r: R * s - hw - g }; });
    const round = b => cor.some(c => { const x = c.rx > 0 ? b.l : b.l + b.w, y = c.ry > 0 ? b.t : b.t + CH;   // the box corner nearest a rounded Loop corner
      return (x - c.x) * c.rx < 0 && (y - c.y) * c.ry < 0 && Math.hypot(x - c.x, y - c.y) > c.r; });
    const hit = (b, self) => b.l < iL - .5 || b.l + b.w > iR + .5 || b.t < iT - .5 || b.t + CH > iB + .5 || round(b) ||
      placed.some(o => o !== self && !(b.l + b.w + 4 <= o.l || o.l + o.w + 4 <= b.l || b.t + CH + 4 <= o.t || o.t + CH + 4 <= b.t));
    const spots = (c, w) => { const cl = l => Math.max(iL, Math.min(l, iR - w)), sd = c.sd;   // where a chip of width w can go, best first
      if (sd === 'l' || sd === 'r') { const out = [];   // left / right: level with the stop, else slid up or down a little, then inward
        for (let d = 0; d <= 24; d += 4) for (const e of d ? [d, -d] : [0]) for (let v = 0; v <= 24; v += 4) out.push({ l: sd === 'l' ? iL + v : iR - w - v, t: c.sy - CH / 2 + e, w, k: d + 1.5 * v });
        return out.sort((a, b) => a.k - b.k); }
      const t = sd === 't' ? iT : iB - CH, out = [];   // top / bottom: centred on the stop, else slid along the track, then inward (clear of round corners)
      for (let d = 0; d <= w / 2 + 12; d += 4) for (const e of d ? [d, -d] : [0]) for (let v = 0; v <= 48; v += 4) out.push({ l: cl(c.sx - w / 2 + e), t: t + (sd === 't' ? v : -v), w, k: d + 1.5 * v });
      return out.sort((a, b) => a.k - b.k); };
    const ls = [];
    chips.slice().forEach(c => { const sd = c.sd = side(c.p);
      if (c.p.sk) return;   // skipped: the grey badge stays on its grey stop, no chip
      c.bx = Math.max(14, Math.min(W - 14, c.sx + (sd === 'l' ? -ob : sd === 'r' ? ob : 0))); c.by = c.sy + (sd === 't' ? -ob : sd === 'b' ? ob : 0);
      const k = { p: c.p, sx: c.sx, sy: c.sy, sd, t1: true }; k.box = spots(k, c.p.tw).find(b => !hit(b)) || spots(k, c.p.tw)[0]; placed.push(k.box); ls.push(k); });
    ls.forEach(k => { const w = k.p.tw + 7 * k.p.name.length + 16 + (k.p.xl || 0); if (w > lim) return;   // est(), with this stop's time width
      const b = spots(k, w).find(b => b.k <= (k.box.k || 0) + 6 && !hit(b, k.box)); if (b) {   // a name only about where its time sits
        placed[placed.indexOf(k.box)] = b; k.box = b; k.t1 = false; } });
    ls.forEach(k => chips.push({ p: k.p, sx: k.sx, sy: k.sy, left: k.sd === 'r' ? k.box.l + k.box.w : k.box.l, top: k.box.t, cls: 'lp' + (k.sd === 'r' ? ' ra' : ''), t1: k.t1 }));
  }

  // One part of the route. Turned 90 degrees when it is wide (north then points right), stretched lengthwise
  // when stops are close, then each time is put beside its stop (right, else left, else just below with a short line).
  function part(pts, W, rot, ccw, sh, cap = 1.5) {   // sh: {su, minU, rw, cw} shared with another part (desktop grid), else its own
    // turned clockwise: north points right; counterclockwise: north points left
    pts.forEach(p => { p.u = !rot ? p.mx : ccw ? p.my : -p.my; p.v = !rot ? p.my : ccw ? -p.mx : p.mx; });
    const us = pts.map(p => p.u), vs = pts.map(p => p.v), minU = sh ? sh.minU : Math.min(...us), minV = Math.min(...vs);
    const rw = sh ? sh.rw : Math.max(Math.max(...us) - minU, 1), rh = Math.max(Math.max(...vs) - minV, 1);
    // p.hide: frames the map, no time here (desktop Blue: its Downtown inset has them); p.note: a plain label, no dot (that "Downtown")
    const vis = pts.filter(p => !p.hide && !p.note), cw = sh ? sh.cw : Math.max(...vis.map(p => est(p.name, p.sk))), ML = 22, MR = cw + 24;
    const su = sh ? sh.su : Math.min(Math.max(W - ML - MR, 40) / rw, cap);
    // stretch lengthwise so stops that sit one above the other get a chip's height of room
    const byV = [...pts].sort((a, b) => a.v - b.v), vV = byV.filter(p => !p.hide && !p.note); let need = 0;
    for (let k = 1; k < vV.length; k++) { const dv = vV[k].v - vV[k - 1].v, du = Math.abs(vV[k].u - vV[k - 1].u) * su;
      if (dv > .5 && du < cw) need = Math.max(need, (CH + GAP) / dv); }
    const sv = sh && sh.sv ? sh.sv : Math.max(su * .6, Math.min(Math.max(need, su * .6), su * 2.6, 4));   // sh.sv: one scale shared by desktop columns
    const U0 = minU - (ML + (W - ML - MR - rw * su) / 2) / su, V0 = minV - (rot ? 52 : 30) / sv;
    const place = [], dots = pts.map(p => ({ x: (p.u - U0) * su, y: (p.v - V0) * sv }));
    const hit = (b, self) => place.some(c => !(b.r + 4 <= c.l || c.r + 4 <= b.l || b.b + 4 <= c.t || c.b + 4 <= b.t)) ||
      dots.some((d, k) => k !== self && d.x > b.l - 7 && d.x < b.r + 7 && d.y > b.t - 7 && d.y < b.b + 7);
    const chips = []; let lines = '', bottom = rh * sv + 60;
    byV.forEach(p => { if (p.hide) return;
      const k = pts.indexOf(p), sx = dots[k].x, sy = dots[k].y, w = p.note ? p.name.length * 8 + 20 : (est(p.name, p.sk) + (p.xl || 0)) + 8;
      const box = (l, t) => ({ l, t, r: l + w, b: t + CH });
      let b = box(sx + 12, sy - CH / 2), lead = false;
      if (b.r > W - 4 || hit(b, k)) { const L = box(sx - 12 - w, sy - CH / 2); if (L.l >= 4 && !hit(L, k)) b = L; else {
        b = box(Math.min(sx + 12, W - 4 - w), sy - CH / 2); while (hit(b, k)) b = box(b.l, b.t + 4); lead = true; } }
      place.push(b); bottom = Math.max(bottom, b.b + 12);
      if (lead) lines += `<path d="M${sx.toFixed(1)} ${sy.toFixed(1)}V${(b.t + CH / 2).toFixed(1)}H${b.l}"/>`;
      chips.push({ p, sx, sy, left: b.l, top: b.t, cls: '', dot: !p.note });
    });
    const img = rot ? `left:0;top:0;transform-origin:0 0;transform:translate(${(-U0 * su).toFixed(1)}px,${(-V0 * sv).toFixed(1)}px) scale(${su.toFixed(3)},${sv.toFixed(3)}) rotate(${ccw ? -90 : 90}deg)`
                    : `left:0;top:0;transform-origin:0 0;transform:translate(${(-U0 * su).toFixed(1)}px,${(-V0 * sv).toFixed(1)}px) scale(${su.toFixed(3)},${sv.toFixed(3)})`;
    return { h: bottom, chips, lines, img, tag: '', dots, boxes: place, sv };
  }

  // ---------- MVP2: where is the train? ----------
  // The relay (Worker /api/live, or ?live=mock) answers {ok, ageSec (age of CTA's prediction, prdt), eta: [{staNm, arrT, prdt, isApp, isSch, isDly, isFlt, rt, destNm}]} or {ok: false, err}.
  // States: plan (timetable) · wait (should have left, no live data yet) · live · stale (LAST SEEN, dead reckoning) · arrived.
  // CTA quirks handled: late starts (nothing until the train runs), lists out of time order or running on into the next trip,
  // the run number changing line at the end of a trip, and gaps of errors (last good answer is kept and aged, never dropped at once).
  const Live = (() => {
    const RT = { red: 'Red', blue: 'Blue', brown: 'Brn', green: 'G', orange: 'Org', purple: 'P', pink: 'Pink', yellow: 'Y' };
    const FITMIN = 20, FITBY = 15;   // digest(): delays past FITMIN min (early x3) are checked against the train's other trips today (one fitting FITBY+ min better wins)
    const STALE = STALE_S, GIVEUP = 900, WAITMAX = 25, WAITPREV = 15, PREVMAX = 90, WAITLONG = 180, LATE = 2, POLL = 30000;   // WAITLONG: keep waiting while CTA says not in service yet
    let lastProg = 0, rej = 'none', seenT, R, T, fix, lastDelay, est = null, lastWhy = null, arrived, everLive, timer, poll, lastSeg = -1, kindWas, modeWas = 'timetable', wokeBar = 0;   // modeWas: what the bar says, for usage counts
    // pass: last stop CTA recorded the train passing (page opened mid-trip with no usable answer) {j, t}; endJ: trip over but its last stop
    // never confirmed -> index of the last stop it was seen at (null = reached the end); net: the phone has no connection; layover: CTA
    // says not in service but the train passed a station in the last 30 min
    let pass = null, endJ = null, net = false, layover = false, prev = null, prevLv = null, seen = {};   // seen: stop index -> when CTA's passings show the train there (this trip)
    // stand: the train standing at our first or last stop {k, n: answers in a row, key: last answer's time, t: when it got there}; arrAt: when it reached our last stop (seen standing)
    let stand = null, arrAt = null, pe = null, spk = {};   // spk: steady()'s state for this trip (one odd answer, 2.5)   // pe: answers in a row whose time for our last stop has gone by {n, key, t} (2 fresh ones = over)
    // asking CTA: every 30 s while the train runs, slower before it leaves, after it's gone stale and once it has arrived; none once the trip
    // is over. Nobody touching the page for 15 min (?idle=N s to test) = paused until the next tap, so a phone left open can't use up the relay.
    let lastAct = 0, paused = false, gen = 0;
    const IDLE = () => (+params.get('idle') || 900) * 1000, OLD = 60;   // OLD: live time older than this (s) is dimmed   // prev: the same train's previous trip is late {late, exp}
    // trip over without reaching our last stop: index of the last stop it was seen at, -1 = unknown, null = it got there
    // seen: CTA's logged passings for this trip (the longest in-order run, and the run that ends at our last stop: the ticket's "Completed 3:40")
    async function loadSeen() { const q = await ranSeq(R); seen = {}; if (q) q.all.concat(q.toEnd).forEach(([j, dl]) => { seen[j] = T.times[T.order[j]] + dl; }); }
    const endAt = () => { const L = T.order.length - 1, lg = S.endLog && S.endLog[R.id], dA = lg != null ? lg : arrAt != null ? arrAt : doneAt(R); return dA != null ? dA : seen[L] != null ? seen[L] : fix && !fix.sch && everLive ? timeline(fix)[L] : null; };   // doneAt(): the ticket's rule   // CTA's logged passing first (F7: page 3:37 predicted vs ticket 3:40 logged)
    const overJ = () => { if (S.endLog && S.endLog[R.id] != null) return null;   // CTA logged it at our last stop: not "last seen at"
      const L = T.order.length - 1, j = endJ != null ? endJ : fix && fix.skip && !fix.sch ? fix.eta[fix.eta.length - 1].j : null; return j != null && j < L ? j : null; };
    const now = () => new Date(S.n0 + (Date.now() - S.t0) * S.speed);
    const minOf = chiMin;
    const nameOf = i => T.info[i].cta;
    const clk = t => +t.slice(11, 13) * 60 + +t.slice(14, 16) + (+t.slice(17, 19) || 0) / 60;   // CTA local time -> minutes after midnight
    const iso = (date, min) => { const h = Math.floor(min / 60), m = Math.floor(min % 60), sec = Math.round((min % 1) * 60) % 60;
      return `${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`; };
    const hasLive = () => ['mock', 'replay'].includes(params.get('live')) || (!!S.cfg.liveEndpoint && !!liveOf(R) && liveOf(R).date === chiYmd(now()));

    function running(run) {
      if (run.date !== chiYmd(now())) return false;
      try { const P = plan(run); if (!P) return false; const t = P.CT, m = minOf(now()); return m >= t.times[t.origin] - 15 && m <= expEnd(run) + 5; } catch (e) { return false; }
    }

    function ended(run) {   // today's trip past its expected end (+5 min): timetable + the holiday train's usual delay (expectedAt)
      if (run.date !== chiYmd(now())) return false;
      const e = expEnd(run); return e != null && minOf(now()) > e + 5;
    }

    // page 1: {on, delay} from CTA for a trip today (on = moving, or late but coming), null = no word, timetable rule decides.
    // Asked from 15 min before departure until 3 h after the timetable end.
    async function peek(run) {
      let P; try { P = plan(run); } catch (e) { return null; }
      if (!P || run.date !== chiYmd(now())) return null;
      const t = P.CT, m = minOf(now()); if (m < t.times[t.origin] - 15 || m > expEnd(run) + WAITLONG) return null;
      R = run; T = t; fix = null; est = null; if (!hasLive()) return null;
      // over is over: a trip page 1 (or its trip page) already found finished, or CTA logged at its last stop, never glows again, whatever a
      // later answer looks like (time audit G1, Dec 5: the finished 4:21 Orange went "Last stop Adams/Wabash" at 7:17 on the evening Orange)
      if ((S.done && S.done[run.id]) || (S.endLog && S.endLog[run.id] != null)) return { on: false };
      const s = await fetchSnap(); if (S.page !== 1 || R !== run || (s && s.ageSec > GIVEUP)) return null;   // old answer: no word
      let d = digest(s);
      if ((S.done && S.done[run.id]) || laterSeen(run) || await ranDone(run) || (!d.fix && await ranMostly(run, s) != null)) d = { why: 'later' };
      if (S.page !== 1) return null;
      // start: when it left (or leaves) our first stop, by CTA (solid) or our estimate (est: hatched "~"), for the ticket's ~~3:08~~ 3:23
      // nx/at: the stop the train comes to next and when (the glowing ticket leads with it); guessed along the timetable + delay when CTA doesn't list it
      const O = t.order, nm = j => t.info[O[j]].short, along = dl => { const j = O.findIndex(i => t.times[i] + dl > m); return j < 0 ? null : { nx: nm(j), j, at: Math.round(t.times[O[j]] + dl), last: j === O.length - 1 }; };
      // tl: CTA's time at every stop (the trip page's timeline), so the stop card and the ticket's pin line say what the trip page says (F6)
      if (d.fix && d.fix.sch) { const tl = timeline(d.fix).map(x => +x.toFixed(2)); return { on: true, delay: Math.round(d.fix.delay || 0), start: Math.round(tl[0]), nx: nm(0), j: 0, at: Math.round(tl[0]), wait: true, tl }; }
      if (d.fix && !steady((S.spk1 = S.spk1 || {})[run.id] = S.spk1[run.id] || {}, d.fix)) return null;   // one odd answer: no new word (p1Live keeps the last one)
      if (d.fix) { d.fix = settle(run, d.fix, await ranSeq(run)); if (S.page !== 1 || R !== run) return null; }
      if (d.fix) { const tl = timeline(d.fix).map(x => +x.toFixed(2)), L = O.length - 1, f = d.fix, e = f.eta[0];
        // standing at our last stop, as the trip page reads it: soonest and due within 1 min in 2+ different answers = arrived at the first
        const am = minOf(new Date(f.recv - f.ageSec * 1000)), key = Math.round((f.recv - f.ageSec * 1000) / 1000), st = (S.st1 = S.st1 || {})[run.id];
        if (f.k === L && L > 0 && (e.isApp === '1' || e.t - am <= 1)) { if (!st) S.st1[run.id] = { n: 1, key, t: e.t }; else if (st.key !== key) { st.n++; st.key = key; st.t = Math.min(st.t, am); } }
        else delete S.st1[run.id];
        const s1 = S.st1[run.id]; if (s1 && s1.n >= 2 && !(S.arr && S.arr[run.id] != null)) (S.arr = S.arr || {})[run.id] = s1.t;   // the trip page's own arrival wins in the same tab
        // got there: seen standing, or CTA's own time for our last stop has gone by (the trip page's rule): over, never live again
        // CTA's own time for our last stop gone by (+1: "due now" is not there yet, Dec 8 3:20): only in 2 answers in a row, each under 3 min
        // old, agreeing within 3 min (Dec 11 risk fix; the trip page's rule). Then it's doneAt()'s S.predEnd.
        const pg = (S.pe1 = S.pe1 || {}), gone = m >= tl[L] + 1 && f.ageSec < 180, q = pg[run.id];
        if (!gone) delete pg[run.id]; else if (!q || Math.abs(q.t - tl[L]) > 3) pg[run.id] = { n: 1, key, t: tl[L] }; else if (q.key !== key) { q.n++; q.key = key; q.t = tl[L]; }
        const pOk = pg[run.id] && pg[run.id].n >= 2; if (pOk) (S.predEnd = S.predEnd || {})[run.id] = tl[L];
        if ((s1 && s1.n >= 2) || pOk) { (S.done = S.done || {})[run.id] = 1; return { on: false }; }
        return { on: true, delay: Math.round(d.fix.delay || 0), late: d.fix.late, a: f.a, start: Math.round(tl[0]), nx: nm(d.fix.k), j: d.fix.k, at: Math.round(d.fix.eta[0].t), due: !!d.fix.app, last: d.fix.k === O.length - 1, age: Math.round(s ? s.ageSec : 0), made: f.recv - f.ageSec * 1000, tl }; }
      const over = dl => along(dl) == null && m > t.times[t.dest] + 5;   // our estimate already has it past our last stop: over (Dec 9: the 3:33 glowed "Scheduled 3:33" after it got to 54th/Cermak)
      if (d.why === 'est' && over(d.delay || 0)) return { on: false };
      if (d.why === 'est') return { on: true, delay: Math.round(d.delay || 0), start: Math.round(t.times[t.origin] + (d.delay || 0)), est: true, ...along(d.delay || 0) };
      if (d.why === 'early') return { on: true, delay: null, nx: nm(0), j: 0, wait: true };          // CTA's times: not at our first stop yet, coming late
      if (d.why === 'handoff' || d.why === 'later') { if (m > t.times[t.origin]) (S.done = S.done || {})[run.id] = 1; return { on: false }; }   // over (after its start): remembered
      const rc = !['notrun', 'early', 'line', 'none', 'stop', 'fault'].includes(d.why) ? null : await ranRecent(run); if (S.page !== 1) return null;
      if (rc && d.why === 'notrun' && rc.j >= O.length - 3 && m > t.times[t.dest] + Math.max(0, rc.delay)) return { on: false };   // out of service after passing our last stops, past its arrival at that delay: it got there
      if (rc && rc.j >= O.length - 5 && over(rc.delay)) return { on: false };   // passed our last 4 stops and over at that delay (Dec 9: the 3:33 glowed "Scheduled 3:33" after it got to 54th/Cermak)
      // no answer to use, but CTA saw it pass our stops in the past 90 min: "Last seen" at the last of them (Dec 18: never a next stop or "Live"
      // made up from the timetable). CTA's own last answer wins while page 1 still keeps it (p1Live: 15 min)
      if (rc) { const o = S.lv && S.lv[run.id]; if (o && o.on && !o.wait && !o.est && !o.gap && o.made != null && lvAge(o) <= GIVEUP) return null;
        const n = now(); return { on: true, gap: true, delay: rc.delay, late: 0, start: Math.round(t.times[t.origin] + rc.delay), nx: nm(rc.j), j: rc.j, at: +rc.t.toFixed(2), last: false, made: Math.round((n.getTime() - (minOf(n) - rc.t) * 60000) / 1000) * 1000 }; }
                         // no answer to use, but CTA saw it pass our stops in the past 90 min
      if (['notrun', 'early', 'line'].includes(d.why) && m >= t.times[t.origin] && m < t.times[t.origin] + WAITLONG) return { wait: true };   // no word on our stops yet                    // now running as the next linked trip: this one is done
      return null;
    }

    // pretend relay (?live=mock): delay=N running late (default 3), late=N leaves N min late (no data before), age=N data age (s),
    // wrap=1 whole round trip with the nearest stop listed last, gap=A-B errors from A to B min after leaving, switch=1 line changes at the end,
    // ahead=1 before leaving, our later stops already listed, nextonly=1 only the next trip's stops (CTA's Orange-labeled Brown trips), oldline=1|next|own labeled with the previous|next linked trip's|own line (before leaving: our stops in reverse, train coming in), sch=1 CTA's not-left-yet estimate, fault=1 bad data
    function mock() {
      const FULL = l => l[0].toUpperCase() + l.slice(1) + ' Line';   // like CTA's follow feed: "Brown Line"
      const p = k => params.get(k), late = +(p('late') || 0), delay = +(p('delay') ?? 3), age = +(p('age') ?? 15);
      const m = minOf(now()) - age / 60, O = T.order, act = i => T.times[i] + late + delay, last = O[O.length - 1], since = m - (T.times[O[0]] + late);
      const mk = (i, t, sch) => ({ staNm: nameOf(i), arrT: iso(R.date, t), isApp: t - m < 1 ? '1' : '0', isSch: sch, isDly: '0', isFlt: p('fault') ? '1' : '0', rt: FULL(T.info[i].line), destNm: legsOf(R).slice(-1)[0].to });
      const res0 = o => Promise.resolve(Object.assign({ ageSec: age }, o)), lt = S.runs.find(r => r.id === (p('oldline') === 'next' ? R.next : R.prevId));
      const res = !p('oldline') || !lt ? res0 : o => res0(Object.assign(o, { eta: (o.eta || []).map(e => Object.assign(e, { rt: FULL(lt.line) })) }));
      if (p('oldline') && since < 0)   // still coming toward our first stop: our stops listed in reverse (oldline=own: own line label)
        return res({ ok: true, eta: [mk(O[2], m + 1, '0'), mk(O[1], m + 3, '0'), mk(O[0], T.times[O[0]] + late, '0')] });
      if (p('sch')) return res({ ok: true, eta: O.slice(0, 5).map(i => mk(i, act(i), '1')) });
      if (since < 0 && p('ahead')) return res({ ok: true, eta: O.slice(3).map(i => mk(i, act(i), '0')) });   // train not at our first stop yet, CTA already lists our later stops
      // dly0=1: standing at our first stop before it leaves, CTA lists from our second stop, every stop "delayed" (Dec 9 Pink 54th/Cermak)
      if (since < 0 && p('dly0')) return res({ ok: true, eta: O.slice(1, 6).map(i => Object.assign(mk(i, Math.max(act(i), m + 1 + T.times[i] - T.times[O[1]]), '0'), { isDly: '1' })) });
      if (since < 0) return res({ ok: false, err: 'notrun' });
      const g = (p('gap') || '').split('-').map(Number); if (g.length === 2 && since >= g[0] && since < g[1]) return res({ ok: false, err: 'cta' });
      if (p('switch') && m >= act(last)) { const nx = S.runs.find(r => r.id === R.next); let e = { n: 'Washington/Wabash', t: m + 2 };   // next trip's next stop, on its timetable + our delay
        try { const c = plan(nx).CT, i = c.order.slice(1).find(i => c.times[i] + late + delay > m); if (i != null) e = { n: c.info[i].cta, t: c.times[i] + late + delay }; } catch (x) { /* keep default */ }
        return res({ ok: true, eta: [{ staNm: e.n, arrT: iso(R.date, e.t), isApp: '0', isSch: '0', isDly: '0', isFlt: '0', rt: FULL(nx ? nx.line : 'orange'), destNm: 'Midway' }] }); }
      if (p('nextonly') && m < act(last)) {   // CTA lists only the next linked trip's stops (beyond ours), labeled with its line
        const nx = S.runs.find(r => r.id === R.next), c = plan(nx).CT, ours = new Set(O.map(nameOf));
        return res0({ ok: true, eta: c.order.filter(i => !ours.has(c.info[i].cta)).map(i => ({ staNm: c.info[i].cta, arrT: iso(R.date, c.times[i] + late + delay), isApp: '0', isSch: '0', isDly: '0', isFlt: '0', rt: FULL(nx.line), destNm: nx.to })) }); }
      let eta = O.filter(i => !T.info[i].sk && act(i) > m).map(i => mk(i, act(i), '0'));
      if (p('wrap')) { const end = act(last); eta = eta.concat(O.slice(0, -1).reverse().map((i, k) => mk(i, end + 2 + 2 * k, '0'))); eta.push(eta.shift()); }
      else eta = eta.slice(0, 5);
      if (p('thru')) {   // thru=N: CTA leaves out our last stop and the next trip's first N stops (Dec 9 Pink: Clinton, then Library); turn=N: those come N min later
        eta = eta.filter(e => e.staNm !== nameOf(last));
        const nx = S.runs.map(r => { try { return r !== R && r.date === R.date && { c: plan(r).CT }; } catch (x) { return null; } })
          .find(o => o && o.c.info[o.c.order[0]].cta === nameOf(last) && o.c.times[o.c.order[0]] >= T.times[last]);
        if (nx) eta = eta.concat(nx.c.order.slice(+p('thru') || 3).slice(0, 3).filter(i => nx.c.times[i] + late + delay > m)
          .map(i => ({ staNm: nx.c.info[i].cta, arrT: iso(R.date, nx.c.times[i] + late + delay + (+p('turn') || 0)), isApp: '0', isSch: '0', isDly: '0', isFlt: '0', rt: FULL(R.line), destNm: '54th/Cermak' })));
      }
      return res({ ok: true, eta });
    }
    // ?live=replay&log=<JSON from the Worker's /admin/log ... &format=json>: plays recorded CTA answers back at the page's clock (?now=, ?speed=)
    let replay;
    async function replayAnswer() {
      if (!replay) replay = await getJSON(params.get('log')).catch(() => ({ rows: [] }));
      const at = iso(R.date, minOf(now())), row = [...(replay.rows || [])].reverse().find(r => r.at <= at);
      if (!row) return { ok: false, err: 'notrun' };
      if (row.status !== 200 || !row.body || typeof row.body !== 'object') return { ok: false, err: 'cta' };
      const c = row.body.ctatt || {}, eta = [].concat(c.eta || []);
      if ((c.errCd && c.errCd !== '0') || !eta.length) return { ok: false, err: 'notrun' };
      const made = eta.map(e => e.prdt).filter(Boolean).sort()[0] || c.tmst;   // age of CTA's oldest prediction in the answer, as the Worker does (time audit F4)
      return { ok: true, ageSec: Math.max(0, (minOf(now()) - clk(made)) * 60), eta };
    }
    function fetchSnap() {
      if (navigator.onLine === false) return Promise.resolve({ ok: false, err: 'net' });   // phone offline (also in mock/replay)
      if (params.get('live') === 'replay') return replayAnswer();
      if (params.get('live') === 'mock') return mock();
      if (!hasLive()) return Promise.resolve(null);
      return getJSON(S.cfg.liveEndpoint + '?trip=' + encodeURIComponent(R.id)).catch(() => ({ ok: false, err: 'net' }));
    }

    // one train does its trips in order, so this trip is over once (a) CTA's passings show the train reached its last stop (ranDone),
    // (b) this page saw it arrive, or (c) this same answer fits a later, unlinked trip on the same run that should have started and whose first stop the train has passed.
    // (Dec 5, 7:03 PM: the 5:50's train ran the 4:48's Loop -> Kimball route and looked "150 min late".)
    let inLater = false;
    function laterFits(s) {
      const lv = liveOf(R); if (!lv || inLater) return false;
      const chain = new Set(); for (const k of ['prevId', 'next']) { let r = R; while (r) { chain.add(r.id); r = r[k] && S.runs.find(x => x.id === r[k]); } }
      const t0 = T.times[T.order[0]], m = minOf(now()), keep = [R, T, fix, est]; let hit = false;
      // not before this trip's expected end + 5 min (expectedAt, as ended()) unless it was seen there (doneAt): Dec 10 Blue at Harlem 4:56,
      // CTA already listing the 4:56 back's stops, went "Completed" a minute before Forest Park; the train can't start the next one sooner
      const xe = expEnd(R); if (xe != null && m <= xe + 5 && doneAt(R) == null) return false;
      inLater = true;
      try { for (const x of S.runs) {
        const l = !chain.has(x.id) && x.date === R.date && liveOf(x); if (!l || l.run !== lv.run || l.date !== lv.date) continue;
        let c; try { c = plan(x).CT; } catch (e) { continue; }
        if (c.times[c.origin] <= t0 || c.times[c.origin] > m) continue;
        // started = the train has passed that trip's first stop (k > 0): CTA lists a later trip's first stops while the train is still
        // coming in on this one (Dec 8: Clark/Lake + Loop for the 3:08 while the 2:46 was still due at Clark/Lake)
        R = x; T = c; fix = null; est = null; const d = digest(s); if (d.fix && !d.fix.sch && d.fix.k > 0) { hit = true; break; }
      } } finally { [R, T, fix, est] = keep; inLater = false; }
      return hit;
    }

    // the same answer read for the same train's previous trip (any line): {delay, running, at} while that trip is live (or estimated
    // from the next trip's times), else null. Mock: ?prevlate=N = the previous trip runs N min late until it reaches its end.
    function prevRead(s) {
      const pv = prevOf(R); if (!pv) return null;
      if (params.get('live') === 'mock' && params.get('prevlate') != null) { const n = +params.get('prevlate'); return { delay: n, running: minOf(now()) < pv.end + n, at: now().getTime() }; }
      if (!s || !s.ok || +s.ageSec > GIVEUP) return null;
      let c; try { c = plan(pv.run).CT; } catch (e) { return null; }
      const keep = [R, T, fix, est]; let d;
      try { R = pv.run; T = c; fix = null; est = null; d = digest(s); } finally { [R, T, fix, est] = keep; }
      const dl = d.fix && !d.fix.sch ? d.fix.delay : d.why === 'est' ? d.delay : null;
      return dl != null && dl <= PREVMAX ? { delay: dl, running: true, at: now().getTime() - (+s.ageSec || 0) * 1000 } : null;   // hours late = a misfit, not that trip
    }

    // relay answer -> {fix} for this trip, or {why} it can't be used. Stops are sorted by time and matched to the trip in order;
    // anything past our last stop (CTA often lists the return trip) is dropped.
    // CTA sometimes leaves stops out (Dec 9: Pink Ashland 2 min, Morgan 4, Clinton 5, then Library 15; no Clark/Lake or Wabash stops).
    // e = a listed stop past our route, a = our last known stop {j, t}. If a later trip of the same train starts at our last stop and
    // reaches e, and CTA's times leave room to get there through our last stop, the train passes it: its time, spread on the timetable
    // between a and e. Else null = a real skip (Dec 5: Brown went Mart -> Wells in 3 min, no Clark/Lake).
    function thru(a, e) {
      const O = T.order, L = O.length - 1, lv = liveOf(R), P = j => T.times[O[j]]; if (!lv || !a || a.j > L) return null;
      let span = null, bt = 1e9;
      for (const x of S.runs) { const l = x !== R && x.date === R.date && liveOf(x); if (!l || l.run !== lv.run) continue;
        let c; try { c = plan(x).CT; } catch (_) { continue; } const st = c.times[c.order[0]];
        if (st < P(0) || st >= bt || c.info[c.order[0]].cta !== nameOf(O[L])) continue;
        const i = c.order.find(i => c.info[i].cta === e.staNm); if (i != null) { span = c.times[i] - st; bt = st; } }
      if (span == null) return null;
      if (a.j === L) return a.gap && a.t < e.t ? a.t : null;              // our own estimate there from an earlier answer: keep it
      const ours = P(L) - P(a.j), all = e.t - a.t; if (all < ours + span / 2) return null;   // no time to go through our last stop
      // time beyond the timetable goes first to the train standing at our last stop to turn (Pink Clark/Lake 5 min): that wait
      // comes after it gets there; the rest is spread on the timetable
      const inf = T.info[O[L]], turn = Math.min(Math.max(all - ours - span, 0), turnAt(inf.line, inf.name));
      return a.t + (all - turn) * ours / Math.max(ours + span, .1);
    }
    // an answer is this trip's only if no other trip of the same train today fits it far better by time (time audit F2/F3, Dec 9: the 4:53
    // page opened at 2:55 followed the 3:06 "109 min early"; at 4:47 the finished 3:06 came back "100 min late" on the 4:53's train).
    // Same stops both ways (Pink) are told apart by order in digest(); this ties the answer to the trip by time.
    // one odd answer (Phase 2.5): CTA sometimes sends a single answer unlike the ones around it. Seen in the logs: a list cut short
    // (Dec 8 3:30 PM Pink: 19, 7, 18 entries) and a doubled list (Dec 10 4:00 PM Blue: 19, 38, 19; digest1 drops the copies).
    // A live fix whose delay jumps SPIKE+ min, or whose list is under half or over twice the last one's (8+ entries apart), is held until
    // the next, different answer agrees with it (delay within 3 min, list within 3 entries), or nothing newer comes for 2 min; until then the last good fix stays.
    // st = {d, n, t, p} per trip (trip page: spk; page 1: S.spk1[id]).
    const SPIKE = 8;
    function steady(st, f) {
      const made = f.recv - f.ageSec * 1000, key = Math.round(made / 1000), n = f.n || 0;
      const j0 = f.eta[0].j, ok = () => { st.d = f.delay; st.n = n || st.n; st.e = f.eta[f.eta.length - 1].j; st.p = null; st.t = made; return true; };   // made 5+ min after the last one used (CTA was quiet): nothing to compare
      const odd = Math.abs(f.delay - st.d) >= SPIKE || (st.n && n && Math.abs(n - st.n) >= 8 && Math.abs(f.delay - st.d) >= 4 && (2 * n <= st.n || n >= 2 * st.n));   // Dec 18: size alone isn't odd (Red Dec 17 near Wilson: 23, 5 ... 1, 11, 22 entries, all in step)
      // Dec 19 (Red, Wilson 1:04 PM): CTA cut its list to the stops up to Wilson (5 ... 1), the train stood there 4 min, then the full list came back
      // 7 min later than the last one: held 2 min as odd ("Last seen near Wilson" with a fresh answer in hand). A list that goes on where the cut one ended is not odd.
      const back = st.n <= 5 && n > st.n && st.e < T.order.length - 1 && j0 >= st.e && j0 <= st.e + 1;
      if (st.d == null || !odd || back || made - st.t > 300000) return ok();
      if (st.p && st.p.key !== key && Math.abs(f.delay - st.p.d) <= 3 && Math.abs(n - st.p.n) <= 3) return ok();
      if (st.p && st.p.key === key && f.recv - st.p.at >= 120000) return ok();   // nothing newer for 2 min: it is CTA's word now
      if (!st.p || st.p.key !== key) st.p = { d: f.delay, n, key, at: f.recv };
      return false;
    }
    // Dec 18 (Red Dec 17, 3:21 PM): CTA's list went Thorndale, Wilson: the four stops between (rebuilt stations) left out, so once Thorndale was
    // passed "next stop" jumped to Wilson, four stops turned grey, then CTA listed them again and it went backward. A stop CTA leaves out is
    // still ahead until CTA lists a position past it, logs it, or its time at the holiday train's pace from the last known stop has gone by.
    // Also: next stop doesn't step back when CTA wavers, and the fix gets late = minutes behind the usual pace (lateMin).
    // q = ranSeq(): CTA's passings, for a page opened inside such a stretch. Called once per used answer, by both pages (memory: holdOf).
    function settle(run, f, q) {
      const z = holdOf(run.id), O = T.order, sk = j => T.info[O[j]].sk, made = f.recv - f.ageSec * 1000, am = minOf(new Date(made)), key = Math.round(made / 1000), old = f.ageSec > STALE, m = old ? am + STALE / 60 : minOf(now()), e0 = f.eta[0], k0 = e0.j;   // old: CTA went quiet, its last-seen stop stays put
      f.late = lateMin(run, k0, e0.t - T.times[O[k0]]); f.a = { j: k0, t: e0.t };
      if (z.key !== key) {
        if (z.last && k0 > z.last.j) z.a = { j: z.last.j, t: Math.min(Math.max(z.last.t, z.last.at), Math.max(am, z.last.at)) };   // the stop it was coming to: passed
        else if (!z.last && q && q.all.length) { const [j, d] = q.all[q.all.length - 1], t = T.times[O[j]] + d; if (k0 - j > 3 && m - t < 10) { z.a = { j, t }; for (let i = j + 1; i < k0; i++) if (!sk(i)) z.hole[i] = z.ever[i] = 1; } }
        for (let n = 1; n < f.eta.length; n++) if (!f.eta[n].gap) for (let j = f.eta[n - 1].j + 1; j < f.eta[n].j; j++) if (!sk(j)) z.hole[j] = z.ever[j] = 1;
        f.eta.forEach(e => { delete z.hole[e.j]; });
        z.last = { j: k0, t: e0.t, at: am }; z.key = key;
      }
      const a = z.a, put = (j, t) => ({ staNm: nameOf(O[j]), j, t, est: true });
      f.lo = k0 - 1; if (a) for (let j = a.j + 1; j < k0; j++) if (z.ever[j]) { f.lo = Math.min(f.lo, j); break; }
      // due there now = past the ones left out; 1 min of grace on our own times, so a stop isn't given up a moment before CTA lists it again
      if (a && a.j < k0 - 1 && !f.app && e0.t - am > 1) { const add = []; for (let j = a.j + 1; j < k0; j++) { const t = paceAt(run, a, j); if (z.hole[j] && t + 1 > m) add.push(put(j, t)); } f.eta = add.concat(f.eta); }
      // CTA steps back one stop it had just passed: hold. Never over a stop it had left out, and never because of our own estimate: a stop CTA
      // lists as ahead is ahead (saying "passed" there would make someone miss the train)
      if (k0 === z.cta - 1 && !z.ever[k0]) { const h = z.cta, r = f.eta.filter(e => e.j >= h); f.eta = r.length && r[0].j === h ? r : [put(h, paceAt(run, e0, h)), ...r]; } else z.cta = k0;
      f.k = f.eta[0].j; if (f.eta[0].est) f.app = f.dly = false;
      return f;
    }
    let inFit = false;
    function digest(s) {
      // how badly a delay fits: trains run very late, hardly ever early, so early counts 3 times (a train 60 min late is not 29 min early
      // for the trip an hour later: carry-over test, Dec 8)
      // our trip's delay is judged against its expected time (timetable + the holiday train's usual delay at that stop, expectedAt): Dec 10
      // Blue, 25 min late on the regular minutes at Harlem 4:56 is ~5 behind its usual pace; it fit the 4:56 back better and went "Completed"
      // early. The other trips keep their timetable delay (adjusting them too broke the Dec 8/9 Pink standing and early-open cases)
      const xd = (run, f) => { const x = extraOf(run); return f.delay - ((x && x[f.k]) || 0); };
      const r = digest1(s), cost = d => d < 0 ? -3 * d : d, dl = r.fix ? cost(xd(R, r.fix)) : null;
      if (dl == null || dl <= FITMIN || inFit) return r;
      const lv = liveOf(R); if (!lv) return r;
      const keep = [R, T, fix, est], t0 = T.times[T.order[0]]; let better = null;
      inFit = true;
      try { for (const x of S.runs) {
        const l = x !== R && x.date === R.date && liveOf(x); if (!l || l.run !== lv.run || l.date !== lv.date) continue;
        let c; try { c = plan(x).CT; } catch (e) { continue; }
        R = x; T = c; fix = null; est = null; const d = digest1(s);
        if (d.fix && cost(d.fix.delay) + FITBY < dl && (!better || cost(d.fix.delay) < better.d)) better = { d: cost(d.fix.delay), later: c.times[c.order[0]] > t0 };
      } } finally { [R, T, fix, est] = keep; inFit = false; }
      return !better ? r : better.later ? { why: 'later' } : { why: 'other' };   // a later trip's train: this one is over; an earlier one's: ours hasn't come
    }
    function digest1(s) {
      if (!s || !s.ok || !s.eta || !s.eta.length) return { why: (s && s.err) || 'none' };
      // CTA shows the train somewhere else: if that fits a later trip on the same run that should have started, this one is over
      const off = () => laterFits(s) ? { why: 'later' } : { why: 'line' };
      // CTA's follow feed names lines in full ("Brown Line"); short codes ("Brn") also accepted
      const code = rt => { const x = String(rt || '').toLowerCase(), k = Object.keys(RT).find(k => x === RT[k].toLowerCase() || x.startsWith(k + ' ')); return k ? RT[k] : rt; };
      // CTA's fault flag (isFlt): entries without it win; when every entry has it, keep the position anyway and say CTA reports a problem
      // (Phase 2.2, Dec 11: the page used to drop everything and wait while the train was moving)
      // the same stop and time twice is one entry (Dec 10 4:00 PM: every entry sent twice, 38 for 19)
      const ok1 = s.eta.filter(e => e.isFlt !== '1'), flt = !ok1.length, dup = new Set();
      const good = (flt ? s.eta : ok1).filter(e => { const k = e.staNm + '|' + e.arrT; if (dup.has(k)) return false; dup.add(k); return true; }).map(e => Object.assign({}, e, { rt: code(e.rt) }));
      const lines = legsOf(R).map(l => RT[l.line]), nx = R.next && S.runs.find(r => r.id === R.next);
      const rts = [...new Set(good.map(e => e.rt).filter(Boolean))], pv = R.prevId && S.runs.find(r => r.id === R.prevId);
      const O = T.order, idx = {}; O.forEach((i, j) => { if (!T.info[i].sk) (idx[nameOf(i)] = idx[nameOf(i)] || []).push(j); });
      // a stop this trip passes without stopping (Purple express) is never matched, never the next stop; CTA listing one is ignored, not read as off route
      const skN = new Set(O.filter(i => T.info[i].sk).map(nameOf).filter(n => !idx[n]));
      // CTA may label the train with a linked trip's line (relabels late, or an Orange train runs the Brown route): accept that
      // label once the soonest stop is on our route and our first stop isn't still ahead of it; past our route = handed off
      const own = !rts.length || rts.some(r => lines.includes(r)), chain = [pv, nx].filter(Boolean).map(r => RT[r.line]);
      if (!own && !rts.some(r => chain.includes(r))) return off();
      // same run, so a linked trip's label is the same train (CTA mixes them: tonight Brown stops came as "Orange Line", Loop stops as "Brown Line")
      const use = (own ? good.filter(e => !e.rt || lines.includes(e.rt) || chain.includes(e.rt)) : good).filter(e => !skN.has(e.staNm)).map(e => Object.assign({}, e, { t: clk(e.arrT) })).sort((a, b) => a.t - b.t);
      if (!use.length) return { why: 'stop' };   // only skipped stops listed: as if none of ours matched
      if (!own) { const o = use.findIndex(e => e.staNm === nameOf(O[0]));
        if (!idx[use[0].staNm] || o > 0) {
          if (!(nx && rts.includes(RT[nx.line]) && o < 0)) return off();
          // only the next trip's stops listed (CTA does this while the train is still on our route): estimate our delay
          // from its soonest one; hand off only once our last stop is passed (by that estimate, or after being live)
          let d = null; try { const c = plan(nx).CT, i = c.order.find(i => c.info[i].cta === use[0].staNm); if (i != null) d = Math.round(use[0].t - c.times[i]); } catch (e) { /* no estimate */ }
          if (laterFits(s)) return { why: 'later' };
          return !fix && T.times[O[O.length - 1]] + (d || 0) > minOf(now()) ? { why: 'est', delay: d || 0 } : { why: 'handoff' };
        } }
      // live near our end and the soonest stop is off our route: the train has left it (it may skip our last stop: tonight's 5:50 went Mart -> Wells, not Clark/Lake)
      // ...unless that stop is on the same train's next trip from our last stop and CTA just left our last stop out (Dec 9 Pink): still
      // due there by the timetable between our last known time and that stop = next stop; already past it = completed there
      if (fix && fix.k >= O.length - 3 && !idx[use[0].staNm]) {
        const L = O.length - 1, tL = thru(fix.eta[0], use[0]); if (tL == null) return { why: 'handoff' };
        if (tL <= minOf(now()) - (+s.ageSec || 0) / 60) return { why: 'handoff', thru: true };
        return { fix: { k: L, eta: [Object.assign({}, use[0], { staNm: nameOf(O[L]), t: tL, j: L, isApp: '0', gap: true })], delay: Math.round(tL - T.times[O[L]]), sch: false, skip: false,
          app: false, dly: false, flt, n: good.length, ageSec: +s.ageSec || 0, recv: now().getTime() } };
      }
      // once the list leaves our route, the rest is the train's next trip (other lines reuse names: Brown and Orange both have Western, Kedzie)
      const f1 = use.findIndex(e => idx[e.staNm]), cut = f1 < 0 ? -1 : use.findIndex((e, k) => k > f1 && !idx[e.staNm]);
      // ...but leaving it 3+ stops before our end means the train is going elsewhere (tonight it touched the Loop, then turned back to Kimball, not Midway)
      if (cut > 0 && Math.max(...idx[use[cut - 1].staNm]) < O.length - 3) return off();
      const offE = cut > 0 ? use[cut] : null; if (cut > 0) use.length = cut;
      // not locked on yet and our stops come up in reverse order: the train is still heading toward our first stop
      const on = use.filter(e => idx[e.staNm]);
      // ...unless CTA's list goes on past our first stop along our route: those are CTA's own times for this trip before it starts
      // (Dec 9 Pink: the late 4:53, still coming in, listed Clark/Lake 5:25, Washington/Wabash 5:28, Library 5:31 = the 5:15's stops)
      // (also while our fix is only CTA's not-left-yet times: the next answer can still list the incoming train's earlier passes first; Dec 9
      // 3:33 opened at 3:21 went LIVE at 18th 3:22 = the 3:06 coming in, minutes stuck at "1 min", time audit F1)
      const pre = !fix || fix.sch;
      if (pre && on.length > 1 && Math.min(...idx[on[0].staNm]) > Math.max(...idx[on[1].staNm])) {
        const o0 = use.findIndex(e => e.staNm === nameOf(O[0])), nx2 = o0 < 0 ? [] : use.slice(o0 + 1, o0 + 3).map(e => (idx[e.staNm] || [])[0]);
        if (!(o0 > 0 && nx2.length === 2 && nx2[0] === 1 && nx2[1] === 2)) return off();
        use.splice(0, o0); use.forEach(e => { e.isSch = '1'; }); }
      // names can repeat on a trip (Blue has two "Western"): take the first occurrence after the last matched stop
      const kept = [], from = fix && !fix.sch ? (fix.lo ?? fix.k - 1) - 1 : -1;
      for (const e of use) {
        const after = kept.length ? kept[kept.length - 1].j : from, j = (idx[e.staNm] || []).find(x => x > after);
        if (j == null) continue;
        kept.push(Object.assign(e, { j })); if (j === O.length - 1) break;
      }
      if (!kept.length) return { why: 'stop' };
      // standing at our first stop (Dec 9 Pink at 54th/Cermak): before it moves CTA lists from our second stop on, every stop "delayed".
      // The train hasn't left: read it as CTA's not-left-yet estimate (like isSch), so it waits at our first stop instead of going LIVE
      const dly0 = pre && kept[0].j === 1 && kept[0].isDly === '1'; if (dly0) kept.forEach(e => { e.isSch = '1'; });
      // not live yet and CTA's times say the train reaches our first stop later (e.g. still on the previous trip's route): wait
      if (pre && !dly0 && kept[0].j > 0 && kept[0].t - (T.times[O[kept[0].j]] - T.times[O[0]]) > minOf(now()) + 5) return { why: 'early' };
      if (fix && !fix.sch && kept[0].j < Math.min(fix.lo ?? fix.k, fix.k - 1)) return { why: 'stop' };            // would jump back 2+ stops: ignore this answer
      // CTA left our last stops out but lists a later one on the same train's next trip from our last stop: it passes through, not a skip
      const tL = offE && kept[kept.length - 1].j < O.length - 1 ? thru(kept[kept.length - 1], offE) : null;
      if (tL != null) kept.push(Object.assign({}, offE, { staNm: nameOf(O[O.length - 1]), t: tL, j: O.length - 1, isApp: '0', gap: true }));
      const lk = kept[kept.length - 1], dl = Math.round(lk.t - T.times[O[lk.j]]);
      if (laterFits(s)) return { why: 'later' };
      // CTA's path leaves our route before our last stop (never listed): the train will skip it
      return { fix: { k: kept[0].j, eta: kept, delay: dl, sch: kept.every(e => e.isSch === '1'), skip: cut > 0 && lk.j < O.length - 1,
        app: kept[0].isApp === '1', dly: kept[0].isDly === '1', flt, n: good.length, ageSec: +s.ageSec || 0, recv: now().getTime() } };
    }

    // expected minutes at every stop of the trip from a fix: CTA times where given, planned + delay elsewhere, never going backwards
    function timeline(f) {
      const O = T.order, P = j => T.times[O[j]], tl = O.map((_, j) => P(j) + f.delay);
      f.eta.forEach(e => { tl[e.j] = e.t; });
      // stops CTA left out between two it listed: spread that gap on the timetable (Dec 9: Clinton 5 min, then Library 15)
      for (let n = 1; n < f.eta.length; n++) { const p = f.eta[n - 1], q = f.eta[n], sp = P(q.j) - P(p.j);
        for (let j = p.j + 1; j < q.j; j++) tl[j] = p.t + (q.t - p.t) * (sp > 0 ? (P(j) - P(p.j)) / sp : (j - p.j) / (q.j - p.j)); }
      for (let j = f.k - 1; j >= 0; j--) tl[j] = tl[f.k] - (P(f.k) - P(j));
      for (let j = 1; j < tl.length; j++) tl[j] = Math.max(tl[j], tl[j - 1]);
      return tl;
    }
    const place = (tl, m) => { const L = tl.length - 1; if (m <= tl[0]) return [0, 0]; if (m >= tl[L]) return [L - 1, 1];
      const j = tl.findIndex((x, n) => n < L && m >= x && m < tl[n + 1]); return j < 0 ? [L - 1, 1] : [j, (m - tl[j]) / Math.max(tl[j + 1] - tl[j], .1)]; };

    // how long to wait for the train after its timetable start: with a previous trip on the same run, 15 min + its delay (carried over as a
    // minimum); without one, 25 min, or 3 h while CTA says it's not in service / still elsewhere
    const waitFor = () => prevOf(R) ? WAITPREV + Math.max(prev ? prev.exp : 0, carryExp(R)) : ['notrun', 'early', 'line'].includes(lastWhy) ? WAITLONG : WAITMAX;
    function view() {
      const m = minOf(now()), today = R.date === chiYmd(now()), O = T.order, L = O.length - 1, P0 = T.times[O[0]];
      if (!today) return { seg: null, today };
      const age = fix ? fix.ageSec + (now().getTime() - fix.recv) / 1000 : 1e9;
      let seg, prog, kind;
      const tl = fix && !fix.sch ? timeline(fix) : null;
      if (arrived || (tl && everLive && m >= tl[L] && pe && pe.n >= 2)) { kind = 'arrived';   /* CTA's prediction alone: 2 fresh answers (Dec 11) */ const j = overJ(); if (j != null && j >= 0) { seg = Math.min(j, L - 1); prog = j < L ? 0 : 1; } else { seg = L - 1; prog = 1; } }
      else if (tl && age < GIVEUP) {
        kind = age > STALE ? 'stale' : 'live';   // CTA often goes exactly 90 s between updates (Dec 4-6 data); 180 s rides out one late answer (no LIVE/LAST SEEN flicker), the same limit as page 1 (H3)
        // live, and stale too (Dec 17, Z: the bulb stays lit where CTA last put it, plan 9.1): on the way to the stop CTA gave, never past it on a guess
        seg = Math.max(fix.k - 1, 0); prog = fix.k === 0 ? 0 : Math.min(Math.max((m - tl[seg]) / Math.max(tl[fix.k] - tl[seg], .1), 0), .95);
        if (seg < lastSeg && lastSeg - seg < 2) { seg = lastSeg; prog = lastProg; } else if (seg === lastSeg && prog < lastProg) prog = lastProg;   // never backward: hold it
      } else if (hasLive() && !everLive && est == null && (m >= P0 || (fix && fix.sch && m >= P0 - 15)) && (m < P0 + waitFor() + (fix && fix.sch ? Math.max(fix.delay, 0) : 0) || (prev && prev.running))) {   // the previous trip still running: never give up
        kind = 'wait'; seg = 0; prog = 0;                                   // should have left; hold at the first stop until live data comes
      } else if (everLive && fix && !fix.sch && !pass) { kind = 'plan'; seg = Math.max(fix.k - 1, 0); prog = fix.k === 0 ? 0 : .95; }   // quiet 15+ min (Dec 17, Z): held at the last-seen spot
      else if (pass) { kind = 'plan'; seg = Math.min(pass.j, L - 1); prog = 0; }   // opened in a gap: the bulb where CTA logged it last, not moved on by the timetable (Dec 18)
      else { kind = 'plan'; [seg, prog] = place(O.map(i => T.times[i] + (est ?? lastDelay ?? 0)), m); }
      lastSeg = seg; lastProg = prog || 0;
      return { seg, prog, kind, age, today, late: fix && !fix.sch && kind !== 'plan' ? fix.late || 0 : lateMin(R, pass ? pass.j : L, (est ?? lastDelay) || 0), delay: kind === 'plan' ? (est ?? lastDelay) || 0 : fix ? fix.delay : 0 };
    }

    // scroll the window (not the clipped map part) so the train sits mid-screen
    function toTrain(smooth) { if (!S.tr || !$('#train')) return; const top = S.tr.tile.getBoundingClientRect().top + S.tr.y;
      scrollTo({ top: scrollY + top - innerHeight * .45, behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' }); }
    const ctaSmall = () => { const u = ctaUrl(R); return u ? `<small><a href="${esc(u)}" target="_blank" rel="noopener">${esc(S.str.ctaCheck)}</a></small>` : ''; };
    // minutes to stop j from the train's position (smoothed CTA times in mt); loud = "in about 3 min"
    let mt = null, shaky = false, held = {}, still = null, pastT = {};   // pastT: passed time once shown with no logged passing (G5: it doesn't move)
    const LOST = 300;   // s without word: map minutes go, CTA link shows (stale starts at STALE)
    const minTxt = (j, loud, chip) => { const n = Math.round(mt[j] - minOf(now())); if (n < 1) return '';   // under a minute: no "Arriving" (Dec 9 feedback), the stop name alone; the bulb shows it's there
      return shaky ? (loud ? S.str.inRange : S.str.minRange).replace('{a}', n).replace('{b}', n + 3) : (loud ? S.str.inAbout : S.str.minN).replace('{n}', n); };
    // standing still at a stop mid-route (CTA says due there, answer after answer, for 2+ min): "Train is stopped at Belmont"; minutes may rise then
    const stoppedLong = () => !!(still && fix && still.k === fix.k && minOf(now()) - still.since >= 2);
    const stoppedNow = () => stoppedLong() && fix.k > 0 && fix.k < T.order.length - 1;
    const ago = s => s < 60 ? `${Math.max(1, Math.round(s / 10) * 10)} s` : `${Math.round(s / 60)} min`;
    const seenAs = mode => Track.one('live_seen', { e: 'live_seen', mode, reason: rej }, mode);   // each state once per page view
    function paint() {
      if (S.page !== 2) return stop();
      const V = view(), s = S.str, O = T.order;
      if (V.kind === 'arrived' && !(S.done && S.done[R.id])) (S.done = S.done || {})[R.id] = overJ() == null ? 1 : { e: overJ() };   // remembered while the page is open: it can't go live again
      const note = $('#lnote'); if (note) note.hidden = V.today;   // the banner explains on trip day
      if ((V.kind === 'live' || V.kind === 'stale') && fix) (S.late = S.late || {})[R.id] = fix.delay;   // the same train's next trip uses it
      // one time per stop everywhere (map, stop list, banner): CTA's live time solid, the timetable struck through beside it, small and faint (late 2+ min;
      // less = on time, timetable only); passed stops: one muted time (CTA's passing for this trip, else the timetable);
      // "~" hatched only for our own estimate with no live data (from the next trip's predictions, or the same train's previous trip running late)
      const mNow = minOf(now()), L = O.length - 1, jx = {}; O.forEach((i, j) => { jx[i] = j; });
      // Phase 2.1 (Dec 11): seen live, then no word for 5+ min (or past GIVEUP) = the signal is lost: "Lost the signal 4:27 pm, near X",
      // CTA's last times stay on the map; the train icon stays lit where CTA last put it (Dec 17, Z), gone once "Probably finished". madeM: when CTA made that last answer.
      const lostAny = !!(everLive && fix && !fix.sch && (V.kind === 'plan' || (V.kind === 'stale' && V.age > LOST))), lostSig = lostAny && !net;
      const madeM = lostAny ? minOf(new Date(fix.recv - fix.ageSec * 1000)) : null, tlL = lostAny ? timeline(fix) : null, endGone = lostAny && V.kind === 'plan' && tlL[L] < mNow;
      // Dec 17 (Z): no "Lost the signal" / "no signal". From 3 min quiet (STALE_S) on: "Last seen near X 4 min ago · likely moving on", X = the
      // stop CTA last gave (never moved on a guess, plan 9.1; the map keeps CTA's last times). "Probably finished" only once CTA's last times
      // are all gone by and the trip's expected end at the holiday train's usual pace (expEnd) + 15 min has passed with no word; never
      // Arrived/Passed from the clock
      const seenNx = fix && !fix.sch ? (j => j < 0 ? fix.k : j)(O.findIndex((i, j) => j >= fix.k && !T.info[i].sk)) : null;
      const probOver = endGone && mNow > (lateEnd(R, fix.a) ?? tlL[L]) + 15;
      // decision B (Dec 11): while live, the stops CTA lists show CTA's time; stops it doesn't list yet carry our estimate, lighter (.gs)
      const listed = fix && !fix.sch && (V.kind === 'live' || V.kind === 'stale' || lostAny) ? new Set(fix.eta.filter(e => !e.est).map(e => e.j)) : null;
      let lv = null, gs = null, gone = -1;
      if ((V.kind === 'live' || V.kind === 'stale') && fix && !fix.sch) { lv = timeline(fix); gone = fix.k - 1;
        // a stop CTA dropped from its list before its time, with no logged passing, isn't passed yet (G3, Dec 5 2:07: Loop stops "passed" at 2:12-2:16, then back to "3 min")
        while (gone >= 0 && seen[gone] == null && lv[gone] > mNow + .5) gone--; }
      else if (V.kind === 'wait' && fix && fix.sch) lv = timeline(fix);   // CTA's own not-left-yet times
      else if (lostAny && V.kind === 'plan') { lv = timeline(fix); gone = fix.k - 1; while (gone >= 0 && seen[gone] == null && lv[gone] > mNow + .5) gone--; }   // signal lost (2.1): CTA's last times stay, "as of" in the bar
      else if (V.kind === 'arrived') { const oj = overJ(); gone = oj == null ? L : oj; }
      else if (V.kind === 'plan' && pass) gone = pass.j;
      // CTA quiet (Dec 18): the stops it didn't list follow the holiday train's pace from its last word, as "Estimated at" and the stop card do
      // (the regular minutes said Argyle 5:50 while the bar said "estimated at Argyle" at 5:52); its own listed times stay
      if (lv && listed && fix.a && V.kind !== 'live' && V.age > STALE && hasHol(R)) lv = lv.map((t, j) => j > fix.a.j && !listed.has(j) ? Math.max(t, T.times[O[j]], paceAt(R, fix.a, j)) : t);
      // gs (our own estimate, "~" hatched) is gone (Phase 1.5, trust rule): with no live data the map keeps the timetable
      const dim = V.kind === 'stale' || (V.kind === 'live' && V.age > OLD);
      const cell = (j, t0, b0, full, behind) => {   // [state, html] for stop j: b0 = its timetable html; behind: recedes like passed
        const tt = x => { const f = fmt(Math.round(x)); return full ? f.t + ' ' + f.ap : f.t; };
        // passed (and stops behind the train): greyed out, no time (Phase 1.3, Dec 11); "passed" for screen readers
        if (behind || j <= gone) return ['past', `<i class="sr">${esc(S.str.stopPassed || 'passed')}</i>`];
        // live and fresh: CTA's time for every upcoming stop, the same one the map counts down to (time audit F5: the list kept the
        // timetable while CTA listed the stop, Kostner 3:09 vs CTA 3:06); 3+ min off the timetable either way: timetable struck beside it
        const fr = V.kind === 'live' && lv ? (mt && mt[j] != null ? mt[j] : lv[j]) : null;
        // struck only when it is news (Dec 18): 3+ min early, or late against the holiday train's usual pace (lateMin); lines with no holiday minutes: 3+ min either way
        const off = x => { const n = Math.round(x) - Math.round(t0); return hasHol(R) ? n < -LATE || lateMin(R, j, n) > 0 : Math.abs(n) > LATE; };
        if (fr != null) return ['live', off(fr) ? `<s>${b0}</s><i class="lv">${tt(fr)}</i>` : `<i class="lv">${tt(fr)}</i>`];
        if (lv && Math.round(lv[j]) - Math.round(t0) > LATE) return ['live', off(lv[j]) ? `<s>${b0}</s><i class="lv">${tt(lv[j])}</i>` : `<i class="lv">${tt(lv[j])}</i>`];
        return ['plan', b0]; };
      // map minutes (Dec 9): while CTA follows the train, every upcoming stop shows minutes from its position ("3 min", a range when shaky),
      // the next stop dark; smoothed so they only count down while it moves. Lost (5+ min without word) or no live data: timetable clock times.
      const lost = V.kind === 'stale' && V.age > LOST;
      mt = null; if (lv && gone >= -1 && (V.kind === 'live' || V.kind === 'stale')) { const still2 = stoppedLong(); mt = lv.map((t, j) => { const h = held[j]; if (h != null && t > h && t - h <= 1 && h > mNow && !still2) return h; held[j] = t; return t; });
        for (let j = fix.k + 1; j < mt.length; j++) mt[j] = Math.max(mt[j], mt[j - 1]); }   // a held time already gone, or CTA 1+ min later: take CTA's (F1: "1 min" for 40 min)
      shaky = V.age > OLD || !!(fix && fix.dly);
      // the next stop: CTA's, stale too (Dec 18: it moved on by CTA's old times and came back when CTA did; nothing counts as passed on a guess)
      const nxj = mt ? fix.k : -1;
      let moved = false;
      document.querySelectorAll('.chip[data-plan]').forEach(c => { const i = +c.dataset.i, t = T.times[i], el = c.querySelector('b'); if (t == null || !el || jx[i] == null) return;
        if (c._b0 == null) c._b0 = el.innerHTML;
        const j = jx[i], mins = mt && !lost && (j >= nxj || (j > gone && mt[j] > mNow + .5)), nx = mins && j === nxj;
        let [st, h, ge] = mins ? ['live', esc(minTxt(j, false, true) || (j === nxj ? '' : S.str.minN.replace('{n}', 1)))] : cell(j, t, c._b0, false, mt && !lost && j < nxj && j > gone);
        if (!mins && (st === 'live' || st === 'est')) { const x = st === 'live' ? lv[j] : t + gs, n = Math.round(x - mNow);   // predicted clock time -> minutes, same short label
          const f = fmt(Math.round(x)); h = lostAny ? `<i class="lv">${esc(f.t)}</i>`   // signal lost (2.1): CTA's last clock times "as of", no countdown from old data
            : n < 1 ? '' : `<i class="lv">${esc(n <= 60 ? S.str.minN.replace('{n}', n) : (st === 'est' ? '~' : '') + f.t)}</i>`; }   // one short label: minutes within the hour, else one clock time
        else if (mins) h = h ? `<i class="lv">${h}</i>` : '';
        const gsC = !!(listed && (mins || st === 'live') && !listed.has(j)), key = st + h + dim + nx + gsC; if (c._v === key) return;
        c._v = key; c.dataset.st = mins || st === 'live' || st === 'est' ? 'min' : st; c.classList.toggle('nx', !!nx); c.classList.toggle('est', st === 'est' || !!ge); c.classList.toggle('gs', gsC); c.classList.toggle('old', false); el.innerHTML = h; moved = true; });
      if (moved) syncPs();
      document.querySelectorAll('.stops li[data-i]').forEach(li => { const i = +li.dataset.i, t = T.times[i], el = li.querySelector('b'); if (t == null || !el || jx[i] == null || li.classList.contains('sk')) return;
        if (li._b0 == null) li._b0 = el.innerHTML;
        li.classList.toggle('nx', !!(mt && !lost && jx[i] === nxj));   // desktop list: the next stop's time on the dark tile (as on the map)
        if (li.classList.contains('nx') && !li._nx) { li._nx = 1; const b = li.closest('.dk .stops'); if (b && !b._u) b.scrollTo({ top: li.offsetTop - b.clientHeight / 3 }); }   // the list follows the train until the user scrolls it
        const [st, h, ge] = cell(jx[i], t, li._b0, true), gsL = !!(listed && st === 'live' && !listed.has(jx[i])), key = st + h + gsL; if (li._v === key) return;
        li._v = key; li.dataset.st = st; li.classList.toggle('est', st === 'est' || !!ge); li.classList.toggle('gs', gsL); el.innerHTML = h; });
      if (moved) fitChips();
      if (V.today) {  // header departure (trip day; past trips: page2 from passings): CTA's passing at the first stop, else CTA's times (live, or not left yet), else our estimate
        const t0 = T.times[O[0]], ed = est ?? (V.kind === 'arrived' ? lastDelay : null);
        if (seen[0] != null) hdrDep(t0, seen[0], false, true);
        else if (fix && !fix.sch && everLive) hdrDep(t0, timeline(fix)[0], false, true);
        else if (V.kind === 'wait' && fix && fix.sch) hdrDep(t0, fix.eta[0].t - (T.times[O[fix.k]] - t0));
        else hdrDep(t0, null); }
      let tr = $('#train'), bar = $('#tbar');
      if (V.seg == null || !S.pos) { tr && tr.remove(); bar && !bar.dataset.static && bar.remove(); return; }
      const a = S.pos[O[V.seg]], b = S.pos[O[Math.min(V.seg + 1, O.length - 1)]];
      if (!a || !b) return;
      let t = a.t, x, y;
      if (a.t === b.t) { x = a.x + (b.x - a.x) * V.prog; y = a.y + (b.y - a.y) * V.prog; }
      else if (V.prog < .5) { x = a.x; y = a.y; } else { t = b.t; x = b.x; y = b.y; }
      const tile = $(`.tile[data-t="${t}"]`);
      // Phase 2.1 (Dec 11): the bulb only where CTA put the train (live, last seen, CTA's passings or times, arrived); none from the
      // timetable (before it leaves, waiting, not tracked) and none once the signal is lost (the hollow "guess" bulb is gone)
      const showTr = V.kind !== 'wait' && !(V.kind === 'plan' && !pass && est == null && !lostAny) && !(lostSig && probOver);   // Dec 17 (Z): kept, lit, at the last-seen spot while CTA is quiet
      const sw = kindWas && kindWas !== V.kind; kindWas = V.kind;
      modeWas = lostSig && !probOver ? 'lost' : V.kind === 'live' && fix && fix.flt ? 'fault' : { live: 'live', stale: 'last_seen', arrived: 'live' }[V.kind] || 'timetable';
      if (V.today && (modeWas === 'lost' || modeWas === 'fault') && !document.hidden) seenAs(modeWas);   // a signal lost or a CTA fault while the page is open counts too, not only at 30 s
      if (!showTr) { tr && tr.remove(); S.tr = null; }
      else {
        if (!tr) { tr = document.createElement('div'); tr.id = 'train'; tr.innerHTML = TRAIN; }
        tr.className = (sw ? 'glide' : '') + (V.kind === 'live' || everLive ? '' : ' guess');   // Dec 9 feedback: once seen live the bulb stays lit (stale, paused too); the bar says what's wrong
        if (tr.parentNode !== tile) { tr.classList.add('jump'); tile.appendChild(tr); tr.offsetWidth; }   // first placement / new map part: no slide
        tr.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
        S.tr = { tile, y };
        requestAnimationFrame(() => tr.classList.remove('jump')); }
      // the loud line (Dec 9): one plain status, label · station · one tile. Live: minutes from the train's position ("in about 3 min", a range
      // when the data is shaky, "Arriving" under 1 min); no late line, no app words (the stub word stays for screen readers only).
      if (!bar) { bar = document.createElement('div'); bar.id = 'tbar'; { const e = expEnd(R); if (e != null) bar.dataset.exp = hhmm(e); }   // expected end (expectedAt), for tests/tools only
        bar.innerHTML = `<span class="l2" aria-hidden="true"></span><span class="lk"></span><span class="stub sr"></span><span class="tx"></span><button type="button" class="go" aria-label="${esc(s.showTrain || 'Show train')}">›</button><span class="sr" role="status"></span>`;
        bar.onpointerdown = e => { if (paused && !e.target.closest('a,button')) { wokeBar = Date.now(); Track.send({ e: 'banner_tap', mode: 'paused' }); } };   // counted here: waking redraws the bar, so its click can land elsewhere
        bar.onclick = e => { if (e.target.closest('a,button')) return; if (Date.now() - wokeBar > 1000) Track.send({ e: 'banner_tap', mode: modeWas }); toTrain(true); }; ($('#dock') || document.body).appendChild(bar); }
      bar.querySelector('.go').hidden = !showTr;   // "Show train" only when there is one
      const p2el = $('.p2'); if (p2el) p2el.classList.toggle('barred', V.kind !== 'arrived');   // over: "Left 3:26 pm" shows again at the top   // the bar is the loud line: the header's "Scheduled" line steps back
      const LC = S.lines[T.info[O[V.seg + 1] ?? O[V.seg]].line]; bar.style.setProperty('--lc', LC.color); bar.style.setProperty('--lt', LC.text);
      const stopName = i => T.info[i].short, O2 = T.order, dest = stopName(O2[O2.length - 1]);
      const late = V.late ? s.aboutLate.replace('{n}', V.late) : '', hm2 = x => { const f = fmt(Math.round(x)); return f.t + ' ' + f.ap; };
      const ap = x => { const f = fmt(Math.round(x)); return f.t + ' ' + f.ap.toLowerCase(); };
      const flap = (v, o = {}) => `<i class="flap${o.old ? ' old' : ''}${o.est ? ' est' : ''}">${esc(v)}${o.x || ''}</i>`;
      const inN = x => { const n = Math.ceil(x - minOf(now())); return n > 0 && n <= 60 ? `<span class="in"> · ${esc(s.inN.replace('{n}', n))}</span>` : ''; };   // Dec 9 feedback: "1:13 pm · in 13 min", no "Leaves in" fine print
      const atFirst = () => !!(fix && !fix.sch && fix.k === 0 && stand && stand.k === 0 && stand.n >= 2), soon = old => flap(s.leavingSoon, { old });
      const head = (label, stop, t) => `<span class="hl"><span class="lb">${esc(label)}</span> <b>${esc(stop)}</b> ${t}</span>`;
      const sm = parts => { const p = parts.filter(Boolean); return p.length ? `<small>${p.map(esc).join(' · ')}</small>` : ''; };
      const prevTxt = () => '';   // Phase 1.7: no carry-over text ("Finishing its last trip · about N min late"); prevLate() stays inside for windows
      const t0 = T.times[O[0]], startEst = null;   // ...and no start time estimated from it
      // Phase 2.4 (Dec 11): the same train's earlier trip seen running 3+ min late (CTA's word, its passings or this page; not our model): leaves about
      // then, rounded down to 5 min (decision D), never before the timetable; "earlier trip ran late", no number
      const prevStart = (() => { const pv = prev && prev.late > LATE && prevOf(R); if (!pv) return null; const i0 = T.info[O[0]];
        const x = pv.end + prev.late + (R.after === pv.run.id ? 0 : turnAt(i0.line, i0.name)); const f5 = Math.floor(x / 5) * 5; return x - t0 > LATE ? Math.max(t0, f5 > minOf(now()) ? f5 : Math.max(Math.round(x), Math.ceil(minOf(now())))) : null; })();   // never a time already gone by (Dec 19: "about 4:35" at 4:36)
      const about = x => s.around.replace('{t}', ap(x));
      const ge = net ? null : fix && !fix.sch ? (V.age > STALE ? gapEst(R, fix.a) : null) : pass ? gapEst(R, pass) : null;   // Dec 18 (Z): "estimated at Wilson", as the ticket; the bulb and the stop stay where CTA last had it
      const seenTx = cta => `<b>${esc(s.lastSeenNear.replace('{stop}', stopName(O[seenNx])).replace('{t}', ago(V.age)))}</b><small>${esc(ge ? s.estAt.replace('{stop}', ge.name) : s.likelyMoving)}.</small>${cta ? ctaSmall() : ''}`;
      const startTile = (x, soon) => x != null && Math.round(x) - Math.round(t0) > LATE ? flap(s.around.replace('{t}', ap(x)), { est: true, x: soon ? inN(x) : '' }) : flap(ap(t0), { x: soon ? inN(t0) : '' });
      let stub, txt;
      if (V.kind === 'plan') { stub = s.stubTimetable;
        const m = minOf(now()), t1 = T.times[O[O.length - 1]];
        txt = pass ? `<b>${esc(s.passedAt.replace('{stop}', stopName(O[pass.j])).replace('{t}', hm2(pass.t)))}</b>${late ? `<small>${esc(late)}</small>` : ''}${ctaSmall()}`   // CTA saw it pass our stops
          : !everLive && hasLive() && (m >= t0 + WAITLONG || (est == null && m >= t0 && prevOf(R))) && s.notTracked ? `<b>${esc(s.notTracked)}</b>`   // waited 3 h (or 15 min + the previous trip's delay) with no word: say nothing about the train
          : everLive && probOver ? `<b>${esc(s.probDone)}</b>`   // lost, CTA's last times all gone by and past the expected end + 15
          : lostSig ? seenTx(true)
          : everLive ? `<b>${esc(net ? s.noConn : s.liveLost)}</b>${net ? '' : ctaSmall()}`
          : m < t0 && hasLive() && prevStart != null ? head(s.startsAt, stopName(O[0]), flap(about(prevStart), { x: inN(prevStart) })) + sm([s.prevRanLate])
          : m < t0 && hasLive() ? head(startEst ? s.startsAt : s.scheduledAt, stopName(O[0]), startTile(startEst, true)) + sm([prevTxt() || s.goesLive])   // before departure
          : m >= t0 && m >= t1 + (est ?? extraEnd(R)) ? `<b>${esc(s.notTracked)}</b>`   // trip over by the timetable, nothing heard: same neutral line
          : m < t0 ? head(s.scheduledAt, stopName(O[0]), flap(ap(t0), { x: inN(t0) })) + sm([s.notLive])
          : est != null && late ? `<b>${esc(s.runningLate)}</b>`   // estimated from CTA's other times
          : `<b>${esc(s.notTracked)}</b>`; }   // no train icon from the timetable (2.1), so no "position is a guess"
      else if (V.kind === 'wait') { stub = s.stubTimetable;   // should have left: start time from CTA's own estimate or the previous trip's delay
        const sch = fix && fix.sch, x = sch ? fix.eta[0].t - (T.times[O[fix.k]] - t0) : startEst, pS = !sch && !net ? prevStart : null;
        txt = head(s.startsAt, stopName(O[0]), pS != null ? flap(about(pS)) : startTile(x)) + `<small>${esc(s.waitDepart.replace('{t}', hm2(t0)) + ' ' + (sch ? s.expectedLeave.replace('{t}', hm2(x)) : net ? s.noConnWait : pS != null ? s.prevRanLate : prevTxt() || (layover ? s.betweenTrips : s.waitData)))}</small>` + (net ? '' : ctaSmall()); }
      else if (V.kind === 'arrived') { const oj = overJ(), over = oj != null;   // over, but our last stop never confirmed: say where it was last seen
        stub = over ? s.stubOver : s.stubArrived; const nx = R.next && S.runs.find(r => r.id === R.next), NL = nx && S.lines[nx.line], L = O.length - 1;
        const arrLate = '';   // Phase 1.2: no "about N min late" once there
        const cont = NL ? s.linkNext.replace('{line}', NL.label.charAt(0) + NL.label.slice(1).toLowerCase()).replace('{to}', legsOf(nx).slice(-1)[0].to).replace(' ›', '') : '';
        const at = endAt();   // when it got there: CTA's logged passing, seen standing, its passing, else its last time
        if (at != null && !over) (S.endAt = S.endAt || {})[R.id] = at;   // page 1's ticket says the same "Completed 3:40 pm"
        txt = over ? `${oj < 0 ? `<b>${esc(s.tripOver)}</b>` : `${esc(s.lastSeenAt)} <b>${esc(stopName(O[oj]))}</b>`}${sm([arrLate, cont])}`
          : head(s.arrived, dest, '') + sm([arrLate, cont]); }   // Phase 1.3: no completion time
      else { const nx = O[fix.k], L = O.length - 1, live = V.kind === 'live';
        if (net && !live) { stub = s.stubSeen; txt = `<b>${esc(s.noConn)}</b><small>${esc(s.lastSeenNear.replace('{stop}', stopName(nx)).replace('{t}', ago(V.age)))}</small>`; }   // the phone is offline, not CTA
        else if (!live) { stub = s.stubSeen; txt = seenTx(lost || lostSig); }   // 3+ min without word (Dec 17, Z): "Last seen near X, 4 min ago. Likely moving on."    // stale: no minutes, no lit bulb
        else { stub = s.stubLive;
          const upd = sm([V.late ? s.runningLate : '', fix.flt ? s.ctaFault : '', s.updated.replace('{t}', ago(V.age))]);   // fault flag (2.2): position kept, CTA's problem said   // the bar's small line carries the delay (Dec 9 feedback)
          txt = atFirst() ? head(s.atStop, stopName(nx), soon(V.age > OLD)) + upd
            : stoppedNow() ? `<b>${esc(s.stoppedAt.replace('{stop}', stopName(nx)))}</b>` + upd
            : head(fix.k === L ? s.lastStop : s.nextStop, stopName(nx), '') + upd; } }   // Dec 9 feedback: no minutes in the bar, the map chips have them
      if (paused) { stub = s.stubPaused; txt = `<b>${esc(s.paused)}</b><small>${esc(s.tapLive)}</small>`; }   // no old time left on screen to mistake for live
      { // the visible loud line (Dec 9 feedback, 2nd round): always "Next stop <stop> <time>", any problem after it; .tx stays as the fuller screen-reader text
        const m = minOf(now()), L = O.length - 1, x = [], lateX = d => d >= LATE ? s.xLate : '';   // plain "running late" (1.2)
        let lb = s.nextStop, stp = stopName(O[0]), tm = '', es = false;
        if (V.kind === 'arrived') { const oj = overJ();
          if (oj != null) { lb = s.completed; stp = ''; if (oj >= 0) tm = s.lastSeenAt.toLowerCase() + ' ' + stopName(O[oj]); }   // last stop never confirmed: "Completed · last seen at X", never "at <last stop>"
          else { lb = s.completed; stp = ''; } }   // Phase 1.3: "Completed", no time, no lateness
        else if (lostSig && probOver) { lb = s.probDone; stp = ''; }
        else if (lostSig || (V.kind === 'stale' && fix && !net)) { lb = s.seenNear; stp = stopName(O[seenNx]); tm = s.agoT.replace('{t}', ago(V.age)); x.push(ge ? s.xEstAt.replace('{stop}', ge.name) : s.xMoving); if (fix.flt) x.push(s.xFault); }   // Dec 17 (Z): "Last seen near Sheridan 4 min ago · likely moving on" (was "· no signal", then "Lost the signal 5:21 pm · near Sheridan")
        else if ((V.kind === 'live' || V.kind === 'stale') && fix) { const j = fix.k; lb = j === L ? s.lastStop : s.nextStop; stp = stopName(O[j]); tm = ap(timeline(fix)[j]);
          if (V.kind === 'stale') x.push(s.xNoConn);   // stale here = the phone is offline (CTA quiet: "Last seen near" above)
          else { if (atFirst()) x.push(s.xLeavingSoon); if (stoppedNow()) x.push(s.xStanding); x.push(V.late ? s.xLate : ''); }
          if (fix.flt) x.push(s.xFault); }
        else if (V.kind === 'wait') { lb = s.departs; const sch = fix && fix.sch, w = sch ? fix.eta[0].t - (T.times[O[fix.k]] - t0) : startEst;
          const pS = !sch && !net ? prevStart : null;   // 2.4: CTA's not-left-yet time "about 4:20 pm"; the earlier trip seen late: "about 6:00 pm · earlier trip ran late"
          tm = sch && w - t0 > LATE ? about(w) : pS != null ? about(pS) : ap(w != null ? w : t0); x.push(net ? s.xNoConn : sch && w - t0 > LATE ? lateX(w - t0) : pS != null ? s.xPrevLate : s.xWaiting); }   // CTA's own leave time: "· running late"
        else if (pass && V.kind === 'plan' && m <= (lateEnd(R, pass) ?? 0) + 15) { lb = s.seenNear; stp = stopName(O[pass.j]); tm = s.agoT.replace('{t}', ago(Math.max(0, m - pass.t) * 60)); x.push(net ? s.xNoConn : ge ? s.xEstAt.replace('{stop}', ge.name) : s.xMoving); }   // opened in a gap (Dec 18): as the ticket, no next stop made up from the timetable
        else if (m < t0 && prevStart != null && !net) { lb = s.departs; tm = about(prevStart); x.push(s.xPrevLate); }
        else if (m < t0) { lb = s.departs; tm = ap(t0); }
        else { const d = pass ? pass.t - T.times[O[pass.j]] : (est ?? lastDelay ?? 0), tt = O.map(i => T.times[i] + d), j = tt.findIndex(t => t > m);
          if (j < 0 && m <= (expEnd(R) ?? tt[L]) + 15) { if (pass || est != null) { lb = s.lastStop; stp = stopName(O[L]); } else { lb = s.scheduledAt; tm = ap(t0); } }   // Dec 17: not "Probably finished" before the expected end at holiday pace + 15
          else if (j < 0) { lb = s.probDone; stp = ''; }   // over by the timetable, nothing heard: don't claim it completed
          else if (pass || est != null) { stp = stopName(O[j]); tm = ap(tt[j]); }   // CTA's passings or times put it there
          else { lb = s.scheduledAt; tm = ap(t0); }   // never seen (2.1): "Scheduled O'Hare 4:17 pm · not tracked", no next stop guessed from the timetable
          x.push(net ? s.xNoConn : everLive ? s.xNoSignal : pass || est != null ? (V.late ? s.xLate : '') : s.xNotTracked); }
        if (paused) x.splice(0, x.length, s.xPaused);
        bar.querySelector('.l2').innerHTML = l2(lb, stp, tm, x, es); rodeIt(lb === s.completed);
        const lk = txt.includes('target="_blank"') ? ctaSmall() : ''; if (bar.querySelector('.lk').innerHTML !== lk) bar.querySelector('.lk').innerHTML = lk; }
      // how late (tucked away): the stop list says it for chasers; data-late for tests/tools
      const lateNow = (V.kind === 'live' || V.kind === 'stale' || (V.kind === 'plan' && est != null)) && V.late ? s.runningLate : '';
      bar.dataset.late = lateNow; bar.dataset.dl = fix && !fix.sch ? fix.delay : '';   // data-dl: the delay of the CTA answer in use (tests/tools) const ltel = $('.stops .lt'); if (ltel && ltel.textContent !== lateNow) { ltel.textContent = lateNow; ltel.hidden = !lateNow; }
      { const hb = $('.p2 .meta .hol'); if (hb) hb.hidden = V.kind === 'arrived'; }   // the holiday-pace line goes once the trip is Completed
      bar.className = paused ? 'k-paused' : 'k-' + (V.kind === 'arrived' && overJ() != null ? 'over' : V.kind); bar.querySelector('.stub').textContent = stub; bar.querySelector('.tx').innerHTML = txt;
      const tx = bar.querySelector('.tx'), ann = stub + '. ' + (tx.children.length ? [...tx.childNodes].map(e => e.textContent.trim()).filter(Boolean).join('. ') : tx.textContent).replace(/,? \d+ (s|min) ago/, '').replace(/Leaves in \d+ min/, '').replace(/ · in \d+ min/, '');
      if (ann !== bar._ann) { bar._ann = ann; bar.querySelector('[role=status]').textContent = ann; }
    }
    async function refresh() { if (document.hidden) return; const run = R;
      if ((arrived || (S.done && S.done[R.id])) && kindWas === 'arrived') {   // over: only CTA's logged arrival can still change what it says
        const te = await ranEnd(R); if (R !== run) return; if (te != null) { endJ = null; (S.done = S.done || {})[R.id] = 1; } await loadSeen(); if (R !== run) return; paint(); return; }
      const snap = await fetchSnap(); let d = digest(snap);
      if (R !== run) return;
      if (d.fix && !d.fix.sch && !steady(spk, d.fix)) d = { why: 'spike' };   // one odd answer: keep the last good fix (2.5)
      if (d.fix && !d.fix.sch) { const q = await ranSeq(run); if (R !== run) return; d.fix = settle(run, d.fix, q); }
      net = navigator.onLine === false || (!!snap && snap.err === 'net');   // the phone is offline (not CTA's fault)
      if (arrived || (S.done && S.done[R.id])) d = { why: 'later' };    // arrived stays arrived (keeps its last delay)
      else if (await ranDone(R)) { d = { why: 'later' }; endJ = null; }   // CTA saw it reach our last stop
      else if (!d.fix && !fix) { const r = await ranMostly(R, snap); if (r != null) {   // trip already over: any match is a later trip's train
        d = { why: 'later' }; lastDelay = r; endJ = -1; } }               // passings stop short of our last stop: over, last stop not confirmed
      // left our route near the end before CTA's time for our last stop: it skipped it (Dec 5's 5:50 went Mart -> Wells, not Clark/Lake)
      else if (d.why === 'handoff' && fix && !fix.sch && !arrived) { const tl = timeline(fix), L = T.order.length - 1;
        endJ = fix.skip ? fix.eta[fix.eta.length - 1].j : !d.thru && minOf(now()) < tl[L] - 1 ? Math.max(fix.k - 1, 0) : null; }
      if (R !== run) return; if (!['net', 'cta', 'spike'].includes(d.why)) lastWhy = d.why || null;   // short errors don't change what we know
      // no usable answer yet, but CTA's passings show the train on our stops in the past 90 min: hollow icon there, "Passed <stop>"
      const wasPass = !!pass; pass = !d.fix && !fix && !everLive && !['est', 'later', 'handoff'].includes(d.why) ? await ranRecent(R) : null;
      layover = d.why === 'notrun' && !pass && await ranLayover(R);
      await loadSeen(); if (R !== run) return;
      if (!['net', 'cta'].includes(d.why)) prevLv = !everLive && !arrived && !d.fix && !fix ? prevRead(snap) : null;   // short errors keep the last reading
      if (prevLv && prevLv.running && now().getTime() - prevLv.at > GIVEUP * 1000) prevLv = null;
      prev = !everLive && !arrived && !d.fix && !fix ? await prevLate(R, prevLv) : null;
      if (R !== run) return;
      if (d.fix) { fix = d.fix; est = null; rej = 'none'; if (!d.fix.sch) { everLive = true;
        // over on CTA's prediction only when 2 answers in a row, each under 3 min old, put our last stop's time in the past and agree within
        // 3 min (Dec 11 risk fix: one glitched answer, Dec 8 "7" / Dec 10 "38", used to end the trip); same rule as page 1's peek()
        const f = d.fix, tE = timeline(f)[T.order.length - 1], key = Math.round((f.recv - f.ageSec * 1000) / 1000);
        if (!(minOf(now()) >= tE && f.ageSec < 180)) pe = null; else if (!pe || Math.abs(pe.t - tE) > 3) pe = { n: 1, key, t: tE }; else if (pe.key !== key) { pe.n++; pe.key = key; pe.t = tE; }
        if (pe && pe.n >= 2) (S.predEnd = S.predEnd || {})[R.id] = tE; } }
      else if (d.why === 'est') { est = d.delay; rej = 'line'; }        // guessed from the next trip's times: hollow icon, shifted by the delay
      else if (d.why === 'handoff' || d.why === 'later') { arrived = true; (S.done = S.done || {})[R.id] = overJ() == null ? 1 : { e: overJ() }; }   // this trip is done
      else if (['fault', 'line', 'stop', 'early', 'spike'].includes(d.why)) rej = d.why === 'early' || d.why === 'spike' ? 'stop' : d.why;     // bad answer: ignored, the last good one is kept
      // standing (Dec 8: at Clark/Lake 3:18-3:24 CTA kept saying "in 1 min"): our first or last stop is the soonest, due within 1 min (or
      // approaching), in 2+ answers in a row. Last stop: this trip has arrived, at the first of them. First stop: "At <stop> · leaving soon".
      if (d.fix && !d.fix.sch) { const f = d.fix, e = f.eta[0], at = f.recv - f.ageSec * 1000, am = minOf(new Date(at)), key = Math.round(at / 1000), L = T.order.length - 1;
        if (!((f.k === 0 || f.k === L) && (e.isApp === '1' || e.t - am <= 1))) stand = null;
        else if (!stand || stand.k !== f.k) stand = { k: f.k, n: 1, key, t: e.t };
        else if (stand.key !== key) { stand.n++; stand.key = key; stand.t = Math.min(stand.t, am); }
        if (stand && stand.n >= 2 && stand.k === L && L > 0 && !arrived) { arrived = true; arrAt = stand.t; (S.arr = S.arr || {})[R.id] = arrAt; (S.done = S.done || {})[R.id] = 1; } }
      else if (!['net', 'cta', 'spike'].includes(d.why)) stand = null;   // anything else in between: not in a row
      if (d.fix && !d.fix.sch) { const f = d.fix, e = f.eta[0], am = minOf(new Date(f.recv - f.ageSec * 1000));
        if (!e.est && (e.isApp === '1' || e.t - am <= 1)) { if (!still || still.k !== f.k) still = { k: f.k, since: am }; } else still = null; }
      if (pass) est = pass.delay; else if (wasPass && d.why !== 'est') est = null;
      paint(); }
    function every() {   // ms until the next ask, 0 = stop
      if (arrived || (S.done && S.done[R.id])) return R.date === chiYmd(now()) && !(S.endLog && S.endLog[R.id] != null) && endWait(R) ? 120000 : 0;   // over: look for its logged arrival a while
      if (R.date !== chiYmd(now())) return 300000;
      if (kindWas === 'arrived') return 120000;
      if (kindWas === 'stale') return 60000;                            // CTA has gone quiet: ask less often
      return minOf(now()) < T.times[T.order[0]] - 15 ? 120000 : POLL;   // well before leaving nothing changes yet
    }
    function schedule(g) { clearTimeout(poll); const ms = g === gen && every(); if (ms) poll = setTimeout(() => tick(g), ms / (S.speed > 1 ? Math.min(S.speed, 10) : 1)); }
    async function tick(g) {
      if (g !== gen || S.page !== 2) return;
      if (Date.now() - lastAct > IDLE() && R.date === chiYmd(now()) && !document.hidden) { paused = true; paint(); return; }   // wait for a tap
      try { await refresh(); } finally { schedule(g); }
    }
    // Dec 11: a scroll counts only within 1 s of real input (touch, wheel, key, pointer). The paused bar's text can wrap, the bar grows and
    // the page scrolls by itself (scrolled to the train); that layout scroll used to wake live checks and the bar flipped PAUSED <-> LIVE.
    let input = 0;
    function wake(e) { const t = Date.now(); if (e && e.type === 'scroll') { if (t - input > 1000) return; } else input = t;
      lastAct = t; if (!paused) return; paused = false; paint(); tick(gen); }
    function onVis() { if (document.hidden) return; if (paused) wake(); else { lastAct = Date.now(); refresh(); } }
    const ACTS = ['pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart', 'touchmove'];
    // train marker (Dec 9): the holiday light bulb in the line colour, on a paper halo that cuts the line. Lit + slow glow = seen live;
    // unlit grey = guess / stale / paused (look: css/base.css). Same shape as the bulbs in tools/lights.py; never turned with the track.
    const TRAIN = BULB;
    function start(run, t) { stop(); R = run; T = t; fix = null; lastDelay = 0; est = null; lastWhy = null; arrived = false; everLive = false; lastSeg = -1; lastProg = 0; kindWas = null; modeWas = 'timetable'; rej = 'none';
      pass = null; net = false; layover = false; prev = null; pe = null; spk = {}; held = {}; pastT = {}; still = null; mt = null; prevLv = null; seen = {}; stand = null; arrAt = S.arr && S.arr[run.id] != null ? S.arr[run.id] : null; const dn = S.done && S.done[run.id]; endJ = dn && dn.e != null ? dn.e : null;
      clearTimeout(seenT); if (run.date === chiYmd(now())) seenT = setTimeout(() => { if (S.page === 2 && R === run) seenAs(modeWas); }, 30000);
      lastAct = Date.now(); paused = false; const g = ++gen;
      S.tr = null; paint(); refresh().then(() => toTrain()).finally(() => schedule(g)); timer = setInterval(paint, 2000);
      ACTS.forEach(e => addEventListener(e, wake, { passive: true }));
      document.addEventListener('visibilitychange', onVis); addEventListener('online', refresh); addEventListener('offline', refresh); }
    function stop() { gen++; paused = false; clearInterval(timer); clearTimeout(poll); ACTS.forEach(e => removeEventListener(e, wake)); document.removeEventListener('visibilitychange', onVis); removeEventListener('online', refresh); removeEventListener('offline', refresh); const b = $('#tbar'); b && !b.dataset.static && b.remove(); }
    return { start, stop, running, peek, ended };
  })();

  boot();
})();
