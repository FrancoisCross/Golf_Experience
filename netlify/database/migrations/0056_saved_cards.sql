-- An event's scorecards are saved once its round is closed for everyone (December 2026, after the code review): each
-- player's card, the strokes they received and their playing handicap, each hole's Stableford points, the singles
-- match play, and the course's pars and stroke indexes, as they were when the round closed. Before, they were worked
-- out again from the course card each time, so editing a course (from Golf NZ, say) changed past playing handicaps,
-- singles results, Match Play points and Call Out results, and Match Play, Call Outs and My Golf did that work on every
-- view. Nothing in a closed round can change, so the saved copy stays right; making the round active again clears it.
-- Events closed before this are worked out and saved the first time they're looked at.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE games ADD COLUMN cards JSONB;
