-- Partnered hosts. Set by the site owner or an admin in a player's Manage panel on the Admin page.
-- A partner can host both leagues and tournaments (on top of the separate "Can host" checkboxes,
-- which are left as they were, so removing partner status falls back to them). Partners get a
-- "Partner" badge on their profile, and their events and series show a Partner badge and are listed
-- first on the Leagues and Tournaments pages.
ALTER TABLE users ADD COLUMN is_partner INTEGER NOT NULL DEFAULT 0;
