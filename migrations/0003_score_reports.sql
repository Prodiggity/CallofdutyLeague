-- Captains report their own match scores. The first captain's report waits for the other captain
-- to confirm it. If the other captain reports a different score, the match is flagged as disputed
-- for the host or an admin to settle.
ALTER TABLE matches ADD COLUMN report_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE matches ADD COLUMN report_score1 INTEGER;
ALTER TABLE matches ADD COLUMN report_score2 INTEGER;
ALTER TABLE matches ADD COLUMN report_at INTEGER;
-- The other captain's differing score, when there is a dispute.
ALTER TABLE matches ADD COLUMN counter_score1 INTEGER;
ALTER TABLE matches ADD COLUMN counter_score2 INTEGER;
ALTER TABLE matches ADD COLUMN disputed INTEGER NOT NULL DEFAULT 0;
