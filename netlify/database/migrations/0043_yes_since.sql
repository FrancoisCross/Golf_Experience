-- When each member said Yes to an event (December 2026, the owner asked). When an event has more players than its
-- number of players (an organiser lowers the number, or adds a guest when it's full), the members who said Yes last
-- move onto the front of the waiting list. Bookings already Yes count from when they were last changed.
ALTER TABLE bookings ADD COLUMN yes_since TIMESTAMPTZ;
UPDATE bookings SET yes_since = updated_at WHERE answer = 'yes';
