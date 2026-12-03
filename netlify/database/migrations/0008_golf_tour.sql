-- Golf tour games: shown and played like any other game, but they don't count for the club champs.
-- A game is normal, a Major (major) or part of the golf tour (tour), never both a Major and tour.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN tour BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE games ADD CONSTRAINT games_tour_not_major CHECK (NOT (tour AND major));
