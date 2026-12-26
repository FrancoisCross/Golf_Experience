-- Social games (December 2026, the owner asked): a game any member sets up in the phone app for some friends, apart from
-- the club's events. It's an event marked social, so the line-up, groups, scoring shared between phones and scorecards
-- work as for any event, but it gives no points and counts for no competition (club champs, divisions, Pink Scooter,
-- challenges, the knockout, Match Play, Call Outs), isn't one of the club's events (lists, booking days, Previous rounds,
-- Finance), and only its players and the member who set it up (games.created_by) see it. That member runs it as an
-- organiser would.
ALTER TABLE games ADD COLUMN social BOOLEAN NOT NULL DEFAULT FALSE;
