-- Friends list: friend requests between players, accepted friendships, and when each player was last
-- on the site (shown to their friends as "Online now" or "Last seen ...").
CREATE TABLE friend_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE (from_id, to_id)
);
CREATE INDEX idx_friend_requests_to ON friend_requests(to_id, created_at);

-- One row per pair of friends, lower user id first.
CREATE TABLE friendships (
  user_a     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX idx_friendships_b ON friendships(user_b);

ALTER TABLE users ADD COLUMN last_seen_at INTEGER;
