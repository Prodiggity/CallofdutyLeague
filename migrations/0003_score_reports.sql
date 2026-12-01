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

-- Event admins: players a host picks to help run one league or tournament. They can start it,
-- remove teams, and set or settle scores for that event only. They can't host events themselves.
CREATE TABLE event_admins (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by INTEGER NOT NULL REFERENCES users(id),
  added_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX idx_event_admins_user ON event_admins(user_id);

-- On-site notifications (e.g. a disputed score for the host and event admins).
CREATE TABLE notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id   INTEGER REFERENCES events(id) ON DELETE CASCADE,
  message    TEXT NOT NULL,
  link       TEXT NOT NULL DEFAULT '',
  read_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_notifications_user ON notifications(user_id, read_at, created_at);
