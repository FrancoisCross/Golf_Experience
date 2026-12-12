-- Challenge icons and match play points (December 2026, the owner asked).

-- Each challenge has an icon the admin chooses on Admin › Challenges, from the set both pages draw (CH_ICONS)
ALTER TABLE challenges ADD COLUMN icon TEXT NOT NULL DEFAULT 'trophy'
  CHECK (icon IN ('trophy', 'driver', 'pin', 'straight', 'ball', 'target', 'putter', 'star'));
UPDATE challenges SET icon = 'driver' WHERE LOWER(name) = 'longest drive';
UPDATE challenges SET icon = 'pin' WHERE LOWER(name) = 'nearest the pin';
UPDATE challenges SET icon = 'straight' WHERE LOWER(name) = 'straightest drive';

-- The points match play earns on the Match Play leaderboard, for a calendar year (a year without its own uses the
-- latest earlier year's), in hundredths like the points table's. A Match Play Knockout match won earns the figure for
-- its round, counted back from the final of its draw: earlier rounds, quarter-final, semi-final, a division's final, or
-- the knockout's overall final. A singles match play in an event earns the figure for a win or a halved match.
CREATE TABLE match_points (
  year INTEGER PRIMARY KEY CHECK (year BETWEEN 2000 AND 2100),
  ko_early INTEGER NOT NULL CHECK (ko_early BETWEEN 0 AND 10000000),
  ko_quarter INTEGER NOT NULL CHECK (ko_quarter BETWEEN 0 AND 10000000),
  ko_semi INTEGER NOT NULL CHECK (ko_semi BETWEEN 0 AND 10000000),
  ko_final INTEGER NOT NULL CHECK (ko_final BETWEEN 0 AND 10000000),
  ko_overall INTEGER NOT NULL CHECK (ko_overall BETWEEN 0 AND 10000000),
  win INTEGER NOT NULL CHECK (win BETWEEN 0 AND 10000000),
  halve INTEGER NOT NULL CHECK (halve BETWEEN 0 AND 10000000),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- A starting set the admin can change: 1, 2, 3, 5 and 8 for the knockout's rounds, 1 for a singles won and ½ halved
INSERT INTO match_points (year, ko_early, ko_quarter, ko_semi, ko_final, ko_overall, win, halve)
  VALUES (2000, 100, 200, 300, 500, 800, 100, 50);
