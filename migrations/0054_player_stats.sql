-- Player stats from match scoreboards (league and tournament matches; not 8s).
-- After a match is final, one team's owner, captain or coach types in the scoreboard of each map
-- played (every player's kills, deaths, damage and the mode's objective stats), the other team
-- confirms it, and only confirmed stats count on profiles and leaderboards.

-- NULL = no stats yet, 'pending' = one team entered them, 'disputed' = the two teams' versions
-- differ (the host or an event admin settles it), 'final' = confirmed or set by the host.
ALTER TABLE matches ADD COLUMN stats_status TEXT;
ALTER TABLE matches ADD COLUMN stats_team_id INTEGER;

-- Each team's version of the scoreboards, as JSON (see src/stats.ts), until the stats are final.
CREATE TABLE match_stat_reports (
  match_id   INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id    INTEGER NOT NULL,
  data       TEXT NOT NULL,
  by_user    INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, team_id)
);

-- Confirmed stats: one row per player per map played. Only the mode's own objective columns are
-- filled (Hardpoint hill time, Search and Destroy plants/defuses/first bloods, Hijack objective time).
CREATE TABLE player_map_stats (
  match_id     INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  map_no       INTEGER NOT NULL,
  event_id     INTEGER NOT NULL,
  team_id      INTEGER NOT NULL,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode         TEXT NOT NULL,
  map_name     TEXT,
  won          INTEGER NOT NULL DEFAULT 0,
  kills        INTEGER NOT NULL,
  deaths       INTEGER NOT NULL,
  damage       INTEGER NOT NULL,
  hill_time    INTEGER,  -- seconds
  obj_time     INTEGER,  -- seconds
  plants       INTEGER,
  defuses      INTEGER,
  first_bloods INTEGER,
  played_at    INTEGER NOT NULL,
  PRIMARY KEY (match_id, map_no, user_id)
);
CREATE INDEX player_map_stats_user ON player_map_stats (user_id, played_at);
CREATE INDEX player_map_stats_team ON player_map_stats (team_id, played_at);
CREATE INDEX player_map_stats_played ON player_map_stats (played_at);

-- An optional scoreboard screenshot for each map, kept in the database like other pictures.
CREATE TABLE match_stat_shots (
  match_id     INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  map_no       INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  data         TEXT NOT NULL,
  by_user      INTEGER,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (match_id, map_no)
);
