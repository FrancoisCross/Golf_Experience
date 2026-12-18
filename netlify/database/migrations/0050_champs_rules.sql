-- The club champs' rules for a year (December 2026, the owner asked: they were fixed in the code): how many of a member's
-- best games count (the average is the total divided by it), how many games they must play to qualify, and the points for
-- the Pink Scooter, in hundredths. The admin sets them on the club page's Admin › Club champs. As with the points table, a
-- year without its own uses the latest earlier year's, so a change never moves an earlier year's leaderboard.
CREATE TABLE champs_rules (
  year INTEGER PRIMARY KEY,
  best_of INTEGER NOT NULL CHECK (best_of BETWEEN 1 AND 60),
  min_games INTEGER NOT NULL CHECK (min_games BETWEEN 1 AND 60),
  pink_points INTEGER NOT NULL CHECK (pink_points >= 0),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO champs_rules (year, best_of, min_games, pink_points) VALUES (2000, 7, 5, 100);
