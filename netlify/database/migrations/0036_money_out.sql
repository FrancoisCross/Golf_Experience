-- Club finances, stage 3 (December 2026, the owner's choices): Money out, every payment the club makes. The admin
-- alone enters them: the day paid, who it was paid to (payee, typed; names used before are offered), a description,
-- the amount, and its type (category: one of the usual ones, Green fees, Carts, Prizes, Shirts, Golf NZ / handicap fees
-- and Bank fees, or the admin's own words), and optionally the event it was for (game_id). GST waits for stage 6.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE money_out (
  id SERIAL PRIMARY KEY,
  paid_on DATE NOT NULL,
  payee TEXT NOT NULL CHECK (length(payee) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 120),
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 40),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  game_id INTEGER REFERENCES games(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ
);
CREATE INDEX money_out_paid ON money_out (paid_on);
CREATE INDEX money_out_game ON money_out (game_id) WHERE game_id IS NOT NULL;
