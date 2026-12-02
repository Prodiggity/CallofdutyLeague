-- Seasons: admins start a season from the Admin page (which ends the one before it). Every league
-- and tournament created while a season is running belongs to it, so league history, trophies and
-- rankings can be grouped by season. Events from before seasons existed have no season.
CREATE TABLE seasons (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,              -- NULL while the season is running (at most one at a time)
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX idx_seasons_running ON seasons ((1)) WHERE ended_at IS NULL;

ALTER TABLE events ADD COLUMN season_id INTEGER REFERENCES seasons(id) ON DELETE SET NULL;
CREATE INDEX idx_events_season ON events(season_id);

