-- Payments towards the golf tour: the admin and organisers record each payment a member makes (the amount, the day
-- it was paid and an optional note, such as "Bank transfer"). A player's total is the tour's cost while they're
-- joining; their balance is the total less their payments. Payments stay if a player stops joining (they may be owed
-- a refund); they go with the tour, or the member, when either is deleted.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE tour_payments (
  id SERIAL PRIMARY KEY,
  tour_id INTEGER NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_on DATE NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX tour_payments_tour ON tour_payments (tour_id, member_id);
