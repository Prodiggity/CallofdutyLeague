-- Tournament days: a tournament can be played over several days, with each bracket round on a day
-- (for example rounds 1 and 2 on Day 1, rounds 3 and 4 on Day 2). JSON, see src/tournamentdays.ts:
-- { "per_day": 2, "rounds": { "W3": 2 }, "starts": { "2": 1767225600000 } }. Null = one day.
ALTER TABLE events ADD COLUMN tournament_days TEXT;
