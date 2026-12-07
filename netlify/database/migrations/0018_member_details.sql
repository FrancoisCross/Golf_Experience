-- More about each member: their suburb, company and title (for example their job title). Seen by organisers and the
-- member themselves, like their phone. Empty until filled in.
-- (The member's usual tee, default_tee, is no longer used: the line-up uses the event's tee, else the course's usual
-- tee. The column stays, with what's in it, because database changes only ever add.)
ALTER TABLE members ADD COLUMN suburb TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN company TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN title TEXT NOT NULL DEFAULT '';
