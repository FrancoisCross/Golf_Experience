-- Events play off 100% of each player's course handicap unless the event form chooses another allowance (December
-- 2026, the owner's rule): an empty games.allowance now means 100%, not the format's usual one. Events already played,
-- started or closed keep the allowance they were played off: the format's usual one (the scoring app's GAMES "allow";
-- the formats it has at 100% and the shared-ball formats stay empty).
UPDATE games SET allowance = CASE format
    WHEN 'stroke' THEN 95 WHEN 'stableford' THEN 95 WHEN 'modsf' THEN 95 WHEN 'parbogey' THEN 95 WHEN 'maxscore' THEN 95
    WHEN 'better_ball' THEN 90 WHEN 'nassau' THEN 90
    WHEN 'best_balls' THEN 85 WHEN 'yellow' THEN 85 WHEN 'shamble' THEN 85
  END
WHERE allowance IS NULL
  AND (play_date < CURRENT_DATE OR round_closed_at IS NOT NULL OR EXISTS (SELECT 1 FROM scores s WHERE s.game_id = games.id));
