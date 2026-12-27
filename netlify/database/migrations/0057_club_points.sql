-- When a phone closes a player's round, the club works the card's Stableford points out itself (December 2026, after
-- the code review: the points the phone sent were taken as they came). The phone's points stand, as the players saw and
-- accepted them, but when the club's differ they're kept here and organisers see both on the event's results, to
-- correct the result or ask the players. Empty when they match, or when the club can't work them out (a shared-ball
-- game, a course typed by hand).
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE bookings ADD COLUMN club_points INTEGER;
ALTER TABLE guests ADD COLUMN club_points INTEGER;
