-- A player's own alerts by type (Settings > Discord). discord_alert_routes is JSON like the team and
-- event routes: { "<type>": "off" | "ch:<guild>:<channel>|<label>" }. A type that isn't listed posts
-- in discord_alert_channel, so players who already picked a channel keep getting everything there.
ALTER TABLE users ADD COLUMN discord_alert_routes TEXT;
