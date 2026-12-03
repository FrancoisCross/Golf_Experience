-- Number of players and the waiting list (December 2026).
-- max_players: how many can play in a game (members who said Yes plus guests). Empty means no limit.
-- A booking's answer can now be 'wait': the member said Yes when the game was full, so they're on the waiting list.
-- waiting_since puts the waiting list in order (first to ask, first in); it's empty unless the answer is 'wait'.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN max_players INTEGER CHECK (max_players BETWEEN 1 AND 200);

ALTER TABLE bookings DROP CONSTRAINT bookings_answer_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_answer_check CHECK (answer IN ('yes', 'no', 'wait'));
ALTER TABLE bookings ADD COLUMN waiting_since TIMESTAMPTZ;
