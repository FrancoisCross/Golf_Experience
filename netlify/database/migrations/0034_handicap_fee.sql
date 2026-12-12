-- Club finances (December 2026, the owner asked): the AGA Handicap fee. A member can be an AGA Handicap Member
-- (members.handicap_member, organisers tick it), from a day (members.handicap_from; empty means the day they joined the
-- club). Anyone ticked pays it, whatever their membership. The admin sets it for each calendar year, like the yearly
-- fee: fee_years now has a kind, 'fee' (the AGA Yearly Fee) or 'handicap'. It's one payment for the year, due on
-- 1 January; someone who starts during the year pays for the months left, the month they start included, to the
-- nearest dollar. A handicap payment says which year it's for (receipt_items.fee_year, as the yearly fee's); the ones
-- already entered are for the calendar year they were received in.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE members ADD COLUMN handicap_member BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE members ADD COLUMN handicap_from DATE;

ALTER TABLE fee_years ADD COLUMN kind TEXT NOT NULL DEFAULT 'fee' CHECK (kind IN ('fee', 'handicap'));
ALTER TABLE fee_years DROP CONSTRAINT fee_years_pkey;
ALTER TABLE fee_years ADD PRIMARY KEY (kind, year);

UPDATE receipt_items i SET fee_year = EXTRACT(YEAR FROM r.received_on)::int FROM receipts r WHERE r.id = i.receipt_id AND i.kind = 'handicap';
ALTER TABLE receipt_items DROP CONSTRAINT receipt_items_fee_year;
ALTER TABLE receipt_items ADD CONSTRAINT receipt_items_fee_year CHECK ((kind IN ('fee', 'handicap')) = (fee_year IS NOT NULL));
DROP INDEX receipt_items_fee;
CREATE INDEX receipt_items_fee ON receipt_items (kind, fee_year) WHERE fee_year IS NOT NULL;
