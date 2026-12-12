-- Club finances, stage 2 (December 2026, the owner asked): the AGA Yearly Fee. Only full members pay it. The fee is set
-- for each calendar year by the admin (fee_years) and paid in two halves, January to June and July to December, each due
-- on its first day. Someone who joins during a half pays for the months left in it, the month they join included, to the
-- nearest dollar; someone who joins after a half pays nothing for it.
-- members.joined_on is the day a member joined the club (organisers set it); empty means the day they were added to the
-- app. A fee payment says which year it's for (receipt_items.fee_year); the ones already entered are for the calendar
-- year they were received in.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE fee_years (
  year INTEGER PRIMARY KEY CHECK (year BETWEEN 2000 AND 2100),
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 0 AND 1000000),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE members ADD COLUMN joined_on DATE;

ALTER TABLE receipt_items ADD COLUMN fee_year INTEGER CHECK (fee_year BETWEEN 2000 AND 2100);
UPDATE receipt_items i SET fee_year = EXTRACT(YEAR FROM r.received_on)::int FROM receipts r WHERE r.id = i.receipt_id AND i.kind = 'fee';
ALTER TABLE receipt_items ADD CONSTRAINT receipt_items_fee_year CHECK ((kind = 'fee') = (fee_year IS NOT NULL));
CREATE INDEX receipt_items_fee ON receipt_items (fee_year) WHERE kind = 'fee';
