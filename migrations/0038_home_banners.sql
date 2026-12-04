-- Home page side banners: pictures beside the home page content (below it on phones), each linking
-- to a web address. Site admins (and Staff roles with the "banners" permission) add, edit, reorder
-- and remove them on the Admin page. Pictures live in the images table (kind 'banner'), so its kind
-- check is widened again (table rebuilt, rows copied).
CREATE TABLE images_new (
  kind         TEXT NOT NULL CHECK (kind IN ('user','team','event','series','sponsor','banner')),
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

CREATE TABLE home_banners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,              -- what the banner shows (used as the picture's alt text)
  url         TEXT NOT NULL,              -- where it links (http or https only)
  position    INTEGER NOT NULL DEFAULT 0, -- display order, lowest first (top of the column)
  image_at    INTEGER,                    -- when the picture last changed (NULL = no picture yet, not shown)
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);
CREATE INDEX home_banners_position ON home_banners(position, id);
