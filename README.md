# AGA golf app

A golf app for AGA, who play at Wainui: Blue v Red matches, live scoring, team totals and a Stableford leaderboard. It is growing into a full club app with members, bookings and a season championship (see `docs/PLAN.md`).

The app has two pages:
- `public/index.html`: the club page, and the site's main page. Organisers share one join link (by WhatsApp or email) and people add themselves with their own details; organisers set up the year's events (normal, Major or golf tour, each on a course from the club's list of courses, which only the admin changes) and line-ups, members say whether they're playing and see their four-ball, players close their round in the scoring app when they finish, and organisers close the round for everyone and give each member their position for the club champs leaderboard, which uses the club's points table (editable on the leaderboard). The leaderboard also sets the extra strokes for the final game of the year, and the club runs a match play knockout in divisions. Events can be split into divisions by handicap: the results show the overall winner and each player's place in their division, and the leaderboard has Overall and Divisional tabs. This part keeps its information in a database on Netlify, so everyone sees the same thing.
- `public/scoring.html`: the scoring app. It lists the club's games to load (everyone who said Yes is added, with the course's card), or you can start a game yourself. Scores are saved on each phone; when a player has finished all 18 holes, **Close round** sends their Stableford points to the club page.

The club page used to be `club.html`; old links to it still work.

---

## Part 1: Get the code on your computer with Visual Studio Code

You need:
- A GitHub account (you have one: **FrancoisCross**)
- [Visual Studio Code](https://code.visualstudio.com/)
- [Git](https://git-scm.com/downloads) (VS Code uses it behind the scenes)

The code is in the GitHub repository **FrancoisCross/Golf_Experience**. It's public, so never put members' details in it (see below).

### 1. Clone it in VS Code

1. Open VS Code.
2. Press **Ctrl+Shift+P** (Windows) or **Cmd+Shift+P** (Mac) and type **Git: Clone**.
3. Choose **Clone from GitHub**, sign in to GitHub if asked, and pick **FrancoisCross/Golf_Experience**.
   (Or paste `https://github.com/FrancoisCross/Golf_Experience.git`.)
4. Choose a folder on your computer to keep it in, then click **Open** when VS Code asks.

### 2. What's in it

   ```
   Golf_Experience/
   ├── .gitignore
   ├── CLAUDE.md
   ├── README.md
   ├── netlify.toml
   ├── package.json, package-lock.json
   ├── docs/
   │   └── PLAN.md
   ├── netlify/
   │   ├── functions/api.mjs        (the club server)
   │   └── database/migrations/     (the database tables)
   ├── public/
   │   ├── index.html               (the club page, the main page)
   │   └── scoring.html             (the scoring app)
   └── tests/
       └── api-smoke.mjs            (the club server check)
   ```
### 3. Saving a change

1. In VS Code, click the **Source Control** icon on the left (it looks like a branch).
2. You'll see the changed files listed. Type a message about the change in the box at the top.
3. Click **Commit**. If VS Code asks whether to stage all changes, click **Yes**.
4. Click **Sync Changes** to push to GitHub.

Every change follows the same steps: edit, commit, sync.

---

## Part 2: Put the site online with Netlify

1. Sign in at [app.netlify.com](https://app.netlify.com) (sign up free with your GitHub account).
2. Click **Add new project > Import an existing project**.
3. Choose **GitHub**, allow Netlify access, and pick **Golf_Experience**.
4. Netlify reads `netlify.toml`, so you don't need to change any settings. Click **Deploy**.
5. After a minute you get a link ending in `netlify.app`. Open it on your phone and use **Add to Home Screen**.
6. Open that link straight away and create the admin account: the first person to open the club page on a new site becomes the admin.
7. Keep the project **Public**: in Netlify, **Project configuration > General > Visitor access > Project visibility**. The club page has its own sign-in. If the project is Private, Netlify asks every visitor to sign in to your Netlify team first, so members can't open it, and the club's own sign-in doesn't stick.

Every time you push a change to GitHub, Netlify updates the site automatically. The database is created on the first deploy, and any new database changes (the numbered files in `netlify/database/migrations`) are applied on each deploy.

### Email (optional, later)

Without email, the club page gives you links to copy and share by WhatsApp or text. To send emails:
1. Sign up at [resend.com](https://resend.com) (free for 3,000 emails a month) and create an API key.
2. In Netlify, go to **Project configuration > Environment variables** and add `RESEND_API_KEY` with that key.
3. Once you have a domain name set up in Resend, also add `EMAIL_FROM`, for example `AGA <golf@yourdomain.co.nz>`. Until then, Resend will only send to your own email address.
4. Deploy again so the change takes effect.

### Forgotten passwords

- **Members:** an organiser opens **Members**, taps their name and presses **Make a sign-in link**, then sends it by WhatsApp or text. **Organisers:** the admin does the same for them. Signing in with the link opens **My details** at **Set a new password**, with no need for the old one, for 30 minutes. With email set up, anyone can ask for a link on the sign-in screen.
- **The admin:** set up a recovery key now, before you need it. In Netlify, go to **Project configuration > Environment variables** and add `ADMIN_RECOVERY_KEY` with a long secret of your own (at least 16 characters; keep it somewhere safe, such as a password manager), then deploy again. If you're ever locked out, open **I'm the admin** on the sign-in screen and enter your username or email and the key. It signs you in and opens **Set a new password**.

### Adding the club's members from a spreadsheet

1. On the club page, open **Members > Add members from a spreadsheet** and choose the spreadsheet (Excel .xlsx, or CSV). It needs a row of headings with **Name** and **Email**; **Mobile**, **Membership #**, **Handicap Index**, **Suburb**, **Company** and **Title** (or **Job title**) come in too.
2. Check the list: new members are ticked; anyone already on the list, or with something to fix, is shown separately and isn't added. Untick anyone you don't want, then press **Add**.
3. They show as **Invited** until they set up. Send each one their invite link, or share the club join link: when they join with the same email, they take over their entry.

The member list is private, and this repository is public on GitHub: keep the spreadsheet out of it. `docs/AGAMembers.xlsx` is listed in `.gitignore` so it isn't committed.

### Adding past results (the 2026 club champs)

1. Add the members first (above), so the results can be matched to them.
2. Open **Previous rounds > Add past results from a spreadsheet** and choose `docs/2026_Rounds_import.xlsx`. It needs a row of headings with **Date**, **Course**, **Name** (and **Surname**) and **Position**; **Major** (Yes or No) and **Event name** are optional. Each day and course is one event.
3. Check the list. For any player who isn't a member, choose who they are or leave them out (only members count for the club champs). Then press **Add**.
4. The events appear in **Previous rounds** and count on the **Leaderboard** straight away. Compare it with the file's **Expected leaderboard** sheet.

The dates in that file are the 1st of each month, as in the standings sheet: change them in the file first if you know the real days. The results files are kept out of GitHub too.

---

## Testing on your computer

### The scoring app

Open `public/scoring.html` in your browser by double-clicking it. Everything works offline because scores are saved in the browser. (Club games only show when it's opened from the club server.)

To check the app is working, press **Test the app** at the bottom of the Game screen. It checks the course card, players, game settings and scores saved on that phone, then works through examples of every game's scoring. It shows a tick for each check that passes. Running it doesn't change anything.

### The club page

The club page needs Netlify's local server, which runs the server code and a local database on your computer. You need [Node.js](https://nodejs.org/) and the Netlify command line tool (`npm install -g netlify-cli`).

1. In VS Code, open a terminal (**Terminal > New Terminal**) in this folder.
2. The first time only, run `npm install`.
3. The first time only, and after any new database change, run `netlify database migrations apply`. Run it while `netlify dev` is **stopped**: the local database can only be open in one program at a time, and opening it from two at once can damage it.
4. Run `netlify dev`. Leave it running.
5. Open <http://localhost:8888>. The first person to open it on an empty database creates the admin account (a password is optional).

The local database is separate from the live one and stays on your computer (in the hidden `.netlify` folder).

To run the automatic check of the club server: it needs an **empty** local database, so it deletes your local members and games first. With `netlify dev` stopped, run `netlify database reset`, then `netlify database migrations apply`; then start `netlify dev` and run `npm run test:api` while it is running. It plays an admin, an organiser, a member and a stranger, and should end with "179 passed, 0 failed".

---

## What's next

The plan for the full club app (members, bookings, live shared scoring, history and the season championship) is in `docs/PLAN.md`. Stages 1 and 2 (members, events and bookings) are built, and so is the first part of stage 3: each event has a line-up (members who said Yes, plus guests) that organisers arrange into matches and teams, by hand or with a random draw that keeps cart players together, and **Start round** fills in the scoring app’s players from it and opens the scores. Members see their four-ball, and in the scoring app they enter scores for their own group only. An event can have a number of players, with a waiting list once it's full. Each event is played on a course from the club's list, and players close their rounds in the scoring app so the results come in for the organisers. Since then: previous rounds and positions, the final game's extra strokes, the match play knockout, divisions by handicap, and scores shared between the phones in a game: a player who opens the game on another phone sees the scores already entered, and each phone picks up the others' scores about once a minute, until the round is closed for everyone.
