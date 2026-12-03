-- Leagues: how many times teams in a group play each other (1 = single round robin, 2 = double, up
-- to 4). Each extra time round swaps which team is listed first. Weeks still spread all the rounds.
ALTER TABLE events ADD COLUMN round_robins INTEGER NOT NULL DEFAULT 1;
