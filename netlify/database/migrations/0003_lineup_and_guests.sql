-- Stage 3, part 1: the line-up for a game, and guests who aren't members.
-- Everyone playing (members who said Yes, and guests) can be placed in a match and a team,
-- as on the scoring app's Players screen. Team '' and match 0 mean "not placed yet".
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE bookings ADD COLUMN team TEXT NOT NULL DEFAULT '' CHECK (team IN ('', 'blue', 'red'));
ALTER TABLE bookings ADD COLUMN match_no INTEGER NOT NULL DEFAULT 0 CHECK (match_no BETWEEN 0 AND 8);
ALTER TABLE bookings ADD COLUMN tee TEXT NOT NULL DEFAULT '';   -- '' means the member's usual tee

-- Guests belong to one game. Like members, a guest owes the game price, plus the cart price with a cart.
CREATE TABLE guests (
  id SERIAL PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  handicap_index TEXT NOT NULL DEFAULT '',
  tee TEXT NOT NULL DEFAULT '',
  cart BOOLEAN NOT NULL DEFAULT FALSE,
  paid BOOLEAN NOT NULL DEFAULT FALSE,
  team TEXT NOT NULL DEFAULT '' CHECK (team IN ('', 'blue', 'red')),
  match_no INTEGER NOT NULL DEFAULT 0 CHECK (match_no BETWEEN 0 AND 8),
  added_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX guests_game_idx ON guests (game_id);
