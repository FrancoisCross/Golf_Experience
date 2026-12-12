-- The phone app's banner picture (December 2026, the owner asked): the admin uploads pictures and chooses the one
-- every screen of the app shows at the top. With none chosen, the app shows its own (public/img/course.webp).
-- The picture is kept here, shrunk by the page to 1200px wide before it's sent, as base64 text.
CREATE TABLE app_banners (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '' CHECK (char_length(name) <= 80),
  mime TEXT NOT NULL CHECK (mime IN ('image/webp', 'image/jpeg', 'image/png')),
  data TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  -- Which part of the picture shows when the banner crops it: 0 the top, 100 the foot
  pos INTEGER NOT NULL DEFAULT 55 CHECK (pos BETWEEN 0 AND 100),
  in_use BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Only one picture is in use at a time; checked at the end of the statement, so choosing another one swaps them in one go
  EXCLUDE USING btree (in_use WITH =) WHERE (in_use) DEFERRABLE INITIALLY DEFERRED
);
