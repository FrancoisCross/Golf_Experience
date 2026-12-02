# Wainui club app

A golf club app for Wainui Golf Club: Blue v Red matches, live scoring, team totals and a Stableford leaderboard. It is growing into a full club app with members, bookings and a season championship (see `docs/PLAN.md`).

Right now the app is one web page, `public/index.html`. Scores are saved on each phone only.

---

## Part 1: Put these files into your GitHub repository with Visual Studio Code

You need:
- A GitHub account (you have one: **FrancoisCross**)
- [Visual Studio Code](https://code.visualstudio.com/)
- [Git](https://git-scm.com/downloads) (VS Code uses it behind the scenes)

### 1. Create an empty repository on GitHub

1. Go to [github.com/new](https://github.com/new).
2. **Repository name:** `wainui-golf` (or any name you like).
3. Choose **Private** if you don't want anyone else to see the code.
4. Leave "Add a README file", ".gitignore" and "license" **unticked**, so the repository starts empty.
5. Click **Create repository**.

### 2. Clone it in VS Code

1. Open VS Code.
2. Press **Ctrl+Shift+P** (Windows) or **Cmd+Shift+P** (Mac) and type **Git: Clone**.
3. Choose **Clone from GitHub**, sign in to GitHub if asked, and pick **FrancoisCross/wainui-golf**.
   (Or paste `https://github.com/FrancoisCross/wainui-golf.git`.)
4. Choose a folder on your computer to keep it in, then click **Open** when VS Code asks.

### 3. Copy the files in

1. Unzip **wainui-club.zip**.
2. Copy everything inside it into the cloned `wainui-golf` folder, including the hidden `.gitignore` file:
   ```
   wainui-golf/
   ├── .gitignore
   ├── CLAUDE.md
   ├── README.md
   ├── netlify.toml
   ├── docs/
   │   └── PLAN.md
   └── public/
       └── index.html
   ```
   On a Mac, press **Cmd+Shift+.** in Finder to see hidden files. On Windows, tick **View > Hidden items** in File Explorer.

### 4. Commit and push

1. In VS Code, click the **Source Control** icon on the left (it looks like a branch).
2. You'll see the new files listed. Type a message such as `Add Wainui scoring app` in the box at the top.
3. Click **Commit**. If VS Code asks whether to stage all changes, click **Yes**.
4. Click **Sync Changes** (or **Publish Branch**) to push to GitHub.
5. Refresh your repository page on GitHub to check the files are there.

From now on, every change follows the same steps: edit, commit, sync.

---

## Part 2: Put the site online with Netlify

1. Sign in at [app.netlify.com](https://app.netlify.com) (sign up free with your GitHub account).
2. Click **Add new project > Import an existing project**.
3. Choose **GitHub**, allow Netlify access, and pick **wainui-golf**.
4. Netlify reads `netlify.toml`, so you don't need to change any settings. Click **Deploy**.
5. After a minute you get a link ending in `netlify.app`. Open it on your phone and use **Add to Home Screen**.

Every time you push a change to GitHub, Netlify updates the site automatically.

---

## Testing on your computer

Open `public/index.html` in your browser by double-clicking it. Everything works offline because scores are saved in the browser.

To check the app is working, press **Test the app** at the bottom of the Game screen. It checks the course card, players, game settings and scores saved on that phone, then works through examples of every game's scoring. It shows a tick for each check that passes. Running it doesn't change anything.

---

## What's next

The plan for the full club app (members, bookings, live shared scoring, history and the season championship) is in `docs/PLAN.md`. Stage 1 adds the database, logins and members.
