-- The overall final of a match play knockout: the division winners play each other for the overall title. It's kept
-- as a division of its own (overall), which an organiser sets up once the knockout has 2 or more divisions; each
-- division's winner goes into it when their division's final has a result. It isn't one of the divisions players are
-- placed in by handicap.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE knockout_divisions ADD COLUMN overall BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX knockout_divisions_overall ON knockout_divisions (knockout_id) WHERE overall;
