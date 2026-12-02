-- Preferred roles are now SMG, AR or Flex only. Clear any removed role a player picked.
UPDATE users SET play_role = NULL WHERE play_role IN ('sniper', 'objective', 'support');
