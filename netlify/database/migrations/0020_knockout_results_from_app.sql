-- Knockout results from the scoring app: when two knockout opponents play each other in an event that's part of the
-- knockout, the scoring app sends their result once both rounds are closed, as if an organiser had entered it.
-- Organisers can turn this off for a knockout, and then enter every result themselves on the club page.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE knockouts ADD COLUMN app_results BOOLEAN NOT NULL DEFAULT TRUE;
