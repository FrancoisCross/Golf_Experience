-- An event's divisions by handicap: [{ "name": "Division A", "lo": null, "hi": 18 }, ...] in order; none by default.
-- Players are placed in the first division their Handicap Index fits.
ALTER TABLE games ADD COLUMN divisions JSONB NOT NULL DEFAULT '[]';
-- The Handicap Index a member played off, kept when their round is closed, so their division at a past event
-- doesn't change when their index does
ALTER TABLE bookings ADD COLUMN play_index TEXT;
