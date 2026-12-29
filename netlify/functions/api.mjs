// AGA club API: one Netlify Function that answers every /api/* request. (AGA plays at Wainui.)
// Stage 1: members, roles, invites and signing in. Stage 2: games (events) and bookings. Stage 3 (part 1): line-ups and
// guests. Since then: courses, closing rounds, results, previous rounds and the leaderboard, the final game's handicap
// adjustments and the match play knockout. See docs/PLAN.md and CLAUDE.md.
import { getDatabase } from "@netlify/database";
import { createHash, randomBytes, randomInt, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const config = { path: "/api/*" };

const scrypt = promisify(scryptCallback);
const COOKIE = "wainui_session";
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SESSION_MS = 60 * DAY;        // staying signed in
const INVITE_MS = 14 * DAY;         // invite links
const EMAILED_LINK_MS = 30 * MINUTE; // sign-in links sent by email
const SHARED_LINK_MS = 24 * HOUR;   // sign-in links an organiser copies and sends
const RESET_MS = 30 * MINUTE;       // setting a new password without the old one, after a sign-in link or the recovery key
const RECOVERY_MIN = 16;            // the admin recovery key's shortest length
const RECOVERY_TRIES = "#admin-recovery"; // login_failures' name for wrong recovery keys (no username or email has a #)
const MAX_FAILURES = 10;            // wrong passwords allowed in 15 minutes
const ROLES = ["admin", "organiser", "member"];
const TEES = ["65", "59", "55", "50W", "45W"];
const GAME_STATUSES = ["open", "closed", "cancelled"];
const MAX_MATCHES = 18;             // groups in an event, the same on all three pages: one on every hole of a shotgun start
const MAX_PLAYERS = 72;             // the most the draw and the scoring app hold: 18 four-balls (December 2026; it was 32 in 8)
const CART_SEATS = 2;               // a cart has two seats: a booking with a cart takes one (the pages' CART_SEATS, kept in step)
const MAX_GUESTS = 40;              // per game
const MAX_LINK_JOINS_PER_HOUR = 30; // people joining with the club join link
const CLUB = "AGA";                 // the club's name, in emails
const START_DAYS_BEFORE = 1;        // the scoring app can start an event's round from the day before, at its tee time
const MAX_CHAMPS_GAMES = 60;        // club champs: the most games that can count, or be needed to qualify, in a year
const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;
const SCRYPT = { N: 16384, r: 8, p: 1 };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new HttpError(status, message); }

let database;
const db = () => (database ??= getDatabase());

/* ---------- Routing ---------- */
const routes = [];
function route(method, pattern, handler) {
  const re = new RegExp("^" + pattern.replace(/:id/g, "(\\d{1,9})").replace(/:key/g, "([mg]\\d{1,9})").replace(/:token/g, "([A-Za-z0-9_-]{20,100})") + "$");
  routes.push({ method, re, handler });
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
    const write = req.method !== "GET" && req.method !== "HEAD";
    if (write) checkSameSite(req, url);
    const body = write ? await readBody(req) : {};
    const me = await currentMember(req);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re);
      if (m) {
        const res = await r.handler({ req, url, me, body }, ...m.slice(1));
        // A session that was just extended gets a fresh cookie, unless the route set its own (signing in or out), and never
        // on an answer browsers and Netlify may keep and hand to anyone (the banner picture, Cache-Control public): that
        // would pass this member's sign-in on to others. The session is still extended; the cookie goes with their next
        // request after a day (session_old), long before the one they have runs out.
        const shared = /\bpublic\b/i.test(res.headers.get("cache-control") || "");
        if (me && me.renewCookie && !shared && !res.headers.has("set-cookie")) res.headers.append("Set-Cookie", me.renewCookie);
        return res;
      }
    }
    fail(404, "There’s nothing at that address.");
  } catch (e) {
    if (e instanceof HttpError) {
      // "Not allowed" and "not found" are sent as 400 with a code, not as 403 and 404: Netlify's local
      // dev server retries a 403 or 404 from a custom function path as page addresses (/api/x.html and so on)
      // and passes on the last "not found", losing the message. This keeps local and live answers the same.
      const code = { 403: "forbidden", 404: "not_found" }[e.status];
      return code ? json({ error: e.message, code }, 400) : json({ error: e.message }, e.status);
    }
    if (isDuplicate(e)) return json({ error: "That’s already in use by another member." }, 409);
    console.error(e);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};

// Changes must be sent as JSON from this site. Browsers won't send a JSON request from
// another website without asking first (and this API never says yes), which blocks
// cross-site request forgery; the Origin check is a second line of defence.
function checkSameSite(req, url) {
  if (!(req.headers.get("content-type") || "").startsWith("application/json")) fail(415, "Requests must be sent as JSON.");
  const origin = req.headers.get("origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch { /* "null" or junk */ }
    if (host !== url.host && host !== req.headers.get("host")) fail(403, "This request came from another website, so it was refused.");
  }
}

// The largest request: the spreadsheet imports send every row at once (up to 300 members, or a season of results)
const MAX_BODY = 400000;
async function readBody(req) {
  const text = await req.text();
  if (text.length > MAX_BODY) fail(413, "That request is too large.");
  if (!text) return {};
  let data;
  try { data = JSON.parse(text); } catch { fail(400, "That request wasn’t valid JSON."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "That request wasn’t valid JSON.");
  return data;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra }
  });
}

/* ---------- Tokens, sessions and passwords ---------- */
const sha256 = (t) => createHash("sha256").update(t).digest("hex");
const fromNow = (ms) => new Date(Date.now() + ms).toISOString();

function readCookie(req, name) {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function sessionCookie(token, ms) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}`;
}

async function issueToken(memberId, kind, ms) {
  const token = randomBytes(32).toString("base64url");
  await db().sql`INSERT INTO tokens (token_hash, member_id, kind, expires_at) VALUES (${sha256(token)}, ${memberId}, ${kind}, ${fromNow(ms)})`;
  return token;
}
// Marks a single-use token as used and returns its member id, or null if it's unknown, used or expired
async function useToken(token, kind) {
  if (!TOKEN_RE.test(token || "")) return null;
  const rows = await db().sql`UPDATE tokens SET used_at = NOW()
    WHERE token_hash = ${sha256(token)} AND kind = ${kind} AND used_at IS NULL AND expires_at > NOW()
    RETURNING member_id`;
  return rows.length ? rows[0].member_id : null;
}
async function startSession(memberId) {
  await db().sql`DELETE FROM tokens WHERE expires_at < NOW() - INTERVAL '1 day'`;
  const token = await issueToken(memberId, "session", SESSION_MS);
  return { "Set-Cookie": sessionCookie(token, SESSION_MS) };
}
// The signed-in member, or null. Using the app keeps a session going: once a day at most, it's
// extended to 60 days from now, so people (especially those without a password) aren't signed out
// while they're still using the app. A session ends after 60 days without use, or on signing out.
async function currentMember(req) {
  const token = readCookie(req, COOKIE);
  if (!token || !TOKEN_RE.test(token)) return null;
  const rows = await db().sql`SELECT m.*, (t.expires_at < ${fromNow(SESSION_MS - DAY)}) AS session_old
    FROM tokens t JOIN members m ON m.id = t.member_id
    WHERE t.token_hash = ${sha256(token)} AND t.kind = 'session' AND t.expires_at > NOW() AND m.status <> 'removed'`;
  const me = rows[0];
  if (!me) return null;
  if (me.session_old) {
    await db().sql`UPDATE tokens SET expires_at = ${fromNow(SESSION_MS)} WHERE token_hash = ${sha256(token)}`;
    me.renewCookie = sessionCookie(token, SESSION_MS);
  }
  return me;
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
async function checkPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    await scrypt(String(password), "no-member-salt", 64, SCRYPT); // same time taken whether or not the member exists
    return false;
  }
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, "base64");
  const key = await scrypt(String(password).normalize("NFKC"), Buffer.from(salt, "base64"), expected.length, { N: +N, r: +r, p: +p });
  return timingSafeEqual(key, expected);
}

/* ---------- Checking what's sent ---------- */
function str(v, max, label) {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string" && typeof v !== "number") fail(400, `${label} isn’t valid.`);
  v = String(v).trim();
  if (v.length > max) fail(400, `${label} is too long.`);
  return v;
}
function vName(v) { v = str(v, 80, "Name"); if (!v) fail(400, "Enter a name."); return v; }
function vEmail(v) {
  v = str(v, 254, "Email").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail(400, "Enter a valid email address.");
  return v;
}
function vUsername(v) {
  v = str(v, 30, "Username");
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(v)) fail(400, "A username is 3 to 30 letters or numbers, and can use . _ or -.");
  return v;
}
function vPassword(v, optional) {
  if (optional && (v === undefined || v === null || v === "")) return null;
  if (typeof v !== "string" || v.length < 8) fail(400, "A password needs at least 8 characters.");
  if (v.length > 200) fail(400, "That password is too long.");
  return v;
}
function vPhone(v) {
  v = str(v, 30, "Phone");
  if (v && !/^[0-9 +()-]{6,30}$/.test(v)) fail(400, "Enter a phone number using digits, spaces and + ( ) -.");
  return v;
}
// A Golf NZ ID: the number in a Golf NZ profile link (passportid=1234567), or empty
function vGolfNzId(v) {
  v = str(v, 12, "Golf NZ ID");
  if (v && !/^\d{1,12}$/.test(v)) fail(400, "A Golf NZ ID is the number in the friend’s Golf NZ profile link.");
  return v;
}
// As it is on the member's card: digits, maybe in groups split by - or a space (123-4567)
function vGolfNz(v) {
  v = str(v, 20, "Golf NZ number");
  if (v && !(/^\d+([ -]\d+)*$/.test(v) && v.replace(/\D/g, "").length >= 3))
    fail(400, "Enter the Golf NZ number as it is on the card: digits, with a - if the card has one, for example 123-4567.");
  return v;
}
// A Handicap Index as a number (plus handicaps are negative), or null when there isn't one, and back to text
const indexNum = (v) => { const m = String(v ?? "").match(/^(\+?)(\d{1,2}(?:\.\d)?)$/); return m ? (m[1] ? -1 : 1) * parseFloat(m[2]) : null; };
const indexText = (n) => (n === null || n === undefined ? null : (Number(n) < 0 ? "+" + -Number(n) : String(Number(n))));
// Same rule as the scoring app: 12.4, or +2.1 for a plus handicap, from +10.0 to 54.0
function vIndex(v) {
  v = str(v, 6, "Handicap Index");
  if (!v) return "";
  const n = indexNum(v);
  if (!(n >= -10 && n <= 54)) fail(400, "Enter a Handicap Index from +10.0 to 54.0, for example 12.4 or +2.1.");
  return v;
}
function vRole(v) { if (!ROLES.includes(v)) fail(400, "Choose admin, organiser or member."); return v; }
// The kind of membership: a full member, on the waiting list to join the club, or a guest member (organisers set it)
const MEMBERSHIPS = ["full", "waiting", "guest"];
function vMembership(v) { if (!MEMBERSHIPS.includes(v)) fail(400, "Choose full member, waiting to join or guest member."); return v; }
function vDate(v, what = "the date of the event") {
  v = str(v, 10, "Date");
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
  if (!ok) fail(400, `Choose ${what}.`);
  // The year calendar goes from 2000 to 2100, so every game can be found there
  if (v < "2000-01-01" || v > "2100-12-31") fail(400, "Choose a date between 2000 and 2100.");
  return v;
}
function vTime(v) { v = str(v, 5, "Tee time"); if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail(400, "Enter the tee time as hours and minutes, for example 08:30."); return v; }
// A game's tee time: from 6:00 am to 5:00 pm. A game saved earlier with another time keeps it until it's changed.
const FIRST_TEE = "06:00", LAST_TEE = "17:00";
function vTeeTime(v, cur) {
  v = vTime(v);
  if (v && (v < FIRST_TEE || v > LAST_TEE) && !(cur && cur.tee_time === v)) fail(400, "Choose a tee time from 6:00 am to 5:00 pm.");
  return v;
}
// How an event's groups start (migration 0047): all from hole 1, from holes 1 and 10, or a shotgun start
const START_TYPES = ["one", "two", "shotgun"];
function vStartType(v) { if (v === undefined || v === null || v === "") return "one"; if (!START_TYPES.includes(v)) fail(400, "Choose how the groups start: one tee, two tees or a shotgun start."); return v; }
// The two holes of a two-tee start (migration 0048)
const vStartHole = (usual) => (v) => {
  if (v === undefined || v === null || v === "") return usual;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 18) fail(400, "Choose starting holes from 1 to 18.");
  return n;
};
// A group's own tee time: later than LAST_TEE is fine, because the groups go off one after another
const LAST_GROUP_TEE = "19:30";
function vGroupTime(v) { v = vTime(v); if (v && (v < FIRST_TEE || v > LAST_GROUP_TEE)) fail(400, "Choose a tee time from 6:00 am to 7:30 pm."); return v; }
function vFormat(v) { v = str(v, 20, "Game format"); if (!/^[a-z_]{2,20}$/.test(v)) fail(400, "Choose a game format."); return v; }
function vMoney(v) {
  if (v === undefined || v === null || v === "") return 0;
  const s = String(v).trim().replace(/^(NZ)?\$\s*/i, "");
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(s)) fail(400, "Enter a price in dollars, for example 25 or 25.50.");
  return Math.round(parseFloat(s) * 100);
}
function vAnswer(v) { if (v !== "yes" && v !== "no") fail(400, "Choose Yes or No."); return v; }
// An organiser can also put a member on the waiting list
function vOrgAnswer(v) { if (v !== "yes" && v !== "no" && v !== "wait") fail(400, "Choose Yes, No or Waiting."); return v; }
// The golf tour's answers also have Maybe (migration 0030): a member's own (yes, maybe or no), and an organiser's (also wait)
function vTourAnswer(v) { if (v !== "yes" && v !== "maybe" && v !== "no") fail(400, "Choose Yes, Maybe or No."); return v; }
function vOrgTourAnswer(v) { if (v !== "yes" && v !== "maybe" && v !== "no" && v !== "wait") fail(400, "Choose Joining, Waiting list, Maybe or Not joining."); return v; }
// How many can play in a game: a whole number from 1 to 200, or empty for no limit
// The number of carts available for an event: 0 to 200, empty for no limit (migration 0029)
function vMaxCarts(v) {
  if (v === undefined || v === null || v === "") return null;
  const t = String(v).trim();
  if (t === "") return null;
  if (!/^\d{1,3}$/.test(t) || +t > 200) fail(400, "Enter the number of carts as a whole number from 0 to 200, or leave it empty for no limit.");
  return +t;
}
function vMaxPlayers(v) {
  if (v === undefined || v === null || v === "") return null;
  const t = String(v).trim();
  if (t === "") return null;
  if (!/^\d{1,3}$/.test(t) || +t < 1 || +t > 200) fail(400, "Enter the number of players as a whole number from 1 to 200, or leave it empty for no limit.");
  return +t;
}
// A yes/no setting sent as true or false; left out means no
const vFlag = (message) => (v) => {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") fail(400, message);
  return v;
};
// Points in the points table: up to two decimal places, kept in hundredths (48.73 is 4873)
function vTablePoints(v, place) {
  if (typeof v !== "string" && typeof v !== "number") fail(400, `Enter the points for place ${place}.`);
  const t = String(v).trim();
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(t)) fail(400, `Enter the points for place ${place} as a number, for example 48.73.`);
  return Math.round(parseFloat(t) * 100);
}
// The strokes a rank gets in the final game's handicap adjustments: a whole number from 0 to 18
function vAdjustStrokes(v, place) {
  const t = typeof v === "number" || typeof v === "string" ? String(v).trim() : "";
  if (!/^\d{1,2}$/.test(t) || +t > 18) fail(400, `Enter the strokes for rank ${place} as a whole number from 0 to 18.`);
  return +t;
}
// Stableford points for one player: a whole number from 0 to 99, or empty for "not entered"
function vPoints(v) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" && typeof v !== "number") fail(400, "Enter Stableford points as a whole number from 0 to 99.");
  const t = String(v).trim();
  if (t === "") return null;
  if (!/^\d{1,2}$/.test(t)) fail(400, "Enter Stableford points as a whole number from 0 to 99.");
  return Number(t);
}
function vYear(v) {
  if (!/^\d{4}$/.test(String(v)) || +v < 2000 || +v > 2100) fail(400, "Choose a year between 2000 and 2100.");
  return String(v);
}
// A place in a game's line-up: Blue or Red in a match from 1 to MAX_MATCHES, or no team for "not placed yet"
function vPlace(team, matchNo) {
  if (team === "" || team === null) return { team: "", matchNo: 0 };
  if (team !== "blue" && team !== "red") fail(400, "Choose Blue or Red.");
  const n = Number(matchNo);
  if (!Number.isInteger(n) || n < 1 || n > MAX_MATCHES) fail(400, `Choose a match from 1 to ${MAX_MATCHES}.`);
  return { team, matchNo: n };
}

// Member fields from a request. With an existing member, fields left out keep their value.
function memberFields(b, cur) {
  const pick = (key, col, check) => (cur && b[key] === undefined ? cur[col] : check(b[key]));
  return {
    name: pick("name", "name", vName),
    email: pick("email", "email", vEmail),
    phone: pick("phone", "phone", vPhone),
    golfNz: pick("golfNzNumber", "golf_nz_number", vGolfNz),
    golfNzId: pick("golfNzId", "golfnz_id", vGolfNzId),
    index: pick("handicapIndex", "handicap_index", vIndex),
    suburb: pick("suburb", "suburb", (v) => str(v, 60, "Suburb")),
    company: pick("company", "company", (v) => str(v, 80, "Company")),
    title: pick("title", "title", (v) => str(v, 80, "Title"))
  };
}
// An event's divisions by handicap (migration 0021): [{ name, from, to }] in order, up to 8, or none. Players go in the
// first division their Handicap Index fits; an empty from or to is no limit. Kept as [{ name, lo, hi }].
const EVENT_MAX_DIVISIONS = 8;
function vEventDivisions(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > EVENT_MAX_DIVISIONS) fail(400, `An event can have up to ${EVENT_MAX_DIVISIONS} divisions.`);
  const out = list.map((x, i) => {
    const name = str(x && x.name, 40, "Division name") || fail(400, `Enter a name for division ${i + 1}.`);
    const lo = vRangeEnd(x.from, `The lowest handicap for ${name}`), hi = vRangeEnd(x.to, `The highest handicap for ${name}`);
    if (lo !== null && hi !== null && lo > hi) fail(400, `${name}’s lowest handicap is above its highest.`);
    return { name, lo, hi };
  });
  const seen = new Set();
  for (const d of out) { const k = d.name.toLowerCase(); if (seen.has(k)) fail(400, `Two divisions are called ${d.name}: give each its own name.`); seen.add(k); }
  return out;
}
// The division a player is in at an event: the first of its divisions their Handicap Index fits (the index when their
// round was closed, else the one they have now). "" when the event has no divisions, or no division fits.
function eventDivision(g, index) {
  const ds = Array.isArray(g.divisions) ? g.divisions : [];
  const i = divisionFor(ds.map((d, k) => ({ id: k + 1, lo: d.lo, hi: d.hi })), index);
  return i ? ds[i - 1].name : "";
}
// Places within each division, from the places in the whole event: a member's division place counts the members in
// their division placed ahead of them, so a tie stays a tie. Sets division and divisionPlace (null without a place).
// indexOf(r) is the player's Handicap Index for the event.
function placeInDivisions(list, g, indexOf) {
  for (const r of list) r.division = r.guest ? "" : eventDivision(g, indexOf(r));
  for (const r of list) r.divisionPlace = r.division && r.place ? 1 + list.filter((x) => x.division === r.division && x.place && x.place < r.place).length : null;
  return list;
}
// Each division's winners (its members in 1st place), in the event's order of divisions
const divisionWinners = (list, g) => (Array.isArray(g.divisions) ? g.divisions : []).map((d) => {
  const top = list.filter((r) => r.division === d.name && r.divisionPlace === 1);
  return { name: d.name, ...winnersOf(top.map((r) => ({ ...r, place: 1 }))) };
});
// The formats whose holes are decided on net strokes or Stableford points, and the usual one of each (migration 0064): 2
// scores to count and Singles match play are on Stableford points (December 2026, the owner's rule). The club page's and
// the app's HOLE_BASIS are the same: keep them in step.
const HOLE_BASIS = { two_stc: "stableford", singles: "stableford", better_ball: "net", best_balls: "stableford", yellow: "stableford", shamble: "stableford",
  foursomes: "net", greensomes: "net", chapman: "net", scramble: "net", texas: "net", nassau: "net" };
// An event's own, else its format's; null for a format without the choice, and for two formats
const basisOf = (g) => (g.back_format || !Object.hasOwn(HOLE_BASIS, g.format) ? null : g.hole_basis || HOLE_BASIS[g.format]);
function gameFields(b, cur) {
  const pick = (key, col, check) => (cur && b[key] === undefined ? cur[col] : check(b[key]));
  const f = {
    name: pick("name", "name", (v) => str(v, 80, "Game name")),
    major: pick("major", "major", vFlag("Choose whether the game is a Major.")),
    tour: pick("tour", "tour", vFlag("Choose whether the game is part of the golf tour.")),
    course: pick("course", "course", (v) => str(v, 60, "Course") || "Wainui"),
    playDate: pick("playDate", "play_date", vDate),
    teeTime: pick("teeTime", "tee_time", (v) => vTeeTime(v, cur)),
    startType: pick("startType", "start_type", vStartType),
    startHoleA: pick("startHoleA", "start_hole_a", vStartHole(1)),
    startHoleB: pick("startHoleB", "start_hole_b", vStartHole(10)),
    format: pick("format", "format", vFormat),
    // A golf tour event can have two formats (migration 0062): this one on the back 9, "" for one format for all 18 holes
    backFormat: pick("backFormat", "back_format", (v) => (v ? vFormat(v) : "")),
    priceGame: pick("priceGame", "price_game_cents", vMoney),
    priceCart: pick("priceCart", "price_cart_cents", vMoney),
    notes: pick("notes", "notes", (v) => str(v, 1000, "Notes")),
    maxPlayers: pick("maxPlayers", "max_players", vMaxPlayers),
    maxCarts: pick("maxCarts", "max_carts", vMaxCarts),
    matchPlay: pick("matchPlay", "match_play", vFlag("Choose whether the players also play singles match play.")),
    // The % of each player's course handicap they play off; empty means 100% (migration 0025)
    allowance: pick("allowance", "allowance", (v) => {
      if (v === undefined || v === null || v === "") return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 100) fail(400, "Choose a handicap allowance from 0% to 100%.");
      return n;
    }),
    // What each hole is decided on (migration 0064): "net", "stableford", or "" for the format's usual one
    basis: pick("basis", "hole_basis", (v) => {
      if (v === undefined || v === null || v === "") return "";
      if (v !== "net" && v !== "stableford") fail(400, "Choose Stableford points or net strokes for how each hole is decided.");
      return v;
    }),
    final: pick("final", "final", vFlag("Choose whether this is the final game of the year.")),
    divisions: pick("divisions", "divisions", vEventDivisions),
    knockoutId: pick("knockoutId", "knockout_id", (v) => {
      if (v === undefined || v === null || v === "") return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) fail(400, "Choose a match play knockout from the list.");
      return n;
    })
  };
  if (f.startType === "two" && f.startHoleA === f.startHoleB) fail(400, "A two-tee start needs two different holes.");
  if (!f.tour || f.backFormat === f.format) f.backFormat = "";
  if (f.backFormat) {
    if (!Object.hasOwn(FORMAT_SIDE, f.format) || !Object.hasOwn(FORMAT_SIDE, f.backFormat)) fail(400, "Choose the format for each nine from the list.");
    if (!sidesOf(f.format, f.backFormat)) fail(400, "Those two formats need different numbers of players a side, and the same players play all 18 holes. Choose two formats with the same number a side.");
    f.matchPlay = false; // singles match play runs over all 18 holes of one format
  }
  if (f.major && f.tour) fail(400, "A golf tour game can’t be a Major: golf tour games don’t count for the club champs.");
  return f;
}

/* ---------- People and permissions ---------- */
function memberOut(m) {
  return {
    id: m.id, name: m.name, email: m.email, username: m.username, phone: m.phone, golfNzNumber: m.golf_nz_number, golfNzId: m.golfnz_id ?? "",
    handicapIndex: m.handicap_index, suburb: m.suburb ?? "", company: m.company ?? "", title: m.title ?? "", role: m.role, status: m.status, hasPassword: !!m.password_hash,
    joinedByLink: !!m.joined_by_link, membership: m.membership,
    // The day they joined the club (migration 0033, for the yearly fee): joinedOn as organisers set it, else empty and
    // the day they were added to the app (addedOn) is used
    joinedOn: dayText(m.joined_on), addedOn: m.created_at ? nzDayOf(new Date(m.created_at)) : "",
    // An AGA Handicap Member (migration 0034, for the handicap fee), from handicapFrom (empty: the day they joined)
    handicapMember: !!m.handicap_member, handicapFrom: dayText(m.handicap_from),
    // When they stopped paying the fees (migration 0035): their full membership ended, they resigned as a handicap member
    fullUntil: dayText(m.full_until), handicapUntil: dayText(m.handicap_until),
    // They ticked that they'd like to play in the season teams (migration 0067)
    wantsTeams: !!m.teams_wanted_at,
    // The day the admin removed them (migration 0055), only for removed members
    removedOn: m.removed_at ? nzDayOf(new Date(m.removed_at)) : ""
  };
}
// A DATE column as YYYY-MM-DD, whether the database gives it as text or as a date at midnight
const dayText = (v) => (!v ? "" : typeof v === "string" ? v.slice(0, 10) : new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10));
const nzDayOf = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
function need(me, role = "member") {
  if (!me) fail(401, "Please sign in first.");
  if (role === "organiser" && me.role === "member") fail(403, "Only organisers can do that.");
  if (role === "admin" && me.role !== "admin") fail(403, "Only the admin can do that.");
  return me;
}
// The admin can manage anyone; organisers can manage members, but not other organisers or the admin
// (otherwise an organiser could make a sign-in link for the admin and sign in as them).
const canManage = (me, target) => me.role === "admin" || (me.role === "organiser" && target.role === "member");
function needManage(me, target) {
  if (!canManage(me, target)) fail(403, "Organisers can manage members, but not other organisers or the admin.");
}
// A member removed from the club (migration 0055) is "not found" for managing and adding to anything; removedOk for what
// still concerns them (their payments, taking an answer away)
async function memberById(id, removedOk = false) {
  const rows = await db().sql`SELECT * FROM members WHERE id = ${id}`;
  const m = rows[0] || fail(404, "That member doesn’t exist. They may have been removed.");
  if (m.status === "removed" && !removedOk) fail(404, `${m.name} has been removed from the club.`);
  return m;
}
async function checkUnique(email, username, exceptId) {
  const except = exceptId || 0;
  if (email && (await db().sql`SELECT 1 FROM members WHERE LOWER(email) = LOWER(${email}) AND id <> ${except} AND status <> 'removed'`).length)
    fail(409, "Another member already uses that email address.");
  if (username && (await db().sql`SELECT 1 FROM members WHERE LOWER(username) = LOWER(${username}) AND id <> ${except} AND status <> 'removed'`).length)
    fail(409, "That username is taken. Try another.");
}
async function keepAnAdmin(id) {
  const rows = await db().sql`SELECT COUNT(*)::int AS n FROM members WHERE role = 'admin' AND id <> ${id} AND status <> 'removed'`;
  if (rows[0].n === 0) fail(400, "The club needs at least one admin. Make someone else admin first.");
}

/* ---------- Email (Resend) and links ---------- */
const env = (name) => process.env[name] || "";
const emailEnabled = () => !!env("RESEND_API_KEY");
// Invite, join and sign-in links open the phone app (December 2026, the owner asked), which has its own screens for them
const link = (c, hash) => `${c.url.origin}/app.html#${hash}`;
const escHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

function emailContent(greeting, lines, url, button) {
  const text = [greeting, "", ...lines, "", `${button}: ${url}`, "", CLUB].join("\n");
  const html = `<p>${escHtml(greeting)}</p>${lines.map((l) => `<p>${escHtml(l)}</p>`).join("")}` +
    `<p><a href="${escHtml(url)}" style="display:inline-block;background:#1C2420;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:600">${escHtml(button)}</a></p>` +
    `<p style="color:#5E6B64;font-size:13px">If the button doesn’t work, copy this link into your browser:<br>${escHtml(url)}</p><p>${CLUB}</p>`;
  return { text, html };
}
// Sends up to 100 emails per request with Resend's batch API. Returns false if email isn't set up.
async function sendEmails(messages) {
  if (!emailEnabled() || !messages.length) return false;
  const from = env("EMAIL_FROM") || `${CLUB} <onboarding@resend.dev>`;
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100).map((m) => ({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }));
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}`, "Content-Type": "application/json" },
      body: JSON.stringify(batch)
    });
    if (!res.ok) {
      console.error("Resend refused the email", res.status, (await res.text()).slice(0, 500));
      fail(502, "The email service didn’t accept the email. Copy the link and send it another way.");
    }
  }
  return true;
}

async function newInvite(c, m, send, intro) {
  await db().sql`DELETE FROM tokens WHERE member_id = ${m.id} AND kind = 'invite'`;
  const url = link(c, "invite=" + (await issueToken(m.id, "invite", INVITE_MS)));
  let emailed = false, emailError = "";
  if (send && emailEnabled()) {
    try {
      emailed = await sendEmails([{
        to: m.email, subject: `You’re invited to the ${CLUB} golf app`,
        ...emailContent(`Kia ora ${m.name},`, [
          intro || `${c.me.name} has added you to the ${CLUB} golf app, where you can book game days.`,
          "Open this link to check your details and choose a username. It works once and expires in 14 days."
        ], url, "Set up my account")
      }]);
    } catch (e) { emailError = e.message; }
  }
  return { link: url, emailed, emailError };
}

/* ---------- Dates ---------- */
const nzToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
function describeGame(g) {
  const day = new Date(g.play_date + "T12:00:00Z").toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  let time = "";
  if (g.tee_time) { const [h, m] = g.tee_time.split(":").map(Number); time = `, ${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`; }
  return `${day}${time}${g.start_type === "shotgun" ? " (shotgun start)" : ""} at ${g.course}`;
}
const dollars = (cents) => "NZ$" + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/* ---------- Stage 1: signing in ---------- */
// session says whether the browser sent a sign-in ("none"), one the server doesn't know ("unknown"), or a good one
// ("ok"), so the page can explain a sign-in the browser didn't keep
route("GET", "/status", async ({ req, me }) => {
  // banner: the phone app's banner picture the admin chose ({ id, pos }), or null for the app's own
  // appPay (signed in): which payment places the phone app shows (migration 0045, Admin › Phone app); appSocial: whether
  // members can set up social games (migration 0058, the same screen); appTeams: whether it shows Season Teams (0069)
  const rows = await db().sql`SELECT (SELECT COUNT(*)::int FROM members) AS n,
    (SELECT json_build_object('id', id, 'pos', pos) FROM app_banners WHERE in_use) AS banner,
    (SELECT json_build_object('fees', pay_fees, 'games', pay_games, 'tours', pay_tours) FROM app_settings WHERE id = 1) AS pay,
    (SELECT social_games FROM app_settings WHERE id = 1) AS social, (SELECT season_teams FROM app_settings WHERE id = 1) AS teams`;
  const session = me ? "ok" : readCookie(req, COOKIE) ? "unknown" : "none";
  return json({ needsSetup: rows[0].n === 0, me: me ? memberOut(me) : null, emailEnabled: emailEnabled(), session, banner: rows[0].banner || null,
    ...(me ? { appPay: rows[0].pay || { fees: true, games: true, tours: true }, appSocial: rows[0].social !== false, appTeams: rows[0].teams !== false } : {}) });
});
// Which payment places the phone app shows members (December 2026, the owner asked; the admin only, Admin › Phone app):
// { fees, games, tours }, each true or false; one left out stays as it is. The website and organisers' screens are unchanged.
// social (migration 0058, the owner asked): whether members can set up social games; turned off, new ones are refused
// (POST /games) and the app hides Set up a social game, but social games already set up still work.
// teams (migration 0069, the owner asked): whether the app shows Season Teams (Home's section and the leaderboard's tab).
route("PUT", "/app-settings", async ({ me, body }) => {
  need(me, "admin");
  const cur = (await db().sql`SELECT pay_fees, pay_games, pay_tours, social_games, season_teams FROM app_settings WHERE id = 1`)[0];
  const on = (v, was, what) => (v === undefined ? was : typeof v === "boolean" ? v : fail(400, `Choose whether the phone app shows ${what}.`));
  const fees = on(body.fees, cur.pay_fees, "the fees"), games = on(body.games, cur.pay_games, "event payments"), tours = on(body.tours, cur.pay_tours, "tour payments");
  const social = on(body.social, cur.social_games, "social games"), teams = on(body.teams, cur.season_teams, "Season Teams");
  await db().sql`UPDATE app_settings SET pay_fees = ${fees}, pay_games = ${games}, pay_tours = ${tours}, social_games = ${social}, season_teams = ${teams}, updated_by = ${me.id}, updated_at = NOW() WHERE id = 1`;
  return json({ appPay: { fees, games, tours }, appSocial: social, appTeams: teams });
});
// How players level on points are split (December 2026, the owner asked; the admin only, Admin › Tie-breaks):
// { methods } in the order to use them, from TIE_METHODS. playoff and split always come last; none: players share.
// An event keeps the methods it was closed with, so this is for events closed from now on.
const tieAnswer = (methods) => ({ methods, text: tieText(tiesOf({ format: "stableford" }, methods)) });
route("GET", "/tie-break", async ({ me }) => { need(me, "admin"); return json(tieAnswer(await tieSetting())); });
route("PUT", "/tie-break", async ({ me, body }) => {
  need(me, "admin");
  const list = body.methods;
  if (!Array.isArray(list) || list.some((m) => !TIE_METHODS.includes(m)) || new Set(list).size !== list.length) fail(400, "Choose the tie-breaks from the list, each one once.");
  const last = ["playoff", "split"], methods = [...list.filter((m) => !last.includes(m)), ...last.filter((m) => list.includes(m))];
  await db().sql`UPDATE app_settings SET tie_break = ${JSON.stringify(methods)}::jsonb, updated_by = ${me.id}, updated_at = NOW() WHERE id = 1`;
  return json(tieAnswer(methods));
});

/* ---------- The phone app's banner picture (December 2026, the owner asked) ----------
   The admin uploads pictures (the page shrinks each to 1200px wide first) and chooses the one every screen of the app
   shows; with none chosen the app shows its own (img/course.webp). /status says which one is in use. */
const MAX_BANNERS = 20, MAX_BANNER_BYTES = 280000; // a picture's base64 still fits in a request (MAX_BODY)
const BANNER_MAGIC = { "image/webp": (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, "image/png": (b) => b.toString("latin1", 1, 4) === "PNG" };
const bannerOut = (r) => ({ id: r.id, name: r.name, mime: r.mime, bytes: r.bytes, width: r.width, height: r.height, pos: r.pos, inUse: r.in_use, createdAt: r.created_at });
function bannerPos(v) {
  if (v === undefined || v === null || v === "") return 55;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 100) fail(400, "Choose which part of the picture shows.");
  return n;
}
// The picture itself, for everyone (the app shows it signed out too). Its address changes with each picture, so
// browsers and Netlify keep it for a year instead of asking again.
route("GET", "/banner/:id", async (c, id) => {
  const r = (await db().sql`SELECT mime, data FROM app_banners WHERE id = ${+id}`)[0];
  if (!r) fail(404, "That picture isn’t there any more.");
  return new Response(Buffer.from(r.data, "base64"), { headers: { "Content-Type": r.mime, "Cache-Control": "public, max-age=31536000, immutable" } });
});
route("GET", "/banners", async ({ me }) => {
  need(me, "admin");
  const rows = await db().sql`SELECT id, name, mime, bytes, width, height, pos, in_use, created_at FROM app_banners ORDER BY created_at DESC, id DESC`;
  return json({ banners: rows.map(bannerOut), max: MAX_BANNERS });
});
// A new picture: { image (base64), mime, width, height, name, pos, use (put it in use now) }
route("POST", "/banners", async ({ me, body }) => {
  need(me, "admin");
  const mime = String(body.mime || "");
  if (!BANNER_MAGIC[mime]) fail(400, "Choose a picture (JPEG, PNG or WebP).");
  const data = typeof body.image === "string" ? body.image : "";
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) fail(400, "That picture couldn’t be read. Try another one.");
  const buf = Buffer.from(data, "base64");
  if (buf.length > MAX_BANNER_BYTES) fail(400, "That picture is too large. Try a smaller one.");
  if (!BANNER_MAGIC[mime](buf)) fail(400, "That picture couldn’t be read. Try another one.");
  const width = Number(body.width), height = Number(body.height);
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 10000)) fail(400, "That picture couldn’t be read. Try another one.");
  const name = str(body.name, 80, "Name"), pos = bannerPos(body.pos), use = body.use === true;
  const rows = await db().sql`WITH n AS (SELECT COUNT(*)::int AS c FROM app_banners),
    off AS (UPDATE app_banners SET in_use = FALSE WHERE ${use} AND in_use AND (SELECT c FROM n) < ${MAX_BANNERS} RETURNING id)
    INSERT INTO app_banners (name, mime, data, bytes, width, height, pos, in_use, created_by)
    SELECT ${name}, ${mime}, ${data}, ${buf.length}, ${width}, ${height}, ${pos}, ${use}, ${me.id} WHERE (SELECT c FROM n) < ${MAX_BANNERS}
    RETURNING id, name, mime, bytes, width, height, pos, in_use, created_at`;
  if (!rows.length) fail(400, `There are already ${MAX_BANNERS} pictures. Delete one you no longer need first.`);
  return json({ banner: bannerOut(rows[0]) });
});
// Change a picture: { pos } which part shows, { name }, { use: true } to put it in use
route("PATCH", "/banners/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const r = (await db().sql`SELECT * FROM app_banners WHERE id = ${+id}`)[0];
  if (!r) fail(404, "That picture isn’t there any more.");
  const pos = body.pos === undefined ? r.pos : bannerPos(body.pos), name = body.name === undefined ? r.name : str(body.name, 80, "Name");
  const use = body.use === true;
  await db().sql`UPDATE app_banners SET pos = CASE WHEN id = ${r.id} THEN ${pos} ELSE pos END, name = CASE WHEN id = ${r.id} THEN ${name} ELSE name END,
    in_use = CASE WHEN ${use} THEN id = ${r.id} ELSE in_use END
    WHERE id = ${r.id} OR (${use} AND in_use)`;
  return json({ ok: true });
});
// Back to the app's own picture
route("POST", "/banners/none", async ({ me }) => {
  need(me, "admin");
  await db().sql`UPDATE app_banners SET in_use = FALSE WHERE in_use`;
  return json({ ok: true });
});
// Delete a picture; deleting the one in use brings back the app's own
route("DELETE", "/banners/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`DELETE FROM app_banners WHERE id = ${+id} RETURNING id`;
  if (!rows.length) fail(404, "That picture isn’t there any more.");
  return json({ ok: true });
});

// The very first person to open a brand-new site creates the admin account
route("POST", "/setup", async ({ body }) => {
  const name = vName(body.name), email = vEmail(body.email), username = vUsername(body.username);
  const password = vPassword(body.password, true); // optional: without one, the admin stays signed in on this device
  const hash = password ? await hashPassword(password) : null;
  const rows = await db().sql`INSERT INTO members (name, email, username, password_hash, role, status)
    SELECT ${name}, ${email}, ${username}, ${hash}, 'admin', 'active' WHERE NOT EXISTS (SELECT 1 FROM members)
    RETURNING *`;
  if (!rows.length) fail(409, "This site already has an admin. Sign in instead.");
  return json({ me: memberOut(rows[0]) }, 200, await startSession(rows[0].id));
});

// A member who has set up their account, by username or email (login is lower case)
const activeByLogin = async (login) =>
  (await db().sql`SELECT * FROM members WHERE status = 'active' AND (LOWER(email) = ${login} OR LOWER(username) = ${login})`)[0] || null;
route("POST", "/login", async ({ body }) => {
  const login = str(body.login, 254, "Username or email").toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!login || !password) fail(400, "Enter your username or email, and your password.");
  const tries = await db().sql`SELECT COUNT(*)::int AS n FROM login_failures WHERE login = ${login} AND failed_at > NOW() - INTERVAL '15 minutes'`;
  if (tries[0].n >= MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, or ask an organiser for a sign-in link.");
  const m = await activeByLogin(login);
  const ok = await checkPassword(password, m && m.password_hash);
  if (!m || !ok) {
    await db().sql`INSERT INTO login_failures (login) VALUES (${login})`;
    fail(401, "That username, email or password isn’t right.");
  }
  await db().sql`DELETE FROM login_failures WHERE login = ${login} OR failed_at < NOW() - INTERVAL '1 day'`;
  return json({ me: memberOut(m) }, 200, await startSession(m.id));
});

route("POST", "/logout", async ({ req }) => {
  const token = readCookie(req, COOKIE);
  if (token) await db().sql`DELETE FROM tokens WHERE token_hash = ${sha256(token)} AND kind = 'session'`;
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
});

// Emails a 30-minute sign-in link. The answer is the same whether or not the member exists.
route("POST", "/signin-link", async (c) => {
  if (!emailEnabled()) fail(400, "Email isn’t set up yet, so ask an organiser to send you a sign-in link.");
  const login = str(c.body.login, 254, "Username or email").toLowerCase();
  if (!login) fail(400, "Enter your username or email.");
  const m = await activeByLogin(login);
  if (m) {
    const recent = await db().sql`SELECT 1 FROM tokens WHERE member_id = ${m.id} AND kind = 'signin' AND created_at > NOW() - INTERVAL '2 minutes'`;
    if (!recent.length) {
      const url = link(c, "link=" + (await issueToken(m.id, "signin", EMAILED_LINK_MS)));
      await sendEmails([{
        to: m.email, subject: `Your ${CLUB} golf sign-in link`,
        ...emailContent(`Kia ora ${m.name},`, [`Here’s your link to sign in to the ${CLUB} golf app. It works once and expires in 30 minutes.`], url, "Sign in")
      }]);
    }
  }
  return json({ ok: true, message: "If that matches a member, a sign-in link is on its way to their email. It expires in 30 minutes." });
});

// Signs in with a sign-in link. reset lets them set a new password without the old one, for 30 minutes
// (POST /me/password), because people often use a link when they've forgotten their password.
route("POST", "/signin", async ({ body }) => {
  const id = await useToken(str(body.token, 100, "Link"), "signin");
  if (!id) fail(400, "That sign-in link has expired or has already been used. Ask for a new one.");
  const m = await memberById(id);
  if (m.status !== "active") fail(400, "This member hasn’t set up their account yet. Use the invite link instead.");
  return json({ me: memberOut(m), reset: await issueToken(m.id, "reset", RESET_MS) }, 200, await startSession(m.id));
});

// The admin's way back in when they've forgotten their password and email isn't set up (only the admin can make
// sign-in links for organisers and the admin). The recovery key is a secret set in Netlify's environment
// variables, ADMIN_RECOVERY_KEY: whoever can set it already controls the site. It signs the admin in, ready to
// set a new password. Wrong keys count towards a limit of 10 tries in 15 minutes from each internet address, and 50 from
// everyone together (from the code review: one limit for everyone let a stranger keep the admin out by guessing).
const sameSecret = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
route("POST", "/recover", async ({ req, body }) => {
  const key = env("ADMIN_RECOVERY_KEY").trim();
  if (key.length < RECOVERY_MIN) {
    fail(400, `Admin recovery isn’t set up on this site. In Netlify, add an environment variable called ADMIN_RECOVERY_KEY, a secret at least ${RECOVERY_MIN} characters long, then deploy the site again and enter it here.`);
  }
  const login = str(body.login, 254, "Username or email").toLowerCase();
  const given = typeof body.key === "string" ? body.key.trim() : "";
  if (!login || !given) fail(400, "Enter your username or email, and the recovery key.");
  const from = RECOVERY_TRIES + ":" + (req.headers.get("x-nf-client-connection-ip") || "local").slice(0, 64);
  const tries = (await db().sql`SELECT COUNT(*) FILTER (WHERE login = ${from})::int AS mine, COUNT(*)::int AS n FROM login_failures
    WHERE (login = ${RECOVERY_TRIES} OR login LIKE ${RECOVERY_TRIES + ":%"}) AND failed_at > NOW() - INTERVAL '15 minutes'`)[0];
  if (tries.mine >= MAX_FAILURES || tries.n >= 5 * MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, then try again.");
  const found = await activeByLogin(login), m = found && found.role === "admin" ? found : null;
  if (!m || !sameSecret(given, key)) {
    await db().sql`INSERT INTO login_failures (login) VALUES (${from})`;
    fail(400, "That isn’t right. Check the admin’s username or email, and that the key matches ADMIN_RECOVERY_KEY in Netlify exactly.");
  }
  await db().sql`DELETE FROM login_failures WHERE login = ${RECOVERY_TRIES} OR login LIKE ${RECOVERY_TRIES + ":%"}`;
  return json({ me: memberOut(m), reset: await issueToken(m.id, "reset", RESET_MS) }, 200, await startSession(m.id));
});

route("GET", "/me", async ({ me }) => json({ me: memberOut(need(me)) }));

route("PUT", "/me", async ({ me, body }) => {
  need(me);
  const f = memberFields(body, me);
  const username = body.username === undefined ? me.username : vUsername(body.username);
  await checkUnique(f.email, username, me.id);
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, username = ${username}, phone = ${f.phone},
    golf_nz_number = ${f.golfNz}, handicap_index = ${f.index}, suburb = ${f.suburb}, company = ${f.company}, title = ${f.title}, updated_at = NOW()
    WHERE id = ${me.id} RETURNING *`;
  return json({ me: memberOut(rows[0]) });
});

// A new password needs the current one, or the reset from signing in with a link or the recovery key (used once)
route("POST", "/me/password", async ({ req, me, body }) => {
  need(me);
  const password = vPassword(body.password); // checked first, so a too-short password doesn't use up the reset
  if (me.password_hash) {
    if (body.reset !== undefined) {
      if ((await useToken(String(body.reset), "reset")) !== me.id) {
        fail(400, "The 30 minutes to set a new password without your old one are up. Sign out, and sign in again with a new sign-in link.");
      }
    } else if (!(await checkPassword(body.current === undefined ? "" : body.current, me.password_hash))) fail(400, "Your current password isn’t right.");
  }
  const hash = await hashPassword(password);
  // Sign out everywhere else, and sign-in links and resets not used yet stop working (from the code review), in one statement
  await db().sql`WITH pw AS (UPDATE members SET password_hash = ${hash}, updated_at = NOW() WHERE id = ${me.id} RETURNING id)
    DELETE FROM tokens WHERE member_id IN (SELECT id FROM pw) AND kind IN ('session', 'signin', 'reset')
      AND token_hash <> ${sha256(readCookie(req, COOKIE) || "")}`;
  return json({ ok: true });
});

// The admin sets a new password for anyone who has set up their account (December 2026, the owner asked: for members
// who don't want to do it themselves). Like changing your own, it signs them out everywhere, so they sign in with it.
route("POST", "/members/:id/password", async ({ me, body }, id) => {
  need(me, "admin");
  const password = vPassword(body.password);
  const m = (await db().sql`SELECT id, status FROM members WHERE id = ${+id}`)[0];
  if (!m) fail(404, "That member isn’t there any more.");
  if (m.status !== "active") fail(400, "They haven’t set up their account yet. Send them their invite link instead.");
  const hash = await hashPassword(password);
  await db().sql`WITH pw AS (UPDATE members SET password_hash = ${hash}, updated_at = NOW() WHERE id = ${m.id} RETURNING id)
    DELETE FROM tokens WHERE member_id IN (SELECT id FROM pw) AND kind IN ('session', 'signin', 'reset')
      AND NOT (member_id = ${me.id} AND kind = 'session')`;
  return json({ ok: true });
});

async function inviteMember(token) {
  const rows = await db().sql`SELECT m.* FROM tokens t JOIN members m ON m.id = t.member_id
    WHERE t.token_hash = ${sha256(token)} AND t.kind = 'invite' AND t.used_at IS NULL AND t.expires_at > NOW()`;
  return rows[0] || fail(404, "This invite link has expired or has already been used. Ask an organiser for a new one.");
}
route("GET", "/invite/:token", async (_c, token) => json({ member: memberOut(await inviteMember(token)) }));

route("POST", "/invite/:token", async ({ body }, token) => {
  const m = await inviteMember(token);
  // Check everything before using up the link, so a typo doesn't waste it
  const f = memberFields(body, m);
  const username = vUsername(body.username);
  const password = vPassword(body.password, true);
  await checkUnique(f.email, username, m.id);
  if ((await useToken(token, "invite")) !== m.id) fail(404, "This invite link has expired or has already been used. Ask an organiser for a new one.");
  const hash = password ? await hashPassword(password) : null;
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, username = ${username}, password_hash = ${hash},
    phone = ${f.phone}, golf_nz_number = ${f.golfNz}, handicap_index = ${f.index}, suburb = ${f.suburb}, company = ${f.company}, title = ${f.title},
    status = 'active', updated_at = NOW() WHERE id = ${m.id} RETURNING *`;
  await db().sql`DELETE FROM tokens WHERE member_id = ${m.id} AND kind = 'invite'`;
  return json({ me: memberOut(rows[0]) }, 200, await startSession(m.id));
});

/* ---------- Stage 1: managing members ---------- */
route("GET", "/members", async ({ me, url }) => {
  need(me, "organiser");
  // ?removed=1: the members the admin removed (migration 0055), newest first, for Bring them back on Members
  if (url.searchParams.get("removed") === "1") {
    need(me, "admin");
    const rows = await db().sql`SELECT * FROM members WHERE status = 'removed' ORDER BY removed_at DESC NULLS LAST, LOWER(name), id`;
    return json({ members: rows.map(memberOut) });
  }
  const rows = await db().sql`SELECT * FROM members WHERE status <> 'removed' ORDER BY LOWER(name), id`;
  return json({ members: rows.map(memberOut) });
});
// The admin brings a removed member back (December 2026, the owner asked): set up again if they had set up (a username),
// else invited, with their password if they had one; the full membership and AGC Handicap end that removing set (the
// removal day) are cleared. What removing took away (answers to events and tours still to come, call outs, knockout
// entries) doesn't come back. Refused while someone else uses their email or username.
route("POST", "/members/:id/restore", async ({ me }, id) => {
  need(me, "admin");
  const m = await memberById(+id, true);
  if (m.status !== "removed") fail(400, `${m.name} hasn’t been removed.`);
  if ((await db().sql`SELECT 1 FROM members WHERE LOWER(email) = LOWER(${m.email}) AND id <> ${m.id} AND status <> 'removed'`).length)
    fail(409, `Another member now uses ${m.email}. Change their email first, then bring ${m.name} back.`);
  if (m.username && (await db().sql`SELECT 1 FROM members WHERE LOWER(username) = LOWER(${m.username}) AND id <> ${m.id} AND status <> 'removed'`).length)
    fail(409, `Another member now uses the username ${m.username}, so ${m.name} can’t come back with it. Ask that member to change theirs first.`);
  const gone = "(removed_at AT TIME ZONE 'Pacific/Auckland')::date";
  const rows = await db().sql`UPDATE members SET status = CASE WHEN username IS NOT NULL THEN 'active' ELSE 'invited' END,
      full_until = CASE WHEN full_until = ${db().sql.raw(gone)} THEN NULL ELSE full_until END,
      handicap_until = CASE WHEN handicap_until = ${db().sql.raw(gone)} THEN NULL ELSE handicap_until END,
      removed_at = NULL, updated_at = NOW()
    WHERE id = ${m.id} AND status = 'removed' RETURNING *`;
  if (!rows.length) fail(409, `${m.name} has already been brought back.`);
  return json({ member: memberOut(rows[0]) });
});

route("POST", "/members", async (c) => {
  const me = need(c.me, "organiser");
  const f = memberFields(c.body, null);
  const role = c.body.role === undefined ? "member" : vRole(c.body.role);
  if (role !== "member" && me.role !== "admin") fail(403, "Only the admin can add organisers or admins.");
  const membership = c.body.membership === undefined ? "full" : vMembership(c.body.membership);
  await checkUnique(f.email, null, 0);
  const rows = await db().sql`INSERT INTO members (name, email, phone, golf_nz_number, handicap_index, suburb, company, title, role, membership)
    VALUES (${f.name}, ${f.email}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.suburb}, ${f.company}, ${f.title}, ${role}, ${membership}) RETURNING *`;
  return json({ member: memberOut(rows[0]), ...(await newInvite(c, rows[0], c.body.sendEmail !== false)) });
});

// Many members at once, from a spreadsheet the club page has read (organisers): { members: [{ row, name, email, phone,
// golfNzNumber, handicapIndex, suburb, company, title }], add }. Each row comes back as { row, status, why }: ready (to add), name (a member
// with that name is already on the list, with another email: it may be them), member (that email is already a
// member's) or problem (why says what to fix). With add true, the ready and name rows sent are added as members who
// haven't set up yet, without sending anything: their invite link, or the club join link with the same email, sets them up.
const MAX_IMPORT = 300;
const nameKey = (s) => String(s).trim().toLowerCase().replace(/\s+/g, " ");
route("POST", "/members/import", async ({ me, body }) => {
  need(me, "organiser");
  const list = body.members;
  if (!Array.isArray(list) || !list.length) fail(400, "There are no members in the spreadsheet.");
  if (list.length > MAX_IMPORT) fail(400, `That’s more than ${MAX_IMPORT} members. Add them in smaller groups.`);
  const existing = await db().sql`SELECT name, email FROM members WHERE status <> 'removed'`;
  const byEmail = new Map(existing.map((m) => [m.email.toLowerCase(), m]));
  const byName = new Map(existing.map((m) => [nameKey(m.name), m]));
  const seen = new Map(), fields = [];
  const rows = list.map((b, i) => {
    const one = b && typeof b === "object" ? b : {};
    const row = Number.isInteger(one.row) && one.row > 0 ? one.row : i + 1;
    let f;
    try {
      f = memberFields({ name: one.name, email: one.email, phone: one.phone, golfNzNumber: one.golfNzNumber, handicapIndex: one.handicapIndex,
        suburb: one.suburb, company: one.company, title: one.title }, null);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return { row, status: "problem", why: e.message };
    }
    if (seen.has(f.email)) return { row, status: "problem", why: `The same email as row ${seen.get(f.email)}.` };
    seen.set(f.email, row);
    const m = byEmail.get(f.email);
    if (m) return { row, status: "member", why: m.name === f.name ? "Already a member." : `Already a member, as ${m.name}.` };
    const n = byName.get(nameKey(f.name));
    fields.push(f);
    if (n) return { row, status: "name", why: `${n.name} is already a member, with the email ${n.email}.` };
    return { row, status: "ready", why: "" };
  });
  if (body.add !== true) return json({ rows });
  if (!fields.length) fail(400, "There’s nobody new to add.");
  const people = fields.map((f) => ({ name: f.name, email: f.email, phone: f.phone, golf: f.golfNz, idx: f.index, suburb: f.suburb, company: f.company, title: f.title }));
  const added = await db().sql`INSERT INTO members (name, email, phone, golf_nz_number, handicap_index, suburb, company, title)
    SELECT x.name, x.email, x.phone, x.golf, x.idx, x.suburb, x.company, x.title FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb)
      AS x(name TEXT, email TEXT, phone TEXT, golf TEXT, idx TEXT, suburb TEXT, company TEXT, title TEXT)
    ON CONFLICT DO NOTHING RETURNING id`;
  return json({ rows, added: added.length });
});

route("POST", "/members/:id/invite", async (c, id) => {
  const me = need(c.me, "organiser");
  const m = await memberById(+id);
  needManage(me, m);
  if (m.status !== "invited") fail(400, `${m.name} has already set up their account. Make a sign-in link instead.`);
  return json(await newInvite(c, m, c.body.sendEmail === true));
});

route("POST", "/members/:id/signin-link", async (c, id) => {
  const me = need(c.me, "organiser");
  const m = await memberById(+id);
  needManage(me, m);
  if (m.status !== "active") fail(400, `${m.name} hasn’t set up their account yet. Send their invite link instead.`);
  return json({ link: link(c, "link=" + (await issueToken(m.id, "signin", SHARED_LINK_MS))) });
});

route("PATCH", "/members/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const m = await memberById(+id);
  needManage(me, m);
  const f = memberFields(body, m);
  let role = m.role;
  if (body.role !== undefined && body.role !== m.role) {
    if (me.role !== "admin") fail(403, "Only the admin can change roles.");
    role = vRole(body.role);
    if (m.role === "admin") await keepAnAdmin(m.id);
  }
  const membership = body.membership === undefined ? m.membership : vMembership(body.membership);
  // The day they joined the club (organisers set it, a day to come too; empty: the day they were added to the app)
  const joinedOn = body.joinedOn === undefined ? dayText(m.joined_on) || null : body.joinedOn ? vDate(body.joinedOn, "the day they joined the club") : null;
  // The day their full membership ended (migration 0035): none while they're a full member; changed from a full member
  // to another membership, today unless the organiser gives a day. They pay the yearly fee up to the end of that year.
  const date = (v, what, was) => (v === undefined ? was : v ? vDate(v, what) : null);
  const fullUntil = membership === "full" ? null
    : body.fullUntil === undefined && m.membership === "full" ? nzToday() : date(body.fullUntil, "the day their full membership ended", dayText(m.full_until) || null);
  // An AGA Handicap Member, from a day (empty: the day they joined the club; a day to come too), and the day they resigned
  // as one: none while ticked; unticked, today unless the organiser gives a day
  const hcpMember = body.handicapMember === undefined ? !!m.handicap_member : body.handicapMember === true || body.handicapMember === "true";
  const hcpFrom = date(body.handicapFrom, "the day they became an AGC Handicap Member", dayText(m.handicap_from) || null);
  const hcpUntil = hcpMember ? null
    : body.handicapUntil === undefined && m.handicap_member ? nzToday() : date(body.handicapUntil, "the day they resigned as an AGC Handicap Member", dayText(m.handicap_until) || null);
  await checkUnique(f.email, null, m.id);
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, phone = ${f.phone}, golf_nz_number = ${f.golfNz},
    golfnz_id = ${f.golfNzId}, handicap_index = ${f.index}, suburb = ${f.suburb}, company = ${f.company}, title = ${f.title}, role = ${role}, membership = ${membership},
    joined_on = ${joinedOn}, full_until = ${fullUntil}, handicap_member = ${hcpMember}, handicap_from = ${hcpFrom}, handicap_until = ${hcpUntil},
    updated_at = NOW() WHERE id = ${m.id} RETURNING *`;
  return json({ member: memberOut(rows[0]) });
});

// Removing a member (migration 0055) marks them removed instead of deleting them, so what they played stays in the
// club's history: past results, leaderboards, challenge winners, the Pink Scooter, payments and call outs; the admin
// can bring them back (POST /members/:id/restore), so their password is kept. They're signed out and can't sign in,
// aren't listed or offered anywhere, and their email and username are free again. What was still to come goes, in one
// statement: their answers to events still to come whose round isn't closed, their places in tours not over yet, their
// knockout entries in divisions without a draw (an organiser puts someone in their place in a draw), and call outs
// still to be played. Their full membership and AGC Handicap end today unless they had already ended, so the fees stop
// after this year, as when an organiser changes a membership.
route("DELETE", "/members/:id", async ({ me }, id) => {
  need(me, "admin");
  const m = await memberById(+id);
  if (m.role === "admin") await keepAnAdmin(m.id);
  const today = nzToday();
  await db().sql`WITH m AS (
      UPDATE members SET status = 'removed', removed_at = NOW(),
        full_until = CASE WHEN membership = 'full' AND full_until IS NULL THEN ${today}::date ELSE full_until END,
        handicap_until = CASE WHEN handicap_member AND handicap_until IS NULL THEN ${today}::date ELSE handicap_until END,
        updated_at = NOW()
      WHERE id = ${m.id} AND status <> 'removed' RETURNING id),
    t AS (DELETE FROM tokens WHERE member_id IN (SELECT id FROM m)),
    b AS (DELETE FROM bookings b USING games g WHERE b.member_id IN (SELECT id FROM m) AND g.id = b.game_id
      AND g.play_date >= ${today}::date AND g.round_closed_at IS NULL AND b.round_closed_at IS NULL),
    tp AS (DELETE FROM tour_players p USING tours x WHERE p.member_id IN (SELECT id FROM m) AND x.id = p.tour_id AND x.end_date >= ${today}::date),
    ke AS (DELETE FROM knockout_entries e WHERE e.member_id IN (SELECT id FROM m)
      AND NOT EXISTS (SELECT 1 FROM knockout_matches km WHERE km.division_id = e.division_id)
      AND NOT EXISTS (SELECT 1 FROM knockout_matches km WHERE km.player_a = e.id OR km.player_b = e.id)),
    co AS (UPDATE callouts c SET status = 'withdrawn' FROM games g WHERE g.id = c.game_id AND c.status IN ('open', 'accepted')
      AND (c.challenger_id IN (SELECT id FROM m) OR c.opponent_id IN (SELECT id FROM m))
      AND g.play_date >= ${today}::date AND g.round_closed_at IS NULL)
    SELECT id FROM m`;
  return json({ ok: true });
});

/* ---------- The club join link ---------- */
// One link for the whole club, shared by WhatsApp or email: anyone who opens it can add themselves as a
// member with their own details. The token is stored as it is (see migration 0004) so organisers can copy
// the same link again. Making a new link replaces the old one; turning it off deletes it.
async function checkJoinToken(token) {
  const rows = await db().sql`SELECT 1 FROM join_links WHERE token = ${token}`;
  if (!rows.length) fail(404, "This join link no longer works. Ask an organiser for the club’s new link.");
}

route("GET", "/join-link", async (c) => {
  need(c.me, "organiser");
  const rows = await db().sql`SELECT token FROM join_links ORDER BY created_at DESC LIMIT 1`;
  return json({ link: rows.length ? link(c, "join=" + rows[0].token) : null });
});

route("POST", "/join-link", async (c) => {
  need(c.me, "organiser");
  const token = randomBytes(24).toString("base64url");
  await db().sql`DELETE FROM join_links`;
  await db().sql`INSERT INTO join_links (token, created_by) VALUES (${token}, ${c.me.id})`;
  return json({ link: link(c, "join=" + token) });
});

route("DELETE", "/join-link", async ({ me }) => {
  need(me, "organiser");
  await db().sql`DELETE FROM join_links`;
  return json({ ok: true });
});

// Whether a join link still works, before showing the form
route("GET", "/join/:token", async (_c, token) => {
  await checkJoinToken(token);
  return json({ ok: true });
});

// Someone new joins: their details, a username, and an optional password. They're signed in straight away.
// A member an organiser has added but who hasn't set up yet can join with the same email to take over their entry.
route("POST", "/join/:token", async (c, token) => {
  const body = c.body;
  await checkJoinToken(token);
  const recent = await db().sql`SELECT COUNT(*)::int AS n FROM members WHERE joined_by_link AND created_at > NOW() - INTERVAL '1 hour'`;
  if (recent[0].n >= MAX_LINK_JOINS_PER_HOUR) fail(429, "A lot of people have joined in the last hour. Please try again later.");
  const f = memberFields(body, null);
  const username = vUsername(body.username);
  const password = vPassword(body.password, true);
  const taken = "That email is already registered. If it’s yours, sign in instead, or ask an organiser for a sign-in link.";
  // A member an organiser added (from the spreadsheet, say) who hasn't set up yet: joining with the same email
  // makes that entry theirs. Organisers and the admin set up with their invite link only.
  const added = (await db().sql`SELECT id, name, email, role, status FROM members WHERE LOWER(email) = LOWER(${f.email}) AND status <> 'removed'`)[0];
  if (added && !(added.role === "member" && added.status === "invited")) fail(409, taken);
  // When email is set up, that address gets its own link to set up instead (December 2026, from the code review: anyone
  // with the join link who knew the email could take the entry over, with what the organiser had entered). Not more than
  // once in 10 minutes. Without email it's taken over here, as before.
  if (added && emailEnabled()) {
    const recentInvite = await db().sql`SELECT 1 FROM tokens WHERE member_id = ${added.id} AND kind = 'invite' AND created_at > NOW() - INTERVAL '10 minutes'`;
    if (!recentInvite.length) await newInvite(c, added, true,
      `Someone asked to join the ${CLUB} golf app with this email address. An organiser has already added you, so your account is waiting for you.`);
    return json({ emailed: true });
  }
  await checkUnique(null, username, 0);
  const hash = password ? await hashPassword(password) : null;
  let rows;
  if (added) {
    // What they leave empty keeps what the organiser entered; their invite links stop working (one statement)
    rows = await db().sql`WITH u AS (UPDATE members SET name = ${f.name}, username = ${username}, password_hash = ${hash},
      phone = COALESCE(NULLIF(${f.phone}, ''), phone), golf_nz_number = COALESCE(NULLIF(${f.golfNz}, ''), golf_nz_number),
      handicap_index = COALESCE(NULLIF(${f.index}, ''), handicap_index), suburb = COALESCE(NULLIF(${f.suburb}, ''), suburb),
      company = COALESCE(NULLIF(${f.company}, ''), company), title = COALESCE(NULLIF(${f.title}, ''), title),
      status = 'active', joined_by_link = TRUE, updated_at = NOW()
      WHERE id = ${added.id} AND role = 'member' AND status = 'invited' RETURNING *),
    t AS (DELETE FROM tokens WHERE member_id IN (SELECT id FROM u) AND kind = 'invite')
    SELECT * FROM u`;
    if (!rows.length) fail(409, taken);
  } else {
    rows = await db().sql`INSERT INTO members (name, email, username, password_hash, phone, golf_nz_number, handicap_index, suburb, company, title, role, status, joined_by_link)
      VALUES (${f.name}, ${f.email}, ${username}, ${hash}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.suburb}, ${f.company}, ${f.title}, 'member', 'active', TRUE) RETURNING *`;
  }
  return json({ me: memberOut(rows[0]) }, 200, await startSession(rows[0].id));
});

/* ---------- Courses ---------- */
// A course's card (see migration 0010): 18 pars and stroke indexes, the women's stroke index when the card has one
// (kept for reference: the scoring uses the stroke index), and its tees. Everyone signed in sees courses; only the
// admin changes them. A tee keeps its id when it's renamed, so players' tees for a game stay right.
const TEE_ID = /^[a-z0-9][a-z0-9-]{0,23}$/i;
function courseOut(c) {
  return {
    id: c.id, name: c.name, par: c.par, si: c.si, siWomen: c.si_women, tees: c.tees, usualTee: c.usual_tee, notes: c.notes,
    parTotal: c.par.reduce((a, b) => a + b, 0), ...(c.games === undefined ? {} : { games: c.games })
  };
}
async function courseById(id) {
  const rows = await db().sql`SELECT c.*, (SELECT COUNT(*)::int FROM games g WHERE g.course_id = c.id) AS games FROM courses c WHERE c.id = ${id}`;
  return rows[0] || fail(404, "That course doesn’t exist. It may have been deleted.");
}
// 18 whole numbers, hole 1 first
function holes18(v, what, ok, range) {
  if (!Array.isArray(v) || v.length !== 18) fail(400, `Enter the ${what} for all 18 holes.`);
  return v.map((x, i) => {
    const t = String(x ?? "").trim(), n = /^\d{1,2}$/.test(t) ? Number(t) : NaN;
    if (!ok(n)) fail(400, `Hole ${i + 1}: enter a ${range}.`);
    return n;
  });
}
function vStrokeIndex(v, what) {
  const si = holes18(v, what, (n) => n >= 1 && n <= 18, `${what.replace(/es$/, "")} from 1 to 18`);
  if (new Set(si).size !== 18) fail(400, `Each hole needs a different ${what.replace(/es$/, "")} from 1 to 18.`);
  return si;
}
// An optional number on a tee: empty (or n/a) when it isn't known
function optNum(v, label, min, max, decimal) {
  const t = String(v ?? "").trim();
  if (t === "" || t.toLowerCase() === "n/a") return null;
  if (!(decimal ? /^\d{1,3}(\.\d)?$/ : /^\d{1,5}$/).test(t) || +t < min || +t > max) {
    fail(400, `${label}: enter a number from ${min} to ${max}${decimal ? ", for example 69.2" : ""}, or leave it empty.`);
  }
  return +t;
}
function courseFields(b) {
  const name = str(b.name, 60, "Course name");
  if (!name) fail(400, "Enter the course’s name.");
  const par = holes18(b.par, "pars", (n) => n >= 3 && n <= 6, "par from 3 to 6");
  const si = vStrokeIndex(b.si, "stroke indexes");
  const blank = (a) => a === null || a === undefined || (Array.isArray(a) && a.every((x) => String(x ?? "").trim() === ""));
  const siWomen = blank(b.siWomen) ? null : vStrokeIndex(b.siWomen, "women’s stroke indexes");
  if (!Array.isArray(b.tees) || !b.tees.length) fail(400, "A course needs at least one tee.");
  if (b.tees.length > 15) fail(400, "A course can have up to 15 tees.");
  // Tees keep their ids; new tees get one from their name
  const used = new Set(), names = new Set();
  for (const t of b.tees) {
    if (!t || typeof t !== "object") continue; // refused below
    if (typeof t.id === "string" && TEE_ID.test(t.id) && !used.has(t.id)) used.add(t.id); else t.id = "";
  }
  const tees = b.tees.map((t, i) => {
    if (!t || typeof t !== "object") fail(400, `Tee ${i + 1} needs a name.`);
    const tname = str(t.name, 30, "Tee name");
    if (!tname) fail(400, `Tee ${i + 1} needs a name.`);
    if (names.has(tname.toLowerCase())) fail(400, `There are two tees called ${tname}.`);
    names.add(tname.toLowerCase());
    let tid = t.id;
    if (!tid) {
      const base = tname.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "tee";
      tid = base;
      for (let n = 2; used.has(tid); n++) tid = `${base}-${n}`;
      used.add(tid);
    }
    const tpar = optNum(t.par, `${tname} par`, 27, 90, false);
    if (tpar === null) fail(400, `${tname}: enter the tee’s par.`);
    return { id: tid, name: tname, par: tpar, cr: optNum(t.cr, `${tname} course rating`, 40, 90, true), slope: optNum(t.slope, `${tname} slope`, 55, 155, false),
      length: optNum(t.length, `${tname} length`, 500, 9000, false), usual: t.usual === true };
  });
  const usual = (tees.find((t) => t.usual) || tees.find((t) => t.id === b.usualTee) || tees[0]).id;
  tees.forEach((t) => delete t.usual);
  return { name, par, si, siWomen, tees, usual, notes: str(b.notes, 2000, "Notes") };
}
// A database "already exists" error (the database library keeps Postgres's own error as its cause)
const isDuplicate = (e) => !!e && (e.code === "23505" || (!!e.cause && e.cause.code === "23505"));
const courseNameTaken = (e) => { if (isDuplicate(e)) fail(409, "There’s already a course with that name."); throw e; };

route("GET", "/courses", async ({ me }) => {
  need(me);
  const rows = await db().sql`SELECT c.*, (SELECT COUNT(*)::int FROM games g WHERE g.course_id = c.id) AS games FROM courses c ORDER BY LOWER(c.name)`;
  return json({ courses: rows.map(courseOut) });
});
route("GET", "/courses/:id", async ({ me }, id) => {
  need(me);
  return json({ course: courseOut(await courseById(+id)) });
});
route("POST", "/courses", async ({ me, body }) => {
  need(me, "admin");
  const f = courseFields(body);
  let rows;
  try {
    rows = await db().sql`INSERT INTO courses (name, par, si, si_women, tees, usual_tee, notes, updated_by)
      VALUES (${f.name}, ${JSON.stringify(f.par)}::jsonb, ${JSON.stringify(f.si)}::jsonb, ${f.siWomen ? JSON.stringify(f.siWomen) : null}::jsonb,
        ${JSON.stringify(f.tees)}::jsonb, ${f.usual}, ${f.notes}, ${me.id}) RETURNING id`;
  } catch (e) { courseNameTaken(e); }
  return json({ course: courseOut(await courseById(rows[0].id)) });
});
// Changing a course changes it for every game played on it, including the scoring of games still to be scored
route("PUT", "/courses/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const c = await courseById(+id);
  const f = courseFields(body);
  try {
    await db().sql`UPDATE courses SET name = ${f.name}, par = ${JSON.stringify(f.par)}::jsonb, si = ${JSON.stringify(f.si)}::jsonb,
      si_women = ${f.siWomen ? JSON.stringify(f.siWomen) : null}::jsonb, tees = ${JSON.stringify(f.tees)}::jsonb, usual_tee = ${f.usual}, notes = ${f.notes},
      updated_by = ${me.id}, updated_at = NOW() WHERE id = ${c.id}`;
  } catch (e) { courseNameTaken(e); }
  if (f.name !== c.name) await db().sql`UPDATE games SET course = ${f.name} WHERE course_id = ${c.id}`;
  return json({ course: courseOut(await courseById(c.id)) });
});
route("DELETE", "/courses/:id", async ({ me }, id) => {
  need(me, "admin");
  const c = await courseById(+id);
  if (c.games) fail(400, `${c.games} ${c.games === 1 ? "game is" : "games are"} played on ${c.name}, so it can’t be deleted. Change their course first.`);
  await db().sql`DELETE FROM courses WHERE id = ${c.id}`;
  return json({ ok: true });
});

/* ---------- Golf NZ: the latest card and tee ratings for a course (admin, on the course form) ----------
   Golf NZ's own website reads these public addresses; the server asks for the page, because a browser page can't read
   another site's answers. Nothing about the club or its members is sent. */
const GOLF_NZ = "https://www.golf.co.nz/api/clubs/";
async function golfNz(path) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch(GOLF_NZ + path, { signal: ac.signal, headers: { accept: "application/json" } });
    if (!r.ok) throw new Error("Golf NZ answered " + r.status);
    return await r.json();
  } catch {
    return fail(400, "Golf NZ didn’t answer. Try again in a minute, or enter the card by hand.");
  } finally { clearTimeout(timer); }
}
// Golf NZ's courses for a name ("Wainui") or a Golf NZ club page's link (…club-detail?clubid=586)
route("GET", "/golfnz/courses", async ({ me, url }) => {
  need(me, "admin");
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 200);
  const club = q.match(/clubid=(\d{1,7})/i);
  if (!club && q.length < 3) fail(400, "Type at least 3 letters of the course’s name, or paste its Golf NZ link.");
  const list = (found, clubName) => (Array.isArray(found) ? found : []).map((c) => ({ id: Number(c.CourseId ?? c.Id),
    name: String((clubName ? clubName + ": " : "") + (c.Name || "")).slice(0, 100) })).filter((c) => Number.isInteger(c.id) && c.id > 0 && c.name);
  let courses;
  if (club) courses = list(await golfNz(`getCourses?clubId=${club[1]}`));
  else {
    // Clubs by name ("Wainui Golf Club" or "Wainui"), then each club's courses; Golf NZ's course search finds nothing with "Golf Club" in it
    const found = await golfNz(`GetClubsByName?name=${encodeURIComponent(q)}`);
    const clubs = (Array.isArray(found) ? found : []).filter((c) => Number.isInteger(c.ClubId) && c.ClubId > 0).slice(0, 6);
    courses = (await Promise.all(clubs.map(async (c) => list(await golfNz(`getCourses?clubId=${c.ClubId}`), String(c.ClubName || ""))))).flat();
    const words = q.replace(/\b(golf|club|country|course|links|lodge|inc)\b|&/gi, " ").replace(/\s+/g, " ").trim();
    if (!courses.length && words.length >= 3) courses = list(await golfNz(`GetCoursesByKeyword?keyword=${encodeURIComponent(words)}`));
  }
  return json({ courses: courses.slice(0, 30) });
});
// One Golf NZ course's tees, men's and women's, each with its rating, slope and its own pars and stroke indexes.
// Only 18-hole tees: the app scores 18 holes.
const gnzNum = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
function gnzTee(m, women) {
  const holes = Array.isArray(m && m.Holes) ? m.Holes : [];
  if (holes.length !== 18) return null;
  const par = holes.map((h) => gnzNum(h.Par, 3, 6)), si = holes.map((h) => gnzNum(h.Stroke, 1, 18));
  if (par.some((p) => p === null) || si.some((s) => s === null) || new Set(si).size !== 18) return null;
  const name = String(m.DisplayMarkerName || m.MarkerName || "").trim().slice(0, 24);
  if (!name) return null;
  const length = holes.reduce((t, h) => t + (Number(h.DistanceMetres ?? h.Distance) || 0), 0);
  return { name, women, cr: gnzNum(m.UsgaNzcr, 40, 90), slope: gnzNum(m.SlopeRating, 55, 155), par: par.reduce((a, b) => a + b, 0),
    length: length >= 500 && length <= 9000 ? Math.round(length) : null, holePar: par, si };
}
route("GET", "/golfnz/courses/:id", async ({ me }, id) => {
  need(me, "admin");
  if (!/^\d{1,7}$/.test(id)) fail(400, "That isn’t a Golf NZ course.");
  const [men, women] = await Promise.all(["M", "F"].map((g) => golfNz(`getMarkers?courseId=${id}&gender=${g}&isNineHoles=false&memberUid=`)));
  const tees = [...(Array.isArray(men) ? men : []).map((m) => gnzTee(m, false)), ...(Array.isArray(women) ? women : []).map((m) => gnzTee(m, true))].filter(Boolean);
  if (!tees.length) fail(400, "Golf NZ has no 18-hole tees for that course.");
  return json({ id: +id, tees });
});

/* ---------- Stage 2: games ---------- */
// The moment a New Zealand date and time (HH:MM; midnight when there's none) happens, allowing for daylight saving
function nzMoment(date, time) {
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = (time || "00:00").split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Pacific/Auckland", hourCycle: "h23", year: "numeric", month: "numeric",
    day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  return new Date(guess - (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - guess));
}
// The day members can start answering for an event (December 2026, the owner's rule): the day after the event before
// it (prev_play_date, from GAME_COLUMNS: the latest earlier event that isn't cancelled, a golf tour event or a social game).
// Null, open now, when there's no earlier event, for a golf tour event (members answer any time) and a social game.
const bookingsOpenOn = (g) => (g.tour || g.social || !g.prev_play_date ? null : addDays(g.prev_play_date, 1));
// Each game also says when its round can be started in the scoring app (startsFrom: the day before, at the tee time,
// or from midnight when it has none) and the day members can answer from (bookingsOpenOn)
function gameOut(g) {
  return {
    startsFrom: nzMoment(addDays(g.play_date, -START_DAYS_BEFORE), g.tee_time).toISOString(),
    bookingsOpenOn: bookingsOpenOn(g),
    id: g.id, name: g.name, major: g.major, tour: g.tour, social: !!g.social, course: g.course, playDate: g.play_date, teeTime: g.tee_time, format: g.format,
    priceGameCents: g.price_game_cents, priceCartCents: g.price_cart_cents, notes: g.notes, status: g.status,
    maxPlayers: g.max_players, maxCarts: g.max_carts ?? null, courseId: g.course_id ?? null, roundClosed: !!g.round_closed_at,
    tee: g.tee ?? "", matchPlay: !!g.match_play, allowance: g.allowance ?? null, basis: basisOf(g), final: !!g.final,
    divisions: (Array.isArray(g.divisions) ? g.divisions : []).map((d) => ({ name: d.name, from: indexText(d.lo), to: indexText(d.hi) })),
    knockoutId: g.knockout_id ?? null, knockoutName: g.knockout_name ?? "", startType: g.start_type ?? "one",
    startHoleA: g.start_hole_a ?? 1, startHoleB: g.start_hole_b ?? 10,
    // Two formats (a golf tour event), and the tour it's a game of (tourGameId: its draw there)
    backFormat: g.back_format ?? "", tourId: g.tour_id ?? null, tourName: g.tour_name ?? "", tourGameId: g.tour_game_id ?? null,
    // The groups come from the tour's draw, and are changed there
    drawn: !!g.drawn
  };
}
// Each group's tee time and starting hole (migration 0047), for groups 1 to MAX_MATCHES: worked out from how the event's
// groups start, unless an organiser chose another for the group (group_starts). One tee: hole 1, TEE_GAP minutes apart.
// Two tees: groups 1, 3, 5… from the event's first starting hole and 2, 4, 6… from its second (1 and 10 unless the
// organiser chose others, migration 0048), two at a time, TEE_GAP minutes apart. Shotgun:
// everyone at the event's tee time, group 1 on hole 1, group 2 on hole 2 and so on. The pages only show what this says.
// In the Singles match play format a group is one match of two players, so two go off together, four players a tee time
// (December 2026, the owner's rule): groups 1 and 2, then 3 and 4, share a time and starting hole (startMates()).
const TEE_GAP = 8;
const addMinutes = (time, n) => { const [h, m] = time.split(":").map(Number), t = (h * 60 + m + n) % 1440; return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; };
const startMates = (g, n) => (g.format === "singles" ? [n % 2 ? n : n - 1, n % 2 ? n + 1 : n] : [n]);
function autoStart(g, group) {
  const n = g.format === "singles" ? Math.ceil(group / 2) : group;
  const type = g.start_type ?? "one", later = type === "shotgun" ? 0 : type === "two" ? Math.floor((n - 1) / 2) : n - 1;
  return { time: g.tee_time ? addMinutes(g.tee_time, later * TEE_GAP) : "", hole: type === "shotgun" ? n : type === "two" ? (n % 2 ? g.start_hole_a ?? 1 : g.start_hole_b ?? 10) : 1 };
}
function groupStart(g, n) {
  const auto = autoStart(g, n), own = (g.group_starts || {})[n] || {};
  // A tour's draw gives its matches their tee times (draw_times)
  return { group: n, time: (g.draw_times || {})[n] || own.time || auto.time, hole: own.hole || auto.hole };
}
const groupStarts = (g) => Array.from({ length: MAX_MATCHES }, (_, i) => groupStart(g, i + 1));
// The event with its groups' starts, for the routes that show the groups (the lists of events don't need them)
const gameWithStarts = (g) => ({ ...gameOut(g), groups: groupStarts(g) });
// The tee times in the tour's draw of an event on a tour, { match: time } (null without any)
const DRAW_TIMES = "(SELECT jsonb_object_agg(m.match_no, m.tee_time) FROM tour_games x JOIN tour_matches m ON m.game_id = x.id WHERE x.event_id = g.id AND m.tee_time <> '') AS draw_times";
// An event's details, as gameOut() needs them, for a query on "games g". Every route that sends events reads them
// with this list, so a new event field is added here and in gameOut().
const GAME_COLUMNS = `g.id, g.name, g.major, g.tour, g.social, g.created_by, g.course, g.course_id, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, g.tee_time, g.format,
  g.price_game_cents, g.price_cart_cents, g.notes, g.status, g.max_players, g.max_carts, g.round_closed_at, g.tee, g.match_play, g.allowance, g.final, g.knockout_id, g.divisions, g.start_type, g.start_hole_a, g.start_hole_b, g.group_starts, g.tie_break, g.back_format, g.hole_basis,
  EXISTS (SELECT 1 FROM tour_games x JOIN tour_matches m ON m.game_id = x.id WHERE x.event_id = g.id) AS drawn,
  (SELECT x.shown FROM tour_games x WHERE x.event_id = g.id) AS draw_shown, ${DRAW_TIMES},
  (SELECT x.tour_id FROM tour_games x WHERE x.event_id = g.id) AS tour_id, (SELECT x.id FROM tour_games x WHERE x.event_id = g.id) AS tour_game_id,
  (SELECT t.name FROM tour_games x JOIN tours t ON t.id = x.tour_id WHERE x.event_id = g.id) AS tour_name,
  (SELECT c.si FROM courses c WHERE c.id = g.course_id) AS course_si,
  (SELECT k.name FROM knockouts k WHERE k.id = g.knockout_id) AS knockout_name,
  (SELECT to_char(MAX(p.play_date), 'YYYY-MM-DD') FROM games p WHERE p.play_date < g.play_date AND p.status <> 'cancelled' AND NOT p.tour AND NOT p.social) AS prev_play_date`;
const gameColumns = () => db().sql.raw(GAME_COLUMNS);
async function gameById(id) {
  const rows = await db().sql`SELECT ${gameColumns()} FROM games g WHERE g.id = ${id}`;
  return rows[0] || fail(404, "That game doesn’t exist. It may have been deleted.");
}
// Social games (migration 0054, December 2026, the owner asked): a game any member sets up in the phone app for some
// friends. It gives no points and counts for no competition, and isn't one of the club's events. The member who set it
// up runs it as an organiser would (forGame(): the routes that change a game then let them), and only its players, that
// member, organisers and the admin can see it (seeGame()).
const MAX_SOCIAL_OPEN = 10; // social games one member can have still to play
const forGame = (me, g) => (me && g.social && me.role === "member" && g.created_by === me.id ? { ...me, role: "organiser" } : me);
async function seeGame(me, g) {
  if (!g.social || me.role !== "member" || g.created_by === me.id) return;
  const b = await db().sql`SELECT 1 FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id} AND answer = 'yes'`;
  if (!b.length) fail(404, "That game doesn’t exist. It may have been deleted.");
}
// What a social game can't have: points, prices, a number of players or carts, divisions, the final game or a knockout
// (and no challenges: socialBody() leaves them out). Anything else is as the form says.
const socialBody = (b) => ({ ...b, major: false, tour: false, final: false, knockoutId: null, divisions: [], priceGame: 0, priceCart: 0,
  maxPlayers: null, maxCarts: null, challenges: undefined });
// The course a game is played on, from the form: courseId picks one from the list. Left out, a game keeps its course,
// and a new game is matched to a course by its name (Wainui when none is given). An empty courseId means no course
// from the list: the name is kept as typed, and the scoring app keeps each phone's own card.
async function gameCourse(body, f, cur) {
  if (body.courseId !== undefined && body.courseId !== null && body.courseId !== "") {
    const id = Number(body.courseId);
    if (!Number.isInteger(id) || id < 1) fail(400, "Choose a course from the list.");
    const c = (await db().sql`SELECT id, name FROM courses WHERE id = ${id}`)[0];
    if (!c) fail(400, "Choose a course from the list. That one may have been deleted.");
    return { courseId: c.id, course: c.name };
  }
  if (body.courseId === null || body.courseId === "") return { courseId: null, course: f.course };
  if (cur && body.course === undefined) return { courseId: cur.course_id, course: cur.course };
  const c = (await db().sql`SELECT id, name FROM courses WHERE LOWER(name) = LOWER(${f.course})`)[0];
  return c ? { courseId: c.id, course: c.name } : { courseId: null, course: f.course };
}
// The tees a game's players can use: its course's, or Wainui's usual tees for a game without a course from the list
async function teesFor(g) {
  if (!g.course_id) return { ids: TEES, usual: "", course: null };
  const c = (await db().sql`SELECT * FROM courses WHERE id = ${g.course_id}`)[0];
  return c ? { ids: c.tees.map((t) => t.id), usual: c.usual_tee, course: c } : { ids: TEES, usual: "", course: null };
}
function vGameTee(v, ids) { v = str(v, 24, "Tee"); if (v && !ids.includes(v)) fail(400, "Choose a tee from the list."); return v; }
// The tee an event plays from: one of its course's tees, or empty for the course's usual tee. Left out, an event
// keeps its tee, unless its course changes (another course has other tees).
async function eventTee(body, courseId, cur) {
  if (body.tee === undefined) return cur && cur.course_id === courseId ? cur.tee : "";
  return vGameTee(body.tee, (await teesFor({ course_id: courseId })).ids);
}
// What a player owes: the game price, plus the cart price with a cart
const owesFor = (g, cart) => g.price_game_cents + (cart ? g.price_cart_cents : 0);
// A player's place in their group (migration 0044): 1, 2, 3 … within their match and team; null when not in a group
const groupPosOf = (r) => (r.team && r.match_no ? r.group_pos ?? null : null);
// Players of a game in their groups' order: by match, Blue then Red, then their place in the group; players not in a group
// keep the order they came in (members by name, then guests by name)
function inGroupOrder(list) {
  const at = new Map(list.map((p, i) => [p, i]));
  const k = (p) => (p.team && p.matchNo ? [p.matchNo, p.team === "blue" ? 0 : 1, p.groupPos ?? 1e6] : [1e6, 0, 0]);
  return list.slice().sort((a, b) => { const x = k(a), y = k(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || at.get(a) - at.get(b); });
}
// The next place at the end of a group's team
const nextGroupPos = async (gameId, team, matchNo) => (await db().sql`SELECT COALESCE(MAX(p), 0) + 1 AS n FROM (
    SELECT group_pos AS p FROM bookings WHERE game_id = ${gameId} AND answer = 'yes' AND team = ${team} AND match_no = ${matchNo}
    UNION ALL SELECT group_pos FROM guests WHERE game_id = ${gameId} AND team = ${team} AND match_no = ${matchNo}) t`)[0].n;
// A player's place after a change of team or match: kept while they stay where they are, else the end of their new team
async function placePos(gameId, cur, place) {
  if (!place.team) return null;
  const same = cur && cur.team === place.team && cur.match_no === place.matchNo && cur.group_pos;
  return same ? cur.group_pos : await nextGroupPos(gameId, place.team, place.matchNo);
}
const guestsOf = (gameId) => db().sql`SELECT * FROM guests WHERE game_id = ${gameId} ORDER BY LOWER(name), id`;
async function guestById(gameId, guestId) {
  const rows = await db().sql`SELECT * FROM guests WHERE id = ${guestId} AND game_id = ${gameId}`;
  return rows[0] || fail(404, "That guest isn’t in this game. They may have been removed.");
}
function guestOut(x, g) {
  return {
    id: x.id, name: x.name, handicapIndex: x.handicap_index, tee: x.tee, cart: x.cart, paid: x.paid,
    team: x.team, matchNo: x.match_no, groupPos: groupPosOf(x), owesCents: owesFor(g, x.cart), points: x.points,
    roundClosed: !!x.round_closed_at, sentPoints: x.card_points ?? null
  };
}
// The club champs points table for a year: its own, or else the latest earlier year's (see migration 0007).
// regular and major are the points for place 1, 2, 3 and so on, in hundredths.
async function pointsTableFor(year) {
  const rows = await db().sql`SELECT year, place, regular, major FROM points_table
    WHERE year = (SELECT MAX(year) FROM points_table WHERE year <= ${+year}) ORDER BY place`;
  return { fromYear: rows.length ? rows[0].year : null, regular: rows.map((r) => r.regular), major: rows.map((r) => r.major) };
}
// The points a place in a game earns, in hundredths: none for a place after the end of the table
const pointsForPlace = (table, major, place) => (place ? (major ? table.major : table.regular)[place - 1] || 0 : 0);

// Spots in a game: members who said Yes plus guests, against its number of players (no limit when that's empty)
const spotsOf = (g, taken) => ({ max: g.max_players, taken, left: g.max_players === null ? null : Math.max(0, g.max_players - taken) });
// Carts in a game: members playing with a cart plus guests with one, against its number of carts (no limit when empty)
// An event's carts (migration 0029): max carts, and their seats (CART_SEATS each, December 2026, the owner's rule);
// taken and left are seats, a booking or guest with a cart taking one
const cartsOf = (g, taken) => {
  const max = g.max_carts ?? null, seats = max === null ? null : max * CART_SEATS;
  return { max, seats, taken, left: seats === null ? null : Math.max(0, seats - taken) };
};
// Waiting bookings ({ member_id, waiting_since }) in order: first to ask, first in
const waitingOrder = (list) => list.slice().sort((a, b) => new Date(a.waiting_since) - new Date(b.waiting_since) || a.member_id - b.member_id);

// Places by a value, best first, sharing a place when level (two on 38 are both 1st, the next is 3rd)
function placeByPoints(list, value) {
  for (const r of list) r.place = 1 + list.filter((x) => value(x) > value(r)).length;
  return list;
}
// How players level on Stableford points are split (migration 0049, December 2026, the owner asked): the methods the
// admin chose (Admin › Tie-breaks, app_settings.tie_break), used one after another, each only for the players the ones
// before it left level. Each of these gives a player a list of numbers, compared from the first on, the higher the
// better; null when it can't be used for them. The club page (tieGroups()) and the scoring app (tieKeys(), tieGroups())
// do the same: keep them in step.
//   countback  the points on the last 9 holes, the last 6 and the last 3, then hole by hole back from the 18th
//   countback4 as it was until December 2026 (the last 9, 6, 3 and the last hole): only events closed before then
//   si         the points on stroke index 1, then on the hardest 3, 6 and 9 holes (a course from the list)
//   handicap   the lower Handicap Index; not in a shared-ball game, where partners have the same points
// And two more, always last: playoff (players level in 1st play on, and an organiser gives the positions) and split
// (players who share a place split its points; without it each gets them in full).
const TIE_METHODS = ["countback", "si", "handicap", "playoff", "split"];
const SI_HOLES = [1, 3, 6, 9];
const sumOf = (list) => list.reduce((t, x) => t + x, 0);
function tieKeys(r, si) {
  // A card counts only when it adds up to the player's points (an organiser may have changed them)
  const h = r.hole_points, card = Array.isArray(h) && h.length === 18 && h.every(Number.isInteger) && sumOf(h) === r.points ? h : null;
  const last = card ? [9, 6, 3].map((n) => sumOf(card.slice(18 - n))) : null;
  const idx = indexNum(r.index ?? r.play_index ?? r.handicap_index);
  return {
    countback: card ? [...last, ...card.slice().reverse()] : null,
    countback4: card ? [...last, card[17]] : null,
    si: card && Array.isArray(si) && si.length === 18 ? SI_HOLES.map((n) => sumOf(card.filter((_, i) => si[i] <= n))) : null,
    handicap: idx === null ? null : [-idx]
  };
}
// Players level on points, in groups from the best: a group of more than one is still level after every method. A method
// is skipped for a group when it can't be used for everyone in it, so places always add up.
function tieGroups(list, methods) {
  if (list.length < 2 || !methods.length) return [list];
  const [m, ...rest] = methods;
  if (list.some((r) => !r.tie[m])) return tieGroups(list, rest);
  const cmp = (a, b) => { const x = a.tie[m], y = b.tie[m], i = x.findIndex((v, k) => v !== y[k]); return i < 0 ? 0 : y[i] - x[i]; };
  const groups = [];
  for (const r of list.slice().sort(cmp)) { const g = groups[groups.length - 1]; if (g && cmp(g[0], r) === 0) g.push(r); else groups.push([r]); }
  return groups.flatMap((g) => tieGroups(g, rest));
}
const tieSetting = async () => (await db().sql`SELECT tie_break FROM app_settings WHERE id = 1`)[0].tie_break;
// The methods an event uses: the ones it was closed with (games.tie_break), else the admin's now (setting)
function tiesOf(g, setting) {
  const own = g.tie_break, all = own ? own.methods : setting, shared = FORMAT_ALLOW[g.format] === undefined;
  const methods = all.filter((m) => m !== "playoff" && m !== "split" && !(shared && m === "handicap"));
  // In a shared-ball game partners always share their place, so its points aren't split
  return { methods, si: (own ? own.si : g.course_si) || null, playoff: all.includes("playoff"), split: all.includes("split") && !shared };
}
const TIE_TEXT = {
  countback: "a countback (the most points on the last 9 holes, then the last 6 and the last 3, then hole by hole back from the 18th)",
  countback4: "a countback (the most points on the last 9 holes, then the last 6, the last 3 and the last hole)",
  si: "the hardest holes (the most points on stroke index 1, then on the hardest 3, 6 and 9 holes)",
  handicap: "the lower Handicap Index"
};
// What the pages say about it
function tieText(t) {
  const still = t.methods.length ? "Players still level" : "Players level on points";
  return (t.methods.length ? `Players level on points are split by ${t.methods.map((m) => TIE_TEXT[m]).join(", then by ")}. ` : "") +
    (t.playoff ? `${still} in 1st place play a sudden-death playoff, and an organiser gives the positions. ` : "") +
    (t.playoff ? `Anyone else still level shares the place${t.split ? " and splits its points" : ""}.` : `${still} share the place${t.split ? " and split its points" : ""}.`);
}
const tieOut = (t) => ({ methods: t.methods, playoff: t.playoff, split: t.split, text: tieText(t) });
// The points for a place n members share, in hundredths: in full, or split (the average of the places they take up)
function pointsShared(table, major, place, n, split) {
  if (!split || !place || n < 2) return pointsForPlace(table, major, place);
  let t = 0;
  for (let i = 0; i < n; i++) t += pointsForPlace(table, major, place + i);
  return Math.round(t / n);
}
// Places in one game. Once the round is closed, an organiser gives each member who played the position they finished
// in (given(r), from bookings.place_override); players who tie can share one. Until any position is given, members
// are placed by Stableford points, best first; members on the same points are split by the event's tie-break methods
// (ties, from tiesOf()), and share the higher place when those can't split them.
// Once some positions are given, a member without one has no place until they get one. Only members are placed:
// guests can have points but don't win or appear on the leaderboard. byPoints is the place by points (and tie-breaks)
// alone, tieBroken says a tie-break decided it, playoff says they're level in 1st and play on for it, and placeSet says
// an organiser gave the place.
function placeInGame(list, given, ties) {
  const hasPts = (r) => r.points !== null && r.points !== undefined;
  const scored = list.filter((r) => !r.guest && hasPts(r));
  for (const r of list) {
    r.byPoints = null; r.tieBroken = false; r.playoff = false;
    r.placeSet = !r.guest && Number.isInteger(given(r));
  }
  for (const r of scored) r.tie = tieKeys(r, ties.si);
  const anyGiven = list.some((r) => r.placeSet);
  let place = 1;
  for (const pts of [...new Set(scored.map((r) => r.points))].sort((a, b) => b - a)) {
    const groups = tieGroups(scored.filter((r) => r.points === pts), ties.methods);
    for (const g of groups) {
      for (const r of g) { r.byPoints = place; r.tieBroken = groups.length > 1; r.playoff = ties.playoff && place === 1 && g.length > 1 && !anyGiven; }
      place += g.length;
    }
  }
  for (const r of list) { delete r.tie; r.place = r.placeSet ? given(r) : anyGiven ? null : r.byPoints; }
  return list;
}
// The winners of a game (the members in 1st place, by name), with their points when they all have the same
function winnersOf(list) {
  const top = list.filter((r) => r.place === 1);
  return {
    winners: top.map((r) => r.name).sort((a, b) => a.localeCompare(b)),
    winningPoints: top.length && top.every((r) => r.points === top[0].points) ? top[0].points : null
  };
}
// The year asked for (?year=2026), else this year, with its first and last days
function yearRange(url, today) {
  const year = vYear(url.searchParams.get("year") || today.slice(0, 4));
  return { year: +year, from: `${year}-01-01`, to: `${year}-12-31` };
}
// Results in order: members by place (anyone not placed after them), then guests by points
const byResult = (a, b) => (a.guest - b.guest) || ((a.place ?? 1e9) - (b.place ?? 1e9)) || ((b.points ?? -1) - (a.points ?? -1)) || a.name.localeCompare(b.name);

// Upcoming games and those from the last 90 days; or, with ?year=2026, every game in that year (the year calendar).
// Social games only with ?social=1 (the phone app), and only those you're playing in or set up.
route("GET", "/games", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const year = url.searchParams.get("year"), social = url.searchParams.get("social") === "1";
  let from = addDays(today, -90), to = "9999-12-31";
  if (year !== null) { vYear(year); from = `${year}-01-01`; to = `${year}-12-31`; }
  const rows = await db().sql`
    SELECT ${gameColumns()},
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes') AS yes_count,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'wait') AS wait_count,
      (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id) AS guest_count,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes' AND b.cart)
        + (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id AND x.cart) AS cart_count,
      mine.answer AS my_answer, mine.cart AS my_cart, mine.paid AS my_paid, mine.round_closed_at AS my_round_closed,
      (SELECT COALESCE(SUM(i.amount_cents), 0)::int FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
        WHERE i.game_id = g.id AND i.kind = 'game' AND i.guest_id IS NULL AND r.member_id = ${me.id} AND r.status = 'confirmed') AS my_paid_cents
    FROM games g LEFT JOIN bookings mine ON mine.game_id = g.id AND mine.member_id = ${me.id}
    WHERE g.play_date >= ${from}::date AND g.play_date <= ${to}::date
      AND (NOT g.social OR (${social} AND (g.created_by = ${me.id} OR mine.answer = 'yes')))
    ORDER BY g.play_date, g.tee_time, g.id`;
  const scoring = await scoringOf(rows);
  const scoringOfGame = (id) => scoring.get(id) || null;
  return json({
    today,
    games: rows.map((g) => ({
      ...gameOut(g), yesCount: g.yes_count, guestCount: g.guest_count, cartCount: g.cart_count, waitCount: g.wait_count, scoring: scoringOfGame(g.id),
      // Paid: the organiser's tick, or confirmed payments that cover what you owe
      mine: g.my_answer ? { answer: g.my_answer, cart: g.my_cart, paid: g.my_paid || (g.my_answer === "yes" && coveredBy({ totalCents: owesFor(g, g.my_cart), paidCents: g.my_paid_cents })),
        roundClosed: !!g.my_round_closed } : null
    }))
  });
});

// One event a year is the final game: another one that isn't cancelled is refused, and the organiser unticks it first
async function checkOneFinal(f, id) {
  if (!f.final) return;
  const year = String(f.playDate).slice(0, 4);
  const other = await finalGameOf(year, id || 0);
  if (other) fail(400, `${other.name || "The event on " + other.playDate} is already the final game of ${year}. Untick it there first.`);
}
// An event can be part of a match play knockout: one that exists, in the event's year
async function checkKnockout(f) {
  if (f.knockoutId === null) return;
  const k = (await db().sql`SELECT id, year FROM knockouts WHERE id = ${f.knockoutId}`)[0];
  if (!k) fail(400, "That match play knockout doesn’t exist. It may have been deleted.");
  if (String(k.year) !== String(f.playDate).slice(0, 4)) fail(400, `That match play knockout is for ${k.year}, and this event is in ${String(f.playDate).slice(0, 4)}. Choose one of this year’s knockouts.`);
}
route("POST", "/games", async ({ me, body }) => {
  // A social game: any member (they're its first player); every other event: organisers
  const social = body.social === true;
  need(me, social ? "member" : "organiser");
  if (social) {
    if (!(await db().sql`SELECT social_games FROM app_settings WHERE id = 1`)[0].social_games) fail(400, "Social games are turned off at the moment. Ask the club’s admin.");
    body = socialBody(body);
    const open = (await db().sql`SELECT COUNT(*)::int AS n FROM games WHERE social AND created_by = ${me.id} AND play_date >= ${nzToday()}::date AND round_closed_at IS NULL`)[0].n;
    if (open >= MAX_SOCIAL_OPEN) fail(400, `You have ${MAX_SOCIAL_OPEN} social games still to play. Play or delete one first.`);
  }
  const f = gameFields(body, null);
  await checkOneFinal(f, null);
  await checkKnockout(f);
  const c = await gameCourse(body, f, null);
  const tee = await eventTee(body, c.courseId, null);
  // The event and its challenges, in one statement
  const ch = JSON.stringify(await challengeRows(null, (await eventChallenges(body, null)) || []));
  const link = await tourLink(body, f, c, null);
  const rows = await db().sql`WITH x AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(link.rows)}::jsonb) AS x(id int, game_id int, tour_id int, position int, course_id int, course text, play_date date, tee_time text, address text, maps_url text)),
    ${db().sql.raw(TOUR_COURSE_CTES)}, g AS (INSERT INTO games (hole_basis, back_format, name, major, tour, social, course, course_id, play_date, tee_time, format, price_game_cents, price_cart_cents, notes, max_players, max_carts, tee, match_play, allowance, final, knockout_id, divisions, start_type, start_hole_a, start_hole_b, created_by)
    VALUES (${f.basis}, ${f.backFormat}, ${f.name}, ${f.major}, ${f.tour}, ${social}, ${c.course}, ${c.courseId}, ${f.playDate}, ${f.teeTime}, ${f.format}, ${f.priceGame}, ${f.priceCart}, ${f.notes}, ${f.maxPlayers}, ${f.maxCarts}, ${tee}, ${f.matchPlay}, ${f.allowance}, ${f.final}, ${f.knockoutId}, ${JSON.stringify(f.divisions)}::jsonb, ${f.startType}, ${f.startHoleA}, ${f.startHoleB}, ${me.id}) RETURNING id),
    ch AS (INSERT INTO game_challenges (game_id, challenge_id, seq, hole) SELECT g.id, x.challenge_id, x.seq, x.hole FROM g, jsonb_to_recordset(${ch}::jsonb) AS x(id int, challenge_id int, seq int, hole int)),
    ${db().sql.raw(TOUR_GAME_CTES)}, ${db().sql.raw(tourEventBookings(me))},
    -- A social game's first player is the member who set it up
    me AS (INSERT INTO bookings (game_id, member_id, answer, yes_since, updated_by) SELECT g.id, ${me.id}, 'yes', NOW(), ${me.id} FROM g WHERE ${social})
    SELECT id FROM g`;
  if (link.rows.length) await overflowToWaiting({ id: rows[0].id, max_players: f.maxPlayers });
  return json({ game: gameOut(await gameById(rows[0].id)) });
});

// Everyone signed in sees the game, their own booking and who's playing, with their match and team
// (names only). Organisers also see every member's answer, the guests, handicaps, tees and money.
route("GET", "/games/:id", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  await seeGame(me, g);
  const hidden = drawHidden(me, g), placeOf = (r) => (hidden ? { team: "", matchNo: 0, groupPos: null } : { team: r.team, matchNo: r.match_no, groupPos: groupPosOf(r) });
  const runs = forGame(me, g); // organisers, and a social game's member who set it up
  // Everything the event page needs that doesn't depend on another read, asked for together (from the code review: one
  // after another, they took a while)
  const [rows, guests, parts, bank, setting, rivals, scoring, challenges, tees] = await Promise.all([
    db().sql`SELECT m.id, m.name, m.status, m.handicap_index, b.answer, b.cart, b.paid, b.team, b.match_no, b.group_pos, b.tee, b.points, b.waiting_since,
        b.round_closed_at, b.card_points, b.club_points, b.place_override, b.hole_points, b.play_index
      FROM members m LEFT JOIN bookings b ON b.member_id = m.id AND b.game_id = ${g.id}
      WHERE m.status <> 'removed' OR b.member_id IS NOT NULL
      ORDER BY LOWER(m.name), m.id`,
    guestsOf(g.id), receiptPartsFor("game", g.id), payTo(), tieSetting(), knockoutRivals(g), scoringOf([g]), challengesOf(g, me),
    g.course_id ? teesFor(g) : null]);
  const ties = tiesOf(g, setting);
  const owes = (r) => (r.answer === "yes" ? owesFor(g, r.cart) : 0);
  const mine = rows.find((r) => r.id === me.id);
  // Payments (Money in, migration 0032): each player's account for this event. Paid is the organiser's tick, or confirmed
  // payments that cover what they owe.
  const acct = (r) => accountOf(owes(r), parts.filter((x) => x.member_id === r.id && !x.guest_id));
  const gAcct = (x) => accountOf(owesFor(g, x.cart), parts.filter((p) => p.guest_id === x.id));
  const isPaid = (tick, a) => !!tick || coveredBy(a);
  const yes = rows.filter((r) => r.answer === "yes");
  // The waiting list, in order: first to ask, first in
  const waiting = waitingOrder(rows.filter((r) => r.answer === "wait").map((r) => ({ ...r, member_id: r.id })));
  const waitPlace = (r) => (r.answer === "wait" ? waiting.findIndex((w) => w.id === r.id) + 1 : null);
  // Knockout matches to play in this event: each player's opponent
  const rival = (r) => (rivals.has(r.id) ? rows.find((x) => x.id === rivals.get(r.id)).name : "");
  const out = {
    today: nzToday(),
    game: gameWithStarts(g),
    // Whether you can change the game (Edit game in the phone app), and who set up a social game
    canManage: runs.role !== "member",
    socialBy: g.social ? { name: (rows.find((r) => r.id === g.created_by) || { name: "A member" }).name, me: g.created_by === me.id } : null,
    // The round in play, when its scoring has started (as /games gives it), else null
    scoring: scoring.get(g.id) || null,
    mine: mine && mine.answer
      ? { answer: mine.answer, cart: mine.cart, paid: isPaid(mine.paid, acct(mine)), owesCents: owes(mine), team: placeOf(mine).team, matchNo: placeOf(mine).matchNo, waitingPlace: waitPlace(mine),
          roundClosed: !!mine.round_closed_at, sentPoints: mine.card_points ?? null }
      : null,
    spots: spotsOf(g, yes.length + guests.length),
    // Your payments for this event (when you said Yes, or have paid), and where to pay
    myPayments: mine && (mine.answer === "yes" || parts.some((x) => x.member_id === me.id && !x.guest_id)) ? acct(mine) : null,
    payTo: bank,
    carts: cartsOf(g, yes.filter((r) => r.cart).length + guests.filter((x) => x.cart).length),
    waiting: waiting.map((r) => ({ name: r.name, me: r.id === me.id })),
    // Everyone playing, in their groups' order (the order the organiser put them in)
    going: inGroupOrder([
      ...yes.map((r) => ({ key: "m" + r.id, name: r.name, cart: r.cart, guest: false, ...placeOf(r), knockout: rival(r), me: r.id === me.id })),
      ...guests.map((x) => ({ key: "g" + x.id, name: x.name, cart: x.cart, guest: true, ...placeOf(x), knockout: "", me: false }))
    ]),
    // How players level on points are split in this event ({ methods, playoff, split, text })
    tieBreak: tieOut(ties),
    // The results, entered after the round is closed: members in the position an organiser gave them (else by their
    // final Stableford points and the tie-breaks), then guests with their points
    // and, when the event has divisions, each member's division and their place in it
    // and each player's Playing Handicap (playingHcp)
    results: []
  };
  // For organisers: rounds a phone closed whose Stableford points the club works out differently from the card
  // (migration 0057), to check: [{ name, guest, phone, club }]
  if (runs.role !== "member") {
    out.pointsCheck = [...yes.map((r) => ({ ...r, guest: false })), ...guests.map((x) => ({ ...x, guest: true }))]
      .filter((r) => r.round_closed_at && r.card_points !== null && r.club_points !== null && r.club_points !== r.card_points)
      .map((r) => ({ name: r.name, guest: r.guest, phone: r.card_points, club: r.club_points }));
  }
  const res = [
    ...yes.filter((r) => r.points !== null || r.place_override !== null).map((r) => ({ key: "m" + r.id, name: r.name, points: r.points, guest: false, me: r.id === me.id,
      given: r.place_override, hole_points: r.hole_points, index: r.play_index ?? r.handicap_index, tee: r.tee, mid: r.id })),
    ...guests.filter((x) => x.points !== null).map((x) => ({ key: "g" + x.id, name: x.name, points: x.points, guest: true, me: false, given: null, index: x.handicap_index, tee: x.tee, mid: null }))
  ];
  if (res.length) {
    // The playing handicap each card was scored off: once the round is closed for everyone, from its saved cards (so a
    // course edited later doesn't change it); for anyone without a card there, and before then, worked out now
    const saved = g.round_closed_at ? (await savedCards([g])).get(g.id) : null;
    const phOf = new Map(saved ? saved.players.map((p) => [p.key, p.hcp]) : []);
    const ps = res.some((r) => !phOf.has(r.key)) ? await playingSetup(g, tees) : null;
    // A guest has no division (eventDivision() reads members' indexes only)
    out.results = placeInDivisions(placeInGame(res, (r) => r.given, ties), g, (r) => (r.guest ? null : r.index)).sort(byResult)
      .map(({ given, hole_points, index, tee, mid, ...r }) => ({ ...r, playingHcp: phOf.has(r.key) ? phOf.get(r.key) : playingOf(ps, g, { index, tee, memberId: mid }).hcp }));
  }
  // The course, for the tees in the line-up
  if (tees) {
    const t = tees;
    if (t.course) out.course = { id: t.course.id, name: t.course.name, tees: t.course.tees.map((x) => ({ id: x.id, name: x.name })), usualTee: t.course.usual_tee };
  }
  // The event's challenges and their winners (migration 0039)
  out.challenges = challenges;
  // What each member's place earns towards the club champs (none for golf tour games, cancelled games or guests), with
  // their challenge wins' points added (challengePoints)
  if (out.results.length) {
    const table = g.tour || g.social || g.status === "cancelled" ? null : await pointsTableFor(g.play_date.slice(0, 4));
    const won = await challengeWins([g.id]);
    const members = out.results.filter((r) => !r.guest);
    const sharing = (k, r) => members.filter((x) => x[k] === r[k] && (k === "place" || x.division === r.division)).length;
    for (const r of out.results) {
      const extra = r.guest ? 0 : won.get(g.id + ":" + r.key.slice(1)) || 0;
      r.challengePoints = table && r.place && extra ? extra / 100 : 0;
      r.champs = table && r.place ? (pointsShared(table, g.major, r.place, sharing("place", r), ties.split) + extra) / 100 : null;
      r.divisionChamps = table && r.divisionPlace ? (pointsShared(table, g.major, r.divisionPlace, sharing("divisionPlace", r), ties.split) + extra) / 100 : null;
    }
  }
  // The Pink Scooter: the full member who finished last, once the round is closed for everyone (not a golf tour event)
  out.pinkShooter = [];
  if (g.round_closed_at && !g.tour && !g.social && g.status !== "cancelled") {
    const placed = out.results.filter((r) => !r.guest && r.place);
    const full = placed.length ? new Set((await db().sql`SELECT id FROM members WHERE membership = 'full' AND id = ANY(${placed.map((r) => +r.key.slice(1))}::int[])`).map((m) => "m" + m.id)) : new Set();
    out.pinkShooter = pinkShooters(placed.map((r) => ({ ...r, membership: full.has(r.key) ? "full" : "" }))).map((r) => r.name);
  }
  // Call Outs (migration 0052): the call outs played at this event and who won each, once the round is closed for everyone
  out.callOuts = g.round_closed_at && g.status !== "cancelled" && !g.social ? await eventCallouts(g.id, me) : [];
  // Knockout players who said No to this event: their match can't be played in it
  const ko = await knockoutAway(g, rows);
  if (ko) out.knockoutAway = ko.away;
  if (runs.role !== "member") {
    if (ko) out.knockoutBusy = ko.busy;
    out.bookings = rows.map((r) => ({
      memberId: r.id, name: r.name, memberStatus: r.status, answer: r.answer || null, cart: !!r.cart, paid: isPaid(r.paid, acct(r)), paidTick: !!r.paid, owesCents: owes(r),
      paidCents: acct(r).paidCents, checkingCents: acct(r).checkingCents,
      team: r.team || "", matchNo: r.match_no || 0, groupPos: groupPosOf(r), tee: r.tee || "", handicapIndex: r.handicap_index,
      points: r.points, waitingPlace: waitPlace(r), knockout: r.answer === "yes" ? rival(r) : "",
      roundClosed: !!r.round_closed_at, sentPoints: r.card_points ?? null, position: r.place_override ?? null,
      // The tie-break numbers of the card the phone sent (tieKeys()), for positions from the points on the results form
      tie: tieKeys({ hole_points: r.hole_points, points: r.card_points, index: r.play_index ?? r.handicap_index }, ties.si)
    }));
    out.guests = guests.map((x) => { const a = gAcct(x); return { ...guestOut(x, g), paid: isPaid(x.paid, a), paidTick: !!x.paid, paidCents: a.paidCents, checkingCents: a.checkingCents }; });
    // Every payment for this event, with who paid, for organisers to confirm or delete
    out.payments = { toCheck: parts.filter((x) => x.status !== "confirmed").length,
      list: parts.map((x) => ({ ...partOut(x), name: x.payer_name, memberId: x.member_id, guestId: x.guest_id })).reverse() };
    const playing = [...yes, ...guests];
    // Collected: the whole amount for someone paid (by the tick or in full), else their confirmed payments so far
    const got = (owed, tick, a) => (isPaid(tick, a) ? owed : Math.min(owed, a.paidCents));
    out.totals = {
      yes: yes.length, guests: guests.length, waiting: waiting.length, no: rows.filter((r) => r.answer === "no").length, noAnswer: rows.filter((r) => !r.answer).length,
      carts: playing.filter((r) => r.cart).length,
      owedCents: playing.reduce((s, r) => s + owesFor(g, r.cart), 0),
      paidCents: yes.reduce((s, r) => s + got(owesFor(g, r.cart), r.paid, acct(r)), 0) + guests.reduce((s, x) => s + got(owesFor(g, x.cart), x.paid, gAcct(x)), 0)
    };
  }
  return json(out);
});

// The line-up with handicaps and tees, for the scoring app: everyone playing, placed or not.
// Organisers can see it, and so can members playing in the game, because the scoring needs everyone's handicap.
// ?watch=1 (December 2026, the owner asked): the scoring app's watch mode, a round in play's Match Play and Board, read
// only, for everyone signed in; without it a member not playing is still told to say they're playing first.
route("GET", "/games/:id/lineup", async ({ me, url }, id) => {
  need(me);
  const g = await gameById(+id);
  const rows = await db().sql`SELECT m.id, m.name, m.handicap_index, b.team, b.match_no, b.group_pos, b.tee, b.cart, b.round_closed_at
    FROM bookings b JOIN members m ON m.id = b.member_id
    WHERE b.game_id = ${g.id} AND b.answer = 'yes' ORDER BY LOWER(m.name), m.id`;
  const watch = url.searchParams.get("watch") === "1";
  await seeGame(me, g);
  if (g.back_format) fail(400, "This event has two formats, front 9 and back 9, and the scoring app can’t score that yet. Keep its scores on a card.");
  me = forGame(me, g);
  if (me.role === "member" && !watch && !rows.some((r) => r.id === me.id)) fail(403, "The line-up is for the players in this game. Say you’re playing first.");
  if (drawHidden(me, g)) fail(400, `The draw for this game isn’t out yet. You can start your round once an organiser shows it, or on the day.`);
  const guests = await guestsOf(g.id);
  // Each player's tee: the one set for them in this game, else the event's tee, else the course's usual tee
  const t = await teesFor(g);
  const teeOf = (...ts) => ts.find((x) => x && t.ids.includes(x)) || t.usual;
  // In the final game of the year, members ranked on the leaderboard before it get extra strokes (adjust)
  const adjust = g.final ? await adjustmentsBefore(+g.play_date.slice(0, 4), g.play_date) : new Map();
  // A knockout match to play in this event: the opponent's key ("m12"), for the scoring app's singles
  const rivals = await knockoutRivals(g);
  const ko = g.knockout_id ? (await db().sql`SELECT app_results FROM knockouts WHERE id = ${g.knockout_id}`)[0] : null;
  return json({
    game: gameWithStarts(g),
    course: t.course ? courseOut(t.course) : null,
    // The scoring app sends knockout results (POST /games/:id/knockout-result) when the knockout takes them from it
    knockoutResults: !!(ko && ko.app_results),
    // How players level on points are split, for the scoring app's leaderboard
    tieBreak: tieOut(tiesOf(g, await tieSetting())),
    // The event's challenges and who's winning each (the Scores screen shows them on their hole)
    challenges: await challengesOf(g, me),
    // Who is asking: in the scoring app organisers change everything, and members enter scores in their own group
    you: { key: "m" + me.id, role: me.role },
    // In their groups' order: in each match Blue's first player plays Red's first in singles match play
    players: inGroupOrder([
      ...rows.map((r) => ({ key: "m" + r.id, name: r.name, handicapIndex: r.handicap_index, tee: teeOf(r.tee, g.tee), team: r.team, matchNo: r.match_no, groupPos: groupPosOf(r), guest: false, cart: !!r.cart,
        me: r.id === me.id, closed: !!r.round_closed_at, adjust: adjust.get(r.id) || 0, knockout: rivals.has(r.id) ? "m" + rivals.get(r.id) : "" })),
      ...guests.map((x) => ({ key: "g" + x.id, name: x.name, handicapIndex: x.handicap_index, tee: teeOf(x.tee, g.tee), team: x.team, matchNo: x.match_no, groupPos: groupPosOf(x), guest: true, cart: !!x.cart, me: false,
        closed: !!x.round_closed_at, adjust: 0, knockout: "" }))
    ])
  });
});

// The groups of an event on a tour come from the tour's draw (December 2026, the owner asked: a draw made on the tour wasn't
// there when the scoring started). Saving the draw puts them on the event (bookings: team, match and place), and while it
// has a draw they're only changed there (fromDraw()), except for guests, who aren't in the tour's draw. Members don't see
// the groups until an organiser shows the draw, or the day has come (drawHidden()).
const drawHidden = (me, g) => me.role === "member" && !!g.drawn && !g.draw_shown && !g.round_closed_at && g.play_date > nzToday();
function fromDraw(g) {
  if (g.drawn) fail(400, `The groups come from the draw on ${g.tour_name}. Change them there, on the tour’s Games and the draw.`);
}
// Puts the members playing in these events where their tour's draw has them (someone who said No and then Yes again
// goes back to their match), and takes anyone not in it out of the groups. Events without a draw are left alone.
const placeFromDraw = (ids) => db().sql`WITH e AS (SELECT tg.id AS tour_game_id, g.id AS game_id FROM tour_games tg JOIN games g ON g.id = tg.event_id
      WHERE g.id = ANY(${ids}::int[]) AND g.round_closed_at IS NULL AND EXISTS (SELECT 1 FROM tour_matches m WHERE m.game_id = tg.id)),
    x AS (SELECT b.game_id, b.member_id, COALESCE(p.team, '') AS team, COALESCE(m.match_no, 0) AS match_no, p.pos
      FROM bookings b JOIN e ON e.game_id = b.game_id LEFT JOIN tour_match_players p ON p.game_id = e.tour_game_id AND p.member_id = b.member_id
        LEFT JOIN tour_matches m ON m.id = p.match_id WHERE b.answer = 'yes')
  UPDATE bookings b SET team = x.team, match_no = x.match_no, group_pos = x.pos FROM x
  WHERE b.game_id = x.game_id AND b.member_id = x.member_id AND (b.team, b.match_no, b.group_pos) IS DISTINCT FROM (x.team, x.match_no, x.pos)`;
async function placeFromTour(tourId) {
  const rows = await db().sql`SELECT event_id FROM tour_games WHERE tour_id = ${tourId}`;
  if (rows.length) await placeFromDraw(rows.map((r) => r.event_id));
}

route("PATCH", "/games/:id", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  if (g.social) body = socialBody(body);
  const f = gameFields(body, g);
  await checkOneFinal(f, g.id);
  await checkKnockout(f);
  let status = g.status;
  if (body.status !== undefined) {
    if (!GAME_STATUSES.includes(body.status)) fail(400, "Choose open, closed or cancelled.");
    status = body.status;
  }
  const c = await gameCourse(body, f, g);
  const tee = await eventTee(body, c.courseId, g);
  const challenges = await eventChallenges(body, g.id);
  // Another way to start (or to or from the Singles match play format, whose matches go off in twos) clears the times and holes organisers chose for the groups, another first tee time the times, and
  // other starting holes in a two-tee start the holes: they're filled in again from the event
  let starts = g.group_starts || {};
  const only = (k) => { starts = Object.fromEntries(Object.entries(starts).filter(([, s]) => s[k]).map(([n, s]) => [n, { [k]: s[k] }])); };
  if (f.startType !== g.start_type || (f.format === "singles") !== (g.format === "singles")) starts = {};
  else {
    if (f.teeTime !== g.tee_time) only("hole");
    if (f.startType === "two" && (f.startHoleA !== g.start_hole_a || f.startHoleB !== g.start_hole_b)) only("time");
  }
  const link = await tourLink(body, f, c, g);
  await db().sql`WITH x AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(link.rows)}::jsonb) AS x(id int, game_id int, tour_id int, position int, course_id int, course text, play_date date, tee_time text, address text, maps_url text)),
    ${db().sql.raw(TOUR_COURSE_CTES)}, off AS (DELETE FROM tour_games WHERE id = ${link.off} RETURNING id),
    g AS (UPDATE games SET hole_basis = ${f.basis}, back_format = ${f.backFormat}, name = ${f.name}, major = ${f.major}, tour = ${f.tour}, course = ${c.course}, course_id = ${c.courseId}, play_date = ${f.playDate}, tee_time = ${f.teeTime}, format = ${f.format},
    price_game_cents = ${f.priceGame}, price_cart_cents = ${f.priceCart}, notes = ${f.notes}, max_players = ${f.maxPlayers}, max_carts = ${f.maxCarts}, tee = ${tee}, match_play = ${f.matchPlay}, allowance = ${f.allowance}, final = ${f.final}, knockout_id = ${f.knockoutId},
    divisions = ${JSON.stringify(f.divisions)}::jsonb, start_type = ${f.startType}, start_hole_a = ${f.startHoleA}, start_hole_b = ${f.startHoleB}, group_starts = ${JSON.stringify(starts)}::jsonb, status = ${status}, updated_at = NOW() WHERE id = ${g.id} RETURNING id),
    ${db().sql.raw(TOUR_GAME_CTES)}, ${db().sql.raw(tourEventBookings(me))}
    SELECT id FROM g`;
  // Another course has other tees: the players' tees for this game go back to their usual ones
  if (c.courseId !== g.course_id) {
    await db().sql`UPDATE bookings SET tee = '' WHERE game_id = ${g.id}`;
    await db().sql`UPDATE guests SET tee = '' WHERE game_id = ${g.id}`;
  }
  if (challenges) await saveChallenges(g.id, challenges);
  if (link.rows.length) await placeFromDraw([g.id]); // players the tour just added to it
  const now = await gameById(g.id);
  // A smaller number of players: those over it who said Yes last go onto the front of the waiting list (movedToWaiting)
  const moved = f.maxPlayers !== null && (f.maxPlayers !== g.max_players || link.rows.length) ? await overflowToWaiting(now) : [];
  return json({ game: gameOut(now), movedToWaiting: moved });
});

route("DELETE", "/games/:id", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  // Not while money in or out is recorded against it (from the code review: its payments lost their event and its costs
  // left the event reports): cancel it instead, or move or delete them on the Finance page first.
  const gone = await db().sql`DELETE FROM games WHERE id = ${g.id}
    AND NOT EXISTS (SELECT 1 FROM receipt_items WHERE game_id = ${g.id})
    AND NOT EXISTS (SELECT 1 FROM money_out WHERE game_id = ${g.id}) RETURNING id`;
  if (!gone.length) fail(409, "Payments or costs are recorded for this event, so it can’t be deleted. Cancel it instead, or delete them on the Finance page first.");
  return json({ ok: true });
});

// A member answers for themselves while bookings are open, from the day after the event before it (any time for a
// golf tour event). Paid stays as the organiser set it.
// Saying No takes them out of the line-up; changing a Yes (for example adding a cart) keeps their place.
// When the game is full (its number of players is reached), a Yes puts them on the waiting list instead
// (answer "wait"). Someone waiting who says Yes again gets in when a spot is free and nobody is ahead of them;
// otherwise they keep their place on the list. The answer says which: { answer: "yes" } or { answer: "wait", waitingPlace }.
// Once their own round is closed they can't stop playing, and once the round is closed for everyone nothing changes:
// an organiser can still change it for them.
route("PUT", "/games/:id/booking", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  if (g.social) fail(400, "This is a social game: the member who set it up adds and takes out its players.");
  if (g.status === "cancelled") fail(400, "This event has been cancelled.");
  // Once bookings are closed, a member can still say they're not playing (they come out of the groups, as with any No);
  // anything else, Yes or a cart, is for an organiser
  if (g.status !== "open" && body.answer !== "no") fail(400, "Bookings for this event are closed. You can still say you’re not playing; ask an organiser for anything else.");
  if (g.play_date < nzToday()) fail(400, "This event has already been played.");
  if (g.round_closed_at) fail(400, "The round has been closed, so answers can’t change now. Ask an organiser if yours needs to.");
  let answer = vAnswer(body.answer);
  const cur = (await db().sql`SELECT answer, cart, round_closed_at FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id}`)[0];
  // Bookings open the day after the event before it (bookingsOpenOn(); golf tour events any time). Before then members
  // can't answer at all, Yes or No (December 2026, the owner's rules); organisers can still put anyone in. Once open,
  // someone who said No can change their mind.
  const opens = bookingsOpenOn(g);
  if (opens && nzToday() < opens) {
    const day = new Date(opens + "T12:00:00Z").toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
    fail(400, `Bookings for this event open on ${day}, the day after the event before it. You can say whether you’re playing from then.`);
  }
  if (cur && cur.round_closed_at && answer !== "yes") fail(400, "Your round is closed, so you’re down as playing. Ask an organiser if that needs to change.");
  const waitingNow = async () => waitingOrder(await db().sql`SELECT member_id, waiting_since FROM bookings WHERE game_id = ${g.id} AND answer = 'wait'`);
  // A cart is kept while waiting, so they have it when they get in
  const cart = answer !== "no" && body.cart === true;
  // Once every cart seat is taken (two a cart), a member can't ask for one (someone who already has one keeps it);
  // organisers can still give anyone a cart (migration 0029). Two members asking for the last seat at the same moment
  // could both get it.
  if (cart && !(cur && cur.cart) && g.max_carts !== null) {
    const taken = (await db().sql`SELECT (SELECT COUNT(*)::int FROM bookings WHERE game_id = ${g.id} AND answer = 'yes' AND cart)
      + (SELECT COUNT(*)::int FROM guests WHERE game_id = ${g.id} AND cart) AS n`)[0].n;
    if (taken >= g.max_carts * CART_SEATS) fail(400, g.max_carts ? `All ${g.max_carts * CART_SEATS} cart seats for this event are taken (${g.max_carts} ${g.max_carts === 1 ? "cart" : "carts"}, two seats each). Ask an organiser if you need one.` : "There are no carts for this event. Ask an organiser if you need one.");
  }
  // In an event with a number of players, a member who says Yes takes a numbered spot: the lowest one free, up to the
  // number of players less the guests. The database lets each spot be taken once (migration 0019), so two members
  // saying Yes at the same moment for the last spot both try the same number: one gets it, and the other is checked
  // again, now that it's taken, and goes on the waiting list.
  const save = async () => {
    let ans = answer, spot = null;
    if (ans === "yes" && g.max_players !== null && !(cur && cur.answer === "yes")) {
      const n = (await db().sql`SELECT (SELECT COUNT(*)::int FROM bookings WHERE game_id = ${g.id} AND answer = 'yes') AS yes,
        (SELECT COUNT(*)::int FROM guests WHERE game_id = ${g.id}) AS guests,
        (SELECT COALESCE(array_agg(spot), '{}') FROM bookings WHERE game_id = ${g.id} AND answer = 'yes' AND spot IS NOT NULL) AS spots`)[0];
      const waiting = await waitingNow();
      const ahead = cur && cur.answer === "wait" ? waiting.findIndex((r) => r.member_id === me.id) : waiting.length;
      const used = new Set(n.spots.map(Number));
      for (let i = 1; i <= g.max_players - n.guests && !spot; i++) if (!used.has(i)) spot = i;
      if (n.yes + n.guests >= g.max_players || ahead > 0 || !spot) { ans = "wait"; spot = null; }
    }
    const since = ans === "wait" ? new Date().toISOString() : null;
    await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, waiting_since, spot, yes_since, updated_by)
      VALUES (${g.id}, ${me.id}, ${ans}, ${cart}, ${since}, ${spot}, ${ans === "yes" ? new Date().toISOString() : null}, ${me.id})
      ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart,
        waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(bookings.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
        spot = CASE WHEN EXCLUDED.answer = 'yes' AND bookings.answer = 'yes' THEN bookings.spot ELSE EXCLUDED.spot END,
        ${yesSince()}, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
    return ans;
  };
  for (let tries = 1; ; tries++) {
    try { answer = await save(); break; }
    catch (e) { if (tries < 3 && isDuplicate(e)) continue; throw e; }
  }
  await clearIfNotPlaying(g.id, me.id);
  if (g.drawn && answer === "yes") await placeFromDraw([g.id]);
  if (answer !== "wait") return json({ ok: true, answer });
  return json({ ok: true, answer, waitingPlace: (await waitingNow()).findIndex((r) => r.member_id === me.id) + 1 });
});

// An organiser sets a member's answer, cart, paid, place in the line-up (team and matchNo) or tee
// for this game, even after bookings close. Anything left out stays as it was. An empty answer removes the booking.
// A Yes when the event is full (its number of players is reached, guests included) puts them on the waiting list, as
// for a member's own Yes (December 2026, the owner's rule); organisers can also put someone on the waiting list ("wait",
// at the end of it). Moving someone from the waiting list into the game is setting their answer to "yes", once a spot
// is free; for more players, raise the event's number of players. The answer says which: { answer, waitingPlace }.
route("PUT", "/games/:id/bookings/:id", async ({ me, body }, id, memberId) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const m = await memberById(+memberId, body.answer === null || body.answer === ""); // a removed member's answer can only be taken away
  if (body.answer === null || body.answer === "") {
    await db().sql`DELETE FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`;
    return json({ ok: true });
  }
  const cur = (await db().sql`SELECT * FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`)[0];
  let answer = body.answer === undefined ? (cur ? cur.answer : fail(400, "Choose Yes or No first.")) : vOrgAnswer(body.answer);
  if (answer === "yes" && !(cur && cur.answer === "yes") && g.max_players !== null && (await takenOf(g.id)) >= g.max_players) answer = "wait";
  const yes = answer === "yes";
  const cart = answer !== "no" && (body.cart === undefined ? !!(cur && cur.cart) : body.cart === true);
  const paid = body.paid === undefined ? !!(cur && cur.paid) : body.paid === true;
  const tee = body.tee === undefined ? (cur ? cur.tee : "") : vGameTee(body.tee, (await teesFor(g)).ids);
  let place = cur ? { team: cur.team, matchNo: cur.match_no } : { team: "", matchNo: 0 };
  if (body.team !== undefined) {
    const was = place;
    place = vPlace(body.team, body.matchNo);
    if (place.team !== was.team || place.matchNo !== was.matchNo) fromDraw(g);
  }
  if (!yes) {
    if (place.team && body.team !== undefined && answer !== "wait") fail(400, `${m.name} isn’t playing, so they can’t go in a match. Change their answer to Yes first.`);
    place = { team: "", matchNo: 0 };
  }
  const since = answer === "wait" ? new Date().toISOString() : null;
  const pos = await placePos(g.id, cur && cur.answer === "yes" ? cur : null, place); // a new team or group puts them at its end
  await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, paid, team, match_no, group_pos, tee, waiting_since, yes_since, updated_by)
    VALUES (${g.id}, ${m.id}, ${answer}, ${cart}, ${paid}, ${place.team}, ${place.matchNo}, ${pos}, ${tee}, ${since}, ${yes ? new Date().toISOString() : null}, ${me.id})
    ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart, paid = EXCLUDED.paid,
      team = EXCLUDED.team, match_no = EXCLUDED.match_no, group_pos = EXCLUDED.group_pos, tee = EXCLUDED.tee,
      spot = CASE WHEN EXCLUDED.answer = 'yes' AND bookings.answer = 'yes' THEN bookings.spot ELSE NULL END,
      waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(bookings.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
      ${yesSince()}, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  await clearIfNotPlaying(g.id, m.id);
  if (g.drawn && yes) await placeFromDraw([g.id]);
  if (answer !== "wait") return json({ ok: true, answer });
  // full: they were put on the waiting list because the event is full (not because the organiser chose it)
  const waiting = waitingOrder(await db().sql`SELECT member_id, waiting_since FROM bookings WHERE game_id = ${g.id} AND answer = 'wait'`);
  return json({ ok: true, answer, full: body.answer === "yes", waitingPlace: waiting.findIndex((r) => r.member_id === m.id) + 1 });
});
// When each member said Yes (migration 0043): kept while they stay Yes, set when they become Yes, cleared otherwise
const yesSince = () => db().sql.raw("yes_since = CASE WHEN EXCLUDED.answer = 'yes' THEN COALESCE(CASE WHEN bookings.answer = 'yes' THEN bookings.yes_since END, EXCLUDED.yes_since, NOW()) ELSE NULL END");
// The spots taken in an event: members playing (said Yes) and guests
const takenOf = async (gameId) => (await db().sql`SELECT (SELECT COUNT(*)::int FROM bookings WHERE game_id = ${gameId} AND answer = 'yes')
  + (SELECT COUNT(*)::int FROM guests WHERE game_id = ${gameId}) AS n`)[0].n;
// When an event has more players than its number of players (an organiser lowered the number, or added a guest when it
// was full), the members who said Yes last move onto the front of the waiting list, in the order they said Yes, and
// out of their groups (December 2026, the owner's rule). A member whose own round is closed stays. One statement.
// Answers the names of those moved, in their new waiting-list order.
async function overflowToWaiting(g) {
  if (g.max_players === null || g.max_players === undefined) return [];
  const rows = await db().sql`WITH n AS (SELECT (SELECT COUNT(*)::int FROM bookings WHERE game_id = ${g.id} AND answer = 'yes')
        + (SELECT COUNT(*)::int FROM guests WHERE game_id = ${g.id}) - ${g.max_players}::int AS over),
      w AS (SELECT COALESCE(MIN(waiting_since), NOW()) AS t FROM bookings WHERE game_id = ${g.id} AND answer = 'wait'),
      last AS (SELECT member_id, yes_since FROM bookings WHERE game_id = ${g.id} AND answer = 'yes' AND round_closed_at IS NULL
        ORDER BY yes_since DESC NULLS LAST, member_id DESC LIMIT GREATEST((SELECT over FROM n), 0)),
      moved AS (SELECT member_id, ROW_NUMBER() OVER (ORDER BY yes_since NULLS FIRST, member_id) AS k, COUNT(*) OVER () AS c FROM last)
    UPDATE bookings b SET answer = 'wait', waiting_since = (SELECT t FROM w) - (moved.c + 1 - moved.k) * INTERVAL '1 second',
      spot = NULL, yes_since = NULL, team = '', match_no = 0, points = NULL, card = NULL, card_points = NULL, hole_points = NULL,
      place_override = NULL, updated_at = NOW()
    FROM moved WHERE b.game_id = ${g.id} AND b.member_id = moved.member_id
    RETURNING b.member_id, moved.k`;
  if (!rows.length) return [];
  const names = await db().sql`SELECT id, name FROM members WHERE id = ANY(${rows.map((r) => r.member_id)}::int[])`;
  return rows.sort((a, b) => Number(a.k) - Number(b.k)).map((r) => (names.find((x) => x.id === r.member_id) || {}).name || "A member");
}
// A member who isn't playing (any answer but Yes) has no place in the line-up, no round and no results
const clearIfNotPlaying = (gameId, memberId) => db().sql`UPDATE bookings SET team = '', match_no = 0, points = NULL, round_closed_at = NULL,
  round_closed_by = NULL, card = NULL, card_points = NULL, club_points = NULL, hole_points = NULL, place_override = NULL
  WHERE game_id = ${gameId} AND member_id = ${memberId} AND answer <> 'yes'`;

// The knockout matches still to be played between two members in this event: the event is part of the knockout,
// both said Yes, and the match has no result yet. Map of member id → their opponent's member id. Someone who lost
// (and hasn't been put back into a match) has no match left, so they're drawn like everyone else.
// (A match decided on the event's day still counts, so the pair stays together on the phones once its result is in.)
async function knockoutRivals(g) {
  const rivals = new Map();
  if (!g.knockout_id) return rivals;
  const rows = await db().sql`SELECT ea.member_id AS a, eb.member_id AS b FROM knockout_matches km
    JOIN knockout_divisions d ON d.id = km.division_id
    JOIN knockout_entries ea ON ea.id = km.player_a JOIN knockout_entries eb ON eb.id = km.player_b
    WHERE d.knockout_id = ${g.knockout_id} AND (km.winner IS NULL OR km.game_id = ${g.id})
      AND ea.member_id IN (SELECT member_id FROM bookings WHERE game_id = ${g.id} AND answer = 'yes')
      AND eb.member_id IN (SELECT member_id FROM bookings WHERE game_id = ${g.id} AND answer = 'yes')
    ORDER BY (km.winner IS NULL), km.round, d.position, km.slot`;
  for (const r of rows) if (r.a !== r.b && !rivals.has(r.a) && !rivals.has(r.b)) { rivals.set(r.a, r.b); rivals.set(r.b, r.a); }
  return rivals;
}

// In an event that's part of a knockout: each knockout player with a match still to play who said No to the event
// (away: the match, the member, their division and round, and their opponent, when there is one yet), and every member
// with a knockout match still to play (busy), who can't take someone's place. null when the event isn't in a knockout.
async function knockoutAway(g, rows) {
  if (!g.knockout_id) return null;
  const ms = await db().sql`SELECT km.id, km.round, d.name AS division, ea.member_id AS a, eb.member_id AS b, ea.name AS a_name, eb.name AS b_name,
      (SELECT COUNT(*)::int FROM knockout_matches x WHERE x.division_id = km.division_id AND x.round = km.round) AS in_round
    FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id
    LEFT JOIN knockout_entries ea ON ea.id = km.player_a LEFT JOIN knockout_entries eb ON eb.id = km.player_b
    WHERE d.knockout_id = ${g.knockout_id} AND km.winner IS NULL ORDER BY d.position, km.round, km.slot`;
  const answer = new Map(rows.map((r) => [r.id, r.answer]));
  const away = [];
  for (const m of ms) {
    for (const [side, other] of [["a", "b"], ["b", "a"]]) {
      if (!m[side] || answer.get(m[side]) !== "no") continue;
      away.push({ match: m.id, memberId: m[side], name: m[side + "_name"], division: m.division, round: roundName(m.in_round, m.round),
        opponent: m[other + "_name"] || "" });
    }
  }
  return { away, busy: [...new Set(ms.flatMap((m) => [m.a, m.b]).filter(Boolean))] };
}

// The random draw. Puts players into groups (matches) at random, perSide on each team: 2 a side is a four-ball.
// Groups are as even as possible, the bigger ones first: 10 players in four-balls are a four-ball and two three-balls.
// Players who asked for a cart are paired up and put in the same group, as partners on one team when it has room.
// Knockout opponents (rivals: member id → opponent's member id) go first: each pair in the same group, one on each
// team, two pairs to a four-ball. Everyone else is drawn as normal around them.
// players: [{ kind, id, cart }]. Returns [{ blue: [...], red: [...] }], one per group.
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function drawGroups(players, perSide, rivals = new Map()) {
  const n = players.length, count = Math.ceil(n / (2 * perSide));
  const groups = [];
  for (let i = 0; i < count; i++) {
    const size = Math.floor(n / count) + (i < n % count ? 1 : 0);
    groups.push({ blue: [], red: [], room: { blue: Math.ceil(size / 2), red: Math.floor(size / 2) } });
  }
  const free = (grp, t) => grp.room[t] - grp[t].length;
  const order = shuffle(groups.map((_, i) => i));
  // Knockout pairs first, filling a group before the next one
  const placed = new Set();
  for (const p of shuffle(players.filter((x) => x.kind === "m" && rivals.has(x.id)))) {
    if (placed.has(p)) continue;
    const q = players.find((x) => x.kind === "m" && x.id === rivals.get(p.id));
    const grp = q && !placed.has(q) && order.map((i) => groups[i]).find((x) => free(x, "blue") >= 1 && free(x, "red") >= 1);
    if (!grp) continue;
    grp.blue.push(p); grp.red.push(q); placed.add(p); placed.add(q);
  }
  const others = players.filter((p) => !placed.has(p));
  const carts = shuffle(others.filter((p) => p.cart)), rest = shuffle(others.filter((p) => !p.cart));
  if (carts.length % 2) rest.splice(randomInt(rest.length + 1), 0, carts.pop()); // an odd one out is drawn like everyone else
  const split = [];
  // Then cart pairs, spread over the groups in a random order
  let next = 0;
  for (let i = 0; i < carts.length; i += 2) {
    const pair = [carts[i], carts[i + 1]];
    let done = false;
    for (let tries = 0; tries < groups.length && !done; tries++) {
      const grp = groups[order[next++ % groups.length]];
      for (const t of shuffle(["blue", "red"])) if (free(grp, t) >= 2) { grp[t].push(...pair); done = true; break; }
    }
    // No team with room for two: one on each team of the same group (singles), or else they're drawn like everyone else
    for (let tries = 0; tries < groups.length && !done; tries++) {
      const grp = groups[order[next++ % groups.length]];
      if (free(grp, "blue") >= 1 && free(grp, "red") >= 1) { grp.blue.push(pair[0]); grp.red.push(pair[1]); done = true; }
    }
    if (!done) split.push(...pair);
  }
  // Everyone else fills the gaps in order (they're in a random order already)
  for (const p of [...split, ...rest]) {
    const grp = groups.find((x) => free(x, "blue") > 0 || free(x, "red") > 0);
    grp[free(grp, "blue") >= free(grp, "red") ? "blue" : "red"].push(p);
  }
  return groups;
}

// An organiser draws the groups at random for everyone playing (members who said Yes, and guests).
// It replaces everyone's match and team. perSide is the players on each team (2 for four-balls), from the game format.
route("POST", "/games/:id/draw", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  fromDraw(g);
  const perSide = Number(body.perSide);
  if (!Number.isInteger(perSide) || perSide < 1 || perSide > 4) fail(400, "Choose 1 to 4 players on each team.");
  // Only the players within the number of players are drawn: anyone over it (an event filled before December 2026's
  // rule) goes onto the waiting list first, those who said Yes last. The waiting list is never drawn.
  const moved = await overflowToWaiting(g);
  const members = await db().sql`SELECT member_id, cart FROM bookings WHERE game_id = ${g.id} AND answer = 'yes'`;
  const guests = await guestsOf(g.id);
  const players = [...members.map((r) => ({ kind: "m", id: r.member_id, cart: r.cart })), ...guests.map((x) => ({ kind: "g", id: x.id, cart: x.cart }))];
  if (players.length < 2) fail(400, "The draw needs at least 2 players.");
  if (players.length > MAX_PLAYERS) fail(400, `The scoring app holds up to ${MAX_PLAYERS} players, and ${players.length} are playing. Put players in matches yourself, or split the field into two events.`);
  const rivals = await knockoutRivals(g);
  const groups = drawGroups(players, perSide, rivals);
  if (groups.length > MAX_MATCHES) fail(400, `${players.length} players need ${groups.length} groups, and the scoring app has up to ${MAX_MATCHES} matches. Put some players in matches yourself instead.`);
  const places = [];
  groups.forEach((grp, i) => { for (const t of ["blue", "red"]) grp[t].forEach((p, k) => places.push({ kind: p.kind, id: p.id, team: t, match_no: i + 1, pos: k + 1 })); });
  // One statement, so the draw is saved for everyone or for nobody
  await db().sql`WITH v AS (SELECT * FROM json_to_recordset(${JSON.stringify(places)}::json) AS v(kind TEXT, id INT, team TEXT, match_no INT, pos INT)),
    ub AS (UPDATE bookings b SET team = v.team, match_no = v.match_no, group_pos = v.pos, updated_by = ${me.id}, updated_at = NOW()
      FROM v WHERE v.kind = 'm' AND b.game_id = ${g.id} AND b.member_id = v.id AND b.answer = 'yes' RETURNING 1),
    ug AS (UPDATE guests x SET team = v.team, match_no = v.match_no, group_pos = v.pos FROM v WHERE v.kind = 'g' AND x.game_id = ${g.id} AND x.id = v.id RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ug) AS n`;
  // How many knockout matches are in the same group, one player on each team
  const together = groups.reduce((n, grp) => n + grp.blue.filter((p) => p.kind === "m" && grp.red.some((q) => q.kind === "m" && rivals.get(p.id) === q.id)).length, 0);
  return json({ ok: true, players: players.length, matches: groups.length, knockout: { matches: rivals.size / 2, together }, movedToWaiting: moved });
});

// Changes the tee-off order: everyone in match a moves to match b, and everyone in match b to match a
route("POST", "/games/:id/swap-matches", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  fromDraw(g);
  const a = Number(body.a), b = Number(body.b);
  for (const n of [a, b]) if (!Number.isInteger(n) || n < 1 || n > MAX_MATCHES) fail(400, `Choose a match from 1 to ${MAX_MATCHES}.`);
  if (a === b) fail(400, "Choose two different matches.");
  await db().sql`WITH ub AS (UPDATE bookings SET match_no = CASE WHEN match_no = ${a}::int THEN ${b}::int ELSE ${a}::int END, updated_by = ${me.id}, updated_at = NOW()
      WHERE game_id = ${g.id} AND answer = 'yes' AND team <> '' AND match_no IN (${a}::int, ${b}::int) RETURNING 1),
    ug AS (UPDATE guests SET match_no = CASE WHEN match_no = ${a}::int THEN ${b}::int ELSE ${a}::int END
      WHERE game_id = ${g.id} AND team <> '' AND match_no IN (${a}::int, ${b}::int) RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ug) AS n`;
  return json({ ok: true });
});

// An organiser chooses a group's tee time or starting hole: { time, hole }, either alone; empty goes back to the one the
// event fills in. Only this group's entry changes, in one statement, so two organisers can't undo each other's (in the
// Singles match play format the match going off with it changes too).
route("PUT", "/games/:id/groups/:id", async ({ me, body }, id, num) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const n = Number(num);
  if (!Number.isInteger(n) || n < 1 || n > MAX_MATCHES) fail(400, `Choose a group from 1 to ${MAX_MATCHES}.`);
  const auto = autoStart(g, n), own = { ...((g.group_starts || {})[n] || {}) };
  if (body.time !== undefined) {
    if (g.draw_times) fromDraw(g);
    own.time = vGroupTime(body.time);
  }
  if (body.hole !== undefined) {
    own.hole = body.hole === null || body.hole === "" ? 0 : Number(body.hole);
    if (!Number.isInteger(own.hole) || own.hole < 0 || own.hole > 18 || (own.hole === 0 && body.hole !== null && body.hole !== "")) fail(400, "Choose a starting hole from 1 to 18.");
  }
  // What the event fills in anyway isn't kept, so it follows the event's later changes
  const keep = {};
  if (own.time && own.time !== auto.time) keep.time = own.time;
  if (own.hole && own.hole !== auto.hole) keep.hole = own.hole;
  await db().sql`UPDATE games SET group_starts = (group_starts - ${startMates(g, n).map(String)}::text[]) || ${JSON.stringify(Object.keys(keep).length ? Object.fromEntries(startMates(g, n).map((x) => [x, keep])) : {})}::jsonb, updated_at = NOW() WHERE id = ${g.id}`;
  return json({ groups: groupStarts(await gameById(g.id)) });
});

// Two players swap places (December 2026): each takes the other's team, group and place in it, so organisers can change
// the order within a team too (in singles match play, Blue's first player plays Red's first). { a, b }: "m12" or "g3",
// players in the game; either may be out of a group. One statement.
route("POST", "/games/:id/swap-players", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  fromDraw(g);
  const keys = [body.a, body.b].map((k) => String(k || ""));
  if (keys.some((k) => !/^[mg]\d{1,9}$/.test(k))) fail(400, "Choose two players.");
  if (keys[0] === keys[1]) fail(400, "Choose two different players.");
  const ps = await Promise.all(keys.map(async (k) => {
    const n = +k.slice(1);
    const r = k[0] === "m" ? (await db().sql`SELECT team, match_no, group_pos FROM bookings WHERE game_id = ${g.id} AND member_id = ${n} AND answer = 'yes'`)[0]
      : (await db().sql`SELECT team, match_no, group_pos FROM guests WHERE game_id = ${g.id} AND id = ${n}`)[0];
    if (!r) fail(404, "That player isn’t playing in this game. Reload the page.");
    return { kind: k[0], id: n, team: r.team, match_no: r.team ? r.match_no : 0, pos: r.team ? r.group_pos : null };
  }));
  const [a, b] = ps;
  if (a.team === b.team && a.match_no === b.match_no && !a.team) return json({ ok: true });
  // b's place for a, a's place for b (a place without a number goes at the end of the team)
  const places = [{ ...a, team: b.team, match_no: b.match_no, pos: b.pos }, { ...b, team: a.team, match_no: a.match_no, pos: a.pos }];
  for (const p of places) if (p.team && !p.pos) p.pos = await nextGroupPos(g.id, p.team, p.match_no);
  await db().sql`WITH v AS (SELECT * FROM json_to_recordset(${JSON.stringify(places)}::json) AS v(kind TEXT, id INT, team TEXT, match_no INT, pos INT)),
    ub AS (UPDATE bookings b SET team = v.team, match_no = v.match_no, group_pos = v.pos, updated_by = ${me.id}, updated_at = NOW()
      FROM v WHERE v.kind = 'm' AND b.game_id = ${g.id} AND b.member_id = v.id AND b.answer = 'yes' RETURNING 1),
    ug AS (UPDATE guests x SET team = v.team, match_no = v.match_no, group_pos = v.pos FROM v WHERE v.kind = 'g' AND x.game_id = ${g.id} AND x.id = v.id RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ug) AS n`;
  return json({ ok: true });
});

// Guests: people who aren't members, added to one game by an organiser
route("POST", "/games/:id/guests", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const name = vName(body.name), index = vIndex(body.handicapIndex), tee = vGameTee(body.tee, (await teesFor(g)).ids);
  const count = await db().sql`SELECT COUNT(*)::int AS n FROM guests WHERE game_id = ${g.id}`;
  if (count[0].n >= MAX_GUESTS) fail(400, `A game can have up to ${MAX_GUESTS} guests.`);
  const rows = await db().sql`INSERT INTO guests (game_id, name, handicap_index, tee, cart, added_by)
    VALUES (${g.id}, ${name}, ${index}, ${tee}, ${body.cart === true}, ${me.id}) RETURNING *`;
  // A guest added when the event is full takes a spot: the member who said Yes last goes onto the front of the waiting
  // list (the owner's rule, December 2026). movedToWaiting names them.
  return json({ guest: guestOut(rows[0], g), movedToWaiting: await overflowToWaiting(g) });
});

// Change a guest's details, cart, paid, or place in the line-up. Anything left out stays as it was.
route("PATCH", "/games/:id/guests/:id", async ({ me, body }, id, guestId) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const x = await guestById(g.id, +guestId);
  const name = body.name === undefined ? x.name : vName(body.name);
  const index = body.handicapIndex === undefined ? x.handicap_index : vIndex(body.handicapIndex);
  const tee = body.tee === undefined ? x.tee : vGameTee(body.tee, (await teesFor(g)).ids);
  const cart = body.cart === undefined ? x.cart : body.cart === true;
  const paid = body.paid === undefined ? x.paid : body.paid === true;
  const place = body.team === undefined ? { team: x.team, matchNo: x.match_no } : vPlace(body.team, body.matchNo);
  const pos = await placePos(g.id, x, place); // a new team or group puts them at its end
  const rows = await db().sql`UPDATE guests SET name = ${name}, handicap_index = ${index}, tee = ${tee}, cart = ${cart}, paid = ${paid},
    team = ${place.team}, match_no = ${place.matchNo}, group_pos = ${pos} WHERE id = ${x.id} RETURNING *`;
  return json({ guest: guestOut(rows[0], g) });
});

route("DELETE", "/games/:id/guests/:id", async ({ me }, id, guestId) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const x = await guestById(g.id, +guestId);
  await db().sql`DELETE FROM guests WHERE id = ${x.id}`;
  return json({ ok: true });
});

// An organiser enters the results once the round is closed for everyone (it's then a previous round).
// points is { "m12": 36, "g3": 30 }: each player's Stableford points, m for a member playing (said Yes), g for a guest
// in this game. An empty value clears that player's points; players left out stay as they were.
// places is { "m12": 1, "m13": 2 }: the position each member who played finished in. When places are sent, every
// member playing needs one, a whole number from 1 to the number of members playing; players who tie can share one.
// Guests don't get a position. Positions stay when points change.
route("PUT", "/games/:id/results", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  if (g.status === "cancelled") fail(400, "This game was cancelled, so it has no points.");
  if (!g.round_closed_at) fail(400, "Close the round first, on this page: then the final points can be entered.");
  const pts = body.points === undefined ? {} : body.points, places = body.places === undefined ? {} : body.places;
  for (const o of [pts, places]) if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).length > 200) fail(400, "Send the points for each player.");
  // Everyone playing, as they are now
  const st = new Map();
  for (const r of await db().sql`SELECT b.member_id, b.points, b.place_override, m.name FROM bookings b JOIN members m ON m.id = b.member_id
      WHERE b.game_id = ${g.id} AND b.answer = 'yes'`) st.set("m" + r.member_id, { member: true, id: r.member_id, name: r.name, points: r.points, place: r.place_override });
  for (const x of await guestsOf(g.id)) st.set("g" + x.id, { member: false, id: x.id, name: x.name, points: x.points, place: null });
  for (const [key, v] of Object.entries(pts)) {
    const p = st.get(key);
    if (!p) fail(400, "Points can only be entered for players in this game. Someone may have changed their answer: reload the page.");
    const n = vPoints(v);
    if (n !== p.points) { p.points = n; p.changed = true; }
  }
  if (Object.keys(places).length) {
    const members = [...st.entries()].filter(([, p]) => p.member);
    for (const key of Object.keys(places)) {
      const p = st.get(key);
      if (!p) fail(400, "Positions can only be given to members playing in this game. Someone may have changed their answer: reload the page.");
      if (!p.member) fail(400, `${p.name} is a guest: guests don’t get a position.`);
    }
    const none = members.filter(([key]) => places[key] === undefined || places[key] === null || places[key] === "").map(([, p]) => p.name);
    if (none.length) fail(400, `Give every member who played a position: ${listOf(none)} ${none.length === 1 ? "hasn’t" : "haven’t"} got one.`);
    for (const [key, p] of members) {
      const v = places[key], n = typeof v === "number" || (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > members.length) fail(400, `${p.name}’s position needs to be a whole number from 1 to ${members.length}, the number of members who played.`);
      if (n !== p.place) { p.place = n; p.changed = true; }
    }
  }
  // One statement, so everyone's results are saved or nobody's
  const changed = [...st.values()].filter((p) => p.changed).map((p) => ({ kind: p.member ? "m" : "g", id: p.id, points: p.points ?? null, place: p.member ? p.place ?? null : null }));
  if (changed.length) await db().sql`WITH v AS (SELECT * FROM json_to_recordset(${JSON.stringify(changed)}::json) AS v(kind TEXT, id INT, points INT, place INT)),
      ub AS (UPDATE bookings b SET points = v.points, place_override = v.place, updated_by = ${me.id}, updated_at = NOW()
        FROM v WHERE v.kind = 'm' AND b.game_id = ${g.id} AND b.member_id = v.id RETURNING 1),
      ug AS (UPDATE guests x SET points = v.points FROM v WHERE v.kind = 'g' AND x.game_id = ${g.id} AND x.id = v.id RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ug) AS n`;
  return json({ ok: true });
});
const listOf = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);

/* ---------- Closing rounds ---------- */
// A player in a game by key: "m12" for member 12 (who said Yes), "g3" for guest 3
async function playerByKey(g, key) {
  const id = +key.slice(1);
  if (key[0] === "m") {
    const r = (await db().sql`SELECT b.*, m.name, m.handicap_index AS member_index FROM bookings b JOIN members m ON m.id = b.member_id
      WHERE b.game_id = ${g.id} AND b.member_id = ${id} AND b.answer = 'yes'`)[0];
    return r ? { member: true, id, name: r.name, closed: !!r.round_closed_at, matchNo: r.match_no || 0, index: r.member_index, tee: r.tee } : fail(404, "That player isn’t playing in this game. Their answer may have changed: reload the page.");
  }
  const x = await guestById(g.id, id);
  return { member: false, id, name: x.name, closed: !!x.round_closed_at, matchNo: x.match_no || 0, index: x.handicap_index, tee: x.tee };
}
// A card from the scoring app: all 18 holes, each a score from 1 to 15 or "P" for a pickup
function vCard(holes) {
  if (!Array.isArray(holes) || holes.length !== 18 || holes.some((h) => typeof h !== "string" || !/^([1-9]|1[0-5]|P)$/.test(h))) {
    fail(400, "A round can be closed once all 18 holes have a score.");
  }
  return holes;
}
// The Stableford points on each hole, sent with the card (for countbacks). Older phones don't send them.
function vHolePoints(v, points) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 18 || v.some((x) => !Number.isInteger(x) || x < 0 || x > 20)) fail(400, "The points for each hole are missing. Reload the scoring app and try again.");
  if (v.reduce((t, x) => t + x, 0) !== points) fail(400, "The points for each hole don’t add up to the round’s points. Reload the scoring app and try again.");
  return v;
}
function vCardPoints(v) {
  if (!Number.isInteger(v) || v < 0 || v > 99) fail(400, "The round’s Stableford points are missing. Check every hole has a par on the course card.");
  return v;
}
function canScore(g) {
  if (g.status === "cancelled") fail(400, "This game was cancelled.");
  if (g.play_date > nzToday()) fail(400, "Rounds can be closed on the day of the game, or after it.");
}
// Once an organiser has closed the round for everyone, the event is fixed: nothing in it changes (the event, answers,
// money, the line-up, guests, players' rounds and scores) until an organiser makes the round active again. Only the
// results (points and positions) are entered while it's closed.
function notClosed(g) {
  if (g.round_closed_at) fail(400, "The round is closed for everyone, so nothing in this event can change. An organiser can make the round active again first.");
}

// Each format's usual handicap allowance, % of course handicap: the same as "allow" in the scoring app's GAMES. An
// event plays off 100% unless it chooses another, so this only says which formats have one. The
// shared-ball formats aren't here: their team handicaps are set on the scoring app's Game screen.
const FORMAT_ALLOW = {
  two_stc: 100, better_ball: 90, best_balls: 85, yellow: 85, shamble: 85, singles: 100,
  stroke: 95, stableford: 100, modsf: 95, parbogey: 95, maxscore: 95, nassau: 90, skins: 100, vegas: 100
};
// Strokes received on a hole, as the scoring app gives them: by stroke index, and a plus handicap gives strokes back
// from stroke index 18
function strokesOn(ch, si) {
  if (ch >= 0) return Math.floor(ch / 18) + (si <= ch % 18 ? 1 : 0);
  const n = -ch;
  return -(Math.floor(n / 18) + (si > 18 - (n % 18) ? 1 : 0));
}
// A card's Stableford points, worked out as the scoring app does: course handicap = Index × Slope ÷ 113 + (Course
// Rating − Par), rounded, plus any final-game strokes; the event's allowance of it, rounded; then on each hole
// 2 + par + strokes received − strokes taken, at least 0 (0 for a pickup). No handicap (or a tee without a rating
// or slope) gets no strokes, as on the phone. null without a par for every hole.
// A player's course handicap off a tee, with any final-game strokes; null without a Handicap Index, or on a tee
// without a course rating, slope or par
function courseHcp(index, tee, adjust) {
  const idx = indexNum(index), cr = tee ? Number(tee.cr) : NaN, sl = tee ? Number(tee.slope) : NaN, tpar = tee ? Number(tee.par) : NaN;
  const ok = idx !== null && tee && tee.cr !== null && tee.slope !== null && tee.par !== null && !isNaN(cr) && !isNaN(sl) && !isNaN(tpar);
  return ok ? Math.round(idx * sl / 113 + (cr - tpar)) + adjust : null;
}
const siValid = (si) => si.length === 18 && new Set(si).size === 18 && si.every((x) => x >= 1 && x <= 18);
function stablefordCard(holes, course, tee, index, adjust, allow) {
  const par = course.par.map(Number), si = course.si.map(Number);
  if (par.length !== 18 || par.some((x) => !(x >= 3))) return null;
  const siOk = siValid(si), ch = courseHcp(index, tee, adjust);
  const ph = ch === null ? null : Math.round(ch * allow / 100);
  const holePoints = holes.map((h, i) => {
    if (h === "P") return 0;
    const got = ph !== null && siOk ? strokesOn(ph, si[i]) : 0;
    return Math.max(0, 2 + par[i] + got - parseInt(h, 10));
  });
  return { points: holePoints.reduce((a, b) => a + b, 0), holePoints };
}
// The rounds no phone closed when an organiser closes the round for everyone: each player's card from the scores
// shared between the phones (their team ball's in a shared-ball game), when all 18 holes have a score, and in an
// own-ball game on a course from the club's list, their Stableford points and each hole's points
async function cardsFromScores(g) {
  const open = [
    ...(await db().sql`SELECT b.member_id AS id, m.handicap_index AS idx, b.tee, b.team, b.match_no FROM bookings b JOIN members m ON m.id = b.member_id
      WHERE b.game_id = ${g.id} AND b.answer = 'yes' AND b.round_closed_at IS NULL`).map((r) => ({ ...r, key: "m" + r.id, member: true })),
    ...(await db().sql`SELECT id, handicap_index AS idx, tee, team, match_no FROM guests WHERE game_id = ${g.id} AND round_closed_at IS NULL`)
      .map((r) => ({ ...r, key: "g" + r.id, member: false }))
  ];
  if (!open.length) return [];
  const scores = await scoresOf(g.id), shared = FORMAT_ALLOW[g.format] === undefined;
  const t = await teesFor(g), teeOf = (...ts) => ts.find((x) => x && t.ids.includes(x)) || t.usual;
  const adjust = g.final && !shared ? await adjustmentsBefore(+g.play_date.slice(0, 4), g.play_date) : new Map();
  const allow = g.allowance ?? 100;
  const out = [];
  for (const p of open) {
    const team = p.team === "blue" ? "A" : p.team === "red" ? "B" : "";
    const key = shared ? (p.match_no && team ? "T" + p.match_no + team : "") : p.key;
    const holes = key ? scores[key] : null;
    if (!holes || !holes.every((h) => /^([1-9]|1[0-5]|P)$/.test(h))) continue;
    const tee = t.course ? t.course.tees.find((x) => x.id === teeOf(p.tee, g.tee)) : null;
    const sf = !shared && t.course ? stablefordCard(holes, t.course, tee, p.idx, p.member ? adjust.get(p.id) || 0 : 0, allow) : null;
    out.push({ member: p.member, id: p.id, card: holes, points: sf ? sf.points : null, hole_points: sf ? sf.holePoints : null });
  }
  return out;
}

// A card's Stableford points as the club works them out, with the scoring app's own maths (stablefordCard()): in an
// own-ball game on a course from the list, off the player's Handicap Index now (kept as play_index when their round
// closes), the tee they play and any final-game strokes. null where the club can't (a shared-ball game, a course typed
// by hand, a course without a par for every hole). p: playerByKey()'s, with index and tee.
async function clubPoints(g, p, holes) {
  if (FORMAT_ALLOW[g.format] === undefined) return null;
  const ps = await playingSetup(g);
  if (!ps.course) return null;
  const { tee, adjust } = playingOf(ps, g, { index: p.index, tee: p.tee, memberId: p.member ? p.id : null });
  return stablefordCard(holes, ps.course, tee, p.index, adjust, ps.allow);
}

// The scoring app closes one player's round once all 18 holes have a score: { holes, points, holePoints } (their
// Stableford points, and the points on each hole for countbacks; older phones don't send holePoints).
// Players in the game and organisers can close a round (the phone scoring a match closes each player's in it); a member
// only closes rounds in their own group (match), once the organiser has put both in a match. Only organisers and the
// admin reopen it. When the round is already closed for everyone, the points become the final ones.
route("POST", "/games/:id/rounds/:key/close", async ({ me, body }, id, key) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g);
  notClosed(g);
  canScore(g);
  const mine = me.role === "member" ? (await db().sql`SELECT match_no FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id} AND answer = 'yes'`)[0] : null;
  if (me.role === "member" && !mine) fail(403, "Only players in this game and organisers can close a round.");
  const p = await playerByKey(g, key);
  if (mine && mine.match_no && p.matchNo && p.matchNo !== mine.match_no) {
    fail(403, `${p.name} is in another group. Only the players in their group, or an organiser, can close their round.`);
  }
  if (p.closed) fail(400, `${p.name}’s round is already closed. Only an organiser or the admin can reopen it.`);
  const holes = vCard(body.holes), card = JSON.stringify(holes), points = vCardPoints(body.points), final = !!g.round_closed_at;
  const hp = vHolePoints(body.holePoints, points), holePoints = hp ? JSON.stringify(hp) : null;
  // The club works the card's points out too (migration 0057): the phone's stand, and the club's are kept when they differ
  const sf = await clubPoints(g, p, holes), club = sf && sf.points !== points ? sf.points : null;
  if (p.member) await db().sql`UPDATE bookings SET round_closed_at = NOW(), round_closed_by = ${me.id}, card = ${card}::jsonb, card_points = ${points}, club_points = ${club},
    play_index = (SELECT m.handicap_index FROM members m WHERE m.id = bookings.member_id),
    hole_points = ${holePoints}::jsonb, points = CASE WHEN ${final}::boolean THEN ${points}::int ELSE points END, updated_at = NOW()
    WHERE game_id = ${g.id} AND member_id = ${p.id}`;
  else await db().sql`UPDATE guests SET round_closed_at = NOW(), round_closed_by = ${me.id}, card = ${card}::jsonb, card_points = ${points}, club_points = ${club},
    hole_points = ${holePoints}::jsonb, points = CASE WHEN ${final}::boolean THEN ${points}::int ELSE points END WHERE game_id = ${g.id} AND id = ${p.id}`;
  return json({ ok: true, final });
});

/* ---------- Scores shared between phones (migration 0022) ---------- */
// Each score the scoring app enters in a club game: a player ("m12", "g3") or a team ball in a shared-ball game
// ("T1A": match 1, Blue) on a hole. Every phone scoring the game sends its changes and gets back all the game's
// scores, so another phone (a player who opens the game later, or the organiser) sees what's already been entered.
const SCORE_KEY = /^(?:[mg]\d{1,9}|T\d{1,2}[AB])$/, SCORE_VALUE = /^(?:[1-9]|1[0-5]|P)$/, MAX_SCORE_CHANGES = 2000;
async function scoresOf(gameId) {
  const out = {};
  for (const r of await db().sql`SELECT player_key, hole, score FROM scores WHERE game_id = ${gameId}`) (out[r.player_key] ||= Array(18).fill(""))[r.hole - 1] = r.score;
  return out;
}
// The same for the scores routes, but the scores are sent (by the database, and to the phone) only when they've changed
// since the marker the phone has (sc, December 2026, the owner asked to use less of the database): one row, with the
// scores' fingerprint and, unless it's the phone's, the scores as "m12:5:4,m12:6:3" (player, hole, score).
async function scoresSince(gameId, sc) {
  const [r] = await db().sql`SELECT x.mark, CASE WHEN x.mark = ${typeof sc === "string" ? sc : ""} THEN NULL ELSE x.list END AS list
    FROM (SELECT md5(s.list) AS mark, s.list FROM (SELECT COALESCE(string_agg(player_key || ':' || hole || ':' || score, ',' ORDER BY player_key, hole), '') AS list
      FROM scores WHERE game_id = ${gameId}) s) x`;
  if (r.list === null) return { scMark: r.mark, sameScores: true };
  const scores = {};
  for (const x of r.list ? r.list.split(",") : []) { const [k, h, v] = x.split(":"); (scores[k] ||= Array(18).fill(""))[h - 1] = v; }
  return { scMark: r.mark, scores };
}
// Rounds being played (December 2026, the owner asked: first so organisers could find the round to close, then for
// everyone to see a round has started): events (rows of games) not cancelled whose round isn't closed for everyone, with
// scores shared from the phones. A Map of game id → { cards: how many cards have a score, thru: the most holes any card
// has, closedRounds: how many players' rounds are closed, lastAt: when the last score came in }; an event with no
// scores isn't in it.
async function scoringOf(rows) {
  const open = rows.filter((g) => !g.round_closed_at && g.status !== "cancelled").map((g) => g.id), out = new Map();
  if (!open.length) return out;
  const cards = await db().sql`SELECT game_id, player_key, COUNT(*)::int AS holes, MAX(updated_at) AS last_at FROM scores
    WHERE game_id = ANY(${open}::int[]) AND score <> '' GROUP BY game_id, player_key`;
  if (!cards.length) return out;
  const closedIn = await db().sql`SELECT game_id, COUNT(*)::int AS n FROM (
      SELECT game_id FROM bookings WHERE answer = 'yes' AND round_closed_at IS NOT NULL AND game_id = ANY(${open}::int[])
      UNION ALL SELECT game_id FROM guests WHERE round_closed_at IS NOT NULL AND game_id = ANY(${open}::int[])) x GROUP BY game_id`;
  for (const id of open) {
    const c = cards.filter((x) => x.game_id === id);
    if (!c.length) continue;
    out.set(id, { cards: c.length, thru: Math.max(...c.map((x) => x.holes)), closedRounds: (closedIn.find((x) => x.game_id === id) || {}).n || 0,
      lastAt: new Date(Math.max(...c.map((x) => new Date(x.last_at).getTime()))).toISOString() });
  }
  return out;
}
// The players in a game by key, and the asking member's own match: organisers see and change every score; a member
// playing in the game changes the scores in their own group (as with closing rounds: once both are in a match, only
// the same match). myMatch is null for organisers, 0 for a member the organiser hasn't put in a match.
async function scoreAccess(g, me) {
  const rows = await db().sql`SELECT member_id, match_no, round_closed_at FROM bookings WHERE game_id = ${g.id} AND answer = 'yes'`;
  const guests = await db().sql`SELECT id, match_no, round_closed_at FROM guests WHERE game_id = ${g.id}`;
  const players = new Map([...rows.map((r) => ["m" + r.member_id, r]), ...guests.map((x) => ["g" + x.id, x])]);
  const mine = me.role === "member" ? rows.find((r) => r.member_id === me.id) : null;
  if (me.role === "member" && !mine) fail(403, "The scores are for the players in this game. Say you’re playing first.");
  return { players, myMatch: mine ? mine.match_no || 0 : null };
}
// Can this score be changed? Not once the round is closed for everyone or for the player; a member only in their group.
function canChangeScore(g, key, players, myMatch) {
  if (g.round_closed_at) return false;
  const t = /^T(\d+)[AB]$/.exec(key);
  if (t) return !myMatch || myMatch === +t[1];
  const p = players.get(key);
  if (!p || p.round_closed_at) return false;
  return !myMatch || !p.match_no || p.match_no === myMatch;
}
// The scores routes are asked every minute by every phone with a round open (December 2026, the owner asked to use less
// of the database), so they read only what they need of the event in one query: no GAME_COLUMNS subqueries, and a
// fingerprint of its challenges (ch_sig: each challenge's place, hole and the challenge's last change, then the number of
// entries and the newest). chMarkOf() adds what else changes the challenges' answer (closed for everyone, the day come,
// cancelled). The phone sends back the last marker it got (ch); the challenges are read and sent only when it differs,
// or when the phone sends none (an older copy of the scoring app).
async function scoreGame(id) {
  const rows = await db().sql`SELECT g.id, g.social, g.created_by, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, g.tee_time, g.status,
      g.round_closed_at, g.format, g.start_type, g.start_hole_a, g.start_hole_b, g.group_starts, ${db().sql.raw(DRAW_TIMES)},
      (SELECT COALESCE(string_agg(gc.id || ':' || gc.seq || ':' || COALESCE(gc.hole, 0) || ':' || c.updated_at, ',' ORDER BY gc.id), '')
        FROM game_challenges gc JOIN challenges c ON c.id = gc.challenge_id WHERE gc.game_id = g.id) || '/' ||
      (SELECT COUNT(*) || '.' || COALESCE(MAX(e.id), 0) FROM challenge_entries e JOIN game_challenges gc ON gc.id = e.game_challenge_id
        WHERE gc.game_id = g.id) AS ch_sig
    FROM games g WHERE g.id = ${id}`;
  return rows[0] || fail(404, "That game doesn’t exist. It may have been deleted.");
}
const chMarkOf = (g, me) => sha256([g.ch_sig, g.round_closed_at ? 1 : 0, g.play_date <= nzToday() ? 1 : 0, g.status, me.role].join("|")).slice(0, 16);
// The answer both scores routes give: every score (or sameScores when the phone's marker, sc, says it has them, scoresSince()), closed for everyone, the groups' starts, and the challenges with
// their marker (chMark) unless the phone already has them (sameCh)
async function scoresAnswer(g, me, ch, sc, extra = {}) {
  const chMark = chMarkOf(g, me), same = typeof ch === "string" && ch === chMark;
  const [scores, challenges] = await Promise.all([scoresSince(g.id, sc), same ? null : challengesOf(g, me)]);
  return json({ ...scores, ...extra, roundClosed: !!g.round_closed_at, groups: groupStarts(g), chMark, ...(same ? { sameCh: true } : { challenges }) });
}
// Reading the scores is for everyone signed in (December 2026, the owner asked: anyone can watch a round in play, every
// group's Match Play and Board, the scoring app's watch mode); only the players and organisers send them (POST).
route("GET", "/games/:id/scores", async ({ me, url }, id) => {
  need(me);
  const g = await scoreGame(+id);
  await seeGame(me, g);
  return scoresAnswer(g, me, url.searchParams.get("ch"), url.searchParams.get("sc"));
});
// The scoring app's changes: { changes: [{ key, hole, score }] }, score "" to clear a hole. Changes that can't be made
// (a closed round, another group's player, a player no longer in the game) are left out and counted in refused.
// The answer is every score in the game after the changes, as { key: [18 scores, "" for none] }, and roundClosed (true once
// the round is closed for everyone: the scoring app then stops asking every minute; GET answers it too).
route("POST", "/games/:id/scores", async ({ me, body }, id) => {
  need(me);
  const g = await scoreGame(+id);
  me = forGame(me, g);
  if (g.status === "cancelled") fail(400, "This game was cancelled.");
  const { players, myMatch } = await scoreAccess(g, me);
  const list = body.changes ?? [];
  const bad = () => fail(400, "Those scores aren’t valid. Reload the scoring app and try again.");
  if (!Array.isArray(list) || list.length > MAX_SCORE_CHANGES) bad();
  // Not before the round can start (startsFrom: the day before at the tee time), as the scoring app has it (from the code review)
  if (list.length && Date.now() < nzMoment(addDays(g.play_date, -START_DAYS_BEFORE), g.tee_time).getTime()) {
    fail(400, "Scores can be entered from the day before the event, at its tee time.");
  }
  const ok = new Map();
  let refused = 0;
  for (const c of list) {
    const { key, hole, score } = c && typeof c === "object" ? c : {};
    if (typeof key !== "string" || !SCORE_KEY.test(key) || !Number.isInteger(hole) || hole < 1 || hole > 18 || typeof score !== "string" || (score !== "" && !SCORE_VALUE.test(score))) bad();
    if (!canChangeScore(g, key, players, myMatch)) { refused++; continue; }
    ok.set(key + "/" + hole, { k: key, h: hole, s: score }); // the last change to a hole counts
  }
  // All the changes in one statement: saved together, or not at all
  if (ok.size) await db().sql`WITH ch AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify([...ok.values()])}::jsonb) AS x(k text, h int, s text)),
    gone AS (DELETE FROM scores sc USING ch WHERE sc.game_id = ${g.id} AND sc.player_key = ch.k AND sc.hole = ch.h AND ch.s = '' RETURNING 1),
    saved AS (INSERT INTO scores (game_id, player_key, hole, score, updated_by) SELECT ${g.id}, k, h, s, ${me.id} FROM ch WHERE s <> ''
      ON CONFLICT (game_id, player_key, hole) DO UPDATE SET score = EXCLUDED.score, updated_by = EXCLUDED.updated_by, updated_at = NOW() RETURNING 1)
    SELECT (SELECT COUNT(*) FROM gone) + (SELECT COUNT(*) FROM saved) AS n`;
  return scoresAnswer(g, me, body.ch, body.sc, { saved: ok.size, refused });
});

// An organiser reopens one player's round, so their scores can be changed and the round closed again
route("POST", "/games/:id/rounds/:key/reopen", async ({ me }, id, key) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  notClosed(g);
  const p = await playerByKey(g, key);
  if (!p.closed) fail(400, `${p.name}’s round isn’t closed.`);
  if (p.member) await db().sql`UPDATE bookings SET round_closed_at = NULL, round_closed_by = NULL, card = NULL, card_points = NULL, club_points = NULL, hole_points = NULL, updated_at = NOW()
    WHERE game_id = ${g.id} AND member_id = ${p.id}`;
  else await db().sql`UPDATE guests SET round_closed_at = NULL, round_closed_by = NULL, card = NULL, card_points = NULL, club_points = NULL, hole_points = NULL WHERE game_id = ${g.id} AND id = ${p.id}`;
  return json({ ok: true });
});

// An organiser closes the round for everyone: every player's round closes, and the points the phones sent become
// the final points (for anyone without final points yet), ready to check and change. A round no phone closed gets
// its card from the scores shared between the phones, and its points when all 18 holes have a score (cardsFromScores).
route("POST", "/games/:id/close-round", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  canScore(g);
  if (g.round_closed_at) fail(400, "The round is already closed.");
  const filled = JSON.stringify(await cardsFromScores(g));
  // The event keeps the tie-break methods and stroke indexes it's closed with, so changing them later doesn't move its places
  const ties = JSON.stringify({ methods: await tieSetting(), si: g.course_si || null });
  await db().sql`WITH f AS (SELECT * FROM jsonb_to_recordset(${filled}::jsonb) AS x(member boolean, id int, card jsonb, points int, hole_points jsonb)),
    ug AS (UPDATE games SET round_closed_at = NOW(), round_closed_by = ${me.id}, tie_break = ${ties}::jsonb, cards = NULL, updated_at = NOW() WHERE id = ${g.id} RETURNING 1),
    ub AS (UPDATE bookings SET round_closed_by = CASE WHEN round_closed_at IS NULL THEN ${me.id}::int ELSE round_closed_by END,
        card = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.card FROM f WHERE f.member AND f.id = bookings.member_id), card) ELSE card END,
        card_points = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.points FROM f WHERE f.member AND f.id = bookings.member_id), card_points) ELSE card_points END,
        hole_points = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.hole_points FROM f WHERE f.member AND f.id = bookings.member_id), hole_points) ELSE hole_points END,
        round_closed_at = COALESCE(round_closed_at, NOW()),
        points = COALESCE(points, card_points, CASE WHEN round_closed_at IS NULL THEN (SELECT f.points FROM f WHERE f.member AND f.id = bookings.member_id) END),
        play_index = COALESCE(play_index, (SELECT m.handicap_index FROM members m WHERE m.id = bookings.member_id))
      WHERE game_id = ${g.id} AND answer = 'yes' RETURNING 1),
    ux AS (UPDATE guests SET round_closed_by = CASE WHEN round_closed_at IS NULL THEN ${me.id}::int ELSE round_closed_by END,
        card = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.card FROM f WHERE NOT f.member AND f.id = guests.id), card) ELSE card END,
        card_points = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.points FROM f WHERE NOT f.member AND f.id = guests.id), card_points) ELSE card_points END,
        hole_points = CASE WHEN round_closed_at IS NULL THEN COALESCE((SELECT f.hole_points FROM f WHERE NOT f.member AND f.id = guests.id), hole_points) ELSE hole_points END,
        round_closed_at = COALESCE(round_closed_at, NOW()),
        points = COALESCE(points, card_points, CASE WHEN round_closed_at IS NULL THEN (SELECT f.points FROM f WHERE NOT f.member AND f.id = guests.id) END)
      WHERE game_id = ${g.id} RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ux) AS n`;
  // Its cards are saved now, with the course as it is today (migration 0056). The round is closed either way: if this
  // fails, they're saved the first time they're looked at.
  try { await savedCards([await gameById(g.id)]); } catch (e) { console.error(e); }
  return json({ ok: true });
});

// An organiser reopens the round for everyone: results can't be changed until it's closed again. Players' own
// rounds stay closed (reopen them one by one), and the results entered so far stay.
route("POST", "/games/:id/reopen-round", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  me = forGame(me, g); need(me, "organiser");
  if (!g.round_closed_at) fail(400, "The round isn’t closed.");
  await db().sql`UPDATE games SET round_closed_at = NULL, round_closed_by = NULL, tie_break = NULL, cards = NULL, updated_at = NOW() WHERE id = ${g.id}`;
  return json({ ok: true });
});

// Match play over 18 holes, given who won each hole ("A", "B", "H", or null for a hole not played by both), as the
// scoring app's playStatus(): once a side leads by more holes than are left, the match is decided. The holes count in the
// order they were played, from the group's starting hole (start, 1 to 18) round to the one before it.
function playResult(wins, start = 1) {
  let a = 0, b = 0, played = 0;
  for (let i = 0; i < 18; i++) {
    const w = wins[(start - 1 + i) % 18];
    if (!w) continue;
    if (w === "A") a++; else if (w === "B") b++;
    played++;
    if (Math.abs(a - b) > 18 - played) break;
  }
  const diff = a - b, rem = 18 - played, up = Math.abs(diff), lead = diff > 0 ? "A" : diff < 0 ? "B" : null;
  if (!played) return { short: "", winner: null, lead: null, final: false, played };
  if (!diff) return { short: "AS", winner: played === 18 ? "H" : null, lead: null, final: played === 18, played };
  if (up > rem || played === 18) return { short: rem ? `${up}&${rem}` : `${up} up`, winner: lead, lead, final: true, played };
  return { short: `${up} up`, winner: null, lead, final: false, played };
}
// A player's Playing Handicap in an event (Golf NZ, World Handicap System): Handicap Index × Slope ÷ 113 + (Course
// Rating − Par) of the tee they play, rounded, plus any final-game strokes (courseHcp()); then the event's handicap
// allowance of it, rounded (100% unless the event says otherwise). It's the strokes they get on the card, as the
// scoring app gives them. null in a shared-ball game (team handicaps), without a Handicap Index or on a tee without
// its ratings. playingSetup() reads what every player in the event shares; playingOf() is one player's.
async function playingSetup(g, tees = null) {
  const t = tees || await teesFor(g), shared = FORMAT_ALLOW[g.format] === undefined;
  return playingSetupOf(g, t.course, g.final && !shared ? await adjustmentsBefore(+g.play_date.slice(0, 4), g.play_date) : new Map());
}
// The same from a course row already read (as teesFor() gives its tees) and the final-game strokes (a Map, empty outside it)
function playingSetupOf(g, course, adjust) {
  const ids = course ? course.tees.map((x) => x.id) : TEES, usual = course ? course.usual_tee : "";
  return {
    course, shared: FORMAT_ALLOW[g.format] === undefined, allow: g.allowance ?? 100, adjust,
    teeOf: (...ts) => { const id = ts.find((x) => x && ids.includes(x)) || usual; return course ? course.tees.find((x) => x.id === id) || null : null; }
  };
}
function playingOf(ps, g, p) {
  const tee = ps.teeOf(p.tee, g.tee), adjust = p.memberId ? ps.adjust.get(p.memberId) || 0 : 0;
  const ch = ps.shared ? null : courseHcp(p.index, tee, adjust);
  return { tee, adjust, courseHcp: ch, hcp: ch === null ? null : Math.round(ch * ps.allow / 100) };
}
// The individual games, which can add singles match play (the scoring app's grp "ind")
const IND_FORMATS = ["stroke", "stableford", "modsf", "parbogey", "maxscore"];
// A previous round's cards, as the scoring app shows them: each player's scores hole by hole (the card their round
// closed with, else the scores shared between the phones), the strokes they received and each hole's Stableford points
// (the ones the phone sent, else worked out); the singles match play, when the event has it (Blue's first player in
// each match against Red's first, and so on, knockout opponents first; full course handicap, off the lower of the
// two; a pickup loses the hole). Read them with savedCards(), which keeps them once the round is closed for everyone;
// the knockout matches decided in the event are knockoutDecidedIn()
// (pre: { yes, guests, scores } already read, as tourBoards() does for several events at once)
const roundPlayers = (ids) => db().sql`SELECT b.game_id, m.id, m.name, m.handicap_index, b.play_index, b.team, b.match_no, b.group_pos, b.tee, b.card, b.hole_points
    FROM bookings b JOIN members m ON m.id = b.member_id WHERE b.game_id = ANY(${ids}::int[]) AND b.answer = 'yes' ORDER BY LOWER(m.name), m.id`;
async function roundCards(g, pre = null) {
  const ps = await playingSetup(g), course = ps.course, shared = ps.shared, allow = ps.allow;
  const par = course ? course.par.map(Number) : null, si = course ? course.si.map(Number) : null, siOk = !!si && siValid(si);
  const { yes, guests, scores } = pre || { yes: await roundPlayers([g.id]), guests: await guestsOf(g.id), scores: await scoresOf(g.id) };
  const people = inGroupOrder([
    ...yes.map((r) => ({ key: "m" + r.id, id: r.id, member: true, name: r.name, index: r.play_index ?? r.handicap_index, team: r.team, matchNo: r.match_no, groupPos: groupPosOf(r), tee: r.tee, card: r.card, hp: r.hole_points })),
    ...guests.map((x) => ({ key: "g" + x.id, id: x.id, member: false, name: x.name, index: x.handicap_index, team: x.team, matchNo: x.match_no, groupPos: groupPosOf(x), tee: x.tee, card: x.card, hp: x.hole_points }))
  ]);
  const players = [];
  for (const p of people) {
    const side = p.team === "blue" ? "A" : p.team === "red" ? "B" : "";
    const ball = shared ? (p.matchNo && side ? "T" + p.matchNo + side : "") : p.key;
    const card = Array.isArray(p.card) && p.card.length === 18 ? p.card.map(String) : ball && scores[ball] ? scores[ball] : null;
    p.now = card; // for groupMatches()
    if (!card || card.every((v) => v === "")) continue;
    const { tee, courseHcp: ch, hcp, adjust } = playingOf(ps, g, { index: p.index, tee: p.tee, memberId: p.member ? p.id : null });
    const strokes = card.map((_, i) => (hcp !== null && siOk ? strokesOn(hcp, si[i]) : 0));
    const holePoints = Array.isArray(p.hp) && p.hp.length === 18 ? p.hp
      : par && par.every((x) => x >= 3) && !shared ? card.map((v, i) => (v === "" ? null : v === "P" ? 0 : Math.max(0, 2 + par[i] + strokes[i] - parseInt(v, 10)))) : null;
    // hcp is the Playing Handicap the card was scored off; how it was worked out: the index, the tee's ratings, any final-game strokes
    // start: the hole their group started on
    players.push({ key: p.key, name: p.name, guest: !p.member, team: p.team, matchNo: p.matchNo, start: p.matchNo ? groupStart(g, p.matchNo).hole : 1, hcp, courseHcp: ch, card, strokes, holePoints,
      index: shared || indexNum(p.index) === null ? null : (indexNum(p.index) < 0 ? "+" : "") + Math.abs(indexNum(p.index)).toFixed(1), tee: tee && !shared ? { name: tee.name, cr: tee.cr, slope: tee.slope, par: tee.par } : null, adjust });
  }
  // Singles match play, in each match the organiser placed players in
  const singles = [];
  if (g.match_play && IND_FORMATS.includes(g.format)) {
    const rivals = await knockoutRivals(g), byKey = new Map(players.map((p) => [p.key, p]));
    const placed = people.filter((p) => p.matchNo && (p.team === "blue" || p.team === "red"));
    for (const m of [...new Set(placed.map((p) => p.matchNo))].sort((x, y) => x - y)) {
      const a = placed.filter((p) => p.matchNo === m && p.team === "blue"), b = placed.filter((p) => p.matchNo === m && p.team === "red");
      const used = new Set(), pairs = [];
      for (const x of a) {
        const o = x.member ? rivals.get(x.id) : null, y = o ? b.find((z) => z.member && z.id === o) : null;
        if (y && !used.has(y.key)) { pairs.push([x, y, true]); used.add(x.key); used.add(y.key); }
      }
      const ra = a.filter((x) => !used.has(x.key)), rb = b.filter((x) => !used.has(x.key));
      for (let i = 0; i < Math.min(ra.length, rb.length); i++) pairs.push([ra[i], rb[i], false]);
      pairs.sort((x, y) => a.indexOf(x[0]) - a.indexOf(y[0]));
      for (const [x, y, ko] of pairs) {
        const pa = byKey.get(x.key), pb = byKey.get(y.key);
        const hs = [pa ? pa.courseHcp : null, pb ? pb.courseHcp : null], known = hs.filter((v) => v !== null), low = known.length ? Math.min(...known) : 0;
        const gets = hs.map((v) => (v === null ? null : v - low));
        const { strokes, holes } = singlesHoles(pa ? pa.card : null, pb ? pb.card : null, gets, si, siOk, par);
        const start = groupStart(g, m).hole;
        singles.push({ match: m, start, knockout: ko, a: x.key, b: y.key, names: [x.name, y.name], cards: [pa ? pa.card : null, pb ? pb.card : null],
          hcps: gets, strokes, holes, result: playResult(holes, start) });
      }
    }
  }
  return { course: course ? { par, si } : null, allowance: shared ? null : allow, shared, players, singles, teamMatches: groupMatches(g, ps, people, singles) };
}
/* The Blue v Red matches of an event, for a tour's standings (December 2026, the owner asked): in each group, Blue's
   side against Red's, hole by hole, as the scoring app's engine works them out (sideHole(), cmpSides(), matchStatus()):
   keep them in step, with its settings for each format (MATCH_COUNT, how many scores count a hole, and SHARED_PCT, the
   team handicap's percentages, lowest handicap first). In an individual game, each singles is a match when singles match
   play is on; without it there are none (kind "none").
   Answers { kind, list, unplaced }: kind "hand" when the club can't work the results out (two formats, Skins, Vegas, or a
   course typed by hand), so an organiser enters them; unplaced, how many players aren't in a match.
   A match: { match, start, a, b (Blue's and Red's players, { key, name }), result (playResult(), null by hand) }. */
const MATCH_COUNT = { two_stc: 2, better_ball: 1, best_balls: 2, yellow: 2, shamble: 2, singles: 1, nassau: 1 };
const SCRAMBLE_PCT = { 2: [35, 15], 3: [30, 20, 10], 4: [25, 20, 15, 10] };
const SHARED_PCT = { foursomes: { 2: [50, 50] }, greensomes: { 2: [60, 40] }, chapman: { 2: [60, 40] }, scramble: SCRAMBLE_PCT, texas: SCRAMBLE_PCT };
function groupMatches(g, ps, people, singles) {
  const who = (p) => ({ key: p.key, name: p.name }), byKey = new Map(people.map((p) => [p.key, p]));
  const done = (kind, list) => ({ kind, list, unplaced: kind === "none" ? 0 : people.length - list.reduce((n, m) => n + m.a.length + m.b.length, 0) });
  const ind = IND_FORMATS.includes(g.format) && !g.back_format;
  if (ind && !g.match_play) return done("none", []);
  if (ind) return done("", singles.map((s) => ({ match: s.match, start: s.start, a: [who(byKey.get(s.a))], b: [who(byKey.get(s.b))], result: s.result })));
  const course = ps.course, par = course ? course.par.map(Number) : [], si = course ? course.si.map(Number) : [];
  const known = !g.back_format && basisOf(g) && siValid(si) && par.length === 18 && par.every((x) => x >= 3);
  const points = basisOf(g) === "stableford", count = MATCH_COUNT[g.format], pct = SHARED_PCT[g.format], list = [];
  const val = (raw, strokes, i) => {
    if (raw === "P") return points ? 0 : null;
    const net = parseInt(raw, 10) - strokesOn(strokes, si[i]);
    return points ? Math.max(0, 2 - (net - par[i])) : net;
  };
  // Best first, for the basis
  const order = (x, y) => (points ? y - x : x - y);
  for (const n of [...new Set(people.filter((p) => p.matchNo && p.team).map((p) => p.matchNo))].sort((x, y) => x - y)) {
    const sides = ["blue", "red"].map((t) => people.filter((p) => p.matchNo === n && p.team === t));
    if (!sides[0].length || !sides[1].length) continue; // nobody to play
    const start = groupStart(g, n).hole, m = { match: n, start, a: sides[0].map(who), b: sides[1].map(who), result: null };
    list.push(m);
    if (!known) continue;
    // Match play is off the lowest handicap in the match
    const hcps = pct
      ? sides.map((s) => {
        const chs = s.map((p) => courseHcp(p.index, ps.teeOf(p.tee, g.tee), 0)).sort((x, y) => x - y), share = pct[s.length];
        return [chs.includes(null) || !share ? null : Math.round(chs.reduce((sum, c, i) => sum + c * (share[i] || 0) / 100, 0))];
      })
      : sides.map((s) => s.map((p) => playingOf(ps, g, { index: p.index, tee: p.tee, memberId: p.member ? p.id : null }).hcp));
    const all = hcps.flat().filter((x) => x !== null), low = all.length ? Math.min(...all) : 0;
    const off = hcps.map((s) => s.map((x) => (x === null ? 0 : x - low)));
    const cards = sides.map((s) => (pct ? [(s.find((p) => p.now) || {}).now || null] : s.map((p) => p.now || null)));
    const hole = (t, i) => {
      const cs = cards[t];
      if (cs.some((c) => !c || c[i] === "")) return null;
      const vals = cs.map((c, k) => val(c[i], off[t][k], i));
      if (pct) return { missing: vals[0] === null ? 1 : 0, sum: vals[0] };
      let take = [], pool = vals, need = Math.min(count, vals.length);
      // The yellow ball, a player in turn, must count
      if (g.format === "yellow") { const y = i % vals.length; take = [vals[y]]; pool = vals.filter((_, k) => k !== y); need--; }
      take = take.concat(pool.filter((v) => v !== null).sort(order).slice(0, need));
      const got = take.filter((v) => v !== null);
      return { missing: Math.min(count, vals.length) - got.length, sum: got.length ? got.reduce((x, y) => x + y, 0) : null };
    };
    m.result = playResult(Array.from({ length: 18 }, (_, i) => {
      const a = hole(0, i), b = hole(1, i);
      if (!a || !b) return null;
      if (a.missing !== b.missing) return a.missing < b.missing ? "A" : "B";
      if (a.sum === b.sum) return "H";
      if (a.sum === null || b.sum === null) return a.sum === null ? "B" : "A";
      return order(a.sum, b.sum) < 0 ? "A" : "B";
    }), start);
  }
  return done(known ? "" : "hand", list);
}
// A singles hole by hole, as the scoring app's singlesHole(): the strokes each player gets on each hole (gets: their
// course handicap less the lower of the two, null without one) by stroke index, then who won each hole on net scores
// ("A", "B", "H", or null for a hole not played by both); a pickup loses the hole, two halve it
// (on Stableford points since December 2026, the owner's rule: the most points off those strokes wins the hole, so two scores
// worth nothing halve it, and a pickup is 0; on net scores only where the course has no par for every hole)
function singlesHoles(ca, cb, gets, si, siOk, par) {
  const points = !!par && par.length === 18 && par.every((x) => x >= 3);
  const strokes = gets.map((v) => Array.from({ length: 18 }, (_, i) => (v !== null && siOk ? strokesOn(v, si[i]) : 0)));
  const holes = Array.from({ length: 18 }, (_, i) => {
    const va = ca ? ca[i] : "", vb = cb ? cb[i] : "";
    if (!va || !vb) return null;
    if (points) {
      const [a, b] = [va, vb].map((v, k) => (v === "P" ? 0 : Math.max(0, 2 + par[i] + strokes[k][i] - parseInt(v, 10))));
      return a > b ? "A" : b > a ? "B" : "H";
    }
    const na = va === "P" ? null : parseInt(va, 10) - strokes[0][i], nb = vb === "P" ? null : parseInt(vb, 10) - strokes[1][i];
    if (na === null && nb === null) return "H";
    if (na === null) return "B";
    if (nb === null) return "A";
    return na < nb ? "A" : nb < na ? "B" : "H";
  });
  return { strokes, holes };
}
// A knockout pair's match as the club works it out from their two closed cards (December 2026, from the code review:
// the winner the phone sent was taken as it came): the singles maths, full course handicap off the lower of the two,
// in the order their group played. { winner: a member id or null (all square), short: "3&2", "1 up" or "AS", name }, or
// null where the club can't (a shared-ball game, a course typed by hand or without stroke indexes, a card short of 18).
async function knockoutByCards(g, ids) {
  if (FORMAT_ALLOW[g.format] === undefined) return null;
  const ps = await playingSetup(g);
  const si = ps.course ? ps.course.si.map(Number) : null;
  if (!si || !siValid(si)) return null;
  const rows = await db().sql`SELECT b.member_id, b.card, b.tee, b.match_no, COALESCE(b.play_index, m.handicap_index) AS idx, m.name
    FROM bookings b JOIN members m ON m.id = b.member_id WHERE b.game_id = ${g.id} AND b.member_id IN (${ids[0]}, ${ids[1]})`;
  const [pa, pb] = ids.map((id) => rows.find((r) => r.member_id === id));
  const full = (r) => r && Array.isArray(r.card) && r.card.length === 18 && r.card.every((v) => /^([1-9]|1[0-5]|P)$/.test(String(v)));
  if (!full(pa) || !full(pb)) return null;
  const hs = [pa, pb].map((r) => playingOf(ps, g, { index: r.idx, tee: r.tee, memberId: r.member_id }).courseHcp);
  const known = hs.filter((v) => v !== null), low = known.length ? Math.min(...known) : 0;
  const { holes } = singlesHoles(pa.card.map(String), pb.card.map(String), hs.map((v) => (v === null ? null : v - low)), si, true, ps.course.par.map(Number));
  const r = playResult(holes, pa.match_no ? groupStart(g, pa.match_no).hole : 1);
  const winner = r.winner === "A" ? ids[0] : r.winner === "B" ? ids[1] : null;
  return { winner, short: r.short, name: winner === ids[0] ? pa.name : winner === ids[1] ? pb.name : "" };
}
// The knockout matches whose result came from an event (read each time: an organiser can still touch a result up on
// the knockout page, so they aren't part of the saved cards)
async function knockoutDecidedIn(g) {
  return (await db().sql`SELECT km.round, km.winner, km.score, d.name AS division, ea.name AS a, eb.name AS b,
      (SELECT COUNT(*)::int FROM knockout_matches x WHERE x.division_id = km.division_id AND x.round = km.round) AS in_round
    FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id
    LEFT JOIN knockout_entries ea ON ea.id = km.player_a LEFT JOIN knockout_entries eb ON eb.id = km.player_b
    WHERE km.game_id = ${g.id} AND km.winner IS NOT NULL ORDER BY d.position, km.round, km.slot`)
    .map((r) => ({ division: r.division, round: roundName(r.in_round, r.round), a: r.a || "", b: r.b || "", winner: r.winner, score: r.score || "" }));
}
// The cards of events closed for everyone (games: rows with GAME_COLUMNS), as a Map of game id to roundCards(): the
// copy saved when the round closed (games.cards, migration 0056), else worked out now and saved, once an event, so a
// course edited later doesn't change them and Match Play, Call Outs and My Golf don't work them out on every view. An
// event not closed for everyone is worked out each time and not saved. Saving only fills an empty copy of a round
// still closed, so a round made active meanwhile isn't given one.
async function savedCards(games) {
  const out = new Map();
  if (!games.length) return out;
  const rows = await db().sql`SELECT id, cards, round_closed_at FROM games WHERE id = ANY(${games.map((g) => g.id)}::int[])`;
  await Promise.all(games.map(async (g) => {
    const r = rows.find((x) => x.id === g.id);
    if (r && r.round_closed_at && r.cards) return out.set(g.id, r.cards);
    const c = await roundCards(g);
    if (r && r.round_closed_at) await db().sql`UPDATE games SET cards = ${JSON.stringify(c)}::jsonb WHERE id = ${g.id} AND round_closed_at IS NOT NULL AND cards IS NULL`;
    out.set(g.id, c);
  }));
  return out;
}

// A previous round's cards (everyone signed in, like its results): each player's scores hole by hole, the singles
// match play and the knockout matches decided in it
route("GET", "/games/:id/cards", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  await seeGame(me, g);
  if (!g.round_closed_at) fail(400, "The cards show once the round is closed for everyone.");
  const [cards, knockout] = await Promise.all([savedCards([g]).then((m) => m.get(g.id)), knockoutDecidedIn(g)]);
  return json({ ...cards, knockout });
});

// Previous rounds for a year (?year=2026, this year if left out): games whose round an organiser has closed for
// everyone, newest first, with the winners, how many members have a position yet, and your own place
route("GET", "/rounds", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const { year, from, to } = yearRange(url, today);
  const games = await db().sql`SELECT ${gameColumns()},
      (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id) AS guest_count
    FROM games g WHERE g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND NOT g.social AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date
    ORDER BY g.play_date DESC, g.tee_time DESC, g.id DESC`;
  const rows = await db().sql`SELECT b.game_id, b.member_id, b.points, b.place_override, b.hole_points, b.play_index, m.handicap_index, m.name FROM bookings b
    JOIN members m ON m.id = b.member_id JOIN games g ON g.id = b.game_id
    WHERE b.answer = 'yes' AND g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND NOT g.social AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date`;
  const setting = await tieSetting();
  return json({
    year, today,
    rounds: games.map((g) => {
      const list = placeInDivisions(placeInGame(rows.filter((r) => r.game_id === g.id), (r) => r.place_override, tiesOf(g, setting)), g, (r) => r.play_index ?? r.handicap_index);
      const mine = list.find((r) => r.member_id === me.id);
      return {
        ...gameOut(g), members: list.length, guestCount: g.guest_count, given: list.filter((r) => r.placeSet).length, ...winnersOf(list),
        divisionWinners: divisionWinners(list, g),
        mine: mine ? { place: mine.place, points: mine.points, ...(mine.division ? { division: mine.division, divisionPlace: mine.divisionPlace } : {}) } : null
      };
    })
  });
});

// Past results from a spreadsheet the club page has read (organisers): events played before the app was used, with
// each member's finishing position. { events: [{ date, course, name, major, results: [{ row, name, place, memberId }] }], add }
// Each event comes back with existing (the id of an event already in the app on that day at that course: it's left out)
// and why (what's wrong with it, if anything), and each result with status: ok (memberId is the member: the one the
// organiser chose, else the member with that name, ignoring capitals, spaces and accents), choose (no member, or two,
// have that name) or problem (why says what). With add true, the events that are ready are added as Stableford events,
// closed, with their round closed for everyone and each member's position, so they count for the club champs straight
// away. Players who aren't members are left out, as guests would be.
const MAX_PAST_EVENTS = 100, MAX_PAST_RESULTS = 300;
const plainName = (s) => nameKey(String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
route("POST", "/rounds/import", async ({ me, body }) => {
  need(me, "organiser");
  const list = body.events;
  if (!Array.isArray(list) || !list.length) fail(400, "There are no results in the spreadsheet.");
  if (list.length > MAX_PAST_EVENTS) fail(400, `That’s more than ${MAX_PAST_EVENTS} events. Add them in smaller groups.`);
  const members = await db().sql`SELECT id, name FROM members WHERE status <> 'removed' ORDER BY LOWER(name), id`;
  const byId = new Map(members.map((m) => [m.id, m])), byName = new Map();
  for (const m of members) { const k = plainName(m.name); byName.set(k, byName.has(k) ? null : m); } // null: two members have it
  const courses = await db().sql`SELECT id, name FROM courses`;
  const games = await db().sql`SELECT id, course, to_char(play_date, 'YYYY-MM-DD') AS play_date FROM games WHERE status <> 'cancelled' AND NOT social`;
  const today = nzToday(), keys = new Set();
  const events = list.map((raw) => {
    const e = raw && typeof raw === "object" ? raw : {};
    const out = { date: "", course: "", courseId: null, name: "", major: false, existing: null, why: "", results: [] };
    try {
      out.date = vDate(e.date);
      if (out.date > today) fail(400, "That date hasn’t happened yet.");
      out.course = str(e.course, 60, "Course");
      if (!out.course) fail(400, "Enter the course.");
      out.name = str(e.name, 80, "Event name");
      out.major = e.major === true;
      if (!Array.isArray(e.results) || !e.results.length) fail(400, "Nobody played in it.");
      if (e.results.length > MAX_PAST_RESULTS) fail(400, `That’s more than ${MAX_PAST_RESULTS} players.`);
    } catch (x) {
      if (!(x instanceof HttpError)) throw x;
      out.why = x.message;
      return out;
    }
    const c = courses.find((x) => x.name.toLowerCase() === out.course.toLowerCase());
    if (c) { out.course = c.name; out.courseId = c.id; }
    const key = out.date + "|" + out.course.toLowerCase();
    if (keys.has(key)) { out.why = "The same day and course as another event in the list."; return out; }
    keys.add(key);
    const there = games.find((g) => g.play_date === out.date && g.course.toLowerCase() === out.course.toLowerCase());
    if (there) out.existing = there.id;
    const seen = new Map();
    out.results = e.results.map((raw2, i) => {
      const r = raw2 && typeof raw2 === "object" ? raw2 : {};
      const row = Number.isInteger(r.row) && r.row > 0 ? r.row : i + 1;
      const res = { row, name: String(r.name ?? "").trim().slice(0, 80), place: null, status: "problem", memberId: null, memberName: "", why: "" };
      const t = String(r.place ?? "").trim();
      if (!/^\d{1,3}$/.test(t) || +t < 1 || +t > 500) return { ...res, why: "Enter the position as a whole number, for example 3." };
      res.place = +t;
      let m;
      if (r.memberId !== undefined && r.memberId !== null) {
        m = Number.isInteger(r.memberId) ? byId.get(r.memberId) : undefined;
        if (!m) return { ...res, why: "That member isn’t on the list any more." };
      } else {
        if (!res.name) return { ...res, why: "Enter the player’s name." };
        m = byName.get(plainName(res.name));
        if (m === null) return { ...res, status: "choose", why: "Two members have this name: choose which one played." };
        if (!m) return { ...res, status: "choose", why: "No member has this name: choose who it is, or leave them out." };
      }
      if (seen.has(m.id)) return { ...res, why: `${m.name} is in this event already, at row ${seen.get(m.id)}.` };
      seen.set(m.id, row);
      return { ...res, status: "ok", memberId: m.id, memberName: m.name };
    });
    return out;
  });
  if (body.add !== true) return json({ events, members: members.map((m) => ({ id: m.id, name: m.name })) });
  let added = 0, results = 0;
  for (const e of events) {
    const people = e.results.filter((r) => r.status === "ok").map((r) => ({ m: r.memberId, p: r.place }));
    if (e.why || e.existing || !people.length) continue;
    await db().sql`WITH g AS (
        INSERT INTO games (name, major, course, course_id, play_date, format, status, round_closed_at, round_closed_by, tie_break, created_by)
        VALUES (${e.name}, ${e.major}, ${e.course}, ${e.courseId}, ${e.date}, 'stableford', 'closed', NOW(), ${me.id}, ${JSON.stringify({ methods: await tieSetting(), si: null })}::jsonb, ${me.id}) RETURNING id)
      INSERT INTO bookings (game_id, member_id, answer, place_override, round_closed_at, round_closed_by, updated_by)
      SELECT g.id, x.m, 'yes', x.p, NOW(), ${me.id}, ${me.id} FROM g, jsonb_to_recordset(${JSON.stringify(people)}::jsonb) AS x(m INTEGER, p INTEGER)`;
    added++;
    results += people.length;
  }
  return json({ events, added, results });
});

// The club champs leaderboard for a year (?year=2026, this year if left out), and the winners of every game.
// Only previous rounds count: games whose round an organiser has closed for everyone. In each, members are in the
// position an organiser gave them (until any is given, placed by Stableford points and the event's tie-breaks, sharing the
// higher place when still level) and earn that place's points from the year's points table, from the Major column for a Major
// (split between those who share the place when the event's tie-breaks say so, pointsShared()). A member's
// best games count (7 unless the admin changed it), their average is that total divided by the same number, and they
// qualify after playing enough games (5): the year's club champs rules, champsRulesFor().
// Cancelled games, golf tour games and guests don't count.
// The standings for a year from its games played before the day `before` ('YYYY-MM-DD'), or all of them when it's null
// The Pink Scooter award (December 2026, the owner asked): in each event, the full member (membership 'full') who
// finishes last overall, not in a division, by the event's finishing order (the positions an organiser gives, else the
// Stableford points and tie-breaks, placeInGame()); players level in last place each get it. list is the event's
// members with a place, each with membership; answers the ones who get it. One point each on the Pink Scooter board.
function pinkShooters(list) {
  const full = list.filter((r) => r.membership === "full" && r.place);
  const last = Math.max(0, ...full.map((r) => r.place));
  return full.filter((r) => r.place === last);
}
// The club champs' rules for a year (migration 0050, the admin's on Admin › Club champs): its own, else the latest earlier
// year's. bestOf: games that count, minGames: games to qualify, pink: the Pink Scooter's points, in hundredths.
async function champsRulesFor(year) {
  const r = (await db().sql`SELECT year, best_of, min_games, pink_points FROM champs_rules WHERE year <= ${+year} ORDER BY year DESC LIMIT 1`)[0];
  return { fromYear: r.year, bestOf: r.best_of, minGames: r.min_games, pink: r.pink_points };
}
async function champsFor(year, meId, before) {
  const from = `${year}-01-01`, to = before ? addDays(before, -1) : `${year}-12-31`;
  const games = await db().sql`SELECT id, name, major, tour, format, to_char(play_date, 'YYYY-MM-DD') AS play_date, round_closed_at, final, divisions, tie_break FROM games
    WHERE play_date >= ${from}::date AND play_date <= ${to}::date AND status <> 'cancelled' AND NOT social ORDER BY play_date, tee_time, id`;
  const rows = await db().sql`SELECT b.game_id, b.member_id, b.points, b.place_override, b.hole_points, b.play_index, m.handicap_index, m.name, m.membership FROM bookings b
    JOIN members m ON m.id = b.member_id JOIN games g ON g.id = b.game_id
    WHERE b.answer = 'yes' AND (b.points IS NOT NULL OR b.place_override IS NOT NULL) AND g.status <> 'cancelled' AND g.round_closed_at IS NOT NULL AND NOT g.social
      AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date`;
  const [table, won, setting, rules] = await Promise.all([pointsTableFor(year), challengeWins(games.map((g) => g.id)), tieSetting(), champsRulesFor(year)]);
  // A member's line on a leaderboard, earning the points for a place in an event, plus their challenge wins' points
  // (n: how many share the place)
  const add = (board, g, r, place, n) => {
    const p = board.get(r.member_id) || { memberId: r.member_id, name: r.name, me: r.member_id === meId, scores: [], majors: 0, wins: 0, stableford: 0 };
    p.scores.push(pointsShared(table, g.major, place, n, tiesOf(g, setting).split) + (won.get(g.id + ":" + r.member_id) || 0));
    p.stableford += r.points ?? 0;
    if (g.major) p.majors++;
    if (place === 1) p.wins++;
    board.set(r.member_id, p);
  };
  const byMember = new Map(), byDivision = new Map(); // division name → its board
  const pinkBoard = new Map(); // member → their Pink Scooter awards
  const gamesOut = games.map((g) => {
    const list = placeInDivisions(placeInGame(rows.filter((r) => r.game_id === g.id), (r) => r.place_override, tiesOf(g, setting)).filter((r) => r.place !== null), g, (r) => r.play_index ?? r.handicap_index);
    const pink = g.tour ? [] : pinkShooters(list);
    for (const r of pink) {
      const p = pinkBoard.get(r.member_id) || { memberId: r.member_id, name: r.name, me: r.member_id === meId, awards: 0 };
      p.awards++;
      pinkBoard.set(r.member_id, p);
    }
    if (!g.tour) {
      // the boards in the order the events list their divisions
      for (const d of Array.isArray(g.divisions) ? g.divisions : []) if (!byDivision.has(d.name)) byDivision.set(d.name, new Map());
      for (const r of list) {
        add(byMember, g, r, r.place, list.filter((x) => x.place === r.place).length);
        if (!r.division) continue;
        if (!byDivision.has(r.division)) byDivision.set(r.division, new Map());
        add(byDivision.get(r.division), g, r, r.divisionPlace, list.filter((x) => x.division === r.division && x.divisionPlace === r.divisionPlace).length);
      }
    }
    return {
      id: g.id, name: g.name, major: g.major, tour: g.tour, format: g.format, backFormat: g.back_format ?? "", playDate: g.play_date, roundClosed: !!g.round_closed_at, final: !!g.final,
      entered: list.length, ...winnersOf(list), divisionWinners: divisionWinners(list, g), pinkShooter: pink.map((r) => r.name)
    };
  });
  const pinkList = placeByPoints([...pinkBoard.values()], (p) => p.awards).sort((a, b) => b.awards - a.awards || a.name.localeCompare(b.name))
    .map((p) => ({ ...p, points: p.awards * rules.pink / 100 }));
  return { table, rules, players: standingsOf(byMember, rules), games: gamesOut, pink: pinkList,
    divisions: [...byDivision.entries()].filter(([, board]) => board.size).map(([name, board]) => ({ name, players: standingsOf(board, rules) })) };
}
// A leaderboard from each member's points for their places: their best games (rules.bestOf), in hundredths, and the average
// is that total divided by the same number, to two decimal places. Qualified members by place (level totals share it),
// then the others.
function standingsOf(board, rules) {
  const all = [...board.values()].map(({ scores, ...p }) => {
    const best = scores.slice().sort((a, b) => b - a).slice(0, rules.bestOf);
    const total = best.reduce((sum, x) => sum + x, 0);
    return { ...p, games: scores.length, counted: best.length, qualified: scores.length >= rules.minGames,
      hundredths: total, total: total / 100, average: Math.round(total / rules.bestOf) / 100 };
  });
  const byTotal = (a, b) => b.hundredths - a.hundredths || a.name.localeCompare(b.name);
  const qualified = placeByPoints(all.filter((p) => p.qualified), (p) => p.hundredths).sort(byTotal);
  const notYet = all.filter((p) => !p.qualified).map((p) => ({ ...p, place: null })).sort(byTotal);
  return [...qualified, ...notYet].map(({ hundredths, ...p }) => p);
}

// The final game's handicap adjustments for a year (see migration 0015): its own table or the latest earlier year's.
// strokes is the extra strokes for rank 1, 2, 3 and so on.
async function adjustTableFor(year) {
  const rows = await db().sql`SELECT year, place, strokes FROM adjust_table
    WHERE year = (SELECT MAX(year) FROM adjust_table WHERE year <= ${+year}) ORDER BY place`;
  return { fromYear: rows.length ? rows[0].year : null, strokes: rows.map((r) => r.strokes) };
}
// The year's final game, if an organiser has marked one (not cancelled), leaving out event exceptId
async function finalGameOf(year, exceptId = 0) {
  const rows = await db().sql`SELECT id, name, to_char(play_date, 'YYYY-MM-DD') AS play_date FROM games
    WHERE final AND status <> 'cancelled' AND id <> ${exceptId} AND play_date >= ${year + "-01-01"}::date AND play_date <= ${year + "-12-31"}::date
    ORDER BY play_date DESC, id DESC LIMIT 1`;
  return rows[0] ? { id: rows[0].id, name: rows[0].name, playDate: rows[0].play_date } : null;
}
// The ranks and strokes for the final game: qualified members by their place on the leaderboard from the games
// before it (players level share the rank and its strokes). A Map of member id to strokes, and the ranked list.
async function adjustmentsBefore(year, before, meId, champs) {
  const [c, adj] = await Promise.all([champs || champsFor(year, meId, before), adjustTableFor(year)]);
  const ranked = c.players.filter((p) => p.place && (adj.strokes[p.place - 1] || 0) > 0)
    .map((p) => ({ memberId: p.memberId, name: p.name, me: p.me, place: p.place, average: p.average, strokes: adj.strokes[p.place - 1] }));
  const map = new Map(ranked.map((p) => [p.memberId, p.strokes]));
  map.ranked = ranked; map.table = adj;
  return map;
}

route("GET", "/leaderboard", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const { year } = yearRange(url, today);
  const c = await champsFor(year, me.id, null);
  // The final game's adjustments: from the standings before the final game once it's marked, else from today's
  const fin = await finalGameOf(year);
  const adjust = await adjustmentsBefore(year, fin ? fin.playDate : null, me.id, fin ? null : c);
  return json({
    year, today, tableFrom: c.table.fromYear, minGames: c.rules.minGames, bestOf: c.rules.bestOf, final: fin,
    players: c.players.map((p) => ({ ...p, adjust: adjust.get(p.memberId) || 0 })), games: c.games,
    // How players level on points are split, for events closed from now on
    tieText: tieText(tiesOf({ format: "stableford" }, await tieSetting())),
    // A leaderboard for each division, from the places in the division at each event that has divisions
    divisions: c.divisions.map((d) => ({ name: d.name, players: d.players.map(({ memberId, ...p }) => p) })),
    // The Pink Scooter award: a point for each event a full member finished last in (each game's pinkShooter names them)
    pink: c.pink.map(({ memberId, ...p }) => p), pinkPoints: c.rules.pink / 100
  });
});

// The final game's handicap adjustments for a year: the strokes for each rank, the final game, and who gets what
route("GET", "/adjust-table/:id", async ({ me }, year) => {
  need(me);
  vYear(year);
  const fin = await finalGameOf(+year);
  const adjust = await adjustmentsBefore(+year, fin ? fin.playDate : null, me.id);
  return json({
    year: +year, fromYear: adjust.table.fromYear, places: adjust.table.strokes.map((x, i) => ({ place: i + 1, strokes: x })), final: fin,
    players: adjust.ranked.map(({ memberId, ...p }) => p)
  });
});

// Organisers set the adjustments for a year: places is [{ strokes }] for rank 1, 2, 3 and so on. That year and later
// years without their own table use it; earlier years keep theirs.
route("PUT", "/adjust-table/:id", async ({ me, body }, year) => {
  need(me, "organiser");
  vYear(year);
  const places = body.places;
  if (!Array.isArray(places) || places.length < 1 || places.length > 200) fail(400, "The adjustments need from 1 to 200 ranks.");
  const rows = places.map((x, i) => ({ place: i + 1, strokes: vAdjustStrokes(x && x.strokes, i + 1) }));
  await db().sql`WITH up AS (INSERT INTO adjust_table (year, place, strokes, updated_by)
      SELECT ${+year}, (e->>'place')::int, (e->>'strokes')::int, ${me.id}
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) AS e
      ON CONFLICT (year, place) DO UPDATE SET strokes = EXCLUDED.strokes, updated_by = EXCLUDED.updated_by
      RETURNING 1)
    DELETE FROM adjust_table WHERE year = ${+year} AND place > ${rows.length}::int`;
  return json({ ok: true });
});

// The points table for a year: the points each finishing place earns, for normal games and Majors.
// fromYear is the year it was set for: this year, or an earlier one whose table this year uses.
route("GET", "/points-table/:id", async ({ me }, year) => {
  need(me);
  const t = await pointsTableFor(vYear(year));
  return json({ year: +year, fromYear: t.fromYear, places: t.regular.map((r, i) => ({ place: i + 1, regular: r / 100, major: t.major[i] / 100 })) });
});

// The club champs' rules for a year (December 2026, the owner asked; everyone can see them, the admin sets them on
// Admin › Club champs): { bestOf, minGames, pinkPoints }. Later years without their own use them; earlier years keep theirs.
const champsRulesOut = (year, r) => ({ year: +year, fromYear: r.fromYear, bestOf: r.bestOf, minGames: r.minGames, pinkPoints: r.pink / 100 });
route("GET", "/champs-rules/:id", async ({ me }, year) => { need(me); return json(champsRulesOut(year, await champsRulesFor(vYear(year)))); });
route("PUT", "/champs-rules/:id", async ({ me, body }, year) => {
  need(me, "admin");
  vYear(year);
  const count = (v, what) => {
    const t = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
    if (!/^\d{1,2}$/.test(t) || +t < 1 || +t > MAX_CHAMPS_GAMES) fail(400, `Enter ${what} as a whole number from 1 to ${MAX_CHAMPS_GAMES}.`);
    return +t;
  };
  const bestOf = count(body.bestOf, "how many games count"), minGames = count(body.minGames, "how many games a member needs to qualify"), pink = vChallengePoints(body.pinkPoints);
  await db().sql`INSERT INTO champs_rules (year, best_of, min_games, pink_points, updated_by) VALUES (${+year}, ${bestOf}, ${minGames}, ${pink}, ${me.id})
    ON CONFLICT (year) DO UPDATE SET best_of = EXCLUDED.best_of, min_games = EXCLUDED.min_games, pink_points = EXCLUDED.pink_points, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  return json(champsRulesOut(year, await champsRulesFor(year)));
});

// The admin sets the points table for a year on the Admin screen (organisers did until December 2026, the owner's
// choice): places is [{ regular, major }] for place 1, 2, 3 and so on.
// That year and later years without their own table use it; earlier years keep theirs.
route("PUT", "/points-table/:id", async ({ me, body }, year) => {
  need(me, "admin");
  vYear(year);
  const places = body.places;
  if (!Array.isArray(places) || places.length < 1 || places.length > 200) fail(400, "The points table needs from 1 to 200 places.");
  const rows = places.map((x, i) => ({ place: i + 1, regular: vTablePoints(x && x.regular, i + 1), major: vTablePoints(x && x.major, i + 1) }));
  // One statement, so the table is saved whole or not at all: each place is added or changed, and places after the last go
  await db().sql`WITH up AS (INSERT INTO points_table (year, place, regular, major, updated_by)
      SELECT ${+year}, (e->>'place')::int, (e->>'regular')::int, (e->>'major')::int, ${me.id}
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) AS e
      ON CONFLICT (year, place) DO UPDATE SET regular = EXCLUDED.regular, major = EXCLUDED.major, updated_by = EXCLUDED.updated_by
      RETURNING 1)
    DELETE FROM points_table WHERE year = ${+year} AND place > ${rows.length}::int`;
  return json({ ok: true });
});

/* ---------- Challenges (migration 0039, December 2026, the owner asked) ----------
   Longest drive, Nearest the pin and the like: the admin keeps the list and their points on the Admin screen,
   organisers add them to an event (the same one more than once, each on its own hole) and record each winner. A
   member's win adds its points to their points for that event (in hundredths, like the points table's). */
const MAX_EVENT_CHALLENGES = 12;
const challengeOut = (c) => ({ id: c.id, name: c.name, icon: c.icon || "trophy", points: c.points / 100, events: c.events ?? 0 });
// Each challenge's icon (migration 0041), from the set the pages draw (CH_ICONS in index.html, app.html and scoring.html)
const CH_ICONS = ["trophy", "driver", "pin", "straight", "ball", "target", "putter", "star"];
function vIcon(v) {
  if (v === undefined || v === null || v === "") return null;
  if (!CH_ICONS.includes(String(v))) fail(400, "Choose an icon from the list.");
  return String(v);
}
function vChallengePoints(v) {
  const t = v === undefined || v === null ? "" : String(v).trim();
  if (!t) return 0;
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(t)) fail(400, "Enter the points as a number, for example 10 or 12.5.");
  return Math.round(parseFloat(t) * 100);
}
function vChallengeName(v) {
  const n = str(v, 40, "Challenge name");
  if (!n) fail(400, "Enter the challenge’s name, for example Longest drive.");
  return n;
}
const sameChallengeName = (e) => { if (isDuplicate(e)) fail(409, "There’s already a challenge with that name."); throw e; };
// The challenges in use (for the event form and the Admin screen), each with the number of events it's in
route("GET", "/challenges", async ({ me }) => {
  need(me);
  const rows = await db().sql`SELECT c.*, (SELECT COUNT(DISTINCT game_id)::int FROM game_challenges WHERE challenge_id = c.id) AS events
    FROM challenges c WHERE c.removed_at IS NULL ORDER BY c.id`;
  return json({ challenges: rows.map(challengeOut) });
});
route("POST", "/challenges", async ({ me, body }) => {
  need(me, "admin");
  const name = vChallengeName(body.name), points = vChallengePoints(body.points), icon = vIcon(body.icon) || "trophy";
  const rows = await Promise.resolve(db().sql`INSERT INTO challenges (name, points, icon, created_by, updated_by) VALUES (${name}, ${points}, ${icon}, ${me.id}, ${me.id}) RETURNING *`).catch(sameChallengeName);
  return json({ challenge: challengeOut(rows[0]) });
});
// A new name or points: events already played keep the points of wins already recorded
route("PUT", "/challenges/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const name = vChallengeName(body.name), points = vChallengePoints(body.points), icon = vIcon(body.icon);
  // icon left out keeps the challenge's icon
  const rows = await Promise.resolve(db().sql`UPDATE challenges SET name = ${name}, points = ${points}, icon = COALESCE(${icon}, icon), updated_by = ${me.id}, updated_at = NOW()
    WHERE id = ${+id} AND removed_at IS NULL RETURNING *`).catch(sameChallengeName);
  if (!rows.length) fail(404, "That challenge isn’t there any more.");
  return json({ challenge: challengeOut(rows[0]) });
});
// Removing a challenge: it's no longer offered for events; events that have it keep it, with their winners and points
route("DELETE", "/challenges/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`UPDATE challenges SET removed_at = NOW(), updated_by = ${me.id} WHERE id = ${+id} AND removed_at IS NULL RETURNING id`;
  if (!rows.length) fail(404, "That challenge isn’t there any more.");
  return json({ ok: true });
});
// An event's challenges from its form: [{ challengeId, hole }] in order, or null when the form didn't send them. A
// challenge must be in use, unless the event already has it.
async function eventChallenges(body, gameId) {
  if (body.challenges === undefined) return null;
  const list = body.challenges;
  if (!Array.isArray(list) || list.length > MAX_EVENT_CHALLENGES) fail(400, `An event can have up to ${MAX_EVENT_CHALLENGES} challenges.`);
  const ok = await db().sql`SELECT id FROM challenges WHERE removed_at IS NULL OR id IN (SELECT challenge_id FROM game_challenges WHERE game_id = ${gameId || 0})`;
  const ids = new Set(ok.map((r) => r.id));
  return list.map((x) => {
    const cid = Number(x && x.challengeId);
    if (!ids.has(cid)) fail(400, "Choose each challenge from the list.");
    const h = x.hole === undefined || x.hole === null || x.hole === "" ? null : Number(x.hole);
    if (h !== null && !(Number.isInteger(h) && h >= 1 && h <= 18)) fail(400, "A challenge’s hole is from 1 to 18, or none.");
    return { challengeId: cid, hole: h };
  });
}
// The rows an event's challenges become: each keeps the row (and its winner) of the same challenge listed before,
// the first Nearest the pin the first, and so on; a new one gets a new row, and rows left over go
async function challengeRows(gameId, list) {
  const have = gameId ? await db().sql`SELECT id, challenge_id FROM game_challenges WHERE game_id = ${gameId} ORDER BY seq, id` : [];
  const used = new Set();
  return list.map((x, i) => {
    const r = have.find((h) => h.challenge_id === x.challengeId && !used.has(h.id));
    if (r) used.add(r.id);
    return { id: r ? r.id : null, challenge_id: x.challengeId, seq: i + 1, hole: x.hole };
  });
}
// Saves an event's challenges in one statement
async function saveChallenges(gameId, list) {
  const want = JSON.stringify(await challengeRows(gameId, list));
  await db().sql`WITH want AS (SELECT * FROM jsonb_to_recordset(${want}::jsonb) AS x(id int, challenge_id int, seq int, hole int)),
    gone AS (DELETE FROM game_challenges WHERE game_id = ${gameId} AND id NOT IN (SELECT id FROM want WHERE id IS NOT NULL) RETURNING 1),
    kept AS (UPDATE game_challenges gc SET seq = w.seq, hole = w.hole FROM want w WHERE gc.id = w.id AND gc.game_id = ${gameId} RETURNING 1)
    INSERT INTO game_challenges (game_id, challenge_id, seq, hole) SELECT ${gameId}, challenge_id, seq, hole FROM want WHERE id IS NULL`;
}
// Can this person enter a challenge's winner in this event? From the event's day (not a cancelled event): organisers any
// time, members who said Yes until the round is closed for everyone.
async function canEnterChallenge(g, me) {
  if (g.status === "cancelled" || g.play_date > nzToday()) return false;
  if (me.role !== "member") return true;
  if (g.round_closed_at) return false;
  return (await db().sql`SELECT 1 FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id} AND answer = 'yes'`).length > 0;
}
// An event's challenges (migration 0039) and their entries (migration 0040): each challenge with its hole, points, winner
// (the last entry: a member or guest of the event, with what they did), every entry newest first, and canEnter.
async function challengesOf(g, me) {
  const [rows, entries, canEnter] = await Promise.all([
    db().sql`SELECT gc.id, gc.challenge_id, gc.hole, c.name, c.icon, c.points AS now_points
      FROM game_challenges gc JOIN challenges c ON c.id = gc.challenge_id WHERE gc.game_id = ${g.id} ORDER BY gc.seq, gc.id`,
    db().sql`SELECT e.id, e.game_challenge_id, e.member_id, e.guest_id, e.detail, e.points, e.entered_by, e.entered_at,
        m.name AS member_name, gu.name AS guest_name, eb.name AS by_name
      FROM challenge_entries e JOIN game_challenges gc ON gc.id = e.game_challenge_id
        LEFT JOIN members m ON m.id = e.member_id LEFT JOIN guests gu ON gu.id = e.guest_id LEFT JOIN members eb ON eb.id = e.entered_by
      WHERE gc.game_id = ${g.id} ORDER BY e.id DESC`,
    canEnterChallenge(g, me)
  ]);
  const org = me.role !== "member";
  const entryOut = (e) => ({
    id: e.id, detail: e.detail || "", by: e.by_name || "", at: e.entered_at,
    winner: e.member_id ? { key: "m" + e.member_id, name: e.member_name, guest: false, me: e.member_id === me.id } : { key: "g" + e.guest_id, name: e.guest_name, guest: true, me: false },
    // organisers delete any entry; a member their own, until the round is closed for everyone
    canDelete: org || (e.entered_by === me.id && !g.round_closed_at)
  });
  return rows.map((r) => {
    const list = entries.filter((e) => e.game_challenge_id === r.id), last = list[0];
    return {
      id: r.id, challengeId: r.challenge_id, name: r.name, icon: r.icon || "trophy", hole: r.hole,
      // a member's win keeps the points it was entered with; otherwise the challenge's points now (a guest earns none)
      points: (last && last.member_id ? last.points ?? r.now_points : r.now_points) / 100,
      winner: last ? { ...entryOut(last).winner, detail: last.detail || "" } : null,
      entries: list.map(entryOut), canEnter
    };
  });
}
// Members' challenge points in games, in hundredths: a Map of "gameId:memberId" to the points their wins (each
// challenge's last entry) earned
async function challengeWins(gameIds) {
  const map = new Map();
  if (!gameIds.length) return map;
  const rows = await db().sql`SELECT gc.game_id, e.member_id, SUM(e.points)::int AS pts FROM game_challenges gc
    JOIN LATERAL (SELECT member_id, points FROM challenge_entries WHERE game_challenge_id = gc.id ORDER BY id DESC LIMIT 1) e ON TRUE
    WHERE e.member_id IS NOT NULL AND e.points IS NOT NULL AND gc.game_id = ANY(${gameIds}::int[]) GROUP BY gc.game_id, e.member_id`;
  for (const r of rows) map.set(r.game_id + ":" + r.member_id, r.pts);
  return map;
}
// Entering a challenge's winner: { winner: "m12" (a member who said Yes) or "g3" (a guest of the event), detail } (what
// they did, up to 60 characters). The last entry is the winner; a member's win takes the challenge's points now.
// Answers the event's challenges.
route("POST", "/games/:id/challenges/:id/entries", async ({ me, body }, id, cid) => {
  need(me);
  const g = await gameById(+id);
  if (g.status === "cancelled") fail(400, "This event has been cancelled.");
  if (g.play_date > nzToday()) fail(400, "You can enter the winners from the day of the event.");
  if (me.role === "member" && g.round_closed_at) fail(400, "The round is closed. Ask an organiser to change a challenge’s winner.");
  if (!(await canEnterChallenge(g, me))) fail(403, "Only the players in this event can enter a challenge’s winner.");
  const row = (await db().sql`SELECT gc.id, c.points FROM game_challenges gc JOIN challenges c ON c.id = gc.challenge_id WHERE gc.id = ${+cid} AND gc.game_id = ${g.id}`)[0];
  if (!row) fail(404, "That challenge isn’t in this event any more.");
  const w = String(body.winner ?? ""), detail = str(body.detail, 60, "What they did");
  let memberId = null, guestId = null;
  if (/^m\d{1,9}$/.test(w)) {
    memberId = +w.slice(1);
    const b = await db().sql`SELECT 1 FROM bookings WHERE game_id = ${g.id} AND member_id = ${memberId} AND answer = 'yes'`;
    if (!b.length) fail(400, "Choose someone playing in the event.");
  } else if (/^g\d{1,9}$/.test(w)) {
    guestId = +w.slice(1);
    const x = await db().sql`SELECT 1 FROM guests WHERE game_id = ${g.id} AND id = ${guestId}`;
    if (!x.length) fail(400, "Choose someone playing in the event.");
  } else fail(400, "Choose who won it.");
  await db().sql`INSERT INTO challenge_entries (game_challenge_id, member_id, guest_id, detail, points, entered_by)
    VALUES (${row.id}, ${memberId}, ${guestId}, ${detail}, ${memberId ? row.points : null}, ${me.id})`;
  return json({ challenges: await challengesOf(g, me) });
});
// Deleting an entry made by mistake (organisers any, a member their own until the round is closed for everyone): the
// entry before it is the winner again. Answers the event's challenges.
route("DELETE", "/games/:id/challenges/:id/entries/:id", async ({ me }, id, cid, eid) => {
  need(me);
  const g = await gameById(+id);
  const e = (await db().sql`SELECT e.id, e.entered_by FROM challenge_entries e JOIN game_challenges gc ON gc.id = e.game_challenge_id
    WHERE e.id = ${+eid} AND gc.id = ${+cid} AND gc.game_id = ${g.id}`)[0];
  if (!e) fail(404, "That entry isn’t there any more.");
  if (me.role === "member" && (e.entered_by !== me.id || g.round_closed_at)) fail(403, "Only an organiser, or whoever entered it, can delete an entry.");
  await db().sql`DELETE FROM challenge_entries WHERE id = ${e.id}`;
  return json({ challenges: await challengesOf(g, me) });
});

/* ---------- The Challenges leaderboard (December 2026, the owner asked) ----------
   A year's challenge wins by member: each challenge's points and the total. Like the club champs, only events whose round
   is closed for everyone count, not golf tour or cancelled events, and guests earn nothing. A win is a challenge's last
   entry; its points are the ones it was entered with. */
route("GET", "/challenge-board", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const { year, from, to } = yearRange(url, today);
  const rows = await db().sql`SELECT gc.challenge_id, c.name, c.icon, e.member_id, m.name AS member_name, COALESCE(e.points, 0) AS points
    FROM games g JOIN game_challenges gc ON gc.game_id = g.id JOIN challenges c ON c.id = gc.challenge_id
    JOIN LATERAL (SELECT member_id, points FROM challenge_entries WHERE game_challenge_id = gc.id ORDER BY id DESC LIMIT 1) e ON TRUE
    JOIN members m ON m.id = e.member_id
    WHERE g.play_date BETWEEN ${from} AND ${to} AND g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND NOT g.tour AND NOT g.social
    ORDER BY gc.challenge_id`;
  const challenges = [], players = new Map();
  for (const r of rows) {
    if (!challenges.some((c) => c.id === r.challenge_id)) challenges.push({ id: r.challenge_id, name: r.name, icon: r.icon || "trophy" });
    if (!players.has(r.member_id)) players.set(r.member_id, { name: r.member_name, me: r.member_id === me.id, wins: 0, total: 0, by: {} });
    const p = players.get(r.member_id), b = p.by[r.challenge_id] || (p.by[r.challenge_id] = { wins: 0, points: 0 });
    p.wins++; p.total += r.points; b.wins++; b.points += r.points;
  }
  const list = placeByPoints([...players.values()], (p) => p.total)
    .sort((a, b) => b.total - a.total || b.wins - a.wins || a.name.localeCompare(b.name))
    .map((p) => ({ name: p.name, me: p.me, place: p.place, wins: p.wins, total: p.total / 100,
      by: challenges.map((c) => ({ id: c.id, wins: p.by[c.id] ? p.by[c.id].wins : 0, points: p.by[c.id] ? p.by[c.id].points / 100 : 0 })) }));
  return json({ year, today, challenges, players: list });
});

/* ---------- Match play points and the Match Play leaderboard (migration 0041, December 2026, the owner asked) ----------
   The admin sets, for a year (later years without their own use it), what match play earns: a Match Play Knockout match
   won earns the figure for its round, counted back from the final of its draw (koEarly, koQuarter, koSemi, koFinal: a
   division's final, koOverall: the knockout's overall final; the overall final's earlier rounds earn the semi-final's or
   quarter-final's figure by their place), and an event's singles match play earns win or halve. A singles that is a
   knockout match counts for the knockout only. Its own leaderboard: the club champs don't change. */
const MATCH_POINTS = [["koEarly", "ko_early"], ["koQuarter", "ko_quarter"], ["koSemi", "ko_semi"], ["koFinal", "ko_final"], ["koOverall", "ko_overall"], ["win", "win"], ["halve", "halve"]];
async function matchPointsFor(year) {
  const r = (await db().sql`SELECT * FROM match_points WHERE year = (SELECT MAX(year) FROM match_points WHERE year <= ${+year})`)[0];
  return { fromYear: r ? r.year : null, pts: Object.fromEntries(MATCH_POINTS.map(([k, c]) => [k, r ? r[c] : 0])) };
}
const matchPointsOut = (p) => Object.fromEntries(MATCH_POINTS.map(([k]) => [k, p[k] / 100]));
route("GET", "/match-points/:id", async ({ me }, year) => {
  need(me);
  const t = await matchPointsFor(vYear(year));
  return json({ year: +year, fromYear: t.fromYear, points: matchPointsOut(t.pts) });
});
// The admin sets a year's match play points: { koEarly, koQuarter, koSemi, koFinal, koOverall, win, halve }
route("PUT", "/match-points/:id", async ({ me, body }, year) => {
  need(me, "admin");
  vYear(year);
  const p = Object.fromEntries(MATCH_POINTS.map(([k]) => [k, vChallengePoints(body[k])]));
  await db().sql`INSERT INTO match_points (year, ko_early, ko_quarter, ko_semi, ko_final, ko_overall, win, halve, updated_by)
    VALUES (${+year}, ${p.koEarly}, ${p.koQuarter}, ${p.koSemi}, ${p.koFinal}, ${p.koOverall}, ${p.win}, ${p.halve}, ${me.id})
    ON CONFLICT (year) DO UPDATE SET ko_early = EXCLUDED.ko_early, ko_quarter = EXCLUDED.ko_quarter, ko_semi = EXCLUDED.ko_semi, ko_final = EXCLUDED.ko_final,
      ko_overall = EXCLUDED.ko_overall, win = EXCLUDED.win, halve = EXCLUDED.halve, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  return json({ ok: true });
});
// The figure a knockout match won earns: by the number of matches in its round of the draw (1 is the final)
const koRoundKey = (inRound, overall) => (inRound === 1 ? (overall ? "koOverall" : "koFinal") : inRound === 2 ? "koSemi" : inRound === 4 ? "koQuarter" : "koEarly");
// The Match Play leaderboard for a year: every member with a knockout match played in that year's knockouts (byes
// don't count) or a singles decided in an event whose round is closed for everyone
// A year's match play, member by member (by id): knockout matches won and lost, singles won, halved and lost, and the
// points they earn. Also used by Golf analysis (/analysis) for one member's record.
async function matchPlayYear(year, meId) {
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const [{ pts, fromYear }, ko, games] = await Promise.all([
    matchPointsFor(year),
    db().sql`SELECT km.winner, d.overall, ea.member_id AS a_id, COALESCE(ma.name, ea.name) AS a_name, eb.member_id AS b_id, COALESCE(mb.name, eb.name) AS b_name,
        (SELECT COUNT(*)::int FROM knockout_matches x WHERE x.division_id = km.division_id AND x.round = km.round) AS in_round
      FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id JOIN knockouts k ON k.id = d.knockout_id
        JOIN knockout_entries ea ON ea.id = km.player_a JOIN knockout_entries eb ON eb.id = km.player_b
        LEFT JOIN members ma ON ma.id = ea.member_id LEFT JOIN members mb ON mb.id = eb.member_id
      WHERE k.year = ${year} AND km.winner IS NOT NULL`,
    db().sql`SELECT ${gameColumns()} FROM games g WHERE g.play_date BETWEEN ${from} AND ${to} AND g.round_closed_at IS NOT NULL
      AND g.status <> 'cancelled' AND NOT g.tour AND NOT g.social AND g.match_play AND g.format = ANY(${IND_FORMATS}::text[])`
  ]);
  const board = new Map();
  const of = (id, name) => {
    if (!board.has(id)) board.set(id, { name, me: id === meId, ko: { won: 0, lost: 0, points: 0 }, singles: { won: 0, halved: 0, lost: 0, points: 0 } });
    return board.get(id);
  };
  for (const m of ko) {
    const [w, l] = m.winner === "a" ? [[m.a_id, m.a_name], [m.b_id, m.b_name]] : [[m.b_id, m.b_name], [m.a_id, m.a_name]];
    if (w[0]) { const p = of(w[0], w[1]); p.ko.won++; p.ko.points += pts[koRoundKey(m.in_round, m.overall)]; }
    if (l[0]) of(l[0], l[1]).ko.lost++;
  }
  const cards = [...(await savedCards(games)).values()];
  let singles = 0;
  for (const c of cards) for (const m of c.singles) {
    const w = m.result.winner;
    if (m.knockout || !w) continue; // a knockout match counts for the knockout; a singles not decided doesn't count
    singles++;
    const side = (i) => (/^m\d+$/.test([m.a, m.b][i]) ? of(+[m.a, m.b][i].slice(1), m.names[i]) : null);
    const [a, b] = [side(0), side(1)];
    if (w === "H") for (const p of [a, b]) { if (p) { p.singles.halved++; p.singles.points += pts.halve; } }
    else {
      const [x, y] = w === "A" ? [a, b] : [b, a];
      if (x) { x.singles.won++; x.singles.points += pts.win; }
      if (y) y.singles.lost++;
    }
  }
  return { pts, fromYear, ko, singles, board };
}
route("GET", "/matchplay", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const { year } = yearRange(url, today);
  const { pts, fromYear, ko, singles, board } = await matchPlayYear(year, me.id);
  const list = placeByPoints([...board.values()].map((p) => ({ ...p, total: p.ko.points + p.singles.points })), (p) => p.total)
    .sort((a, b) => b.total - a.total || (b.ko.won + b.singles.won) - (a.ko.won + a.singles.won) || a.name.localeCompare(b.name))
    .map((p) => ({ ...p, total: p.total / 100, ko: { ...p.ko, points: p.ko.points / 100 }, singles: { ...p.singles, points: p.singles.points / 100 } }));
  return json({ year, today, fromYear, points: matchPointsOut(pts), knockoutMatches: ko.length, singles, players: list });
});

/* ---------- Match play knockout (migration 0016) ---------- */
// A yearly singles match play knockout in divisions by Handicap Index. Everyone signed in sees it; organisers set it up.
const KO_MAX_DIVISIONS = 8, KO_MAX_PLAYERS = 256;
// One end of a division's handicap range: a Handicap Index, or empty for no limit
function vRangeEnd(v, label) {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const t = String(v).trim();
  if (indexNum(t) === null || indexNum(t) < -10 || indexNum(t) > 54) fail(400, `${label} needs a Handicap Index from +10.0 to 54.0, or nothing for no limit.`);
  return indexNum(t);
}
// The division a Handicap Index falls in: the first whose range has it (null when none does, or there's no index)
function divisionFor(divs, index) {
  const n = indexNum(index);
  if (n === null) return null;
  const d = divs.find((x) => (x.lo === null || n >= Number(x.lo)) && (x.hi === null || n <= Number(x.hi)));
  return d ? d.id : null;
}
// Places in a draw of m, so the best meet last: 1 plays m in the first pairing, and 1 and 2 can only meet in the final
function seedOrder(m) {
  let o = [1];
  while (o.length < m) { const k = o.length * 2; o = o.flatMap((x) => [x, k + 1 - x]); }
  return o;
}
// A draw's first round. players are a division's entries, lowest handicap first; the ones in byes go straight to
// round 2, and the rest are paired lowest handicap against highest. Each match (or bye) is ranked by its best
// player and put in the draw by seedOrder(), so the lowest handicaps meet as late as possible.
function drawRound1(players, byeIds) {
  const size = 2 ** Math.ceil(Math.log2(players.length));
  const byes = players.filter((p) => byeIds.includes(p.id)), rest = players.filter((p) => !byeIds.includes(p.id));
  const units = [...byes.map((p) => ({ a: p, b: null })),
    ...Array.from({ length: rest.length / 2 }, (_, i) => ({ a: rest[i], b: rest[rest.length - 1 - i] }))];
  units.sort((x, y) => players.indexOf(x.a) - players.indexOf(y.a));
  return seedOrder(size / 2).map((rank) => units[rank - 1]);
}
// The name of a round, from how many matches it has
const roundName = (matches, r) => (matches === 1 ? "Final" : matches === 2 ? "Semi-finals" : matches === 4 ? "Quarter-finals" : `Round ${r}`);

async function knockoutById(id) {
  const rows = await db().sql`SELECT id, name, year, app_results FROM knockouts WHERE id = ${id}`;
  return rows[0] || fail(404, "That knockout doesn’t exist. It may have been deleted.");
}
// A knockout's divisions, in order (not its overall final, migration 0026)
const koDivisions = (id) => db().sql`SELECT id, position, name, lo, hi FROM knockout_divisions WHERE knockout_id = ${id} AND NOT overall ORDER BY position, id`;
const koOverall = async (id) => (await db().sql`SELECT id, name FROM knockout_divisions WHERE knockout_id = ${id} AND overall`)[0] || null;
// The overall final: the division winners play each other. The divisions in order are seeds 1, 2, 3 and so on in a
// draw of S (2, 4 or 8); round 1 pairs seed k with seed S + 1 − k, placed by seedOrder(), and a division with no
// opponent goes straight into round 2. { rounds, feeds: [{ divisionId, name, round, slot, side }] }: where each
// division's winner goes. Round 1 has a match only where two divisions meet.
function overallFeeds(divs) {
  const D = divs.length, S = 2 ** Math.ceil(Math.log2(Math.max(D, 2))), feeds = [];
  seedOrder(S / 2).forEach((r, j) => {
    const slot = j + 1, other = S + 1 - r;
    if (other <= D) feeds.push({ i: r - 1, round: 1, slot, side: "a" }, { i: other - 1, round: 1, slot, side: "b" });
    else feeds.push({ i: r - 1, round: 2, slot: Math.ceil(slot / 2), side: slot % 2 ? "a" : "b" });
  });
  return { rounds: Math.log2(S), feeds: feeds.map(({ i, ...f }) => ({ ...f, divisionId: divs[i].id, name: divs[i].name })) };
}
// Everything about a knockout: its divisions with their draws round by round, and its players
async function knockoutOut(id) {
  const k = await knockoutById(id);
  const divs = await koDivisions(k.id);
  const entries = await db().sql`SELECT id, member_id, name, handicap_index, division_id FROM knockout_entries WHERE knockout_id = ${k.id} ORDER BY LOWER(name), id`;
  const matches = await db().sql`SELECT m.id, m.division_id, m.round, m.slot, m.player_a, m.player_b, m.winner, m.score, to_char(m.played_on, 'YYYY-MM-DD') AS played_on
    FROM knockout_matches m JOIN knockout_divisions d ON d.id = m.division_id WHERE d.knockout_id = ${k.id} ORDER BY m.round, m.slot`;
  const byId = new Map(entries.map((e) => [e.id, e]));
  const who = (eid) => (eid && byId.has(eid) ? { entryId: eid, name: byId.get(eid).name, handicapIndex: byId.get(eid).handicap_index } : null);
  const inDraw = new Set(matches.flatMap((m) => [m.player_a, m.player_b]).filter(Boolean));
  const matchOut = (m) => ({ id: m.id, slot: m.slot, a: who(m.player_a), b: who(m.player_b), winner: m.winner, score: m.score, playedOn: m.played_on,
    bye: m.round === 1 && !m.player_b && m.winner === "a" && m.score === "Bye" });
  // The overall final (null until an organiser sets it up): its rounds, each match saying which division's winner
  // comes into each side (fromA, fromB), and the overall winner
  const ov = await koOverall(k.id);
  let overall = null;
  if (ov) {
    const { rounds: R, feeds } = overallFeeds(divs), rounds = [];
    for (const m of matches.filter((x) => x.division_id === ov.id)) (rounds[m.round - 1] ||= []).push(m);
    const fin = rounds.length ? rounds[rounds.length - 1][0] : null;
    const from = (m, side) => (feeds.find((f) => f.round === m.round && f.slot === m.slot && f.side === side) || {}).name || null;
    overall = { id: ov.id, name: ov.name, champion: fin && fin.winner ? who(fin.winner === "a" ? fin.player_a : fin.player_b) : null,
      rounds: rounds.map((list, i) => ({ round: i + 1, name: roundName(2 ** (R - i - 1), i + 1),
        matches: list.map((m) => ({ ...matchOut(m), fromA: from(m, "a"), fromB: from(m, "b") })) })) };
  }
  // Out: lost a match and not put back into a later one that's still to be decided
  const lost = new Set(), alive = new Set();
  for (const m of matches) {
    if (m.winner) { const l = m.winner === "a" ? m.player_b : m.player_a; if (l) lost.add(l); }
    else for (const p of [m.player_a, m.player_b]) if (p) alive.add(p);
  }
  return {
    knockout: { id: k.id, name: k.name, year: k.year, appResults: k.app_results },
    divisions: divs.map((d) => {
      const ms = matches.filter((m) => m.division_id === d.id), rounds = [];
      for (const m of ms) (rounds[m.round - 1] ||= []).push(m);
      const fin = rounds.length ? rounds[rounds.length - 1][0] : null;
      return {
        id: d.id, name: d.name, from: indexText(d.lo), to: indexText(d.hi), drawn: ms.length > 0,
        players: entries.filter((e) => e.division_id === d.id).length,
        champion: fin && fin.winner ? who(fin.winner === "a" ? fin.player_a : fin.player_b) : null,
        rounds: rounds.map((list, i) => ({
          round: i + 1, name: roundName(list.length, i + 1),
          matches: list.map(matchOut)
        }))
      };
    }),
    overall,
    entries: entries.map((e) => ({ id: e.id, memberId: e.member_id, name: e.name, handicapIndex: e.handicap_index, divisionId: e.division_id,
      inDraw: inDraw.has(e.id), out: lost.has(e.id) && !alive.has(e.id) }))
  };
}

// The knockouts of a year, with each division's winner
route("GET", "/knockouts", async ({ me, url }) => {
  need(me);
  const { year } = yearRange(url, nzToday());
  const ks = await db().sql`SELECT id FROM knockouts WHERE year = ${year} ORDER BY id`;
  const out = [];
  for (const k of ks) {
    const d = await knockoutOut(k.id);
    out.push({ ...d.knockout, players: d.entries.length,
      divisions: d.divisions.map((x) => ({ name: x.name, players: x.players, drawn: x.drawn, champion: x.champion && x.champion.name })),
      overall: d.overall ? { champion: d.overall.champion && d.overall.champion.name } : null });
  }
  return json({ year, knockouts: out });
});
route("GET", "/knockouts/:id", async ({ me }, id) => { need(me); return json(await knockoutOut(+id)); });

// A new knockout starts with two divisions: A up to 18.0 and B from 18.1
route("POST", "/knockouts", async ({ me, body }) => {
  need(me, "organiser");
  const name = str(body.name, 80, "Name") || "Match play knockout";
  const year = +vYear(body.year ?? nzToday().slice(0, 4));
  // One statement, so a knockout is never left without its divisions
  const rows = await db().sql`WITH k AS (INSERT INTO knockouts (name, year, created_by) VALUES (${name}, ${year}, ${me.id}) RETURNING id),
    d AS (INSERT INTO knockout_divisions (knockout_id, position, name, lo, hi)
      SELECT id, 1, 'Division A', NULL::numeric, 18.0 FROM k UNION ALL SELECT id, 2, 'Division B', 18.1, NULL::numeric FROM k RETURNING 1)
    SELECT id FROM k`;
  return json(await knockoutOut(rows[0].id));
});
route("PATCH", "/knockouts/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const name = body.name === undefined ? k.name : str(body.name, 80, "Name") || fail(400, "Enter a name for the knockout.");
  const year = body.year === undefined ? k.year : +vYear(body.year);
  const appResults = body.appResults === undefined ? k.app_results : vFlag("Choose whether results come from the scoring app.")(body.appResults);
  if (year !== k.year) {
    const linked = await db().sql`SELECT 1 FROM games WHERE knockout_id = ${k.id} AND EXTRACT(YEAR FROM play_date) <> ${year} LIMIT 1`;
    if (linked.length) fail(400, `Events in ${k.year} are part of this knockout, so its year can’t change. Take them out of the knockout first.`);
  }
  await db().sql`UPDATE knockouts SET name = ${name}, year = ${year}, app_results = ${appResults} WHERE id = ${k.id}`;
  return json(await knockoutOut(k.id));
});
route("DELETE", "/knockouts/:id", async ({ me }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  await db().sql`DELETE FROM knockouts WHERE id = ${k.id}`;
  return json({ ok: true });
});

// The divisions: [{ id (left out for a new one), name, from, to }] in order. A division with a draw can't be removed.
// Players in a division without a draw move to the division their Handicap Index falls in.
route("PUT", "/knockouts/:id/divisions", async ({ me, body }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const list = body.divisions;
  if (await koOverall(k.id)) fail(400, "The overall final is set up, so the divisions can’t change. Undo the overall final first.");
  if (!Array.isArray(list) || list.length < 1 || list.length > KO_MAX_DIVISIONS) fail(400, `A knockout needs from 1 to ${KO_MAX_DIVISIONS} divisions.`);
  const cur = await koDivisions(k.id);
  const drawn = new Set((await db().sql`SELECT DISTINCT m.division_id FROM knockout_matches m JOIN knockout_divisions d ON d.id = m.division_id WHERE d.knockout_id = ${k.id}`).map((r) => r.division_id));
  const want = list.map((x, i) => {
    const name = str(x && x.name, 40, "Division name") || fail(400, `Enter a name for division ${i + 1}.`);
    const lo = vRangeEnd(x.from, `The lowest handicap for ${name}`), hi = vRangeEnd(x.to, `The highest handicap for ${name}`);
    if (lo !== null && hi !== null && lo > hi) fail(400, `${name}’s lowest handicap is above its highest.`);
    const did = x.id === undefined || x.id === null || x.id === "" ? null : +x.id;
    if (did !== null && !cur.some((d) => d.id === did)) fail(400, "That division isn’t in this knockout.");
    return { id: did, name, lo, hi, position: i + 1 };
  });
  for (const d of cur) if (drawn.has(d.id) && !want.some((w) => w.id === d.id)) fail(400, `${d.name} has a draw, so it can’t be removed. Undo its draw first.`);
  // Where each player goes (by the position of their new division, or none), as placeEntries() does: players in a
  // division with a draw stay; the others go to the first division their Handicap Index fits
  const entries = await db().sql`SELECT id, handicap_index, division_id FROM knockout_entries WHERE knockout_id = ${k.id}`;
  const moves = [];
  for (const e of entries) {
    if (e.division_id && drawn.has(e.division_id)) continue;
    const to = divisionFor(want.map((w) => ({ id: w.position, lo: w.lo, hi: w.hi })), e.handicap_index);
    const now = want.find((w) => w.id && w.id === e.division_id);
    if (to !== (now ? now.position : null)) moves.push({ entry: e.id, position: to });
  }
  // One statement, so the divisions are saved whole or not at all: removed, changed and added, and the players moved
  await db().sql`WITH want AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(want)}::jsonb) AS w(id int, name text, lo numeric, hi numeric, position int)),
      gone AS (DELETE FROM knockout_divisions d WHERE d.knockout_id = ${k.id} AND NOT d.overall AND d.id NOT IN (SELECT id FROM want WHERE id IS NOT NULL) RETURNING d.id),
      kept AS (UPDATE knockout_divisions d SET name = w.name, lo = w.lo, hi = w.hi, position = w.position
        FROM want w WHERE d.id = w.id AND d.knockout_id = ${k.id} RETURNING d.id, d.position),
      added AS (INSERT INTO knockout_divisions (knockout_id, position, name, lo, hi)
        SELECT ${k.id}, position, name, lo, hi FROM want WHERE id IS NULL RETURNING id, position),
      places AS (SELECT id, position FROM kept UNION ALL SELECT id, position FROM added),
      moves AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) AS m(entry int, position int))
    UPDATE knockout_entries e SET division_id = (SELECT p.id FROM places p WHERE p.position = m.position)
    FROM moves m WHERE e.id = m.entry AND e.knockout_id = ${k.id}`;
  return json(await knockoutOut(k.id));
});
// Players not in a division with a draw go to the division their Handicap Index falls in: only the ones given (just
// added, or with a new Handicap Index), or all of them. Changing the divisions moves players in its own statement.
async function placeEntries(kid, onlyIds) {
  const divs = await koDivisions(kid);
  const drawn = new Set((await db().sql`SELECT DISTINCT m.division_id FROM knockout_matches m JOIN knockout_divisions d ON d.id = m.division_id WHERE d.knockout_id = ${kid}`).map((r) => r.division_id));
  const entries = await db().sql`SELECT id, handicap_index, division_id FROM knockout_entries WHERE knockout_id = ${kid}`;
  for (const e of entries) {
    if ((e.division_id && drawn.has(e.division_id)) || (onlyIds && !onlyIds.includes(e.id))) continue;
    const d = divisionFor(divs.map((x) => ({ ...x, lo: x.lo === null ? null : Number(x.lo), hi: x.hi === null ? null : Number(x.hi) })), e.handicap_index);
    if (d !== e.division_id) await db().sql`UPDATE knockout_entries SET division_id = ${d} WHERE id = ${e.id}`;
  }
}

// Adding players: { memberIds: [..] } for members (one already in is skipped), or { name, handicapIndex } for someone else.
// Each goes to the division their Handicap Index falls in (an organiser can change it), unless it already has a draw.
route("POST", "/knockouts/:id/entries", async ({ me, body }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const count = (await db().sql`SELECT COUNT(*)::int AS n FROM knockout_entries WHERE knockout_id = ${k.id}`)[0].n;
  const added = [];
  if (body.memberIds !== undefined) {
    if (!Array.isArray(body.memberIds) || !body.memberIds.length || !body.memberIds.every((x) => Number.isInteger(x))) fail(400, "Choose the members to add.");
    if (count + body.memberIds.length > KO_MAX_PLAYERS) fail(400, `A knockout can have up to ${KO_MAX_PLAYERS} players.`);
    const ms = await db().sql`SELECT id, name, handicap_index FROM members WHERE id = ANY(${body.memberIds}::int[]) AND status <> 'removed'`;
    if (ms.length !== new Set(body.memberIds).size) fail(400, "One of those members isn’t in the club any more.");
    for (const m of ms) {
      const r = await db().sql`INSERT INTO knockout_entries (knockout_id, member_id, name, handicap_index) VALUES (${k.id}, ${m.id}, ${m.name}, ${m.handicap_index || ""})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (r.length) added.push(r[0].id);
    }
  } else {
    if (count + 1 > KO_MAX_PLAYERS) fail(400, `A knockout can have up to ${KO_MAX_PLAYERS} players.`);
    const name = vName(body.name), index = vIndex(body.handicapIndex);
    added.push((await db().sql`INSERT INTO knockout_entries (knockout_id, name, handicap_index) VALUES (${k.id}, ${name}, ${index}) RETURNING id`)[0].id);
  }
  await placeEntries(k.id, added);
  return json({ ...(await knockoutOut(k.id)), added });
});
// Changing a player: { divisionId } moves them (not out of or into a division with a draw); { handicapIndex } and { name }
// for someone who isn't a member
route("PATCH", "/knockouts/:id/entries/:id", async ({ me, body }, id, eid) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const e = (await db().sql`SELECT id, member_id, name, handicap_index, division_id FROM knockout_entries WHERE id = ${+eid} AND knockout_id = ${k.id}`)[0] || fail(404, "That player isn’t in this knockout.");
  const divs = await koDivisions(k.id);
  const drawnIds = new Set((await db().sql`SELECT DISTINCT division_id FROM knockout_matches WHERE division_id = ANY(${divs.map((d) => d.id)}::int[])`).map((r) => r.division_id));
  let { name, handicap_index: index, division_id: division } = e;
  if (body.divisionId !== undefined) {
    const d = body.divisionId === null || body.divisionId === "" ? null : +body.divisionId;
    if (d !== null && !divs.some((x) => x.id === d)) fail(400, "Choose a division of this knockout.");
    if (d !== division && ((division && drawnIds.has(division)) || (d && drawnIds.has(d)))) fail(400, "That division already has its draw. Undo the draw first, or put the player straight into a match.");
    division = d;
  }
  if (!e.member_id && body.name !== undefined) name = vName(body.name);
  if (!e.member_id && body.handicapIndex !== undefined) index = vIndex(body.handicapIndex);
  await db().sql`UPDATE knockout_entries SET name = ${name}, handicap_index = ${index}, division_id = ${division} WHERE id = ${e.id}`;
  // A new Handicap Index moves them to its division, unless they were moved by hand
  if (index !== e.handicap_index && body.divisionId === undefined) await placeEntries(k.id, [e.id]);
  return json(await knockoutOut(k.id));
});
route("DELETE", "/knockouts/:id/entries/:id", async ({ me }, id, eid) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const e = (await db().sql`SELECT id, name FROM knockout_entries WHERE id = ${+eid} AND knockout_id = ${k.id}`)[0] || fail(404, "That player isn’t in this knockout.");
  const used = await db().sql`SELECT 1 FROM knockout_matches WHERE player_a = ${e.id} OR player_b = ${e.id} LIMIT 1`;
  if (used.length) fail(400, `${e.name} is in the draw. Put someone else in their match instead.`);
  await db().sql`DELETE FROM knockout_entries WHERE id = ${e.id}`;
  return json(await knockoutOut(k.id));
});

// A member enters the knockout themselves (the phone app's Join, December 2026), as an organiser's entry does: they go
// to the division their Handicap Index falls in (none without an index, for an organiser to choose). Not once that
// division's draw is made: an organiser puts them in then. Joining again answers { already: true }.
route("POST", "/knockouts/:id/join", async ({ me }, id) => {
  need(me);
  const k = await knockoutById(+id);
  const divs = (await koDivisions(k.id)).map((x) => ({ ...x, lo: x.lo === null ? null : Number(x.lo), hi: x.hi === null ? null : Number(x.hi) }));
  const to = divisionFor(divs, me.handicap_index);
  if ((await db().sql`SELECT 1 FROM knockout_entries WHERE knockout_id = ${k.id} AND member_id = ${me.id}`).length) return json({ ...(await knockoutOut(k.id)), already: true });
  if (to && (await db().sql`SELECT 1 FROM knockout_matches WHERE division_id = ${to} LIMIT 1`).length)
    fail(400, `The draw for ${divs.find((x) => x.id === to).name} is already made, so you can’t join it here. Ask an organiser to put you in.`);
  if ((await db().sql`SELECT COUNT(*)::int AS n FROM knockout_entries WHERE knockout_id = ${k.id}`)[0].n >= KO_MAX_PLAYERS) fail(400, `A knockout can have up to ${KO_MAX_PLAYERS} players.`);
  const r = await db().sql`INSERT INTO knockout_entries (knockout_id, member_id, name, handicap_index) VALUES (${k.id}, ${me.id}, ${me.name}, ${me.handicap_index || ""})
    ON CONFLICT DO NOTHING RETURNING id`;
  if (r.length) await placeEntries(k.id, [r[0].id]);
  return json({ ...(await knockoutOut(k.id)), already: !r.length });
});
// A member takes themselves out again, until they're in the draw (then an organiser puts someone else in their match)
route("DELETE", "/knockouts/:id/join", async ({ me }, id) => {
  need(me);
  const k = await knockoutById(+id);
  const e = (await db().sql`SELECT id FROM knockout_entries WHERE knockout_id = ${k.id} AND member_id = ${me.id}`)[0] || fail(404, "You’re not in this knockout.");
  const used = await db().sql`SELECT 1 FROM knockout_matches WHERE player_a = ${e.id} OR player_b = ${e.id} LIMIT 1`;
  if (used.length) fail(400, "You’re in the draw, so you can’t leave it here. Ask an organiser.");
  await db().sql`DELETE FROM knockout_entries WHERE id = ${e.id}`;
  return json(await knockoutOut(k.id));
});

// The draw for a division: { byes: [entry ids] } with exactly as many byes as it takes to make a full draw of 2, 4, 8 and
// so on. Members' Handicap Indexes are brought up to date first. A draw can be made again until a match has a result.
route("POST", "/knockouts/:id/divisions/:id/draw", async ({ me, body }, id, did) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const d = (await koDivisions(k.id)).find((x) => x.id === +did) || fail(404, "That division isn’t in this knockout.");
  const played = await db().sql`SELECT 1 FROM knockout_matches WHERE division_id = ${d.id} AND winner IS NOT NULL AND score <> 'Bye' LIMIT 1`;
  if (played.length) fail(400, `${d.name} already has results, so its draw can’t be made again.`);
  await db().sql`UPDATE knockout_entries e SET name = m.name, handicap_index = COALESCE(m.handicap_index, '') FROM members m
    WHERE e.member_id = m.id AND e.division_id = ${d.id}`;
  const entries = await db().sql`SELECT id, name, handicap_index FROM knockout_entries WHERE division_id = ${d.id}`;
  if (entries.length < 2) fail(400, `${d.name} needs at least 2 players for a draw.`);
  const noIndex = entries.filter((e) => indexNum(e.handicap_index) === null);
  if (noIndex.length) fail(400, `${listOf(noIndex.map((e) => e.name))} ${noIndex.length === 1 ? "needs" : "need"} a Handicap Index before the draw.`);
  const players = entries.slice().sort((a, b) => indexNum(a.handicap_index) - indexNum(b.handicap_index) || a.name.localeCompare(b.name));
  const size = 2 ** Math.ceil(Math.log2(players.length));
  const byes = Array.isArray(body.byes) ? [...new Set(body.byes.map(Number))] : [];
  if (!byes.every((b) => players.some((p) => p.id === b))) fail(400, "Choose the byes from this division’s players.");
  if (byes.length !== size - players.length) fail(400, `${d.name} has ${players.length} players, so ${size - players.length} of them ${size - players.length === 1 ? "needs a bye" : "need byes"} to make a draw of ${size}. Choose ${size - players.length}.`);
  const r1 = drawRound1(players, byes);
  const rows = [];
  r1.forEach((u, i) => rows.push({ round: 1, slot: i + 1, a: u.a.id, b: u.b ? u.b.id : null, winner: u.b ? null : "a", score: u.b ? "" : "Bye" }));
  for (let r = 2, n = size / 4; n >= 1; r++, n /= 2) for (let s = 1; s <= n; s++) rows.push({ round: r, slot: s, a: null, b: null, winner: null, score: "" });
  // A bye's player is already in round 2
  for (const m of rows.filter((x) => x.round === 1 && x.winner === "a")) {
    const next = rows.find((x) => x.round === 2 && x.slot === Math.ceil(m.slot / 2));
    if (next) next[m.slot % 2 ? "a" : "b"] = m.a;
  }
  // One statement, so a new draw replaces the old one completely or not at all: each match of the draw is written over
  // the old one in its place, and the old draw's other matches go
  await db().sql`WITH v AS (SELECT (e->>'round')::int AS round, (e->>'slot')::int AS slot, (e->>'a')::int AS a, (e->>'b')::int AS b,
        e->>'winner' AS winner, e->>'score' AS score FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) AS e),
      up AS (INSERT INTO knockout_matches (division_id, round, slot, player_a, player_b, winner, score)
        SELECT ${d.id}, round, slot, a, b, winner, score FROM v
        ON CONFLICT (division_id, round, slot) DO UPDATE SET player_a = EXCLUDED.player_a, player_b = EXCLUDED.player_b,
          winner = EXCLUDED.winner, score = EXCLUDED.score, played_on = NULL RETURNING 1)
    DELETE FROM knockout_matches WHERE division_id = ${d.id} AND (round, slot) NOT IN (SELECT round, slot FROM v)`;
  return json(await knockoutOut(k.id));
});
route("DELETE", "/knockouts/:id/divisions/:id/draw", async ({ me }, id, did) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const d = (await koDivisions(k.id)).find((x) => x.id === +did) || fail(404, "That division isn’t in this knockout.");
  const played = await db().sql`SELECT 1 FROM knockout_matches WHERE division_id = ${d.id} AND winner IS NOT NULL AND score <> 'Bye' LIMIT 1`;
  if (played.length) fail(400, `${d.name} already has results, so its draw can’t be undone.`);
  await db().sql`DELETE FROM knockout_matches WHERE division_id = ${d.id}`;
  return json(await knockoutOut(k.id));
});

// A match: { winner: 'a' | 'b' | null, score, playedOn } enters or clears its result, and the winner goes through to the
// next round. { a, b } (entry ids, or null) puts players into a match that has no result: someone who went out, or someone new.
route("PATCH", "/knockouts/:id/matches/:id", async ({ me, body }, id, mid) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const m = (await db().sql`SELECT m.* , to_char(m.played_on, 'YYYY-MM-DD') AS played FROM knockout_matches m JOIN knockout_divisions d ON d.id = m.division_id
    WHERE m.id = ${+mid} AND d.knockout_id = ${k.id}`)[0] || fail(404, "That match isn’t in this knockout.");
  let a = m.player_a, b = m.player_b;
  if (body.a !== undefined || body.b !== undefined) {
    if (m.winner) fail(400, "This match has a result. Clear the result first to change its players.");
    const ids = (await db().sql`SELECT id FROM knockout_entries WHERE knockout_id = ${k.id}`).map((r) => r.id);
    const pick = (v, cur) => (v === undefined ? cur : v === null || v === "" ? null : ids.includes(+v) ? +v : fail(400, "Choose a player in this knockout."));
    a = pick(body.a, a); b = pick(body.b, b);
    if (a && a === b) fail(400, "A player can’t play themselves.");
  }
  let winner = m.winner, score = m.score, played = m.played;
  if (body.winner !== undefined) {
    winner = body.winner === null || body.winner === "" ? null : ["a", "b"].includes(body.winner) ? body.winner : fail(400, "Choose the winner.");
    if (winner && !(winner === "a" ? a : b)) fail(400, "Choose a winner who is in the match.");
    if (winner && (!a || !b) && !(m.round === 1 && !b)) fail(400, "Both players need to be in the match before it has a winner.");
    score = winner ? str(body.score, 20, "Score") : "";
    played = winner && body.playedOn ? vDate(body.playedOn, "the date the match was played") : null;
  }
  // A result an organiser only touches up (the same winner) stays with the event it came from
  await koSave(m, a, b, winner, score, played, winner && winner === m.winner ? m.game_id : null);
  return json(await knockoutOut(k.id));
});
// Saves a match's players and result (m: the match as it is), and the winner goes through to the next round; a cleared
// or changed result takes the player who went through out again. One statement, so the result and the next round always agree.
// gameId: the event the result came from (the scoring app), else null.
async function koSave(m, a, b, winner, score, played, gameId = null) {
  const { next, side, overall } = await koNext(m);
  const through = winner ? (winner === "a" ? a : b) : null, before = m.winner ? (m.winner === "a" ? m.player_a : m.player_b) : null;
  if (next && through !== before && next.winner) fail(400, overall ? "The overall final has been played. Clear its result first." : "The next round’s match has been played. Clear its result first.");
  const moveOn = !!(next && through !== before), put = moveOn ? through || (next[side] === before ? null : next[side]) : null;
  // Only if nobody changed the match, or played the next one, since it was read (from the code review: two saves at once
  // could both move a winner on)
  const nextId = moveOn ? next.id : 0;
  const done = await db().sql`WITH cur AS (UPDATE knockout_matches SET player_a = ${a}, player_b = ${b}, winner = ${winner}, score = ${score}, played_on = ${played},
      game_id = ${winner ? gameId : null}
      WHERE id = ${m.id} AND winner IS NOT DISTINCT FROM ${m.winner}::text AND player_a IS NOT DISTINCT FROM ${m.player_a}::int
        AND player_b IS NOT DISTINCT FROM ${m.player_b}::int
        AND NOT EXISTS (SELECT 1 FROM knockout_matches n WHERE ${moveOn}::boolean AND n.id = ${nextId} AND n.winner IS NOT NULL) RETURNING 1),
    nx AS (UPDATE knockout_matches SET player_a = CASE WHEN ${side === "player_a"}::boolean THEN ${put}::int ELSE player_a END,
      player_b = CASE WHEN ${side === "player_b"}::boolean THEN ${put}::int ELSE player_b END
      WHERE ${moveOn}::boolean AND id = ${nextId} AND EXISTS (SELECT 1 FROM cur) RETURNING 1)
    SELECT (SELECT COUNT(*) FROM cur)::int AS n`;
  if (!done[0].n) fail(409, "Someone else changed this match, or the next one, just now. Reload the knockout and try again.");
}

// The match a match's winner goes into, and on which side ("player_a" or "player_b"): the next round's (slot s feeds
// slot ⌈s/2⌉, a for odd, b for even), or after a division's final, the overall final when it's set up
async function koNext(m) {
  const next = (await db().sql`SELECT * FROM knockout_matches WHERE division_id = ${m.division_id} AND round = ${m.round + 1} AND slot = ${Math.ceil(m.slot / 2)}`)[0];
  if (next) return { next, side: m.slot % 2 ? "player_a" : "player_b", overall: false };
  const none = { next: null, side: null, overall: false };
  const d = (await db().sql`SELECT knockout_id, overall FROM knockout_divisions WHERE id = ${m.division_id}`)[0];
  if (!d || d.overall) return none;
  const ov = await koOverall(d.knockout_id);
  if (!ov) return none;
  // Only a division's final has no next round in its division
  const f = overallFeeds(await koDivisions(d.knockout_id)).feeds.find((x) => x.divisionId === m.division_id);
  if (!f) return none;
  const n = (await db().sql`SELECT * FROM knockout_matches WHERE division_id = ${ov.id} AND round = ${f.round} AND slot = ${f.slot}`)[0];
  return n ? { next: n, side: "player_" + f.side, overall: true } : none;
}

// The overall final: an organiser sets it up once the knockout has 2 or more divisions (the division winners already
// known go straight in; the others when their division's final has a result), and can undo it until it has a result
route("POST", "/knockouts/:id/overall", async ({ me }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const divs = await koDivisions(k.id);
  if (divs.length < 2) fail(400, "The overall final needs 2 or more divisions: their winners play each other.");
  if (await koOverall(k.id)) fail(400, "The overall final is already set up.");
  const champ = new Map((await knockoutOut(k.id)).divisions.map((x) => [x.id, x.champion ? x.champion.entryId : null]));
  const { rounds, feeds } = overallFeeds(divs), rows = [];
  for (let r = 1; r <= rounds; r++) for (let s = 1; s <= 2 ** (rounds - r); s++) {
    const fs = feeds.filter((f) => f.round === r && f.slot === s);
    if (r === 1 && !fs.length) continue; // a division with no opponent goes straight into round 2
    const row = { round: r, slot: s, a: null, b: null };
    for (const f of fs) row[f.side] = champ.get(f.divisionId) || null;
    rows.push(row);
  }
  // One statement, so the overall final is set up whole or not at all
  await db().sql`WITH d AS (INSERT INTO knockout_divisions (knockout_id, position, name, overall) VALUES (${k.id}, ${KO_MAX_DIVISIONS + 1}, 'Overall final', TRUE) RETURNING id)
    INSERT INTO knockout_matches (division_id, round, slot, player_a, player_b)
    SELECT d.id, v.round, v.slot, v.a, v.b FROM d, jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(round int, slot int, a int, b int)`;
  return json(await knockoutOut(k.id));
});
route("DELETE", "/knockouts/:id/overall", async ({ me }, id) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const ov = (await koOverall(k.id)) || fail(404, "The overall final isn’t set up.");
  if ((await db().sql`SELECT 1 FROM knockout_matches WHERE division_id = ${ov.id} AND winner IS NOT NULL LIMIT 1`).length)
    fail(400, "The overall final has a result, so it can’t be undone. Clear its result first.");
  await db().sql`DELETE FROM knockout_divisions WHERE id = ${ov.id}`;
  return json(await knockoutOut(k.id));
});

// An organiser puts someone else in a knockout match, in the place of a player who can't play it (who said No to this
// event): { match, out, in }, out and in member ids. Someone not in the knockout yet joins it, in the match's division.
// One statement, so the match never has a half-made change.
route("POST", "/games/:id/knockout-replace", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  notClosed(g);
  if (!g.knockout_id) fail(400, "This event isn’t part of a match play knockout.");
  const m = (await db().sql`SELECT km.*, d.overall, ea.member_id AS a, eb.member_id AS b FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id
      LEFT JOIN knockout_entries ea ON ea.id = km.player_a LEFT JOIN knockout_entries eb ON eb.id = km.player_b
    WHERE km.id = ${Number.isInteger(body.match) ? body.match : 0} AND d.knockout_id = ${g.knockout_id}`)[0] || fail(404, "That match isn’t in this event’s knockout.");
  if (m.winner) fail(400, "That match has been played.");
  const side = m.a && m.a === body.out ? "a" : m.b && m.b === body.out ? "b" : fail(400, "That player isn’t in the match any more. Reload the page.");
  const who = (await db().sql`SELECT id, name, handicap_index FROM members WHERE id = ${Number.isInteger(body.in) ? body.in : 0} AND status <> 'removed'`)[0] || fail(400, "Choose who takes their place.");
  if (who.id === m.a || who.id === m.b) fail(400, `${who.name} is already in this match.`);
  const busy = await db().sql`SELECT 1 FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id
    JOIN knockout_entries e ON e.id = km.player_a OR e.id = km.player_b
    WHERE d.knockout_id = ${g.knockout_id} AND km.winner IS NULL AND e.member_id = ${who.id}`;
  if (busy.length) fail(400, `${who.name} already has a knockout match to play.`);
  await db().sql`WITH e AS (INSERT INTO knockout_entries (knockout_id, member_id, name, handicap_index, division_id)
      VALUES (${g.knockout_id}, ${who.id}, ${who.name}, ${who.handicap_index ?? ""}, ${m.overall ? null : m.division_id})
      ON CONFLICT (knockout_id, member_id) WHERE member_id IS NOT NULL DO UPDATE SET name = knockout_entries.name RETURNING id)
    UPDATE knockout_matches SET player_a = CASE WHEN ${side === "a"}::boolean THEN (SELECT id FROM e) ELSE player_a END,
      player_b = CASE WHEN ${side === "b"}::boolean THEN (SELECT id FROM e) ELSE player_b END
    WHERE id = ${m.id} AND winner IS NULL`;
  return json({ ok: true, name: who.name });
});

// A knockout result from the scoring app: two knockout opponents played each other in this event (a and b: their keys,
// "m12"), winner is one of them and score how they won ("3&2", "1 up"). It's sent once both players' rounds are closed,
// by an organiser or a member in their group, and goes into the knockout as if an organiser had entered it (played on
// the event's day), when the knockout takes results from the scoring app. The same result again is fine; another one
// is refused, and an organiser changes it on the club page.
route("POST", "/games/:id/knockout-result", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  if (!g.knockout_id) fail(400, "This event isn’t part of a match play knockout.");
  const k = await knockoutById(g.knockout_id);
  if (!k.app_results) fail(400, `${k.name} takes its results from organisers on the club page, not from the scoring app.`);
  const ids = [body.a, body.b].map((v) => (/^m\d+$/.test(String(v)) ? +String(v).slice(1) : fail(400, "Choose the two knockout players.")));
  if (ids[0] === ids[1]) fail(400, "Choose two different players.");
  const winnerId = body.winner === body.a ? ids[0] : body.winner === body.b ? ids[1] : fail(400, "Choose the winner: one of the two players.");
  const score = str(body.score, 20, "Score") || fail(400, "Enter the score, for example 3&2 or 1 up.");
  const bk = await db().sql`SELECT member_id, match_no, round_closed_at FROM bookings WHERE game_id = ${g.id} AND answer = 'yes' AND member_id IN (${ids[0]}, ${ids[1]})`;
  if (bk.length < 2) fail(400, "Both players need to be playing in this event.");
  if (me.role === "member") {
    const mine = (await db().sql`SELECT match_no FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id} AND answer = 'yes'`)[0];
    if (!mine || !mine.match_no || bk.some((r) => r.match_no !== mine.match_no)) fail(403, "Only the players in their group or an organiser can send this result.");
  }
  if (bk.some((r) => !r.round_closed_at)) fail(400, "Close both players’ rounds first: the knockout result goes once both are closed.");
  // Their match: the one still to play, else the one already decided (to answer a result sent again)
  const m = (await db().sql`SELECT km.*, ea.member_id AS member_a FROM knockout_matches km JOIN knockout_divisions d ON d.id = km.division_id
      JOIN knockout_entries ea ON ea.id = km.player_a JOIN knockout_entries eb ON eb.id = km.player_b
    WHERE d.knockout_id = ${k.id} AND ((ea.member_id = ${ids[0]} AND eb.member_id = ${ids[1]}) OR (ea.member_id = ${ids[1]} AND eb.member_id = ${ids[0]}))
    ORDER BY (km.winner IS NULL) DESC, km.round DESC LIMIT 1`)[0] || fail(404, "These two players don’t have a match in the knockout.");
  const side = m.member_a === winnerId ? "a" : "b";
  if (m.winner) {
    if (m.winner === side) return json({ ok: true, already: true });
    fail(400, "This knockout match already has another result. An organiser can change it on the club page.");
  }
  // The club checks it against the two cards, where it can, and keeps its own score ("3&2")
  const byCards = await knockoutByCards(g, ids);
  if (byCards && !byCards.winner) fail(400, "By the cards at the club the match is all square, so there’s no result to send. An organiser can enter the result on the club page.");
  if (byCards && byCards.winner !== winnerId) fail(400, `By the cards at the club, ${byCards.name} won ${byCards.short}. Check the scores, or ask an organiser to enter the result on the club page.`);
  await koSave(m, m.player_a, m.player_b, side, byCards ? byCards.short : score, g.play_date, g.id);
  return json({ ok: true });
});

// Moving players in a division's first round, after the draw: { a, b } (two players' entry ids) swap places. A bye
// can be swapped too: the player who gets it goes into round 2 instead. Only while neither match has a result, and
// the round 2 match a bye goes into hasn't been played. One statement, so the draw is never half changed.
route("POST", "/knockouts/:id/divisions/:id/swap", async ({ me, body }, id, did) => {
  need(me, "organiser");
  const k = await knockoutById(+id);
  const d = (await koDivisions(k.id)).find((x) => x.id === +did) || fail(404, "That division isn’t in this knockout.");
  const ms = await db().sql`SELECT id, round, slot, player_a, player_b, winner, score FROM knockout_matches WHERE division_id = ${d.id} ORDER BY round, slot`;
  const r1 = ms.filter((m) => m.round === 1);
  if (!r1.length) fail(400, `${d.name} has no draw yet.`);
  const x = +body.a, y = +body.b;
  const find = (e) => { for (const m of r1) for (const side of ["player_a", "player_b"]) if (e && m[side] === e) return { m, side }; return null; };
  const px = find(x), py = find(y);
  if (!px || !py) fail(400, "Choose two players in the first round of the draw.");
  if (x === y) fail(400, "Choose two different players.");
  const bye = (m) => !m.player_b && m.winner === "a" && m.score === "Bye";
  if ([px, py].some((p) => p.m.winner && !bye(p.m))) fail(400, "That match has a result, so its players can’t move. Clear the result first.");
  const rows = new Map(ms.map((m) => [m.id, { id: m.id, a: m.player_a, b: m.player_b }]));
  const col = (side) => (side === "player_a" ? "a" : "b");
  rows.get(px.m.id)[col(px.side)] = y; rows.get(py.m.id)[col(py.side)] = x;
  // A bye's player is already in round 2: whoever has the bye now goes there instead
  for (const p of [px, py]) {
    if (!bye(p.m)) continue;
    const next = ms.find((m) => m.round === 2 && m.slot === Math.ceil(p.m.slot / 2));
    if (!next) continue;
    if (next.winner) fail(400, "The round 2 match after that bye has been played, so the bye can’t move.");
    rows.get(next.id)[p.m.slot % 2 ? "a" : "b"] = rows.get(p.m.id).a;
  }
  const changed = ms.map((m) => rows.get(m.id)).filter((r) => { const o = ms.find((m) => m.id === r.id); return o.player_a !== r.a || o.player_b !== r.b; });
  await db().sql`UPDATE knockout_matches km SET player_a = (v->>'a')::int, player_b = (v->>'b')::int
    FROM jsonb_array_elements(${JSON.stringify(changed)}::jsonb) AS v WHERE km.id = (v->>'id')::int AND km.division_id = ${d.id}`;
  return json(await knockoutOut(k.id));
});

/* ---------- The golf tour (migration 0027) ---------- */
// A trip of a few days, Blue v Red. Organisers and the admin set it up (dates, cost, number of players, the courses and
// where everyone stays); members say whether they're joining and which team they played for last year; organisers
// put each player in Blue or Red and name each team's Captain, Vice Captain and Captain's Choice (one of each a team).
const TOUR_MAX_COURSES = 14, TOUR_MAX_STAYS = 10, TOUR_MAX_DAYS = 31;
const TOUR_ROLES = ["captain", "vice", "choice"];
const TOUR_ROLE_NAME = { captain: "Captain", vice: "Vice Captain", choice: "Captain’s Choice" };
function vTeam(v, what) {
  if (v === undefined || v === null || v === "") return "";
  if (v !== "blue" && v !== "red") fail(400, `Choose Blue or Red for ${what}.`);
  return v;
}
function vTourRole(v) {
  if (v === undefined || v === null || v === "") return "";
  if (!TOUR_ROLES.includes(v)) fail(400, "Choose Captain, Vice Captain, Captain’s Choice or no role.");
  return v;
}
// A Google Maps link an organiser pastes: a web address starting https://, or nothing
function vMapsUrl(v, label) {
  v = str(v, 1000, label);
  if (!v) return "";
  let u = null;
  try { u = new URL(v); } catch { /* not a web address */ }
  if (!u || u.protocol !== "https:") fail(400, `${label} must be a web address starting with https://, for example a Google Maps link.`);
  return u.href;
}
// Directions: the Google Maps link the organiser pasted, else Google Maps directions to the address
const directionsTo = (address, mapsUrl) => mapsUrl || (address ? "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(address) : "");

// A tour's details from a request: everything is sent each time (the form has it all). Courses are kept in the order
// they're played (by day, then start time); every course is played within the tour's dates.
// cur: the tour's courses now (a change to a tour). A course sent with its id, or the same course on the same day, keeps
// its row, so the games played on it (tour_games.tour_course_id) stay on it.
async function tourFields(b, cur = []) {
  const name = str(b.name, 80, "Name") || fail(400, "Enter a name for the tour.");
  const startDate = vDate(b.startDate, "the day the tour starts"), endDate = vDate(b.endDate, "the day the tour ends");
  if (endDate < startDate) fail(400, "The tour ends before it starts. Check the dates.");
  if (addDays(startDate, TOUR_MAX_DAYS - 1) < endDate) fail(400, `A tour can be up to ${TOUR_MAX_DAYS} days long.`);
  const costCents = vMoney(b.cost), maxPlayers = vMaxPlayers(b.maxPlayers), notes = str(b.notes, 2000, "Notes");
  // When members can start answering (migration 0046): empty for now; not after the tour starts
  const bookingsOpenOn = b.bookingsOpenOn ? vDate(b.bookingsOpenOn, "the day bookings open") : null;
  if (bookingsOpenOn && bookingsOpenOn > startDate) fail(400, "Bookings open after the tour starts. Choose a day on or before its first day.");
  const cl = b.courses ?? [], sl = b.stays ?? [];
  if (!Array.isArray(cl) || cl.length > TOUR_MAX_COURSES) fail(400, `A tour can have up to ${TOUR_MAX_COURSES} courses.`);
  if (!Array.isArray(sl) || sl.length > TOUR_MAX_STAYS) fail(400, `A tour can have up to ${TOUR_MAX_STAYS} places to stay.`);
  const list = cl.length ? await db().sql`SELECT id, name FROM courses` : [];
  const free = new Map(cur.map((c) => [c.id, c]));
  const keep = (id) => (free.delete(id) ? id : null);
  const courses = cl.map((x, i) => {
    if (!x || typeof x !== "object") fail(400, `Course ${i + 1} isn’t valid.`);
    let courseId = null, course;
    if (x.courseId !== undefined && x.courseId !== null && x.courseId !== "") {
      const c = list.find((r) => r.id === Number(x.courseId)) || fail(400, `Choose course ${i + 1} from the list. That one may have been deleted.`);
      courseId = c.id; course = c.name;
    } else course = str(x.course, 60, `Course ${i + 1}’s name`) || fail(400, `Choose course ${i + 1} from the list, or type its name.`);
    const playDate = vDate(x.playDate, `the day ${course} is played`);
    if (playDate < startDate || playDate > endDate) fail(400, `${course} is played on a day outside the tour’s dates. Check its day.`);
    const teeTime = str(x.teeTime, 5, `${course}’s start time`);
    if (teeTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(teeTime)) fail(400, `Enter ${course}’s start time as hours and minutes, for example 08:30.`);
    return { id: keep(Number(x.id)), course_id: courseId, course, play_date: playDate, tee_time: teeTime,
      address: str(x.address, 200, `${course}’s address`), maps_url: vMapsUrl(x.mapsUrl, `${course}’s map link`) };
  }).sort((a, b) => a.play_date.localeCompare(b.play_date) || (a.tee_time || "99").localeCompare(b.tee_time || "99"))
    .map((c, i) => ({ ...c, position: i + 1 }));
  for (const c of courses) {
    const same = c.id ? null : [...free.values()].find((x) => x.play_date === c.play_date && sameCourse(x, c));
    if (same) c.id = keep(same.id);
  }
  const stays = sl.map((x, i) => {
    if (!x || typeof x !== "object") fail(400, `Place to stay ${i + 1} isn’t valid.`);
    const nm = str(x.name, 80, `Place to stay ${i + 1}’s name`) || fail(400, `Enter the name of place to stay ${i + 1}, for example the hotel’s.`);
    const checkIn = x.checkIn ? vDate(x.checkIn, `the day you check in at ${nm}`) : null, checkOut = x.checkOut ? vDate(x.checkOut, `the day you check out of ${nm}`) : null;
    if (checkIn && checkOut && checkOut < checkIn) fail(400, `${nm}’s check-out is before its check-in. Check the days.`);
    return { position: i + 1, name: nm, address: str(x.address, 200, `${nm}’s address`), maps_url: vMapsUrl(x.mapsUrl, `${nm}’s map link`), check_in: checkIn, check_out: checkOut };
  });
  return { name, startDate, endDate, costCents, maxPlayers, notes, bookingsOpenOn, courses, stays };
}
// The same course: from the club's list, or typed with the same name whatever its capitals
const sameCourse = (a, b) => (a.course_id || b.course_id ? a.course_id === b.course_id : a.course.toLowerCase() === b.course.toLowerCase());
const tourCoursesOf = (tid) => db().sql`SELECT id, course_id, course, to_char(play_date, 'YYYY-MM-DD') AS play_date, tee_time, address, maps_url FROM tour_courses WHERE tour_id = ${tid} ORDER BY position, id`;
const TOUR_COLUMNS = `t.id, t.name, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, to_char(t.end_date, 'YYYY-MM-DD') AS end_date, t.cost_cents, t.max_players, t.notes,
  to_char(t.bookings_open_on, 'YYYY-MM-DD') AS bookings_open_on`;
// bookingsOpenOn: the day members can start answering (null: open now); bookingsOpen: whether that day has come (NZ time)
const tourOut = (t) => ({ id: t.id, name: t.name, startDate: t.start_date, endDate: t.end_date, costCents: t.cost_cents, maxPlayers: t.max_players, notes: t.notes,
  bookingsOpenOn: t.bookings_open_on, bookingsOpen: !t.bookings_open_on || nzToday() >= t.bookings_open_on });
async function tourById(id) {
  const rows = await db().sql`SELECT ${db().sql.raw(TOUR_COLUMNS)} FROM tours t WHERE t.id = ${id}`;
  return rows[0] || fail(404, "That tour doesn’t exist. It may have been deleted.");
}
// Players by Handicap Index, lowest first (plus handicaps first, no index last), then by name
const byIndex = (a, b) => (indexNum(a.handicap_index) ?? 999) - (indexNum(b.handicap_index) ?? 999) || a.name.localeCompare(b.name);
// The players joining: the Captains first, then the Vice Captains, then the Captain's Choices (the owner's order), then
// everyone else; each by Handicap Index
const TOUR_ROLE_ORDER = { captain: 1, vice: 2, choice: 3 };
const byRoleThenIndex = (a, b) => (TOUR_ROLE_ORDER[a.role] || 4) - (TOUR_ROLE_ORDER[b.role] || 4) || byIndex(a, b);

// Every tour, the latest first, with how many are joining and your own answer
route("GET", "/tours", async ({ me }) => {
  need(me);
  const rows = await db().sql`SELECT ${db().sql.raw(TOUR_COLUMNS)},
      (SELECT COUNT(*)::int FROM tour_players p WHERE p.tour_id = t.id AND p.answer = 'yes') AS yes_count,
      (SELECT COUNT(*)::int FROM tour_players p WHERE p.tour_id = t.id AND p.answer = 'wait') AS wait_count,
      (SELECT COUNT(*)::int FROM tour_players p WHERE p.tour_id = t.id AND p.answer = 'maybe') AS maybe_count,
      (SELECT COUNT(*)::int FROM tour_courses c WHERE c.tour_id = t.id) AS course_count,
      mine.answer AS my_answer, mine.team AS my_team, mine.role AS my_role, mine.last_team AS my_last_team
    FROM tours t LEFT JOIN tour_players mine ON mine.tour_id = t.id AND mine.member_id = ${me.id}
    ORDER BY t.start_date DESC, t.id DESC`;
  return json({
    today: nzToday(),
    tours: rows.map((t) => ({ ...tourOut(t), yesCount: t.yes_count, waitCount: t.wait_count, maybeCount: t.maybe_count, courseCount: t.course_count,
      mine: t.my_answer ? { answer: t.my_answer, team: t.my_team, role: t.my_role, lastTeam: t.my_last_team } : null }))
  });
});

// A tour: its details, courses and places to stay (each with directions), the players joining (Captains, Vice Captains and
// Captain's Choices first, then by Handicap Index)
// with last year's team, this year's team and role, the waiting list, who said Maybe (by name), and your own answer.
// Organisers also see who said No.
// Payments (migration 0028, kept in Money in since migration 0032): each player's total is the tour's cost while
// they're joining, their payments are the parts of Money in paying for this tour, and their balance is the total less
// the confirmed payments (below 0: they're owed a refund). A payment a member added themselves waits for an organiser
// to check it: it shows in checkingCents, not in paidCents, so it doesn't change the balance until it's confirmed.
// A member sees their own (myPayments); organisers see everyone's and the tour's totals (payments).
async function tourPayments(t, rows, me) {
  const parts = await receiptPartsFor("tour", t.id);
  const owed = (answer) => (answer === "yes" ? t.cost_cents : 0);
  const mineRow = rows.find((r) => r.member_id === me.id);
  const out = { myPayments: accountOf(owed(mineRow ? mineRow.answer : null), parts.filter((x) => x.member_id === me.id)) };
  if (me.role === "member") return out;
  // Everyone joining, and anyone else with a payment (waiting, not joining, or no longer in the tour), by name
  const keyOf = (x) => (x.member_id ? "m" + x.member_id : "n" + x.payer_name);
  const people = new Map(rows.map((r) => ["m" + r.member_id, { memberId: r.member_id, name: r.name, answer: r.answer }]));
  for (const x of parts) if (!people.has(keyOf(x))) people.set(keyOf(x), { memberId: x.member_id, name: x.payer_name, answer: "" });
  const players = [...people.entries()].filter(([k, p]) => p.answer === "yes" || parts.some((x) => keyOf(x) === k))
    .map(([k, p]) => ({ ...p, ...accountOf(owed(p.answer), parts.filter((x) => keyOf(x) === k)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sum = (k) => players.reduce((a, p) => a + p[k], 0);
  out.payments = { totalCents: sum("totalCents"), paidCents: sum("paidCents"), checkingCents: sum("checkingCents"), balanceCents: sum("balanceCents"),
    toCheck: parts.filter((x) => x.status !== "confirmed").length, players };
  return out;
}
async function tourDetail(id, me) {
  const t = await tourById(id);
  const [courses, stays, rows, games, matchRows] = await Promise.all([
    db().sql`SELECT id, course_id, course, to_char(play_date, 'YYYY-MM-DD') AS play_date, tee_time, address, maps_url FROM tour_courses WHERE tour_id = ${t.id} ORDER BY play_date, tee_time = '', tee_time, position, id`,
    db().sql`SELECT id, name, address, maps_url, to_char(check_in, 'YYYY-MM-DD') AS check_in, to_char(check_out, 'YYYY-MM-DD') AS check_out FROM tour_stays WHERE tour_id = ${t.id} ORDER BY position, id`,
    db().sql`SELECT p.*, m.name, m.handicap_index FROM tour_players p JOIN members m ON m.id = p.member_id WHERE p.tour_id = ${t.id}`,
    // The tour's games (migration 0059): by day, then first tee (games without one last), and their draws
    db().sql`SELECT ${db().sql.raw(TOUR_GAME_COLUMNS)}, e.start_type, e.match_play, e.hole_basis, e.allowance, e.price_game_cents, e.price_cart_cents,
        (SELECT x->>'name' FROM courses c, jsonb_array_elements(c.tees) x WHERE c.id = e.course_id AND x->>'id' = e.tee) AS tee_name,
        (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = e.id AND b.answer = 'yes') + (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = e.id) AS playing,
        (SELECT b.answer FROM bookings b WHERE b.game_id = e.id AND b.member_id = ${me.id}) AS my_answer
      FROM ${db().sql.raw(TOUR_GAME_FROM)} WHERE tg.tour_id = ${t.id} ORDER BY e.play_date, e.tee_time = '', e.tee_time, tg.id`,
    db().sql`SELECT m.game_id, m.match_no, m.tee_time, p.member_id, p.team, p.pos, x.name, x.handicap_index,
        (SELECT b.answer FROM bookings b WHERE b.game_id = g.event_id AND b.member_id = p.member_id) AS answer
      FROM tour_matches m JOIN tour_games g ON g.id = m.game_id LEFT JOIN tour_match_players p ON p.match_id = m.id LEFT JOIN members x ON x.id = p.member_id
      WHERE g.tour_id = ${t.id} ORDER BY m.game_id, m.match_no, p.team, p.pos`]);
  const [money, bank] = await Promise.all([tourPayments(t, rows, me), payTo()]);
  const person = (r) => ({ memberId: r.member_id, name: r.name, handicapIndex: r.handicap_index || "", lastTeam: r.last_team, team: r.team, role: r.role, me: r.member_id === me.id });
  const players = rows.filter((r) => r.answer === "yes").sort(byRoleThenIndex).map(person);
  const waiting = waitingOrder(rows.filter((r) => r.answer === "wait")).map(person);
  const mineRow = rows.find((r) => r.member_id === me.id);
  const org = me.role !== "member";
  return {
    today: nzToday(), tour: tourOut(t),
    courses: courses.map((c) => ({ id: c.id, courseId: c.course_id, course: c.course, playDate: c.play_date, teeTime: c.tee_time, address: c.address, mapsUrl: c.maps_url, directions: directionsTo(c.address, c.maps_url) })),
    stays: stays.map((s) => ({ id: s.id, name: s.name, address: s.address, mapsUrl: s.maps_url, checkIn: s.check_in, checkOut: s.check_out, directions: directionsTo(s.address, s.maps_url) })),
    players, waiting, games: tourGamesOut(games, matchRows, rows, courses, me),
    maybe: rows.filter((r) => r.answer === "maybe").sort((a, b) => a.name.localeCompare(b.name)).map(person),
    spots: { max: t.max_players, taken: players.length, left: t.max_players === null ? null : Math.max(0, t.max_players - players.length) },
    mine: mineRow ? { answer: mineRow.answer, lastTeam: mineRow.last_team, team: mineRow.team, role: mineRow.role,
      waitingPlace: mineRow.answer === "wait" ? waiting.findIndex((w) => w.me) + 1 : null } : null,
    ...(org ? { notJoining: rows.filter((r) => r.answer === "no").sort((a, b) => a.name.localeCompare(b.name)).map(person) } : {}),
    ...money, payTo: bank
  };
}
route("GET", "/tours/:id", async ({ me }, id) => { need(me); return json(await tourDetail(+id, me)); });

/* ---------- Money in (migration 0032): every payment the club receives ---------- */
// One record of each payment (receipts), wherever it was entered: an event, a tour, or the admin's Finance page. Each
// is split across what it pays for (receipt_items), and is waiting for an organiser to check it (status check: a member
// added it) or confirmed. Only confirmed payments count towards what someone has paid.
// What a payment is for: the pages show these names (keep them in step)
const PAY_KINDS = { game: "Monthly Game", tour: "Tour", fee: "AGA Subs", shirts: "Shirts", handicap: "AGC Handicap", other: "Other" };
// A member can have up to 10 payments waiting to be checked
const MAX_TO_CHECK = 10;
// The amount, the day it was received (today when left out), the bank's Particulars, Code and Reference (up to 12
// characters each, as NZ banks allow) and a note
function paymentFields(body) {
  const amount = /^(NZ)?\$?\s*\d{1,5}(\.\d{1,2})?$/i.test(String(body.amount ?? "").trim()) ? vMoney(body.amount) : 0;
  if (!amount) fail(400, "Enter the amount paid, for example 250 or 250.50.");
  const paidOn = body.paidOn ? vDate(body.paidOn, "the day it was paid") : nzToday();
  return { amount, paidOn, particulars: str(body.particulars, 12, "Particulars"), code: str(body.code, 12, "Code"),
    reference: str(body.reference, 12, "Reference"), note: str(body.note, 80, "Note") };
}
const RECEIPT_COLUMNS = `r.id, r.member_id, r.payer_name, r.amount_cents AS receipt_cents, to_char(r.received_on, 'YYYY-MM-DD') AS received_on,
  r.particulars, r.code, r.reference, r.note, r.status`;
// The parts of Money in paying for an event (game) or a tour, each with its receipt's details, oldest first
function receiptPartsFor(what, id) {
  return what === "game"
    ? db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents, i.guest_id FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
        WHERE i.game_id = ${id} AND i.kind = 'game' ORDER BY r.received_on, r.id`
    : db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents, i.guest_id FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
        WHERE i.tour_id = ${id} AND i.kind = 'tour' ORDER BY r.received_on, r.id`;
}
// A payment as the event and tour screens show it: the receipt's id (to confirm or delete it), the amount for this
// event or tour, and split when the receipt also pays for other things (changed only on the Finance page)
const partOut = (x) => ({ id: x.id, amountCents: x.amount_cents, paidOn: x.received_on, particulars: x.particulars, code: x.code,
  reference: x.reference, note: x.note, confirmed: x.status === "confirmed", split: x.receipt_cents !== x.amount_cents });
// An account: the total owed, what's paid (confirmed), what's waiting to be checked, and the balance (below 0: owed back)
function accountOf(owedCents, parts) {
  const paidCents = parts.reduce((a, x) => a + (x.status === "confirmed" ? x.amount_cents : 0), 0);
  const checkingCents = parts.reduce((a, x) => a + (x.status === "confirmed" ? 0 : x.amount_cents), 0);
  return { totalCents: owedCents, paidCents, checkingCents, balanceCents: owedCents - paidCents, payments: parts.map(partOut) };
}
// Paid in full by confirmed payments (something to pay, and it's covered)
const coveredBy = (a) => a.totalCents > 0 && a.paidCents >= a.totalCents;
// The club's bank account, for members to know where to pay (null until the admin sets it)
async function payTo() {
  const s = (await db().sql`SELECT account_name, account_number FROM finance_settings WHERE id = 1`)[0];
  return s && s.account_number ? { name: s.account_name, number: s.account_number } : null;
}
// Saves a payment and its parts in one statement. items: [{ kind, game_id, guest_id, tour_id, amount_cents }]
async function addReceipt(f, payer, items, me, confirmed) {
  const rows = await db().sql`WITH r AS (INSERT INTO receipts (received_on, member_id, payer_name, amount_cents, particulars, code, reference, note, status, created_by, confirmed_by, confirmed_at)
      VALUES (${f.paidOn}, ${payer.memberId}, ${payer.name}, ${f.amount}, ${f.particulars}, ${f.code}, ${f.reference}, ${f.note},
        ${confirmed ? "confirmed" : "check"}, ${me.id}, ${confirmed ? me.id : null}, ${confirmed ? new Date().toISOString() : null}) RETURNING id),
    i AS (INSERT INTO receipt_items (receipt_id, kind, game_id, guest_id, tour_id, fee_year, amount_cents)
      SELECT r.id, x.kind, x.game_id, x.guest_id, x.tour_id, x.fee_year, x.amount_cents
      FROM r, jsonb_to_recordset(${JSON.stringify(items)}::jsonb) AS x(kind text, game_id int, guest_id int, tour_id int, fee_year int, amount_cents int) RETURNING 1)
    SELECT id FROM r`;
  return rows[0].id;
}
// A member's own payment: not for a day still to come, and up to MAX_TO_CHECK waiting at a time. Organisers' and the
// admin's own count straight away, as the ones they record do.
async function addOwnPayment(me, f, item) {
  if (f.paidOn > nzToday()) fail(400, "The day you paid can’t be in the future.");
  const org = me.role !== "member";
  if (!org && (await db().sql`SELECT COUNT(*)::int AS n FROM receipts WHERE member_id = ${me.id} AND status = 'check'`)[0].n >= MAX_TO_CHECK)
    fail(400, `You have ${MAX_TO_CHECK} payments waiting for an organiser to check. Wait until they’ve been checked before adding more.`);
  return addReceipt(f, { memberId: me.id, name: me.name }, [{ ...item, amount_cents: f.amount }], me, org);
}
// A payment for this event or tour (where: { kind, field, id }), with its parts, or "not found"
async function receiptIn(payId, where) {
  const r = (await db().sql`SELECT id, member_id, status, amount_cents FROM receipts WHERE id = ${payId}`)[0];
  const parts = r ? await db().sql`SELECT kind, game_id, tour_id, fee_year, amount_cents FROM receipt_items WHERE receipt_id = ${r.id}` : [];
  if (!r || (where && !parts.some((x) => x.kind === where.kind && (!where.field || x[where.field] === where.id)))) fail(404, "That payment isn’t here. It may have been deleted.");
  return { ...r, parts };
}
// Organisers and the admin confirm a payment once they've seen it arrive (again is fine)
async function confirmReceipt(me, payId, where) {
  need(me, "organiser");
  const r = await receiptIn(payId, where);
  await db().sql`UPDATE receipts SET status = 'confirmed', confirmed_by = COALESCE(confirmed_by, ${me.id}), confirmed_at = COALESCE(confirmed_at, NOW()) WHERE id = ${r.id}`;
}
// Organisers and the admin delete a payment (one recorded by mistake, or one that never arrived); a member deletes one
// of their own while it's still waiting to be checked. On an event or tour screen only a payment for that alone: one
// that also pays for other things is changed on the Finance page. ownOnly (the AGA fees' "my payments" routes, December
// 2026: the fees are the admin's alone): everyone but the admin is held to the member's rule, organisers included.
async function deleteReceipt(me, payId, where, ownOnly = false) {
  need(me);
  const r = await receiptIn(payId, where);
  if (ownOnly && me.role !== "admin" && (r.member_id !== me.id || r.status === "confirmed"))
    fail(403, r.member_id === me.id ? "The admin has checked this payment, so only they can delete it. Ask them if it’s wrong." : "Only the admin can delete someone else’s fee payment.");
  if (me.role === "member" && (r.member_id !== me.id || r.status === "confirmed"))
    fail(403, r.member_id === me.id ? "An organiser has checked this payment, so only they can delete it. Ask them if it’s wrong." : "Only organisers can delete someone else’s payment.");
  if (where && r.parts.length > 1) fail(400, "This payment also pays for other things, so the admin changes it on the Finance page.");
  await db().sql`DELETE FROM receipts WHERE id = ${r.id}`;
}

// Tours: organisers and the admin record a payment for a member in the tour; members add their own; organisers confirm
// or delete them. Each answers the tour's details again.
route("POST", "/tours/:id/players/:id/payments", async ({ me, body }, id, memberId) => {
  need(me, "organiser");
  const t = await tourById(+id);
  const m = await memberById(+memberId, true); // a removed member's payments still count
  if (!(await db().sql`SELECT 1 FROM tour_players WHERE tour_id = ${t.id} AND member_id = ${m.id}`).length)
    fail(400, `${m.name} isn’t in this tour. Add them as joining first.`);
  const f = paymentFields(body);
  await addReceipt(f, { memberId: m.id, name: m.name }, [{ kind: "tour", tour_id: t.id, amount_cents: f.amount }], me, true);
  return json(await tourDetail(t.id, me));
});
route("POST", "/tours/:id/me/payments", async ({ me, body }, id) => {
  need(me);
  const t = await tourById(+id);
  if (!(await db().sql`SELECT 1 FROM tour_players WHERE tour_id = ${t.id} AND member_id = ${me.id}`).length)
    fail(400, "Say whether you’re joining the tour first, then add your payment.");
  await addOwnPayment(me, paymentFields(body), { kind: "tour", tour_id: t.id });
  return json(await tourDetail(t.id, me));
});
route("POST", "/tours/:id/payments/:id/confirm", async ({ me }, id, payId) => {
  need(me, "organiser");
  const t = await tourById(+id);
  await confirmReceipt(me, +payId, { kind: "tour", field: "tour_id", id: t.id });
  return json(await tourDetail(t.id, me));
});
route("DELETE", "/tours/:id/payments/:id", async ({ me }, id, payId) => {
  need(me);
  const t = await tourById(+id);
  await deleteReceipt(me, +payId, { kind: "tour", field: "tour_id", id: t.id });
  return json(await tourDetail(t.id, me));
});

// Events: a member who said Yes adds the payment they've made (it waits for an organiser to check it); organisers and
// the admin record one for a member or a guest ({ memberId } or { guestId }), and confirm or delete them. The event
// page (GET /games/:id) shows them. Not for a cancelled event. Payments carry on after the round is closed.
route("POST", "/games/:id/me/payments", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  if (g.status === "cancelled") fail(400, "This event was cancelled, so there’s nothing to pay.");
  const b = (await db().sql`SELECT answer FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id}`)[0];
  if (!b || b.answer !== "yes") fail(400, "Say you’re playing first, then add your payment.");
  await addOwnPayment(me, paymentFields(body), { kind: "game", game_id: g.id });
  return json({ ok: true });
});
route("POST", "/games/:id/payments", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const f = paymentFields(body);
  let payer, item = { kind: "game", game_id: g.id, amount_cents: f.amount };
  if (body.guestId) {
    const x = await guestById(g.id, +body.guestId);
    payer = { memberId: null, name: x.name }; item.guest_id = x.id;
  } else {
    const m = await memberById(+body.memberId || 0, true);
    if (!(await db().sql`SELECT 1 FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`).length) fail(400, `${m.name} hasn’t answered for this event.`);
    payer = { memberId: m.id, name: m.name };
  }
  await addReceipt(f, payer, [item], me, true);
  return json({ ok: true });
});
route("POST", "/games/:id/payments/:id/confirm", async ({ me }, id, payId) => {
  need(me, "organiser");
  const g = await gameById(+id);
  await confirmReceipt(me, +payId, { kind: "game", field: "game_id", id: g.id });
  return json({ ok: true });
});
route("DELETE", "/games/:id/payments/:id", async ({ me }, id, payId) => {
  need(me);
  const g = await gameById(+id);
  await deleteReceipt(me, +payId, { kind: "game", field: "game_id", id: g.id });
  return json({ ok: true });
});

// The Finance page (the admin only). The financial year runs from 1 April: ?year=2026 is 1 April 2026 to 31 March 2027.
const fyOf = (date) => (+date.slice(5, 7) >= 4 ? +date.slice(0, 4) : +date.slice(0, 4) - 1);
function fyRange(url) {
  const q = url.searchParams.get("year");
  const year = q ? +vYear(q) : fyOf(nzToday());
  return { year, from: `${year}-04-01`, to: `${year + 1}-03-31` };
}
// Every payment received in the financial year, newest first, each with its parts (what it pays for, by name), the
// totals by type, and the lists the Add money in form chooses from
route("GET", "/finance", async ({ me, url }) => {
  need(me, "admin");
  const { year, from, to } = fyRange(url);
  const [receipts, items, members, games, tours, s] = await Promise.all([
    db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, r.amount_cents FROM receipts r WHERE r.received_on BETWEEN ${from}::date AND ${to}::date ORDER BY r.received_on DESC, r.id DESC`,
    db().sql`SELECT i.receipt_id, i.kind, i.game_id, i.guest_id, i.tour_id, i.fee_year, i.amount_cents, g.name AS game_name, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, x.name AS guest_name, t.name AS tour_name
      FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id LEFT JOIN games g ON g.id = i.game_id LEFT JOIN guests x ON x.id = i.guest_id LEFT JOIN tours t ON t.id = i.tour_id
      WHERE r.received_on BETWEEN ${from}::date AND ${to}::date ORDER BY i.id`,
    db().sql`SELECT id, name FROM members ORDER BY LOWER(name), id`,
    db().sql`SELECT id, name, to_char(play_date, 'YYYY-MM-DD') AS play_date, price_game_cents, price_cart_cents, status FROM games
      WHERE NOT social AND play_date BETWEEN ${addDays(from, -92)}::date AND ${addDays(to, 92)}::date ORDER BY play_date DESC, id DESC`,
    db().sql`SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS start_date FROM tours ORDER BY start_date DESC, id DESC`,
    db().sql`SELECT account_name, account_number FROM finance_settings WHERE id = 1`]);
  const itemOut = (i) => ({ kind: i.kind, gameId: i.game_id, guestId: i.guest_id, tourId: i.tour_id, feeYear: i.fee_year, amountCents: i.amount_cents,
    what: i.kind === "game" ? (i.game_id ? `${i.game_name || "Event"}, ${new Date(i.play_date + "T12:00:00Z").toLocaleDateString("en-NZ", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : "An event since deleted") + (i.guest_name ? ` (guest ${i.guest_name})` : "")
      : i.kind === "tour" ? i.tour_name || "A tour since deleted" : i.fee_year ? String(i.fee_year) : "" });
  const out = receipts.map((r) => ({ id: r.id, paidOn: r.received_on, memberId: r.member_id, payerName: r.payer_name, amountCents: r.amount_cents,
    particulars: r.particulars, code: r.code, reference: r.reference, note: r.note, confirmed: r.status === "confirmed",
    items: items.filter((i) => i.receipt_id === r.id).map(itemOut) }));
  const byKind = Object.keys(PAY_KINDS).map((k) => ({ kind: k, name: PAY_KINDS[k],
    totalCents: items.filter((i) => i.kind === k && receipts.find((r) => r.id === i.receipt_id).status === "confirmed").reduce((a, i) => a + i.amount_cents, 0) }));
  return json({
    today: nzToday(), year, from, to, kinds: PAY_KINDS, receipts: out, byKind,
    totalCents: byKind.reduce((a, k) => a + k.totalCents, 0), toCheck: out.filter((r) => !r.confirmed).length,
    settings: { accountName: s[0] ? s[0].account_name : "", accountNumber: s[0] ? s[0].account_number : "" },
    members, games: games.map((g) => ({ id: g.id, name: g.name, playDate: g.play_date, status: g.status })),
    tours: tours.map((t) => ({ id: t.id, name: t.name, startDate: t.start_date }))
  });
});
// A payment the admin enters or changes: the payer (memberId, or payerName for someone who isn't a member), the
// payment's fields, and what it pays for (items: [{ kind, gameId, guestId, tourId, amount }], up to 10, adding up to the
// amount). An event's guest must be one of that event's guests.
async function receiptBody(body) {
  const f = paymentFields(body);
  let payer;
  if (body.memberId) { const m = await memberById(+body.memberId, true); payer = { memberId: m.id, name: m.name }; }
  else payer = { memberId: null, name: str(body.payerName, 80, "Payer’s name") || fail(400, "Choose the member who paid, or type the payer’s name.") };
  const list = Array.isArray(body.items) ? body.items : [];
  if (!list.length) fail(400, "Choose what the payment is for.");
  if (list.length > 10) fail(400, "A payment can be split into up to 10 parts.");
  const items = [];
  for (const x of list) {
    if (!x || !PAY_KINDS[x.kind]) fail(400, "Choose what each part of the payment is for.");
    const amount = /^(NZ)?\$?\s*\d{1,5}(\.\d{1,2})?$/i.test(String(x.amount ?? "").trim()) ? vMoney(x.amount) : 0;
    if (!amount) fail(400, "Enter the amount of each part, for example 25 or 25.50.");
    const item = { kind: x.kind, game_id: null, guest_id: null, tour_id: null, fee_year: null, amount_cents: amount };
    if (FEES[x.kind]) item.fee_year = +vYear(x.feeYear || f.paidOn.slice(0, 4)); // the year it pays for: the year paid, unless chosen
    if (x.kind === "game") {
      const g = await gameById(+x.gameId || 0);
      item.game_id = g.id;
      if (x.guestId) item.guest_id = (await guestById(g.id, +x.guestId)).id;
    }
    if (x.kind === "tour") item.tour_id = (await tourById(+x.tourId || 0)).id;
    items.push(item);
  }
  const sum = items.reduce((a, i) => a + i.amount_cents, 0);
  if (sum !== f.amount) fail(400, `The parts add up to NZ$${(sum / 100).toFixed(2)}, but the payment is NZ$${(f.amount / 100).toFixed(2)}. Make them the same.`);
  return { f, payer, items };
}
route("POST", "/finance/receipts", async ({ me, body }) => {
  need(me, "admin");
  const { f, payer, items } = await receiptBody(body);
  return json({ id: await addReceipt(f, payer, items, me, true) });
});
route("PUT", "/finance/receipts/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const r = await receiptIn(+id, null);
  const { f, payer, items } = await receiptBody(body);
  // One statement: the receipt changes and its parts are replaced (the delete doesn't see the statement's inserts)
  await db().sql`WITH u AS (UPDATE receipts SET received_on = ${f.paidOn}, member_id = ${payer.memberId}, payer_name = ${payer.name}, amount_cents = ${f.amount},
        particulars = ${f.particulars}, code = ${f.code}, reference = ${f.reference}, note = ${f.note}, updated_by = ${me.id}, updated_at = NOW()
        WHERE id = ${r.id} RETURNING id),
      d AS (DELETE FROM receipt_items WHERE receipt_id = ${r.id} RETURNING 1),
      i AS (INSERT INTO receipt_items (receipt_id, kind, game_id, guest_id, tour_id, fee_year, amount_cents)
        SELECT u.id, x.kind, x.game_id, x.guest_id, x.tour_id, x.fee_year, x.amount_cents
        FROM u, jsonb_to_recordset(${JSON.stringify(items)}::jsonb) AS x(kind text, game_id int, guest_id int, tour_id int, fee_year int, amount_cents int) RETURNING 1)
    SELECT id FROM u`;
  return json({ id: r.id });
});
route("POST", "/finance/receipts/:id/confirm", async ({ me }, id) => { need(me, "admin"); await confirmReceipt(me, +id, null); return json({ ok: true }); });
route("DELETE", "/finance/receipts/:id", async ({ me }, id) => { need(me, "admin"); await deleteReceipt(me, +id, null); return json({ ok: true }); });
// The club's bank account, shown to members on events and tours so they know where to pay
route("PUT", "/finance/settings", async ({ me, body }) => {
  need(me, "admin");
  const name = str(body.accountName, 60, "Account name");
  const number = str(body.accountNumber, 30, "Account number");
  if (number && !/^\d{2}[- ]?\d{4}[- ]?\d{7}[- ]?\d{2,3}$/.test(number)) fail(400, "Enter the account number as NZ banks show it, for example 12-3456-7890123-00.");
  await db().sql`UPDATE finance_settings SET account_name = ${name}, account_number = ${number}, updated_by = ${me.id}, updated_at = NOW() WHERE id = 1`;
  return json({ ok: true });
});

// Money out (migration 0036, stage 3 of the club finances): every payment the club makes, entered by the admin alone.
// Its type is one of the usual ones (OUT_KINDS) or the admin's own words; it can be for an event, whose report then
// shows its costs. GST waits for stage 6.
const OUT_KINDS = ["Green fees", "Carts", "Prizes", "Shirts", "Golf NZ / handicap fees", "Bank fees"];
async function outFields(body) {
  const amount = /^(NZ)?\$?\s*\d{1,5}(\.\d{1,2})?$/i.test(String(body.amount ?? "").trim()) ? vMoney(body.amount) : 0;
  if (!amount) fail(400, "Enter the amount paid, for example 250 or 250.50.");
  const f = { amount, paidOn: body.paidOn ? vDate(body.paidOn, "the day it was paid") : nzToday(),
    payee: str(body.payee, 80, "Paid to") || fail(400, "Type who it was paid to."), description: str(body.description, 120, "Description"),
    category: str(body.category, 40, "Type") || fail(400, "Choose the type of spending, or type your own."), gameId: null };
  // Written as one of the usual types, whatever its capitals
  f.category = OUT_KINDS.find((k) => k.toLowerCase() === f.category.toLowerCase()) || f.category;
  if (body.gameId) f.gameId = (await gameById(+body.gameId)).id;
  return f;
}
const OUT_COLUMNS = `o.id, to_char(o.paid_on, 'YYYY-MM-DD') AS paid_on, o.payee, o.description, o.category, o.amount_cents, o.game_id,
  g.name AS game_name, g.course AS game_course, to_char(g.play_date, 'YYYY-MM-DD') AS play_date`;
const outOut = (o) => ({ id: o.id, paidOn: o.paid_on, payee: o.payee, description: o.description, category: o.category, amountCents: o.amount_cents,
  gameId: o.game_id, game: o.game_id ? { name: o.game_name || "", course: o.game_course || "", playDate: o.play_date } : null });
async function outById(id) {
  const o = (await db().sql`SELECT ${db().sql.raw(OUT_COLUMNS)} FROM money_out o LEFT JOIN games g ON g.id = o.game_id WHERE o.id = ${id}`)[0];
  return o || fail(404, "That payment isn’t here. It may have been deleted.");
}
/* ---------- Golf analysis (December 2026, the owner asked) ----------
   One member's picture: the events they're booked for, what they still owe, and how they score. Members see their own;
   the admin chooses anyone (?member=ID, and the answer lists every member for the filter). ?year= (a calendar year, this
   one to start with, or "all") is for the rounds and the scoring; bookings and balances are as they stand today. Rounds
   are the events closed for everyone that they played (not cancelled); the scoring reads their own card (the one their
   round closed with, else the shared scores), so shared-ball events count as rounds but not in the scoring. */
const ANALYSIS_LOWEST = 3;
route("GET", "/analysis", async ({ me, url }) => {
  need(me);
  const admin = me.role === "admin", today = nzToday(), thisYear = +today.slice(0, 4);
  const want = url.searchParams.get("member");
  const memberId = admin && want ? Number(want) : me.id;
  if (!Number.isInteger(memberId) || memberId < 1) fail(400, "Choose a member.");
  const yq = url.searchParams.get("year") || String(thisYear), year = yq === "all" ? null : +vYear(yq);
  const m = (await db().sql`SELECT ${db().sql.raw(FEE_MEMBER_COLUMNS)}, handicap_index FROM members WHERE id = ${memberId}`)[0];
  if (!m) fail(404, "That member doesn’t exist. They may have been removed.");
  const rows = await db().sql`SELECT ${gameColumns()}, b.answer, b.cart, b.paid, b.points, b.card, b.place_override, b.play_index, b.tee AS my_tee
    FROM bookings b JOIN games g ON g.id = b.game_id WHERE b.member_id = ${memberId} AND g.status <> 'cancelled' ORDER BY g.play_date, g.id`;
  const ids = rows.map((r) => r.id);
  const [waits, parts, scoreRows, tours, tourParts, members] = await Promise.all([
    ids.length ? db().sql`SELECT game_id, member_id, waiting_since FROM bookings WHERE answer = 'wait' AND game_id = ANY(${ids}::int[])` : [],
    db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents, i.game_id FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
      WHERE i.kind = 'game' AND i.guest_id IS NULL AND r.member_id = ${memberId}`,
    ids.length ? db().sql`SELECT game_id, hole, score FROM scores WHERE player_key = ${"m" + memberId} AND game_id = ANY(${ids}::int[])` : [],
    db().sql`SELECT t.id, t.name, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, t.cost_cents, p.answer
      FROM tour_players p JOIN tours t ON t.id = p.tour_id WHERE p.member_id = ${memberId} ORDER BY t.start_date`,
    db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents, i.tour_id FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
      WHERE i.kind = 'tour' AND r.member_id = ${memberId}`,
    admin ? db().sql`SELECT id, name FROM members ORDER BY LOWER(name), id` : null]);
  const gameAcct = (g) => accountOf(g.answer === "yes" ? owesFor(g, g.cart) : 0, parts.filter((x) => x.game_id === g.id));

  // Booked: events still to come they said Yes to, or are waiting for
  const upcoming = rows.filter((g) => g.play_date >= today && !g.round_closed_at && (g.answer === "yes" || g.answer === "wait")).map((g) => {
    const a = gameAcct(g);
    return { id: g.id, name: g.name, course: g.course, playDate: g.play_date, teeTime: g.tee_time, major: g.major, tour: g.tour, social: !!g.social, status: g.status,
      answer: g.answer, cart: !!g.cart, owesCents: a.totalCents, paidCents: a.paidCents, paid: g.answer === "yes" && (!!g.paid || coveredBy(a)),
      waitingPlace: g.answer === "wait" ? waitingOrder(waits.filter((w) => w.game_id === g.id)).findIndex((w) => w.member_id === memberId) + 1 : null };
  });

  // Still to pay: events they said Yes to (the paid tick settles one), tours they're joining, and this and last year's
  // AGA fees due so far. Payments waiting to be checked don't count yet (checkingCents says how much is waiting).
  const owing = [];
  for (const g of rows.filter((x) => x.answer === "yes")) {
    const a = gameAcct(g), due = g.paid ? 0 : a.balanceCents;
    if (due > 0) owing.push({ kind: "game", id: g.id, what: g.name || g.course, date: g.play_date, upcoming: g.play_date >= today,
      totalCents: a.totalCents, paidCents: a.paidCents, checkingCents: a.checkingCents, dueCents: due });
  }
  for (const t of tours.filter((x) => x.answer === "yes")) {
    const a = accountOf(t.cost_cents, tourParts.filter((x) => x.tour_id === t.id));
    if (a.balanceCents > 0) owing.push({ kind: "tour", id: t.id, what: t.name, date: t.start_date, upcoming: t.start_date >= today,
      totalCents: a.totalCents, paidCents: a.paidCents, checkingCents: a.checkingCents, dueCents: a.balanceCents });
  }
  // The fees and the member's parts for both years, asked for together
  const feeAsks = ["fee", "handicap"].flatMap((kind) => [thisYear - 1, thisYear].map((y) => ({ kind, y }))).filter((f) => FEES[f.kind].applies(m, f.y));
  const feeData = await Promise.all(feeAsks.map((f) => Promise.all([feeOf(f.kind, f.y), feeParts(f.kind, f.y, memberId)])));
  for (const [i, { kind, y }] of feeAsks.entries()) {
    const [amount, myParts] = feeData[i];
    if (!amount) continue;
    const a = feeAccount(kind, y, amount, m, myParts, today);
    const due = a.dueSoFarCents - a.paidCents;
    if (due > 0) owing.push({ kind, id: null, what: `${PAY_KINDS[kind]} ${y}`, year: y, date: `${y}-01-01`, upcoming: false,
      totalCents: a.dueSoFarCents, paidCents: a.paidCents, checkingCents: a.checkingCents, dueCents: due });
  }
  owing.sort((a, b) => a.date.localeCompare(b.date));

  // Rounds played, newest first, each with their playing handicap, strokes and points
  const played = rows.filter((g) => g.answer === "yes" && g.round_closed_at);
  const years = [...new Set([thisYear, ...played.map((g) => +g.play_date.slice(0, 4))])].sort((a, b) => b - a);
  const inYear = played.filter((g) => year === null || +g.play_date.slice(0, 4) === year).reverse();
  const courseIds = [...new Set(inYear.map((g) => g.course_id).filter(Boolean))];
  // Each round's pars and this member's playing handicap as they were when it closed, from its saved cards (migration
  // 0056; only those two, not the whole cards); rounds without saved cards yet are worked out and saved once
  const key = "m" + memberId, roundIds = inYear.map((g) => g.id);
  const [courses, kept] = await Promise.all([
    courseIds.length ? db().sql`SELECT * FROM courses WHERE id = ANY(${courseIds}::int[])` : [],
    roundIds.length ? db().sql`SELECT id, cards IS NOT NULL AS has, cards->'course'->'par' AS par,
        (SELECT p->'hcp' FROM jsonb_array_elements(cards->'players') p WHERE p->>'key' = ${key} LIMIT 1) AS hcp,
        EXISTS (SELECT 1 FROM jsonb_array_elements(cards->'players') p WHERE p->>'key' = ${key}) AS mine
      FROM games WHERE id = ANY(${roundIds}::int[])` : []]);
  const fresh = await savedCards(inYear.filter((g) => !(kept.find((r) => r.id === g.id) || {}).has));
  // { par, hcp } from the saved cards (hcp undefined when they have no card of this member's), or null
  const savedOf = (g) => {
    const c = fresh.get(g.id);
    if (c) { const p = c.players.find((x) => x.key === key); return { par: c.course ? c.course.par : null, hcp: p ? p.hcp : undefined }; }
    const r = kept.find((x) => x.id === g.id);
    return r && r.has ? { par: r.par, hcp: r.mine ? r.hcp : undefined } : null;
  };
  const rounds = [];
  for (const g of inYear) {
    const course = courses.find((c) => c.id === g.course_id) || null, shared = FORMAT_ALLOW[g.format] === undefined, sv = savedOf(g);
    let hcp = sv ? sv.hcp : undefined;
    if (hcp === undefined) {
      const adjust = g.final && !shared ? await adjustmentsBefore(+g.play_date.slice(0, 4), g.play_date) : new Map();
      hcp = playingOf(playingSetupOf(g, course, adjust), g, { index: g.play_index ?? m.handicap_index, tee: g.my_tee, memberId }).hcp;
    }
    let card = null;
    if (!shared) {
      if (Array.isArray(g.card) && g.card.length === 18) card = g.card.map(String);
      else {
        const sc = scoreRows.filter((x) => x.game_id === g.id);
        if (sc.length) { card = Array(18).fill(""); for (const x of sc) card[x.hole - 1] = x.score; }
      }
    }
    const nums = card ? card.map((v) => (/^\d+$/.test(v) ? +v : null)) : null;
    const par = sv ? (Array.isArray(sv.par) ? sv.par.map(Number) : null) : course && Array.isArray(course.par) ? course.par.map(Number) : null;
    const gross = nums && nums.every((v) => v !== null) ? nums.reduce((a, b) => a + b, 0) : null;
    rounds.push({ id: g.id, name: g.name, course: g.course, playDate: g.play_date, major: g.major, tour: g.tour, social: !!g.social, shared,
      points: g.points ?? null, place: g.place_override ?? null, playingHcp: hcp, gross,
      toPar: gross !== null && par ? gross - par.reduce((a, b) => a + b, 0) : null, card: !!card && card.some(Boolean), nums, par });
  }
  // The scoring: averages over full cards (strokes) and rounds with points, the lowest rounds, and each par's holes
  const full = rounds.filter((r) => r.gross !== null), pts = rounds.filter((r) => r.points !== null);
  const avg = (l, f) => (l.length ? Math.round((l.reduce((a, r) => a + f(r), 0) / l.length) * 10) / 10 : null);
  const byPar = [3, 4, 5].map((p) => ({ par: p, holes: 0, strokes: 0, eagles: 0, birdies: 0, pars: 0, bogeys: 0, doubles: 0 }));
  for (const r of rounds) if (r.nums && r.par) r.nums.forEach((v, i) => {
    const b = byPar.find((x) => x.par === r.par[i]);
    if (v === null || !b) return;
    const d = v - b.par;
    b.holes++; b.strokes += v; b[d <= -2 ? "eagles" : d === -1 ? "birdies" : d === 0 ? "pars" : d === 1 ? "bogeys" : "doubles"]++;
  });
  const short = (r) => ({ id: r.id, name: r.name, course: r.course, playDate: r.playDate, gross: r.gross, toPar: r.toPar, points: r.points });
  // Match play (the phone app's My Golf): their knockout matches with a result and singles decided in events, as the
  // Match Play leaderboard counts them, for the year or every year with any
  const mpYears = year !== null ? [year] : [...new Set([...years, ...(await db().sql`SELECT DISTINCT year FROM knockouts`).map((k) => k.year)])];
  const matchPlay = { ko: { won: 0, lost: 0 }, singles: { won: 0, halved: 0, lost: 0 } };
  for (const y of mpYears) {
    const p = (await matchPlayYear(y, memberId)).board.get(memberId);
    if (!p) continue;
    matchPlay.ko.won += p.ko.won; matchPlay.ko.lost += p.ko.lost;
    for (const k of ["won", "halved", "lost"]) matchPlay.singles[k] += p.singles[k];
  }
  return json({
    today, year: year ?? "all", years,
    member: { id: m.id, name: m.name, handicapIndex: m.handicap_index || "", me: m.id === me.id },
    ...(members ? { members: members.map((x) => ({ id: x.id, name: x.name })) } : {}),
    upcoming,
    balances: { items: owing, totalCents: owing.reduce((a, x) => a + x.dueCents, 0) },
    stats: {
      // Social games' rounds count in the scoring (socialRounds), but a social game isn't a win
      rounds: rounds.length, tourRounds: rounds.filter((r) => r.tour).length, socialRounds: rounds.filter((r) => r.social).length, fullCards: full.length,
      wins: rounds.filter((r) => r.place === 1 && !r.social).length,
      avgGross: avg(full, (r) => r.gross), avgToPar: avg(full.filter((r) => r.toPar !== null), (r) => r.toPar), avgPoints: avg(pts, (r) => r.points),
      lowest: full.slice().sort((a, b) => a.gross - b.gross || b.playDate.localeCompare(a.playDate)).slice(0, ANALYSIS_LOWEST).map(short),
      bestPoints: pts.slice().sort((a, b) => b.points - a.points || b.playDate.localeCompare(a.playDate)).slice(0, ANALYSIS_LOWEST).map(short),
      byPar: byPar.filter((b) => b.holes).map((b) => ({ ...b, average: Math.round((b.strokes / b.holes) * 100) / 100,
        toPar: Math.round((b.strokes / b.holes - b.par) * 100) / 100 }))
    },
    matchPlay,
    // Call Outs (migration 0052): made and received, answers, won, halved and lost, each opponent, the list
    callOuts: await calloutStats(memberId, year, me, today),
    rounds: rounds.map(({ nums, par, ...r }) => r)
  });
});

/* ---------- Call Outs (migration 0052, December 2026, the owner asked) ----------
   A bit of fun, apart from the club champs and the knockout: a member calls out another member for a game at a club
   event they'll both play in, with a format from the admin's list, their own rules and what's at stake. Everyone signed
   in sees every call out; only the member called out accepts it or declines it with a reason from the admin's list, and
   the challenger can withdraw it until then. The result isn't stored: once the event's round is closed for everyone, the
   two players' cards decide it (calloutResult()), by the format's method, off full course handicap over 18 holes. */
const CALLOUT_METHODS = { match: "Match play (net, holes won)", stableford: "Stableford (most points)", net: "Stroke play (net)", gross: "Stroke play (gross, no handicap)" };
// The call out a member has made that isn't finished: waiting for an answer, or accepted and still to be played (not once
// the event's day has passed, its round is closed for everyone or it's cancelled). They can only have one (the owner's rule).
async function liveCallout(me, today) {
  const c = (await db().sql`SELECT c.id, c.status, o.name FROM callouts c JOIN games g ON g.id = c.game_id JOIN members o ON o.id = c.opponent_id
    WHERE c.challenger_id = ${me.id} AND c.status IN ('open', 'accepted') AND g.play_date >= ${today} AND g.status <> 'cancelled' AND g.round_closed_at IS NULL
    ORDER BY c.id DESC LIMIT 1`)[0];
  return c ? { id: c.id, name: c.name, accepted: c.status === "accepted" } : null;
}
function vCalloutMethod(v) {
  const m = String(v ?? "");
  if (!Object.hasOwn(CALLOUT_METHODS, m)) fail(400, "Choose how the winner is decided.");
  return m;
}
function vFormatName(v) {
  const n = str(v, 40, "Format name");
  if (!n) fail(400, "Enter the format’s name, for example Grudge match.");
  return n;
}
function vReasonText(v) {
  const n = str(v, 80, "Reason");
  if (!n) fail(400, "Enter the reason, for example Injured.");
  return n;
}
const sameFormat = (e) => { if (isDuplicate(e)) fail(409, "There’s already a format with that name."); throw e; };
const sameReason = (e) => { if (isDuplicate(e)) fail(409, "That reason is already in the list."); throw e; };
const andText = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
// An event a call out can be played at: still to come, not cancelled or a golf tour event, its round not closed, and
// played with your own ball (a shared-ball event has no card each)
const calloutEventOk = (g, today) => g.play_date >= today && g.status !== "cancelled" && !g.tour && !g.social && !g.round_closed_at && FORMAT_ALLOW[g.format] !== undefined;

// A call out's result from its event's cards (roundCards()): { winner: "a" (the challenger), "b" or "halved", text },
// or { winner: null, why } when the cards can't decide it. Full course handicap (no final-game strokes), 18 holes.
function calloutResult(c, cards) {
  if (cards.shared) return { winner: null, why: "The event was played with a shared ball, so there’s no card each." };
  const pa = cards.players.find((p) => p.key === "m" + c.challenger_id), pb = cards.players.find((p) => p.key === "m" + c.opponent_id);
  const none = [!pa && c.a_name, !pb && c.o_name].filter(Boolean);
  if (none.length) return { winner: null, why: `There’s no card for ${andText(none)} from the event.` };
  const full = (p) => p.card.length === 18 && p.card.every((v) => v !== "");
  const short = [!full(pa) && c.a_name, !full(pb) && c.o_name].filter(Boolean);
  if (short.length) return { winner: null, why: `${andText(short)} didn’t have a score on all 18 holes.` };
  const ch = (p) => (p.courseHcp === null ? 0 : p.courseHcp - (p.adjust || 0)); // no Handicap Index: off 0
  const num = (v) => (v === "P" ? null : parseInt(v, 10));
  const pick = (x, y, lowWins) => (x === y ? "halved" : (lowWins ? x < y : x > y) ? "a" : "b");
  if (c.method === "gross" || c.method === "net") {
    if (pa.card.includes("P") || pb.card.includes("P")) return { winner: null, why: "A card has a pick up, so it has no total." };
    const tot = (p) => p.card.reduce((s, v) => s + num(v), 0) - (c.method === "net" ? ch(p) : 0);
    const x = tot(pa), y = tot(pb);
    return { winner: pick(x, y, true), text: `${c.method === "net" ? "Net " : ""}${x} to ${y}`, a: x, b: y };
  }
  const par = cards.course ? cards.course.par : null, si = cards.course ? cards.course.si : null;
  if (!par || par.length !== 18 || par.some((x) => !(x >= 3)) || !si || !siValid(si)) return { winner: null, why: "The event’s course has no full card (pars and stroke indexes) in the app." };
  if (c.method === "stableford") {
    const pts = (p) => p.card.reduce((s, v, i) => s + (v === "P" ? 0 : Math.max(0, 2 + par[i] + strokesOn(ch(p), si[i]) - num(v))), 0);
    const x = pts(pa), y = pts(pb);
    return { winner: pick(x, y, false), text: `${x} to ${y} points`, a: x, b: y };
  }
  // Match play: off the lower course handicap, net scores hole by hole (a pick up loses the hole), in the order played
  const low = Math.min(ch(pa), ch(pb)), gets = [ch(pa) - low, ch(pb) - low];
  const holes = pa.card.map((va, i) => {
    const vb = pb.card[i];
    const na = va === "P" ? null : num(va) - strokesOn(gets[0], si[i]), nb = vb === "P" ? null : num(vb) - strokesOn(gets[1], si[i]);
    if (na === null && nb === null) return "H";
    if (na === null) return "B";
    if (nb === null) return "A";
    return na < nb ? "A" : nb < na ? "B" : "H";
  });
  const r = playResult(holes, pa.start === pb.start ? pa.start : 1);
  return { winner: r.winner === "A" ? "a" : r.winner === "B" ? "b" : "halved", text: r.short === "AS" ? "All square" : r.short, gets };
}

// The call outs as the pages get them, from rows of CALLOUT_SELECT: each with its event, the two players' answers to
// the event, where it stands (state) and, once the event's round is closed for everyone, the result
//   state: open (waiting for an answer), expired (not answered before the event), declined, withdrawn, on (accepted,
//   the event still to be played), cancelled (the event was cancelled), played (a result), noresult (the cards can't decide it: why)
const CALLOUT_SELECT = `c.*, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, a.name AS a_name, o.name AS o_name, f.name AS f_name, r.text AS r_text
  FROM callouts c JOIN games g ON g.id = c.game_id JOIN members a ON a.id = c.challenger_id JOIN members o ON o.id = c.opponent_id
  JOIN callout_formats f ON f.id = c.format_id LEFT JOIN callout_reasons r ON r.id = c.reason_id`;
async function calloutsOut(rows, me, today) {
  const ids = [...new Set(rows.map((c) => c.game_id))];
  const [games, bk, taken] = ids.length ? await Promise.all([db().sql`SELECT ${gameColumns()} FROM games g WHERE g.id = ANY(${ids}::int[])`,
    db().sql`SELECT game_id, member_id, answer FROM bookings WHERE game_id = ANY(${ids}::int[])`,
    // The ones I've accepted at these events: only one an event (the owner's rule)
    db().sql`SELECT c.id, c.game_id, m.name FROM callouts c JOIN members m ON m.id = c.challenger_id WHERE c.opponent_id = ${me.id} AND c.status = 'accepted' AND c.game_id = ANY(${ids}::int[])`]) : [[], [], []];
  const gameOf = new Map(games.map((g) => [g.id, g]));
  const answerOf = (gid, mid) => (bk.find((b) => b.game_id === gid && b.member_id === mid) || {}).answer || null;
  // The cards of each event closed for everyone with an accepted call out (once an event)
  const closed = games.filter((g) => g.round_closed_at && g.status !== "cancelled" && rows.some((c) => c.game_id === g.id && c.status === "accepted"));
  const cards = await savedCards(closed);
  return rows.map((c) => {
    const g = gameOf.get(c.game_id);
    let state = c.status, res = null;
    if (c.status === "open") state = g.status === "cancelled" ? "cancelled" : g.round_closed_at || g.play_date < today ? "expired" : "open";
    if (c.status === "accepted") {
      if (g.status === "cancelled") state = "cancelled";
      else if (!g.round_closed_at) state = "on";
      else { res = calloutResult(c, cards.get(g.id)); state = res.winner ? "played" : "noresult"; }
    }
    return {
      id: c.id,
      challenger: { id: c.challenger_id, name: c.a_name, me: c.challenger_id === me.id },
      opponent: { id: c.opponent_id, name: c.o_name, me: c.opponent_id === me.id },
      game: { id: g.id, name: g.name, course: g.course, playDate: g.play_date, teeTime: g.tee_time, status: g.status, roundClosed: !!g.round_closed_at, format: g.format },
      format: { id: c.format_id, name: c.f_name, method: c.method, methodName: CALLOUT_METHODS[c.method] },
      rules: c.rules, stake: c.stake, status: c.status, state, reason: c.r_text || null,
      createdAt: c.created_at, answeredAt: c.answered_at,
      // Their answers to the event: yes, wait, no or null (not answered)
      booked: { challenger: answerOf(g.id, c.challenger_id), opponent: answerOf(g.id, c.opponent_id) },
      result: res && res.winner ? { winner: res.winner === "a" ? "challenger" : res.winner === "b" ? "opponent" : "halved", text: res.text } : null,
      why: res && !res.winner ? res.why : null,
      canAnswer: state === "open" && c.opponent_id === me.id,
      // Whose call out I've already accepted at this event: this one can then only be declined
      acceptedOther: state === "open" && c.opponent_id === me.id ? (taken.find((t) => t.game_id === c.game_id && t.id !== c.id) || {}).name || null : null,
      canWithdraw: state === "open" && c.challenger_id === me.id,
      canDelete: me.role === "admin"
    };
  });
}
async function calloutById(id, me, today) {
  const rows = await db().sql`SELECT ${db().sql.raw(CALLOUT_SELECT)} WHERE c.id = ${id}`;
  if (!rows.length) fail(404, "That call out isn’t there any more.");
  return (await calloutsOut(rows, me, today))[0];
}
const calloutLists = async () => ({
  formats: (await db().sql`SELECT id, name, method FROM callout_formats WHERE removed_at IS NULL ORDER BY id`).map((f) => ({ id: f.id, name: f.name, method: f.method, methodName: CALLOUT_METHODS[f.method] })),
  reasons: (await db().sql`SELECT id, text FROM callout_reasons WHERE removed_at IS NULL ORDER BY id`).map((r) => ({ id: r.id, text: r.text }))
});

// The call outs for a year (?year=, this one to start with) by their event's day, newest first; this year's also has
// every call out still to be played. ?form=1 adds what the New call out form offers: the members who can be called out
// and the events a call out can be played at.
route("GET", "/callouts", async ({ me, url }) => {
  need(me);
  const today = nzToday(), thisYear = +today.slice(0, 4);
  const yq = url.searchParams.get("year"), year = yq ? +vYear(yq) : thisYear;
  // Only the year's call outs are read (and this year's, those still to be played), not every one (from the code review)
  const [yearRows, rows] = await Promise.all([
    db().sql`SELECT DISTINCT EXTRACT(YEAR FROM g.play_date)::int AS y FROM callouts c JOIN games g ON g.id = c.game_id`,
    db().sql`SELECT ${db().sql.raw(CALLOUT_SELECT)} WHERE (g.play_date >= ${year + "-01-01"} AND g.play_date <= ${year + "-12-31"})
      OR (${year === thisYear}::boolean AND g.play_date >= ${today} AND c.status IN ('open', 'accepted'))
      ORDER BY g.play_date DESC, c.created_at DESC, c.id DESC`]);
  const years = [...new Set([thisYear, ...yearRows.map((r) => r.y)])].sort((a, b) => b - a);
  const out = { today, year, years, callouts: await calloutsOut(rows, me, today), live: await liveCallout(me, today), ...(await calloutLists()) };
  if (url.searchParams.get("form")) {
    out.members = (await db().sql`SELECT id, name FROM members WHERE status = 'active' AND id <> ${me.id} ORDER BY LOWER(name), id`).map((m) => ({ id: m.id, name: m.name }));
    const games = await db().sql`SELECT ${gameColumns()}, (SELECT b.answer FROM bookings b WHERE b.game_id = g.id AND b.member_id = ${me.id}) AS my_answer
      FROM games g WHERE g.play_date >= ${today} AND g.status <> 'cancelled' AND NOT g.tour AND NOT g.social AND g.round_closed_at IS NULL ORDER BY g.play_date, g.tee_time NULLS FIRST, g.id`;
    out.events = games.filter((g) => calloutEventOk(g, today)).slice(0, 30)
      .map((g) => ({ id: g.id, name: g.name, course: g.course, playDate: g.play_date, teeTime: g.tee_time, format: g.format, mine: g.my_answer || null }));
  }
  return json(out);
});
route("GET", "/callouts/:id", async ({ me }, id) => {
  need(me);
  const today = nzToday();
  return json({ today, callout: await calloutById(+id, me, today), ...(await calloutLists()) });
});
// A new call out: { opponentId, gameId, formatId, rules, stake }
route("POST", "/callouts", async ({ me, body }) => {
  need(me);
  const today = nzToday(), opp = Number(body.opponentId), gid = Number(body.gameId), fid = Number(body.formatId);
  if (!Number.isInteger(opp) || opp < 1) fail(400, "Choose who you’re calling out.");
  if (opp === me.id) fail(400, "You can’t call yourself out.");
  const o = (await db().sql`SELECT id, name, status FROM members WHERE id = ${opp}`)[0];
  if (!o || o.status !== "active") fail(400, "Choose a member who has set up their account.");
  if (!Number.isInteger(gid) || gid < 1) fail(400, "Choose the event you’ll play it at.");
  const g = (await db().sql`SELECT ${gameColumns()} FROM games g WHERE g.id = ${gid}`)[0];
  if (!g || !calloutEventOk(g, today)) fail(400, "Choose an event still to come that’s played with your own ball (not a golf tour event).");
  const f = Number.isInteger(fid) && fid > 0 ? (await db().sql`SELECT id, method FROM callout_formats WHERE id = ${fid} AND removed_at IS NULL`)[0] : null;
  if (!f) fail(400, "Choose a format from the list.");
  const stake = str(body.stake, 200, "What’s at stake");
  if (!stake) fail(400, "Say what’s at stake, for example Loser buys the coffees.");
  const rules = str(body.rules, 500, "Rules");
  const live = await liveCallout(me, today);
  if (live) fail(400, live.accepted ? `You can only call out one person at a time. You’re playing ${live.name}: once that’s played you can call out someone else.`
    : `You can only call out one person at a time. You’re waiting for ${live.name} to answer: withdraw that one first to call out someone else.`);
  if ((await db().sql`SELECT 1 FROM callouts WHERE opponent_id = ${o.id} AND game_id = ${g.id} AND status = 'accepted' AND challenger_id <> ${me.id}`).length)
    fail(400, `${o.name} has already accepted a call out at that event. Choose another event, or someone else.`);
  const rows = await Promise.resolve(db().sql`INSERT INTO callouts (challenger_id, opponent_id, game_id, format_id, method, rules, stake)
    VALUES (${me.id}, ${o.id}, ${g.id}, ${f.id}, ${f.method}, ${rules}, ${stake}) RETURNING id`)
    .catch((e) => { if (isDuplicate(e)) fail(409, `You and ${o.name} already have a call out at that event.`); throw e; });
  return json({ callout: await calloutById(rows[0].id, me, today) });
});
// The member called out answers: { answer: "accept" } or { answer: "decline", reasonId }
route("POST", "/callouts/:id/answer", async ({ me, body }, id) => {
  need(me);
  const today = nzToday(), c = await calloutById(+id, me, today);
  if (!c.opponent.me) fail(403, `Only ${c.opponent.name} can answer this call out.`);
  if (c.state !== "open") fail(400, "This call out can’t be answered any more.");
  let rows;
  if (body.answer === "accept") {
    if (c.acceptedOther) fail(400, `You’ve already accepted ${c.acceptedOther}’s call out at this event, and you can only accept one an event.`);
    rows = await db().sql`UPDATE callouts c SET status = 'accepted', answered_at = NOW() WHERE c.id = ${c.id} AND c.status = 'open'
      AND NOT EXISTS (SELECT 1 FROM callouts x WHERE x.opponent_id = c.opponent_id AND x.game_id = c.game_id AND x.status = 'accepted') RETURNING c.id`;
  } else if (body.answer === "decline") {
    const rid = Number(body.reasonId);
    const r = Number.isInteger(rid) && rid > 0 ? (await db().sql`SELECT id FROM callout_reasons WHERE id = ${rid} AND removed_at IS NULL`)[0] : null;
    if (!r) fail(400, "Choose a reason from the list.");
    rows = await db().sql`UPDATE callouts SET status = 'declined', reason_id = ${r.id}, answered_at = NOW() WHERE id = ${c.id} AND status = 'open' RETURNING id`;
  } else fail(400, "Accept or decline the call out.");
  if (!rows.length) fail(409, "This call out has just been withdrawn.");
  return json({ callout: await calloutById(c.id, me, today) });
});
// The challenger takes it back, until it's answered
route("POST", "/callouts/:id/withdraw", async ({ me }, id) => {
  need(me);
  const today = nzToday(), c = await calloutById(+id, me, today);
  if (!c.challenger.me) fail(403, `Only ${c.challenger.name} can withdraw this call out.`);
  if (c.state !== "open") fail(400, "This call out has been answered, so it can’t be withdrawn.");
  const rows = await db().sql`UPDATE callouts SET status = 'withdrawn', answered_at = NOW() WHERE id = ${c.id} AND status = 'open' RETURNING id`;
  if (!rows.length) fail(409, "This call out has just been answered.");
  return json({ callout: await calloutById(c.id, me, today) });
});
// The admin takes any call out away (its rules and stake are seen by everyone)
route("DELETE", "/callouts/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`DELETE FROM callouts WHERE id = ${+id} RETURNING id`;
  if (!rows.length) fail(404, "That call out isn’t there any more.");
  return json({ ok: true });
});

// The admin's lists: the formats (each with how the winner is decided) and the reasons for declining, each with the
// number of call outs that used it. Removing one keeps it in the call outs that have it.
route("GET", "/callout-setup", async ({ me }) => {
  need(me, "admin");
  const [formats, reasons] = await Promise.all([
    db().sql`SELECT f.id, f.name, f.method, (SELECT COUNT(*)::int FROM callouts WHERE format_id = f.id) AS uses FROM callout_formats f WHERE f.removed_at IS NULL ORDER BY f.id`,
    db().sql`SELECT r.id, r.text, (SELECT COUNT(*)::int FROM callouts WHERE reason_id = r.id) AS uses FROM callout_reasons r WHERE r.removed_at IS NULL ORDER BY r.id`]);
  return json({ methods: CALLOUT_METHODS, formats: formats.map((f) => ({ ...f, methodName: CALLOUT_METHODS[f.method] })), reasons });
});
route("POST", "/callout-formats", async ({ me, body }) => {
  need(me, "admin");
  const name = vFormatName(body.name), method = vCalloutMethod(body.method);
  const rows = await Promise.resolve(db().sql`INSERT INTO callout_formats (name, method, created_by, updated_by) VALUES (${name}, ${method}, ${me.id}, ${me.id}) RETURNING id, name, method`).catch(sameFormat);
  return json({ format: rows[0] });
});
// A new method counts for call outs made from then on
route("PUT", "/callout-formats/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const name = vFormatName(body.name), method = vCalloutMethod(body.method);
  const rows = await Promise.resolve(db().sql`UPDATE callout_formats SET name = ${name}, method = ${method}, updated_by = ${me.id}, updated_at = NOW()
    WHERE id = ${+id} AND removed_at IS NULL RETURNING id, name, method`).catch(sameFormat);
  if (!rows.length) fail(404, "That format isn’t there any more.");
  return json({ format: rows[0] });
});
route("DELETE", "/callout-formats/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`UPDATE callout_formats SET removed_at = NOW(), updated_by = ${me.id} WHERE id = ${+id} AND removed_at IS NULL RETURNING id`;
  if (!rows.length) fail(404, "That format isn’t there any more.");
  return json({ ok: true });
});
route("POST", "/callout-reasons", async ({ me, body }) => {
  need(me, "admin");
  const text = vReasonText(body.text);
  const rows = await Promise.resolve(db().sql`INSERT INTO callout_reasons (text, created_by, updated_by) VALUES (${text}, ${me.id}, ${me.id}) RETURNING id, text`).catch(sameReason);
  return json({ reason: rows[0] });
});
route("PUT", "/callout-reasons/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const text = vReasonText(body.text);
  const rows = await Promise.resolve(db().sql`UPDATE callout_reasons SET text = ${text}, updated_by = ${me.id}, updated_at = NOW()
    WHERE id = ${+id} AND removed_at IS NULL RETURNING id, text`).catch(sameReason);
  if (!rows.length) fail(404, "That reason isn’t there any more.");
  return json({ reason: rows[0] });
});
route("DELETE", "/callout-reasons/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`UPDATE callout_reasons SET removed_at = NOW(), updated_by = ${me.id} WHERE id = ${+id} AND removed_at IS NULL RETURNING id`;
  if (!rows.length) fail(404, "That reason isn’t there any more.");
  return json({ ok: true });
});

// A member's call outs for Golf Analysis (a year by the event's day, or every year): how many they made and received,
// how they were answered, won, halved and lost, their record against each opponent, and the list, newest first
async function calloutStats(memberId, year, me, today) {
  const rows = (await db().sql`SELECT ${db().sql.raw(CALLOUT_SELECT)} WHERE c.challenger_id = ${memberId} OR c.opponent_id = ${memberId}
    ORDER BY g.play_date DESC, c.created_at DESC, c.id DESC`).filter((c) => year === null || +c.play_date.slice(0, 4) === year);
  const list = await calloutsOut(rows, me, today);
  const s = { made: 0, received: 0, accepted: 0, declined: 0, waiting: 0, won: 0, halved: 0, lost: 0, noResult: 0, rivals: [], list: [] };
  const rivals = new Map();
  for (const c of list) {
    const made = c.challenger.id === memberId, other = made ? c.opponent : c.challenger, side = made ? "challenger" : "opponent";
    s[made ? "made" : "received"]++;
    if (c.status === "accepted") s.accepted++;
    if (c.status === "declined") s.declined++;
    if (c.state === "open") s.waiting++;
    if (c.state === "noresult") s.noResult++;
    const outcome = c.result ? (c.result.winner === "halved" ? "halved" : c.result.winner === side ? "won" : "lost") : null;
    if (outcome) {
      s[outcome]++;
      const r = rivals.get(other.id) || { id: other.id, name: other.name, won: 0, halved: 0, lost: 0 };
      r[outcome]++; rivals.set(other.id, r);
    }
    s.list.push({ id: c.id, made, other: other.name, game: c.game, format: c.format.name, stake: c.stake, state: c.state, outcome,
      text: c.result ? c.result.text : "", reason: c.reason, why: c.why });
  }
  s.rivals = [...rivals.values()].sort((a, b) => (b.won + b.halved + b.lost) - (a.won + a.halved + a.lost) || a.name.localeCompare(b.name));
  return s;
}

// A call out as the leaderboard and a previous round list it: the two players, the winner and the score
const calloutLine = (c) => ({ id: c.id, challenger: c.challenger, opponent: c.opponent, winner: c.result ? c.result.winner : null, text: c.result ? c.result.text : "",
  why: c.why, format: c.format.name, stake: c.stake, game: { id: c.game.id, name: c.game.name, course: c.game.course, playDate: c.game.playDate, roundClosed: c.game.roundClosed } });
// The call outs accepted for an event whose round is closed for everyone: each with its result (or why there's none)
async function eventCallouts(gameId, me) {
  const rows = await db().sql`SELECT ${db().sql.raw(CALLOUT_SELECT)} WHERE c.game_id = ${gameId} AND c.status = 'accepted' ORDER BY c.created_at, c.id`;
  return (await calloutsOut(rows, me, nzToday())).filter((c) => c.state === "played" || c.state === "noresult").map(calloutLine);
}
// The Call Outs leaderboard for a year (?year=, by the event's day): every member with a call out played, 1 point for a
// win and ½ for a halved one, placed by points, then wins (level on both share a place); and every result, newest first
route("GET", "/callout-board", async ({ me, url }) => {
  need(me);
  const today = nzToday(), yq = url.searchParams.get("year"), year = yq ? +vYear(yq) : +today.slice(0, 4);
  const rows = await db().sql`SELECT ${db().sql.raw(CALLOUT_SELECT)} WHERE c.status = 'accepted' AND g.round_closed_at IS NOT NULL AND g.status <> 'cancelled'
    AND g.play_date >= ${year + "-01-01"} AND g.play_date <= ${year + "-12-31"} ORDER BY g.play_date DESC, c.created_at DESC, c.id DESC`;
  const played = (await calloutsOut(rows, me, today)).filter((c) => c.state === "played");
  const by = new Map();
  const add = (p, outcome) => {
    const r = by.get(p.id) || { id: p.id, name: p.name, me: p.me, played: 0, won: 0, halved: 0, lost: 0, points: 0 };
    r.played++; r[outcome]++; r.points += outcome === "won" ? 1 : outcome === "halved" ? 0.5 : 0;
    by.set(p.id, r);
  };
  for (const c of played) {
    const w = c.result.winner;
    add(c.challenger, w === "halved" ? "halved" : w === "challenger" ? "won" : "lost");
    add(c.opponent, w === "halved" ? "halved" : w === "opponent" ? "won" : "lost");
  }
  const players = [...by.values()].sort((a, b) => b.points - a.points || b.won - a.won || a.name.localeCompare(b.name));
  players.forEach((p, i) => { const q = players[i - 1]; p.place = q && q.points === p.points && q.won === p.won ? q.place : i + 1; });
  return json({ today, year, players, results: played.map(calloutLine) });
});

/* ---------- Vendors (the admin only, December 2026, the owner asked) ----------
   The businesses and people the club pays: Money out offers their names for "Paid to" (not enforced: any name can be
   typed). Their GST numbers wait for the GST return (stage 6). */
const vendorOut = (v) => ({ id: v.id, name: v.name, address: v.address, location: v.location, contactName: v.contact_name, contactNumber: v.contact_number, gstNumber: v.gst_number });
// An NZ GST number has 8 or 9 digits, written 12-345-678 or 123-456-789
function vGst(v) {
  v = str(v, 20, "GST number");
  if (!v) return "";
  const d = v.replace(/[\s-]/g, "");
  if (!/^\d{8,9}$/.test(d)) fail(400, "A GST number has 8 or 9 digits, for example 123-456-789.");
  return d.length === 9 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
}
function vendorFields(body) {
  const name = str(body.name, 80, "Vendor name");
  if (!name) fail(400, "Enter the vendor’s name.");
  return { name, address: str(body.address, 200, "Address"), location: str(body.location, 60, "Location"), contactName: str(body.contactName, 80, "Contact name"),
    contactNumber: vPhone(body.contactNumber), gstNumber: vGst(body.gstNumber) };
}
const sameVendorName = (e) => { if (isDuplicate(e)) fail(409, "There’s already a vendor with that name."); throw e; };
route("GET", "/vendors", async ({ me }) => {
  need(me, "admin");
  const rows = await db().sql`SELECT v.*, COUNT(o.id)::int AS payments, COALESCE(SUM(o.amount_cents), 0)::int AS total_cents, to_char(MAX(o.paid_on), 'YYYY-MM-DD') AS last_paid
    FROM vendors v LEFT JOIN money_out o ON LOWER(o.payee) = LOWER(v.name) GROUP BY v.id ORDER BY LOWER(v.name)`;
  return json({ vendors: rows.map((v) => ({ ...vendorOut(v), payments: v.payments, totalCents: v.total_cents, lastPaid: v.last_paid })) });
});
route("POST", "/vendors", async ({ me, body }) => {
  need(me, "admin");
  const f = vendorFields(body);
  const rows = await Promise.resolve(db().sql`INSERT INTO vendors (name, address, location, contact_name, contact_number, gst_number, created_by, updated_by)
    VALUES (${f.name}, ${f.address}, ${f.location}, ${f.contactName}, ${f.contactNumber}, ${f.gstNumber}, ${me.id}, ${me.id}) RETURNING *`).catch(sameVendorName);
  return json({ vendor: vendorOut(rows[0]) });
});
route("PUT", "/vendors/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const f = vendorFields(body);
  const rows = await Promise.resolve(db().sql`UPDATE vendors SET name = ${f.name}, address = ${f.address}, location = ${f.location}, contact_name = ${f.contactName},
    contact_number = ${f.contactNumber}, gst_number = ${f.gstNumber}, updated_by = ${me.id}, updated_at = NOW() WHERE id = ${+id} RETURNING *`).catch(sameVendorName);
  if (!rows.length) fail(404, "That vendor isn’t there any more.");
  return json({ vendor: vendorOut(rows[0]) });
});
// Deleting a vendor leaves the payments made to them as they are
route("DELETE", "/vendors/:id", async ({ me }, id) => {
  need(me, "admin");
  const rows = await db().sql`DELETE FROM vendors WHERE id = ${+id} RETURNING id`;
  if (!rows.length) fail(404, "That vendor isn’t there any more.");
  return json({ ok: true });
});

// The financial year's payments out, newest first, the totals by type (the usual ones first, then the admin's own),
// and what the form offers: the types used before, the vendors and payees used before, and the events around the year
route("GET", "/finance/out", async ({ me, url }) => {
  need(me, "admin");
  const { year, from, to } = fyRange(url);
  const [rows, used, payees, games, vendors] = await Promise.all([
    db().sql`SELECT ${db().sql.raw(OUT_COLUMNS)} FROM money_out o LEFT JOIN games g ON g.id = o.game_id
      WHERE o.paid_on BETWEEN ${from}::date AND ${to}::date ORDER BY o.paid_on DESC, o.id DESC`,
    db().sql`SELECT DISTINCT category FROM money_out ORDER BY category`,
    db().sql`SELECT payee FROM money_out GROUP BY payee ORDER BY MAX(paid_on) DESC LIMIT 200`,
    db().sql`SELECT id, name, course, to_char(play_date, 'YYYY-MM-DD') AS play_date, status FROM games
      WHERE NOT social AND play_date BETWEEN ${addDays(from, -92)}::date AND ${addDays(to, 92)}::date ORDER BY play_date DESC, id DESC`,
    db().sql`SELECT * FROM vendors ORDER BY LOWER(name)`]);
  // "Paid to" offers the vendors first, then the other names used before (any name can still be typed)
  const vNames = new Set(vendors.map((v) => v.name.toLowerCase()));
  const offered = vendors.map((v) => v.name).concat(payees.map((p) => p.payee).filter((n) => !vNames.has(n.toLowerCase())));
  const out = rows.map(outOut), kinds = [...OUT_KINDS, ...used.map((x) => x.category).filter((c) => !OUT_KINDS.includes(c))];
  const byKind = kinds.map((k) => ({ name: k, totalCents: out.filter((o) => o.category === k).reduce((a, o) => a + o.amountCents, 0) })).filter((k) => k.totalCents);
  return json({ today: nzToday(), year, from, to, kinds: OUT_KINDS, categories: kinds, payees: offered, vendors: vendors.map(vendorOut), payments: out, byKind,
    totalCents: out.reduce((a, o) => a + o.amountCents, 0), games: games.map((g) => ({ id: g.id, name: g.name, course: g.course, playDate: g.play_date, status: g.status })) });
});
route("POST", "/finance/out", async ({ me, body }) => {
  need(me, "admin");
  const f = await outFields(body);
  const rows = await db().sql`INSERT INTO money_out (paid_on, payee, description, category, amount_cents, game_id, created_by)
    VALUES (${f.paidOn}, ${f.payee}, ${f.description}, ${f.category}, ${f.amount}, ${f.gameId}, ${me.id}) RETURNING id`;
  return json({ payment: outOut(await outById(rows[0].id)) });
});
route("PUT", "/finance/out/:id", async ({ me, body }, id) => {
  need(me, "admin");
  const o = await outById(+id);
  const f = await outFields(body);
  await db().sql`UPDATE money_out SET paid_on = ${f.paidOn}, payee = ${f.payee}, description = ${f.description}, category = ${f.category},
    amount_cents = ${f.amount}, game_id = ${f.gameId}, updated_by = ${me.id}, updated_at = NOW() WHERE id = ${o.id}`;
  return json({ payment: outOut(await outById(o.id)) });
});
route("DELETE", "/finance/out/:id", async ({ me }, id) => {
  need(me, "admin");
  const o = await outById(+id);
  await db().sql`DELETE FROM money_out WHERE id = ${o.id}`;
  return json({ ok: true });
});

// Reports (the admin only). An event's payments: everyone who accepted it (members who said Yes, and guests), each
// with the game cost, cart cost, total, paid (confirmed) and outstanding; waiting to be checked shown apart. Then its
// costs (Money out for the event) and what it made: confirmed money in for it less its costs.
route("GET", "/finance/reports/game/:id", async ({ me }, id) => {
  need(me, "admin");
  const g = await gameById(+id);
  const [rows, guests, parts, costs] = await Promise.all([
    db().sql`SELECT m.id, m.name, b.cart, b.paid FROM bookings b JOIN members m ON m.id = b.member_id WHERE b.game_id = ${g.id} AND b.answer = 'yes' ORDER BY LOWER(m.name), m.id`,
    guestsOf(g.id), receiptPartsFor("game", g.id),
    db().sql`SELECT ${db().sql.raw(OUT_COLUMNS)} FROM money_out o LEFT JOIN games g ON g.id = o.game_id WHERE o.game_id = ${g.id} ORDER BY o.paid_on, o.id`]);
  // Money in for the event (confirmed, anyone's) and its costs
  const receivedCents = parts.filter((x) => x.status === "confirmed").reduce((a, x) => a + x.amount_cents, 0);
  const costCents = costs.reduce((a, o) => a + o.amount_cents, 0);
  const money = { receivedCents, costCents, netCents: receivedCents - costCents, costs: costs.map(outOut) };
  const line = (name, guest, cart, tick, list) => {
    const a = accountOf(owesFor(g, cart), list);
    return { name, guest, gameCents: g.price_game_cents, cartCents: cart ? g.price_cart_cents : 0, totalCents: a.totalCents, paidCents: a.paidCents,
      checkingCents: a.checkingCents, outstandingCents: Math.max(0, a.balanceCents), paidTick: !!tick };
  };
  return json({ game: gameOut(g), ...money, rows: [
    ...rows.map((r) => line(r.name, false, r.cart, r.paid, parts.filter((x) => x.member_id === r.id && !x.guest_id))),
    ...guests.map((x) => line(x.name, true, x.cart, x.paid, parts.filter((p) => p.guest_id === x.id)))] });
});
// A tour's payments: everyone joining (and anyone else with a payment), with the total, paid and outstanding
route("GET", "/finance/reports/tour/:id", async ({ me }, id) => {
  need(me, "admin");
  const t = await tourById(+id);
  const rows = await db().sql`SELECT p.member_id, p.answer, m.name FROM tour_players p JOIN members m ON m.id = p.member_id WHERE p.tour_id = ${t.id}`;
  const money = await tourPayments(t, rows, me);
  return json({ tour: tourOut(t), rows: money.payments.players.map((p) => ({ name: p.name, answer: p.answer, totalCents: p.totalCents, paidCents: p.paidCents,
    checkingCents: p.checkingCents, outstandingCents: Math.max(0, p.balanceCents), owedBackCents: Math.max(0, -p.balanceCents) })) });
});

// AGA Subs, the yearly fee (migration 0033), and the AGC Handicap fee (migration 0034; Golf NZ affiliation through the
// Afrikaans Golf Club, renamed from AGA Yearly Fee and AGA Handicap in December 2026, the owner asked), the owner's rules. The admin sets each
// for a calendar year (fee_years, by kind). The yearly fee: full members only, paid in two halves, January to June and
// July to December. The handicap fee: AGA Handicap Members (whatever their membership), one payment for the year. Each
// part is due on its first day, or the day someone starts if that's later. Someone who starts during a part (joins the
// club, or becomes a handicap member: handicap_from, else the day they joined) pays for the months left in it, the month
// they start included, to the nearest dollar (joining in February: 5 of 6 months); nothing for a part that ended before.
// Payments for either say their year (receipt_items.fee_year). Someone whose full membership ended, or who resigned
// as a handicap member (migration 0035: full_until, handicap_until), pays for the year it ended in, and nothing after it.
const paysIn = (now, until, year) => (now || !!until) && (!until || year <= +until.slice(0, 4));
const FEES = {
  fee: { parts: [{ name: "January to June", from: 1, months: 6 }, { name: "July to December", from: 7, months: 6 }],
    applies: (m, year) => paysIn(m.membership === "full", m.full_until, year), start: (m) => m.joined, end: (m) => m.full_until || "",
    notYours: "AGA Subs are paid by full members only." },
  handicap: { parts: [{ name: "January to December", from: 1, months: 12 }],
    applies: (m, year) => paysIn(!!m.handicap_member, m.hcp_until, year), start: (m) => m.hcp_from || m.joined, end: (m) => m.hcp_until || "",
    notYours: "The AGC Handicap is paid by AGC Handicap Members only." }
};
function feeHalves(year, yearCents, start, today, parts = FEES.fee.parts) {
  const sy = +start.slice(0, 4), sm = +start.slice(5, 7);
  let given = 0;
  return parts.map((h, i) => {
    const partCents = i === parts.length - 1 ? yearCents - given : Math.floor((yearCents * h.months) / 12), end = h.from + h.months - 1;
    given += partCents;
    const months = sy < year || (sy === year && sm <= h.from) ? h.months : sy > year || sm > end ? 0 : end + 1 - sm;
    const first = `${year}-${String(h.from).padStart(2, "0")}-01`, dueOn = months && start > first ? start : first;
    const cents = months === h.months ? partCents : Math.round((partCents * months) / h.months / 100) * 100;
    return { name: h.name, dueOn, months, of: h.months, cents, due: today >= dueOn };
  });
}
// A member's fee for the year: the parts (halves), and as an account the year's total (yearCents, the owner's choice,
// December 2026: a year still to come shows what will be owed), paid (confirmed), waiting to be checked and the
// balance, and what's due so far (dueSoFarCents: the parts whose day has come). Nothing to pay unless it applies to them.
function feeAccount(kind, year, yearCents, m, parts, today) {
  const c = FEES[kind];
  const halves = c.applies(m, year) && yearCents ? feeHalves(year, yearCents, c.start(m), today, c.parts) : [];
  const total = halves.reduce((a, h) => a + h.cents, 0);
  return { ...accountOf(total, parts), yearCents: total, dueSoFarCents: halves.reduce((a, h) => a + (h.due ? h.cents : 0), 0), halves };
}
const FEE_MEMBER_COLUMNS = `id, name, membership, handicap_member, to_char(handicap_from, 'YYYY-MM-DD') AS hcp_from,
  to_char(full_until, 'YYYY-MM-DD') AS full_until, to_char(handicap_until, 'YYYY-MM-DD') AS hcp_until,
  to_char(COALESCE(joined_on, (created_at AT TIME ZONE 'Pacific/Auckland')::date), 'YYYY-MM-DD') AS joined`;
const feeYearOf = (q) => (q ? +vYear(q) : +nzToday().slice(0, 4));
async function feeOf(kind, year) {
  const row = (await db().sql`SELECT amount_cents FROM fee_years WHERE kind = ${kind} AND year = ${year}`)[0];
  return row ? row.amount_cents : null;
}
// Every member's parts for a year, or one member's (memberId: read only theirs, from the code review)
const feeParts = (kind, year, memberId = null) => memberId
  ? db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
    WHERE i.kind = ${kind} AND i.fee_year = ${year} AND r.member_id = ${memberId} ORDER BY r.received_on, r.id`
  : db().sql`SELECT ${db().sql.raw(RECEIPT_COLUMNS)}, i.amount_cents FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id
    WHERE i.kind = ${kind} AND i.fee_year = ${year} ORDER BY r.received_on, r.id`;
const feeYears = (kind) => db().sql`SELECT year, amount_cents FROM fee_years WHERE kind = ${kind} ORDER BY year`;
// The routes, the same for both: /me/fee and /me/handicap for members, /finance/fees and /finance/handicap for the admin
for (const [kind, mine, fin] of [["fee", "fee", "fees"], ["handicap", "handicap", "handicap"]]) {
  const c = FEES[kind];
  // Yours (?year=, this year to start with): whether you pay it, the fee, your parts, your payments, and where to pay.
  // startOn: the day it counts from (joinedOn: the day you joined the club).
  route("GET", `/me/${mine}`, async ({ me, url }) => {
    need(me);
    const year = feeYearOf(url.searchParams.get("year")), today = nzToday();
    const [m, amount, parts, bank, years] = await Promise.all([
      db().sql`SELECT ${db().sql.raw(FEE_MEMBER_COLUMNS)} FROM members WHERE id = ${me.id}`.then((r) => r[0]), feeOf(kind, year),
      feeParts(kind, year, me.id), payTo(), feeYears(kind)]);
    return json({ kind, today, year, applies: c.applies(m, year), amountCents: amount, joinedOn: m.joined, startOn: c.start(m), endOn: c.end(m), payTo: bank,
      years: years.map((y) => y.year), myPayments: feeAccount(kind, year, amount || 0, m, parts, today) });
  });
  // Someone it applies to adds the payment they've made for a year (it waits for the admin to check it), and deletes one
  // of their own while it waits
  route("POST", `/me/${mine}/payments`, async ({ me, body }) => {
    need(me);
    const year = feeYearOf(body.year);
    const m = (await db().sql`SELECT ${db().sql.raw(FEE_MEMBER_COLUMNS)} FROM members WHERE id = ${me.id}`)[0];
    if (!c.applies(m, year)) fail(400, c.notYours);
    if ((await feeOf(kind, year)) === null) fail(400, `The fee for ${year} hasn’t been set yet, so there’s nothing to pay.`);
    await addOwnPayment(me, paymentFields(body), { kind, fee_year: year });
    return json({ ok: true });
  });
  route("DELETE", `/me/${mine}/payments/:id`, async ({ me }, payId) => {
    need(me);
    await deleteReceipt(me, +payId, { kind, field: null, id: null }, true);
    return json({ ok: true });
  });
  // The admin: the fee for a year (an amount, or empty to take it away; the year is the :id), and the outstanding fees
  // report: everyone it applies to (and anyone else with a payment for the year) with the year's fee, what's due so far,
  // paid (confirmed), waiting to be checked and outstanding, by name
  route("PUT", `/finance/${fin}/:id`, async ({ me, body }, year) => {
    need(me, "admin");
    const y = +vYear(year);
    if (body.amount === "" || body.amount === null || body.amount === undefined) await db().sql`DELETE FROM fee_years WHERE kind = ${kind} AND year = ${y}`;
    else {
      const cents = vMoney(body.amount);
      await db().sql`INSERT INTO fee_years (kind, year, amount_cents, updated_by) VALUES (${kind}, ${y}, ${cents}, ${me.id})
        ON CONFLICT (kind, year) DO UPDATE SET amount_cents = EXCLUDED.amount_cents, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
    }
    return json({ ok: true });
  });
  route("GET", `/finance/${fin}`, async ({ me, url }) => {
    need(me, "admin");
    const year = feeYearOf(url.searchParams.get("year")), today = nzToday();
    const [amount, members, parts, years] = await Promise.all([feeOf(kind, year), db().sql`SELECT ${db().sql.raw(FEE_MEMBER_COLUMNS)} FROM members ORDER BY LOWER(name), id`,
      feeParts(kind, year), feeYears(kind)]);
    const rows = members.map((m) => {
      const a = feeAccount(kind, year, amount || 0, m, parts.filter((x) => x.member_id === m.id), today);
      return { memberId: m.id, name: m.name, membership: m.membership, joinedOn: m.joined, startOn: c.start(m), endOn: c.end(m), yearCents: a.yearCents, dueCents: a.totalCents, dueSoFarCents: a.dueSoFarCents, paidCents: a.paidCents,
        checkingCents: a.checkingCents, outstandingCents: Math.max(0, a.balanceCents), aheadCents: Math.max(0, -a.balanceCents), halves: a.halves };
    }).filter((r) => r.yearCents || r.paidCents || r.checkingCents);
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    return json({ kind, today, year, amountCents: amount, years: years.map((y) => ({ year: y.year, amountCents: y.amount_cents })), rows,
      totals: { yearCents: sum("yearCents"), dueCents: sum("dueCents"), dueSoFarCents: sum("dueSoFarCents"), paidCents: sum("paidCents"), checkingCents: sum("checkingCents"), outstandingCents: sum("outstandingCents") },
      // Payments for the year from someone no longer a member (their payer's name is kept)
      others: parts.filter((x) => !x.member_id).map((x) => ({ name: x.payer_name, amountCents: x.amount_cents, confirmed: x.status === "confirmed" })) });
  });
}

// Organisers and the admin set up a tour, and change it, with everything in one request. One statement each, so a
// tour is saved whole (its details, courses and places to stay) or not at all.
const tourCoursesJson = (f) => JSON.stringify(f.courses), tourStaysJson = (f) => JSON.stringify(f.stays);
route("POST", "/tours", async ({ me, body }) => {
  need(me, "organiser");
  const f = await tourFields(body);
  const rows = await db().sql`WITH t AS (INSERT INTO tours (name, start_date, end_date, cost_cents, max_players, notes, bookings_open_on, created_by)
      VALUES (${f.name}, ${f.startDate}, ${f.endDate}, ${f.costCents}, ${f.maxPlayers}, ${f.notes}, ${f.bookingsOpenOn}, ${me.id}) RETURNING id),
    c AS (INSERT INTO tour_courses (tour_id, position, course_id, course, play_date, tee_time, address, maps_url)
      SELECT t.id, x.position, x.course_id, x.course, x.play_date, x.tee_time, x.address, x.maps_url
      FROM t, jsonb_to_recordset(${tourCoursesJson(f)}::jsonb) AS x(position int, course_id int, course text, play_date date, tee_time text, address text, maps_url text) RETURNING 1),
    s AS (INSERT INTO tour_stays (tour_id, position, name, address, maps_url, check_in, check_out)
      SELECT t.id, x.position, x.name, x.address, x.maps_url, x.check_in, x.check_out
      FROM t, jsonb_to_recordset(${tourStaysJson(f)}::jsonb) AS x(position int, name text, address text, maps_url text, check_in date, check_out date) RETURNING 1)
    SELECT id FROM t`;
  return json(await tourDetail(rows[0].id, me));
});
route("PUT", "/tours/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const t = await tourById(+id);
  const cur = await tourCoursesOf(t.id);
  const f = await tourFields(body, cur);
  // A game is played on one of the tour's courses (migrations 0061 and 0062): when that course's day changes, or it becomes
  // another course, its events change with it, and their first tee follows the course's start time when they were the
  // same. As when an event itself changes, another course clears its tees and another tee time its groups' times.
  const games = await db().sql`SELECT ${db().sql.raw(TOUR_GAME_COLUMNS)}, e.course, e.course_id, e.group_starts FROM ${db().sql.raw(TOUR_GAME_FROM)} WHERE tg.tour_id = ${t.id}`;
  const moves = [];
  for (const g of games) {
    const was = cur.find((x) => x.id === g.tour_course_id), c = was && f.courses.find((x) => x.id === was.id);
    const title = `${was ? was.course : g.course} on ${dayName(g.play_date)}`;
    if (!c) fail(400, `The tour has a game at ${title}. Take that game off the tour, or move it, before taking its course off.`);
    const teeTime = g.tee_time === was.tee_time ? c.tee_time : g.tee_time, other = !sameCourse(g, c);
    if (c.play_date === g.play_date && teeTime === g.tee_time && !other) continue;
    if (g.round_closed_at) fail(400, `The round at ${title} is closed for everyone, so its day, course and time can’t change. Make the round active again first.`);
    const starts = teeTime === g.tee_time ? g.group_starts || {} : Object.fromEntries(Object.entries(g.group_starts || {}).filter(([, x]) => x.hole).map(([n, x]) => [n, { hole: x.hole }]));
    moves.push({ id: g.event_id, play_date: c.play_date, tee_time: teeTime, course: c.course, course_id: c.course_id, other, starts });
  }
  const others = moves.filter((m) => m.other).map((m) => m.id);
  // Courses taken off go, the ones kept change and new ones come in; the places to stay are replaced (the statement's
  // deletes don't see its inserts)
  const kept = f.courses.filter((c) => c.id).map((c) => c.id);
  await db().sql`WITH t AS (UPDATE tours SET name = ${f.name}, start_date = ${f.startDate}, end_date = ${f.endDate}, cost_cents = ${f.costCents},
        max_players = ${f.maxPlayers}, notes = ${f.notes}, bookings_open_on = ${f.bookingsOpenOn} WHERE id = ${t.id} RETURNING id),
    dc AS (DELETE FROM tour_courses WHERE tour_id = ${t.id} AND NOT (id = ANY(${kept}::int[])) RETURNING 1),
    ds AS (DELETE FROM tour_stays WHERE tour_id = ${t.id} RETURNING 1),
    x AS (SELECT * FROM jsonb_to_recordset(${tourCoursesJson(f)}::jsonb) AS x(id int, position int, course_id int, course text, play_date date, tee_time text, address text, maps_url text)),
    uc AS (UPDATE tour_courses c SET position = x.position, course_id = x.course_id, course = x.course, play_date = x.play_date, tee_time = x.tee_time, address = x.address, maps_url = x.maps_url
      FROM x WHERE c.id = x.id AND c.tour_id = ${t.id} RETURNING 1),
    c AS (INSERT INTO tour_courses (tour_id, position, course_id, course, play_date, tee_time, address, maps_url)
      SELECT t.id, x.position, x.course_id, x.course, x.play_date, x.tee_time, x.address, x.maps_url FROM t, x WHERE x.id IS NULL RETURNING 1),
    g AS (UPDATE games g SET play_date = v.play_date, tee_time = v.tee_time, course = v.course, course_id = v.course_id, tee = CASE WHEN v.other THEN '' ELSE g.tee END, group_starts = v.starts, updated_at = NOW()
      FROM jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) AS v(id int, play_date date, tee_time text, course text, course_id int, other boolean, starts jsonb) WHERE g.id = v.id RETURNING 1),
    bt AS (UPDATE bookings SET tee = '' WHERE game_id = ANY(${others}::int[]) RETURNING 1),
    gt AS (UPDATE guests SET tee = '' WHERE game_id = ANY(${others}::int[]) RETURNING 1),
    s AS (INSERT INTO tour_stays (tour_id, position, name, address, maps_url, check_in, check_out)
      SELECT t.id, x.position, x.name, x.address, x.maps_url, x.check_in, x.check_out
      FROM t, jsonb_to_recordset(${tourStaysJson(f)}::jsonb) AS x(position int, name text, address text, maps_url text, check_in date, check_out date) RETURNING 1)
    SELECT id FROM t`;
  return json(await tourDetail(t.id, me));
});
route("DELETE", "/tours/:id", async ({ me }, id) => {
  need(me, "organiser");
  const t = await tourById(+id);
  await db().sql`DELETE FROM tours WHERE id = ${t.id}`;
  return json({ ok: true });
});

// A member's own answer ({ answer: yes, maybe or no }) and the team they played for last year ({ lastTeam: blue, red or "" }).
// Either can be left out to keep it. Joining (and Maybe) is open until the tour starts; after that a member can still
// say they're not joining, until it ends. Maybe is like No: no spot, team or role, and nothing to pay. When the tour is full, or others are already waiting, Yes goes on the waiting list.
// A member's Yes takes a numbered spot, as with events, so two members can't both take the last one.
// Saying No takes them out of their team and role. Joining with last year's team puts them in it, when they have no team.
route("PUT", "/tours/:id/me", async ({ me, body }, id) => {
  need(me);
  const t = await tourById(+id);
  const today = nzToday();
  if (today > t.end_date) fail(400, "This tour is over.");
  const cur = (await db().sql`SELECT answer, last_team FROM tour_players WHERE tour_id = ${t.id} AND member_id = ${me.id}`)[0];
  let answer = body.answer === undefined ? (cur ? cur.answer : fail(400, "Say whether you’re joining the tour first.")) : vTourAnswer(body.answer);
  const lastTeam = body.lastTeam === undefined ? (cur ? cur.last_team : "") : vTeam(body.lastTeam, "the team you played for last year");
  // Before bookings open (migration 0046), Yes and Maybe wait for the day; someone an organiser already put in keeps their answer
  if (t.bookings_open_on && today < t.bookings_open_on && (answer === "yes" || answer === "maybe") && !(cur && cur.answer === answer)) {
    const day = new Date(t.bookings_open_on + "T12:00:00Z").toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
    fail(400, `Bookings for this tour open on ${day}. You can answer then.`);
  }
  if (answer === "yes" && today >= t.start_date && !(cur && (cur.answer === "yes" || cur.answer === "wait")))
    fail(400, "The tour has started, so you can’t join it here. Ask an organiser.");
  if (body.answer === "maybe" && today >= t.start_date && !(cur && cur.answer === "maybe"))
    fail(400, "The tour has started, so it’s too late for Maybe. Say No, or ask an organiser if you want to join.");
  const waitingNow = async () => waitingOrder(await db().sql`SELECT member_id, waiting_since FROM tour_players WHERE tour_id = ${t.id} AND answer = 'wait'`);
  const save = async () => {
    let ans = answer, spot = null;
    if (ans === "yes" && t.max_players !== null && !(cur && cur.answer === "yes")) {
      const n = (await db().sql`SELECT COUNT(*)::int AS yes, COALESCE(array_agg(spot) FILTER (WHERE spot IS NOT NULL), '{}') AS spots
        FROM tour_players WHERE tour_id = ${t.id} AND answer = 'yes'`)[0];
      const waiting = await waitingNow();
      const ahead = cur && cur.answer === "wait" ? waiting.findIndex((r) => r.member_id === me.id) : waiting.length;
      const used = new Set(n.spots.map(Number));
      for (let i = 1; i <= t.max_players && !spot; i++) if (!used.has(i)) spot = i;
      if (n.yes >= t.max_players || ahead > 0 || !spot) { ans = "wait"; spot = null; }
    }
    const since = ans === "wait" ? new Date().toISOString() : null;
    // Someone joining who played for a team last year goes into that team, unless they're in a team already
    await db().sql`WITH tp AS (INSERT INTO tour_players (tour_id, member_id, answer, waiting_since, spot, last_team, team, updated_by)
      VALUES (${t.id}, ${me.id}, ${ans}, ${since}, ${spot}, ${lastTeam}, ${ans === "yes" ? lastTeam : ""}, ${me.id})
      ON CONFLICT (tour_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, last_team = EXCLUDED.last_team,
        waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(tour_players.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
        spot = CASE WHEN EXCLUDED.answer = 'yes' AND tour_players.answer = 'yes' THEN tour_players.spot ELSE EXCLUDED.spot END,
        team = CASE WHEN EXCLUDED.answer <> 'yes' THEN '' WHEN tour_players.team = '' THEN EXCLUDED.team ELSE tour_players.team END,
        role = CASE WHEN EXCLUDED.answer = 'yes' THEN tour_players.role ELSE '' END,
        updated_by = EXCLUDED.updated_by, updated_at = NOW() RETURNING tour_id, member_id, answer),
      ${db().sql.raw(tourPlayerBookings(me))} SELECT 1`;
    return ans;
  };
  for (let tries = 1; ; tries++) {
    try { answer = await save(); break; }
    catch (e) { if (tries < 3 && isDuplicate(e)) continue; throw e; }
  }
  if (answer === "yes" && !(cur && cur.answer === "yes")) {
    await tourOverflow(t.id);
    await placeFromTour(t.id);
  }
  return json({ ...(await tourDetail(t.id, me)), answer });
});

// Organisers and the admin set a member's answer (yes, maybe, no or wait; yes can go over the number of players; "" removes it),
// last year's team, this year's team (blue, red or "") and role (captain, vice, choice or ""). Anything left out stays.
// Giving a role takes it from whoever had it in that team. A player who moves team loses their role unless one is sent.
const roleClash = (e) => !!e && (e.code === "23P01" || (!!e.cause && e.cause.code === "23P01"));
route("PUT", "/tours/:id/players/:id", async ({ me, body }, id, memberId) => {
  need(me, "organiser");
  const t = await tourById(+id);
  const m = await memberById(+memberId, body.answer === null || body.answer === ""); // a removed member's answer can only be taken away
  if (body.answer === null || body.answer === "") {
    await db().sql`WITH tp AS (DELETE FROM tour_players WHERE tour_id = ${t.id} AND member_id = ${m.id} RETURNING tour_id, member_id, ''::text AS answer),
      ${db().sql.raw(tourPlayerBookings(me))} SELECT 1`;
    return json(await tourDetail(t.id, me));
  }
  const cur = (await db().sql`SELECT * FROM tour_players WHERE tour_id = ${t.id} AND member_id = ${m.id}`)[0];
  const answer = body.answer === undefined ? (cur ? cur.answer : fail(400, `Choose whether ${m.name} is joining first.`)) : vOrgTourAnswer(body.answer);
  const lastTeam = body.lastTeam === undefined ? (cur ? cur.last_team : "") : vTeam(body.lastTeam, "last year’s team");
  let team = body.team === undefined ? (cur ? cur.team : "") : vTeam(body.team, "this year’s team");
  // Someone joining who played for a team last year goes into that team, unless they're in one already or a team is sent
  if (body.team === undefined && !team && answer === "yes") team = lastTeam;
  let role = body.role === undefined ? (cur && team === cur.team ? cur.role : "") : vTourRole(body.role);
  if (answer !== "yes") {
    if ((team && body.team !== undefined) || (role && body.role !== undefined)) fail(400, `${m.name} isn’t joining the tour, so they can’t be in a team. Change their answer to Joining first.`);
    team = ""; role = "";
  }
  if (role && !team) fail(400, `Put ${m.name} in Blue or Red first, then give them a role.`);
  const before = role ? (await db().sql`SELECT m.name FROM tour_players p JOIN members m ON m.id = p.member_id
    WHERE p.tour_id = ${t.id} AND p.team = ${team} AND p.role = ${role} AND p.member_id <> ${m.id}`)[0] : null;
  const since = answer === "wait" ? new Date().toISOString() : null;
  try {
    // One statement: whoever had the role in that team loses it as this player gets it (checked at the end of the statement)
    await db().sql`WITH cleared AS (UPDATE tour_players SET role = '', updated_by = ${me.id}, updated_at = NOW()
        WHERE tour_id = ${t.id} AND member_id <> ${m.id} AND ${role}::text <> '' AND team = ${team} AND role = ${role} RETURNING 1),
      tp AS (INSERT INTO tour_players (tour_id, member_id, answer, waiting_since, last_team, team, role, updated_by)
      VALUES (${t.id}, ${m.id}, ${answer}, ${since}, ${lastTeam}, ${team}, ${role}, ${me.id})
      ON CONFLICT (tour_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, last_team = EXCLUDED.last_team, team = EXCLUDED.team, role = EXCLUDED.role,
        spot = CASE WHEN EXCLUDED.answer = 'yes' AND tour_players.answer = 'yes' THEN tour_players.spot ELSE NULL END,
        waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(tour_players.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
        updated_by = EXCLUDED.updated_by, updated_at = NOW() RETURNING tour_id, member_id, answer),
      ${db().sql.raw(tourPlayerBookings(me))} SELECT 1`;
    if (answer === "yes" && !(cur && cur.answer === "yes")) {
      await tourOverflow(t.id);
      await placeFromTour(t.id);
    }
  } catch (e) {
    if (roleClash(e)) fail(409, "Someone else changed the teams at the same moment. Look again and try once more.");
    throw e;
  }
  return json({ ...(await tourDetail(t.id, me)), replaced: before ? { name: before.name, role: TOUR_ROLE_NAME[role] } : null });
});

/* ---------- The tour's games and their draw (migrations 0059 and 0062) ---------- */
// The tour is played Ryder Cup style, Blue v Red. Each game is a golf tour event (games), set up on the event form like any
// other and linked to the tour (tour_games: event_id, and its course there), from the event (tourId on POST and PATCH
// /games) or from the tour, which opens the same form. Organisers and the admin make each one's draw, usually the night
// before: the matches, each with its Blue players, its Red players and a tee time. Members see a game's draw once an
// organiser shows it. Each format's players a side, [fewest, most]: the club page's and the app's FORMAT_SIDE, kept in step.
const FORMAT_SIDE = {
  two_stc: [2, 2], better_ball: [2, 2], best_balls: [3, 4], yellow: [3, 4], shamble: [2, 4], singles: [1, 1],
  foursomes: [2, 2], greensomes: [2, 2], chapman: [2, 2], scramble: [2, 4], texas: [2, 4],
  stroke: [1, 4], stableford: [1, 4], modsf: [1, 4], parbogey: [1, 4], maxscore: [1, 4],
  nassau: [1, 2], skins: [1, 4], vegas: [2, 2]
};
const TOUR_MAX_GAMES = 30;
// Players a side. With another format on the back 9 the same players play all 18 holes, so a side has what suits both
// nines: [fewest, most], or null when the two need different numbers a side (singles, then foursomes).
function sidesOf(format, back) {
  const a = FORMAT_SIDE[format] || [1, 4], b = (back && FORMAT_SIDE[back]) || a;
  const lo = Math.max(a[0], b[0]), hi = Math.min(a[1], b[1]);
  return lo <= hi ? [lo, hi] : null;
}
const dayName = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const TOUR_GAME_COLUMNS = `tg.id, tg.tour_id, tg.event_id, tg.shown, tg.draw_rev, tg.tour_course_id, to_char(e.play_date, 'YYYY-MM-DD') AS play_date, e.name, e.format, e.back_format, e.tee_time, e.notes, e.status, e.round_closed_at`;
const TOUR_GAME_FROM = "tour_games tg JOIN games e ON e.id = tg.event_id";
async function tourGameById(t, gid) {
  const rows = await db().sql`SELECT ${db().sql.raw(TOUR_GAME_COLUMNS)} FROM ${db().sql.raw(TOUR_GAME_FROM)} WHERE tg.id = ${gid} AND tg.tour_id = ${t.id}`;
  return rows[0] || fail(404, "That game isn’t in this tour any more. It may have been taken off, or its event deleted.");
}
// The tour an event is a game of, from a request to create or change it (tourId; left out keeps it; empty, or an event
// that isn't a golf tour event, is none). Its course is one of the tour's courses, on its day: a course the tour doesn't
// have on that day is added to it, with the directions of the same course on another day. When the event was the only
// one on its old course, that course changes instead (to the new one, or to the new day), so none is left behind. The
// course's start time is its events' earliest first tee. Answers { rows, off }: what TOUR_COURSE_CTES and TOUR_GAME_CTES save, as x (one row, or
// none), and the tour game to take away (0 for none).
async function tourLink(body, f, c, g) {
  const none = { rows: [], off: 0 }, has = g && g.tour_game_id;
  if (g && ["tour", "tourId", "playDate", "teeTime", "courseId", "course", "format", "backFormat"].every((k) => body[k] === undefined)) return none;
  let tid = !f.tour ? null : body.tourId === undefined ? (g ? g.tour_id : null) : body.tourId ? Number(body.tourId) : null;
  if (tid !== null && !(Number.isInteger(tid) && tid > 0)) fail(400, "Choose the tour from the list.");
  const drawn = has ? await db().sql`SELECT m.match_no, p.team, COUNT(*)::int AS n FROM tour_match_players p JOIN tour_matches m ON m.id = p.match_id
    WHERE p.game_id = ${g.tour_game_id} GROUP BY m.match_no, p.team ORDER BY m.match_no` : [];
  if (has && tid !== g.tour_id && drawn.length) fail(400, `This event has a draw on ${g.tour_name}. Take it off that tour first, on the tour’s Games and the draw, which deletes the draw.`);
  if (!tid) return { rows: [], off: has ? g.tour_game_id : 0 };
  const t = await tourById(tid);
  if (f.playDate < t.start_date || f.playDate > t.end_date) fail(400, `${t.name} is from ${dayName(t.start_date)} to ${dayName(t.end_date)}. Choose one of its days, or take the event off the tour.`);
  const most = (sidesOf(f.format, f.backFormat) || [1, 4])[1], big = drawn.find((x) => x.n > most);
  if (big) fail(400, `Match ${big.match_no} in the tour’s draw has ${big.n} ${big.team === "blue" ? "Blue" : "Red"} players, and ${f.backFormat ? "these formats have" : "this format has"} ${most === 1 ? "1 player" : most + " players"} a side. Take players out of the draw first.`);
  const list = await tourCoursesOf(t.id), want = { course_id: c.courseId, course: c.course };
  const all = await db().sql`SELECT tg.id, tg.tour_course_id, e.tee_time FROM ${db().sql.raw(TOUR_GAME_FROM)} WHERE tg.tour_id = ${t.id}`;
  if (!all.some((x) => has && x.id === g.tour_game_id) && all.length >= TOUR_MAX_GAMES) fail(400, `A tour can have up to ${TOUR_MAX_GAMES} games.`);
  const mine = all.find((x) => has && x.id === g.tour_game_id), others = all.filter((x) => x !== mine);
  const old = (mine && list.find((x) => x.id === mine.tour_course_id)) || null;
  const there = list.find((x) => x.play_date === f.playDate && sameCourse(x, want));
  const into = there || (old && !others.some((x) => x.tour_course_id === old.id) ? old : null);
  if (!into && list.length >= TOUR_MAX_COURSES) fail(400, `A tour can have up to ${TOUR_MAX_COURSES} courses. Take one off under Edit tour first.`);
  const like = into && sameCourse(into, want) ? into : list.find((x) => sameCourse(x, want));
  const tees = [f.teeTime, ...others.filter((x) => into && x.tour_course_id === into.id).map((x) => x.tee_time)].filter(Boolean).sort();
  return { off: 0, rows: [{ id: into ? into.id : null, game_id: has ? g.tour_game_id : null, tour_id: t.id, position: list.length + 1, ...want, play_date: f.playDate,
    tee_time: tees[0] || (there ? there.tee_time : ""), address: like ? like.address : "", maps_url: like ? like.maps_url : "" }] };
}
// Parts of the one statement that saves an event: its course in the tour, before the event (g), then its place in the tour
const TOUR_COURSE_CTES = `nc AS (INSERT INTO tour_courses (tour_id, position, course_id, course, play_date, tee_time, address, maps_url)
      SELECT tour_id, position, course_id, course, play_date, tee_time, address, maps_url FROM x WHERE id IS NULL RETURNING id),
    uc AS (UPDATE tour_courses c SET course_id = x.course_id, course = x.course, play_date = x.play_date, tee_time = x.tee_time, address = x.address, maps_url = x.maps_url
      FROM x WHERE c.id = x.id RETURNING c.id)`;
const TOUR_GAME_CTES = `tn AS (INSERT INTO tour_games (tour_id, event_id, tour_course_id) SELECT x.tour_id, g.id, COALESCE(x.id, (SELECT id FROM nc)) FROM x, g WHERE x.game_id IS NULL RETURNING 1),
    tu AS (UPDATE tour_games tg SET tour_id = x.tour_id, tour_course_id = COALESCE(x.id, (SELECT id FROM nc)) FROM x WHERE tg.id = x.game_id RETURNING 1)`;
// Joining a tour accepts its games (December 2026, the owner's rule): whoever is joining is down as playing in the tour's
// events, and can still say No to one of them. These are parts of the one statement that saves the change; only events
// from today on whose round isn't closed for everyone are touched.
// tourPlayerBookings: after tp, a player's new answer to the tour ('' when they're taken out). Someone who starts joining
// is a Yes in every event (a No from before too); someone who was joining and isn't any more is taken out of them. (The
// statement still reads tour_players as it was before tp.)
const TOUR_OPEN_EVENTS = () => `tour_games tg JOIN games e ON e.id = tg.event_id AND e.round_closed_at IS NULL AND e.play_date >= '${nzToday()}'::date`;
const tourPlayerBookings = (me) => `was AS (SELECT p.member_id FROM tour_players p JOIN tp ON tp.tour_id = p.tour_id AND tp.member_id = p.member_id WHERE p.answer = 'yes'),
    bj AS (INSERT INTO bookings (game_id, member_id, answer, yes_since, updated_by)
      SELECT e.id, tp.member_id, 'yes', NOW(), ${Number(me.id)} FROM tp JOIN ${TOUR_OPEN_EVENTS()} ON tg.tour_id = tp.tour_id
      WHERE tp.answer = 'yes' AND NOT EXISTS (SELECT 1 FROM was)
      ON CONFLICT (game_id, member_id) DO UPDATE SET answer = 'yes', yes_since = NOW(), updated_by = EXCLUDED.updated_by, updated_at = NOW() WHERE bookings.answer = 'no' RETURNING 1),
    bl AS (DELETE FROM bookings b USING tp, ${TOUR_OPEN_EVENTS()} WHERE tp.answer <> 'yes' AND tg.tour_id = tp.tour_id
      AND b.game_id = e.id AND b.member_id = tp.member_id AND b.round_closed_at IS NULL AND EXISTS (SELECT 1 FROM was) RETURNING 1)`;
// tourEventBookings: after TOUR_GAME_CTES, an event in a tour gets everyone joining it who hasn't answered it
const tourEventBookings = (me) => `bt AS (INSERT INTO bookings (game_id, member_id, answer, yes_since, updated_by)
      SELECT g.id, p.member_id, 'yes', NOW(), ${Number(me.id)} FROM g, x JOIN tour_players p ON p.tour_id = x.tour_id AND p.answer = 'yes'
      WHERE x.play_date >= '${nzToday()}'::date ON CONFLICT (game_id, member_id) DO NOTHING RETURNING 1)`;
// An event with a number of players never goes over it: those over it go on its waiting list
async function tourOverflow(tourId) {
  const full = await db().sql`SELECT e.id, e.max_players FROM ${db().sql.raw(TOUR_OPEN_EVENTS())} WHERE tg.tour_id = ${tourId} AND e.max_players IS NOT NULL`;
  for (const e of full) await overflowToWaiting(e);
}
// The games for tourDetail(): each with the courses played that day and, for organisers or once it's shown, its draw.
// Organisers also see who in the draw isn't joining any more (notJoining), has moved to the other team (otherTeam) or
// isn't a Yes for this game (notPlaying), so the scoring app won't have them.
function tourGamesOut(games, matchRows, players, courses, me) {
  const org = me.role !== "member", now = new Map(players.map((r) => [r.member_id, r]));
  return games.map((g) => {
    const matches = [];
    for (const r of matchRows.filter((x) => x.game_id === g.id)) {
      let m = matches.find((x) => x.matchNo === r.match_no);
      if (!m) matches.push(m = { matchNo: r.match_no, teeTime: r.tee_time, blue: [], red: [] });
      if (!r.member_id) continue;
      const cur = now.get(r.member_id);
      const problem = !cur || cur.answer !== "yes" ? "notJoining" : cur.team !== r.team ? "otherTeam" : r.answer !== "yes" && !g.round_closed_at ? "notPlaying" : "";
      m[r.team].push({ memberId: r.member_id, name: r.name, handicapIndex: r.handicap_index || "", me: r.member_id === me.id, ...(org && problem ? { problem } : {}) });
    }
    return { id: g.id, playDate: g.play_date, name: g.name, format: g.format, backFormat: g.back_format, teeTime: g.tee_time, notes: g.notes, shown: g.shown || (!org && g.play_date <= nzToday()), drawRev: g.draw_rev,
      // The event's details, for the tour's schedule
      startType: g.start_type, matchPlay: g.match_play, basis: basisOf(g), allowance: FORMAT_ALLOW[g.format] === undefined || g.back_format ? null : g.allowance ?? 100, teeName: g.tee_name || "",
      priceGameCents: g.price_game_cents, priceCartCents: g.price_cart_cents, playing: g.playing, myAnswer: g.my_answer || "",
      eventId: g.event_id, cancelled: g.status === "cancelled", roundClosed: !!g.round_closed_at,
      tourCourseId: g.tour_course_id, courses: courses.filter((c) => c.id === g.tour_course_id).map((c) => c.course), matchCount: matches.length, matches: org || g.shown || g.play_date <= nzToday() ? matches : [] };
  });
}
// Shows a game's draw to everyone, or hides it ({ shown }). Everything else about a game is its event's (PATCH /games/:id).
route("PUT", "/tours/:id/games/:id", async ({ me, body }, id, gid) => {
  need(me, "organiser");
  const t = await tourById(+id), g = await tourGameById(t, +gid);
  await db().sql`UPDATE tour_games SET shown = ${vFlag("Choose whether everyone sees the draw.")(body.shown)} WHERE id = ${g.id}`;
  return json(await tourDetail(t.id, me));
});
// Takes a game off the tour, with its draw. Its event stays, and so does its course in the tour.
route("DELETE", "/tours/:id/games/:id", async ({ me }, id, gid) => {
  need(me, "organiser");
  const t = await tourById(+id), g = await tourGameById(t, +gid);
  await db().sql`DELETE FROM tour_games WHERE id = ${g.id}`;
  return json(await tourDetail(t.id, me));
});
// The whole draw at once: { rev, matches: [{ teeTime, blue: [memberIds], red: [memberIds] }] }, in tee-off order. Matches
// with nobody in them are left out and the rest numbered from 1. Each player is joining the tour, in the team whose
// side they're on, and in one match; a side has no more players than the format allows (fewer is fine while the draw
// is being made). rev is the drawRev the organiser's screen was drawn with: if someone else saved the draw since, it's
// refused. One statement: the old matches go and the new ones come in, on the event's groups too.
route("PUT", "/tours/:id/games/:id/draw", async ({ me, body }, id, gid) => {
  need(me, "organiser");
  const t = await tourById(+id), g = await tourGameById(t, +gid);
  if (g.round_closed_at) fail(400, "This game’s round is closed for everyone, so its draw can’t change. Make the round active again first.");
  if (body.rev !== undefined && body.rev !== null && Number(body.rev) !== g.draw_rev) fail(409, "Someone else changed this draw at the same moment. Look at it again and make your change once more.");
  const list = body.matches ?? [];
  if (!Array.isArray(list)) fail(400, "The draw isn’t valid.");
  const most = (sidesOf(g.format, g.back_format) || [1, 4])[1];
  const ids = (v, what) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((x) => !Number.isInteger(x) || x < 1)) fail(400, `${what} isn’t valid.`);
    return v;
  };
  const matches = list.map((m, i) => {
    if (!m || typeof m !== "object") fail(400, `Match ${i + 1} isn’t valid.`);
    return { teeTime: vTime(m.teeTime), blue: ids(m.blue, `Match ${i + 1}’s Blue players`), red: ids(m.red, `Match ${i + 1}’s Red players`) };
  }).filter((m) => m.blue.length || m.red.length);
  if (matches.length > MAX_MATCHES) fail(400, `A game can have up to ${MAX_MATCHES} matches.`);
  const all = matches.flatMap((m) => m.blue.concat(m.red));
  const players = all.length ? await db().sql`SELECT p.member_id, p.answer, p.team, m.name FROM tour_players p JOIN members m ON m.id = p.member_id
    WHERE p.tour_id = ${t.id} AND p.member_id = ANY(${all}::int[])` : [];
  const seen = new Set(), rows = [];
  matches.forEach((m, i) => {
    for (const team of ["blue", "red"]) {
      const side = team === "blue" ? "Blue" : "Red";
      if (m[team].length > most) fail(400, `Match ${i + 1} has ${m[team].length} ${side} players, and ${g.back_format ? "these formats have" : "this format has"} ${most === 1 ? "1 player" : most + " players"} a side.`);
      m[team].forEach((mid, k) => {
        const p = players.find((x) => x.member_id === mid);
        if (!p || p.answer !== "yes") fail(400, `${p ? p.name : "One of the players"} isn’t joining the tour, so they can’t be in the draw.`);
        if (p.team !== team) fail(400, `${p.name} isn’t in ${side}, so they can’t play on ${side}’s side. Change their team first.`);
        if (seen.has(mid)) fail(400, `${p.name} is in the draw twice. A player plays in one match a game.`);
        seen.add(mid);
        rows.push({ n: i + 1, member_id: mid, team, pos: k + 1 });
      });
    }
  });
  const ms = matches.map((m, i) => ({ n: i + 1, t: m.teeTime }));
  const done = await db().sql`WITH g AS (UPDATE tour_games SET draw_rev = draw_rev + 1 WHERE id = ${g.id} AND draw_rev = ${g.draw_rev} RETURNING id),
      dp AS (DELETE FROM tour_match_players WHERE game_id IN (SELECT id FROM g) RETURNING 1),
      dm AS (DELETE FROM tour_matches WHERE game_id IN (SELECT id FROM g) RETURNING 1),
      m AS (INSERT INTO tour_matches (game_id, match_no, tee_time)
        SELECT g.id, x.n, x.t FROM g, jsonb_to_recordset(${JSON.stringify(ms)}::jsonb) AS x(n int, t text) RETURNING id, match_no),
      p AS (INSERT INTO tour_match_players (match_id, game_id, member_id, team, pos)
        SELECT m.id, ${g.id}, x.member_id, x.team, x.pos FROM m JOIN jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(n int, member_id int, team text, pos int) ON x.n = m.match_no RETURNING 1),
      -- and the event's groups, which the scoring app loads: everyone playing who isn't in the draw has none
      ub AS (UPDATE bookings b SET team = COALESCE(v.team, ''), match_no = COALESCE(v.n, 0), group_pos = v.pos, updated_by = ${me.id}, updated_at = NOW()
        FROM g, bookings b2 LEFT JOIN jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(n int, member_id int, team text, pos int) ON v.member_id = b2.member_id
        WHERE b2.game_id = ${g.event_id} AND b2.answer = 'yes' AND b.game_id = b2.game_id AND b.member_id = b2.member_id RETURNING 1)
    SELECT id FROM g`;
  if (!done.length) fail(409, "Someone else changed this draw at the same moment. Look at it again and make your change once more.");
  return json(await tourDetail(t.id, me));
});

/* ---------- A tour's team standings (migration 0065, December 2026, the owner asked) ----------
   Blue v Red over the tour's games, as in the Ryder Cup: 1 point for a match won and half a point each for a match halved,
   once it's decided, from the scores the phones share (so they move while a round is played) or the cards once the round
   is closed for everyone. An organiser can enter a match's result, which goes ahead of the one worked out.
   Points to win: just over half of all the matches (14 matches: 7½; 13: 7). A game without its groups yet counts the matches
   its players would make (estimated), so the target can still move; a cancelled game doesn't count. */
const matchKey = (m) => [m.a, m.b].map((s) => s.map((p) => p.key).sort().join("+")).join("|");
const SIDE = { A: "blue", B: "red", H: "halved" };
async function tourBoards(tours, me) {
  if (!tours.length) return [];
  const ids = tours.map((t) => t.id);
  const [games, people, results] = await Promise.all([
    db().sql`SELECT ${gameColumns()} FROM games g WHERE g.id IN (SELECT event_id FROM tour_games WHERE tour_id = ANY(${ids}::int[])) ORDER BY g.play_date, g.tee_time = '', g.tee_time, g.id`,
    db().sql`SELECT p.tour_id, p.member_id, p.team, p.role, m.name FROM tour_players p JOIN members m ON m.id = p.member_id WHERE p.tour_id = ANY(${ids}::int[]) AND p.answer = 'yes'`,
    db().sql`SELECT r.game_id, r.match_key, r.result FROM tour_results r JOIN tour_games x ON x.event_id = r.game_id WHERE x.tour_id = ANY(${ids}::int[])`]);
  // The matches: kept with the cards once the round is closed for everyone, else worked out from the scores now
  const live = games.filter((g) => g.status !== "cancelled"), of = new Map(), closed = live.filter((g) => g.round_closed_at);
  for (const [id, c] of await savedCards(closed)) if (c.teamMatches) of.set(id, c.teamMatches);
  const open = live.filter((g) => !of.has(g.id)), openIds = open.map((g) => g.id);
  if (open.length) {
    const [yes, guests, scores] = await Promise.all([roundPlayers(openIds), db().sql`SELECT * FROM guests WHERE game_id = ANY(${openIds}::int[]) ORDER BY LOWER(name), id`,
      db().sql`SELECT game_id, player_key, hole, score FROM scores WHERE game_id = ANY(${openIds}::int[])`]);
    await Promise.all(open.map(async (g) => {
      const mine = (r) => r.game_id === g.id, cards = {};
      for (const r of scores.filter(mine)) (cards[r.player_key] ||= Array(18).fill(""))[r.hole - 1] = r.score;
      of.set(g.id, { ...(await roundCards(g, { yes: yes.filter(mine), guests: guests.filter(mine), scores: cards })).teamMatches, yes: yes.filter(mine) });
    }));
  }
  const today = nzToday(), myKey = "m" + me.id;
  return tours.map((t) => {
    const team = new Map(people.filter((p) => p.tour_id === t.id).map((p) => [p.member_id, p.team])), players = new Map();
    const sum = { blue: 0, red: 0, total: 0, decided: 0, estimated: false }, stands = { blue: 0, red: 0 };
    const add = (o, r) => { if (r === "halved") { o.blue += 0.5; o.red += 0.5; } else if (r) o[r]++; };
    const list = games.filter((g) => g.tour_id === t.id).map((g) => {
      const d = of.get(g.id) || { kind: "none", list: [], unplaced: 0 }, hidden = drawHidden(me, g);
      const out = { eventId: g.id, tourGameId: g.tour_game_id, name: g.name, playDate: g.play_date, teeTime: g.tee_time, course: g.course, format: g.format, backFormat: g.back_format,
        matchPlay: g.match_play, cancelled: g.status === "cancelled", roundClosed: !!g.round_closed_at, kind: d.kind, unplaced: d.list.length ? d.unplaced : 0,
        blue: 0, red: 0, total: d.list.length, decided: 0, estimated: false, hidden, matches: [] };
      if (out.cancelled) return out;
      // No groups yet: the matches its players would make, 2 a side when the format allows (1 for singles)
      if (!d.list.length && d.kind !== "none" && !g.round_closed_at) {
        const side = { blue: 0, red: 0, none: 0 };
        for (const p of d.yes || []) side[team.get(p.id) || "none"]++;
        const [lo, hi] = IND_FORMATS.includes(g.format) && !g.back_format ? [1, 1] : sidesOf(g.format, g.back_format) || [1, 4];
        const pairs = side.none ? Math.floor((side.blue + side.red + side.none) / 2) : Math.min(side.blue, side.red);
        out.total = Math.ceil(pairs / Math.max(lo, Math.min(2, hi)));
        out.estimated = sum.estimated = true;
      }
      for (const m of d.list) {
        const key = matchKey(m), hand = results.find((r) => r.game_id === g.id && r.match_key === key), r = m.result;
        const result = hand ? hand.result : r && r.final ? SIDE[r.winner] : null, lead = r && r.lead ? SIDE[r.lead] : null;
        add(out, result);
        if (result) out.decided++;
        // As it stands: a match still being played counts for the side that's up, or half each when it's level
        add(stands, result || (r && r.played ? lead || "halved" : null));
        for (const [side, ps] of [["blue", m.a], ["red", m.b]]) for (const p of ps) {
          if (!result) continue;
          const x = players.get(p.key) || { name: p.name, team: side, me: p.key === myKey, played: 0, won: 0, halved: 0, lost: 0, points: 0 };
          x.played++; x[result === "halved" ? "halved" : result === side ? "won" : "lost"]++; x.points += result === "halved" ? 0.5 : result === side ? 1 : 0;
          players.set(p.key, x);
        }
        const names = (ps) => ps.map((p) => ({ name: p.name, me: p.key === myKey }));
        if (!hidden) out.matches.push({ key, match: m.match, time: groupStart(g, m.match).time, blue: names(m.a), red: names(m.b), result, lead,
          short: hand ? "" : r ? r.short : "", played: r ? r.played : 0, byHand: !!hand });
      }
      for (const k of ["blue", "red", "total", "decided"]) sum[k] += out[k];
      return out;
    });
    const toWin = sum.total ? sum.total / 2 + 0.5 : 0, over = sum.total > 0 && !sum.estimated;
    const ranked = [...players.values()].sort((a, b) => b.points - a.points || b.won - a.won || a.name.localeCompare(b.name));
    ranked.forEach((p, i) => { const q = ranked[i - 1]; p.place = q && q.points === p.points && q.won === p.won ? q.place : i + 1; });
    return { id: t.id, name: t.name, startDate: t.start_date, endDate: t.end_date, ...sum, toWin, needs: { blue: Math.max(0, toWin - sum.blue), red: Math.max(0, toWin - sum.red) }, stands,
      winner: over && sum.blue >= toWin ? "blue" : over && sum.red >= toWin ? "red" : over && sum.decided === sum.total ? "halved" : null,
      canEdit: me.role !== "member" && t.start_date <= today, games: list, players: ranked };
  });
}
// The Tour leaderboard: a calendar year's tours, the latest first
route("GET", "/tour-board", async ({ me, url }) => {
  need(me);
  const today = nzToday(), yq = url.searchParams.get("year"), year = yq ? +vYear(yq) : +today.slice(0, 4);
  const rows = await db().sql`SELECT ${db().sql.raw(TOUR_COLUMNS)} FROM tours t WHERE t.start_date >= ${year + "-01-01"} AND t.start_date <= ${year + "-12-31"} ORDER BY t.start_date DESC, t.id DESC`;
  return json({ today, year, tours: await tourBoards(rows, me) });
});
// One tour's standings; ?brief=1 for the scoring app: only the totals and each game's
route("GET", "/tours/:id/board", async ({ me, url }, id) => {
  need(me);
  const [b] = await tourBoards([await tourById(+id)], me);
  if (url.searchParams.get("brief")) { delete b.players; b.games = b.games.map(({ matches, ...g }) => g); }
  return json(b);
});
// An organiser enters a match's result ({ key, result }: blue, red, halved, or empty to go back to the one worked out),
// from the game's day
route("PUT", "/tours/:id/games/:id/result", async ({ me, body }, id, gid) => {
  need(me, "organiser");
  const t = await tourById(+id), g = await tourGameById(t, +gid), result = body.result || "";
  if (!["", "blue", "red", "halved"].includes(result)) fail(400, "Choose who won the match: Blue, Red or halved.");
  if (g.status === "cancelled") fail(400, "This game has been cancelled, so it has no results.");
  if (g.play_date > nzToday()) fail(400, "A result can be entered from the day of the game.");
  const [b] = await tourBoards([t], me);
  if (!b.games.find((x) => x.eventId === g.event_id).matches.some((m) => m.key === body.key)) fail(409, "The players in that match have changed. Look at the standings again.");
  if (result) await db().sql`INSERT INTO tour_results (game_id, match_key, result, updated_by) VALUES (${g.event_id}, ${body.key}, ${result}, ${me.id})
    ON CONFLICT (game_id, match_key) DO UPDATE SET result = EXCLUDED.result, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  else await db().sql`DELETE FROM tour_results WHERE game_id = ${g.event_id} AND match_key = ${body.key}`;
  return json((await tourBoards([t], me))[0]);
});

/* ---------- Season teams (migration 0066, December 2026, the owner asked) ----------
   Members grouped into even teams at random, balanced by Handicap Index and area (suburb). At each club event the 3
   best, 2 middle and the worst Stableford scores of a team's members (teamPicks()) add up; the most points over the season wins. */
const MAX_TEAMS = 10, MAX_TEAM_PLAYERS = 200;
const TEAM_NAMES = ["Eagles", "Hawks", "Falcons", "Lions", "Rhinos", "Leopards", "Kiwis", "Sharks", "Buffaloes", "Cheetahs"];
/* The formula. people: [{ id, handicap_index, suburb }]; answers an array of teams, each a list of ids.
   1. Everyone in handicap order (equal ones in random order), cut into pots of one player a team: the lowest handicaps are
      pot 1, the next pot 2, and so on. When it doesn't divide evenly, the short pot is the middle one, so the extra players
      have average handicaps. Someone without an index counts as the average.
   2. Each pot is dealt out at random, one to each team: every team gets one low handicap, one next to lowest...
   3. Players of the same pot swap teams for as long as it evens up the teams' average handicaps, or helps the area rule.
   The whole deal is done a few times from new random starts and the most even one kept, so a new draw gives new teams. */
function makeTeams(people, n, area) {
  const known = people.map((p) => indexNum(p.handicap_index)).filter((x) => x !== null);
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 0;
  const all = people.map((p) => ({ id: p.id, h: indexNum(p.handicap_index) ?? mean, area: p.suburb ? plainName(p.suburb) : "" }));
  const areas = [...new Set(all.map((p) => p.area).filter(Boolean))];
  // Lower is better: how far the teams' averages are from the club's, then how the areas are spread (squares of each
  // area's players in a team: lowest when spread evenly, highest when together)
  const cost = (teams) => {
    let c = 0;
    for (const t of teams) {
      const ps = t.filter(Boolean);
      if (ps.length) c += 100 * (ps.reduce((a, p) => a + p.h, 0) / ps.length - mean) ** 2;
      for (const a of areas) { const k = ps.filter((p) => p.area === a).length; c += area === "together" ? -k * k : k * k; }
    }
    return c;
  };
  let best = null;
  for (let run = 0; run < 6; run++) {
    const list = shuffle(all.slice()).sort((a, b) => a.h - b.h), pots = Math.ceil(list.length / n), extra = list.length % n, mid = Math.floor(pots / 2);
    const teams = Array.from({ length: n }, () => []);
    for (let k = 0; k < pots; k++) {
      const pot = list.splice(0, extra && k === mid ? extra : n);
      while (pot.length < n) pot.push(null);
      shuffle(pot).forEach((p, t) => teams[t].push(p));
    }
    let now = cost(teams);
    for (let better = true, pass = 0; better && pass < 30; pass++) {
      better = false;
      for (let k = 0; k < pots; k++) for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
        const swap = () => { [teams[a][k], teams[b][k]] = [teams[b][k], teams[a][k]]; };
        swap();
        const c = cost(teams);
        if (c < now - 1e-9) { now = c; better = true; } else swap();
      }
    }
    if (!best || now < best.now) best = { now, teams };
  }
  return shuffle(best.teams).map((t) => t.filter(Boolean).map((p) => p.id));
}
const COMP_COLUMNS = "c.id, c.name, to_char(c.start_date, 'YYYY-MM-DD') AS start_date, to_char(c.end_date, 'YYYY-MM-DD') AS end_date, c.area, c.shown";
async function compById(id, me) {
  const c = (await db().sql`SELECT ${db().sql.raw(COMP_COLUMNS)} FROM team_comps c WHERE c.id = ${id}`)[0];
  return c && (c.shown || me.role !== "member") ? c : fail(404, "Those teams don’t exist. They may have been deleted.");
}
// Competitions with their teams and players (lowest handicap first). Organisers also get each player's suburb.
async function compsOut(comps, me) {
  if (!comps.length) return [];
  const ids = comps.map((c) => c.id), org = me.role !== "member";
  const [teams, rows] = await Promise.all([
    db().sql`SELECT id, comp_id, position, name, captain_id FROM comp_teams WHERE comp_id = ANY(${ids}::int[]) ORDER BY position`,
    db().sql`SELECT x.team_id, m.id, m.name, m.handicap_index, m.suburb FROM comp_team_members x JOIN members m ON m.id = x.member_id WHERE x.comp_id = ANY(${ids}::int[])`]);
  return comps.map((c) => ({ id: c.id, name: c.name, startDate: c.start_date, endDate: c.end_date, area: c.area, shown: c.shown,
    teams: teams.filter((t) => t.comp_id === c.id).map((t) => {
      const ps = rows.filter((r) => r.team_id === t.id).sort(byIndex), hs = ps.map((p) => indexNum(p.handicap_index)).filter((x) => x !== null);
      return { id: t.id, name: t.name, position: t.position, average: hs.length ? Math.round(hs.reduce((a, b) => a + b, 0) / hs.length * 10) / 10 : null,
        players: ps.map((p) => ({ memberId: p.id, name: p.name, me: p.id === me.id, captain: p.id === t.captain_id, handicapIndex: p.handicap_index || "", ...(org ? { suburb: p.suburb || "" } : {}) })) };
    }) }));
}
function compFields(b, cur = {}) {
  const f = { name: b.name === undefined ? cur.name : str(b.name, 60, "Name"), start: b.startDate === undefined ? cur.start_date : vDate(b.startDate, "the first day"),
    end: b.endDate === undefined ? cur.end_date : vDate(b.endDate, "the last day") };
  if (!f.name) fail(400, "Give the competition a name.");
  if (f.end < f.start) fail(400, "The last day can’t be before the first day.");
  return f;
}
// The teams for a request to make them: { teams, area, memberIds }, as { area, lists }
async function dealTeams(b) {
  const n = Number(b.teams), area = b.area === "together" ? "together" : "mix", ids = [...new Set(Array.isArray(b.memberIds) ? b.memberIds : [])];
  if (!Number.isInteger(n) || n < 2 || n > MAX_TEAMS) fail(400, `Choose from 2 to ${MAX_TEAMS} teams.`);
  if (ids.some((x) => !Number.isInteger(x))) fail(400, "The players aren’t valid.");
  if (ids.length < n * 2) fail(400, `Tick at least ${n * 2} members for ${n} teams.`);
  if (ids.length > MAX_TEAM_PLAYERS) fail(400, `Up to ${MAX_TEAM_PLAYERS} members can be in the teams.`);
  const people = await db().sql`SELECT id, handicap_index, suburb FROM members WHERE id = ANY(${ids}::int[]) AND status <> 'removed'`;
  if (people.length !== ids.length) fail(400, "Someone you ticked isn’t a member any more. Open the screen again.");
  return { area, lists: makeTeams(people, n, area) };
}
const teamRows = (lists) => JSON.stringify(lists.flatMap((l, i) => l.map((id) => ({ position: i + 1, member_id: id }))));
// ?now=1 is the phone app's Home: only the ones that aren't over (hidden ones for organisers only), the soonest first, with each team's points
route("GET", "/teams", async ({ me, url }) => {
  need(me);
  const rows = url.searchParams.get("now")
    ? await db().sql`SELECT ${db().sql.raw(COMP_COLUMNS)} FROM team_comps c WHERE (c.shown OR ${me.role !== "member"}) AND c.end_date >= ${nzToday()} ORDER BY c.start_date, c.id`
    : await db().sql`SELECT ${db().sql.raw(COMP_COLUMNS)} FROM team_comps c WHERE c.shown OR ${me.role !== "member"} ORDER BY c.start_date DESC, c.id DESC`;
  const comps = await compsOut(rows, me);
  return json({ today: nzToday(), comps: url.searchParams.get("now") ? (await scoreTeams(comps)).map(({ events, ...c }) => c) : comps });
});
// The member's own tick on the phone app's Home: { wants: true } they'd like to play in the season teams. It only tells
// the organisers, who put people in teams. It can't be taken back (the owner's rule), so it counts for the next season too.
route("PUT", "/me/teams", async ({ me, body }) => {
  need(me);
  if (body.wants !== true) fail(400, me.teams_wanted_at ? "You’re on the list for the Season teams. Ask an organiser if you can’t play." : "Tick that you’d like to play in the Season teams.");
  const [m] = await db().sql`UPDATE members SET teams_wanted_at = COALESCE(teams_wanted_at, NOW()) WHERE id = ${me.id} RETURNING *`;
  return json({ me: memberOut(m) });
});
route("GET", "/teams/:id", async ({ me }, id) => { need(me); return json({ today: nzToday(), comp: (await compsOut([await compById(+id, me)], me))[0] }); });
// Makes a competition and its teams, seen by organisers only until it's shown
route("POST", "/teams", async ({ me, body }) => {
  need(me, "organiser");
  const f = compFields(body), { area, lists } = await dealTeams(body);
  const names = JSON.stringify(lists.map((_, i) => ({ position: i + 1, name: TEAM_NAMES[i] })));
  const [r] = await db().sql`WITH c AS (INSERT INTO team_comps (name, start_date, end_date, count_best, area, created_by) VALUES (${f.name}, ${f.start}, ${f.end}, 6, ${area}, ${me.id}) RETURNING id),
      t AS (INSERT INTO comp_teams (comp_id, position, name) SELECT c.id, x.position, x.name FROM c, jsonb_to_recordset(${names}::jsonb) AS x(position int, name text) RETURNING id, comp_id, position),
      p AS (INSERT INTO comp_team_members (comp_id, member_id, team_id) SELECT t.comp_id, x.member_id, t.id FROM t JOIN jsonb_to_recordset(${teamRows(lists)}::jsonb) AS x(position int, member_id int) ON x.position = t.position RETURNING 1)
    SELECT id FROM c`;
  return json({ today: nzToday(), comp: (await compsOut([await compById(r.id, me)], me))[0] });
});
// Makes the teams again with the same players and settings (or another area rule); only while they're hidden from members
route("POST", "/teams/:id/draw", async ({ me, body }, id) => {
  need(me, "organiser");
  const c = await compById(+id, me);
  if (c.shown) fail(400, "Everyone can see these teams. Hide them first to make them again.");
  const [cur] = await compsOut([c], me);
  const { area, lists } = await dealTeams({ teams: cur.teams.length, area: body.area ?? c.area, memberIds: cur.teams.flatMap((t) => t.players.map((p) => p.memberId)) });
  await db().sql`WITH a AS (UPDATE team_comps SET area = ${area} WHERE id = ${c.id} RETURNING id),
      k AS (UPDATE comp_teams SET captain_id = NULL WHERE comp_id = ${c.id})
    UPDATE comp_team_members m SET team_id = t.id FROM a, jsonb_to_recordset(${teamRows(lists)}::jsonb) AS x(position int, member_id int), comp_teams t
    WHERE m.comp_id = a.id AND m.member_id = x.member_id AND t.comp_id = a.id AND t.position = x.position`;
  return json({ today: nzToday(), comp: (await compsOut([await compById(c.id, me)], me))[0] });
});
// { name, startDate, endDate, shown, teamNames: { teamId: name } }: only what's sent changes
route("PATCH", "/teams/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const c = await compById(+id, me), f = compFields(body, c), shown = body.shown === undefined ? c.shown : vFlag("Choose whether everyone sees the teams.")(body.shown);
  const names = Object.entries(body.teamNames || {}).map(([tid, name]) => ({ id: Number(tid), name: str(name, 40, "Team name") || fail(400, "Give every team a name.") }));
  if (names.some((x) => !Number.isInteger(x.id))) fail(400, "The team names aren’t valid.");
  await db().sql`WITH c AS (UPDATE team_comps SET name = ${f.name}, start_date = ${f.start}, end_date = ${f.end}, shown = ${shown} WHERE id = ${c.id} RETURNING id)
    UPDATE comp_teams t SET name = x.name FROM c, jsonb_to_recordset(${JSON.stringify(names)}::jsonb) AS x(id int, name text) WHERE t.comp_id = c.id AND t.id = x.id`;
  return json({ today: nzToday(), comp: (await compsOut([await compById(c.id, me)], me))[0] });
});
// Puts a member in a team (someone new, or from another team: their points go with them), or takes them out (teamId null)
route("PUT", "/teams/:id/members/:id", async ({ me, body }, id, memberId) => {
  need(me, "organiser");
  const c = await compById(+id, me);
  if (body.teamId === null) await db().sql`WITH k AS (UPDATE comp_teams SET captain_id = NULL WHERE comp_id = ${c.id} AND captain_id = ${+memberId})
    DELETE FROM comp_team_members WHERE comp_id = ${c.id} AND member_id = ${+memberId}`;
  else {
    const t = (await db().sql`SELECT id FROM comp_teams WHERE comp_id = ${c.id} AND id = ${Number(body.teamId) || 0}`)[0] || fail(400, "Choose a team.");
    const m = await memberById(+memberId);
    await db().sql`WITH k AS (UPDATE comp_teams SET captain_id = NULL WHERE comp_id = ${c.id} AND captain_id = ${m.id} AND id <> ${t.id})
      INSERT INTO comp_team_members (comp_id, member_id, team_id) VALUES (${c.id}, ${m.id}, ${t.id}) ON CONFLICT (comp_id, member_id) DO UPDATE SET team_id = EXCLUDED.team_id`;
  }
  return json({ today: nzToday(), comp: (await compsOut([c], me))[0] });
});
// Chooses each team's captain at random, or one team's ({ teamId }). Choosing again gives someone else when the team has anyone else.
route("POST", "/teams/:id/captains", async ({ me, body }, id) => {
  need(me, "organiser");
  const c = await compById(+id, me), one = body.teamId === undefined ? null : Number(body.teamId) || 0;
  const rows = await db().sql`UPDATE comp_teams t SET captain_id = p.member_id FROM (
      SELECT DISTINCT ON (x.team_id) x.team_id, x.member_id FROM comp_team_members x JOIN comp_teams y ON y.id = x.team_id JOIN members m ON m.id = x.member_id
      WHERE x.comp_id = ${c.id} AND m.status <> 'removed' AND (${one}::int IS NULL OR x.team_id = ${one}::int)
      ORDER BY x.team_id, (x.member_id IS NOT DISTINCT FROM y.captain_id), random()) p
    WHERE t.id = p.team_id RETURNING t.id`;
  if (!rows.length) fail(400, "There’s nobody in the team to be captain.");
  return json({ today: nzToday(), comp: (await compsOut([c], me))[0] });
});
// A captain changes their own team's name, until the season is over. (Organisers change any team's with PATCH /teams/:id.)
route("PUT", "/teams/:id/teams/:id/name", async ({ me, body }, id, teamId) => {
  need(me);
  const c = await compById(+id, me), name = str(body.name, 40, "Team name") || fail(400, "Give the team a name.");
  const [cur] = await compsOut([c], me), t = cur.teams.find((x) => x.id === +teamId);
  if (!t || !t.players.some((p) => p.me && p.captain)) fail(403, "Only the team’s captain can change its name.");
  if (c.end_date < nzToday()) fail(400, "This season is over, so the names stay as they are.");
  if (cur.teams.some((x) => x.id !== t.id && plainName(x.name) === plainName(name))) fail(400, "Another team already has that name.");
  await db().sql`UPDATE comp_teams SET name = ${name} WHERE id = ${t.id} AND captain_id = ${me.id}`;
  return json({ name });
});
route("DELETE", "/teams/:id", async ({ me }, id) => {
  need(me, "organiser");
  await db().sql`DELETE FROM team_comps WHERE id = ${(await compById(+id, me)).id}`;
  return json({ ok: true });
});
// The scores that count for a team at an event (the owner's rule, December 2026): the 3 best, the worst, and the 2 in the middle
// of all its scores (with an odd number, the middle one and the one above it), or the nearest ones the others haven't taken.
// Up to 6 players, every score counts once. ss is sorted, best first. (team_comps.count_best is no longer used.)
function teamPicks(ss) {
  const n = ss.length, from = Math.max(3, Math.floor(n / 2) - 1);
  return { best: ss.slice(0, 3), middle: ss.slice(from, Math.min(from + 2, n - 1)), worst: n > 3 ? ss.slice(-1) : [] };
}
// The competitions with each team's points, events won and place (the leaders first), and each event's scores
async function scoreTeams(comps) {
  // Every member's Stableford points in the club's events, as for the club champs: the round closed for everyone, and no golf
  // tour, social or cancelled events
  const scores = comps.length ? await db().sql`SELECT g.id, g.name, g.format, g.back_format, g.major, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, b.member_id, b.points FROM bookings b JOIN games g ON g.id = b.game_id
    WHERE b.answer = 'yes' AND b.points IS NOT NULL AND g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND NOT g.social AND NOT g.tour
      AND g.play_date >= ${comps.map((c) => c.startDate).sort()[0]}::date AND g.play_date <= ${comps.map((c) => c.endDate).sort().pop()}::date ORDER BY g.play_date DESC, g.tee_time DESC, g.id DESC` : [];
  return comps.map((c) => {
    const events = new Map(), teams = c.teams.map((t) => ({ ...t, total: 0, wins: 0, players: t.players.map((p) => ({ ...p, played: 0, points: 0, counted: 0 })) }));
    for (const s of scores.filter((x) => x.play_date >= c.startDate && x.play_date <= c.endDate)) {
      const t = teams.find((x) => x.players.some((p) => p.memberId === s.member_id));
      if (!t) continue;
      if (!events.has(s.id)) events.set(s.id, { id: s.id, name: s.name, format: s.format, backFormat: s.back_format, major: s.major, playDate: s.play_date, by: new Map() });
      const by = events.get(s.id).by;
      if (!by.has(t.id)) by.set(t.id, []);
      by.get(t.id).push({ p: t.players.find((p) => p.memberId === s.member_id), points: Number(s.points) });
    }
    const out = [...events.values()].map(({ by, ...e }) => {
      const list = teams.map((t) => {
        const ss = (by.get(t.id) || []).sort((a, b) => b.points - a.points), picks = teamPicks(ss), counts = Object.values(picks).flat(), points = counts.reduce((a, x) => a + x.points, 0);
        ss.forEach((x) => { x.p.played++; x.p.points += x.points; });
        counts.forEach((x) => { x.p.counted += x.points; });
        t.total += points;
        const pts = (k) => picks[k].map((x) => x.points);
        return { teamId: t.id, points, players: ss.length, best: pts("best"), middle: pts("middle"), worst: pts("worst") };
      });
      const top = Math.max(...list.map((x) => x.points));
      if (top > 0) for (const x of list) if (x.points === top) { x.won = true; teams.find((t) => t.id === x.teamId).wins++; }
      return { ...e, scores: list };
    });
    teams.sort((a, b) => b.total - a.total || b.wins - a.wins || a.position - b.position);
    teams.forEach((t, i) => { const q = teams[i - 1]; t.place = q && q.total === t.total && q.wins === t.wins ? q.place : i + 1;
      t.players.sort((a, b) => b.counted - a.counted || b.points - a.points || a.name.localeCompare(b.name)); });
    return { ...c, teams, events: out };
  });
}
// The Teams leaderboard: the competitions running in a year (this year's adds the ones still to start)
route("GET", "/team-board", async ({ me, url }) => {
  need(me);
  const today = nzToday(), yq = url.searchParams.get("year"), year = yq ? +vYear(yq) : +today.slice(0, 4);
  const rows = await db().sql`SELECT ${db().sql.raw(COMP_COLUMNS)} FROM team_comps c WHERE (c.shown OR ${me.role !== "member"}) AND c.end_date >= ${year + "-01-01"}::date
    AND (c.start_date <= ${year + "-12-31"}::date OR ${year === +today.slice(0, 4)}) ORDER BY c.start_date, c.id`;
  const comps = await compsOut(rows, me);
  return json({ today, year, comps: await scoreTeams(comps) });
});

// Emails every member who has set up their account, with a link to book
route("POST", "/games/:id/email", async (c, id) => {
  need(c.me, "organiser");
  if (!emailEnabled()) fail(400, "Email isn’t set up yet. Share the WhatsApp link instead.");
  const g = await gameById(+id);
  if (g.status === "cancelled") fail(400, "This event has been cancelled, so there’s nothing to email about.");
  if (g.play_date < nzToday()) fail(400, "This event has already been played, so there’s nothing to email about.");
  const members = await db().sql`SELECT name, email FROM members WHERE status = 'active'`;
  const prices = [g.price_game_cents ? `${dollars(g.price_game_cents)} a game` : "", g.price_cart_cents ? `${dollars(g.price_cart_cents)} for a cart` : ""].filter(Boolean).join(", ");
  const url = link(c, "game=" + g.id);
  await sendEmails(members.map((m) => ({
    to: m.email, subject: `${CLUB} golf: ${g.name ? g.name + ", " : ""}${describeGame(g)}`,
    ...emailContent(`Kia ora ${m.name},`, [
      (g.name ? `${g.name} is on ${describeGame(g)}.` : `There’s a game on ${describeGame(g)}.`) + (g.major ? " It’s a Major." : g.tour ? " It’s part of the golf tour." : "") + (prices ? ` It’s ${prices}.` : ""),
      ...(g.notes ? [g.notes] : []),
      "Let us know whether you’re playing, and whether you want a cart."
    ], url, "Book your place")
  })));
  return json({ sent: members.length });
});
