-- Hosting rights are now separate for leagues and tournaments. Players who could host before keep both.
-- (users.can_host is no longer used.)
ALTER TABLE users ADD COLUMN can_host_leagues INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN can_host_tournaments INTEGER NOT NULL DEFAULT 0;
UPDATE users SET can_host_leagues = 1, can_host_tournaments = 1 WHERE can_host = 1;
