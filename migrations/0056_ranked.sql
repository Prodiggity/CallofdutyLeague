-- Ranked: a 4v4 queue players join alone or as a party of 2, 3 or 4 (no team needed). When 8 players
-- in parties that fit into two teams of 4 are waiting, it pops. Parties stay together, teams are
-- balanced by SR (Skill Rating), a random player hosts, and all 8 vote on 3 random map + mode options
-- from the CDL map pools. One map is played. Ranked has its own SR and ranks (Bronze to Top 250),
-- record, leaderboard and penalties, apart from 8s, leagues, tournaments and the Rankings page. See src/ranked.ts.

CREATE TABLE ranked_players (
  user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  sr              INTEGER NOT NULL DEFAULT 0,  -- Skill Rating: everyone starts at 0 (Bronze I)
  wins            INTEGER NOT NULL DEFAULT 0,
  losses          INTEGER NOT NULL DEFAULT 0,
  maps_won        INTEGER NOT NULL DEFAULT 0,
  maps_lost       INTEGER NOT NULL DEFAULT 0,
  dodges          INTEGER NOT NULL DEFAULT 0,
  abandons        INTEGER NOT NULL DEFAULT 0,
  last_played_at  INTEGER,
  cooldown_until  INTEGER,
  cooldown_reason TEXT
);
CREATE INDEX idx_ranked_players_sr ON ranked_players (sr DESC);

-- A party: 1 to 4 players who queue together. The leader invites, queues and leaves the queue.
CREATE TABLE ranked_parties (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  leader_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
-- A player is in at most one party.
CREATE TABLE ranked_party_members (
  user_id   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  party_id  INTEGER NOT NULL REFERENCES ranked_parties(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL
);
CREATE INDEX idx_ranked_party_members_party ON ranked_party_members (party_id);
CREATE TABLE ranked_party_invites (
  party_id   INTEGER NOT NULL REFERENCES ranked_parties(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (party_id, user_id)
);
CREATE INDEX idx_ranked_party_invites_user ON ranked_party_invites (user_id);

-- Parties waiting in the queue. joined_at sets the order; expires_at drops parties who wandered off.
CREATE TABLE ranked_queue (
  party_id   INTEGER PRIMARY KEY REFERENCES ranked_parties(id) ON DELETE CASCADE,
  joined_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One Ranked match. status: ready_check, playing (teams set; map vote, then the game), completed, cancelled.
CREATE TABLE ranked_matches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  status         TEXT NOT NULL DEFAULT 'ready_check' CHECK (status IN ('ready_check', 'playing', 'completed', 'cancelled')),
  best_of        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  ready_deadline INTEGER NOT NULL,
  started_at     INTEGER,
  finished_at    INTEGER,
  host_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  map_options    TEXT,                -- JSON [{"mode": "hardpoint", "map": "Sentry"}, ...] (3 options)
  vote_deadline  INTEGER,
  vote_closed_at INTEGER,
  map_choice     INTEGER,             -- index into map_options that won the vote
  vote_tied      INTEGER NOT NULL DEFAULT 0, -- the winner came from a coin flip between tied options
  score_a        INTEGER,
  score_b        INTEGER,
  winner         TEXT,
  map_scores     TEXT,
  report_side    TEXT,
  report_by      INTEGER,
  report_at      INTEGER,
  report_maps    TEXT,
  counter_maps   TEXT,
  disputed       INTEGER NOT NULL DEFAULT 0,
  cancel_reason  TEXT,
  settled_by     INTEGER
);
CREATE INDEX idx_ranked_matches_status ON ranked_matches (status, created_at);

CREATE TABLE ranked_match_players (
  match_id        INTEGER NOT NULL REFERENCES ranked_matches(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  party_id        INTEGER,            -- the party they queued in (kept so parties go back to the queue together)
  party_size      INTEGER NOT NULL DEFAULT 1,
  queue_joined_at INTEGER NOT NULL,
  ready_at        INTEGER,
  side            TEXT,
  sr_before       INTEGER,
  sr_change       INTEGER,
  vote            INTEGER,            -- which map option they voted for
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX idx_ranked_match_players_user ON ranked_match_players (user_id, match_id);

CREATE TABLE ranked_noshow_votes (
  match_id   INTEGER NOT NULL REFERENCES ranked_matches(id) ON DELETE CASCADE,
  accused_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  voter_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, accused_id, voter_id)
);

CREATE TABLE ranked_penalties (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('dodge', 'left', 'noshow')),
  match_id       INTEGER REFERENCES ranked_matches(id) ON DELETE SET NULL,
  cooldown_until INTEGER NOT NULL,
  sr_loss        INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  cleared_by     INTEGER,
  cleared_at     INTEGER
);
CREATE INDEX idx_ranked_penalties_user ON ranked_penalties (user_id, created_at);

CREATE TABLE ranked_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id   INTEGER NOT NULL REFERENCES ranked_matches(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_ranked_messages_match ON ranked_messages (match_id, id);

INSERT OR IGNORE INTO app_state (key, value) VALUES ('ranked_settings', '{"open":true}');
