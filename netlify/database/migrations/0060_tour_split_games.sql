-- A tour game can be split at the turn (December 2026, the owner asked): one format for the front 9 (format) and another
-- for the back 9 (back_format), for example foursomes then scramble. Empty means the same format for all 18 holes.
-- The same pairs play all 18 holes, so there's still one draw a game.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE tour_games ADD COLUMN back_format TEXT NOT NULL DEFAULT '';
