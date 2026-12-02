-- Discord alerts and tournament check-in.

-- ---- Discord ----
-- A player's linked Discord account (from "Connect Discord" in Settings). Linked players are
-- @mentioned in their team's and event's Discord channels, and get their site notifications as
-- Discord DMs from the site's bot (discord_dm = 1, the default) when the bot is set up.
ALTER TABLE users ADD COLUMN discord_id TEXT;
ALTER TABLE users ADD COLUMN discord_name TEXT;
ALTER TABLE users ADD COLUMN discord_dm INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN discord_msg INTEGER NOT NULL DEFAULT 1; -- 1 = also DM them when someone messages them on the site
ALTER TABLE users ADD COLUMN discord_channel TEXT; -- the bot's DM channel with them, saved after the first DM
CREATE UNIQUE INDEX idx_users_discord ON users (discord_id) WHERE discord_id IS NOT NULL;

-- Channel webhooks ("id/token" from a Discord webhook URL): a team's own channel, and an event's
-- channel run by the host.
ALTER TABLE teams ADD COLUMN discord_webhook TEXT;
ALTER TABLE events ADD COLUMN discord_webhook TEXT;

-- Messages waiting to be posted to Discord. kind: 'team' (target = team id, its webhook),
-- 'event' (target = event id, its webhook) or 'user' (target = user id, a bot DM).
-- claimed_at is set when a sender picks a row up, so each message goes out once.
CREATE TABLE discord_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  target_id  INTEGER NOT NULL,
  event_id   INTEGER,
  message    TEXT NOT NULL,
  link       TEXT NOT NULL DEFAULT '',
  mention    INTEGER NOT NULL DEFAULT 1, -- 1 = @mention the linked players it's for
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  tries      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_discord_outbox_waiting ON discord_outbox (id) WHERE claimed_at IS NULL;

-- One-time codes for the "Connect Discord" round trip (10 minutes).
CREATE TABLE discord_link_states (
  state      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

-- Small site-wide values: the last notification sent on as a Discord DM, and the site's address
-- for links in Discord messages (remembered from the last request).
CREATE TABLE app_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO app_state (key, value) VALUES ('discord_dm_cursor', CAST(COALESCE((SELECT MAX(id) FROM notifications), 0) AS TEXT));

-- ---- Tournament check-in ----
-- checkin_minutes: 0 = off, else check-in opens this many minutes before starts_at and closes at
-- starts_at. Teams that haven't checked in are dropped when the host starts the tournament.
ALTER TABLE events ADD COLUMN checkin_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN checkin_opened_at INTEGER;   -- "check-in is open" alerts sent
ALTER TABLE events ADD COLUMN checkin_reminded_at INTEGER; -- "5 minutes left" alerts sent
ALTER TABLE events ADD COLUMN checkin_closed_at INTEGER;   -- "check-in closed, start now" alert to the host sent
ALTER TABLE event_teams ADD COLUMN checked_in_at INTEGER;
ALTER TABLE event_teams ADD COLUMN checked_in_by INTEGER;
