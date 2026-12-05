-- Raw CTA Train Tracker answers, for later analysis and replay. CTA train data only; nothing about riders.
CREATE TABLE IF NOT EXISTS cta_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,        -- Chicago local time of the call, YYYY-MM-DDTHH:MM:SS
  last_at TEXT NOT NULL,   -- last time the same answer came back (identical answers are stored once)
  day TEXT NOT NULL,       -- YYYY-MM-DD, Chicago
  run TEXT NOT NULL,       -- CTA run number
  trips TEXT,              -- our trip ids using this run number today
  src TEXT,                -- cron | relay
  status INTEGER,          -- HTTP status from CTA (0 = network error)
  ms INTEGER,              -- how long CTA took
  hash TEXT,               -- of body, to fold identical repeats
  repeats INTEGER NOT NULL DEFAULT 1,
  note TEXT,               -- quick flags: err:CODE, unsorted, lines:Brn+Org, sched, fault, n=COUNT
  body TEXT                -- the raw answer, unchanged
);
CREATE INDEX IF NOT EXISTS cta_log_day_run ON cta_log (day, run, id);

-- When a train passed each station (from successive answers), per day and run.
CREATE TABLE IF NOT EXISTS passed (
  day TEXT NOT NULL, run TEXT NOT NULL, station TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (day, run, station)
);

-- Latest CTA answer per run, shared by riders and the timer (at most one CTA call per run every 30 s).
CREATE TABLE IF NOT EXISTS live_cache (run TEXT PRIMARY KEY, now_ms INTEGER, now_data TEXT, last_ms INTEGER, last_data TEXT);
