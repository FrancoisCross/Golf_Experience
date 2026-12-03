-- Majors and Stableford points, for the club champs leaderboard.
-- Never edit this file once it has been applied: add a new numbered migration instead.

-- A Major counts 1.5 times on the leaderboard; every other game is a normal game.
ALTER TABLE games ADD COLUMN major BOOLEAN NOT NULL DEFAULT FALSE;

-- Each player's Stableford points for a game, typed in by an organiser afterwards
-- (from the scoring app or the score cards). NULL means not entered yet.
ALTER TABLE bookings ADD COLUMN points INTEGER CHECK (points BETWEEN 0 AND 99);
ALTER TABLE guests ADD COLUMN points INTEGER CHECK (points BETWEEN 0 AND 99);
