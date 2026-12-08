-- Partnered hosts whose leagues are linked from the top menu (next to the site's own league tab).
-- Each one opens the Leagues page filtered to that host (/leagues?host=<username>). Only players who
-- are still partnered hosts are shown, so removing a partner drops them from the menu on its own.
CREATE TABLE site_menu_partners (
  user_id  INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0
);

-- Menu text for the partner leagues dropdown (empty = "Partner Leagues").
ALTER TABLE site_menu ADD COLUMN partners_label TEXT NOT NULL DEFAULT '';
