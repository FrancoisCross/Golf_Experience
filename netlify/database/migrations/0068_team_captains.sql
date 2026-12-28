-- Season teams (December 2026, the owner asked): each team's captain, chosen at random by an organiser. The captain can
-- change their own team's name. Someone who leaves the team is no longer its captain.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE comp_teams ADD COLUMN captain_id INTEGER REFERENCES members(id) ON DELETE SET NULL;
