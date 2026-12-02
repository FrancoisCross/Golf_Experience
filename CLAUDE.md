# Project notes for Claude

Wainui Golf Club app, hosted on Netlify from this GitHub repository. The owner is the club organiser, not a developer: explain steps plainly and keep changes small and tested.

## Current state
- `public/index.html` is the whole app so far: a single self-contained page (HTML, CSS and JavaScript inline) for Blue v Red golf matches at Wainui. It has a Game tab (19 formats, locked once a game starts), Players, Scores, Totals and a Stableford leaderboard.
- Data is saved in the browser's `localStorage` under the key `wainui-match-v3`. Nothing is shared between phones yet.
- Course data (pars, stroke indexes, tee ratings) comes from GolfPass, not the club, and can be edited in the app.
- Confirmations use the in-page `ask()` dialog, not `confirm()`, because browser pop-ups can be blocked.
- A Test screen (`#test`, linked from the Game screen, no tab) checks the saved information and runs hand-worked examples through the real scoring engine on a practice round (`mathsChecks()`); `save()` is switched off while it runs. When changing golf maths or adding a game, add a check there with the expected answer worked out by hand.

## Rules of the golf maths already built
- Course handicap = Index × (Slope ÷ 113) + (Course Rating − Par), rounded. Plus handicaps are entered as "+2.1".
- Strokes are given by stroke index; plus handicaps give strokes back from stroke index 18.
- Stableford = 2 + par + strokes received − gross, minimum 0. A pickup is 0 points.
- Each game has its own handicap allowance; shared-ball games use team handicap percentages, lowest handicap first.

## Where it's going
See `docs/PLAN.md` for the stages, decisions and the stage 1 design (members, roles, invites, Netlify Database, one `/api/*` function). Keep NZ English, NZ$ prices, and the Blue (#1F5FAF) and Red (#B3261E) team colours.
