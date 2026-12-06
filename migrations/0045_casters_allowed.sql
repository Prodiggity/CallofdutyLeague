-- "Casters allowed" on leagues and tournaments (create form and Host tools).
-- When on, players with the Caster badge see "Request to cast" on the event's matches (and on its
-- whole-event casts that need a caster). The host or an event admin approves or declines each request.
-- When off, casters can't ask; the host can still set up casts and pick casters themselves.
-- Off for existing events and by default (the host switches it on).
ALTER TABLE events ADD COLUMN casters_allowed INTEGER NOT NULL DEFAULT 0;

-- A caster's request to cast one match (match_id) or to join a whole-event cast (cast_id).
-- Pending until the host or an event admin approves (the caster is added to the match's cast, which is
-- created if needed) or declines it. A caster can withdraw a pending request (the row is deleted).
-- A declined request stays, so the same caster can't keep asking for the same match.
CREATE TABLE cast_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  match_id    INTEGER REFERENCES matches(id) ON DELETE CASCADE,
  cast_id     INTEGER REFERENCES casts(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note        TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | declined
  created_at  INTEGER NOT NULL,
  decided_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at  INTEGER
);
CREATE UNIQUE INDEX cast_requests_match ON cast_requests(user_id, match_id) WHERE match_id IS NOT NULL;
CREATE UNIQUE INDEX cast_requests_cast ON cast_requests(user_id, cast_id) WHERE cast_id IS NOT NULL;
CREATE INDEX cast_requests_event ON cast_requests(event_id, status);
