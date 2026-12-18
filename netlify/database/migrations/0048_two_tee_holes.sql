-- The two holes a two-tee start uses (December 2026, the owner asked to choose them): groups 1, 3, 5... start on
-- start_hole_a and 2, 4, 6... on start_hole_b. Holes 1 and 10 unless the organiser chooses others. They only count
-- while the event's start_type is two.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN start_hole_a INTEGER NOT NULL DEFAULT 1 CHECK (start_hole_a BETWEEN 1 AND 18);
ALTER TABLE games ADD COLUMN start_hole_b INTEGER NOT NULL DEFAULT 10 CHECK (start_hole_b BETWEEN 1 AND 18);
