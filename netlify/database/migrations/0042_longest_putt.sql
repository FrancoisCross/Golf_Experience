-- Longest putt joins the usual challenges (December 2026, the owner asked), with the putter picture and no points to
-- start with (the admin sets them on Admin › Challenges). Left out if the admin already has a challenge of that name.
INSERT INTO challenges (name, icon)
  SELECT 'Longest putt', 'putter'
  WHERE NOT EXISTS (SELECT 1 FROM challenges WHERE LOWER(name) = 'longest putt' AND removed_at IS NULL);
