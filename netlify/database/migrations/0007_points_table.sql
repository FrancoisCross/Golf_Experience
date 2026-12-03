-- The club champs points table: the points each finishing place in a game earns towards the
-- leaderboard, for normal games and for Majors. Points are kept in hundredths: 4873 is 48.73.
-- There is a table for each year it was changed in. A year uses its own table, or else the latest earlier
-- year's, so changing the table for one year never changes an earlier year's leaderboard.
-- The club's table is stored for 2000, so every year uses it until an organiser changes it.
-- Places after the last row earn no points.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE points_table (
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  place INTEGER NOT NULL CHECK (place BETWEEN 1 AND 200),
  regular INTEGER NOT NULL CHECK (regular BETWEEN 0 AND 9999999),
  major INTEGER NOT NULL CHECK (major BETWEEN 0 AND 9999999),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  PRIMARY KEY (year, place)
);

INSERT INTO points_table (year, place, regular, major) VALUES
  (2000, 1, 50000, 60000),
  (2000, 2, 30000, 33000),
  (2000, 3, 19000, 21000),
  (2000, 4, 13500, 15000),
  (2000, 5, 11000, 12000),
  (2000, 6, 10000, 11000),
  (2000, 7, 9000, 10000),
  (2000, 8, 8500, 9400),
  (2000, 9, 8000, 8800),
  (2000, 10, 7500, 8200),
  (2000, 11, 7000, 7700),
  (2000, 12, 6500, 7200),
  (2000, 13, 6000, 6800),
  (2000, 14, 5700, 6400),
  (2000, 15, 5500, 6100),
  (2000, 16, 5300, 5900),
  (2000, 17, 5100, 5700),
  (2000, 18, 4900, 5500),
  (2000, 19, 4700, 5300),
  (2000, 20, 4500, 5100),
  (2000, 21, 4300, 4873),
  (2000, 22, 4100, 4647),
  (2000, 23, 3900, 4420),
  (2000, 24, 3700, 4193),
  (2000, 25, 3550, 4023),
  (2000, 26, 3400, 3853),
  (2000, 27, 3250, 3683),
  (2000, 28, 3100, 3513),
  (2000, 29, 2950, 3343),
  (2000, 30, 2800, 3173),
  (2000, 31, 2650, 3003),
  (2000, 32, 2500, 2833),
  (2000, 33, 2350, 2663),
  (2000, 34, 2200, 2493),
  (2000, 35, 2100, 2380),
  (2000, 36, 2000, 2267),
  (2000, 37, 1900, 2153),
  (2000, 38, 1800, 2040),
  (2000, 39, 1700, 1927),
  (2000, 40, 1600, 1813),
  (2000, 41, 1500, 1700),
  (2000, 42, 1400, 1587),
  (2000, 43, 1300, 1473),
  (2000, 44, 1200, 1360),
  (2000, 45, 1100, 1247),
  (2000, 46, 1050, 1190),
  (2000, 47, 1000, 1133),
  (2000, 48, 950, 1077),
  (2000, 49, 900, 1020),
  (2000, 50, 850, 963);
