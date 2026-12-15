-- Shareable cards: picture cards (a finished match, a trophy, a player's season recap) that a player
-- made on the site and chose to share. The browser draws the card; when a player posts it to Discord
-- or copies its share link, the picture is saved here so Discord (and any site the link is pasted
-- into) can show it. Each player keeps their 30 newest cards.
CREATE TABLE share_cards (
  token       TEXT PRIMARY KEY,         -- random, used in /c/<token> links
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('match', 'trophy', 'season')),
  title       TEXT NOT NULL,            -- e.g. "Reign 3-1 Titans" (shown in link previews)
  link        TEXT NOT NULL,            -- the site page the card is about, e.g. /match?id=12
  data        TEXT NOT NULL,            -- PNG, base64
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_share_cards_user ON share_cards (user_id, created_at);
