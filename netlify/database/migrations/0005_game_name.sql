-- An optional name for a game, such as "Club Champs" or "Christmas Ambrose".
-- Games without one show their format instead, as before.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN name TEXT NOT NULL DEFAULT '';
