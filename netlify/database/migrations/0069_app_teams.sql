-- Season Teams in the phone app can be turned off (December 2026, the owner asked): the admin chooses on the club page's
-- Admin > Phone app, as with the payments and social games. On to start with. Turned off, the phone app hides Season Teams
-- on Home and the leaderboard's Teams tab; the website, the teams and their points stay as they are.
-- Never edit this file once it has been applied: add a new numbered migration instead.
ALTER TABLE app_settings ADD COLUMN season_teams BOOLEAN NOT NULL DEFAULT TRUE;
