-- Public / private leagues and tournaments (Richard, 2026-12-15).
-- visibility: 'public' (default, listed everywhere) or 'private' (left out of the Leagues and Tournaments
-- lists, the home page, search and series pages; still open to anyone with the link, who can sign up).
-- public_at: optional time a private event goes public by itself (the cron flips it). Kept separate so a
-- future premium membership can give members early access to private events before public_at.
-- (0060 is left free for another open branch.)
ALTER TABLE events ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public';
ALTER TABLE events ADD COLUMN public_at INTEGER;
