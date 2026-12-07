// AGA club API: one Netlify Function that answers every /api/* request. (AGA plays at Wainui.)
// Stage 1: members, roles, invites and signing in. Stage 2: games and bookings. Stage 3 (part 1): line-ups and guests. See docs/PLAN.md.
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
const MAX_MATCHES = 8;              // the same as the scoring app
const MAX_GUESTS = 40;              // per game
const MAX_LINK_JOINS_PER_HOUR = 30; // people joining with the club join link
const CLUB = "AGA";                 // the club's name, in emails
const CHAMPS_MIN_GAMES = 5;         // club champs: games a member must play to qualify
const BOOKING_DAYS = 30;            // members can say Yes from 30 days before an event (golf tour events any time)
const START_DAYS_BEFORE = 1;        // the scoring app can start an event's round from the day before, at its tee time
const CHAMPS_BEST_OF = 7;           // club champs: a member's best 7 games count, and the total is divided by 7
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
        // A session that was just extended gets a fresh cookie, unless the route set its own (signing in or out)
        if (me && me.renewCookie && !res.headers.has("set-cookie")) res.headers.append("Set-Cookie", me.renewCookie);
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

async function readBody(req) {
  const text = await req.text();
  if (text.length > 20000) fail(413, "That request is too large.");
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
    WHERE t.token_hash = ${sha256(token)} AND t.kind = 'session' AND t.expires_at > NOW()`;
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
// As it is on the member's card: digits, maybe in groups split by - or a space (123-4567)
function vGolfNz(v) {
  v = str(v, 20, "Golf NZ number");
  if (v && !(/^\d+([ -]\d+)*$/.test(v) && v.replace(/\D/g, "").length >= 3))
    fail(400, "Enter the Golf NZ number as it is on the card: digits, with a - if the card has one, for example 123-4567.");
  return v;
}
// Same rule as the scoring app: 12.4, or +2.1 for a plus handicap, from +10.0 to 54.0
function vIndex(v) {
  v = str(v, 6, "Handicap Index");
  if (!v) return "";
  const m = v.match(/^(\+?)(\d{1,2}(?:\.\d)?)$/);
  const n = m ? (m[1] ? -1 : 1) * parseFloat(m[2]) : NaN;
  if (!(n >= -10 && n <= 54)) fail(400, "Enter a Handicap Index from +10.0 to 54.0, for example 12.4 or +2.1.");
  return v;
}
function vTee(v) { v = str(v, 4, "Tee"); if (v && !TEES.includes(v)) fail(400, "Choose a tee from the list."); return v; }
function vRole(v) { if (!ROLES.includes(v)) fail(400, "Choose admin, organiser or member."); return v; }
// The kind of membership: a full member, on the waiting list to join the club, or a guest member (organisers set it)
const MEMBERSHIPS = ["full", "waiting", "guest"];
function vMembership(v) { if (!MEMBERSHIPS.includes(v)) fail(400, "Choose full member, waiting to join or guest member."); return v; }
function vDate(v) {
  v = str(v, 10, "Date");
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
  if (!ok) fail(400, "Choose the date of the game.");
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
// How many can play in a game: a whole number from 1 to 200, or empty for no limit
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
// A place in a game's line-up: Blue or Red in a match from 1 to 8, or no team for "not placed yet"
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
    index: pick("handicapIndex", "handicap_index", vIndex),
    tee: pick("defaultTee", "default_tee", vTee)
  };
}
function gameFields(b, cur) {
  const pick = (key, col, check) => (cur && b[key] === undefined ? cur[col] : check(b[key]));
  const f = {
    name: pick("name", "name", (v) => str(v, 80, "Game name")),
    major: pick("major", "major", vFlag("Choose whether the game is a Major.")),
    tour: pick("tour", "tour", vFlag("Choose whether the game is part of the golf tour.")),
    course: pick("course", "course", (v) => str(v, 60, "Course") || "Wainui"),
    playDate: pick("playDate", "play_date", vDate),
    teeTime: pick("teeTime", "tee_time", (v) => vTeeTime(v, cur)),
    format: pick("format", "format", vFormat),
    priceGame: pick("priceGame", "price_game_cents", vMoney),
    priceCart: pick("priceCart", "price_cart_cents", vMoney),
    notes: pick("notes", "notes", (v) => str(v, 1000, "Notes")),
    maxPlayers: pick("maxPlayers", "max_players", vMaxPlayers),
    matchPlay: pick("matchPlay", "match_play", vFlag("Choose whether the players also play singles match play.")),
    final: pick("final", "final", vFlag("Choose whether this is the final game of the year."))
  };
  if (f.major && f.tour) fail(400, "A golf tour game can’t be a Major: golf tour games don’t count for the club champs.");
  return f;
}

/* ---------- People and permissions ---------- */
function memberOut(m) {
  return {
    id: m.id, name: m.name, email: m.email, username: m.username, phone: m.phone, golfNzNumber: m.golf_nz_number,
    handicapIndex: m.handicap_index, defaultTee: m.default_tee, role: m.role, status: m.status, hasPassword: !!m.password_hash,
    joinedByLink: !!m.joined_by_link, membership: m.membership
  };
}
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
async function memberById(id) {
  const rows = await db().sql`SELECT * FROM members WHERE id = ${id}`;
  return rows[0] || fail(404, "That member doesn’t exist. They may have been removed.");
}
async function checkUnique(email, username, exceptId) {
  const except = exceptId || 0;
  if (email && (await db().sql`SELECT 1 FROM members WHERE LOWER(email) = LOWER(${email}) AND id <> ${except}`).length)
    fail(409, "Another member already uses that email address.");
  if (username && (await db().sql`SELECT 1 FROM members WHERE LOWER(username) = LOWER(${username}) AND id <> ${except}`).length)
    fail(409, "That username is taken. Try another.");
}
async function keepAnAdmin(id) {
  const rows = await db().sql`SELECT COUNT(*)::int AS n FROM members WHERE role = 'admin' AND id <> ${id}`;
  if (rows[0].n === 0) fail(400, "The club needs at least one admin. Make someone else admin first.");
}

/* ---------- Email (Resend) and links ---------- */
const env = (name) => process.env[name] || "";
const emailEnabled = () => !!env("RESEND_API_KEY");
const link = (c, hash) => `${c.url.origin}/#${hash}`;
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

async function newInvite(c, m, send) {
  await db().sql`DELETE FROM tokens WHERE member_id = ${m.id} AND kind = 'invite'`;
  const url = link(c, "invite=" + (await issueToken(m.id, "invite", INVITE_MS)));
  let emailed = false, emailError = "";
  if (send && emailEnabled()) {
    try {
      emailed = await sendEmails([{
        to: m.email, subject: `You’re invited to the ${CLUB} golf app`,
        ...emailContent(`Kia ora ${m.name},`, [
          `${c.me.name} has added you to the ${CLUB} golf app, where you can book game days.`,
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
  return `${day}${time} at ${g.course}`;
}
const dollars = (cents) => "NZ$" + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/* ---------- Stage 1: signing in ---------- */
// session says whether the browser sent a sign-in ("none"), one the server doesn't know ("unknown"), or a good one
// ("ok"), so the page can explain a sign-in the browser didn't keep
route("GET", "/status", async ({ req, me }) => {
  const rows = await db().sql`SELECT COUNT(*)::int AS n FROM members`;
  const session = me ? "ok" : readCookie(req, COOKIE) ? "unknown" : "none";
  return json({ needsSetup: rows[0].n === 0, me: me ? memberOut(me) : null, emailEnabled: emailEnabled(), session });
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

route("POST", "/login", async ({ body }) => {
  const login = str(body.login, 254, "Username or email").toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!login || !password) fail(400, "Enter your username or email, and your password.");
  const tries = await db().sql`SELECT COUNT(*)::int AS n FROM login_failures WHERE login = ${login} AND failed_at > NOW() - INTERVAL '15 minutes'`;
  if (tries[0].n >= MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, or ask an organiser for a sign-in link.");
  const rows = await db().sql`SELECT * FROM members WHERE status = 'active' AND (LOWER(email) = ${login} OR LOWER(username) = ${login})`;
  const m = rows[0];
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
  const rows = await db().sql`SELECT * FROM members WHERE status = 'active' AND (LOWER(email) = ${login} OR LOWER(username) = ${login})`;
  const m = rows[0];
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
// set a new password. Wrong keys count towards a limit of 10 tries in 15 minutes, for everyone together.
const sameSecret = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
route("POST", "/recover", async ({ body }) => {
  const key = env("ADMIN_RECOVERY_KEY").trim();
  if (key.length < RECOVERY_MIN) {
    fail(400, `Admin recovery isn’t set up on this site. In Netlify, add an environment variable called ADMIN_RECOVERY_KEY, a secret at least ${RECOVERY_MIN} characters long, then deploy the site again and enter it here.`);
  }
  const login = str(body.login, 254, "Username or email").toLowerCase();
  const given = typeof body.key === "string" ? body.key.trim() : "";
  if (!login || !given) fail(400, "Enter your username or email, and the recovery key.");
  const tries = await db().sql`SELECT COUNT(*)::int AS n FROM login_failures WHERE login = ${RECOVERY_TRIES} AND failed_at > NOW() - INTERVAL '15 minutes'`;
  if (tries[0].n >= MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, then try again.");
  const m = (await db().sql`SELECT * FROM members WHERE role = 'admin' AND status = 'active' AND (LOWER(email) = ${login} OR LOWER(username) = ${login})`)[0];
  if (!m || !sameSecret(given, key)) {
    await db().sql`INSERT INTO login_failures (login) VALUES (${RECOVERY_TRIES})`;
    fail(400, "That isn’t right. Check the admin’s username or email, and that the key matches ADMIN_RECOVERY_KEY in Netlify exactly.");
  }
  await db().sql`DELETE FROM login_failures WHERE login = ${RECOVERY_TRIES}`;
  return json({ me: memberOut(m), reset: await issueToken(m.id, "reset", RESET_MS) }, 200, await startSession(m.id));
});

route("GET", "/me", async ({ me }) => json({ me: memberOut(need(me)) }));

route("PUT", "/me", async ({ me, body }) => {
  need(me);
  const f = memberFields(body, me);
  const username = body.username === undefined ? me.username : vUsername(body.username);
  await checkUnique(f.email, username, me.id);
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, username = ${username}, phone = ${f.phone},
    golf_nz_number = ${f.golfNz}, handicap_index = ${f.index}, default_tee = ${f.tee}, updated_at = NOW()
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
  await db().sql`UPDATE members SET password_hash = ${hash}, updated_at = NOW() WHERE id = ${me.id}`;
  // Sign out everywhere else
  await db().sql`DELETE FROM tokens WHERE member_id = ${me.id} AND kind = 'session' AND token_hash <> ${sha256(readCookie(req, COOKIE) || "")}`;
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
    phone = ${f.phone}, golf_nz_number = ${f.golfNz}, handicap_index = ${f.index}, default_tee = ${f.tee},
    status = 'active', updated_at = NOW() WHERE id = ${m.id} RETURNING *`;
  await db().sql`DELETE FROM tokens WHERE member_id = ${m.id} AND kind = 'invite'`;
  return json({ me: memberOut(rows[0]) }, 200, await startSession(m.id));
});

/* ---------- Stage 1: managing members ---------- */
route("GET", "/members", async ({ me }) => {
  need(me, "organiser");
  const rows = await db().sql`SELECT * FROM members ORDER BY LOWER(name), id`;
  return json({ members: rows.map(memberOut) });
});

route("POST", "/members", async (c) => {
  const me = need(c.me, "organiser");
  const f = memberFields(c.body, null);
  const role = c.body.role === undefined ? "member" : vRole(c.body.role);
  if (role !== "member" && me.role !== "admin") fail(403, "Only the admin can add organisers or admins.");
  const membership = c.body.membership === undefined ? "full" : vMembership(c.body.membership);
  await checkUnique(f.email, null, 0);
  const rows = await db().sql`INSERT INTO members (name, email, phone, golf_nz_number, handicap_index, default_tee, role, membership)
    VALUES (${f.name}, ${f.email}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.tee}, ${role}, ${membership}) RETURNING *`;
  return json({ member: memberOut(rows[0]), ...(await newInvite(c, rows[0], c.body.sendEmail !== false)) });
});

// Many members at once, from a spreadsheet the club page has read (organisers): { members: [{ row, name, email, phone,
// golfNzNumber, handicapIndex }], add }. Each row comes back as { row, status, why }: ready (to add), name (a member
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
  const existing = await db().sql`SELECT name, email FROM members`;
  const byEmail = new Map(existing.map((m) => [m.email.toLowerCase(), m]));
  const byName = new Map(existing.map((m) => [nameKey(m.name), m]));
  const seen = new Map(), fields = [];
  const rows = list.map((b, i) => {
    const one = b && typeof b === "object" ? b : {};
    const row = Number.isInteger(one.row) && one.row > 0 ? one.row : i + 1;
    let f;
    try {
      f = memberFields({ name: one.name, email: one.email, phone: one.phone, golfNzNumber: one.golfNzNumber, handicapIndex: one.handicapIndex }, null);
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
  const people = fields.map((f) => ({ name: f.name, email: f.email, phone: f.phone, golf: f.golfNz, idx: f.index }));
  const added = await db().sql`INSERT INTO members (name, email, phone, golf_nz_number, handicap_index)
    SELECT x.name, x.email, x.phone, x.golf, x.idx FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb)
      AS x(name TEXT, email TEXT, phone TEXT, golf TEXT, idx TEXT)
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
  await checkUnique(f.email, null, m.id);
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, phone = ${f.phone}, golf_nz_number = ${f.golfNz},
    handicap_index = ${f.index}, default_tee = ${f.tee}, role = ${role}, membership = ${membership}, updated_at = NOW() WHERE id = ${m.id} RETURNING *`;
  return json({ member: memberOut(rows[0]) });
});

route("DELETE", "/members/:id", async ({ me }, id) => {
  need(me, "admin");
  const m = await memberById(+id);
  if (m.role === "admin") await keepAnAdmin(m.id);
  await db().sql`DELETE FROM members WHERE id = ${m.id}`;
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
route("POST", "/join/:token", async ({ body }, token) => {
  await checkJoinToken(token);
  const recent = await db().sql`SELECT COUNT(*)::int AS n FROM members WHERE joined_by_link AND created_at > NOW() - INTERVAL '1 hour'`;
  if (recent[0].n >= MAX_LINK_JOINS_PER_HOUR) fail(429, "A lot of people have joined in the last hour. Please try again later.");
  const f = memberFields(body, null);
  const username = vUsername(body.username);
  const password = vPassword(body.password, true);
  const taken = "That email is already registered. If it’s yours, sign in instead, or ask an organiser for a sign-in link.";
  // A member an organiser added (from the spreadsheet, say) who hasn't set up yet: joining with the same email
  // makes that entry theirs. Organisers and the admin set up with their invite link only.
  const added = (await db().sql`SELECT id, role, status FROM members WHERE LOWER(email) = LOWER(${f.email})`)[0];
  if (added && !(added.role === "member" && added.status === "invited")) fail(409, taken);
  await checkUnique(null, username, 0);
  const hash = password ? await hashPassword(password) : null;
  let rows;
  if (added) {
    // What they leave empty keeps what the organiser entered
    rows = await db().sql`UPDATE members SET name = ${f.name}, username = ${username}, password_hash = ${hash},
      phone = COALESCE(NULLIF(${f.phone}, ''), phone), golf_nz_number = COALESCE(NULLIF(${f.golfNz}, ''), golf_nz_number),
      handicap_index = COALESCE(NULLIF(${f.index}, ''), handicap_index), default_tee = COALESCE(NULLIF(${f.tee}, ''), default_tee),
      status = 'active', joined_by_link = TRUE, updated_at = NOW()
      WHERE id = ${added.id} AND role = 'member' AND status = 'invited' RETURNING *`;
    if (!rows.length) fail(409, taken);
    await db().sql`DELETE FROM tokens WHERE member_id = ${added.id} AND kind = 'invite'`;
  } else {
    rows = await db().sql`INSERT INTO members (name, email, username, password_hash, phone, golf_nz_number, handicap_index, default_tee, role, status, joined_by_link)
      VALUES (${f.name}, ${f.email}, ${username}, ${hash}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.tee}, 'member', 'active', TRUE) RETURNING *`;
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

/* ---------- Stage 2: games ---------- */
// The moment a New Zealand date and time (HH:MM; midnight when there's none) happens, allowing for daylight saving
function nzMoment(date, time) {
  const [y, mo, d] = date.split("-").map(Number), [h, mi] = (time || "00:00").split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Pacific/Auckland", hourCycle: "h23", year: "numeric", month: "numeric",
    day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  return new Date(guess - (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - guess));
}
// Each game also says when its round can be started in the scoring app (startsFrom: the day before, at the tee time,
// or from midnight when it has none) and the day members can say Yes from (bookingsOpenOn: 30 days
// before; null for a golf tour event, which they can say Yes to any time)
function gameOut(g) {
  return {
    startsFrom: nzMoment(addDays(g.play_date, -START_DAYS_BEFORE), g.tee_time).toISOString(),
    bookingsOpenOn: g.tour ? null : addDays(g.play_date, -BOOKING_DAYS),
    id: g.id, name: g.name, major: g.major, tour: g.tour, course: g.course, playDate: g.play_date, teeTime: g.tee_time, format: g.format,
    priceGameCents: g.price_game_cents, priceCartCents: g.price_cart_cents, notes: g.notes, status: g.status,
    maxPlayers: g.max_players, courseId: g.course_id ?? null, roundClosed: !!g.round_closed_at,
    tee: g.tee ?? "", matchPlay: !!g.match_play, final: !!g.final
  };
}
async function gameById(id) {
  const rows = await db().sql`SELECT id, name, major, tour, course, course_id, to_char(play_date, 'YYYY-MM-DD') AS play_date, tee_time, format,
    price_game_cents, price_cart_cents, notes, status, max_players, round_closed_at, tee, match_play, final FROM games WHERE id = ${id}`;
  return rows[0] || fail(404, "That game doesn’t exist. It may have been deleted.");
}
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
// The tee an event plays from: one of its course's tees, or empty for each player's usual tee. Left out, an event
// keeps its tee, unless its course changes (another course has other tees).
async function eventTee(body, courseId, cur) {
  if (body.tee === undefined) return cur && cur.course_id === courseId ? cur.tee : "";
  return vGameTee(body.tee, (await teesFor({ course_id: courseId })).ids);
}
// What a player owes: the game price, plus the cart price with a cart
const owesFor = (g, cart) => g.price_game_cents + (cart ? g.price_cart_cents : 0);
const guestsOf = (gameId) => db().sql`SELECT * FROM guests WHERE game_id = ${gameId} ORDER BY LOWER(name), id`;
async function guestById(gameId, guestId) {
  const rows = await db().sql`SELECT * FROM guests WHERE id = ${guestId} AND game_id = ${gameId}`;
  return rows[0] || fail(404, "That guest isn’t in this game. They may have been removed.");
}
function guestOut(x, g) {
  return {
    id: x.id, name: x.name, handicapIndex: x.handicap_index, tee: x.tee, cart: x.cart, paid: x.paid,
    team: x.team, matchNo: x.match_no, owesCents: owesFor(g, x.cart), points: x.points,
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
// Waiting bookings ({ member_id, waiting_since }) in order: first to ask, first in
const waitingOrder = (list) => list.slice().sort((a, b) => new Date(a.waiting_since) - new Date(b.waiting_since) || a.member_id - b.member_id);

// Places by a value, best first, sharing a place when level (two on 38 are both 1st, the next is 3rd)
function placeByPoints(list, value) {
  for (const r of list) r.place = 1 + list.filter((x) => value(x) > value(r)).length;
  return list;
}
// A countback on a card's Stableford points per hole (hole_points): the points on the last 9 holes, the last 6, the
// last 3 and the last hole. Only when the card adds up to the player's points (an organiser may have changed them).
const COUNTBACK_HOLES = [9, 6, 3, 1];
function countbackOf(holes, points) {
  if (!Array.isArray(holes) || holes.length !== 18 || !holes.every(Number.isInteger)) return null;
  if (holes.reduce((t, x) => t + x, 0) !== points) return null;
  return COUNTBACK_HOLES.map((n) => holes.slice(18 - n).reduce((t, x) => t + x, 0));
}
// Does countback a beat countback b? The first of the last 9, 6, 3 and 1 that differs decides; level all the way is a tie.
function winsCountback(a, b) {
  if (!a || !b) return false;
  const i = a.findIndex((x, k) => x !== b[k]);
  return i >= 0 && a[i] > b[i];
}
// Places in one game. Once the round is closed, an organiser gives each member who played the position they finished
// in (given(r), from bookings.place_override); players who tie can share one. Until any position is given, members
// are placed by Stableford points, best first; members on the same points are split by a countback on their cards
// (r.hole_points), and share the higher place when it can't split them (level all the way, or one of them has no
// card with the points on each hole: then none of them is split, so places always add up).
// Once some positions are given, a member without one has no place until they get one. Only members are placed:
// guests can have points but don't win or appear on the leaderboard. byPoints is the place by points (and countback)
// alone, onCountback says a countback decided it, and placeSet says an organiser gave the place.
function placeInGame(list, given) {
  const hasPts = (r) => r.points !== null && r.points !== undefined;
  const scored = list.filter((r) => !r.guest && hasPts(r));
  for (const r of scored) r.cb = countbackOf(r.hole_points, r.points);
  const cbFor = (pts) => scored.every((x) => x.points !== pts || x.cb); // can a countback split everyone on these points?
  const ahead = (x, r) => x.points > r.points || (x.points === r.points && cbFor(r.points) && winsCountback(x.cb, r.cb));
  for (const r of list) {
    r.byPoints = r.guest || !hasPts(r) ? null : 1 + scored.filter((x) => ahead(x, r)).length;
    r.onCountback = !r.guest && hasPts(r) && scored.some((x) => x !== r && x.points === r.points && (ahead(x, r) || ahead(r, x)));
    const p = r.guest ? null : given(r);
    r.placeSet = Number.isInteger(p);
  }
  const anyGiven = list.some((r) => r.placeSet);
  for (const r of list) r.place = r.placeSet ? given(r) : anyGiven ? null : r.byPoints;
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

// Upcoming games and those from the last 90 days; or, with ?year=2026, every game in that year (the year calendar)
route("GET", "/games", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const year = url.searchParams.get("year");
  let from = addDays(today, -90), to = "9999-12-31";
  if (year !== null) { vYear(year); from = `${year}-01-01`; to = `${year}-12-31`; }
  const rows = await db().sql`
    SELECT g.id, g.name, g.major, g.tour, g.course, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, g.tee_time, g.format,
      g.price_game_cents, g.price_cart_cents, g.notes, g.status, g.max_players, g.course_id, g.round_closed_at, g.tee, g.match_play, g.final,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes') AS yes_count,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'wait') AS wait_count,
      (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id) AS guest_count,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes' AND b.cart)
        + (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id AND x.cart) AS cart_count,
      mine.answer AS my_answer, mine.cart AS my_cart, mine.paid AS my_paid, mine.round_closed_at AS my_round_closed
    FROM games g LEFT JOIN bookings mine ON mine.game_id = g.id AND mine.member_id = ${me.id}
    WHERE g.play_date >= ${from}::date AND g.play_date <= ${to}::date
    ORDER BY g.play_date, g.tee_time, g.id`;
  return json({
    today,
    games: rows.map((g) => ({
      ...gameOut(g), yesCount: g.yes_count, guestCount: g.guest_count, cartCount: g.cart_count, waitCount: g.wait_count,
      mine: g.my_answer ? { answer: g.my_answer, cart: g.my_cart, paid: g.my_paid, roundClosed: !!g.my_round_closed } : null
    }))
  });
});

// One event a year is the final game: another one that isn't cancelled is refused, and the organiser unticks it first
async function checkOneFinal(f, id) {
  if (!f.final) return;
  const year = String(f.playDate).slice(0, 4);
  const other = await db().sql`SELECT name, to_char(play_date, 'YYYY-MM-DD') AS play_date FROM games
    WHERE final AND status <> 'cancelled' AND id <> ${id || 0} AND play_date >= ${year + "-01-01"}::date AND play_date <= ${year + "-12-31"}::date LIMIT 1`;
  if (other.length) fail(400, `${other[0].name || "The event on " + other[0].play_date} is already the final game of ${year}. Untick it there first.`);
}
route("POST", "/games", async ({ me, body }) => {
  need(me, "organiser");
  const f = gameFields(body, null);
  await checkOneFinal(f, null);
  const c = await gameCourse(body, f, null);
  const tee = await eventTee(body, c.courseId, null);
  const rows = await db().sql`INSERT INTO games (name, major, tour, course, course_id, play_date, tee_time, format, price_game_cents, price_cart_cents, notes, max_players, tee, match_play, final, created_by)
    VALUES (${f.name}, ${f.major}, ${f.tour}, ${c.course}, ${c.courseId}, ${f.playDate}, ${f.teeTime}, ${f.format}, ${f.priceGame}, ${f.priceCart}, ${f.notes}, ${f.maxPlayers}, ${tee}, ${f.matchPlay}, ${f.final}, ${me.id}) RETURNING id`;
  return json({ game: gameOut(await gameById(rows[0].id)) });
});

// Everyone signed in sees the game, their own booking and who's playing, with their match and team
// (names only). Organisers also see every member's answer, the guests, handicaps, tees and money.
route("GET", "/games/:id", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  const rows = await db().sql`SELECT m.id, m.name, m.status, m.handicap_index, m.default_tee, b.answer, b.cart, b.paid, b.team, b.match_no, b.tee, b.points, b.waiting_since,
      b.round_closed_at, b.card_points, b.place_override, b.hole_points
    FROM members m LEFT JOIN bookings b ON b.member_id = m.id AND b.game_id = ${g.id}
    ORDER BY LOWER(m.name), m.id`;
  const guests = await guestsOf(g.id);
  const owes = (r) => (r.answer === "yes" ? owesFor(g, r.cart) : 0);
  const mine = rows.find((r) => r.id === me.id);
  const yes = rows.filter((r) => r.answer === "yes");
  // The waiting list, in order: first to ask, first in
  const waiting = waitingOrder(rows.filter((r) => r.answer === "wait").map((r) => ({ ...r, member_id: r.id })));
  const waitPlace = (r) => (r.answer === "wait" ? waiting.findIndex((w) => w.id === r.id) + 1 : null);
  const out = {
    today: nzToday(),
    game: gameOut(g),
    mine: mine && mine.answer
      ? { answer: mine.answer, cart: mine.cart, paid: mine.paid, owesCents: owes(mine), team: mine.team, matchNo: mine.match_no, waitingPlace: waitPlace(mine),
          roundClosed: !!mine.round_closed_at, sentPoints: mine.card_points ?? null }
      : null,
    spots: spotsOf(g, yes.length + guests.length),
    waiting: waiting.map((r) => ({ name: r.name, me: r.id === me.id })),
    going: [
      ...yes.map((r) => ({ name: r.name, cart: r.cart, guest: false, team: r.team, matchNo: r.match_no })),
      ...guests.map((x) => ({ name: x.name, cart: x.cart, guest: true, team: x.team, matchNo: x.match_no }))
    ],
    // The results, entered after the round is closed: members in the position an organiser gave them (else by their
    // final Stableford points and a countback), then guests with their points
    results: placeInGame([
      ...yes.filter((r) => r.points !== null || r.place_override !== null).map((r) => ({ key: "m" + r.id, name: r.name, points: r.points, guest: false, me: r.id === me.id,
        given: r.place_override, hole_points: r.hole_points })),
      ...guests.filter((x) => x.points !== null).map((x) => ({ key: "g" + x.id, name: x.name, points: x.points, guest: true, me: false, given: null }))
    ], (r) => r.given).sort(byResult).map(({ given, hole_points, cb, ...r }) => r)
  };
  // The course, for the tees in the line-up
  if (g.course_id) {
    const t = await teesFor(g);
    if (t.course) out.course = { id: t.course.id, name: t.course.name, tees: t.course.tees.map((x) => ({ id: x.id, name: x.name })), usualTee: t.course.usual_tee };
  }
  // What each member's place earns towards the club champs (none for golf tour games, cancelled games or guests)
  if (out.results.length) {
    const table = g.tour || g.status === "cancelled" ? null : await pointsTableFor(g.play_date.slice(0, 4));
    for (const r of out.results) r.champs = table && r.place ? pointsForPlace(table, g.major, r.place) / 100 : null;
  }
  if (me.role !== "member") {
    out.bookings = rows.map((r) => ({
      memberId: r.id, name: r.name, memberStatus: r.status, answer: r.answer || null, cart: !!r.cart, paid: !!r.paid, owesCents: owes(r),
      team: r.team || "", matchNo: r.match_no || 0, tee: r.tee || "", handicapIndex: r.handicap_index, defaultTee: r.default_tee,
      points: r.points, waitingPlace: waitPlace(r),
      roundClosed: !!r.round_closed_at, sentPoints: r.card_points ?? null, position: r.place_override ?? null,
      // The countback on the card the phone sent (last 9, 6, 3 and 1), for positions from the points on the results form
      countback: countbackOf(r.hole_points, r.card_points)
    }));
    out.guests = guests.map((x) => guestOut(x, g));
    const playing = [...yes, ...guests];
    out.totals = {
      yes: yes.length, guests: guests.length, waiting: waiting.length, no: rows.filter((r) => r.answer === "no").length, noAnswer: rows.filter((r) => !r.answer).length,
      carts: playing.filter((r) => r.cart).length,
      owedCents: playing.reduce((s, r) => s + owesFor(g, r.cart), 0),
      paidCents: playing.filter((r) => r.paid).reduce((s, r) => s + owesFor(g, r.cart), 0)
    };
  }
  return json(out);
});

// The line-up with handicaps and tees, for the scoring app: everyone playing, placed or not.
// Organisers can see it, and so can members playing in the game, because the scoring needs everyone's handicap.
route("GET", "/games/:id/lineup", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  const rows = await db().sql`SELECT m.id, m.name, m.handicap_index, m.default_tee, b.team, b.match_no, b.tee, b.round_closed_at
    FROM bookings b JOIN members m ON m.id = b.member_id
    WHERE b.game_id = ${g.id} AND b.answer = 'yes' ORDER BY LOWER(m.name), m.id`;
  if (me.role === "member" && !rows.some((r) => r.id === me.id)) fail(403, "The line-up is for the players in this game. Say you’re playing first.");
  const guests = await guestsOf(g.id);
  // Each player's tee: the one set for them in this game, else the event's tee, else a member's usual tee when the
  // course has it, else the course's usual tee
  const t = await teesFor(g);
  const teeOf = (...ts) => ts.find((x) => x && t.ids.includes(x)) || t.usual;
  // In the final game of the year, members ranked on the leaderboard before it get extra strokes (adjust)
  const adjust = g.final ? await adjustmentsBefore(+g.play_date.slice(0, 4), g.play_date) : new Map();
  return json({
    game: gameOut(g),
    course: t.course ? courseOut(t.course) : null,
    players: [
      ...rows.map((r) => ({ key: "m" + r.id, name: r.name, handicapIndex: r.handicap_index, tee: teeOf(r.tee, g.tee, r.default_tee), team: r.team, matchNo: r.match_no, guest: false,
        me: r.id === me.id, closed: !!r.round_closed_at, adjust: adjust.get(r.id) || 0 })),
      ...guests.map((x) => ({ key: "g" + x.id, name: x.name, handicapIndex: x.handicap_index, tee: teeOf(x.tee, g.tee), team: x.team, matchNo: x.match_no, guest: true, me: false,
        closed: !!x.round_closed_at, adjust: 0 }))
    ]
  });
});

route("PATCH", "/games/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const f = gameFields(body, g);
  await checkOneFinal(f, g.id);
  let status = g.status;
  if (body.status !== undefined) {
    if (!GAME_STATUSES.includes(body.status)) fail(400, "Choose open, closed or cancelled.");
    status = body.status;
  }
  const c = await gameCourse(body, f, g);
  const tee = await eventTee(body, c.courseId, g);
  await db().sql`UPDATE games SET name = ${f.name}, major = ${f.major}, tour = ${f.tour}, course = ${c.course}, course_id = ${c.courseId}, play_date = ${f.playDate}, tee_time = ${f.teeTime}, format = ${f.format},
    price_game_cents = ${f.priceGame}, price_cart_cents = ${f.priceCart}, notes = ${f.notes}, max_players = ${f.maxPlayers}, tee = ${tee}, match_play = ${f.matchPlay}, final = ${f.final},
    status = ${status}, updated_at = NOW() WHERE id = ${g.id}`;
  // Another course has other tees: the players' tees for this game go back to their usual ones
  if (c.courseId !== g.course_id) {
    await db().sql`UPDATE bookings SET tee = '' WHERE game_id = ${g.id}`;
    await db().sql`UPDATE guests SET tee = '' WHERE game_id = ${g.id}`;
  }
  return json({ game: gameOut(await gameById(g.id)) });
});

route("DELETE", "/games/:id", async ({ me }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  await db().sql`DELETE FROM games WHERE id = ${g.id}`;
  return json({ ok: true });
});

// A member answers for themselves while bookings are open, saying Yes from 30 days before the event (any time for a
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
  if (g.status === "cancelled") fail(400, "This event has been cancelled.");
  if (g.status !== "open") fail(400, "Bookings for this event are closed. Ask an organiser if you need to change yours.");
  if (g.play_date < nzToday()) fail(400, "This event has already been played.");
  if (g.round_closed_at) fail(400, "The round has been closed, so answers can’t change now. Ask an organiser if yours needs to.");
  let answer = vAnswer(body.answer);
  const cur = (await db().sql`SELECT answer, round_closed_at FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id}`)[0];
  // Yes opens 30 days before the event (golf tour events any time); someone already playing or waiting can still change their booking
  const opens = g.tour ? null : addDays(g.play_date, -BOOKING_DAYS);
  if (answer === "yes" && opens && nzToday() < opens && !(cur && (cur.answer === "yes" || cur.answer === "wait"))) {
    const day = new Date(opens + "T12:00:00Z").toLocaleDateString("en-NZ", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
    fail(400, `You can say you’re playing from ${day}, ${BOOKING_DAYS} days before the event. You can say No now if you won’t be playing.`);
  }
  if (cur && cur.round_closed_at && answer !== "yes") fail(400, "Your round is closed, so you’re down as playing. Ask an organiser if that needs to change.");
  const waitingNow = async () => waitingOrder(await db().sql`SELECT member_id, waiting_since FROM bookings WHERE game_id = ${g.id} AND answer = 'wait'`);
  if (answer === "yes" && g.max_players !== null && !(cur && cur.answer === "yes")) {
    const n = (await db().sql`SELECT
      (SELECT COUNT(*)::int FROM bookings WHERE game_id = ${g.id} AND answer = 'yes') + (SELECT COUNT(*)::int FROM guests WHERE game_id = ${g.id}) AS taken`)[0];
    const waiting = await waitingNow();
    const ahead = cur && cur.answer === "wait" ? waiting.findIndex((r) => r.member_id === me.id) : waiting.length;
    if (n.taken >= g.max_players || ahead > 0) answer = "wait";
  }
  // A cart is kept while waiting, so they have it when they get in
  const cart = answer !== "no" && body.cart === true;
  const since = answer === "wait" ? new Date().toISOString() : null;
  await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, waiting_since, updated_by)
    VALUES (${g.id}, ${me.id}, ${answer}, ${cart}, ${since}, ${me.id})
    ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart,
      waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(bookings.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  await clearIfNotPlaying(g.id, me.id);
  if (answer !== "wait") return json({ ok: true, answer });
  return json({ ok: true, answer, waitingPlace: (await waitingNow()).findIndex((r) => r.member_id === me.id) + 1 });
});

// An organiser sets a member's answer, cart, paid, place in the line-up (team and matchNo) or tee
// for this game, even after bookings close. Anything left out stays as it was. An empty answer removes the booking.
// Organisers can say Yes over the number of players, and put someone on the waiting list ("wait", at the end of it).
// Moving someone from the waiting list into the game is setting their answer to "yes".
route("PUT", "/games/:id/bookings/:id", async ({ me, body }, id, memberId) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const m = await memberById(+memberId);
  if (body.answer === null || body.answer === "") {
    await db().sql`DELETE FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`;
    return json({ ok: true });
  }
  const cur = (await db().sql`SELECT * FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`)[0];
  const answer = body.answer === undefined ? (cur ? cur.answer : fail(400, "Choose Yes or No first.")) : vOrgAnswer(body.answer);
  const yes = answer === "yes";
  const cart = answer !== "no" && (body.cart === undefined ? !!(cur && cur.cart) : body.cart === true);
  const paid = body.paid === undefined ? !!(cur && cur.paid) : body.paid === true;
  const tee = body.tee === undefined ? (cur ? cur.tee : "") : vGameTee(body.tee, (await teesFor(g)).ids);
  let place = cur ? { team: cur.team, matchNo: cur.match_no } : { team: "", matchNo: 0 };
  if (body.team !== undefined) place = vPlace(body.team, body.matchNo);
  if (!yes) {
    if (place.team && body.team !== undefined) fail(400, `${m.name} isn’t playing, so they can’t go in a match. Change their answer to Yes first.`);
    place = { team: "", matchNo: 0 };
  }
  const since = answer === "wait" ? new Date().toISOString() : null;
  await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, paid, team, match_no, tee, waiting_since, updated_by)
    VALUES (${g.id}, ${m.id}, ${answer}, ${cart}, ${paid}, ${place.team}, ${place.matchNo}, ${tee}, ${since}, ${me.id})
    ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart, paid = EXCLUDED.paid,
      team = EXCLUDED.team, match_no = EXCLUDED.match_no, tee = EXCLUDED.tee,
      waiting_since = CASE WHEN EXCLUDED.answer = 'wait' THEN COALESCE(bookings.waiting_since, EXCLUDED.waiting_since) ELSE NULL END,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  await clearIfNotPlaying(g.id, m.id);
  return json({ ok: true });
});
// A member who isn't playing (any answer but Yes) has no place in the line-up, no round and no results
const clearIfNotPlaying = (gameId, memberId) => db().sql`UPDATE bookings SET team = '', match_no = 0, points = NULL, round_closed_at = NULL,
  round_closed_by = NULL, card = NULL, card_points = NULL, hole_points = NULL, place_override = NULL
  WHERE game_id = ${gameId} AND member_id = ${memberId} AND answer <> 'yes'`;

// The random draw. Puts players into groups (matches) at random, perSide on each team: 2 a side is a four-ball.
// Groups are as even as possible, the bigger ones first: 10 players in four-balls are a four-ball and two three-balls.
// Players who asked for a cart are paired up and put in the same group, as partners on one team when it has room.
// players: [{ kind, id, cart }]. Returns [{ blue: [...], red: [...] }], one per group.
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function drawGroups(players, perSide) {
  const n = players.length, count = Math.ceil(n / (2 * perSide));
  const groups = [];
  for (let i = 0; i < count; i++) {
    const size = Math.floor(n / count) + (i < n % count ? 1 : 0);
    groups.push({ blue: [], red: [], room: { blue: Math.ceil(size / 2), red: Math.floor(size / 2) } });
  }
  const free = (grp, t) => grp.room[t] - grp[t].length;
  const carts = shuffle(players.filter((p) => p.cart)), rest = shuffle(players.filter((p) => !p.cart));
  if (carts.length % 2) rest.splice(randomInt(rest.length + 1), 0, carts.pop()); // an odd one out is drawn like everyone else
  const split = [];
  // Cart pairs first, spread over the groups in a random order
  const order = shuffle(groups.map((_, i) => i));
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
  need(me, "organiser");
  const g = await gameById(+id);
  const perSide = Number(body.perSide);
  if (!Number.isInteger(perSide) || perSide < 1 || perSide > 4) fail(400, "Choose 1 to 4 players on each team.");
  const members = await db().sql`SELECT member_id, cart FROM bookings WHERE game_id = ${g.id} AND answer = 'yes'`;
  const guests = await guestsOf(g.id);
  const players = [...members.map((r) => ({ kind: "m", id: r.member_id, cart: r.cart })), ...guests.map((x) => ({ kind: "g", id: x.id, cart: x.cart }))];
  if (players.length < 2) fail(400, "The draw needs at least 2 players.");
  const groups = drawGroups(players, perSide);
  if (groups.length > MAX_MATCHES) fail(400, `${players.length} players need ${groups.length} groups, and the scoring app has up to ${MAX_MATCHES} matches. Put some players in matches yourself instead.`);
  const places = [];
  groups.forEach((grp, i) => { for (const t of ["blue", "red"]) for (const p of grp[t]) places.push({ kind: p.kind, id: p.id, team: t, match_no: i + 1 }); });
  // One statement, so the draw is saved for everyone or for nobody
  await db().sql`WITH v AS (SELECT * FROM json_to_recordset(${JSON.stringify(places)}::json) AS v(kind TEXT, id INT, team TEXT, match_no INT)),
    ub AS (UPDATE bookings b SET team = v.team, match_no = v.match_no, updated_by = ${me.id}, updated_at = NOW()
      FROM v WHERE v.kind = 'm' AND b.game_id = ${g.id} AND b.member_id = v.id AND b.answer = 'yes' RETURNING 1),
    ug AS (UPDATE guests x SET team = v.team, match_no = v.match_no FROM v WHERE v.kind = 'g' AND x.game_id = ${g.id} AND x.id = v.id RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ug) AS n`;
  return json({ ok: true, players: players.length, matches: groups.length });
});

// Changes the tee-off order: everyone in match a moves to match b, and everyone in match b to match a
route("POST", "/games/:id/swap-matches", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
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

// Guests: people who aren't members, added to one game by an organiser
route("POST", "/games/:id/guests", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const name = vName(body.name), index = vIndex(body.handicapIndex), tee = vGameTee(body.tee, (await teesFor(g)).ids);
  const count = await db().sql`SELECT COUNT(*)::int AS n FROM guests WHERE game_id = ${g.id}`;
  if (count[0].n >= MAX_GUESTS) fail(400, `A game can have up to ${MAX_GUESTS} guests.`);
  const rows = await db().sql`INSERT INTO guests (game_id, name, handicap_index, tee, cart, added_by)
    VALUES (${g.id}, ${name}, ${index}, ${tee}, ${body.cart === true}, ${me.id}) RETURNING *`;
  return json({ guest: guestOut(rows[0], g) });
});

// Change a guest's details, cart, paid, or place in the line-up. Anything left out stays as it was.
route("PATCH", "/games/:id/guests/:id", async ({ me, body }, id, guestId) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const x = await guestById(g.id, +guestId);
  const name = body.name === undefined ? x.name : vName(body.name);
  const index = body.handicapIndex === undefined ? x.handicap_index : vIndex(body.handicapIndex);
  const tee = body.tee === undefined ? x.tee : vGameTee(body.tee, (await teesFor(g)).ids);
  const cart = body.cart === undefined ? x.cart : body.cart === true;
  const paid = body.paid === undefined ? x.paid : body.paid === true;
  const place = body.team === undefined ? { team: x.team, matchNo: x.match_no } : vPlace(body.team, body.matchNo);
  const rows = await db().sql`UPDATE guests SET name = ${name}, handicap_index = ${index}, tee = ${tee}, cart = ${cart}, paid = ${paid},
    team = ${place.team}, match_no = ${place.matchNo} WHERE id = ${x.id} RETURNING *`;
  return json({ guest: guestOut(rows[0], g) });
});

route("DELETE", "/games/:id/guests/:id", async ({ me }, id, guestId) => {
  need(me, "organiser");
  const g = await gameById(+id);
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
  need(me, "organiser");
  const g = await gameById(+id);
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
  for (const p of st.values()) {
    if (!p.changed) continue;
    if (p.member) await db().sql`UPDATE bookings SET points = ${p.points}, place_override = ${p.place}, updated_by = ${me.id}, updated_at = NOW() WHERE game_id = ${g.id} AND member_id = ${p.id}`;
    else await db().sql`UPDATE guests SET points = ${p.points} WHERE game_id = ${g.id} AND id = ${p.id}`;
  }
  return json({ ok: true });
});
const listOf = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);

/* ---------- Closing rounds ---------- */
// A player in a game by key: "m12" for member 12 (who said Yes), "g3" for guest 3
async function playerByKey(g, key) {
  const id = +key.slice(1);
  if (key[0] === "m") {
    const r = (await db().sql`SELECT b.*, m.name FROM bookings b JOIN members m ON m.id = b.member_id
      WHERE b.game_id = ${g.id} AND b.member_id = ${id} AND b.answer = 'yes'`)[0];
    return r ? { member: true, id, name: r.name, closed: !!r.round_closed_at } : fail(404, "That player isn’t playing in this game. Their answer may have changed: reload the page.");
  }
  const x = (await db().sql`SELECT * FROM guests WHERE game_id = ${g.id} AND id = ${id}`)[0];
  return x ? { member: false, id, name: x.name, closed: !!x.round_closed_at } : fail(404, "That guest isn’t in this game. They may have been removed.");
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

// The scoring app closes one player's round once all 18 holes have a score: { holes, points, holePoints } (their
// Stableford points, and the points on each hole for countbacks; older phones don't send holePoints).
// Players in the game and organisers can close a round (the phone scoring a match closes each player's); only
// organisers and the admin reopen it. When the round is already closed for everyone, the points become the final ones.
route("POST", "/games/:id/rounds/:key/close", async ({ me, body }, id, key) => {
  need(me);
  const g = await gameById(+id);
  canScore(g);
  if (me.role === "member" && !(await db().sql`SELECT 1 FROM bookings WHERE game_id = ${g.id} AND member_id = ${me.id} AND answer = 'yes'`).length) {
    fail(403, "Only players in this game and organisers can close a round.");
  }
  const p = await playerByKey(g, key);
  if (p.closed) fail(400, `${p.name}’s round is already closed. Only an organiser or the admin can reopen it.`);
  const card = JSON.stringify(vCard(body.holes)), points = vCardPoints(body.points), final = !!g.round_closed_at;
  const hp = vHolePoints(body.holePoints, points), holePoints = hp ? JSON.stringify(hp) : null;
  if (p.member) await db().sql`UPDATE bookings SET round_closed_at = NOW(), round_closed_by = ${me.id}, card = ${card}::jsonb, card_points = ${points},
    hole_points = ${holePoints}::jsonb, points = CASE WHEN ${final}::boolean THEN ${points}::int ELSE points END, updated_at = NOW()
    WHERE game_id = ${g.id} AND member_id = ${p.id}`;
  else await db().sql`UPDATE guests SET round_closed_at = NOW(), round_closed_by = ${me.id}, card = ${card}::jsonb, card_points = ${points},
    hole_points = ${holePoints}::jsonb, points = CASE WHEN ${final}::boolean THEN ${points}::int ELSE points END WHERE game_id = ${g.id} AND id = ${p.id}`;
  return json({ ok: true, final });
});

// An organiser reopens one player's round, so their scores can be changed and the round closed again
route("POST", "/games/:id/rounds/:key/reopen", async ({ me }, id, key) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const p = await playerByKey(g, key);
  if (!p.closed) fail(400, `${p.name}’s round isn’t closed.`);
  if (p.member) await db().sql`UPDATE bookings SET round_closed_at = NULL, round_closed_by = NULL, card = NULL, card_points = NULL, hole_points = NULL, updated_at = NOW()
    WHERE game_id = ${g.id} AND member_id = ${p.id}`;
  else await db().sql`UPDATE guests SET round_closed_at = NULL, round_closed_by = NULL, card = NULL, card_points = NULL, hole_points = NULL WHERE game_id = ${g.id} AND id = ${p.id}`;
  return json({ ok: true });
});

// An organiser closes the round for everyone: every player's round closes, and the points the phones sent become
// the final points (for anyone without final points yet), ready to check and change
route("POST", "/games/:id/close-round", async ({ me }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  canScore(g);
  if (g.round_closed_at) fail(400, "The round is already closed.");
  await db().sql`WITH ug AS (UPDATE games SET round_closed_at = NOW(), round_closed_by = ${me.id}, updated_at = NOW() WHERE id = ${g.id} RETURNING 1),
    ub AS (UPDATE bookings SET round_closed_by = CASE WHEN round_closed_at IS NULL THEN ${me.id}::int ELSE round_closed_by END,
        round_closed_at = COALESCE(round_closed_at, NOW()), points = COALESCE(points, card_points)
      WHERE game_id = ${g.id} AND answer = 'yes' RETURNING 1),
    ux AS (UPDATE guests SET round_closed_by = CASE WHEN round_closed_at IS NULL THEN ${me.id}::int ELSE round_closed_by END,
        round_closed_at = COALESCE(round_closed_at, NOW()), points = COALESCE(points, card_points)
      WHERE game_id = ${g.id} RETURNING 1)
    SELECT (SELECT COUNT(*) FROM ub) + (SELECT COUNT(*) FROM ux) AS n`;
  return json({ ok: true });
});

// An organiser reopens the round for everyone: results can't be changed until it's closed again. Players' own
// rounds stay closed (reopen them one by one), and the results entered so far stay.
route("POST", "/games/:id/reopen-round", async ({ me }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  if (!g.round_closed_at) fail(400, "The round isn’t closed.");
  await db().sql`UPDATE games SET round_closed_at = NULL, round_closed_by = NULL, updated_at = NOW() WHERE id = ${g.id}`;
  return json({ ok: true });
});

// Previous rounds for a year (?year=2026, this year if left out): games whose round an organiser has closed for
// everyone, newest first, with the winners, how many members have a position yet, and your own place
route("GET", "/rounds", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const { year, from, to } = yearRange(url, today);
  const games = await db().sql`SELECT g.id, g.name, g.major, g.tour, g.course, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, g.tee_time, g.format,
      g.price_game_cents, g.price_cart_cents, g.notes, g.status, g.max_players, g.course_id, g.round_closed_at, g.tee, g.match_play, g.final,
      (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id) AS guest_count
    FROM games g WHERE g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date
    ORDER BY g.play_date DESC, g.tee_time DESC, g.id DESC`;
  const rows = await db().sql`SELECT b.game_id, b.member_id, b.points, b.place_override, b.hole_points, m.name FROM bookings b
    JOIN members m ON m.id = b.member_id JOIN games g ON g.id = b.game_id
    WHERE b.answer = 'yes' AND g.round_closed_at IS NOT NULL AND g.status <> 'cancelled' AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date`;
  return json({
    year, today,
    rounds: games.map((g) => {
      const list = placeInGame(rows.filter((r) => r.game_id === g.id), (r) => r.place_override);
      const mine = list.find((r) => r.member_id === me.id);
      return {
        ...gameOut(g), members: list.length, guestCount: g.guest_count, given: list.filter((r) => r.placeSet).length, ...winnersOf(list),
        mine: mine ? { place: mine.place, points: mine.points } : null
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
  const members = await db().sql`SELECT id, name FROM members ORDER BY LOWER(name), id`;
  const byId = new Map(members.map((m) => [m.id, m])), byName = new Map();
  for (const m of members) { const k = plainName(m.name); byName.set(k, byName.has(k) ? null : m); } // null: two members have it
  const courses = await db().sql`SELECT id, name FROM courses`;
  const games = await db().sql`SELECT id, course, to_char(play_date, 'YYYY-MM-DD') AS play_date FROM games WHERE status <> 'cancelled'`;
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
        INSERT INTO games (name, major, course, course_id, play_date, format, status, round_closed_at, round_closed_by, created_by)
        VALUES (${e.name}, ${e.major}, ${e.course}, ${e.courseId}, ${e.date}, 'stableford', 'closed', NOW(), ${me.id}, ${me.id}) RETURNING id)
      INSERT INTO bookings (game_id, member_id, answer, place_override, round_closed_at, round_closed_by, updated_by)
      SELECT g.id, x.m, 'yes', x.p, NOW(), ${me.id}, ${me.id} FROM g, jsonb_to_recordset(${JSON.stringify(people)}::jsonb) AS x(m INTEGER, p INTEGER)`;
    added++;
    results += people.length;
  }
  return json({ events, added, results });
});

// The club champs leaderboard for a year (?year=2026, this year if left out), and the winners of every game.
// Only previous rounds count: games whose round an organiser has closed for everyone. In each, members are in the
// position an organiser gave them (until any is given, placed by Stableford points and a countback, sharing the
// higher place when still level) and earn that place's points from the year's points table, from the Major column for a Major. A member's
// best 7 games count, and their average is that total divided by 7. They qualify after playing 5 games.
// Cancelled games, golf tour games and guests don't count.
// The standings for a year from its games played before the day `before` ('YYYY-MM-DD'), or all of them when it's null
async function champsFor(year, meId, before) {
  const from = `${year}-01-01`, to = before ? addDays(before, -1) : `${year}-12-31`;
  const games = await db().sql`SELECT id, name, major, tour, format, to_char(play_date, 'YYYY-MM-DD') AS play_date, round_closed_at, final FROM games
    WHERE play_date >= ${from}::date AND play_date <= ${to}::date AND status <> 'cancelled' ORDER BY play_date, tee_time, id`;
  const rows = await db().sql`SELECT b.game_id, b.member_id, b.points, b.place_override, b.hole_points, m.name FROM bookings b
    JOIN members m ON m.id = b.member_id JOIN games g ON g.id = b.game_id
    WHERE b.answer = 'yes' AND (b.points IS NOT NULL OR b.place_override IS NOT NULL) AND g.status <> 'cancelled' AND g.round_closed_at IS NOT NULL
      AND g.play_date >= ${from}::date AND g.play_date <= ${to}::date`;
  const table = await pointsTableFor(year);
  const byMember = new Map();
  const gamesOut = games.map((g) => {
    const list = placeInGame(rows.filter((r) => r.game_id === g.id), (r) => r.place_override).filter((r) => r.place !== null);
    if (!g.tour) {
      for (const r of list) {
        const p = byMember.get(r.member_id) || { memberId: r.member_id, name: r.name, me: r.member_id === meId, scores: [], majors: 0, wins: 0, stableford: 0 };
        p.scores.push(pointsForPlace(table, g.major, r.place));
        p.stableford += r.points ?? 0;
        if (g.major) p.majors++;
        if (r.place === 1) p.wins++;
        byMember.set(r.member_id, p);
      }
    }
    return {
      id: g.id, name: g.name, major: g.major, tour: g.tour, format: g.format, playDate: g.play_date, roundClosed: !!g.round_closed_at, final: !!g.final,
      entered: list.length, ...winnersOf(list)
    };
  });
  // Best 7 games, in hundredths; the average is that total divided by 7, to two decimal places
  const all = [...byMember.values()].map(({ scores, ...p }) => {
    const best = scores.slice().sort((a, b) => b - a).slice(0, CHAMPS_BEST_OF);
    const total = best.reduce((sum, x) => sum + x, 0);
    return { ...p, games: scores.length, counted: best.length, qualified: scores.length >= CHAMPS_MIN_GAMES,
      hundredths: total, total: total / 100, average: Math.round(total / CHAMPS_BEST_OF) / 100 };
  });
  const byTotal = (a, b) => b.hundredths - a.hundredths || a.name.localeCompare(b.name);
  const qualified = placeByPoints(all.filter((p) => p.qualified), (p) => p.hundredths).sort(byTotal);
  const notYet = all.filter((p) => !p.qualified).map((p) => ({ ...p, place: null })).sort(byTotal);
  return { table, players: [...qualified, ...notYet].map(({ hundredths, ...p }) => p), games: gamesOut };
}

// The final game's handicap adjustments for a year (see migration 0015): its own table or the latest earlier year's.
// strokes is the extra strokes for rank 1, 2, 3 and so on.
async function adjustTableFor(year) {
  const rows = await db().sql`SELECT year, place, strokes FROM adjust_table
    WHERE year = (SELECT MAX(year) FROM adjust_table WHERE year <= ${+year}) ORDER BY place`;
  return { fromYear: rows.length ? rows[0].year : null, strokes: rows.map((r) => r.strokes) };
}
// The year's final game, if an organiser has marked one (not cancelled)
async function finalGameOf(year) {
  const rows = await db().sql`SELECT id, name, to_char(play_date, 'YYYY-MM-DD') AS play_date FROM games
    WHERE final AND status <> 'cancelled' AND play_date >= ${year + "-01-01"}::date AND play_date <= ${year + "-12-31"}::date
    ORDER BY play_date DESC, id DESC LIMIT 1`;
  return rows[0] ? { id: rows[0].id, name: rows[0].name, playDate: rows[0].play_date } : null;
}
// The ranks and strokes for the final game: qualified members by their place on the leaderboard from the games
// before it (players level share the rank and its strokes). A Map of member id to strokes, and the ranked list.
async function adjustmentsBefore(year, before, meId) {
  const [c, adj] = await Promise.all([champsFor(year, meId, before), adjustTableFor(year)]);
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
  const adjust = await adjustmentsBefore(year, fin ? fin.playDate : null, me.id);
  return json({
    year, today, tableFrom: c.table.fromYear, minGames: CHAMPS_MIN_GAMES, bestOf: CHAMPS_BEST_OF, final: fin,
    players: c.players.map((p) => ({ ...p, adjust: adjust.get(p.memberId) || 0 })), games: c.games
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

// Organisers set the points table for a year: places is [{ regular, major }] for place 1, 2, 3 and so on.
// That year and later years without their own table use it; earlier years keep theirs.
route("PUT", "/points-table/:id", async ({ me, body }, year) => {
  need(me, "organiser");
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
