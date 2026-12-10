-- Scores entered in the scoring app for a club game, shared between the phones in it: one row a player (or a team
-- ball, "T1A") and hole. A hole without a score has no row.
CREATE TABLE scores (
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  player_key TEXT NOT NULL,
  hole SMALLINT NOT NULL CHECK (hole BETWEEN 1 AND 18),
  score TEXT NOT NULL,
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, player_key, hole)
);
