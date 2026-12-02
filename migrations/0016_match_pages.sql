-- Match pages: Team A / Team B, the CDL map veto, map-by-map scores, league subs and who played.
ALTER TABLE matches ADD COLUMN team_a_id INTEGER REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE matches ADD COLUMN ab_how TEXT;        -- 'seed' (higher seed chose) or 'random'
ALTER TABLE matches ADD COLUMN veto TEXT;          -- JSON: {games, steps, pools, choices}; see src/veto.ts
ALTER TABLE matches ADD COLUMN map_scores TEXT;    -- JSON [[team1, team2], ...] for each map played (final result)
ALTER TABLE matches ADD COLUMN report_maps TEXT;   -- the same, as reported by report_team_id
ALTER TABLE matches ADD COLUMN counter_maps TEXT;  -- the same, as reported by the other team (dispute)

-- League playoff seeds (1 = best), so the higher seed picks Team A or B in playoff matches.
ALTER TABLE event_teams ADD COLUMN playoff_seed INTEGER;

-- League subs for one match: in_user_id plays the whole series instead of starter out_user_id.
CREATE TABLE match_subs (
  match_id    INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id     INTEGER NOT NULL,
  out_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  in_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by    INTEGER,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (match_id, out_user_id)
);
CREATE UNIQUE INDEX match_subs_in ON match_subs (match_id, in_user_id);

-- Who played a finished match (saved when its result is final). Profiles credit these players;
-- matches finished before this existed fall back to team membership at the time.
CREATE TABLE match_players (
  match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id  INTEGER NOT NULL,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX match_players_user ON match_players (user_id);
