-- League options: groups, planned length in weeks, and playoffs after league play.
ALTER TABLE events ADD COLUMN groups INTEGER NOT NULL DEFAULT 1;
ALTER TABLE events ADD COLUMN weeks INTEGER;
-- 'none', 'single' (single elimination) or 'double' (double elimination)
ALTER TABLE events ADD COLUMN playoff_format TEXT NOT NULL DEFAULT 'none';
-- How many teams from each group start in the winners bracket, and (double elimination) in the losers bracket.
ALTER TABLE events ADD COLUMN playoff_wb_per_group INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN playoff_lb_per_group INTEGER NOT NULL DEFAULT 0;
-- Double elimination: play a second grand final if the losers-bracket team wins the first.
ALTER TABLE events ADD COLUMN playoff_reset INTEGER NOT NULL DEFAULT 1;
-- NULL before start; 'group' during league play; 'playoffs' once the playoff bracket exists.
ALTER TABLE events ADD COLUMN phase TEXT;
-- max_teams = 0 now means no limit.

ALTER TABLE event_teams ADD COLUMN group_no INTEGER;

-- Match details for groups and playoff brackets.
ALTER TABLE matches ADD COLUMN stage TEXT;      -- NULL (older events), 'group' or 'playoff'
ALTER TABLE matches ADD COLUMN group_no INTEGER;
ALTER TABLE matches ADD COLUMN week INTEGER;
ALTER TABLE matches ADD COLUMN pkey TEXT;       -- playoff match name, e.g. 'W1-0', 'L3-1', 'GF1'
ALTER TABLE matches ADD COLUMN bracket TEXT;    -- 'W', 'L' or 'GF'
ALTER TABLE matches ADD COLUMN bround INTEGER;  -- round number inside its bracket
ALTER TABLE matches ADD COLUMN label TEXT;
ALTER TABLE matches ADD COLUMN team1_src TEXT;  -- where a playoff slot's team comes from: 'W:<pkey>' winner, 'L:<pkey>' loser
ALTER TABLE matches ADD COLUMN team2_src TEXT;
