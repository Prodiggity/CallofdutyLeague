-- Leagues (everyone plays everyone, standings table) and tournaments (single-elimination bracket).
CREATE TABLE events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL CHECK (kind IN ('league','tournament')),
  name         TEXT NOT NULL,
  game         TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  max_teams    INTEGER NOT NULL,
  best_of      INTEGER NOT NULL DEFAULT 3,
  starts_at    INTEGER,
  status       TEXT NOT NULL DEFAULT 'registration' CHECK (status IN ('registration','in_progress','completed')),
  organizer_id INTEGER NOT NULL REFERENCES users(id),
  champion_id  INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_events_status ON events(status, created_at);

-- Teams signed up for an event.
CREATE TABLE event_teams (
  event_id      INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id       INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  seed          INTEGER,
  registered_by INTEGER NOT NULL REFERENCES users(id),
  registered_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, team_id)
);
CREATE INDEX idx_event_teams_team ON event_teams(team_id);

-- Matches. For a league, round = match week. For a tournament, round 1 is the first round of the
-- bracket and slot is the match's position in that round; the winner moves to slot/2 of the next round.
CREATE TABLE matches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id   INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  round      INTEGER NOT NULL,
  slot       INTEGER NOT NULL,
  team1_id   INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  team2_id   INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  score1     INTEGER,
  score2     INTEGER,
  winner_id  INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  is_bye     INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed')),
  updated_at INTEGER NOT NULL,
  UNIQUE (event_id, round, slot)
);

-- Admins can see every player, choose who can host events, and manage any event.
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
-- Players an admin has allowed to create (host) leagues and tournaments.
ALTER TABLE users ADD COLUMN can_host INTEGER NOT NULL DEFAULT 0;
-- When the player last changed their username (they can change it once every 30 days).
ALTER TABLE users ADD COLUMN username_changed_at INTEGER;

-- The site owner's account is the first admin. Admin status belongs to the account (its id),
-- so it stays put if this player later changes their username.
UPDATE users SET is_admin = 1 WHERE username = 'Prodiggity';
