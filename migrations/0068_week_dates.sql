-- Leagues: start dates the host picked for single weeks (Richard, 2026-12-24), set in Host tools > Week
-- dates. JSON { weeks: { "<week>": ms }, playoffs: { "<playoff week>": ms } }. A week without one starts 7
-- days after the week before it. NULL = no dates picked. See src/weekdates.ts.
ALTER TABLE events ADD COLUMN week_starts TEXT;
