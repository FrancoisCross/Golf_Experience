-- Challenges (December 2026, the owner asked): Longest drive, Nearest the pin and the like. The admin keeps the list
-- and each challenge's points on the Admin screen; organisers add challenges to an event (the same one more than once,
-- for example Nearest the pin on each par 3, each on its own hole) and record each one's winner. A member's win adds
-- its points to their points for that event on the club champs leaderboard. One winner a challenge.
CREATE TABLE challenges (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  -- The points a win earns, in hundredths like the points table's
  points INTEGER NOT NULL DEFAULT 0 CHECK (points BETWEEN 0 AND 10000000),
  -- Removed by the admin: no longer offered for new events; events that had it keep it, and its wins keep their points
  removed_at TIMESTAMPTZ,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One challenge in use a name, whatever its capitals
CREATE UNIQUE INDEX challenges_name ON challenges (LOWER(name)) WHERE removed_at IS NULL;
-- The usual three, with no points until the admin sets them
INSERT INTO challenges (name) VALUES ('Longest drive'), ('Nearest the pin'), ('Straightest drive');

-- The challenges in an event, in the order the organiser listed them, each on an optional hole, with its winner: a member
-- or a guest (guests can win, but only members earn points). points is the challenge's points when the winner was
-- recorded, so changing a challenge's points later doesn't change wins already recorded.
CREATE TABLE game_challenges (
  id SERIAL PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  challenge_id INTEGER NOT NULL REFERENCES challenges(id),
  seq INTEGER NOT NULL DEFAULT 1,
  hole INTEGER CHECK (hole BETWEEN 1 AND 18),
  winner_member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  winner_guest_id INTEGER REFERENCES guests(id) ON DELETE SET NULL,
  points INTEGER CHECK (points >= 0),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (winner_member_id IS NULL OR winner_guest_id IS NULL)
);
CREATE INDEX game_challenges_game ON game_challenges (game_id, seq);
