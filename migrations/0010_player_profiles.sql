-- Public player profiles: extra details a player can fill in from Settings.
ALTER TABLE users ADD COLUMN bio TEXT;
ALTER TABLE users ADD COLUMN platform TEXT;       -- 'playstation', 'xbox' or 'pc'
ALTER TABLE users ADD COLUMN play_role TEXT;      -- 'smg', 'ar', 'sniper', 'flex', 'objective', 'support'
ALTER TABLE users ADD COLUMN twitch TEXT;         -- usernames/handles only; links are built by the page
ALTER TABLE users ADD COLUMN youtube TEXT;
ALTER TABLE users ADD COLUMN x_handle TEXT;
ALTER TABLE users ADD COLUMN looking_for_team INTEGER NOT NULL DEFAULT 0;

-- Past teams. A row is written automatically whenever a player leaves a team (left, removed,
-- team disbanded), keeping the team's name and the player's role at that time. No team_id
-- foreign key, so history survives the team being disbanded.
CREATE TABLE team_history (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id   INTEGER NOT NULL,
  team_name TEXT NOT NULL,
  team_tag  TEXT NOT NULL,
  role      TEXT NOT NULL,      -- 'owner', 'captain', 'coach', 'starter', 'sub' or 'player'
  joined_at INTEGER NOT NULL,
  left_at   INTEGER NOT NULL
);
CREATE INDEX idx_team_history_user ON team_history(user_id, left_at);
CREATE INDEX idx_team_history_team ON team_history(team_id);

CREATE TRIGGER team_members_history AFTER DELETE ON team_members
BEGIN
  INSERT INTO team_history (user_id, team_id, team_name, team_tag, role, joined_at, left_at)
  SELECT OLD.user_id, t.id, t.name, t.tag,
         CASE WHEN t.owner_id = OLD.user_id THEN 'owner'
              WHEN t.captain_id = OLD.user_id THEN 'captain'
              WHEN t.coach_id = OLD.user_id THEN 'coach'
              ELSE COALESCE(OLD.roster_role, 'player') END,
         OLD.joined_at, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    FROM teams t WHERE t.id = OLD.team_id;
END;
