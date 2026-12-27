-- Removing a member marks them removed instead of deleting them (December 2026, the owner asked, after the code review:
-- deleting took their bookings, challenge entries, tour places and call outs with them, so past results, leaderboards,
-- challenge winners and the Pink Scooter changed). A removed member can't sign in and isn't listed or offered anywhere,
-- but everything they played stays as it was. Their email and username are free for someone else, so the unique
-- indexes leave removed members out.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE members DROP CONSTRAINT members_status_check;
ALTER TABLE members ADD CONSTRAINT members_status_check CHECK (status IN ('invited', 'active', 'removed'));
ALTER TABLE members ADD COLUMN removed_at TIMESTAMPTZ;

DROP INDEX members_email_key;
CREATE UNIQUE INDEX members_email_key ON members (LOWER(email)) WHERE status <> 'removed';
DROP INDEX members_username_key;
CREATE UNIQUE INDEX members_username_key ON members (LOWER(username)) WHERE username IS NOT NULL AND status <> 'removed';
