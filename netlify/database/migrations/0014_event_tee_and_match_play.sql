-- The event's tee and singles match play (December 2026).
-- games.tee: the tee everyone plays from (one of the course's tees), unless an organiser sets another for a player
-- in the line-up. Empty: each player's usual tee, as before.
-- games.match_play: in an individual game (Stableford and the like), the players also play singles match play in
-- each group: Blue's first player against Red's first, and so on.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN tee TEXT NOT NULL DEFAULT '';
ALTER TABLE games ADD COLUMN match_play BOOLEAN NOT NULL DEFAULT false;
