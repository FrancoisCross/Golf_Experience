# AGA golf app: plan

AGA (renamed from "Wainui Golf Club" in the app) plays at Wainui, which stays the default course and the course card.

Growing the scoring page into a club app on Netlify's free plan: a members area, game-day bookings with carts and prices, live shared scoring, each member's round history, and a season championship decided by individual Stableford finishes. Built in five stages, each usable before the next starts.

## A game day, from setup to season points

1. **Organiser creates the game:** course, date, tee time, game format, NZ$ per game and per cart.
2. **Members are invited:** an email to everyone, plus one WhatsApp link for the group chat.
3. **Members book:** sign in, answer Yes or No, and choose whether they want a cart.
4. **Close bookings and pair:** about 4 days before, the organiser closes bookings and picks Blue and Red players from the Yes list.
5. **Live scoring:** the same scores on every phone, with the game format locked.
6. **Results saved:** added to each member's history and to the season points.

## Build stages

| Stage | What it adds | Status |
|---|---|---|
| 0 | Scoring app on one page (`public/index.html`): 19 game formats, Blue v Red, totals, Stableford leaderboard. Saves on each phone only. | Done |
| 1. Foundation | Database, organiser login, adding and inviting members, member setup page (`public/club.html`) | Built, tested locally |
| 2. Events and bookings | Create games, email and WhatsApp links, Yes/No, carts, money owed | Built, tested locally. Email waits for Resend and a domain |
| 3. Pairing and scoring | Part 1: line-ups (players from bookings and guests, placed in matches and teams) loaded into the scoring app. Part 2: live shared scoring in the database | Part 1 built, tested locally. Part 2 next |
| 4. History and season | Each member's rounds, championship standings | |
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
| Prices | NZ$ per game and per cart; tracked only, not paid online |
| Pairing | About 4 days before the game |
| Organisers | The admin chooses which members can run and organise games |
| Season points | By finishing place on individual Stableford |
| Ties | Countback: last 9 holes, then last 6, then last 3 |

## Still to confirm

- **Points for each finishing place:** working assumption 1st 50, 2nd 45, 3rd 40, down to 1 point for everyone who plays.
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
3. The member opens the link, checks their details (phone, Golf NZ number, Handicap Index, usual tee), picks a username and optionally a password.
4. Signing in later: username or email plus password, or a sign-in link (emailed, or copied by an organiser for members without a password).
5. The very first person to open a brand-new site creates the admin account. A password is optional for the admin too; without one, signing out warns that they can’t get back in until they add a password or email is set up.

Without a domain name, Resend can probably only send to your own email address, so copying links is the fallback until a domain is added.

### Database tables (Postgres via Netlify Database)

The exact tables are in `netlify/database/migrations/0001_members.sql`.
- `members`: name, email, username, password hash, phone, Golf NZ number, Handicap Index, usual tee, role (admin, organiser or member) and status (invited or active). Emails and usernames are unique, ignoring capitals.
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
- A member answers **Yes** or **No** while the game is open and not yet played. A Yes can ask for a cart.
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
- An organiser puts each player in a match (1 to 8) and a team (Blue or Red) with one choice, for example "Match 2 · Red", and can choose a tee for this game (otherwise the member's usual tee).
- The club page warns when a match doesn't suit the game format, for example "2 scores to count (pairs) needs 2 players on each team". The team sizes copy the scoring app's.
- Members see the line-up on the game page (names only, by match) and which match they're in.
- A member who says No leaves the line-up. Changing a Yes (adding a cart) keeps their place.

### Guests
- An organiser adds a guest to one game with a name, an optional Handicap Index, a tee and a cart. Guests can be edited, moved and removed.
- A guest owes the same as a member and appears under Bookings and money, with Paid.

### The scoring app
- **Open in the scoring app** (for members playing, and organisers) opens `index.html?game=ID`. The scoring app reads the line-up and fills in its players: name, Handicap Index, tee, team and match, with the game's format.
- Players keep the same id each time (`m12` for member 12, `g3` for guest 3). Loading the same game again after scoring has started keeps the scores. Loading a different game clears them, after asking.
- Players not yet in a match are left out and listed. The phone opens at its owner's match.
- Scores are still kept on each phone. Sharing them between phones is part 2.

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
- Anyone who opens it sees **Join AGA**. They enter their name, email, phone, Golf NZ number, Handicap Index and usual tee (only name and email are required), choose a username and, optionally, a password. They become a member straight away and are signed in.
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
- **Year calendar** (`#year`, or `#year=2027` for another year): every game in the year, month by month, past and coming up, with cancelled games crossed out and your own answer on each. Everyone signed in can see it; organisers get a New game button there. It is reached from the **Year calendar** button on the Games screen, and a game opened from it goes back to it. Game dates must be between 2000 and 2100 so every game can be found on the calendar.
- **Sign in / Sign out button:** top right of the club page. Signed in, it asks "Sign out of the AGA app on this device?" (with the stronger warning for people without a password when email isn't set up, as on My details). Signed out, it opens the sign-in form, including from a join or invite page.
