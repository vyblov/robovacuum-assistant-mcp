-- RoboVacuum Assistant: settings, history of what the Worker saw and did, and decisions per scheduled clean.

-- Small JSON values by key: Xiaomi session (encrypted), automation settings, room names, pending work.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);

-- What happened, in words, for the status tool and for debugging. Kept 90 days.
CREATE TABLE events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms   INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  message TEXT NOT NULL,
  data    TEXT
);
CREATE INDEX events_at ON events (at_ms);

-- Robot state at every cron tick (every 5 min). Kept 3 days.
-- Used to tell whether a scheduled clean started between two ticks: statuses seen, and the
-- area / duration of the last job (2.6 / 2.7), which change when a job ran between ticks.
CREATE TABLE observations (
  at_ms   INTEGER PRIMARY KEY,
  status  INTEGER,
  faults  TEXT,
  mode    INTEGER,
  battery INTEGER,
  area    REAL,
  clean_s INTEGER,
  dnd     INTEGER
);

-- One row per scheduled wet clean the Worker has decided about, so it acts at most once per slot.
CREATE TABLE slots (
  key        TEXT PRIMARY KEY,
  at_ms      INTEGER NOT NULL,
  outcome    TEXT NOT NULL,
  detail     TEXT,
  decided_ms INTEGER NOT NULL
);
