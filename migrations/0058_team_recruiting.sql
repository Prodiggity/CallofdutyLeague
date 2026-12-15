-- Team recruiting posts (Free Agents page, "Teams recruiting" tab): a team owner posts which roles
-- the team needs (SMG / AR / Flex), an optional platform and a note. Free agents whose role and
-- platform match get one notification per post; players can say they're interested.

CREATE TABLE recruit_posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id    INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  roles      TEXT NOT NULL,              -- ",smg,ar," (one or more of smg, ar, flex)
  platform   TEXT,                       -- playstation | xbox | pc, NULL = any platform
  note       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'open', -- open | filled | closed
  notified   INTEGER NOT NULL DEFAULT 0, -- how many free agents were notified
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at  INTEGER
);
CREATE INDEX idx_recruit_posts_open ON recruit_posts(status, created_at);
CREATE INDEX idx_recruit_posts_team ON recruit_posts(team_id, created_at);

-- Players who pressed "I'm interested" on a post (the team owner is notified once per player).
CREATE TABLE recruit_interest (
  post_id    INTEGER NOT NULL REFERENCES recruit_posts(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);
