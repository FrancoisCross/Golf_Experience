-- Up to 18 groups in an event, one for every hole of a shotgun start (December 2026, the owner asked for about 50 players).
-- The limit was 8, from 0003; the server checks the same number (MAX_MATCHES in api.mjs).
ALTER TABLE bookings DROP CONSTRAINT bookings_match_no_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_match_no_check CHECK (match_no BETWEEN 0 AND 18);
ALTER TABLE guests DROP CONSTRAINT guests_match_no_check;
ALTER TABLE guests ADD CONSTRAINT guests_match_no_check CHECK (match_no BETWEEN 0 AND 18);
