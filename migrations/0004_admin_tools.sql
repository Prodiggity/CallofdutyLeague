-- The site owner (the first admin). Other admins can't ban, delete or demote the owner.
ALTER TABLE users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0;
-- Only the original admin account exists so far, so it becomes the owner. Tied to the account id, not the username.
UPDATE users SET is_owner = 1 WHERE is_admin = 1;

-- Bans. banned_until is a timestamp (ms); a far-future value means permanent.
ALTER TABLE users ADD COLUMN banned_until INTEGER;
ALTER TABLE users ADD COLUMN ban_reason TEXT;

-- Email addresses that can't be used to sign up. Removing a row lifts the ban.
CREATE TABLE banned_emails (
  email      TEXT PRIMARY KEY COLLATE NOCASE,
  reason     TEXT NOT NULL DEFAULT '',
  banned_by  TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
