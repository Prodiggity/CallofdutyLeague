-- Custom share links for leagues and tournaments (Richard, 2026-12-18): the host picks a name such as
-- "CarolinaReignLeague" and the event opens at crownedarena.com/CarolinaReignLeague.
-- Stored as typed (for display); unique ignoring capitals. NULL = no custom link (the short /e/<id> link still works).
-- See src/eventlink.ts for the rules and the names that can't be used (site pages).
ALTER TABLE events ADD COLUMN slug TEXT;
CREATE UNIQUE INDEX idx_events_slug ON events(slug COLLATE NOCASE) WHERE slug IS NOT NULL;
