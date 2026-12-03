# Project notes for Claude

AGA golf app (the club was called "Wainui Golf Club" in the app until it was renamed; AGA plays at Wainui, which stays the course name and the default course). Hosted on Netlify from this GitHub repository. The owner is the club organiser, not a developer: explain steps plainly and keep changes small and tested.

## Current state
- `public/index.html` is the scoring app: a single self-contained page (HTML, CSS and JavaScript inline) for Blue v Red golf matches at Wainui. It has a Game tab (19 formats, locked once a game starts), Players, Scores, Totals and a Stableford leaderboard.
- Scoring data is saved in the browser's `localStorage` under the key `wainui-match-v3`. Scores aren't shared between phones yet (stage 3 part 2); members, games and bookings are, through the club page below. The header has a Club link to `club.html`.
- Course data (pars, stroke indexes, tee ratings) comes from GolfPass, not the club, and can be edited in the app.
- Confirmations use the in-page `ask()` dialog, not `confirm()`, because browser pop-ups can be blocked.
- A Test screen (`#test`, linked from the Game screen, no tab) checks the saved information and runs hand-worked examples through the real scoring engine on a practice round (`mathsChecks()`); `save()` is switched off while it runs. When changing golf maths or adding a game, add a check there with the expected answer worked out by hand.

## Club page and server (stages 1, 2 and 3 part 1)
- `public/club.html` is the club page: a single self-contained page with hash routes (`#games`, `#year` / `#year=YYYY` (the year calendar), `#game=ID`, `#newgame`, `#editgame=ID`, `#members`, `#member=ID`, `#me`, and `#invite=TOKEN` / `#link=TOKEN` / `#join=TOKEN` from links). It has sign-in (and a Sign in / Sign out button in the header), first-admin setup, the club join link (one link organisers share; people add themselves on `#join=TOKEN`), members (add, invite, edit, sign-in links, remove), games (an optional name, create, edit, open/close/cancel, delete, share on WhatsApp, email; a year calendar of every game month by month), bookings (Yes/No, cart, paid, money owed), and the line-up (stage 3 part 1): members who said Yes plus guests, each placed with one "Match N · Blue/Red" choice and an optional tee for the game. Its `FORMAT_GROUPS` names and `FORMAT_SIDE` team sizes copy the scoring app’s `GAMES`: keep them in step.
- `netlify/functions/api.mjs` is the whole server, one function at `/api/*`. Postgres via `@netlify/database`; tables are in `netlify/database/migrations/` (never edit an applied migration: add a new numbered file). Roles admin, organiser and member; organisers can't manage other organisers or the admin.
- "Not allowed" and "not found" are answered as HTTP 400 with `code: "forbidden"` or `"not_found"`, never 403 or 404, because `netlify dev` replaces a 403 or 404 from a custom function path with its own 404 page. The page only relies on 401 and the `error` message.
- Passwords are optional for everyone, the first admin included. Sessions are extended when used (`currentMember()` renews at most once a day and the handler re-sends the cookie), so passwordless people stay signed in; My details warns before a passwordless sign-out when email isn’t set up. Don’t edit files in `netlify/functions/` while the owner’s `netlify dev` is running if it can be avoided: the CLI crashed once on an editor’s temporary file there.
- The club name is the `CLUB` constant in `api.mjs` (emails) and plain text in the pages. Keep the internal names `wainui-match-v3` (scoring app storage) and `wainui_session` (cookie) as they are: changing them would lose saved scores or sign everyone out.
- Email uses Resend when `RESEND_API_KEY` is set (`EMAIL_FROM` optional); without it the page shows links to copy or share on WhatsApp.
- Run locally with `netlify dev` (http://localhost:8888/club.html) after `npm install` and `netlify database migrations apply`. `npm run test:api` (`tests/api-smoke.mjs`, 82 checks) needs an empty local database, so don't run it against the owner's local database without asking: it holds their own admin account. Add a check there when changing the server.
- The scoring app opens a club game with `index.html?game=ID`: `loadClubGame()` reads `GET /api/games/:id/lineup`, and `rosterFromLineup()` turns it into the roster (Blue is team A, Red is team B, ids `m<memberId>` and `g<guestId>` so scores survive a reload of the same game). `state.club` remembers the game for the "Update from the club" bar. The Test screen's "Players from a club line-up" group checks the conversion.
- Handicap Indexes and tees are shared with the other players in a game (the line-up route is for organisers and members playing); phone and email stay with organisers.

## Rules of the golf maths already built
- Course handicap = Index × (Slope ÷ 113) + (Course Rating − Par), rounded. Plus handicaps are entered as "+2.1".
- Strokes are given by stroke index; plus handicaps give strokes back from stroke index 18.
- Stableford = 2 + par + strokes received − gross, minimum 0. A pickup is 0 points.
- Each game has its own handicap allowance; shared-ball games use team handicap percentages, lowest handicap first.

## Where it's going
See `docs/PLAN.md` for the stages, decisions and the designs of stages 1, 2 and 3 part 1. Keep NZ English, NZ$ prices, and the Blue (#1F5FAF) and Red (#B3261E) team colours.
