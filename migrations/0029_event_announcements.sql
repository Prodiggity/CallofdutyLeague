-- Announcements on a league's (or tournament's) event page. The host, a site admin or one of the
-- event's admins posts, edits and deletes them; everyone (logged out too) can read them, newest
-- first, on the event's Announcements tab. Posting one can notify every player on the event's teams.
CREATE TABLE event_announcements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id   INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at  INTEGER
);
CREATE INDEX idx_event_announcements_event ON event_announcements(event_id, created_at);
