-- Season teams (December 2026, the owner asked): members grouped into even teams at random, balanced by Handicap Index and
-- by the area they live in. Members' Stableford points at the club's events add up for their team over the season.
-- area: 'mix' spreads people from the same suburb over the teams, 'together' keeps them together where the handicaps allow.
-- count_best: how many of a team's best scores count at each event. shown: false until an organiser shows it to everyone.
-- Never edit this file once it has been applied: add a new numbered migration instead.
CREATE TABLE team_comps (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  count_best INTEGER NOT NULL CHECK (count_best BETWEEN 1 AND 50),
  area TEXT NOT NULL DEFAULT 'mix' CHECK (area IN ('mix', 'together')),
  shown BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date >= start_date)
);
CREATE TABLE comp_teams (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  comp_id INTEGER NOT NULL REFERENCES team_comps(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (comp_id, position),
  UNIQUE (id, comp_id)
);
-- One team a member in each competition
CREATE TABLE comp_team_members (
  comp_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL,
  PRIMARY KEY (comp_id, member_id),
  FOREIGN KEY (team_id, comp_id) REFERENCES comp_teams (id, comp_id) ON DELETE CASCADE
);
CREATE INDEX comp_team_members_team ON comp_team_members (team_id);
