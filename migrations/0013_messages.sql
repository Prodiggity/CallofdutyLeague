-- Messaging: direct messages between two players, a chat for each team, and a chat for each match
-- between its two teams. Plus blocking (direct messages only) and reporting messages to admins.
CREATE TABLE conversations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT NOT NULL CHECK (kind IN ('dm', 'team', 'match')),
  user_a          INTEGER REFERENCES users(id) ON DELETE CASCADE,   -- dm: lower user id
  user_b          INTEGER REFERENCES users(id) ON DELETE CASCADE,   -- dm: higher user id
  team_id         INTEGER REFERENCES teams(id) ON DELETE CASCADE,   -- team chat
  match_id        INTEGER REFERENCES matches(id) ON DELETE CASCADE, -- match chat
  last_message_at INTEGER,
  created_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_conv_dm ON conversations(user_a, user_b) WHERE kind = 'dm';
CREATE UNIQUE INDEX idx_conv_team ON conversations(team_id) WHERE kind = 'team';
CREATE UNIQUE INDEX idx_conv_match ON conversations(match_id) WHERE kind = 'match';
CREATE INDEX idx_conv_b ON conversations(user_b) WHERE kind = 'dm';

CREATE TABLE messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body            TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  deleted_at      INTEGER          -- removed by the sender or an admin
);
CREATE INDEX idx_messages_conv ON messages(conversation_id, created_at);
CREATE INDEX idx_messages_sender ON messages(sender_id, created_at);

-- When each player last read each conversation (for unread counts).
CREATE TABLE chat_reads (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE user_blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE TABLE message_reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  outcome     TEXT,              -- dismissed | deleted
  UNIQUE (message_id, reporter_id)
);
CREATE INDEX idx_reports_open ON message_reports(resolved_at, created_at);
