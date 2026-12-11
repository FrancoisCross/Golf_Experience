-- Members add the payments they've made towards the golf tour themselves (December 2026, the owner asked). A member's
-- payment waits for an organiser to check it (confirmed false) and doesn't count towards their balance until it's
-- confirmed; payments the organisers and the admin record count straight away, as before (and so do the ones already
-- recorded).
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE tour_payments ADD COLUMN confirmed BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE tour_payments ADD COLUMN confirmed_by INTEGER REFERENCES members(id) ON DELETE SET NULL;
ALTER TABLE tour_payments ADD COLUMN confirmed_at TIMESTAMPTZ;
