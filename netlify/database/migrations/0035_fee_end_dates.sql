-- Club finances (December 2026, the owner asked): when someone stops paying the AGA fees. members.full_until is the day
-- their full membership ended (set when an organiser changes them from a full member to another membership; cleared
-- when they're a full member again), and members.handicap_until the day they resigned as an AGA Handicap Member (set
-- when they're unticked; cleared when ticked again). They pay the fee for the year it ended in, and nothing after it.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE members ADD COLUMN full_until DATE;
ALTER TABLE members ADD COLUMN handicap_until DATE;
