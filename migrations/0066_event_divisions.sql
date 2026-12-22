-- Skill divisions (Richard, 2026-12-22): from the create form a host can make several leagues or tournaments
-- at once under one name, one per division, with division names they choose ("Winter League - Gold",
-- "Winter League - Silver"). Each division is its own event with its own sign-ups, standings and settings.
-- division: the host's name for it. division_set: the same random id on every event made together, so their
-- pages link to each other. Both NULL for events without divisions. Only set at creation (src/divisions.ts).
ALTER TABLE events ADD COLUMN division TEXT;
ALTER TABLE events ADD COLUMN division_set TEXT;
CREATE INDEX idx_events_division_set ON events(division_set) WHERE division_set IS NOT NULL;
