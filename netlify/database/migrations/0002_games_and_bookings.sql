-- Stage 2: games (game days) and members' bookings for them.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE games (
  id SERIAL PRIMARY KEY,
  course TEXT NOT NULL DEFAULT 'Wainui',
  play_date DATE NOT NULL,
  tee_time TEXT NOT NULL DEFAULT '',             -- HH:MM, New Zealand time
  format TEXT NOT NULL,                          -- a game id from the scoring app, for example two_stc
  price_game_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_game_cents >= 0),
  price_cart_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cart_cents >= 0),
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'cancelled')),
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX games_play_date_idx ON games (play_date);

-- One row per member who has answered. Money is tracked only, never paid online:
-- a Yes owes the game price, plus the cart price if they want a cart.
CREATE TABLE bookings (
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  answer TEXT NOT NULL CHECK (answer IN ('yes', 'no')),
  cart BOOLEAN NOT NULL DEFAULT FALSE,
  paid BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, member_id)
);
CREATE INDEX bookings_member_idx ON bookings (member_id);
