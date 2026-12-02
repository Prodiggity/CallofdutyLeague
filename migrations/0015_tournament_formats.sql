-- Tournament formats: 4v4 (default, and always for leagues), 3v3, 2v2 or 1v1.
ALTER TABLE events ADD COLUMN team_size INTEGER NOT NULL DEFAULT 4 CHECK (team_size BETWEEN 1 AND 4);

-- 1v1 entries: each player signs up on their own. Behind the scenes they get a hidden personal
-- "team" (no members, owner and captain are the player) so brackets, scores and chats work the
-- same way. These never show up as real teams anywhere else.
ALTER TABLE teams ADD COLUMN solo_user_id INTEGER REFERENCES users(id);
CREATE UNIQUE INDEX idx_teams_solo ON teams(solo_user_id) WHERE solo_user_id IS NOT NULL;

-- The players picked to compete for each entry in a tournament (no subs). Only these players get
-- the tournament's match record, map count and trophies on their profiles. Leagues don't use this.
CREATE TABLE event_players (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id  INTEGER NOT NULL,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX idx_event_players_team ON event_players(event_id, team_id);
CREATE INDEX idx_event_players_user ON event_players(user_id);

-- Tournaments: the host sets the game mode. 'hardpoint', 'snd' or 'hijack' means every map in a
-- series is that mode; 'all' (best of 3, 5 or 7 only) follows the CDL mode order. The two teams
-- agree on maps from the CDL map pool (Richard's choice). Leagues leave it empty: CDL mode order.
ALTER TABLE events ADD COLUMN game_mode TEXT;
