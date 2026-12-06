-- Streamer and caster hub (/watch): casts of league and tournament matches, or of a whole event (e.g. "Finals day").
-- (0041 is left free for the achievements work being built at the same time.)
--
-- A cast is one stream of one match (match_id set) or of an event (match_id NULL, title and starts_at set).
-- The host, event admins and site admins can feature a match or event for casting and assign casters;
-- players with the Caster badge can claim a match themselves or join a featured one.
-- channel: the Twitch channel to watch (NULL = the first caster's own Twitch). stream_url: a YouTube or Kick
-- link instead of Twitch. live_at: last time Twitch said `channel` was live (the 5-minute Twitch check).
-- starts_at: when the cast starts; for matches with an agreed match time, that time is used instead.
CREATE TABLE casts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  match_id    INTEGER REFERENCES matches(id) ON DELETE CASCADE,
  title       TEXT,
  starts_at   INTEGER,
  channel     TEXT,
  stream_url  TEXT,
  live_at     INTEGER,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX casts_match ON casts(match_id) WHERE match_id IS NOT NULL;
CREATE INDEX casts_event ON casts(event_id);

-- The casters on a cast (up to 3), in the order they joined: the first one's Twitch is the default stream.
CREATE TABLE cast_casters (
  cast_id   INTEGER NOT NULL REFERENCES casts(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  added_at  INTEGER NOT NULL,
  PRIMARY KEY (cast_id, user_id)
);
CREATE INDEX cast_casters_user ON cast_casters(user_id);
