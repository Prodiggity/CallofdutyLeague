-- Account security: email verification, password reset links, rate limits and game IDs.

-- When the player proved they own their email address (null = not yet).
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;

-- One-time links sent by email (verify an address, reset a password) or made by an admin (reset).
-- Only a SHA-256 hash of the token is stored, like sessions.
CREATE TABLE account_tokens (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('verify', 'reset')),
  email      TEXT,              -- the address being verified (a changed email needs a new link)
  made_by    INTEGER,           -- admin who made a reset link by hand; null when it was emailed
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_account_tokens_user ON account_tokens(user_id, kind);

-- Simple fixed-window counters: e.g. "login:ip:1.2.3.4" may be hit N times until reset_at.
CREATE TABLE rate_limits (
  bucket   TEXT PRIMARY KEY,
  hits     INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE INDEX idx_rate_limits_reset ON rate_limits(reset_at);

-- Game IDs shown on profiles so opponents can check who is really playing. Each is unique.
ALTER TABLE users ADD COLUMN activision_id TEXT;
ALTER TABLE users ADD COLUMN psn_id TEXT;
ALTER TABLE users ADD COLUMN xbox_gamertag TEXT;
ALTER TABLE users ADD COLUMN battlenet_id TEXT;
ALTER TABLE users ADD COLUMN steam_id TEXT;
CREATE UNIQUE INDEX idx_users_activision_id ON users(activision_id COLLATE NOCASE) WHERE activision_id IS NOT NULL;
CREATE UNIQUE INDEX idx_users_psn_id ON users(psn_id COLLATE NOCASE) WHERE psn_id IS NOT NULL;
CREATE UNIQUE INDEX idx_users_xbox_gamertag ON users(xbox_gamertag COLLATE NOCASE) WHERE xbox_gamertag IS NOT NULL;
CREATE UNIQUE INDEX idx_users_battlenet_id ON users(battlenet_id COLLATE NOCASE) WHERE battlenet_id IS NOT NULL;
CREATE UNIQUE INDEX idx_users_steam_id ON users(steam_id COLLATE NOCASE) WHERE steam_id IS NOT NULL;
