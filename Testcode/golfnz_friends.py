"""
Golf NZ friends scraper
-----------------------
Opens a real browser window, lets you log in to Golf NZ yourself, then reads
your friends list, every page of it: each friend's name, Handicap Index, home
club and last round. It doesn't open each friend's own page. Results are saved to:

    friends_handicaps.csv   - one row per friend
    friends_details.json    - the same, with everything Golf NZ's list gives (for checking)
    friends_numbers.json    - Golf NZ membership numbers learnt so far, by Golf NZ ID
                              (the list doesn't show them: they come from earlier runs,
                              which opened each friend's page)

SETUP (once):
    pip install playwright
    playwright install chromium

RUN:
    python golfnz_friends.py

The club website's own way is the AGA handicaps bookmark (Members > Update
handicaps): no Python needed. This script is the spare: on that screen press
"Choose a file" and choose friends_handicaps.csv.

Your login is saved in ./golfnz_session so next time you usually won't need
to log in again. Delete that folder to log out.
"""

import csv
import json
import re
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

# ---------------------------------------------------------------------------
# Settings - adjust if needed
# ---------------------------------------------------------------------------
START_URL = "https://www.golf.co.nz/my-friends"

# Leave these as None to let the script detect things automatically.
# If auto-detection picks up the wrong links, open the friends page in Chrome,
# right-click a friend's name > Inspect, and put a CSS selector here.
FRIEND_LINK_SELECTOR = None     # e.g. "table.friends a" or "a[href*='/member/']"
HANDICAP_SELECTOR = None        # e.g. ".handicap" (searched inside each friend's row)

WAIT_FOR_LOGIN = 600            # seconds to wait for you to sign in and the list to show
SESSION_DIR = Path("golfnz_session")
DEBUG_DIR = Path("debug_pages") # HTML snapshots saved here, handy for tweaking
OUT_CSV = Path("friends_handicaps.csv")
OUT_JSON = Path("friends_details.json")
NUMBERS_FILE = Path("friends_numbers.json")

# ---------------------------------------------------------------------------
# Step 1: read the friends list
# ---------------------------------------------------------------------------
FRIENDS_JS = r"""
([linkSel, hcpSel]) => {
  const hcpRe = /(?<![\d.])\+?\d{1,2}\.\d(?![\d.])/;
  // The "row" a link belongs to: table row, list item, or a small card div
  const rowOf = (el) => {
    let cur = el;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      if (['TR', 'LI'].includes(cur.tagName)) return cur;
      const t = (cur.innerText || '').trim();
      if (hcpRe.test(t) && t.length < 400) return cur;
      cur = cur.parentElement;
    }
    return el.parentElement || el;
  };

  const links = linkSel
    ? Array.from(document.querySelectorAll(linkSel))
    : Array.from(document.querySelectorAll('a[href]'));

  const seen = new Set();
  const out = [];
  for (const a of links) {
    const name = (a.innerText || '').trim().replace(/\s+/g, ' ');
    const href = a.href;
    if (!name || !href || href.startsWith('javascript') || href.includes('#')) continue;
    if (name.length > 60 || /\d/.test(name)) continue;          // not a person's name
    if (name.split(' ').length < 2) continue;                    // want first + last name
    const row = rowOf(a);
    let handicap = '';
    if (hcpSel) {
      const h = row.querySelector(hcpSel);
      handicap = h ? h.innerText.trim() : '';
    } else {
      const m = (row.innerText || '').match(hcpRe);
      handicap = m ? m[0] : '';
    }
    // Without an explicit selector, only keep links that sit next to a handicap
    if (!linkSel && !handicap) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    // The data Golf NZ's page draws the row from (Knockout), with fields it doesn't show
    let data = null;
    try {
      if (window.ko) {
        const d = ko.toJS(ko.dataFor(row));
        if (d && typeof d === 'object' && !Array.isArray(d)) data = JSON.parse(JSON.stringify(d));
      }
    } catch (e) { data = null; }
    out.push({ name, handicap, url: href, row_text: (row.innerText || '').trim(), data });
  }
  return out;
}
"""


def settle(page, timeout=15000):
    """Wait for the page to finish loading; some pages never go quiet, so don't fail."""
    try:
        page.wait_for_load_state("networkidle", timeout=timeout)
    except Exception:
        pass


def friends_tab(browser):
    """The newest open tab that is on the friends page, if any."""
    for pg in reversed(browser.pages):
        try:
            if "my-friends" in pg.url.lower():
                return pg
        except Exception:
            pass
    return None


# The friends list comes a page at a time: its "next" arrow (#lbNext) loses its link on the last page
NEXT_PAGE_SELECTOR = "#lbNext"
MAX_PAGES = 30


def read_all_pages(page, first):
    """The friends on every page of the list, from the first page's, pressing the next arrow until there are no more."""
    friends = list(first)
    seen = {f["url"] for f in friends}
    shown = set(seen)
    for n in range(2, MAX_PAGES + 1):
        nxt = page.query_selector(NEXT_PAGE_SELECTOR)
        try:
            if not nxt or not nxt.is_visible() or nxt.get_attribute("href") is None:
                break                         # the last page
            nxt.click()
        except Exception:
            break
        # Wait (up to 15 seconds) for the list to change to the next page's friends
        cur = []
        for _ in range(30):
            time.sleep(0.5)
            cur = read_friends(page)
            if cur and {f["url"] for f in cur} != shown:
                time.sleep(1)                 # let the rest of the page fill in
                cur = max(cur, read_friends(page), key=len)
                break
        shown = {f["url"] for f in cur}
        added = [f for f in cur if f["url"] not in seen]
        if not added:
            break
        print(f"  Page {n}: {len(added)} more friends", flush=True)
        friends += added
        seen.update(f["url"] for f in added)
    return friends


def read_friends(page):
    try:
        return page.evaluate(FRIENDS_JS, [FRIEND_LINK_SELECTOR, HANDICAP_SELECTOR])
    except Exception:                 # the page is still loading or moving on
        return []


# The spreadsheet's columns: the club website reads Name, Handicap Index, Membership Number and Golf NZ ID
CSV_COLUMNS = ["Name", "Handicap Index", "Home Club", "Membership Number", "Last Played", "Last Course",
               "Golf NZ ID", "Profile URL"]
PASSPORT_RE = re.compile(r"passportid=(\d+)", re.I)


def passport_of(url):
    """A friend's Golf NZ ID, from their profile link (…golf-profile?passportid=1234567…)."""
    m = PASSPORT_RE.search(url or "")
    return m.group(1) if m else ""


def known_numbers():
    """Golf NZ membership numbers learnt before, by Golf NZ ID: friends_numbers.json, and the files of earlier
    runs, which opened each friend's page (read before this run writes over them)."""
    nums = {}
    try:
        nums.update(json.loads(NUMBERS_FILE.read_text(encoding="utf-8")))
    except Exception:
        pass
    rows = []
    try:
        rows += json.loads(OUT_JSON.read_text(encoding="utf-8"))
    except Exception:
        pass
    try:
        with OUT_CSV.open(encoding="utf-8-sig", newline="") as fh:
            rows += list(csv.DictReader(fh))
    except Exception:
        pass
    for r in rows:
        if not isinstance(r, dict):
            continue
        pid = passport_of(r.get("Profile URL"))
        no = str(r.get("Membership Number") or "").strip()
        if pid and re.fullmatch(r"\d[\d -]{2,14}", no) and pid not in nums:
            nums[pid] = no
    return nums


def number_key(friends, nums):
    """The field of the list's data that is the membership number, if there is one: only a field whose value is the
    number already known, for every friend whose number is known (never a guess)."""
    known = [(f.get("data") or {}, nums[passport_of(f["url"])]) for f in friends if passport_of(f["url"]) in nums]
    if not known:
        return None
    digits = lambda v: re.sub(r"\D", "", str(v if v is not None else ""))
    for k in known[0][0]:
        if all(digits(d.get(k)) and digits(d.get(k)) == digits(no) for d, no in known):
            return k
    return None


def day_of(v):
    """Golf NZ's 2026-08-28T00:00:00 as 28/08/2026 (none for 0001-01-01)."""
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    return f"{m[3]}/{m[2]}/{m[1]}" if m and m[1] != "0001" else ""


def friend_rows(friends):
    """Each friend's row for the spreadsheet, and the membership numbers known after this run."""
    nums = known_numbers()
    key = number_key(friends, nums)
    rows = []
    for f in friends:
        d, pid = f.get("data") or {}, passport_of(f["url"])
        no = str(d.get(key) or "").strip() if key else ""
        no = no or nums.get(pid, "")
        if pid and no:
            nums[pid] = no
        rows.append({
            "Name": f["name"], "Handicap Index": f["handicap"], "Home Club": str(d.get("HomeClub") or ""),
            "Membership Number": no, "Last Played": day_of(d.get("PlayDate")), "Last Course": str(d.get("CourseName") or ""),
            "Golf NZ ID": pid, "Profile URL": f["url"],
        })
    return rows, nums, key


def save_csv(rows):
    with OUT_CSV.open("w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=CSV_COLUMNS)
        w.writeheader()
        w.writerows(rows)


def main():
    DEBUG_DIR.mkdir(exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch_persistent_context(
            str(SESSION_DIR), headless=False, viewport={"width": 1280, "height": 900}
        )
        page = browser.pages[0] if browser.pages else browser.new_page()
        page.goto(START_URL)

        print("\nA browser window has opened.", flush=True)
        print("  Sign in to your Golf NZ account if it asks you to.", flush=True)
        print(f"  If signing in takes you somewhere else, go back to {START_URL}", flush=True)
        print(f"  The script carries on by itself once your friends list shows "
              f"(it waits up to {WAIT_FOR_LOGIN // 60} minutes).", flush=True)

        # Wait until a tab on the friends page shows a list of friends
        friends, found = [], None
        deadline = time.time() + WAIT_FOR_LOGIN
        last_url, next_snap, next_back = None, 0, time.time() + 5
        while time.time() < deadline:
            if not browser.pages:
                print("\nThe browser window was closed. Nothing was saved.")
                sys.exit(1)
            # Say where the browser is, and keep a copy of the page for checking
            cur = browser.pages[-1]
            try:
                if cur.url != last_url:
                    last_url = cur.url
                    print(f"  ... browser is on {last_url}", flush=True)
                if time.time() >= next_snap:
                    next_snap = time.time() + 5
                    (DEBUG_DIR / "watch.html").write_text(cur.content(), encoding="utf-8")
                    (DEBUG_DIR / "watch.txt").write_text(
                        cur.url + "\n\n" + cur.evaluate("() => document.body.innerText"),
                        encoding="utf-8")
            except Exception:
                pass
            found = friends_tab(browser)
            # Golf NZ sends you to your overview after signing in: go back to the friends page by itself
            try:
                if (not found and "golf.co.nz" in cur.url and "login" not in cur.url.lower()
                        and time.time() >= next_back):
                    next_back = time.time() + 15
                    print("  Signed in: going back to the friends page", flush=True)
                    cur.goto(START_URL)
                    continue
            except Exception:
                pass
            if found:
                friends = read_friends(found)
                if friends:
                    time.sleep(3)                    # let the rest of the list load
                    friends = max(friends, read_friends(found), key=len)
                    break
            time.sleep(2)

        page = found or browser.pages[-1]
        settle(page)
        (DEBUG_DIR / "friends_list.html").write_text(page.content(), encoding="utf-8")

        if not friends:
            print("\nNo friends found on this page.")
            print(f"Saved the page to {DEBUG_DIR/'friends_list.html'} - set "
                  "FRIEND_LINK_SELECTOR at the top of the script and try again.")
            browser.close()
            sys.exit(1)

        friends = read_all_pages(page, friends)

        browser.close()

    # What Golf NZ's list gives for each friend (the names of its fields only), to check for a membership number
    fields = sorted({k for f in friends for k in (f.get("data") or {})})
    print("\nGolf NZ's list gives, for each friend: " + (", ".join(fields) if fields else "(nothing beyond what it shows)"))

    rows, nums, key = friend_rows(friends)
    print(f"\nFound {len(rows)} friends:")
    for r in rows:
        print(f"  {r['Name']:<30} {r['Handicap Index']}")
    with_no = sum(1 for r in rows if r["Membership Number"])
    print(f"\nMembership numbers: {with_no} of {len(rows)} known"
          + (f" (from the list's {key})" if key else " (from earlier runs)"))

    save_csv(rows)
    OUT_JSON.write_text(json.dumps([{**r, "Golf NZ data": f.get("data")} for r, f in zip(rows, friends)],
                                   indent=2, ensure_ascii=False), encoding="utf-8")
    NUMBERS_FILE.write_text(json.dumps(nums, indent=2), encoding="utf-8")

    print(f"\nDone. Saved {len(rows)} friends to {OUT_CSV}.")


if __name__ == "__main__":
    main()
