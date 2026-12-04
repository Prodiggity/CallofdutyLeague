-- The site's own league, shown as an extra tab in the top menu. Admins pick either a league series
-- (the tab then always opens the series page, so it follows each new season) or a single league.
-- No row, or a row pointing at nothing, means no extra tab.
CREATE TABLE site_menu (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  series_id  INTEGER REFERENCES series(id) ON DELETE SET NULL,
  event_id   INTEGER REFERENCES events(id) ON DELETE SET NULL,
  label      TEXT NOT NULL DEFAULT '',   -- menu text; empty = use the league or series name
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
