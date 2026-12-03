-- The club join link: one link, shared by WhatsApp or email, that lets anyone who opens it
-- add themselves as a member with their own details.
-- Unlike invite and sign-in links, the token itself is kept (not only a hash), so organisers can
-- copy and share the same link again. It can only create a new member, never sign in as an existing one.
-- There is at most one link: making a new one replaces the old, and turning it off deletes it.
-- Never edit this file once it has been applied: add a new numbered migration instead.

CREATE TABLE join_links (
  token TEXT PRIMARY KEY,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- So organisers can see who added themselves with the link
ALTER TABLE members ADD COLUMN joined_by_link BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX members_joined_by_link_idx ON members (created_at) WHERE joined_by_link;
