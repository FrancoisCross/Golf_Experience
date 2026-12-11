-- The golf tour's answers gain Maybe (December 2026, the owner asked): a member who isn't sure yet. Like No, it takes no
-- spot, no team and no role, and their total to pay is 0.
ALTER TABLE tour_players DROP CONSTRAINT tour_players_answer_check;
ALTER TABLE tour_players ADD CONSTRAINT tour_players_answer_check CHECK (answer IN ('yes', 'no', 'wait', 'maybe'));
