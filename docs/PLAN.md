# Wainui club app: plan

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
| 1. Foundation | Database, organiser login, adding and inviting members, member setup page | Next |
| 2. Events and bookings | Create games, email and WhatsApp links, Yes/No, carts, money owed | |
| 3. Pairing and scoring | Pick players from bookings, live shared scoring in the database | |
| 4. History and season | Each member's rounds, championship standings | |
| 5. Later | Individual WhatsApp messages (a paid business service) | |

## Decisions so far

| Topic | Decision |
|---|---|
| Hosting | Netlify free plan while testing |
| Code | GitHub repository, edited in Visual Studio Code |
| Email | Resend free plan (3,000 a month, 100 a day) |
| Domain name | Not yet |
| Joining | Organiser adds name and email; the member gets a link to a setup page; they pick a username, with an optional password |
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
- **Admin:** the club organiser. Can do everything, including making members organisers and removing members.
- **Organiser:** can add and invite members and edit their details. (Later: run games.)
- **Member:** can edit their own details and, later, book and see their history.

### Joining and signing in
1. An organiser adds a member's name and email.
2. The app creates a one-time invite link (valid 14 days) and emails it. If email isn't set up, the organiser copies the link and sends it by WhatsApp or text.
3. The member opens the link, checks their details (phone, Golf NZ number, Handicap Index, usual tee), picks a username and optionally a password.
4. Signing in later: username or email plus password, or a sign-in link (emailed, or copied by an organiser for members without a password).
5. The very first person to open a brand-new site creates the admin account.

Without a domain name, Resend can probably only send to your own email address, so copying links is the fallback until a domain is added.

### Database tables (Postgres via Netlify Database)

```sql
CREATE TABLE members (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  username TEXT,
  password_hash TEXT,
  phone TEXT,
  golf_nz_number TEXT,
  handicap_index TEXT,
  default_tee TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'organiser', 'member')),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX members_email_key ON members (LOWER(email));
CREATE UNIQUE INDEX members_username_key ON members (LOWER(username)) WHERE username IS NOT NULL;

CREATE TABLE tokens (
  token_hash TEXT PRIMARY KEY,      -- SHA-256 of the token; the raw token is only in the link or cookie
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'signin', 'session')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX tokens_member_kind_idx ON tokens (member_id, kind);
```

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
| `DELETE /api/members/:id` | admin | Remove a member |

### Security notes
- Passwords hashed with scrypt (Node's built-in `crypto`), compared in constant time.
- Sessions in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie, stored only as a hash, valid 60 days.
- Invite and sign-in links are single-use and expire.
- Names, emails, phone numbers and handicaps are personal information under the NZ Privacy Act 2020: collect only what's needed, let members see and correct their own details.

### Environment variables (Netlify > Project configuration > Environment variables)
- `RESEND_API_KEY`: from resend.com, to send emails. Without it, the app shows links to copy.
- `EMAIL_FROM`: optional, for example `Wainui Golf <golf@yourdomain.co.nz>` once you have a domain.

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
