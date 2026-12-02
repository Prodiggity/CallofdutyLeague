-- Match times (leagues), "your match is ready" (tournaments) and no-show reports.

-- When the host pressed Start. League week 1 begins at the later of this and starts_at.
ALTER TABLE events ADD COLUMN started_at INTEGER;
UPDATE events SET started_at = COALESCE(starts_at, created_at) WHERE status != 'registration';

-- When both teams in the match became known (tournaments: when the players were told it's ready).
ALTER TABLE matches ADD COLUMN ready_at INTEGER;
UPDATE matches SET ready_at = updated_at
 WHERE status = 'pending' AND is_bye = 0 AND team1_id IS NOT NULL AND team2_id IS NOT NULL;

-- League match time: the agreed day and time, and a proposal waiting for the other team.
ALTER TABLE matches ADD COLUMN sched_at INTEGER;
ALTER TABLE matches ADD COLUMN sched_prop_at INTEGER;
ALTER TABLE matches ADD COLUMN sched_prop_team INTEGER;

-- No-show: noshow_team_id says the OTHER team didn't show. That team has until noshow_deadline
-- to dispute, or it forfeits. noshow_disputed: 0 = waiting, 1 = disputed (host decides),
-- 2 = being forfeited right now (claimed by one request so it only happens once).
ALTER TABLE matches ADD COLUMN noshow_team_id INTEGER;
ALTER TABLE matches ADD COLUMN noshow_at INTEGER;
ALTER TABLE matches ADD COLUMN noshow_deadline INTEGER;
ALTER TABLE matches ADD COLUMN noshow_disputed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_matches_noshow ON matches (noshow_deadline) WHERE noshow_team_id IS NOT NULL;

-- A finished match that was won by forfeit: the team that forfeited.
ALTER TABLE matches ADD COLUMN forfeit_team_id INTEGER;
