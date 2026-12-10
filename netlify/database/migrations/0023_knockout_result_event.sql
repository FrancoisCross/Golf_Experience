-- The event a knockout match's result came from (sent by the scoring app), so that event's phones keep the two players
-- paired after the result, and other events (even on the same day) don't pair them again. Empty for a result an
-- organiser entered on the knockout page.
ALTER TABLE knockout_matches ADD COLUMN game_id INTEGER REFERENCES games(id) ON DELETE SET NULL;

-- Results already sent: the knockout event on the day the match was played where both players were in the same group
UPDATE knockout_matches km SET game_id = g.id
FROM knockout_divisions d, knockout_entries ea, knockout_entries eb, games g, bookings ba, bookings bb
WHERE d.id = km.division_id AND ea.id = km.player_a AND eb.id = km.player_b AND g.knockout_id = d.knockout_id
  AND km.winner IS NOT NULL AND g.play_date = km.played_on
  AND ba.game_id = g.id AND ba.member_id = ea.member_id AND ba.answer = 'yes'
  AND bb.game_id = g.id AND bb.member_id = eb.member_id AND bb.answer = 'yes'
  AND COALESCE(ba.match_no, 0) > 0 AND ba.match_no = bb.match_no;
