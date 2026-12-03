-- Stage 1: members, their sign-in tokens, and failed sign-ins.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE members (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  username TEXT,
  password_hash TEXT,
  phone TEXT NOT NULL DEFAULT '',
  golf_nz_number TEXT NOT NULL DEFAULT '',
  handicap_index TEXT NOT NULL DEFAULT '',
  default_tee TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'organiser', 'member')),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX members_email_key ON members (LOWER(email));
CREATE UNIQUE INDEX members_username_key ON members (LOWER(username)) WHERE username IS NOT NULL;

-- Invite links, sign-in links and sessions. Only a SHA-256 hash of each token is stored;
-- the token itself is only ever in the link or the session cookie.
CREATE TABLE tokens (
  token_hash TEXT PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'signin', 'session')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX tokens_member_kind_idx ON tokens (member_id, kind);

-- Failed password sign-ins, used to slow down password guessing.
CREATE TABLE login_failures (
  login TEXT NOT NULL,
  failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX login_failures_login_idx ON login_failures (login, failed_at);
