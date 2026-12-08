-- "18+ only" events (Richard, 2026-12-08): when on, every player on a league team's active roster
-- (starters and subs), or every picked player in a tournament (the player in a 1v1), must be 18 or over.
-- Players with no date of birth on file don't count as 18+. (0052 is the minor weeks PR.)
ALTER TABLE events ADD COLUMN adults_only INTEGER NOT NULL DEFAULT 0;
