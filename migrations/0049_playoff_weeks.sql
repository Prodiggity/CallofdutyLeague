-- League playoff weeks. Playoffs have their own weeks (Playoff week 1, 2, ...) that start after
-- league play. playoff_weeks is JSON { "<round key>": week }, where a round key is W1, W2 (winners
-- bracket / single elimination), L1, L2 (losers bracket), GF1 or GF2 (grand final and its reset).
-- The host can put several rounds in the same week. Rounds not listed use the default: one round
-- per week, each in the week after the rounds that feed it.
ALTER TABLE events ADD COLUMN playoff_weeks TEXT;
-- When playoff week 1 starts, set when the bracket is drawn: the end of the last league week, or the
-- moment the bracket was drawn if league play ran late.
ALTER TABLE events ADD COLUMN playoffs_at INTEGER;
