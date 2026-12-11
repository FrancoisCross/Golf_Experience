-- The golf tour: a trip of a few days, Blue v Red. Organisers and the admin set it up: its dates (from and to), the
-- cost, the number of players, the courses played (each on its day, with a start time and directions) and where
-- everyone stays (each place with its address and directions). Members say whether they're joining and which team
-- they played for last year; organisers put each player in Blue or Red and name each team's Captain, Vice Captain
-- and Captain's Choice.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE tours (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  cost_cents INTEGER NOT NULL DEFAULT 0,
  max_players INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date >= start_date)
);

-- The courses played, in order: one from the club's list of courses (course_id) or one typed by hand (course).
-- maps_url is a Google Maps link pasted by an organiser; without one, directions go to the address.
CREATE TABLE tour_courses (
  id SERIAL PRIMARY KEY,
  tour_id INTEGER NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  course TEXT NOT NULL,
  play_date DATE NOT NULL,
  tee_time TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  maps_url TEXT NOT NULL DEFAULT ''
);

-- Where everyone stays: the hotel's name and address, directions, and optionally the nights (check in and out)
CREATE TABLE tour_stays (
  id SERIAL PRIMARY KEY,
  tour_id INTEGER NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  maps_url TEXT NOT NULL DEFAULT '',
  check_in DATE,
  check_out DATE
);

-- Each member's answer: joining (yes), not joining (no) or on the waiting list (wait, in waiting_since order), the
-- team they played for last year (they say it themselves), and this year's team and role (organisers give them).
-- A member's own Yes takes a numbered spot, as with events (migration 0019), so two members can't both take the last one.
CREATE TABLE tour_players (
  tour_id INTEGER NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  answer TEXT NOT NULL CHECK (answer IN ('yes', 'no', 'wait')),
  waiting_since TIMESTAMPTZ,
  spot INTEGER,
  last_team TEXT NOT NULL DEFAULT '' CHECK (last_team IN ('', 'blue', 'red')),
  team TEXT NOT NULL DEFAULT '' CHECK (team IN ('', 'blue', 'red')),
  role TEXT NOT NULL DEFAULT '' CHECK (role IN ('', 'captain', 'vice', 'choice')),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tour_id, member_id),
  CHECK (team = '' OR answer = 'yes'),
  CHECK (role = '' OR team <> '')
);
CREATE UNIQUE INDEX tour_players_spot ON tour_players (tour_id, spot) WHERE answer = 'yes' AND spot IS NOT NULL;
-- One Captain, one Vice Captain and one Captain's Choice a team. Checked at the end of the statement, so giving a
-- role to someone else can take it from whoever had it in the same statement.
ALTER TABLE tour_players ADD CONSTRAINT tour_players_one_role
  EXCLUDE USING btree (tour_id WITH =, team WITH =, role WITH =) WHERE (role <> '') DEFERRABLE INITIALLY DEFERRED;
