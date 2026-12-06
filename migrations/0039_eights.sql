-- 8s: pickup games. Players join one site-wide queue; when 8 are in it pops, everyone readies up,
-- and the site splits them into two balanced 4-player teams by 8s rating. 8s ratings, records and
-- matches are kept apart from leagues, tournaments, profiles' main record and the Rankings page.
-- See src/eights.ts.

-- Each player's 8s rating (Elo, starts at 1000) and record.
CREATE TABLE eights_players (
  user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rating          INTEGER NOT NULL DEFAULT 1000,
  wins            INTEGER NOT NULL DEFAULT 0,
  losses          INTEGER NOT NULL DEFAULT 0,
  maps_won        INTEGER NOT NULL DEFAULT 0,
  maps_lost       INTEGER NOT NULL DEFAULT 0,
  dodges          INTEGER NOT NULL DEFAULT 0, -- missed or declined ready checks
  abandons        INTEGER NOT NULL DEFAULT 0, -- left a match or voted a no-show
  last_played_at  INTEGER,
  cooldown_until  INTEGER,                    -- can't join the queue until then (dodge / no-show penalty)
  cooldown_reason TEXT
);
CREATE INDEX idx_eights_players_rating ON eights_players (rating DESC);

-- Who is waiting in the queue. joined_at sets the order; expires_at drops players who wandered off.
CREATE TABLE eights_queue (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  joined_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One 8s match. status: ready_check (popped, waiting for all 8 to ready up), playing (teams set),
-- completed, cancelled.
CREATE TABLE eights_matches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  status         TEXT NOT NULL DEFAULT 'ready_check' CHECK (status IN ('ready_check', 'playing', 'completed', 'cancelled')),
  best_of        INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  ready_deadline INTEGER NOT NULL,
  started_at     INTEGER,             -- teams were set
  finished_at    INTEGER,
  host_id        INTEGER REFERENCES users(id) ON DELETE SET NULL, -- makes the private match lobby
  veto           TEXT,                -- JSON, same shape as matches.veto (src/veto.ts)
  score_a        INTEGER,
  score_b        INTEGER,
  winner         TEXT,                -- 'A' or 'B'
  map_scores     TEXT,                -- JSON [[a, b], ...] for each map played (final)
  report_side    TEXT,                -- side that reported first
  report_by      INTEGER,
  report_at      INTEGER,
  report_maps    TEXT,
  counter_maps   TEXT,                -- the other side's different scores (dispute)
  disputed       INTEGER NOT NULL DEFAULT 0,
  cancel_reason  TEXT,
  settled_by     INTEGER              -- staff member who settled a dispute or cancelled it
);
CREATE INDEX idx_eights_matches_status ON eights_matches (status, created_at);

-- The 8 players in a match. side is set when the teams are made.
CREATE TABLE eights_match_players (
  match_id        INTEGER NOT NULL REFERENCES eights_matches(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  queue_joined_at INTEGER NOT NULL,   -- kept so ready players go back to the front of the queue if the pop fails
  ready_at        INTEGER,
  side            TEXT,
  rating_before   INTEGER,
  rating_change   INTEGER,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX idx_eights_match_players_user ON eights_match_players (user_id, match_id);

-- No-show votes: 3 other players in the match saying the same player never showed up.
CREATE TABLE eights_noshow_votes (
  match_id   INTEGER NOT NULL REFERENCES eights_matches(id) ON DELETE CASCADE,
  accused_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  voter_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, accused_id, voter_id)
);

-- Penalties: dodge (missed or declined a ready check), left (left a match), noshow (voted out).
-- Repeat penalties in 7 days get longer queue cooldowns. Staff can clear one.
CREATE TABLE eights_penalties (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('dodge', 'left', 'noshow')),
  match_id       INTEGER REFERENCES eights_matches(id) ON DELETE SET NULL,
  cooldown_until INTEGER NOT NULL,
  rating_loss    INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  cleared_by     INTEGER,
  cleared_at     INTEGER
);
CREATE INDEX idx_eights_penalties_user ON eights_penalties (user_id, created_at);

-- Match chat for the 8 players (staff who run 8s can read it).
CREATE TABLE eights_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id   INTEGER NOT NULL REFERENCES eights_matches(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_eights_messages_match ON eights_messages (match_id, id);

-- Settings (staff change them on the 8s page's Manage tab): queue open, best of, Discord channel webhook.
INSERT OR IGNORE INTO app_state (key, value) VALUES ('eights_settings', '{"open":true,"best_of":3}');
