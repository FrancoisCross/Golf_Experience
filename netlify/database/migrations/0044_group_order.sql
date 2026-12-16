-- Each player's place in their group (December 2026, the owner asked: groups keep the order the organiser puts players
-- in, instead of being listed by name). group_pos is 1, 2, 3 … within one game's match and team, members and guests
-- together; it only counts while the player is in a group (team set). The order also says who plays whom in singles
-- match play: Blue's first player against Red's first, and so on.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE bookings ADD COLUMN group_pos INTEGER;
ALTER TABLE guests ADD COLUMN group_pos INTEGER;

-- Players already in a group keep the order they show in now: members by name, then guests by name
WITH p AS (
    SELECT 'm' AS kind, b.game_id, b.member_id AS id, b.team, b.match_no, 0 AS grp, LOWER(m.name) AS nm, m.id AS tie
      FROM bookings b JOIN members m ON m.id = b.member_id
      WHERE b.answer = 'yes' AND b.team <> '' AND b.match_no > 0
    UNION ALL
    SELECT 'g', x.game_id, x.id, x.team, x.match_no, 1, LOWER(x.name), x.id
      FROM guests x WHERE x.team <> '' AND x.match_no > 0
  ),
  r AS (SELECT p.*, ROW_NUMBER() OVER (PARTITION BY game_id, match_no, team ORDER BY grp, nm, tie) AS n FROM p),
  ub AS (UPDATE bookings b SET group_pos = r.n FROM r WHERE r.kind = 'm' AND b.game_id = r.game_id AND b.member_id = r.id RETURNING 1)
UPDATE guests x SET group_pos = r.n FROM r WHERE r.kind = 'g' AND x.id = r.id;
