-- The result of a match in a tour's game, entered by an organiser (December 2026, the owner asked for the tour's team
-- standings): the club works the results out from the scores, and one entered here goes ahead of it. It's needed for a
-- game with two formats, Skins or Vegas, or a match that wasn't scored in the app.
-- match_key says who plays whom (their player keys, Blue's then Red's: m12+m15|m3+g4), so a new draw doesn't give an old
-- result to another match.
-- Never edit this file once it has been applied: add a new numbered migration instead.
CREATE TABLE tour_results (
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  match_key TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('blue', 'red', 'halved')),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, match_key)
);
