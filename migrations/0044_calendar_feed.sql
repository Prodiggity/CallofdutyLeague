-- My Schedule (/schedule): each player's private calendar feed address. The token is the only thing
-- (0043 is the home banner sides change, PR #64.)
-- that protects the feed (calendar apps can't log in), so it's long and random, and the player can
-- reset it to cut off old subscriptions. NULL until they first turn the feed on. See src/calendar.ts.
ALTER TABLE users ADD COLUMN calendar_token TEXT;
CREATE UNIQUE INDEX idx_users_calendar_token ON users(calendar_token) WHERE calendar_token IS NOT NULL;
