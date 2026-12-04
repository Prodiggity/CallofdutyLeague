-- Site sponsors: shown on the public Sponsors page and in the scrolling sponsor bar at the bottom of
-- every page. Site admins add, edit, reorder and remove them. Each sponsor's logo is kept in the
-- images table (kind 'sponsor'), so its kind check is widened again (table rebuilt, rows copied).
CREATE TABLE images_new (
  kind         TEXT NOT NULL CHECK (kind IN ('user','team','event','series','sponsor')),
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

CREATE TABLE sponsors (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,              -- the sponsor's website (http or https only)
  blurb       TEXT NOT NULL DEFAULT '',   -- optional short line shown on the Sponsors page
  position    INTEGER NOT NULL DEFAULT 0, -- display order, lowest first
  logo_at     INTEGER,                    -- when the logo last changed (NULL = no logo yet)
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);
CREATE INDEX sponsors_position ON sponsors(position, id);
