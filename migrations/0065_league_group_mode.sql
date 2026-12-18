-- Leagues: how teams are put into groups (Richard, 2026-12-18).
-- 'random' (default): dealt into groups at random when the host starts the league.
-- 'manual': the host (or an event admin) picks each team's group on the Teams tab before the start
-- (stored in event_teams.group_no); teams left without a group are dealt at random into the smallest groups.
ALTER TABLE events ADD COLUMN group_mode TEXT NOT NULL DEFAULT 'random';
