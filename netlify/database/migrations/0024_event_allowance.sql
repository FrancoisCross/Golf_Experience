-- An event's handicap allowance: the % of each player's course handicap they play off, chosen on the event form.
-- Empty (NULL) means the format's usual allowance, as the scoring app has it (95% for Stableford).
ALTER TABLE games ADD COLUMN allowance SMALLINT CHECK (allowance BETWEEN 0 AND 100);
