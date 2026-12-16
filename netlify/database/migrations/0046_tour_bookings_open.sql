-- When members can start answering a tour (December 2026, the owner asked). Before that day the tour shows among the
-- events with "Bookings open" and the day, members can't say Yes or Maybe, and the phone app's Home has no tour card.
-- Empty means bookings are open now (every tour before this).
ALTER TABLE tours ADD COLUMN bookings_open_on DATE;
