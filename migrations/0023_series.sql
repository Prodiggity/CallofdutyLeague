-- Series: a host's recurring league or tournament (e.g. "Prodiggity League"). Each season of a
-- series is its own event, numbered 1, 2, 3... Starting a new season makes a new event with an
-- empty sign-up list (teams sign up again), and seeds, groups and standings start fresh because
-- they belong to that season's event. Old seasons stay viewable as history.
-- This is separate from the site-wide seasons (seasons table), which only group site rankings.
CREATE TABLE series (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('league', 'tournament')),
  name       TEXT NOT NULL,
  host_id    INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_series_name ON series(name COLLATE NOCASE);
CREATE INDEX idx_series_host ON series(host_id);

ALTER TABLE events ADD COLUMN series_id INTEGER REFERENCES series(id) ON DELETE SET NULL;
ALTER TABLE events ADD COLUMN series_season INTEGER;
CREATE UNIQUE INDEX idx_events_series_season ON events(series_id, series_season) WHERE series_id IS NOT NULL;
