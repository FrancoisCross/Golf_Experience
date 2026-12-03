-- Closing rounds and final results (December 2026).
-- A player's round is closed in the scoring app once they've played all 18 holes, or by an organiser closing the
-- round for everyone. card is their 18 hole scores from the phone ("4", or "P" for a pickup) and card_points the
-- Stableford points the phone worked out; both stay empty when the round was closed without a phone's card.
-- Only organisers and the admin reopen a closed round.
-- games.round_closed_at: an organiser has closed the round for everyone. The final results (bookings.points and
-- guests.points) are entered after that, starting from the points the phones sent. place_override is a place an
-- organiser set for members level on points (after a countback).
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN round_closed_at TIMESTAMPTZ;
ALTER TABLE games ADD COLUMN round_closed_by INTEGER REFERENCES members(id) ON DELETE SET NULL;

ALTER TABLE bookings ADD COLUMN round_closed_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN round_closed_by INTEGER REFERENCES members(id) ON DELETE SET NULL;
ALTER TABLE bookings ADD COLUMN card JSONB;
ALTER TABLE bookings ADD COLUMN card_points INTEGER CHECK (card_points BETWEEN 0 AND 99);
ALTER TABLE bookings ADD COLUMN place_override INTEGER CHECK (place_override BETWEEN 1 AND 500);

ALTER TABLE guests ADD COLUMN round_closed_at TIMESTAMPTZ;
ALTER TABLE guests ADD COLUMN round_closed_by INTEGER REFERENCES members(id) ON DELETE SET NULL;
ALTER TABLE guests ADD COLUMN card JSONB;
ALTER TABLE guests ADD COLUMN card_points INTEGER CHECK (card_points BETWEEN 0 AND 99);

-- Games that already have results count as closed, so their results stay as they are
UPDATE games SET round_closed_at = NOW()
  WHERE id IN (SELECT game_id FROM bookings WHERE points IS NOT NULL UNION SELECT game_id FROM guests WHERE points IS NOT NULL);
