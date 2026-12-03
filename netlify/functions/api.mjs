// AGA club API: one Netlify Function that answers every /api/* request. (AGA plays at Wainui.)
// Stage 1: members, roles, invites and signing in. Stage 2: games and bookings. Stage 3 (part 1): line-ups and guests. See docs/PLAN.md.
import { getDatabase } from "@netlify/database";
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const config = { path: "/api/*" };

const scrypt = promisify(scryptCallback);
const COOKIE = "wainui_session";
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SESSION_MS = 60 * DAY;        // staying signed in
const INVITE_MS = 14 * DAY;         // invite links
const EMAILED_LINK_MS = 30 * MINUTE; // sign-in links sent by email
const SHARED_LINK_MS = 24 * HOUR;   // sign-in links an organiser copies and sends
const MAX_FAILURES = 10;            // wrong passwords allowed in 15 minutes
const ROLES = ["admin", "organiser", "member"];
const TEES = ["65", "59", "55", "50W", "45W"];
const GAME_STATUSES = ["open", "closed", "cancelled"];
const MAX_MATCHES = 8;              // the same as the scoring app
const MAX_GUESTS = 40;              // per game
const MAX_LINK_JOINS_PER_HOUR = 30; // people joining with the club join link
const CLUB = "AGA";                 // the club's name, in emails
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
  const re = new RegExp("^" + pattern.replace(/:id/g, "(\\d{1,9})").replace(/:token/g, "([A-Za-z0-9_-]{20,100})") + "$");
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
    if (e && e.code === "23505") return json({ error: "That’s already in use by another member." }, 409);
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
function vGolfNz(v) {
  v = str(v, 20, "Golf NZ number");
  if (v && !/^[0-9]{3,20}$/.test(v)) fail(400, "A Golf NZ number is digits only.");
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
function vDate(v) {
  v = str(v, 10, "Date");
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
  if (!ok) fail(400, "Choose the date of the game.");
  // The year calendar goes from 2000 to 2100, so every game can be found there
  if (v < "2000-01-01" || v > "2100-12-31") fail(400, "Choose a date between 2000 and 2100.");
  return v;
}
function vTime(v) { v = str(v, 5, "Tee time"); if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail(400, "Enter the tee time as hours and minutes, for example 08:30."); return v; }
function vFormat(v) { v = str(v, 20, "Game format"); if (!/^[a-z_]{2,20}$/.test(v)) fail(400, "Choose a game format."); return v; }
function vMoney(v) {
  if (v === undefined || v === null || v === "") return 0;
  const s = String(v).trim().replace(/^(NZ)?\$\s*/i, "");
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(s)) fail(400, "Enter a price in dollars, for example 25 or 25.50.");
  return Math.round(parseFloat(s) * 100);
}
function vAnswer(v) { if (v !== "yes" && v !== "no") fail(400, "Choose Yes or No."); return v; }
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
  return {
    name: pick("name", "name", (v) => str(v, 80, "Game name")),
    course: pick("course", "course", (v) => str(v, 60, "Course") || "Wainui"),
    playDate: pick("playDate", "play_date", vDate),
    teeTime: pick("teeTime", "tee_time", vTime),
    format: pick("format", "format", vFormat),
    priceGame: pick("priceGame", "price_game_cents", vMoney),
    priceCart: pick("priceCart", "price_cart_cents", vMoney),
    notes: pick("notes", "notes", (v) => str(v, 1000, "Notes"))
  };
}

/* ---------- People and permissions ---------- */
function memberOut(m) {
  return {
    id: m.id, name: m.name, email: m.email, username: m.username, phone: m.phone, golfNzNumber: m.golf_nz_number,
    handicapIndex: m.handicap_index, defaultTee: m.default_tee, role: m.role, status: m.status, hasPassword: !!m.password_hash,
    joinedByLink: !!m.joined_by_link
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
const link = (c, hash) => `${c.url.origin}/club.html#${hash}`;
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
route("GET", "/status", async ({ me }) => {
  const rows = await db().sql`SELECT COUNT(*)::int AS n FROM members`;
  return json({ needsSetup: rows[0].n === 0, me: me ? memberOut(me) : null, emailEnabled: emailEnabled() });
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

route("POST", "/signin", async ({ body }) => {
  const id = await useToken(str(body.token, 100, "Link"), "signin");
  if (!id) fail(400, "That sign-in link has expired or has already been used. Ask for a new one.");
  const m = await memberById(id);
  if (m.status !== "active") fail(400, "This member hasn’t set up their account yet. Use the invite link instead.");
  return json({ me: memberOut(m) }, 200, await startSession(m.id));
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

route("POST", "/me/password", async ({ req, me, body }) => {
  need(me);
  if (me.password_hash && !(await checkPassword(body.current === undefined ? "" : body.current, me.password_hash))) fail(400, "Your current password isn’t right.");
  const hash = await hashPassword(vPassword(body.password));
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
  await checkUnique(f.email, null, 0);
  const rows = await db().sql`INSERT INTO members (name, email, phone, golf_nz_number, handicap_index, default_tee, role)
    VALUES (${f.name}, ${f.email}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.tee}, ${role}) RETURNING *`;
  return json({ member: memberOut(rows[0]), ...(await newInvite(c, rows[0], c.body.sendEmail !== false)) });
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
  await checkUnique(f.email, null, m.id);
  const rows = await db().sql`UPDATE members SET name = ${f.name}, email = ${f.email}, phone = ${f.phone}, golf_nz_number = ${f.golfNz},
    handicap_index = ${f.index}, default_tee = ${f.tee}, role = ${role}, updated_at = NOW() WHERE id = ${m.id} RETURNING *`;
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
route("POST", "/join/:token", async ({ body }, token) => {
  await checkJoinToken(token);
  const recent = await db().sql`SELECT COUNT(*)::int AS n FROM members WHERE joined_by_link AND created_at > NOW() - INTERVAL '1 hour'`;
  if (recent[0].n >= MAX_LINK_JOINS_PER_HOUR) fail(429, "A lot of people have joined in the last hour. Please try again later.");
  const f = memberFields(body, null);
  const username = vUsername(body.username);
  const password = vPassword(body.password, true);
  if ((await db().sql`SELECT 1 FROM members WHERE LOWER(email) = LOWER(${f.email})`).length)
    fail(409, "That email is already registered. If it’s yours, sign in instead, or ask an organiser for a sign-in link.");
  await checkUnique(null, username, 0);
  const hash = password ? await hashPassword(password) : null;
  const rows = await db().sql`INSERT INTO members (name, email, username, password_hash, phone, golf_nz_number, handicap_index, default_tee, role, status, joined_by_link)
    VALUES (${f.name}, ${f.email}, ${username}, ${hash}, ${f.phone}, ${f.golfNz}, ${f.index}, ${f.tee}, 'member', 'active', TRUE) RETURNING *`;
  return json({ me: memberOut(rows[0]) }, 200, await startSession(rows[0].id));
});

/* ---------- Stage 2: games ---------- */
function gameOut(g) {
  return {
    id: g.id, name: g.name, course: g.course, playDate: g.play_date, teeTime: g.tee_time, format: g.format,
    priceGameCents: g.price_game_cents, priceCartCents: g.price_cart_cents, notes: g.notes, status: g.status
  };
}
async function gameById(id) {
  const rows = await db().sql`SELECT id, name, course, to_char(play_date, 'YYYY-MM-DD') AS play_date, tee_time, format,
    price_game_cents, price_cart_cents, notes, status FROM games WHERE id = ${id}`;
  return rows[0] || fail(404, "That game doesn’t exist. It may have been deleted.");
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
    team: x.team, matchNo: x.match_no, owesCents: owesFor(g, x.cart)
  };
}

// Upcoming games and those from the last 90 days; or, with ?year=2026, every game in that year (the year calendar)
route("GET", "/games", async ({ me, url }) => {
  need(me);
  const today = nzToday();
  const year = url.searchParams.get("year");
  let from = addDays(today, -90), to = "9999-12-31";
  if (year !== null) {
    if (!/^\d{4}$/.test(year) || +year < 2000 || +year > 2100) fail(400, "Choose a year between 2000 and 2100.");
    from = `${year}-01-01`; to = `${year}-12-31`;
  }
  const rows = await db().sql`
    SELECT g.id, g.name, g.course, to_char(g.play_date, 'YYYY-MM-DD') AS play_date, g.tee_time, g.format,
      g.price_game_cents, g.price_cart_cents, g.notes, g.status,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes') AS yes_count,
      (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id) AS guest_count,
      (SELECT COUNT(*)::int FROM bookings b WHERE b.game_id = g.id AND b.answer = 'yes' AND b.cart)
        + (SELECT COUNT(*)::int FROM guests x WHERE x.game_id = g.id AND x.cart) AS cart_count,
      mine.answer AS my_answer, mine.cart AS my_cart, mine.paid AS my_paid
    FROM games g LEFT JOIN bookings mine ON mine.game_id = g.id AND mine.member_id = ${me.id}
    WHERE g.play_date >= ${from}::date AND g.play_date <= ${to}::date
    ORDER BY g.play_date, g.tee_time, g.id`;
  return json({
    today,
    games: rows.map((g) => ({
      ...gameOut(g), yesCount: g.yes_count, guestCount: g.guest_count, cartCount: g.cart_count,
      mine: g.my_answer ? { answer: g.my_answer, cart: g.my_cart, paid: g.my_paid } : null
    }))
  });
});

route("POST", "/games", async ({ me, body }) => {
  need(me, "organiser");
  const f = gameFields(body, null);
  const rows = await db().sql`INSERT INTO games (name, course, play_date, tee_time, format, price_game_cents, price_cart_cents, notes, created_by)
    VALUES (${f.name}, ${f.course}, ${f.playDate}, ${f.teeTime}, ${f.format}, ${f.priceGame}, ${f.priceCart}, ${f.notes}, ${me.id}) RETURNING id`;
  return json({ game: gameOut(await gameById(rows[0].id)) });
});

// Everyone signed in sees the game, their own booking and who's playing, with their match and team
// (names only). Organisers also see every member's answer, the guests, handicaps, tees and money.
route("GET", "/games/:id", async ({ me }, id) => {
  need(me);
  const g = await gameById(+id);
  const rows = await db().sql`SELECT m.id, m.name, m.status, m.handicap_index, m.default_tee, b.answer, b.cart, b.paid, b.team, b.match_no, b.tee
    FROM members m LEFT JOIN bookings b ON b.member_id = m.id AND b.game_id = ${g.id}
    ORDER BY LOWER(m.name), m.id`;
  const guests = await guestsOf(g.id);
  const owes = (r) => (r.answer === "yes" ? owesFor(g, r.cart) : 0);
  const mine = rows.find((r) => r.id === me.id);
  const yes = rows.filter((r) => r.answer === "yes");
  const out = {
    today: nzToday(),
    game: gameOut(g),
    mine: mine && mine.answer
      ? { answer: mine.answer, cart: mine.cart, paid: mine.paid, owesCents: owes(mine), team: mine.team, matchNo: mine.match_no }
      : null,
    going: [
      ...yes.map((r) => ({ name: r.name, cart: r.cart, guest: false, team: r.team, matchNo: r.match_no })),
      ...guests.map((x) => ({ name: x.name, cart: x.cart, guest: true, team: x.team, matchNo: x.match_no }))
    ]
  };
  if (me.role !== "member") {
    out.bookings = rows.map((r) => ({
      memberId: r.id, name: r.name, memberStatus: r.status, answer: r.answer || null, cart: !!r.cart, paid: !!r.paid, owesCents: owes(r),
      team: r.team || "", matchNo: r.match_no || 0, tee: r.tee || "", handicapIndex: r.handicap_index, defaultTee: r.default_tee
    }));
    out.guests = guests.map((x) => guestOut(x, g));
    const playing = [...yes, ...guests];
    out.totals = {
      yes: yes.length, guests: guests.length, no: rows.filter((r) => r.answer === "no").length, noAnswer: rows.filter((r) => !r.answer).length,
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
  const rows = await db().sql`SELECT m.id, m.name, m.handicap_index, m.default_tee, b.team, b.match_no, b.tee
    FROM bookings b JOIN members m ON m.id = b.member_id
    WHERE b.game_id = ${g.id} AND b.answer = 'yes' ORDER BY LOWER(m.name), m.id`;
  if (me.role === "member" && !rows.some((r) => r.id === me.id)) fail(403, "The line-up is for the players in this game. Say you’re playing first.");
  const guests = await guestsOf(g.id);
  return json({
    game: gameOut(g),
    players: [
      ...rows.map((r) => ({ key: "m" + r.id, name: r.name, handicapIndex: r.handicap_index, tee: r.tee || r.default_tee, team: r.team, matchNo: r.match_no, guest: false, me: r.id === me.id })),
      ...guests.map((x) => ({ key: "g" + x.id, name: x.name, handicapIndex: x.handicap_index, tee: x.tee, team: x.team, matchNo: x.match_no, guest: true, me: false }))
    ]
  });
});

route("PATCH", "/games/:id", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const f = gameFields(body, g);
  let status = g.status;
  if (body.status !== undefined) {
    if (!GAME_STATUSES.includes(body.status)) fail(400, "Choose open, closed or cancelled.");
    status = body.status;
  }
  await db().sql`UPDATE games SET name = ${f.name}, course = ${f.course}, play_date = ${f.playDate}, tee_time = ${f.teeTime}, format = ${f.format},
    price_game_cents = ${f.priceGame}, price_cart_cents = ${f.priceCart}, notes = ${f.notes}, status = ${status}, updated_at = NOW()
    WHERE id = ${g.id}`;
  return json({ game: gameOut(await gameById(g.id)) });
});

route("DELETE", "/games/:id", async ({ me }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  await db().sql`DELETE FROM games WHERE id = ${g.id}`;
  return json({ ok: true });
});

// A member answers for themselves while bookings are open. Paid stays as the organiser set it.
// Saying No takes them out of the line-up; changing a Yes (for example adding a cart) keeps their place.
route("PUT", "/games/:id/booking", async ({ me, body }, id) => {
  need(me);
  const g = await gameById(+id);
  if (g.status === "cancelled") fail(400, "This game has been cancelled.");
  if (g.status !== "open") fail(400, "Bookings for this game are closed. Ask an organiser if you need to change yours.");
  if (g.play_date < nzToday()) fail(400, "This game has already been played.");
  const answer = vAnswer(body.answer);
  await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, updated_by)
    VALUES (${g.id}, ${me.id}, ${answer}, ${answer === "yes" && body.cart === true}, ${me.id})
    ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart,
      team = CASE WHEN EXCLUDED.answer = 'yes' THEN bookings.team ELSE '' END,
      match_no = CASE WHEN EXCLUDED.answer = 'yes' THEN bookings.match_no ELSE 0 END,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  return json({ ok: true });
});

// An organiser sets a member's answer, cart, paid, place in the line-up (team and matchNo) or tee
// for this game, even after bookings close. Anything left out stays as it was. An empty answer removes the booking.
route("PUT", "/games/:id/bookings/:id", async ({ me, body }, id, memberId) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const m = await memberById(+memberId);
  if (body.answer === null || body.answer === "") {
    await db().sql`DELETE FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`;
    return json({ ok: true });
  }
  const cur = (await db().sql`SELECT * FROM bookings WHERE game_id = ${g.id} AND member_id = ${m.id}`)[0];
  const answer = body.answer === undefined ? (cur ? cur.answer : fail(400, "Choose Yes or No first.")) : vAnswer(body.answer);
  const yes = answer === "yes";
  const cart = yes && (body.cart === undefined ? !!(cur && cur.cart) : body.cart === true);
  const paid = body.paid === undefined ? !!(cur && cur.paid) : body.paid === true;
  const tee = body.tee === undefined ? (cur ? cur.tee : "") : vTee(body.tee);
  let place = cur ? { team: cur.team, matchNo: cur.match_no } : { team: "", matchNo: 0 };
  if (body.team !== undefined) place = vPlace(body.team, body.matchNo);
  if (!yes) {
    if (place.team && body.team !== undefined) fail(400, `${m.name} isn’t playing, so they can’t go in a match. Change their answer to Yes first.`);
    place = { team: "", matchNo: 0 };
  }
  await db().sql`INSERT INTO bookings (game_id, member_id, answer, cart, paid, team, match_no, tee, updated_by)
    VALUES (${g.id}, ${m.id}, ${answer}, ${cart}, ${paid}, ${place.team}, ${place.matchNo}, ${tee}, ${me.id})
    ON CONFLICT (game_id, member_id) DO UPDATE SET answer = EXCLUDED.answer, cart = EXCLUDED.cart, paid = EXCLUDED.paid,
      team = EXCLUDED.team, match_no = EXCLUDED.match_no, tee = EXCLUDED.tee, updated_by = EXCLUDED.updated_by, updated_at = NOW()`;
  return json({ ok: true });
});

// Guests: people who aren't members, added to one game by an organiser
route("POST", "/games/:id/guests", async ({ me, body }, id) => {
  need(me, "organiser");
  const g = await gameById(+id);
  const name = vName(body.name), index = vIndex(body.handicapIndex), tee = vTee(body.tee);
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
  const tee = body.tee === undefined ? x.tee : vTee(body.tee);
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

// Emails every member who has set up their account, with a link to book
route("POST", "/games/:id/email", async (c, id) => {
  need(c.me, "organiser");
  if (!emailEnabled()) fail(400, "Email isn’t set up yet. Share the WhatsApp link instead.");
  const g = await gameById(+id);
  const members = await db().sql`SELECT name, email FROM members WHERE status = 'active'`;
  const prices = [g.price_game_cents ? `${dollars(g.price_game_cents)} a game` : "", g.price_cart_cents ? `${dollars(g.price_cart_cents)} for a cart` : ""].filter(Boolean).join(", ");
  const url = link(c, "game=" + g.id);
  await sendEmails(members.map((m) => ({
    to: m.email, subject: `${CLUB} golf: ${g.name ? g.name + ", " : ""}${describeGame(g)}`,
    ...emailContent(`Kia ora ${m.name},`, [
      (g.name ? `${g.name} is on ${describeGame(g)}.` : `There’s a game on ${describeGame(g)}.`) + (prices ? ` It’s ${prices}.` : ""),
      ...(g.notes ? [g.notes] : []),
      "Let us know whether you’re playing, and whether you want a cart."
    ], url, "Book your place")
  })));
  return json({ sent: members.length });
});
