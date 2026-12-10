-- A numbered spot for each member who says Yes to an event with a number of players: the lowest one free, up to the
-- number of players less the guests. Each spot can be taken once, so two members saying Yes at the same moment for
-- the last spot can't both get it: they try the same number, one gets it, and the other goes on the waiting list.
-- Organisers can put anyone in, over the number of players too, without a spot; bookings from before have none.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE bookings ADD COLUMN spot INTEGER;
CREATE UNIQUE INDEX bookings_spot ON bookings (game_id, spot) WHERE answer = 'yes' AND spot IS NOT NULL;
