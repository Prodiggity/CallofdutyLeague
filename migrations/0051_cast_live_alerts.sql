-- When the "🔴 LIVE NOW" alert went out for a cast, so it's sent once (cleared when its stream changes).
ALTER TABLE casts ADD COLUMN live_alerted_at INTEGER;
