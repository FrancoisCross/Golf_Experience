-- Season teams (December 2026, the owner asked): a member ticks "I'd like to play in the Season teams" on the phone app's
-- Home, and organisers see who did when they make the teams. When they ticked it; empty means they haven't.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE members ADD COLUMN teams_wanted_at TIMESTAMPTZ;
