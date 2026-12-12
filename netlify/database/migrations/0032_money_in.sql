-- Club finances, stage 1 (December 2026, the owner asked): Money in. One record of every payment the club receives
-- (receipts), wherever it was entered: an event, a tour, or the admin's Finance page. Each has the payer (a member, or
-- a typed name such as a guest's), the day it was received, the amount, the bank's Particulars, Code and Reference (12
-- characters each, as NZ banks allow), a note, and its status: waiting for an organiser to check it (check) or
-- confirmed. A receipt is split across what it pays for (receipt_items), because one transfer can pay for several
-- things: a Monthly Game (an event, for a member or a guest), a Tour, the AGA Yearly Fee, Shirts, AGA Handicap or Other.
-- Money received stays when what it was for is deleted (the link is cleared; the payer's name is kept), as accounts must.
-- The tour payments (tour_payments, migrations 0028 and 0031) are copied in, keeping their ids; that table is no longer
-- used and is left as it was.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE receipts (
  id SERIAL PRIMARY KEY,
  received_on DATE NOT NULL,
  member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  payer_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  particulars TEXT NOT NULL DEFAULT '' CHECK (length(particulars) <= 12),
  code TEXT NOT NULL DEFAULT '' CHECK (length(code) <= 12),
  reference TEXT NOT NULL DEFAULT '' CHECK (length(reference) <= 12),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'check' CHECK (status IN ('check', 'confirmed')),
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ
);
CREATE INDEX receipts_received ON receipts (received_on);
CREATE INDEX receipts_member ON receipts (member_id);

CREATE TABLE receipt_items (
  id SERIAL PRIMARY KEY,
  receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('game', 'tour', 'fee', 'shirts', 'handicap', 'other')),
  game_id INTEGER REFERENCES games(id) ON DELETE SET NULL,
  guest_id INTEGER REFERENCES guests(id) ON DELETE SET NULL,
  tour_id INTEGER REFERENCES tours(id) ON DELETE SET NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  CHECK (kind = 'game' OR (game_id IS NULL AND guest_id IS NULL)),
  CHECK (kind = 'tour' OR tour_id IS NULL)
);
CREATE INDEX receipt_items_receipt ON receipt_items (receipt_id);
CREATE INDEX receipt_items_game ON receipt_items (game_id) WHERE game_id IS NOT NULL;
CREATE INDEX receipt_items_tour ON receipt_items (tour_id) WHERE tour_id IS NOT NULL;

-- The club's bank account, shown to members so they know where to pay (one row)
CREATE TABLE finance_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  account_name TEXT NOT NULL DEFAULT '',
  account_number TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ
);
INSERT INTO finance_settings (id) VALUES (1);

-- The tour payments so far, as receipts paying for the tour
INSERT INTO receipts (id, received_on, member_id, payer_name, amount_cents, note, status, created_by, created_at, confirmed_by, confirmed_at)
  SELECT p.id, p.paid_on, p.member_id, m.name, p.amount_cents, LEFT(p.note, 80), CASE WHEN p.confirmed THEN 'confirmed' ELSE 'check' END,
    p.created_by, p.created_at, p.confirmed_by, p.confirmed_at
  FROM tour_payments p JOIN members m ON m.id = p.member_id;
INSERT INTO receipt_items (receipt_id, kind, tour_id, amount_cents)
  SELECT id, 'tour', tour_id, amount_cents FROM tour_payments;
SELECT setval(pg_get_serial_sequence('receipts', 'id'), COALESCE((SELECT MAX(id) FROM receipts), 0) + 1, false);
