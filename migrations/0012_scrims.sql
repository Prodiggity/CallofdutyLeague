-- Scrim Finder: a team posts a scrim (time + mode), another team accepts it.
CREATE TABLE scrims (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id          INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  starts_at        INTEGER NOT NULL,            -- ms since epoch
  time_zone        TEXT NOT NULL DEFAULT 'UTC', -- poster's time zone, for their notification
  mode             TEXT NOT NULL,               -- hardpoint | snd | hijacked | all
  status           TEXT NOT NULL DEFAULT 'open',-- open | accepted | cancelled
  accepted_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  accepted_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  accepted_at      INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_scrims_open ON scrims(status, starts_at);
