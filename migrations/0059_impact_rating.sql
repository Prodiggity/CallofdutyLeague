-- Impact rating: one number per player per map, 1.00 = the average player in that map's lobby.
-- Worked out when a match's stats are confirmed (src/impact.ts, which explains the formula).
ALTER TABLE player_map_stats ADD COLUMN rating REAL;

-- Ratings for stats confirmed before this column existed. Same formula as src/impact.ts.
UPDATE player_map_stats AS p SET rating = ROUND(
    (CASE p.mode WHEN 'snd' THEN 0.35 ELSE 0.3 END) * MIN(3.0, (p.kills + 2.0) / (l.ak + 2.0))
  + (CASE p.mode WHEN 'snd' THEN 0.3 ELSE 0.2 END)  * MIN(3.0, (l.ad + 2.0) / (p.deaths + 2.0))
  + 0.2 * MIN(3.0, (p.damage + 200.0) / (l.adm + 200.0))
  + (CASE p.mode WHEN 'snd' THEN 0.15 ELSE 0.3 END) * MIN(3.0,
      (CASE p.mode WHEN 'hardpoint' THEN COALESCE(p.hill_time, 0) WHEN 'hijack' THEN COALESCE(p.obj_time, 0)
         ELSE COALESCE(p.plants, 0) + COALESCE(p.defuses, 0) END + (CASE p.mode WHEN 'snd' THEN 0.5 ELSE 10.0 END))
      / (l.ao + (CASE p.mode WHEN 'snd' THEN 0.5 ELSE 10.0 END))),
  3)
FROM (
  SELECT match_id, map_no, AVG(kills * 1.0) AS ak, AVG(deaths * 1.0) AS ad, AVG(damage * 1.0) AS adm,
         AVG(CASE mode WHEN 'hardpoint' THEN COALESCE(hill_time, 0) WHEN 'hijack' THEN COALESCE(obj_time, 0)
               ELSE COALESCE(plants, 0) + COALESCE(defuses, 0) END * 1.0) AS ao
    FROM player_map_stats GROUP BY match_id, map_no
) AS l
WHERE l.match_id = p.match_id AND l.map_no = p.map_no;
