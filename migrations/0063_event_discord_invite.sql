-- Host's own Discord server invite on a league or tournament (Richard, 2026-12-18).
-- Stored as a clean https://discord.gg/<code> link (see src/discordinvite.ts), or NULL for none.
-- Shown as a "Join Discord" button in the event page header and a Discord row on the Overview tab.
-- New series seasons copy it; a minor's create form starts with its league's link.
ALTER TABLE events ADD COLUMN discord_invite TEXT;
