-- Age check at sign-up. birth_date is the player's date of birth (YYYY-MM-DD), private: only full
-- admins see it (staff see the age). NULL for accounts made before this; they're asked on their next visit.
-- under_age_at: when an existing player entered a date of birth under the minimum age. The account
-- is locked (can't log in) until a full admin clears it on the Admin page.
ALTER TABLE users ADD COLUMN birth_date TEXT;
ALTER TABLE users ADD COLUMN under_age_at INTEGER;
