-- Footer pages: About (text admins edit), Contact Us (messages kept for admins, since the site
-- doesn't send email yet) and Apply (players apply to host events or to become a partnered host).

-- Editable site pages. Only 'about' for now.
CREATE TABLE site_pages (
  slug       TEXT PRIMARY KEY,
  content    TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);
INSERT INTO site_pages (slug, content, updated_at, updated_by) VALUES ('about',
'# Who we are
We are a home for amateur Call of Duty players who want real competition: leagues, tournaments and scrims, all run on the official CDL competitive settings.

# What you can do here
- Make a team, invite your friends and set your roster
- Sign up for leagues and tournaments run by our hosts
- Find a team (or players) on the Free Agents page
- Set up scrims with the Scrim Finder
- Build your record, trophies and ranking

# Want to run events?
Apply to host leagues or tournaments from the Apply page, linked at the bottom of every page.

# Questions?
Send us a message from the Contact Us page and an admin will get back to you.

This site is run by players and is not affiliated with Activision or the Call of Duty League.',
  CAST(strftime('%s','now') AS INTEGER) * 1000, NULL);

-- Contact Us messages. Anyone can send one (logged in or not); site admins read them on the
-- Contact page's Messages tab, mark them handled, or delete them. Replies are sent by admins themselves.
CREATE TABLE contact_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  discord     TEXT NOT NULL DEFAULT '',
  topic       TEXT NOT NULL,
  message     TEXT NOT NULL,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,  -- who sent it, when logged in
  created_at  INTEGER NOT NULL,
  handled_at  INTEGER,
  handled_by  TEXT
);
CREATE INDEX contact_messages_created ON contact_messages(created_at);

-- Applications to host events ('host': leagues and/or tournaments) or to become a partnered host
-- ('partner'). Logged-in players only, one waiting application of each kind per player. Approve
-- ticks the matching rights on the player (as in the Admin page's Manage panel); either answer
-- notifies the player and removes the application.
CREATE TABLE host_applications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('host', 'partner')),
  leagues     INTEGER NOT NULL DEFAULT 0,
  tournaments INTEGER NOT NULL DEFAULT 0,
  about       TEXT NOT NULL,
  links       TEXT NOT NULL DEFAULT '',
  discord     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE (user_id, kind)
);
