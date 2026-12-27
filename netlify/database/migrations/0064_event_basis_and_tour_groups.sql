-- What each hole is decided on in an event's match (December 2026, the owner asked): 'net' (net strokes, lowest wins) or
-- 'stableford' (Stableford points, highest wins), chosen on the event form so every phone uses the same. Empty: the
-- format's usual one (HOLE_BASIS in api.mjs), which for 2 scores to count and Singles match play is Stableford points.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN hole_basis TEXT NOT NULL DEFAULT '' CHECK (hole_basis IN ('', 'net', 'stableford'));
-- Rounds already closed for everyone were played on net strokes
UPDATE games SET hole_basis = 'net' WHERE format IN ('two_stc', 'singles') AND round_closed_at IS NOT NULL;

-- A tour's draw is now its event's groups too, which the scoring app loads: draws already made are copied across, for
-- events whose round isn't closed for everyone.
WITH e AS (
  SELECT tg.id AS tour_game_id, g.id AS game_id FROM tour_games tg JOIN games g ON g.id = tg.event_id
  WHERE g.round_closed_at IS NULL AND EXISTS (SELECT 1 FROM tour_matches m WHERE m.game_id = tg.id)
), x AS (
  SELECT b.game_id, b.member_id, p.team, m.match_no, p.pos FROM bookings b JOIN e ON e.game_id = b.game_id
    LEFT JOIN tour_match_players p ON p.game_id = e.tour_game_id AND p.member_id = b.member_id
    LEFT JOIN tour_matches m ON m.id = p.match_id
  WHERE b.answer = 'yes'
)
UPDATE bookings b SET team = COALESCE(x.team, ''), match_no = COALESCE(x.match_no, 0), group_pos = x.pos
FROM x WHERE b.game_id = x.game_id AND b.member_id = x.member_id;
