-- The course a tour game is played on (December 2026, the owner asked: a game was set up with its day and format, but
-- not its course). It's one of the tour's courses (tour_courses), so the tour's list of courses, with its directions,
-- and its games stay in step: choosing a course on a game adds it to the tour. Empty: no course chosen yet.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE tour_games ADD COLUMN tour_course_id INTEGER REFERENCES tour_courses(id) ON DELETE SET NULL;

-- Games already set up: the course played that day, when there's only one
UPDATE tour_games g SET tour_course_id = c.id FROM tour_courses c
  WHERE c.tour_id = g.tour_id AND c.play_date = g.play_date
    AND (SELECT COUNT(*) FROM tour_courses x WHERE x.tour_id = g.tour_id AND x.play_date = g.play_date) = 1;
