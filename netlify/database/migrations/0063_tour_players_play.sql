-- Joining a tour accepts its games (December 2026, the owner's rule): everyone already joining a tour is down as playing in
-- its events still to come, unless they've answered that event themselves. When an event has a number of players and is
-- full, the rest go on its waiting list. From now on the server does this as people join and as events are added.
-- Never edit this file once it has been applied: add a new numbered migration instead.
INSERT INTO bookings (game_id, member_id, answer, yes_since, waiting_since)
SELECT n.game_id, n.member_id, CASE WHEN n.fits THEN 'yes' ELSE 'wait' END, CASE WHEN n.fits THEN NOW() END,
  CASE WHEN n.fits THEN NULL ELSE NOW() + n.k * INTERVAL '1 millisecond' END
FROM (
  SELECT g.id AS game_id, p.member_id, ROW_NUMBER() OVER w AS k,
    g.max_players IS NULL OR ROW_NUMBER() OVER w
      + (SELECT COUNT(*) FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes')
      + (SELECT COUNT(*) FROM guests x WHERE x.game_id = g.id) <= g.max_players AS fits
  FROM tour_games tg JOIN games g ON g.id = tg.event_id JOIN tour_players p ON p.tour_id = tg.tour_id AND p.answer = 'yes'
  WHERE g.round_closed_at IS NULL AND g.play_date >= (NOW() AT TIME ZONE 'Pacific/Auckland')::date
    AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.game_id = g.id AND b.member_id = p.member_id)
  WINDOW w AS (PARTITION BY g.id ORDER BY p.updated_at, p.member_id)
) n;
