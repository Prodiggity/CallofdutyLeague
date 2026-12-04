-- Featured stream mode (Admin page > Featured Twitch stream): 'random' (a weekly random pick from live
-- players, the original behaviour) or 'manual' (an admin hand-picks a Twitch channel, a player's or not).
-- manual_* is the hand-picked channel, the player it belongs to (if any) and whether Twitch says it's live.
-- While it's offline the home page fills in with a live player until it's back (Richard's choice).
ALTER TABLE twitch_state ADD COLUMN mode TEXT NOT NULL DEFAULT 'random';
ALTER TABLE twitch_state ADD COLUMN manual_channel TEXT;
ALTER TABLE twitch_state ADD COLUMN manual_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE twitch_state ADD COLUMN manual_live_at INTEGER;
ALTER TABLE twitch_state ADD COLUMN manual_title TEXT;
ALTER TABLE twitch_state ADD COLUMN manual_game TEXT;
ALTER TABLE twitch_state ADD COLUMN manual_set_at INTEGER;
ALTER TABLE twitch_state ADD COLUMN manual_set_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
