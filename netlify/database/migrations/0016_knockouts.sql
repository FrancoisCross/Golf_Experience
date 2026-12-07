-- The match play knockout: a yearly singles match play competition, played in divisions by handicap.
-- Organisers set up the divisions (each with an optional lowest and highest Handicap Index), add the players,
-- choose who gets a bye when a division isn't a full draw of 2, 4, 8, 16 and so on, and make the draw: the
-- other players are paired lowest handicap against highest. Organisers enter each match's winner and score,
-- and the winner goes through to the next round, until each division's final. An organiser can put any player
-- (one who went out, or someone new) into a match that hasn't been played yet.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE knockouts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A division's players have a Handicap Index from lo to hi (either can be empty: no limit); plus handicaps are negative
CREATE TABLE knockout_divisions (
  id SERIAL PRIMARY KEY,
  knockout_id INTEGER NOT NULL REFERENCES knockouts(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  lo NUMERIC(4, 1),
  hi NUMERIC(4, 1)
);

-- A player in the knockout: a member, or someone else by name. The name and Handicap Index are kept here, so
-- the draw doesn't change if a member's details do (the index is brought up to date when the draw is made).
CREATE TABLE knockout_entries (
  id SERIAL PRIMARY KEY,
  knockout_id INTEGER NOT NULL REFERENCES knockouts(id) ON DELETE CASCADE,
  member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  handicap_index TEXT NOT NULL DEFAULT '',
  division_id INTEGER REFERENCES knockout_divisions(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX knockout_entries_member ON knockout_entries (knockout_id, member_id) WHERE member_id IS NOT NULL;

-- The matches of a division's draw: round 1 has slots 1, 2, 3 and so on; the winner of slot s goes to slot
-- (s + 1) / 2 of the next round, as player a for an odd slot and b for an even one. winner is 'a' or 'b'.
-- A bye is a round 1 match with no player b, won by player a.
CREATE TABLE knockout_matches (
  id SERIAL PRIMARY KEY,
  division_id INTEGER NOT NULL REFERENCES knockout_divisions(id) ON DELETE CASCADE,
  round INTEGER NOT NULL CHECK (round BETWEEN 1 AND 10),
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 512),
  player_a INTEGER REFERENCES knockout_entries(id) ON DELETE SET NULL,
  player_b INTEGER REFERENCES knockout_entries(id) ON DELETE SET NULL,
  winner TEXT CHECK (winner IN ('a', 'b')),
  score TEXT NOT NULL DEFAULT '',
  played_on DATE,
  UNIQUE (division_id, round, slot)
);
