-- "Become a sponsor" applications sent from the Sponsors page. Anyone can apply (logged in or not);
-- site admins see them on the Sponsors page's Manage tab and approve (which adds the sponsor, logo
-- included) or decline (which deletes the application). The logo waits here until approval.
CREATE TABLE sponsor_applications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,              -- sponsor / company name
  url           TEXT NOT NULL,              -- their website (http or https)
  offer         TEXT NOT NULL,              -- what they're willing to offer
  contact_email TEXT NOT NULL,              -- so admins can reply
  discord       TEXT NOT NULL DEFAULT '',
  logo_type     TEXT,                       -- image/png, image/jpeg or image/webp
  logo_data     TEXT,                       -- base64
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,  -- who applied, when logged in
  created_at    INTEGER NOT NULL
);
CREATE INDEX sponsor_applications_created ON sponsor_applications(created_at);
