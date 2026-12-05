# Joy Ride Chicago

Scheduled train times on the map, plus a train marker that follows the timetable (and, once the live relay is set up, the CTA tracker).
A mobile-first static site (plain HTML, CSS and JavaScript, no build step). Not made or endorsed by the CTA.

## Run it locally
The page loads JSON with `fetch`, so open it through a web server, not as a file:

```
python -m http.server 8000      # then open http://localhost:8000
```

URL overrides for testing: `?now=2026-12-08T08:30` (pretend date and time; the clock keeps running from there), `?mode=day|night`, `?theme=default|holiday`, `?speed=10` (clock runs 10x).

Pretend live feed (no key needed): `?live=mock&delay=4` (minutes late), `&age=150` (data age in seconds; over 90 shows LAST SEEN), `&nt=3` (first 3 stops passed before tracking), `&sch=1` (train not left yet), `&fault=1` (bad data). Example: `?now=2026-12-08T08:30&live=mock&delay=4#run-b-1208`.

## Hosting
Today: any static host (GitHub Pages works; `.nojekyll` is included).
Planned for live data: Cloudflare (one Worker serves the site, `/api/live`, and a once-a-minute cron that records passed stops in KV; the CTA key is a Worker secret). Start on the free `workers.dev` address; when a domain is bought, the Worker redirects to it. See `claude/mvp2-handoff.md` in the Project.

## Deploy on Cloudflare (site + usage counts)
One Worker serves the site and counts anonymous usage (`worker/index.js`, database in D1). One-time setup:

1. Make a free Cloudflare account. Install Node.js 20+, then in this folder: `npx wrangler login`.
2. Pick the Worker name in `wrangler.toml` (`name`). Your address will be `<name>.<account>.workers.dev`; choose it before sharing links.
3. Create the database: `npx wrangler d1 create stop-by-stop-counts`, paste the printed `database_id` into `wrangler.toml`,
   then `npx wrangler d1 migrations apply stop-by-stop-counts --remote`.
4. Set a private key for the stats page: `npx wrangler secret put ADMIN_KEY` (type a long random phrase).
5. In `config.json` set `"hitEndpoint": "/api/hit"`.
6. List the `?src=` tags you will print in `wrangler.toml` (`SRC_TAGS`), e.g. `qr-poster`. Put them on QR codes and shared links: `https://<address>/?src=qr-poster`.
7. Deploy: `npx wrangler deploy` (or connect the GitHub repo in the Cloudflare dashboard so every push deploys).
8. Stats: `https://<address>/admin/stats?key=<ADMIN_KEY>`; "Download CSV" exports everything. Full backup: `npx wrangler d1 export stop-by-stop-counts --remote --output counts.sql`.

What is counted (and nothing else): page views (page, referring site's domain, screen size bucket, country), `?src=` tag, trip opened (line, day bucket, how), linked-trip taps,
banner taps, live-data state 30 s after opening a trip-day page, stop list / help opened, script errors (file:line). No cookies, IDs, IP addresses or exact times;
counts are per day and deleted after ~13 months. Browsers with Do Not Track / Global Privacy Control send nothing; demo links with `?now=` are not counted.
Tests: `node tests/worker_test.mjs` (Node 22+).

## Live trains and the CTA log
- Live: `npx wrangler secret put CTA_KEY`, `"liveEndpoint": "/api/live"` in `config.json`, and `"live": {"run": "830", "date": "YYYY-MM-DD"}` on each trip in `data/runs.json`.
- Every minute the Worker polls CTA for runs whose trips are between 30 min before departure and 150 min after, whether or not anyone is watching.
  Riders and the timer share one answer per run per 30 s. Every CTA answer is stored raw in D1 (`cta_log`, identical repeats folded, kept 60 days),
  with quick flags (`http:503`, `err:501`, `unsorted`, `lines:Brn+Org`, `sched`, `fault`, `n=5`). Passed-station times go to `passed`.
- Browse: `https://<address>/admin/log?key=<ADMIN_KEY>` (runs by day, odd answers highlighted) -> a run -> answers in order, Download JSON, "Replay in the app".
- Replay any saved JSON: `/?live=replay&log=<url of the JSON>&now=<YYYY-MM-DDTHH:MM>&speed=10#run-<trip>`. Try the sample: `?live=replay&log=data/replay-sample.json&now=2026-12-04T16:45&speed=20#run-bo-1204b`.
  To keep a case as a test, save its JSON under `data/` and add a check in `tests/test_site.py` (see the "replay" block).

## Admin: edit the schedule
Edit `data/runs.json`. One entry per run:

| field | required | example | notes |
|---|---|---|---|
| id | yes | `"r-1207"` | unique, used in the link `#run-r-1207` |
| line | yes | `"red"` | must have `data/stations_<line>.json` and maps |
| date | yes | `"2026-12-07"` | YYYY-MM-DD |
| depart | yes | `"08:22"` | 24-hour time at the first stop |
| to | yes | `"Howard"` | station name exactly as in the stations file |
| from | no | `"Howard"` | default: the other end of the line |
| times | no | `{"Clark/Lake": "12:15"}` | exact times that replace the sample offsets |
| fromIndex / toIndex | no | `31` | use when a name repeats (Blue has two Harlem and two Western) |
| toLabel | no | `"The Loop"` | text shown on the ticket instead of `to` |
| santa | no | `{"at": "Howard", "from": "09:35", "to": "10:05"}` | holiday theme only |
| live | no | `{"source": "cta", "run": "812", "date": "2026-12-08"}` | CTA run number for that day; used only on that date |

Rules: upcoming runs show as full tickets; a run earlier today stays on top until midnight; older runs go under "Earlier trips". A trip running right now gets a NOW tag.

The minutes between stops come from `offsetMin` in `data/stations_<line>.json`. **They are sample values: replace them with the real schedule.** If CTA's station name differs from ours, add `"ctaName"` to that station.

## Admin: skipped stops
State/Lake (closed long term) is removed from the station lists and the maps (`REMOVED` in tools/gen.py). Use skips.json for temporary skips.

Edit `data/skips.json`. One entry can cover many stations and lines:

```json
{"skip": [
  {"stations": ["Quincy", "LaSalle/Van Buren"], "lines": ["brown", "orange", "pink", "purple"],
   "from": "2026-12-12", "to": "2026-12-13", "note": "Weekend track work."}
]}
```
`lines`: `"all"` or a list. `from`/`to` (optional, inclusive) match the trip's date. Riders see a grey NO STOP chip, the station and the track on both sides of it greyed on the map, NO STOP in the list, and one line under the ticket ("No stop at Quincy, LaSalle/Van Buren. Weekend track work."). To undo, delete the entry.

## How the train page works (MVP2)
- The map always shows the timetable; stop times never change look.
- The train marker sits between two stops: from the timetable, or from live data when available.
- The banner at the bottom says what you see: TIMETABLE (grey stub), LIVE (line-color stub: next stop, its live time, how late), LAST SEEN (grey: live data older than 90 s). After 5 minutes without data it goes back to TIMETABLE. Tap the banner to scroll to the train.
- Live data is ignored if the line, destination or next stop does not match the trip, or CTA flags a fault.
- `config.json` `liveEndpoint`: address of the live relay (empty = timetable only).

## Admin: swap the look
- `config.json`: `"theme"`, `"mode": "auto" | "day" | "night"`, `"liveEndpoint"`.
- Colors and fonts: CSS variables at the top of `css/base.css`. MVP2 styles are in the block "MVP2: train + status banner".
- All wording: `themes/default/strings.json` (a theme can override any string). Line colors: `data/lines.json`.
- Design rules: flat panels, no outlines, small corners; transit sign / paper ticket / split-flap references.

## Maps (tools/)
`tools/CTA_L_map_updated.svg` is the master map. To regenerate the recolored maps:

```
pip install lxml playwright && playwright install chromium
python tools/geo.py     # stop, label and line positions -> tools/geo.json
python tools/gen.py     # writes maps/map_<line>_<mode>.svg
python tools/snap.py    # (only after adding Loop/Downtown stations) adds mx,my
python tools/tracks.py  # track between stations (greyed next to skipped stops); rerun after editing stations
python tools/lights.py  # holiday light strings
```

Page 2 map parts (`stretches` in each stations file, max 3): `auto` (times beside stops, turned 90 degrees when wide), `inset` (zoomed Downtown), `numbered` (zoomed Loop with a numbered list). Branches: `"prev": <index>`.

## Tests
```
pip install playwright && playwright install chromium
python tests/test_site.py       # 175 checks; screenshots in tests/shots/
```
Covers the ticket list, help, back, every run in day and night (layout, one-way reading), branches and overrides, holiday theme, desktop, and MVP2 (timetable/live/last seen/fault/not-departed banners, train placed on the map, night banner, NOW tag).

## Files
```
index.html  css/base.css  js/app.js  config.json
data/       runs.json, stations_*.json, lines.json
themes/     default + holiday
maps/       generated maps
tools/      master map + generators
tests/      Playwright tests
```

## Still to do
- Cloudflare Worker (live relay, cron history, redirect), admin check page, station lat/lon.
- Real schedule offsets and real trips.
- Map credit line (CREDITS.md, `mapCredit`), trademark check for "Stop by Stop", CTA developer license attribution.
