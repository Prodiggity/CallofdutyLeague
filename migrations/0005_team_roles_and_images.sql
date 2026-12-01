-- Team owner: the player who created the team. The owner manages the team, sets the active roster
-- and picks the captain and coach. Existing teams: the current captain becomes the owner.
ALTER TABLE teams ADD COLUMN owner_id INTEGER REFERENCES users(id);
UPDATE teams SET owner_id = captain_id;
-- Coach (optional). captain_id stays and is now a title the owner hands out.
ALTER TABLE teams ADD COLUMN coach_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- Active roster: 'starter', 'sub', or NULL (on the team but not on the active roster).
ALTER TABLE team_members ADD COLUMN roster_role TEXT CHECK (roster_role IN ('starter','sub'));

-- Profile pictures and team logos. *_at is when the image last changed (also used to refresh caches).
ALTER TABLE users ADD COLUMN avatar_at INTEGER;
ALTER TABLE teams ADD COLUMN logo_at INTEGER;
CREATE TABLE images (
  kind         TEXT NOT NULL CHECK (kind IN ('user','team')),
  ref_id       INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  data         TEXT NOT NULL, -- base64
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
