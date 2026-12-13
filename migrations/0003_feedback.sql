-- Letters from riders ("Write to us"). Only what they typed: no IP, no user agent, no time finer than the Chicago day.
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,        -- YYYY-MM-DD, Chicago time
  text TEXT NOT NULL,       -- up to 1000 characters
  email TEXT NOT NULL DEFAULT '',   -- optional, only to write back
  page TEXT NOT NULL,       -- "list" or a trip id
  v TEXT NOT NULL DEFAULT ''        -- design version (config.json)
);
