-- "Casters allowed" on leagues and tournaments (create form and Host tools).
-- When on, either team's owner, captain or coach can "Request a caster" for their match once it has a date
-- and time: it shows on the Watch page as "Caster wanted" and the first caster to accept casts it.
-- When off, only the host and event admins can ask for a caster. Off by default.
ALTER TABLE events ADD COLUMN casters_allowed INTEGER NOT NULL DEFAULT 0;
