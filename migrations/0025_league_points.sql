-- League points (Richard's option B). scoring = 'points': each league match gives 15 for a clean
-- win (3-0, 4-0, or a forfeit win), 10 for any other win, 5 for losing by one map (2-3, 3-4) and
-- 0 for any other loss. Tables rank by points, then head-to-head, then map difference, then maps won.
-- scoring = 'wins' keeps the old table (wins, then map difference, then maps won); older leagues stay on it.
-- minor_bonus: minor tournaments in this league that count for seeding give bonus points
-- (1st 15, 2nd 10, 3rd/4th 5). minor_seeding marks such a minor: every league team is entered
-- automatically (no sign-ups; check-in still applies).
ALTER TABLE events ADD COLUMN scoring TEXT NOT NULL DEFAULT 'wins' CHECK (scoring IN ('wins', 'points'));
ALTER TABLE events ADD COLUMN minor_bonus INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN minor_seeding INTEGER NOT NULL DEFAULT 0;
