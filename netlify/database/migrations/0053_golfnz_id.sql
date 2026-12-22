-- A member's Golf NZ ID (December 2026, the owner asked): the number in their Golf NZ profile link
-- (golf-profile?passportid=1234567). Members › Update handicaps reads the organiser's Golf NZ friends with the AGA
-- handicaps bookmark and matches each friend to a member; saving keeps the friend's Golf NZ ID on the member, so the
-- next time they're matched by it on any computer. Empty until then.
ALTER TABLE members ADD COLUMN golfnz_id TEXT NOT NULL DEFAULT '';
