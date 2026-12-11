-- Site Discord posts (Admin > Site settings > Discord): new scrims, free agents and sponsors post in
-- the site's own Discord server, plus a pinned sponsor list. The channels live in app_state
-- (site_discord, site_discord_routes, site_sponsor_pin); queued posts use discord_outbox kind 'site'.

-- One row per thing posted, so the post can be edited later (scrim taken or cancelled, free agent
-- no longer looking) and a free agent who switches "Looking for team" off and on isn't posted again
-- within a day.
CREATE TABLE discord_site_posts (
  kind       TEXT NOT NULL,    -- 'scrims' | 'freeagents' | 'sponsors'
  ref_id     INTEGER NOT NULL, -- scrim, user or sponsor id
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  posted_at  INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
