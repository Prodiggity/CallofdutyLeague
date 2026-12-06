-- Send each type of Discord alert to its own channel (team Manage, event Discord box, 8s Manage).
-- discord_routes is JSON: { "<type>": "off" | "ch:<guild>:<channel>|<label>" }. A type that isn't
-- listed uses the main channel (discord_webhook), so existing setups keep posting everything there.
-- 8s keeps its routes in app_state under 'eights_routes'.
ALTER TABLE teams ADD COLUMN discord_routes TEXT;
ALTER TABLE events ADD COLUMN discord_routes TEXT;
-- Which type each queued alert is (NULL for alerts queued before this, which use the main channel).
ALTER TABLE discord_outbox ADD COLUMN alert_type TEXT;
