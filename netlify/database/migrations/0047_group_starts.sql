-- Where and when each group starts (December 2026, the owner asked: two-tee starts and shotgun starts).
-- start_type is how an event's groups start: one (everyone from hole 1, one group after another), two (from holes 1 and
-- 10, two groups at a time) or shotgun (every group at the same time, each on its own hole). The server works out each
-- group's tee time and starting hole from it; group_starts keeps only the ones an organiser changed, by group number:
-- { "3": { "time": "08:20", "hole": 10 } }.
-- Events already in the app stay as they were: everyone from hole 1.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN start_type TEXT NOT NULL DEFAULT 'one' CHECK (start_type IN ('one', 'two', 'shotgun'));
ALTER TABLE games ADD COLUMN group_starts JSONB NOT NULL DEFAULT '{}'::jsonb;
