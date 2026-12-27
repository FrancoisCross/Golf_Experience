-- Social games can be turned off (December 2026, the owner asked): the admin chooses on the club page's Admin › Phone
-- app, as with the payments, whether members can set up social games. On to start with. Turned off, the phone app
-- hides Set up a social game and the server refuses new ones; social games already set up still work.
ALTER TABLE app_settings ADD COLUMN social_games BOOLEAN NOT NULL DEFAULT TRUE;
