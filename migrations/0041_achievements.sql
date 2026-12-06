-- Achievements: badges for milestones (no XP). Which ones exist lives in src/achievements.ts;
-- this keeps who unlocked what and when. Older results count: players are checked when they load
-- a page, when their profile is viewed and after their matches finish.
CREATE TABLE user_achievements (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement TEXT NOT NULL,
  earned_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, achievement)
);
CREATE INDEX idx_user_achievements_key ON user_achievements (achievement);

-- Last time the player's achievements were checked (page loads check at most every 5 minutes).
ALTER TABLE users ADD COLUMN achievements_checked_at INTEGER;
