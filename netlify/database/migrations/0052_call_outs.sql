-- Call Outs (December 2026, the owner asked): a bit of fun, apart from the club champs and the knockout. A member calls
-- out another member for a game at a club event they'll both play in, with the format (from the admin's list), their
-- own rules and what's at stake. Everyone sees it; only the member called out accepts it, or declines with a reason
-- from the admin's list. The result comes from the two players' cards once the event's round is closed for everyone,
-- worked out by the format's method off full course handicap over 18 holes (not stored: the server works it out).

-- The formats the admin offers, each with how the cards decide the winner: match play (net, holes won, off the lower
-- handicap), Stableford (most points), net stroke play (fewest strokes less the course handicap) or gross stroke play
CREATE TABLE callout_formats (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  method TEXT NOT NULL CHECK (method IN ('match', 'stableford', 'net', 'gross')),
  -- Removed by the admin: no longer offered; call outs that have it keep it
  removed_at TIMESTAMPTZ,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX callout_formats_name ON callout_formats (LOWER(name)) WHERE removed_at IS NULL;
INSERT INTO callout_formats (name, method) VALUES ('Match play', 'match'), ('Stableford', 'stableford'), ('Stroke play', 'net'), ('Gross stroke play', 'gross');

-- The reasons a member can give for declining, kept by the admin
CREATE TABLE callout_reasons (
  id SERIAL PRIMARY KEY,
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 80),
  removed_at TIMESTAMPTZ,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX callout_reasons_text ON callout_reasons (LOWER(text)) WHERE removed_at IS NULL;
INSERT INTO callout_reasons (text) VALUES ('I’m not playing in that event'), ('Injured'), ('Away that weekend'), ('Not this time');

-- The call outs. method is the format's when it was made, so changing a format later doesn't change it.
CREATE TABLE callouts (
  id SERIAL PRIMARY KEY,
  challenger_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  opponent_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  format_id INTEGER NOT NULL REFERENCES callout_formats(id),
  method TEXT NOT NULL CHECK (method IN ('match', 'stableford', 'net', 'gross')),
  rules TEXT NOT NULL DEFAULT '' CHECK (char_length(rules) <= 500),
  stake TEXT NOT NULL CHECK (char_length(stake) BETWEEN 1 AND 200),
  -- open: waiting for an answer; accepted; declined (with a reason); withdrawn by the challenger before an answer
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'withdrawn')),
  reason_id INTEGER REFERENCES callout_reasons(id),
  answered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (challenger_id <> opponent_id),
  CHECK ((status = 'declined') = (reason_id IS NOT NULL))
);
-- One call out at a time between two members at an event (waiting for an answer or accepted)
CREATE UNIQUE INDEX callouts_pair ON callouts (game_id, LEAST(challenger_id, opponent_id), GREATEST(challenger_id, opponent_id))
  WHERE status IN ('open', 'accepted');
CREATE INDEX callouts_challenger ON callouts (challenger_id);
CREATE INDEX callouts_opponent ON callouts (opponent_id);
CREATE INDEX callouts_game ON callouts (game_id);
