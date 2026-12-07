-- An event can be part of the year's match play knockout. Its random draw then puts knockout opponents who are both
-- playing in the same group first, one on each team.
ALTER TABLE games ADD COLUMN knockout_id INTEGER REFERENCES knockouts(id) ON DELETE SET NULL;
