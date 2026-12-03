-- Minor tournaments: a tournament a league host adds inside one of their leagues (usually a
-- season of a series). It is still a normal tournament with its own sign-ups and bracket, but it
-- belongs to that league season: it shows on the league's Minors tab and the series page, and its
-- winners are listed with that season's champions. With league_teams_only on, only teams playing in
-- that league season can sign up (for a 1v1 minor: players on those teams).
ALTER TABLE events ADD COLUMN parent_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL;
ALTER TABLE events ADD COLUMN league_teams_only INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_events_parent ON events(parent_event_id);
