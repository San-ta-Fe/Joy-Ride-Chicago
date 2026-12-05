-- Daily usage counts. One row per day + event + field values. No personal data.
CREATE TABLE IF NOT EXISTS counts (
  day TEXT NOT NULL,      -- YYYY-MM-DD, Chicago time
  event TEXT NOT NULL,    -- view, trip_open, ...
  k TEXT NOT NULL,        -- fixed field values, e.g. "line=brown|when=today|via=list"
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event, k)
);
