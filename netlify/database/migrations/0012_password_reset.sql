-- Setting a new password without the old one (December 2026).
-- Signing in with a sign-in link, or with the admin recovery key, also makes a 'reset' token: it works once,
-- for 30 minutes, and lets that member set a new password without typing their old one.
ALTER TABLE tokens DROP CONSTRAINT tokens_kind_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_kind_check CHECK (kind IN ('invite', 'signin', 'session', 'reset'));
