-- Leagues: how many matches each team plays per week (Richard, 2026-12-22), set in Host tools > Matches
-- per week. NULL = the older way: rounds spread over events.weeks, or one round a week. Setting it
-- clears events.weeks, because the number of weeks then follows from the number of rounds.
ALTER TABLE events ADD COLUMN matches_per_week INTEGER;
