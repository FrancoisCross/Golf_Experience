-- Challenge entries (December 2026, the owner asked): during the round anyone playing enters who won a challenge on its
-- hole, with what they did (for example "1.2 m from the pin"). Each entry is kept; the last one entered is the winner,
-- so a better shot later in the day simply replaces it. Deleting a wrong entry brings back the one before.
CREATE TABLE challenge_entries (
  id SERIAL PRIMARY KEY,
  game_challenge_id INTEGER NOT NULL REFERENCES game_challenges(id) ON DELETE CASCADE,
  -- Who won it: a member or a guest of the event (removing them removes their entries)
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  guest_id INTEGER REFERENCES guests(id) ON DELETE CASCADE,
  detail TEXT NOT NULL DEFAULT '' CHECK (char_length(detail) <= 60),
  -- The challenge's points when it was entered, in hundredths (a member's win keeps them; a guest earns none)
  points INTEGER CHECK (points >= 0),
  entered_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((member_id IS NULL) <> (guest_id IS NULL))
);
CREATE INDEX challenge_entries_challenge ON challenge_entries (game_challenge_id, id);

-- Winners already recorded become entries; game_challenges' winner and points columns are no longer used
INSERT INTO challenge_entries (game_challenge_id, member_id, guest_id, points, entered_by, entered_at)
  SELECT id, winner_member_id, winner_guest_id, CASE WHEN winner_member_id IS NOT NULL THEN points END, updated_by, updated_at
  FROM game_challenges WHERE winner_member_id IS NOT NULL OR winner_guest_id IS NOT NULL;
