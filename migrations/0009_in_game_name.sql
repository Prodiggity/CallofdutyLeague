-- Each player's in-game name (e.g. their Activision ID), so teams can check who is in the lobby.
-- Required for new accounts; older accounts are asked to add one before entering events.
ALTER TABLE users ADD COLUMN ign TEXT;
CREATE UNIQUE INDEX idx_users_ign ON users(ign COLLATE NOCASE) WHERE ign IS NOT NULL;
