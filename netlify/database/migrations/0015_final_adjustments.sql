-- The final game of the year and its handicap adjustments. An organiser marks one event a year as the final game
-- (games.final). For that game the members ranked on the club champs leaderboard before it get extra strokes on
-- their course handicap, by rank, from the year's adjustments table: 4 for 1st, 3 for 2nd and 3rd, 2 for 4th to 6th,
-- 1 for 7th to 10th. Like the points table (migration 0007), there is a table for each year it was changed in, and a
-- year uses its own or else the latest earlier year's; the club's table is stored for 2000. Ranks after the last row
-- get nothing. Members' Handicap Indexes don't change.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN final BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE adjust_table (
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  place INTEGER NOT NULL CHECK (place BETWEEN 1 AND 200),
  strokes INTEGER NOT NULL CHECK (strokes BETWEEN 0 AND 18),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  PRIMARY KEY (year, place)
);

INSERT INTO adjust_table (year, place, strokes) VALUES
  (2000, 1, 4), (2000, 2, 3), (2000, 3, 3), (2000, 4, 2), (2000, 5, 2),
  (2000, 6, 2), (2000, 7, 1), (2000, 8, 1), (2000, 9, 1), (2000, 10, 1);
