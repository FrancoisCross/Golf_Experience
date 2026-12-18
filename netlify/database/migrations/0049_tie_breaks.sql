-- How players level on Stableford points are split (December 2026, the owner asked: it was always a countback). The
-- admin chooses the methods on the club page's Admin › Tie-breaks, used one after another: app_settings.tie_break is a
-- list of them in order, from countback, si (the hardest holes), handicap (the lower Handicap Index), playoff (an
-- organiser enters the result) and split (those who share a place split its points). An empty list: they share.
ALTER TABLE app_settings ADD COLUMN tie_break JSONB NOT NULL DEFAULT '["countback"]';

-- An event keeps the methods it was closed with, so changing them doesn't move past results:
-- { "methods": [...], "si": [the course's 18 stroke indexes, or null] }, null while its round isn't closed for everyone.
ALTER TABLE games ADD COLUMN tie_break JSONB;

-- Events already closed stay on the countback they were placed with: the last 9, 6, 3 and the last hole (countback4)
UPDATE games SET tie_break = '{"methods": ["countback4"], "si": null}' WHERE round_closed_at IS NOT NULL;
