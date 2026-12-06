-- Membership type and countbacks (December 2026).
-- members.membership: a full member, on the waiting list to join the club, or a guest member. Organisers set it on
-- the Members page; it doesn't change anything else in the app. Everyone starts as a full member.
-- hole_points: the Stableford points on each of the 18 holes, sent by the phone with the card when a round is
-- closed. Players level on points are placed by a countback on them: the last 9 holes, then the last 6, the last 3
-- and the last hole. Empty for rounds closed without a phone's card (or before this).
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE members ADD COLUMN membership TEXT NOT NULL DEFAULT 'full' CHECK (membership IN ('full', 'waiting', 'guest'));

ALTER TABLE bookings ADD COLUMN hole_points JSONB;
ALTER TABLE guests ADD COLUMN hole_points JSONB;
