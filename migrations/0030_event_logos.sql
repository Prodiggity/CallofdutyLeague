-- Logos for leagues, tournaments and host series. Stored in the images table like profile pictures
-- and team logos, so the table's kind check is widened (SQLite can't change a CHECK in place, so the
-- table is rebuilt with its rows copied over).
CREATE TABLE images_new (
  kind         TEXT NOT NULL CHECK (kind IN ('user','team','event','series')),
  ref_id       INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  data         TEXT NOT NULL, -- base64
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
INSERT INTO images_new (kind, ref_id, content_type, data, updated_at)
  SELECT kind, ref_id, content_type, data, updated_at FROM images;
DROP TABLE images;
ALTER TABLE images_new RENAME TO images;

-- When the logo last changed (NULL = no logo). An event without its own logo shows its series' logo.
ALTER TABLE events ADD COLUMN logo_at INTEGER;
ALTER TABLE series ADD COLUMN logo_at INTEGER;
