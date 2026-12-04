-- Twitch streams on profiles and the home page's weekly featured stream.
-- twitch_embed: the player may be the home page's featured stream (on by default; switched off in
-- Settings > Public profile). Profiles only link to Twitch, they don't embed it. twitch_live_at: the last time Twitch said the channel was
-- live (the Worker asks Twitch every 5 minutes when the Twitch app keys are set), with its title and game.
ALTER TABLE users ADD COLUMN twitch_embed INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN twitch_live_at INTEGER;
ALTER TABLE users ADD COLUMN twitch_title TEXT;
ALTER TABLE users ADD COLUMN twitch_game TEXT;
CREATE INDEX users_twitch_live ON users(twitch_live_at);

-- One featured stream per week (weeks start Monday 00:00 UTC). Picked at random from players who are
-- live at the time; picked_by is the admin who re-picked it, or NULL when the site picked it.
CREATE TABLE featured_streams (
  week_start INTEGER PRIMARY KEY,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  picked_at  INTEGER NOT NULL,
  picked_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- The Twitch app access token (so it isn't fetched every 5 minutes) and when Twitch was last checked.
CREATE TABLE twitch_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  token            TEXT,
  token_expires_at INTEGER,
  checked_at       INTEGER,
  live_count       INTEGER,
  last_error       TEXT
);
INSERT INTO twitch_state (id) VALUES (1);
