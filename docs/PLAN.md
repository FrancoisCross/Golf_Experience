# AGA golf app: plan

AGA (renamed from "Wainui Golf Club" in the app) plays at Wainui, which stays the default course and the course card.

Growing the scoring page into a club app on Netlify's free plan: a members area, game-day bookings with carts and prices, live shared scoring, each member's round history, and a season championship decided by individual Stableford finishes. Built in five stages, each usable before the next starts.

## A game day, from setup to season points

1. **Organiser creates the game:** course, date, tee time, game format, NZ$ per game and per cart.
2. **Members are invited:** an email to everyone, plus one WhatsApp link for the group chat.
3. **Members book:** sign in, answer Yes or No, and choose whether they want a cart. When the game has a number of players and it's full, a Yes goes on the waiting list.
4. **Close bookings and pair:** about 4 days before, the organiser closes bookings and puts the Yes list into matches (four-balls), by hand or with the random draw, which keeps cart players together.
5. **Start round:** each player opens the game in the scoring app with **Start round**, which loads the line-up and goes straight to the scores.
6. **Live scoring:** the same scores on every phone, with the game format locked.
7. **Results saved:** added to each member's history and to the season points.

## Build stages

| Stage | What it adds | Status |
|---|---|---|
| 0 | Scoring app on one page (`public/scoring.html`, `index.html` until December 2026): 19 game formats, Blue v Red, totals, Stableford leaderboard. Saves on each phone only. | Done |
| 1. Foundation | Database, organiser login, adding and inviting members, member setup page (`public/index.html`, the main page; `club.html` until December 2026) | Built, tested locally |
| 2. Events and bookings | Create games, email and WhatsApp links, Yes/No, carts, money owed | Built, tested locally. Email waits for Resend and a domain |
| 3. Pairing and scoring | Part 1: line-ups (players from bookings and guests, placed in matches and teams) loaded into the scoring app. Part 2: live shared scoring in the database | Built, tested locally |
| 4. History and season | Majors, Stableford points typed in after each game, the club champs leaderboard and game winners (built, tested locally). Each member's rounds still to come | Part built |
| 5. Later | Individual WhatsApp messages (a paid business service) | |

## Decisions so far

| Topic | Decision |
|---|---|
| Hosting | Netlify free plan while testing |
| Code | GitHub repository, edited in Visual Studio Code |
| Email | Resend free plan (3,000 a month, 100 a day) |
| Domain name | Not yet |
| Joining | One club join link, shared by WhatsApp or email: people open it and enter their own details, username and optional password. Organisers can still add and invite someone themselves |
| WhatsApp | One link for the group chat now; individual messages later |
| Bookings | Yes or No, plus cart; the organiser closes bookings |
| Number of players | Optional, per game. Members who said Yes and guests both take a spot. When the game is full, a Yes goes on a waiting list (first to ask, first in); nobody is moved in automatically: the organiser moves the next person in, or the first person waiting takes a free spot themselves. Organisers can go over the number |
| Prices | NZ$ per game and per cart; tracked only, not paid online |
| Pairing | About 4 days before the game, by hand or with the random draw: four-balls (2 a side) when the format allows it, groups as even as possible (10 players are a four-ball and two three-balls), cart players paired as partners. Matches tee off in order, Match 1 first, and can be moved up or down |
| Organisers | The admin chooses which members can run and organise games |
| Season points (club champs) | In each game, members are placed by Stableford points and earn their place's points from the points table (Regular or Major column). Best 7 games count; average = that total ÷ 7; qualify after 5 games. Calendar year |
| Ties | Members on the same Stableford points in a game each get the higher place's points until an organiser gives the positions (after a countback, for example; players can still share one); on the leaderboard, equal totals share a place |
| Golf tour | Golf tour games are played and shown like any game but don't count for the club champs |
| Points table | Edited by the admin only, on the Admin screen (organisers could until December 2026), per year; a year uses its own table or the latest earlier one |
| Challenges (December 2026) | Longest drive, Nearest the pin, Straightest drive, Longest putt and any the admin adds, each with points for a win, kept on the Admin screen. Organisers add them to events (the same one more than once, each on its own hole). During the round the players (and organisers) enter who won each on its hole, with what they did; the last one entered is the winner, so a better shot later is simply entered again, and a wrong entry can be deleted. A member's win adds its points to their points for that event, so it can lift it into their best 7 |
| Match play points (December 2026) | Match play has its own leaderboard (Match Play), apart from the club champs: a Match Play Knockout match won earns points for its round (earlier rounds, quarter-final, semi-final, a division’s final, the overall final), and an event’s singles match play earns points for a win or a halved match (a singles that is also a knockout match counts for the knockout only). The admin sets the points for each year on Admin › Match play. Challenges also have their own leaderboard, and an icon the admin chooses |
| Pink Scooter (December 2026) | In each event the full member who finishes last overall (not in a division) gets one point on the Pink Scooter leaderboard; players level in last place each get one. Only events whose round is closed for everyone count, not golf tour events |
| Guests | Guests can have points typed in, but only members (playing as AGA members) are placed, win games or appear on the leaderboard |
| Look (December 2026) | The "Fairway" design, chosen from three samples: a green banner (#0C6B43) with mown stripes, a yellow flag (#F5C518), Barlow and Barlow Condensed, white cards with clean lines; tabs in the banner on a computer and as a bar with icons at the bottom of a phone. The games list opens with the next game in a big card with Yes/No; the leaderboard shows the top three on a podium |
| Getting points in | An organiser types them in on the game page after each game, from the app or the score cards |

## Still to confirm

- **Handicap adjustment for the December final:** the top-ranked players get a handicap adjustment for the final game. How many players and by how much is still to be decided, so the app doesn't do it yet.

- **Reminder before bookings close:** working assumption no reminders for now.

---

## Stage 1 design (Foundation)

### Roles
- **Admin:** the club organiser. Can do everything, including adding organisers, changing roles and removing members. The last admin can't stop being admin.
- **Organiser:** can add and invite members, edit their details, make sign-in links for them, and run games. Organisers can't change other organisers or the admin, so an organiser can't make a sign-in link for the admin.
- **Member:** can edit their own details, change their password and book games.

### Joining and signing in
1. An organiser adds a member's name and email.
2. The app creates a one-time invite link (valid 14 days) and emails it. If email isn't set up, the organiser copies the link and sends it by WhatsApp or text.
3. The member opens the link, checks their details (phone, Golf NZ number, Handicap Index; a usual tee until December 2026, see below), picks a username and optionally a password.
4. Signing in later: username or email plus password, or a sign-in link (emailed, or copied by an organiser for members without a password).
5. The very first person to open a brand-new site creates the admin account. A password is optional for the admin too; without one, signing out warns that they can’t get back in until they add a password or email is set up.

Without a domain name, Resend can probably only send to your own email address, so copying links is the fallback until a domain is added.

### Database tables (Postgres via Netlify Database)

The exact tables are in `netlify/database/migrations/0001_members.sql`.
- `members`: name, email, username, password hash, phone, Golf NZ number, Handicap Index, usual tee (unused since December 2026), role (admin, organiser or member) and status (invited or active). Emails and usernames are unique, ignoring capitals.
- `tokens`: invite links (14 days), sign-in links (30 minutes emailed, 24 hours shared by an organiser) and sessions (extended when used, ending after 60 days without use). Only a SHA-256 hash of each is stored.
- `login_failures`: wrong passwords. After 10 for the same username or email in 15 minutes, sign-in waits.

### Server API (one Netlify Function at `/api/*`)

| Route | Who | What it does |
|---|---|---|
| `GET /api/status` | anyone | Whether the site needs its first admin, who is signed in |
| `POST /api/setup` | first visitor only | Creates the admin account |
| `POST /api/login` | anyone | Username or email plus password |
| `POST /api/logout` | signed in | Ends the session |
| `POST /api/signin-link` | anyone | Emails a 30-minute sign-in link |
| `POST /api/signin` | anyone | Uses a sign-in link |
| `GET/PUT /api/me` | signed in | Read or edit your own details |
| `POST /api/me/password` | signed in | Set or change your password |
| `GET/POST /api/invite/:token` | invite holder | Read the invite, then complete setup |
| `GET/POST /api/members` | organiser | List or add members |
| `POST /api/members/:id/invite` | organiser | New invite link |
| `POST /api/members/:id/signin-link` | organiser | Sign-in link to share (24 hours) |
| `PATCH /api/members/:id` | organiser (roles: admin) | Edit details or role |
| `DELETE /api/members/:id` | admin | Remove a member and their bookings |

"Not allowed" and "not found" answers are sent as HTTP 400 with a `code` of `forbidden` or `not_found`, not as 403 and 404. Netlify's local test server (`netlify dev`) replaces a 403 or 404 from a function at a custom address like `/api/*` with its own "page not found", which loses the message.

### Security notes
- Passwords hashed with scrypt (Node's built-in `crypto`), compared in constant time.
- Sessions in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie, stored only as a hash. Using the app extends a session (at most once a day) to 60 days from then, so it ends after 60 days without use, or on signing out.
- Invite and sign-in links are single-use and expire.
- Changes must be sent as JSON from the app's own address, so another website can't make them on a member's behalf.
- Names, emails, phone numbers and handicaps are personal information under the NZ Privacy Act 2020: collect only what's needed, let members see and correct their own details.

### Environment variables (Netlify > Project configuration > Environment variables)
- `RESEND_API_KEY`: from resend.com, to send emails. Without it, the app shows links to copy.
- `EMAIL_FROM`: optional, for example `AGA <golf@yourdomain.co.nz>` once you have a domain.

### Netlify Database notes
- Installing `@netlify/database` (`npm install @netlify/database` or `netlify database init`) provisions the database.
- Query from a function:
  ```js
  import { getDatabase } from "@netlify/database";
  const db = getDatabase();
  const rows = await db.sql`SELECT * FROM members WHERE id = ${id}`; // values are parameterised
  ```
- Migrations go in `netlify/database/migrations/` named `<number>_<slug>.sql` (for example `0001_members.sql`). Netlify applies them on each deploy.
- Locally, `netlify dev` runs a local database; apply migrations with `netlify database migrations apply`.
- Docs: <https://docs.netlify.com/build/data-and-storage/netlify-database/>
- Netlify Database uses credits on credit-based plans (the Free plan has a 300-credit limit).

---

## Stage 2 design (Events and bookings)

### A game
An organiser creates a game with an optional name (such as "Club Champs"; without one the game is shown by its format), the course (Wainui unless changed), date between 2000 and 2100, optional tee time, game format (one of the scoring app's 19), NZ$ per game, NZ$ per cart, and notes. A game is **open** (members can answer), **closed** (only organisers can change answers) or **cancelled**. Organisers can edit or delete a game.

### Bookings
- A member answers **Yes** or **No** while the game is open and not yet played. A Yes can ask for a cart. Yes opens 30 days before the game (golf tour events any time): see "When members can say Yes, and when a round can start" below.
- A Yes owes the game price, plus the cart price with a cart. A No owes nothing and drops the cart.
- The organiser sees every member's answer (or no answer), can change anyone's answer and cart even after bookings close, and ticks **Paid**. Money is tracked only, not paid online.
- When a member changes their own answer, a Paid tick stays.
- Members see who is playing (names and carts), not other members' money.

### Telling members
- **Share on WhatsApp** or **Copy link**: the link opens the game in the club page.
- **Email members**: emails every member who has set up their account. Needs `RESEND_API_KEY`; until then the app says email isn't set up.

### Database tables
In `netlify/database/migrations/0002_games_and_bookings.sql`:
- `games`: course, play date, tee time, format, game and cart prices in cents, notes, status, who created it.
- `bookings`: one row per member who has answered a game: answer, cart, paid, who last changed it. Removing a member or a game removes their bookings.

### Server API

| Route | Who | What it does |
|---|---|---|
| `GET /api/games` | signed in | Upcoming games and the last 90 days, with counts and your own answer. With `?year=2026`, every game in that year instead (the year calendar) |
| `POST /api/games` | organiser | Create a game |
| `GET /api/games/:id` | signed in | The game, your answer and who's playing; organisers also get every booking and the totals |
| `PATCH /api/games/:id` | organiser | Edit a game, or open, close or cancel it |
| `DELETE /api/games/:id` | organiser | Delete a game and its bookings |
| `PUT /api/games/:id/booking` | signed in | Your own answer and cart, while open and not yet played |
| `PUT /api/games/:id/bookings/:memberId` | organiser | Anyone's answer, cart or paid; an empty answer removes it |
| `POST /api/games/:id/email` | organiser | Email every member who has set up their account |

---

## Stage 3 design, part 1 (Line-ups and guests)

### The line-up
- Everyone playing is in the game's line-up: members who said Yes, and guests.
- An organiser puts each player in a match (1 to 18) and a team (Blue or Red) with one choice, for example "Match 2 · Red", and can choose a tee for this game (otherwise the event's tee, else the course's usual tee; it was the member's usual tee until December 2026).
- The club page warns when a match doesn't suit the game format, for example "2 scores to count (pairs) needs 2 players on each team". The team sizes copy the scoring app's.
- Members see the line-up on the game page (names only, by match) and which match they're in.
- A member who says No leaves the line-up. Changing a Yes (adding a cart) keeps their place.

### Guests
- An organiser adds a guest to one game with a name, an optional Handicap Index, a tee and a cart. Guests can be edited, moved and removed.
- A guest owes the same as a member and appears under Bookings and money, with Paid.

### The scoring app
- **Open in the scoring app** (for members playing, and organisers) opens `scoring.html?game=ID`. The scoring app reads the line-up and fills in its players: name, Handicap Index, tee, team and match, with the game's format.
- Players keep the same id each time (`m12` for member 12, `g3` for guest 3). Loading the same game again after scoring has started keeps the scores. Loading a different game clears them, after asking.
- Players not yet in a match are left out and listed. The phone opens at its owner's match.
- Part 2 (December 2026): each phone keeps its scores and shares them through the club server. A phone sends the scores entered on it a moment after they're entered and gets every score in the game back; an open screen asks again every minute (every 15 seconds until December 2026: a minute uses fewer of the club's Netlify credits), and stops once the round is closed for everyone. A player who opens the game later, on another phone, gets the scores already entered. Members change scores only in their own group, and closed rounds don't change. Without a connection, scores stay on the phone and go when it's back.

### Who sees handicaps
Handicap Indexes and tees are shared with the other players in a game you play, because the scoring needs them. Phone numbers and emails stay with the organisers. The invite page and My details say so.

### Database
In `netlify/database/migrations/0003_lineup_and_guests.sql`: `bookings` gains `team`, `match_no` and `tee`; a new `guests` table holds each guest's name, handicap, tee, cart, paid, team and match.

### Server API

| Route | Who | What it does |
|---|---|---|
| `GET /api/games/:id/lineup` | organisers, and members playing | Everyone playing, with handicap, tee, team and match, for the scoring app |
| `PUT /api/games/:id/bookings/:memberId` | organiser | Now also `team` + `matchNo` (or `team: ""` for not placed) and `tee` |
| `POST /api/games/:id/guests` | organiser | Add a guest |
| `PATCH /api/games/:id/guests/:guestId` | organiser | Change a guest's details, cart, paid or place |
| `DELETE /api/games/:id/guests/:guestId` | organiser | Remove a guest |

---

## The club join link

- An organiser makes the link on the Members screen, then shares it with **Share on WhatsApp**, **Email** (opens their own email app with a message ready) or **Copy link**. The same link can be copied again later.
- Anyone who opens it sees **Join AGA**. They enter their name, email, phone, Golf NZ number, Handicap Index (and a usual tee until December 2026; only name and email are required), choose a username and, optionally, a password. They become a member straight away and are signed in.
- An email or username already in use is refused, with a pointer to signing in instead. At most 30 people can join with the link in an hour.
- **Make a new link** replaces it, so the old one stops working (for when it has gone further than meant). **Turn the link off** stops joining until a new link is made. People who joined stay members, marked "joined with the link" in the Members list.
- The link's token is stored as it is, not only as a hash, so organisers can copy the same link again. It can only create new members, never sign in as an existing one.

Database: `netlify/database/migrations/0004_join_link.sql` adds `join_links` (one row at most) and `members.joined_by_link`.

| Route | Who | What it does |
|---|---|---|
| `GET /api/join-link` | organiser | The current join link, or none |
| `POST /api/join-link` | organiser | Make a new join link, replacing any old one |
| `DELETE /api/join-link` | organiser | Turn the join link off |
| `GET /api/join/:token` | anyone | Whether a join link works |
| `POST /api/join/:token` | anyone with the link | Join with your details; signs you in |

---

## Game names, the year calendar and the sign in/out button

- **Game name:** optional, up to 80 characters, set when creating or editing a game. A named game shows its name as the title on the games list, the calendar and the game page, with the format underneath. WhatsApp messages, emails and the scoring app use the name too ("Players from Club Champs on Saturday 12 December"). Games without a name show their format, as before. Database: `netlify/database/migrations/0005_game_name.sql` adds `games.name`.
- **Year calendar** (`#year`, or `#year=2027` for another year): every game in the year, month by month, past and coming up, with cancelled games crossed out and your own answer on each. Everyone signed in can see it; organisers get a New event button there. It is reached from the **Year calendar** button on the Events screen, and a game opened from it goes back to it. Game dates must be between 2000 and 2100 so every game can be found on the calendar.
- **Sign in / Sign out button:** top right of the club page. Signed in, it asks "Sign out of the AGA app on this device?" (with the stronger warning for people without a password when email isn't set up, as on My details). Signed out, it opens the sign-in form, including from a join or invite page.

---

## Club champs: game types, points, the points table and the leaderboard

The club championship encourages players to play throughout the year and recognises committed players.

- **Type of game:** Normal game, Major or Golf tour, set on the game form. Majors show a gold MAJOR tag and golf tour games a grey GOLF TOUR tag (games list, calendar, game page, leaderboard and the scoring app). Golf tour games don't count for the club champs. A game can't be both.
- **Points:** players close their rounds in the scoring app, which sends their Stableford points, and an organiser closes the round for everyone on the game page (see Courses, closing rounds and final results below). Then organisers check and change each player's final points under **Round and results** (whole numbers from 0 to 99). An empty box clears that player's points. Changing a member's answer to No clears their points. Cancelled games have no points.
- **Results on the game page:** everyone sees the players best first, with the winner (or winners, on equal points) and each member's club champs points for their place. Guests are listed but not placed.
- **Points for a place:** in each counting game, members are placed by Stableford points (guests don't take a place). Members on the same Stableford points each get the higher place: two tied for 2nd both get 2nd place's points and the next member is 4th. Once an organiser gives the positions on a previous round, those positions count instead. Each place earns the points in the year's **points table**: the Regular column for normal games, the Major column for Majors. Places after the end of the table earn nothing.
- **Points table** (`#points=YYYY`, from the leaderboard): the club's table (1st 500 / 600 for a Major, 2nd 300 / 330, down to 50th 8.50 / 9.63) is stored for 2000, so every year uses it until it's changed. The admin and organisers can change any value, add places or remove the last one, and save the table for a year: that year and later years without their own table use it, and earlier years keep theirs, so past leaderboards don't change. Everyone can see it.
- **Leaderboard** (`#leaderboard`, a tab on the club page), for a calendar year: each member's **best 7** games count towards their total, and their **average is that total divided by 7** (always 7, so playing more games helps). Members **qualify after 5 games**; qualified members are ranked by average (equal averages share a place), and members still to qualify are at the bottom of the same table, under a "Still to qualify" line, with how many more games they need. It shows games, total, average, wins and Majors. Underneath, every game in the year shows its winner, "Coming up", "Results once the round is closed" or "No positions given yet"; golf tour games show their winner but are marked as not counting. Only previous rounds count (see below).

Database: `netlify/database/migrations/0006_majors_and_points.sql` adds `games.major`, `bookings.points` and `guests.points`; `0007_points_table.sql` adds `points_table` (year, place, regular, major, in hundredths) with the club's table for 2000; `0008_golf_tour.sql` adds `games.tour`. The rules are `CHAMPS_MIN_GAMES` (5) and `CHAMPS_BEST_OF` (7) in `api.mjs`.

| Route | Who | What it does |
|---|---|---|
| `PUT /api/games/:id/results` | organiser | Each player's points: `{ points: { "m12": 36, "g3": 30 } }`, once the round is closed |
| `GET /api/leaderboard?year=2026` | signed in | The year's members (place, qualified, games, counted, total, average, Stableford, Majors, wins) and each game's winners |
| `GET /api/points-table/2026` | signed in | The points table a year uses, and the year it was set for |
| `PUT /api/points-table/2026` | organiser | Set a year's table: `{ places: [{ regular, major }, ...] }` for place 1, 2, 3 and so on |

## The main page and the scoring app's club games

- The club page is the site's main page (`/`). The scoring app is `scoring.html`, under the **Play** tab (called Scoring until December 2026). Old `club.html` links still work.
- The scoring app's Game screen lists the club's games from three days ago onwards (organisers see all of them; members see the ones they said Yes to). Each has **Start round**, which loads the players and opens the Scores screen (**Continue round** once scores are in), and **Set up the groups** for organisers (the game's line-up on the club page) or **See the players** for members (the Players screen). Loading adds everyone who said Yes and the guests: players the organiser has placed keep their match and team, and anyone not placed yet is put in a match automatically (filling gaps first, at the game's usual team size, such as 2 a side). Players can then change any team or match on the Players screen. When nothing has changed at the club since the game was loaded on the phone, Start round just carries on.
- **Start a new game** (in its own box under the club games) clears the phone's players and scores for a game that isn't a club game.

## Events, one round at a time and the Stableford card (December 2026)

- **Events:** the club page's Games tab and screen are called **Events**: the tab, the list (Next event, Recent events), the year calendar, **New event** and the event form (Event name, Create event), **Edit event**, cancelling and deleting. The addresses stay `#games`, `#newgame` and `#editgame=ID`, and inside an event the words about the game played (format, game type) stay.
- **One round at a time:** a phone holds one round. It is open once a score is entered, until every player with scores has finished: in a club game when their round is closed, in a game of your own when they have all 18 holes. While it's open, the scoring app opens on the Game screen with **Round in progress** (holes played, rounds closed), **Continue round** (the Scores screen) and **End this round** (clears the phone's players and scores, after asking); the other club games' Start round and **Start a new game** are switched off, and a Start round from the club page for another game comes back to the Game screen with a message. When everyone has finished, the card says **Round finished**, and the next game can be started.
- **Stableford screen:** a **Strokes** column, the total strokes played so far, and a card under the table for one player (or team, in shared-ball games), chosen by tapping their name or from the list: each hole's par, stroke index, the strokes received, the score, the net score and the points, with Out, In and Total rows and the points, strokes and holes played at the top.
- **No pickups:** the Scores screen's **Pick up** button is gone, and typing P isn't accepted: every hole needs a score from 1 to 15. A pickup already saved on a phone before the change still counts as it did (0 Stableford points). (The + and − buttons have since given way to a number pad: the pad puts in the score.)

## Number of players, the waiting list and the groups (December 2026)

- **Number of players** (on the New game and Edit game form, optional): how many can play. Members who said Yes and guests both take a spot. The game page shows **Playing** ("12 of 24"), **Spots left** and the **Waiting list**; the games list and the year calendar show "12 of 24 playing" and how many are waiting.
- **Waiting list:** when the game is full (or others are already waiting), a member's Yes button reads **Join the waiting list**, and saying Yes puts them on it, in the order they asked. Members see the waiting list (names, in order) under Who's playing. Saying No takes them off it. A cart asked for while waiting is kept for when they get in.
- **Getting in:** nobody is moved in automatically. When a spot is free, organisers see a **Waiting list** panel on the game page with **Move into the game** for each person (the first one highlighted). The first person waiting can also press **Take the spot** themselves while a spot is free. Organisers can also move someone in over the number of players, or set anyone's answer to Waiting in Bookings and money.
- **Random draw** (organisers, in the game's Line-up): puts everyone playing into matches at random, replacing any matches already set (it asks first). Four-balls (2 a side) when the format allows it; singles is 1 a side, and Best balls and Yellow ball 3 a side. Groups are as even as possible, bigger ones first: 10 players are a four-ball and two three-balls. Players who asked for a cart are paired up and put in the same group, as partners on one team when it has room for two. Members waiting aren't drawn. Organisers can then move anyone with their match and team box.
- **Tee-off order:** matches tee off in order, Match 1 first. ↑ and ↓ beside each match swap it with the match before or after it.
- **Into the scoring:** the game page has **Start round** (the scoring app loads the line-up and opens the scores, `scoring.html?game=ID#scores`) and, for organisers, **Set up the groups** (scrolls to the line-up) or, for members, **See the players**. `#lineup=ID` opens a game at its line-up; the scoring app's Set up the groups uses it.

Database: `netlify/database/migrations/0009_players_and_waiting_list.sql` adds `games.max_players` (1 to 200, empty for no limit), the answer `wait` for bookings, and `bookings.waiting_since` (the waiting list's order).

| Route | Who | What it does |
|---|---|---|
| `PUT /api/games/:id/booking` | member | Now answers `{ answer: "yes" }` or `{ answer: "wait", waitingPlace }` |
| `PUT /api/games/:id/bookings/:memberId` | organiser | `answer` can also be `"wait"`; `"yes"` moves someone in, even over the number of players |
| `POST /api/games/:id/draw` | organiser | `{ perSide }` (1 to 4): the random draw, saved for everyone at once. Refused if it needs more than 18 matches |
| `POST /api/games/:id/swap-matches` | organiser | `{ a, b }`: everyone in match a moves to match b and the other way round |

## Courses, closing rounds and final results (December 2026)

- **Courses** (`#courses`, the **Courses** button on the Events screen): the 14 courses from `docs/CourseInfo.xlsx` (Akarana, Clarks Beach, Kauri Cliffs, Maramarua, Muriwai, Omaha, Pukekohe, Pupuke, Wainui, Waipu, Waitangi, Wellsford, Whangaparaoa and Windross Farm). Each has its card: the par and stroke index of every hole, the women's stroke index where the card has one (kept for reference: the scoring uses the stroke index), its tees (par, length, course rating and slope, the rating and slope left empty where they aren't known), the usual tee, and notes on where the card came from. Everyone signed in can see them. Only the admin adds, changes or deletes a course (`#newcourse`, `#editcourse=ID`); a course that games are played on can't be deleted. Renaming a tee keeps its id, so players' tees stay right, and renaming a course renames its games. Changes apply to every game on the course.
- **What the sheet didn't have:** Omaha has no course ratings or slopes, and neither do Maramarua's Yellow and Orange tees, so players on those tees get no strokes until the admin adds them. Wellsford's 9-hole Mauve tee isn't included, because the app scores 18 holes. Hole lengths weren't loaded: the app doesn't use them.
- **A game's course:** the New event and Edit event form choose the course from the list (Wainui for a new game). An older game whose course isn't on the list shows "Other: (its name)" and keeps it. Changing a game's course clears the players' tees for the game. The line-up's tee boxes and the guest form show that course's tees. A player without a tee chosen for the game plays off the event's tee, otherwise off the course's usual tee.
- **In the scoring app:** loading a club game brings its course's card, shown as it is, with "Only the admin can change it". For a game started on the phone, the course card has a list of the club's courses (until scoring starts) or "This phone's own card", which can be changed as before. A tee without a rating gives no course handicap, and the Scores screen says so.
- **Closing a round:** in the scoring app, for club games, once a player has a score on all 18 holes, **Close round** (under the hole result) locks their scores on that phone and sends their card and Stableford points to the club. Players in the game and organisers can close rounds (the phone scoring a match closes each player's); in a shared-ball game the team's card is sent for each of its players. Only organisers and the admin can reopen a round (**Reopen**, in the scoring app or on the game page). Rounds can be closed from the day of the game.
- **Round and results** (the game page, for organisers from the day of the game): each player's round, Still playing or Round closed with the points sent, with **Reopen**; then **Close the round for everyone**, which closes every round and makes the points the phones sent the results. Organisers then check and change the final points (the form shows where a phone sent something different), and give every member their position (see Previous rounds below). **Reopen the round** (now **Make the round active again**) stops the results being changed until it's closed again; the results so far stay. Members see the results, and whether their own round is closed.
- **Leaderboard:** one table for everyone: qualified members by place, then members who haven't played 5 games yet at the bottom, by total.

Database: `netlify/database/migrations/0010_courses.sql` adds `courses` (the card as JSON, with the 14 courses) and `games.course_id` (games matched to a course by name); `0011_closing_rounds.sql` adds `round_closed_at` and `round_closed_by` to games, bookings and guests, `card` and `card_points` to bookings and guests, and `bookings.place_override`. Games that already had results count as closed.

| Route | Who | What it does |
|---|---|---|
| `GET /api/courses`, `GET /api/courses/:id` | signed in | The courses with their cards, and how many games each is played on |
| `POST /api/courses`, `PUT /api/courses/:id` | admin | `{ name, par, si, siWomen, tees: [{ id, name, par, length, cr, slope, usual }], usualTee, notes }`: 18 pars and stroke indexes, up to 15 tees |
| `DELETE /api/courses/:id` | admin | Deletes a course no game is played on |
| `POST /api/games`, `PATCH /api/games/:id` | organiser | Now take `courseId` (empty for a course typed by hand) |
| `POST /api/games/:id/rounds/:key/close` | players in the game, organisers | `{ holes, points }`: closes one player's round ("m12" for member 12, "g3" for guest 3) with all 18 holes (1 to 15, or "P") |
| `POST /api/games/:id/rounds/:key/reopen` | organiser | Reopens one player's round |
| `POST /api/games/:id/close-round` | organiser | Closes the round for everyone: the points sent become the results |
| `POST /api/games/:id/reopen-round` | organiser | Reopens it: the results stay, but can't be changed until it's closed again |
| `PUT /api/games/:id/results` | organiser | Also takes `{ places: { "m12": 1, "m13": 2 } }`, every member's position; only while the round is closed |

## Previous rounds and positions (December 2026)

- **Previous rounds** (a tab on the club page, called **Rounds** on a phone; `#rounds`, or `#rounds=2027` for another year): every event whose round an organiser has closed for everyone, newest first, with the winner, how many played, and for organisers whether every member has a position yet (**Positions to give** or **Positions given**); members see their own place. Closing the round for everyone makes an event a previous round: it leaves the Events list (the year calendar marks it **Previous round**) and the scoring app no longer offers it.
- **Positions:** on a previous round's page, organisers and the admin see every member who played, with their Stableford points (the phones' points filled in) and a **Position** for each, starting from the points (equal points share the higher place). They change any position (after a countback, or for any other reason) and press **Save results**; **Positions from the points** fills them in again from the points typed. Every member who played needs a position, a whole number up to the number of members who played; players who tie can share one. Guests are listed with their points but get no position, so they never push a member down a place. Positions stay when points change. A member's position earns their club champs points from the points table, and 1st is the winner.
- **Make the round active again** (organisers and the admin, on the event's page): the event goes back to Events, and the results stay but can't be changed until the round is closed again.

| Route | Who | What it does |
|---|---|---|
| `GET /api/rounds?year=2026` | signed in | Previous rounds for a year, newest first: each game with `members`, `guestCount`, `given` (members with a position), `winners`, `winningPoints` and `mine` (your place and points) |
| `PUT /api/games/:id/results` | organiser | `{ points, places }`: when `places` is sent, every member playing needs a position from 1 to the number of members playing; guests can't have one |

## Fixes and clean-up (December 2026)

- **Only previous rounds count** for the club champs: an event counts once an organiser has closed its round for everyone. Making the round active again takes it off the leaderboard until it's closed again (the event shows "Results once the round is closed").
- **Positions** follow the Stableford points as the organiser types them; a position chosen by hand stays put, and **Positions from the points** sets them all again. A note warns when a player with more points has a lower position. Once any positions are given, a member without one (someone added later, say) has no place until an organiser gives them one.
- **Answers:** a member can't change their own answer once their round is closed, or the round is closed for everyone; an organiser can, and is asked first, because taking someone out clears their round, points and position. Saying No on the day of the event, after a Yes, asks first. The waiting-list message gives the member's place on the list. Email and WhatsApp aren't offered for a cancelled or past event, and a cancelled event earns no points.
- **How a match is won** (scoring app): the individual games (Stroke play net, Stableford, Modified Stableford, Par/bogey, Maximum score) are won on team totals over the round: the lowest net total, or the most points. Team games (own ball) and shared-ball games have a setting on the Game screen, **Win the match on**: Holes won (match play), the default, or Team totals over the round. Side games (Nassau, Skins, Vegas) keep their own scoring. In match play the result is fixed once a team leads by more holes than are left (10 & 8 stays 10 & 8).
- **Scoring app:** choosing a course from the club's list keeps the phone's own card, and choosing the phone's own card again brings it back. One round at a time counts only the club's players (not players added on the phone), and a team's card is finished once it's closed for every partner. Server errors and signing in again are handled in one place.
- **Clean-up:** unused styles and repeated code removed from both pages; the points table is saved in one step; a club page answer that arrives after you've moved to another page is ignored; forms keep what's typed when the page refreshes.

## Forgotten passwords (December 2026)

- **Members and organisers:** an organiser (for members) or the admin (for anyone) makes a sign-in link and sends it by WhatsApp or text; with email set up, anyone can ask for one on the sign-in screen. Signing in with it opens My details at **Set a new password**, with no need for the old one, for 30 minutes.
- **The admin:** only the admin makes links for organisers and the admin, so the admin has a **recovery key**: a secret they choose and add in Netlify as the environment variable `ADMIN_RECOVERY_KEY` (16 characters or more), then deploy again. On the sign-in screen, **I’m the admin** takes their username or email and the key, signs them in and opens Set a new password. Wrong keys count towards 10 tries in 15 minutes. Whoever can set the key already controls the site.
- **A sign-in the browser doesn't keep:** the club page now says so, instead of failing with an error about "null". This happened while the Netlify project was Private (Netlify team login in front of the site): keep it Public.

| Route | Who | What it does |
|---|---|---|
| `POST /api/signin` | anyone with a sign-in link | Signs in, and also returns `reset` (single use, 30 minutes) |
| `POST /api/recover` | anyone with the recovery key | `{ login, key }`: signs in the admin with that username or email, and returns `reset` |
| `POST /api/me/password` | signed in | `{ password, current }`, or `{ password, reset }` instead of the current password |
| `GET /api/status` | anyone | Also `session`: `none`, `unknown` or `ok` |

Database: `netlify/database/migrations/0012_password_reset.sql` lets the `tokens` table hold `reset` tokens.

## Adding members from a spreadsheet (December 2026)

- **Why not like the courses:** the courses were loaded in a migration, but the GitHub repository is public, and the club's member register (`docs/AGAMembers.xlsx`: names, emails, mobiles and Membership numbers, "only for AGA members") mustn't be published. It stays out of git (`.gitignore`) and goes in through the club page.
- **Members > Add members from a spreadsheet** (organisers): choose an Excel file (.xlsx) or a CSV file. The page reads it itself (no file is sent to the server) and finds the first row of headings with a name (or first name and surname) and an email; it also reads mobile or phone, Membership # or Golf NZ number, and Handicap Index. The server checks every row and the page shows **New members** (ticked), **The same name as a member** (unticked: it may be them with another email), **Already members** and **To fix in the spreadsheet**, with the row and the reason. **Add N members** adds the ticked ones as Invited members, in one go, without sending anything. Choosing the same spreadsheet again later shows only who's new.
- **Setting them up:** an organiser sends each one their invite link, as before, or shares the club join link: someone an organiser added who hasn't set up yet can join with the same email and takes over their entry (organisers and the admin can't be taken over this way). Details they leave empty keep what the organiser entered. This is no weaker than before: anyone with the join link could already join with an email that wasn't on the list.
- **Golf NZ numbers** can have a `-`, as on the card (123-4567).

| Route | Who | What it does |
|---|---|---|
| `POST /api/members/import` | organisers | `{ members: [{ row, name, email, phone, golfNzNumber, handicapIndex }], add }`: each row comes back as `{ row, status, why }` (`ready`, `name`, `member` or `problem`); with `add: true` the ready and name rows sent are added (up to 300) |
| `POST /api/join/:token` | anyone with the join link | Now also takes over an invited member's entry with the same email |

## Past results from a spreadsheet (December 2026)

- **Why:** to put the club's 2026 results (before the app was used) into the app, so the leaderboard and Previous rounds have them, and to check the leaderboard against the club's own spreadsheet.
- **The file:** `docs/2026_Rounds_import.xlsx` is the club's 2026 standings sheet (`docs/2026_Rounds.xlsx`: a Position and Points column for each event, with the course and the month above) turned into one row per player per event: **Date**, **Course**, **Event name** (empty), **Major**, **Name**, **Surname**, **Position**. Its **Events** sheet lists the events and their winners, and **Expected leaderboard** is what the app should show: each player's best 7 games from the points table, the average (÷ 7), and who has qualified (5 games). Both files are kept out of git: the repository is public.
  - The dates are the 1st of each month, as in the standings sheet: change them in the file before importing if the real days are known.
  - Majors were worked out from the points: North Shore, Warkworth and Wainui (every player's points are the Major column's for their place). The other six are normal events. Gemini has no results, so it isn't in the file.
  - Players' points in the sheet all match the club's points table, and the best-7 totals match the sheet's.
- **Previous rounds > Add past results from a spreadsheet** (organisers): choose the file. The page reads it, one event per day and course, and the server checks it. The preview shows **Events to add** (with Majors, the number of players, and courses not on the club's list), **Players who aren't members**, each with a list to choose who they are or leave them out (a member whose name is within two letters is suggested), **Already in the app** (an event on that day at that course) and **To fix in the spreadsheet**. **Add N events** adds them one at a time.
- **What's added:** each event is a Stableford event, closed, with its round closed for everyone, and each member's position. It shows in Previous rounds and counts on the leaderboard straight away; organisers can open it to change positions. Players who aren't members are left out, as guests would be. In the 2026 file one player's name is spelt differently from the members list (the close match is suggested), and one player isn't a member (3 events): add them as a member first to include them.
- **No member 1st:** when a guest or a non-member won (North Shore 2026 has no 1st place among members), Previous rounds and the leaderboard's event winners say "No member has 1st place".
- **Testing it (December 2026):** after adding the 49 members from `docs/AGAMembers.xlsx` and these results on a test copy, the app's 2026 leaderboard matched the Expected leaderboard sheet for all 49 players (place, games, qualified, best-7 total and average), with the player who isn't a member left out.

| Route | Who | What it does |
|---|---|---|
| `POST /api/rounds/import` | organisers | `{ events: [{ date, course, name, major, results: [{ row, name, place, memberId }] }], add }`: each event comes back with `existing`, `why` and its results (`status` ok, choose or problem, with `memberId`), plus the members to choose from; with `add: true` adds the events that are ready |

## When members can say Yes, and when a round can start (December 2026)

- **Saying Yes opens 30 days before an event.** Before then a member's Yes button is switched off, with "You can say you're playing from (day), 30 days before the event. You can say No now if you won't be playing." The Events list and the year calendar show a **Bookings open (day)** pill instead of Answer. Golf tour events can be said Yes to any time. Members can say No any time.
  - Organisers can still put anyone in (or move them off the waiting list) before then.
  - Someone already playing (for example put in by an organiser) or on the waiting list can still change their booking, such as asking for a cart.
  - Joining the waiting list counts as saying Yes, so it opens at the same time.
- **A round can be started from the day before, at the tee time** (New Zealand time, allowing for daylight saving), or from midnight the day before when the event has no tee time. Before then:
  - The club page shows **Start round** switched off, with "The round can be started in the scoring app from (day) at (time), the day before the event." Organisers can still set up the groups.
  - The scoring app's club games show Start round switched off, with when it opens; for members **See the players** goes to the event on the club page. Opening the scoring app straight from a link to the event says when it can start and stays on the Game screen.
  - An event already loaded on the phone carries on as before.
- **How it works:** the server sends each event's `bookingsOpenOn` (a date; null for golf tour events) and `startsFrom` (a moment in time), and refuses a member's own Yes before `bookingsOpenOn`. Both pages use these, so the rules are in one place (`BOOKING_DAYS` and `START_DAYS_BEFORE` at the top of `api.mjs`).

## Membership, dragging the groups, tee times, match play and countbacks (December 2026)

- **Membership:** each member is a **Full member** (everyone to start with), **Waiting to join** or a **Guest member**. Organisers set it when adding a member or on the member's page; the Members list shows it, with a count of each. It's for the club's records only: it doesn't change bookings, the line-up or the leaderboard.
- **Dragging the groups (computers):** in the line-up, organisers can drag a player onto a team in a match, onto another player to swap the two, onto "Not in a match yet", or onto the box that starts the next match. Phones and tablets without a mouse don't drag (dragging and scrolling fight on a touch screen), so they keep the Match and team list on each player, which also stays on computers.
- **Carts in the line-up:** players who asked for a cart have a **Cart** label in the line-up, for organisers and members, and the line-up heading and each match count the carts.
- **Bigger events (later in December 2026):** up to 72 players in 18 groups (it was 32 in 8), on the club page, the phone app and the scoring app.
- **Club champs rules (later in December 2026, migration 0050):** the admin sets, for a year, how many best games count, how many games a member needs to qualify, and the Pink Scooter's points (Admin › Club champs). Earlier years keep theirs.
- **Stableford set up on the phone (later in December 2026):** it plays off 100% and the club's own course card, as a club event does. In a club event the format, allowance and singles match play come from the event and can't be changed on the phone.
- **Tie-breaks (later in December 2026, migration 0049):** the admin chooses how players level on points are split (Admin › Tie-breaks): a countback, the hardest holes by stroke index, the lower handicap, a sudden-death playoff, and splitting the points. Every one ticked is used, in the order chosen. An event keeps the ones it was closed with, so past results don’t move.
- **Two-tee and shotgun starts (later in December 2026, migration 0047):** an event’s groups start from hole 1, from two holes (1 and 10 unless the organiser chooses others), or in a shotgun start, each group on its own hole. The app fills in each group’s tee time and starting hole, and organisers can change any of them. The scoring app starts each group on its own hole, and their scorecards come up once all 18 holes have a score. Cards still read 1 to 18.
- **Tee times:** an event's tee time is chosen from a list, every 5 minutes from 6:00 am to 5:00 pm (or no tee time). The server refuses other times; an event saved earlier with another time keeps it.
- **Match play off the lowest handicap** (Andries's request): in match play (team games won on holes, and Nassau) the lowest handicap in the match plays off 0 and everyone else gets the difference, as the rules of handicapping say. 18 against 20 gives the 20 two strokes, on stroke index 1 and 2; 10 against 30 gives the 30 twenty strokes (two on stroke index 1 and 2, one on the rest), where before each player got their own strokes and some fell on different holes. Shared-ball games compare the two team handicaps the same way. Stableford points, team totals, Skins and Vegas still use each player's own handicap.
- **Countback** (Andries's request): players level on Stableford points are split by a countback: the most points on the last 9 holes, then the last 6, the last 3 and the last hole. The phone sends each hole's points when a round is closed. On the club page the positions from the points use it (an organiser can still change any position); it's used only when everyone on those points has a card from a phone whose points still add up to theirs, otherwise they share the higher place. The scoring app's Stableford leaderboard uses it once everyone level has finished 18 holes.

## Event defaults: Stableford, singles match play and the tee (December 2026)

- **Stableford by default:** a new event starts on Stableford. The organiser can still choose any other format.
- **Singles match play:** for Stableford and the other individual formats, a new event has "Also play singles match play" ticked. In each group, Blue's first player plays Red's first, and so on, hole by hole on net scores at full course handicap, off the lower of the two (so 10 against 14 gives the 14 four strokes, on stroke index 1 to 4). The scoring app shows each singles under the hole result and on Totals (1 point for a singles won, ½ for a halved one). The Stableford points still decide the results, positions and the club champs. The box can be unticked on the event form or on the scoring app's Game screen; team formats don't offer it.
- **The tee for the event:** after the course, the event form has a Tee, starting on the course's usual tee (Tee 59 at Wainui), or "The course's usual tee" (which follows the course's usual tee if it changes). Everyone plays from it unless an organiser changes a player's tee in the line-up, where the unchanged choice reads "Event tee (Tee 59)". Choosing another course on the form offers that course's tees, starting from its usual tee, and clears the players' line-up tees, as before.

## Handicaps on the Scores screen, and the team score in match points (December 2026)

- **Handicaps:** on the Scores screen, each player's handicap is under their name: their course handicap, the game's allowance of it when it isn't 100% ("Handicap 14, 95%: 13"), and in match play what they play off in the match ("Handicap 23, plays off 17": the lowest plays off 0). A player without a Handicap Index shows "No handicap". Each singles in singles match play says who gets how many strokes.
- **Team score:** on Totals, the teams' score over all the matches is now match points, as in the Ryder Cup: 1 for a match won and ½ for a halved match, once the match is decided (a team leads by more holes than are left, or after 18). In match play the holes won are shown underneath, and the heading says how many matches have finished. Before, games won on holes added up every hole won in every match, which rewarded big margins. Skins, Vegas and Nassau still add up their own points.
- **Match play cards:** on Totals, match play games and singles match play show one card a match, in the layout the owner chose from another app: Blue's players on the left and Red's on the right, each with the handicap they play off in the match (HCP 0 for the lowest), and the score in the middle ("3&2", "1UP" or "AS", with "Final" or "Thru 12" under it). The side that's up, or has won, is filled in its team colour. Games won on team totals, Skins, Vegas and Nassau keep their score boxes.

## Final adjustments: extra strokes in the final game of the year (December 2026)

- **The final game:** an organiser ticks "Final game of the year" on the event form. One event a year can be the final game; the event page shows a Final game tag.
- **Extra strokes:** in that game, the members ranked on the club champs leaderboard before it get extra strokes added to their handicap, for that game only: 4 for 1st, 3 for 2nd and 3rd, 2 for 4th to 6th and 1 for 7th to 10th (the owner's table). Only qualified members are ranked, players level share the rank, and guests get none. Their Handicap Index doesn't change. The scoring app adds the strokes to their course handicap, so Stableford points, match play and the points sent to the club all use them.
- **Leaderboard:** a Final adj. column shows each member's extra strokes: from the standings before the final game once one is marked, else from today's standings, so members can see where they stand.
- **Final adjustments:** a page next to Points table shows the final game, who gets extra strokes, and the strokes for each rank. Organisers can change the table, for that year and later years, like the points table.

## Match play knockout (December 2026)

- **What it is:** the club's yearly singles match play knockout, in divisions by handicap. Each division plays round by round until its own final, and the app shows who's through and each division's winner. Matches use the same rules as singles match play in events (full handicap, off the lower of the two); players arrange and play them, and an organiser enters the result.
- **Setting up:** on the leaderboard, **Match play knockout** lists the year's knockouts; organisers start one, add members (tick them) or anyone else by name and Handicap Index, and set the divisions (any number, each with a lowest and highest Handicap Index; a new knockout starts with A up to 18.0 and B from 18.1). Players go to the division their index fits, and an organiser can move them.
- **The draw:** for each division, when it isn't a full draw of 2, 4, 8, 16 and so on, the organiser ticks who gets a bye (straight into round 2). The others play lowest handicap against highest, and the draw is laid out so the lowest handicaps meet as late as possible. A draw can be undone or made again until a match has been played.
- **Results:** an organiser enters the winner, the score (e.g. 3&2) and the date; the winner goes into the next round. A match that hasn't been played can have any player put into it: someone who went out, or someone new by name.
- **Events in the knockout:** on the event form, organisers choose the year's knockout under **Match play knockout**; the event shows a Knockout tag. When the groups are drawn, two players who both said Yes and still have a knockout match to play against each other go in first, in the same group and on opposite teams (two such matches make a four-ball). Players who are out (they lost), or whose opponent isn't playing, are drawn as normal. The line-up shows "Knockout v …" next to each of them, and in the scoring app their singles (with "Also play singles match play" ticked) is against each other, marked as a knockout match. The result is still entered on the knockout page.

## Member details: suburb, company and title (December 2026)

- **New details:** each member can have a suburb, a company and a title (for example their job title), all optional. Organisers fill them in on Members (adding or editing a member, or from a spreadsheet with Suburb, Company and Title columns); members fill in their own on My details or when they join. Like the phone, only organisers and the member see them; the members list shows them.
- **No usual tee:** members no longer choose a usual tee. A player plays off the tee chosen for them in the line-up, else the event's tee, else the course's usual tee (Tee 59 at Wainui). The old usual tees stay in the database, unused, because database changes only ever add.
- **Header:** the club page's header no longer says "Playing at Wainui".

## Number of carts (December 2026)

- **Number of carts available** (on the New event and Edit event form, optional): how many carts the event has. Members playing with a cart and guests with one take a cart. The event page shows **Carts taken** ("3 of 4"), and the events lists "3 of 4 carts".
- **When they’re all taken:** a member can’t tick "I need a cart"; they see "All 4 carts are taken. Ask an organiser if you need one." Someone who already has a cart keeps it. Organisers can still give anyone a cart, even over the number.

Database: `netlify/database/migrations/0029_event_carts.sql` adds `games.max_carts` (0 to 200, empty for no limit).

## Tours among the events (December 2026)

- A golf tour shows in the club page's **Coming up** list and **year calendar**, and in the phone app's **Coming Up**, in date order with the events, with a Golf tour tag, its dates, how many are joining and your answer. In the calendar it shows in each month it's on. Tapping it opens the tour's page, whose back link goes back to where it was opened from. The tour itself is unchanged.

## Maybe on the golf tour (December 2026)

- A member answers a tour **Yes, I’m joining**, **Maybe** or **No, not this time**: three buttons side by side on the club page and in the phone app. Maybe is for someone who isn’t sure yet: like No, it takes no spot, puts them in no team and gives them nothing to pay, and someone on the waiting list who says Maybe leaves it. Maybe can be said until the tour starts; after that only No.
- Everyone sees who said Maybe, by name, under the players (No stays with the organisers). The tour lists say “2 maybe”, and a Maybe pill shows your answer. Organisers can set Maybe for a player too.

Database: `netlify/database/migrations/0030_tour_maybe.sql` lets a tour answer be `maybe`.

## Members add their own tour payments (December 2026)

- On the tour, **Your payments** has **Add a payment you’ve made**: the amount, the day paid (today or earlier) and an optional note, such as Bank transfer. It shows to everyone in the tour who didn’t say No.
- A member’s payment is marked **To check** and doesn’t count towards their balance until an organiser **confirms** it has arrived (the owner’s choice). The member can delete it while it waits; once confirmed, only organisers can. Payments organisers and the admin record, or add for themselves, count straight away, as before.
- Organisers see **To check (N)** at the top of the Payments panel on the club page, and players with a payment to check first on the app’s Payments screen, each with Confirm and Delete (for one that never arrived).

Database: `netlify/database/migrations/0031_tour_payments_to_check.sql` adds `tour_payments.confirmed` (true for those already recorded), `confirmed_by` and `confirmed_at`.

## Club finances (December 2026, `AGA-Financials` branch)

One finance module for all the money the club receives and pays, run on standard accounting lines for a small NZ club. This records the owner's decisions so each stage builds on them. Stages 1 to 3 are built (migrations 0032 to 0036); the others are still to come.

### The owner's decisions

- **Financial year:** 1 April to 31 March.
- **GST:** the club is registered. Amounts are entered GST-inclusive; each payment type says whether it carries GST (15%) or none (for example bank fees and interest). Assumed payments (cash) basis, to be confirmed with the club's accountant.
- **One bank account**, no cash.
- **Who confirms payments:** organisers still confirm tour and event payments on the tour and event screens; the Finance page itself is for the admin only. Members only ever see their own payments.
- **Event Paid tick:** a player counts as paid once their confirmed payments cover what they owe; organisers keep the tick to override it.
- **AGA yearly fee:** the one compulsory fee, paid by full members only. It is paid in two halves, due in January and July, for the calendar year. The admin sets the fee for each year, and can change it from year to year. Someone who joins mid-year pays only for the halves they're a member in, and the half they join in pro rata by month (joining in February: 5 of the half's 6 months), the month they join included, to the nearest dollar. Someone moved from full member to another membership pays for that year and nothing after it (the day their full membership ended).
- **AGA Handicap fee:** paid by AGA Handicap Members (a tick on the member, whatever their membership), from the day they became one (empty: the day they joined the club). One payment for the calendar year, due on 1 January; the admin sets it for each year. Someone who starts during the year pays for the months left, the month they start included, to the nearest dollar. Someone who resigns as a handicap member pays for that year and nothing after it.
- **Payments on the phone app:** a Payments button on Home, where members pay only their AGA fees: the yearly fee and, for a handicap member, the handicap fee. Events and tours are paid on their own screens.
- **Guests pay for themselves** into the bank account: Money in takes a typed payer name as well as a member, and a guest's payment is for their own place in the event.
- **References aren't reliable:** members won't always fill in Particulars, Code and Reference, so matching must also work on the payer's name, the amount and the date, with a list of bank lines to place by hand.

### How it fits together

- **Money in** (receipts): one record for every payment received, wherever it was entered (an event, a tour, the Finance page or a bank statement line). Each has the member (or a typed payer name), the date, the amount, **Particulars, Code and Reference**, a note, and its status: *To check* (a member added it) or *Confirmed* (an organiser or the admin saw it arrive), and later *Reconciled* (matched to a bank statement line).
- **Allocations:** a receipt is split across what it pays for, because one transfer often covers several things (a game, a cart and half the yearly fee). Each part has a type (Monthly Game, Tour, AGA Yearly Fee, Shirts, AGA Handicap, Other) and, where there is one, the event, tour or fee half it's for. A payment with no clear purpose goes to the member's oldest amount owing first (the usual practice for member accounts), and the admin can change it.
- **Amounts owed** (what each member is due to pay) come from what the app already knows: an event's price per game and per cart for members who said Yes (and guests, who pay for themselves), a tour's cost while joining, the yearly fee halves once due and the handicap fee. Shirts and Other are recorded as money arrives, with an optional amount owed the admin can add.
- **Money out** (payments, entered by the admin only): who it was paid to (typed, with the names used before offered), date, description, amount, type (Green fees, Carts, Prizes, Shirts, Golf NZ / handicap fees, Bank fees, or the admin's own words) and, optionally, the event it was for. Vendors (Admin › Vendors: name, address, location, contact name and number, GST number) are offered for who it was paid to, but any name can be typed; their GST numbers are for stage 6.
- **Bank statement import (CSV):** the admin downloads the statement from internet banking and uploads it. The page finds the columns by their headings (each bank names them differently: Date, Amount, Payee or Other Party, Particulars, Code, Reference, Balance) and skips lines already imported. Each line is matched to a receipt or payment: by Particulars, Code and Reference first, then by the payer's name (ignoring capitals, spaces and spelling slips, as the results import does), the amount and the date. Suggested matches are accepted or changed; a line with nothing to match becomes a new receipt or payment in one step (bank fees, interest, a member who didn't add their payment).
- **Bank reconciliation,** monthly: the statement's closing balance, less receipts not yet in the bank, plus payments not yet out, equals the app's balance (opening balance plus money in, less money out). A month that balances is locked.
- **Audit trail:** every entry keeps who made it and when. Once a month is reconciled its entries aren't changed or deleted: a mistake is put right with a reversing entry.
- **Existing data:** the tour payments (`tour_payments`) move into Money in with Tour allocations, so nothing is lost and the tour screens read from the new record.

### Reports

1. **Outstanding AGA yearly fees** and **Outstanding AGA Handicap fees:** Name, Amount Due, Amount Paid, Total Outstanding (for a fee year; Amount Due is the whole year's fee, pro rata for someone who started during the year, with any part not due yet noted).
2. **Event payments** (only players who accepted the event), in two lists, Payments received and Outstanding payments: Name, Game Name, Game Cost, Cart Cost, Total, Amount Paid, Total Outstanding. Guests are listed under their own name.
3. **Tour payments:** Name, Total, Amount Paid, Total Outstanding.
4. **Cash flow:** money in and out by type, month by month and for the financial year (opening balance + in − out = closing balance), and the year-end Receipts and Payments statement.
5. **GST:** GST on money in and money out for a period, and the net to pay or refund, for the GST return.
6. **Bank reconciliation** for a month.

Each report can be downloaded as a CSV for the treasurer or accountant.

### Stages

1. **Money in:** the receipts and allocations, the payment types, Particulars, Code and Reference, "Add a payment you've made" on events (as on tours), organisers confirming, the tour payments moved across, guests' payments, and the admin's Finance page with Money in and reports 2 and 3. *Built, December 2026 (migration 0032).*
2. **AGA yearly fee:** the fee for each year, the halves due in January and July, and report 1. *Built, December 2026 (migration 0033).* Then the **AGA Handicap fee** and the app's Payments screen. *Built, December 2026 (migration 0034).*
3. **Money out:** every payment the club makes, by the admin alone: the day, who it was paid to (names used before offered), a description, the amount, its type (Green fees, Carts, Prizes, Shirts, Golf NZ / handicap fees, Bank fees, or the admin's own words) and, optionally, the event it was for; an event's report shows its costs and what it made. A Money out report for the financial year shows spending by type, by month and by event, and every payment by type, each with a CSV. GST waits for stage 6. *Built, December 2026 (migration 0036).*
4. **Bank statement import** and matching.
5. **Bank reconciliation.**
6. **Cash flow, GST** and the year-end statement.

Several stages go live together, to save Netlify credits.

## A tour's games are golf tour events (December 2026)

- A game on a tour is now an ordinary event of the type **Golf tour**, set up on the one event form. Start from the event and choose the tour, or start from the tour with **Add a game**, which opens the same form with the tour chosen. A golf tour event already set up can be linked on the tour’s Games and the draw.
- The tour and the event stay in step: the event’s course goes in the tour’s courses for that day, a day that already has a course fills it in, and changing a course’s day on Edit tour moves its events.
- An event in a tour shows in the tour’s **Schedule**, under its course with all its details, and not in the lists of events; the tour itself is in those lists. Once its round is closed it’s also in Previous rounds.
- **Joining the tour accepts its games:** everyone joining is down as playing in all of them, and in games added later. They can still say No to one game and stay on the tour. Leaving the tour takes them out of its games still to come.
- **Singles go off in fours:** two singles matches share each tee time, on the tour’s draw and in an event’s groups.
- The formats are the club’s standard ones. **Multi-format game** gives the front 9 and the back 9 a format each; the same players stay together for all 18 holes. The scoring app can’t score two formats yet.
- Taking a game off the tour deletes its draw and keeps its event. Deleting a tour keeps its events.
- Not built yet: copying the tour’s draw into the event’s groups for the scoring app, and Ryder Cup points.

Database: `0061_tour_game_course.sql` (a tour game’s course) and `0062_tour_events.sql` (each tour game linked to an event; tour games already set up become events), and `0063_tour_players_play.sql` (players already joining a tour are put in its games).
