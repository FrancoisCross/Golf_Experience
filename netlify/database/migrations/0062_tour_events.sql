-- A tour's games are golf tour events (December 2026, the owner asked): one record, set up on the one event form, whether
-- an organiser starts from the event or from the tour. tour_games links an event to its tour and keeps the draw; the
-- day, course, tee time, name, format and notes are the event's own. An event can also have two formats: format on the
-- front 9 and back_format on the back 9 (empty: one format for all 18 holes).
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN back_format TEXT NOT NULL DEFAULT '';
ALTER TABLE tour_games ADD COLUMN event_id INTEGER REFERENCES games(id) ON DELETE CASCADE;

-- Tour games already set up each become a golf tour event. One without a course gets one to be chosen.
DO $$
DECLARE r RECORD; c RECORD; e INTEGER;
BEGIN
  FOR r IN SELECT * FROM tour_games ORDER BY id LOOP
    SELECT * INTO c FROM tour_courses WHERE id = r.tour_course_id AND play_date = r.play_date;
    IF NOT FOUND THEN
      INSERT INTO tour_courses (tour_id, position, course, play_date, tee_time)
        VALUES (r.tour_id, 99, 'Course to be chosen', r.play_date, r.tee_time) RETURNING * INTO c;
    END IF;
    INSERT INTO games (name, tour, course, course_id, play_date, tee_time, format, back_format, notes, created_by)
      VALUES (r.name, TRUE, c.course, c.course_id, r.play_date, r.tee_time, r.format, r.back_format, r.notes, r.created_by) RETURNING id INTO e;
    UPDATE tour_games SET event_id = e, tour_course_id = c.id WHERE id = r.id;
  END LOOP;
END $$;

ALTER TABLE tour_games ALTER COLUMN event_id SET NOT NULL;
ALTER TABLE tour_games ADD CONSTRAINT tour_games_event UNIQUE (event_id);
ALTER TABLE tour_games DROP COLUMN play_date, DROP COLUMN name, DROP COLUMN format, DROP COLUMN back_format,
  DROP COLUMN tee_time, DROP COLUMN notes, DROP COLUMN created_by;
CREATE INDEX tour_games_tour_id ON tour_games (tour_id);
