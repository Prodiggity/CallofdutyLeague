-- Leagues: "Sign-ups need host approval". When on, a team's sign-up waits here as "Pending" until the
-- host or an event admin approves it (it then moves into event_teams) or declines it (the row is
-- removed). Pending teams aren't official: they don't count toward the team limit and aren't placed
-- in groups when the league starts.
ALTER TABLE events ADD COLUMN signup_approval INTEGER NOT NULL DEFAULT 0;

CREATE TABLE event_signup_requests (
  event_id     INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  team_id      INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  requested_by INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, team_id)
);
CREATE INDEX idx_signup_requests_team ON event_signup_requests(team_id);
