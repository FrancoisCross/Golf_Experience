"""
Golf NZ friends scraper
-----------------------
Opens a real browser window, lets you log in to Golf NZ yourself, then reads
your friends list (name + handicap), opens each friend's page and collects
their membership details. Results are saved to:

    friends_handicaps.csv   - one row per friend, all details as columns
    friends_details.json    - same data plus the raw page text (for checking)

SETUP (once):
    pip install playwright
    playwright install chromium

RUN:
    python golfnz_friends.py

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

DELAY_BETWEEN_PAGES = 1.5       # seconds; be polite to the site
WAIT_FOR_LOGIN = 600            # seconds to wait for you to sign in and the list to show
SESSION_DIR = Path("golfnz_session")
DEBUG_DIR = Path("debug_pages") # HTML snapshots saved here, handy for tweaking
OUT_CSV = Path("friends_handicaps.csv")
OUT_JSON = Path("friends_details.json")

# Handicap index looks like 12.3, 0.4 or +1.2
HANDICAP_RE = re.compile(r"(?<![\d.])\+?\d{1,2}\.\d(?![\d.])")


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
    out.push({ name, handicap, url: href, row_text: (row.innerText || '').trim() });
  }
  return out;
}
"""


# ---------------------------------------------------------------------------
# Step 2: read a friend's membership details page
# ---------------------------------------------------------------------------
DETAILS_JS = r"""
() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const pairs = {};
  const add = (k, v) => {
    k = clean(k).replace(/:$/, '');
    v = clean(v);
    if (!k || !v || k.length > 50 || v.length > 200 || k === v) return;
    if (!(k in pairs)) pairs[k] = v;
  };

  // <dl><dt>Label</dt><dd>Value</dd></dl>
  document.querySelectorAll('dt').forEach(dt => {
    const dd = dt.nextElementSibling;
    if (dd && dd.tagName === 'DD') add(dt.innerText, dd.innerText);
  });

  // Two-column table rows: Label | Value
  document.querySelectorAll('tr').forEach(tr => {
    const cells = tr.querySelectorAll('th, td');
    if (cells.length === 2) add(cells[0].innerText, cells[1].innerText);
  });

  // Form-style: <label>Label</label> + input/span
  document.querySelectorAll('label').forEach(l => {
    const target = l.htmlFor ? document.getElementById(l.htmlFor) : l.nextElementSibling;
    if (target) add(l.innerText, target.value || target.innerText);
  });

  // Elements whose class mentions label/title, followed by a value sibling
  document.querySelectorAll('[class*="label" i], [class*="title" i], [class*="key" i]').forEach(el => {
    const sib = el.nextElementSibling;
    if (sib && el.children.length === 0) add(el.innerText, sib.innerText);
  });

  // Plain text lines like "Club: Royal Wellington"
  (document.body.innerText || '').split('\n').forEach(line => {
    const m = line.match(/^\s*([A-Za-z][A-Za-z /()#.-]{1,40}):\s+(.{1,150})$/);
    if (m) add(m[1], m[2]);
  });

  return { fields: pairs, page_text: (document.body.innerText || '').trim() };
}
"""


def safe_name(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "_", s)[:60]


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


def read_friends(page):
    try:
        return page.evaluate(FRIENDS_JS, [FRIEND_LINK_SELECTOR, HANDICAP_SELECTOR])
    except Exception:                 # the page is still loading or moving on
        return []


# The spreadsheet's columns (the profile pages also have the site's menus,
# which the details reader picks up as fields: those are left out)
CSV_COLUMNS = ["Name", "Handicap Index", "Low Index", "Home Club", "Membership Number",
               "Scores", "Last Played", "Last Course", "Last Updated", "Profile URL"]

# First line of the score history: "28/08/2026<tab>Summerhill<newline>Blue F9<tab>"
LAST_ROUND_RE = re.compile(r"\n(\d{2}/\d{2}/\d{4})\t([^\n\t]+)\n([^\n\t]*)\t")


def tidy(r):
    """One friend's row for the spreadsheet."""
    text = r.get("_page_text", "")
    last = LAST_ROUND_RE.search(text)
    return {
        "Name": r.get("Name", ""),
        "Handicap Index": r.get("Handicap", ""),
        "Low Index": r.get("Low Index", ""),
        "Home Club": r.get("Home Club", ""),
        "Membership Number": r.get("Membership Number", ""),
        "Scores": re.sub(r"\D", "", r.get("My Scores", "")),
        "Last Played": last.group(1) if last else "",
        "Last Course": " - ".join(x.strip() for x in last.groups()[1:] if x.strip()) if last else "",
        "Last Updated": r.get("Last Updated", ""),
        "Profile URL": r.get("Profile URL", ""),
    }


def save_csv(results):
    with OUT_CSV.open("w", newline="", encoding="utf-8-sig") as fh:
        w = csv.DictWriter(fh, fieldnames=CSV_COLUMNS)
        w.writeheader()
        w.writerows(tidy(r) for r in results)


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
        last_url, next_snap = None, 0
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
            if found:
                friends = read_friends(found)
                if friends:
                    time.sleep(3)                    # let the rest of the list load
                    friends = max(friends, read_friends(found), key=len)
                    break
            time.sleep(2)

        page = found or browser.pages[-1]
        settle(page)
        friends_url = page.url
        (DEBUG_DIR / "friends_list.html").write_text(page.content(), encoding="utf-8")

        if not friends:
            print("\nNo friends found on this page.")
            print(f"Saved the page to {DEBUG_DIR/'friends_list.html'} - set "
                  "FRIEND_LINK_SELECTOR at the top of the script and try again.")
            browser.close()
            sys.exit(1)

        print(f"\nFound {len(friends)} friends:")
        for f in friends:
            print(f"  {f['name']:<30} {f['handicap']}")

        # Visit each friend's page
        results = []
        for i, f in enumerate(friends, 1):
            print(f"[{i}/{len(friends)}] Reading details for {f['name']}...")
            row = {"Name": f["name"], "Handicap": f["handicap"], "Profile URL": f["url"]}
            try:
                page.goto(f["url"])
                settle(page)
                (DEBUG_DIR / f"{safe_name(f['name'])}.html").write_text(
                    page.content(), encoding="utf-8")
                details = page.evaluate(DETAILS_JS)
                for k, v in details["fields"].items():
                    if k not in row:
                        row[k] = v
                # Fill in handicap from the detail page if the list didn't have it
                if not row["Handicap"]:
                    m = HANDICAP_RE.search(details["page_text"])
                    row["Handicap"] = m.group(0) if m else ""
                results.append({**row, "_page_text": details["page_text"]})
            except Exception as e:
                print(f"    could not read page: {e}")
                results.append({**row, "_error": str(e)})
            time.sleep(DELAY_BETWEEN_PAGES)

        page.goto(friends_url)
        browser.close()

    save_csv(results)
    OUT_JSON.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")

    print(f"\nDone. Saved {len(results)} friends to {OUT_CSV} and {OUT_JSON}.")


if __name__ == "__main__":
    main()
