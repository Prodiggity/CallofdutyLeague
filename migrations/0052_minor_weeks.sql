-- Minor weeks (Richard, 2026-12-08). A league can pause for a week so a minor tournament is played
-- between two league weeks. minor_weeks is a JSON list of week numbers that are followed by a
-- minor week, e.g. [3] = week 1, 2, 3, minor week, week 4, ... Later weeks and the playoffs move
-- back 7 days for each minor week before them.
ALTER TABLE events ADD COLUMN minor_weeks TEXT;
-- Per-group minors: a seeding minor can be split into one bracket per league group, all played at
-- the same time. minor_group is the league group a bracket is for, and minor_set the id of the
-- first bracket of the set (Group 1), so the brackets are shown and started together.
ALTER TABLE events ADD COLUMN minor_group INTEGER;
ALTER TABLE events ADD COLUMN minor_set INTEGER;
