-- The golf tour's games (December 2026, the owner asked): the tour is played Ryder Cup style, Blue v Red. Each game is
-- played on one of the tour's days in a format: a team game (such as four-ball or foursomes) or singles match play.
-- Organisers make each game's draw, usually the night before: the matches, each with its Blue players, its Red players
-- and a tee time. Members see a game's draw once an organiser shows it (shown).
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE tour_games (
  id SERIAL PRIMARY KEY,
  tour_id INTEGER NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
  play_date DATE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL,
  tee_time TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  shown BOOLEAN NOT NULL DEFAULT FALSE,
  -- Goes up by one each time the draw is saved, so two organisers changing it at the same moment don't overwrite each other
  draw_rev INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX tour_games_tour ON tour_games (tour_id, play_date);

-- The matches in a game's draw, numbered from 1. The draw is saved whole, in one statement that takes the old matches
-- away and puts the new ones in, so the numbers are checked at the end of the statement.
CREATE TABLE tour_matches (
  id SERIAL PRIMARY KEY,
  game_id INTEGER NOT NULL REFERENCES tour_games(id) ON DELETE CASCADE,
  match_no INTEGER NOT NULL CHECK (match_no BETWEEN 1 AND 18),
  tee_time TEXT NOT NULL DEFAULT '',
  CONSTRAINT tour_matches_no UNIQUE (game_id, match_no) DEFERRABLE INITIALLY DEFERRED
);

-- Who plays in each match: a member, the side they play on (blue or red) and their place on it (1, 2 …). A member plays
-- in one match a game.
CREATE TABLE tour_match_players (
  match_id INTEGER NOT NULL REFERENCES tour_matches(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES tour_games(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  team TEXT NOT NULL CHECK (team IN ('blue', 'red')),
  pos INTEGER NOT NULL,
  CONSTRAINT tour_match_players_once UNIQUE (game_id, member_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX tour_match_players_match ON tour_match_players (match_id);
