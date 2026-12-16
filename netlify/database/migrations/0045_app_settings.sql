-- The phone app's settings (December 2026, the owner asked): the admin chooses, on the club page's Admin › Phone app,
-- which payment places the phone app shows members: Home's Payments button (AGA Subs and the AGC Handicap fee), an
-- event's Your payments and a tour's Your payments. All shown to start with. The website is unchanged. One row.
CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  pay_fees BOOLEAN NOT NULL DEFAULT TRUE,
  pay_games BOOLEAN NOT NULL DEFAULT TRUE,
  pay_tours BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ
);
INSERT INTO app_settings (id) VALUES (1);
