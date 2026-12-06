-- Let the site's bot post alerts in a channel picked from a list, instead of pasting a webhook.
-- Team, event and 8s channels keep using their existing columns (teams.discord_webhook,
-- events.discord_webhook, app_state 'eights_webhook'): a value starting "ch:" is a bot channel
-- ("ch:<server id>:<channel id>|<label>"), anything else is a webhook ("id/token"). See src/discord.ts.

-- A player's own alert channel in a server they manage: their site notifications post there too (@mentioning them).
ALTER TABLE users ADD COLUMN discord_alert_channel TEXT;

-- Discord servers a linked player can manage (Manage Server or Administrator), saved when they
-- connect Discord. Only these servers are offered when picking a channel.
CREATE TABLE discord_user_guilds (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guild_id TEXT NOT NULL,
  name     TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, guild_id)
);
