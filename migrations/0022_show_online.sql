-- Players can hide their online status from friends (Settings > Profile). 1 = friends see "Online now" / "Last seen".
ALTER TABLE users ADD COLUMN show_online INTEGER NOT NULL DEFAULT 1;
