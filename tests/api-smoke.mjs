// End-to-end check of the club API (netlify/functions/api.mjs) against a local "netlify dev"
// with an empty database. It plays the admin, an organiser, a member and a stranger.
//
//   1. Start the local server:          netlify dev
//   2. In another terminal, empty the local database and recreate the tables:
//        netlify database reset
//        netlify database migrations apply
//   3. Run:                              npm run test:api
// To check the admin recovery key too, put ADMIN_RECOVERY_KEY (16 characters or more) in a .env file for
// "netlify dev", and give the test the same value: ADMIN_RECOVERY_KEY=... npm run test:api
import assert from "node:assert/strict";

const BASE = process.env.API_BASE || "http://localhost:8888";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error("This test only runs against a local server, because it creates and deletes members.");
  process.exit(1);
}

let passed = 0, failed = 0, last = null;
async function step(name, fn) {
  try { await fn(); passed++; console.log("  ok    " + name); }
  catch (e) { failed++; console.log("  FAIL  " + name + "\n        " + String(e.message).split("\n").join("\n        ")); }
}
// "Not allowed" and "not found" come back as HTTP 400 with a code (see the note in api.mjs), so
// expect(r, FORBIDDEN) and expect(r, NOT_FOUND) check both. Anything else is a plain status number.
const FORBIDDEN = "forbidden", NOT_FOUND = "not_found";
function expect(r, status) {
  const want = typeof status === "string" ? 400 : status;
  assert.equal(r.status, want, `expected HTTP ${want}, got ${r.status}: ${JSON.stringify(r.data)}`);
  if (typeof status === "string") assert.equal(r.data && r.data.code, status, `expected code ${status}: ${JSON.stringify(r.data)}`);
  return r.data;
}
const tokenOf = (link, key) => link.split("#" + key + "=")[1];
const nzDate = (days) => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date());
  return new Date(Date.parse(today + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
};

// A person using the app, with their own session cookie
class Person {
  constructor() { this.cookie = ""; }
  async call(method, path, body, headers = {}) {
    const h = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (method !== "GET" && !("content-type" in h)) h["content-type"] = "application/json";
    const res = await fetch(BASE + "/api" + path, {
      method, headers: h, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body || {})
    });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const m = c.match(/^wainui_session=([^;]*)/);
      if (m) this.cookie = m[1] ? "wainui_session=" + m[1] : "";
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    last = { status: res.status, data, setCookie };
    return last;
  }
  get(p) { return this.call("GET", p); }
  post(p, b) { return this.call("POST", p, b); }
  put(p, b) { return this.call("PUT", p, b); }
  patch(p, b) { return this.call("PATCH", p, b); }
  del(p) { return this.call("DELETE", p); }
}

const admin = new Person(), org = new Person(), mem = new Person(), stranger = new Person();
// Deleting an event at the end of a step: a closed round is made active again first (nothing changes while it's closed)
const delGame = async (gid) => { await org.post(`/games/${gid}/reopen-round`); return org.del("/games/" + gid); };
const start = await stranger.get("/status");
if (start.status !== 200 || !start.data.needsSetup) {
  console.error(start.status === 200
    ? "The local database already has members. Run: netlify database reset, then netlify database migrations apply."
    : `The server didn't answer properly (HTTP ${start.status}). Is "netlify dev" running?`);
  process.exit(1);
}
let adminId, orgId, memId, orgInvite, memInvite, gameId, pastGameId, guestId;

console.log("\nFirst admin");
await step("Setup refuses a short password", async () => {
  expect(await stranger.post("/setup", { name: "Fran", email: "fran@example.com", username: "fran", password: "short" }), 400);
});
await step("Setup creates the admin without a password, and signs them in", async () => {
  const d = expect(await admin.post("/setup", { name: "Fran", email: "Fran@Example.com", username: "fran", password: "" }), 200);
  assert.equal(d.me.role, "admin"); assert.equal(d.me.email, "fran@example.com"); assert.equal(d.me.hasPassword, false);
  assert.ok(admin.cookie, "no session cookie");
  adminId = d.me.id;
});
await step("The session cookie is HttpOnly, Secure and SameSite=Lax, for 60 days", async () => {
  const c = last.setCookie.find((x) => x.startsWith("wainui_session="));
  for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=5184000"]) assert.ok(c.includes(part), `cookie is missing ${part}: ${c}`);
});
await step("Setup can't be run a second time", async () => {
  expect(await stranger.post("/setup", { name: "Eve", email: "eve@example.com", username: "eve", password: "password123" }), 409);
});
await step("Without a password, there's no way to sign in with a password", async () => {
  expect(await stranger.post("/login", { login: "fran", password: "" }), 400);
  expect(await stranger.post("/login", { login: "fran", password: "anything at all" }), 401);
});
await step("A fresh session isn't sent a new cookie on every visit", async () => {
  await admin.get("/status");
  assert.ok(!last.setCookie.some((c) => c.startsWith("wainui_session=")), "cookie re-sent for a new session");
});
await step("The admin adds a password later", async () => {
  expect(await admin.post("/me/password", { password: "correct horse" }), 200);
  expect(await new Person().post("/login", { login: "fran", password: "correct horse" }), 200);
});
await step("Status shows who is signed in, without the password", async () => {
  const d = expect(await admin.get("/status"), 200);
  assert.equal(d.needsSetup, false); assert.equal(d.me.name, "Fran"); assert.equal(d.me.hasPassword, true);
  assert.ok(!JSON.stringify(d).includes("scrypt"), "password hash was sent");
});

console.log("\nAdding and inviting members");
await step("The admin adds an organiser and gets an invite link", async () => {
  const d = expect(await admin.post("/members", { name: "Olivia", email: "olivia@example.com", role: "organiser", phone: "021 555 0101" }), 200);
  assert.equal(d.member.role, "organiser"); assert.equal(d.member.status, "invited"); assert.equal(d.emailed, false);
  assert.match(d.link, /^http:\/\/(localhost|127\.0\.0\.1):\d+\/app\.html#invite=[A-Za-z0-9_-]{43}$/);
  orgId = d.member.id; orgInvite = tokenOf(d.link, "invite");
});
await step("The admin adds a member, with their suburb, company and title", async () => {
  const d = expect(await admin.post("/members", { name: "Mike", email: "mike@example.com", handicapIndex: "18.2", suburb: " Kumeu ", company: "Fairway Ltd", title: "Director" }), 200);
  memId = d.member.id; memInvite = tokenOf(d.link, "invite");
  assert.deepEqual([d.member.suburb, d.member.company, d.member.title], ["Kumeu", "Fairway Ltd", "Director"]);
  assert.equal(d.member.defaultTee, undefined, "no usual tee any more");
});
await step("The same email can't be used twice, whatever the capitals", async () => {
  expect(await admin.post("/members", { name: "Mike 2", email: "MIKE@example.com" }), 409);
});
await step("A Handicap Index of 55 is refused", async () => { expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", handicapIndex: "55" }), 400); });
await step("A suburb, company or title that's too long is refused", async () => {
  expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", suburb: "x".repeat(61) }), 400);
  expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", company: "x".repeat(81) }), 400);
  expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", title: "x".repeat(81) }), 400);
});
await step("Someone signed out can't see the members list", async () => { expect(await stranger.get("/members"), 401); });
await step("An invite link shows the member their details", async () => {
  const d = expect(await stranger.get("/invite/" + memInvite), 200);
  assert.equal(d.member.name, "Mike"); assert.equal(d.member.handicapIndex, "18.2");
});
await step("A made-up invite link is refused", async () => { expect(await stranger.get("/invite/" + "x".repeat(43)), NOT_FOUND); });
await step("The member sets up their account with a password", async () => {
  const d = expect(await mem.post("/invite/" + memInvite, { username: "mike", password: "mikepass1" }), 200);
  assert.equal(d.me.status, "active"); assert.equal(d.me.username, "mike"); assert.ok(mem.cookie);
});
await step("An invite link only works once", async () => { expect(await stranger.get("/invite/" + memInvite), NOT_FOUND); });
await step("Usernames must be different (ignoring capitals), and a refusal doesn't use up the link", async () => {
  expect(await org.post("/invite/" + orgInvite, { username: "MIKE" }), 409);
  expect(await stranger.get("/invite/" + orgInvite), 200);
});
await step("The organiser sets up their account without a password", async () => {
  const d = expect(await org.post("/invite/" + orgInvite, { username: "olivia" }), 200);
  assert.equal(d.me.hasPassword, false); assert.equal(d.me.role, "organiser");
});

console.log("\nWho can do what");
await step("A member can't see the members list", async () => { expect(await mem.get("/members"), FORBIDDEN); });
await step("A member can't create a game", async () => { expect(await mem.post("/games", { playDate: nzDate(7), format: "two_stc" }), FORBIDDEN); });
await step("An organiser can't add another organiser", async () => { expect(await org.post("/members", { name: "Ollie", email: "ollie@example.com", role: "organiser" }), FORBIDDEN); });
await step("An organiser can't change the admin’s details", async () => { expect(await org.patch("/members/" + adminId, { phone: "020 000 0000" }), FORBIDDEN); });
await step("An organiser can't make a sign-in link for the admin", async () => { expect(await org.post(`/members/${adminId}/signin-link`), FORBIDDEN); });
await step("An organiser can edit a member", async () => {
  const d = expect(await org.patch("/members/" + memId, { phone: "022 123 4567" }), 200);
  assert.equal(d.member.phone, "022 123 4567"); assert.equal(d.member.handicapIndex, "18.2", "fields left out should stay the same");
});
await step("An organiser can't change roles", async () => { expect(await org.patch("/members/" + memId, { role: "organiser" }), FORBIDDEN); });
await step("The only admin can't stop being admin", async () => { expect(await admin.patch("/members/" + adminId, { role: "member" }), 400); });
await step("An organiser can't remove members", async () => { expect(await org.del("/members/" + memId), FORBIDDEN); });
const mem2 = new Person();
await step("An organiser makes a sign-in link, and it signs the member in on another phone", async () => {
  const d = expect(await org.post(`/members/${memId}/signin-link`), 200);
  const token = tokenOf(d.link, "link");
  const s = expect(await mem2.post("/signin", { token }), 200);
  assert.equal(s.me.name, "Mike");
  expect(await stranger.post("/signin", { token }), 400);
});

console.log("\nThe club join link");
let joinToken, ninaId;
await step("A member can't see or make the join link", async () => {
  expect(await mem.get("/join-link"), FORBIDDEN);
  expect(await mem.post("/join-link"), FORBIDDEN);
});
await step("There's no join link until an organiser makes one, and then they can copy the same link again", async () => {
  assert.equal(expect(await org.get("/join-link"), 200).link, null);
  const d = expect(await org.post("/join-link"), 200);
  assert.match(d.link, /^http:\/\/(localhost|127\.0\.0\.1):\d+\/app\.html#join=[A-Za-z0-9_-]{32}$/);
  joinToken = tokenOf(d.link, "join");
  assert.equal(expect(await org.get("/join-link"), 200).link, d.link);
});
await step("Someone new opens the link, enters their details without a password, and is signed in as a member", async () => {
  expect(await stranger.get("/join/" + joinToken), 200);
  const nina = new Person();
  const d = expect(await nina.post("/join/" + joinToken, { name: "Nina", email: "Nina@Example.com", phone: "021 777 0000", golfNzNumber: "1234567",
    handicapIndex: "22.1", suburb: "Huapai", username: "nina", password: "" }), 200);
  assert.equal(d.me.role, "member"); assert.equal(d.me.status, "active"); assert.equal(d.me.email, "nina@example.com");
  assert.equal(d.me.hasPassword, false); assert.equal(d.me.joinedByLink, true); assert.ok(nina.cookie, "not signed in");
  assert.equal(expect(await nina.get("/status"), 200).me.name, "Nina");
  ninaId = d.me.id;
  const m = expect(await org.get("/members"), 200).members.find((x) => x.id === ninaId);
  assert.equal(m.handicapIndex, "22.1"); assert.equal(m.suburb, "Huapai"); assert.equal(m.company, ""); assert.equal(m.joinedByLink, true);
});
await step("Joining checks the details, and an email or username already in use is refused", async () => {
  const p = new Person();
  expect(await p.post("/join/" + joinToken, { name: "Mike again", email: "MIKE@example.com", username: "mike2" }), 409);
  expect(await p.post("/join/" + joinToken, { name: "Zed", email: "zed@example.com", username: "NINA" }), 409);
  expect(await p.post("/join/" + joinToken, { name: "Zed", email: "zed@example.com", username: "zed", handicapIndex: "60" }), 400);
  expect(await p.post("/join/" + joinToken, { name: "Zed", email: "zed@example.com" }), 400);
  expect(await p.post("/join/" + joinToken, { name: "Zed", email: "zed@example.com", username: "zed", password: "short" }), 400);
  assert.equal(p.cookie, "", "a refused join shouldn't sign anyone in");
});
await step("A made-up join link is refused", async () => {
  expect(await stranger.get("/join/" + "y".repeat(32)), NOT_FOUND);
  expect(await new Person().post("/join/" + "y".repeat(32), { name: "Zed", email: "zed@example.com", username: "zed" }), NOT_FOUND);
});
await step("Making a new join link stops the old one working", async () => {
  const fresh = tokenOf(expect(await org.post("/join-link"), 200).link, "join");
  expect(await stranger.get("/join/" + joinToken), NOT_FOUND);
  expect(await stranger.get("/join/" + fresh), 200);
  joinToken = fresh;
});
await step("Turning the join link off stops it working; people who joined stay members", async () => {
  expect(await org.del("/join-link"), 200);
  assert.equal(expect(await org.get("/join-link"), 200).link, null);
  expect(await stranger.get("/join/" + joinToken), NOT_FOUND);
  assert.ok(expect(await org.get("/members"), 200).members.some((x) => x.id === ninaId));
});
await step("The admin can remove someone who joined with the link", async () => {
  expect(await admin.del("/members/" + ninaId), 200);
});

console.log("\nAdding members from a spreadsheet");
const sheet = [
  { row: 2, name: "Pita Ngata", email: "Pita@Example.com", phone: "+64 21 555 0202", golfNzNumber: "123-4567", suburb: "Waimauku", company: "Ngata Builders", title: "Owner" },
  { row: 3, name: "Mike Again", email: "MIKE@example.com" },                    // already a member
  { row: 4, name: "olivia", email: "olivia2@example.com" },                      // the organiser's name, another email
  { row: 5, name: "Rua", email: "not an email" },
  { row: 6, name: "Pita Twin", email: "pita@example.com" },                      // the same email as row 2
  { row: 7, name: "Sione", email: "sione@example.com", golfNzNumber: "92A-1" },
  { row: 8, name: "", email: "noname@example.com" }
];
let pitaId, olivia2Id;
await step("A member can't add members from a spreadsheet", async () => { expect(await mem.post("/members/import", { members: sheet }), FORBIDDEN); });
await step("Checking a spreadsheet says who's new, who's already a member and what to fix, and adds nobody", async () => {
  const before = expect(await org.get("/members"), 200).members.length;
  const d = expect(await org.post("/members/import", { members: sheet }), 200);
  assert.deepEqual(d.rows.map((r) => [r.row, r.status]), [[2, "ready"], [3, "member"], [4, "name"], [5, "problem"], [6, "problem"], [7, "problem"], [8, "problem"]]);
  assert.match(d.rows[1].why, /Already a member, as Mike/); assert.match(d.rows[2].why, /Olivia is already a member/);
  assert.match(d.rows[3].why, /email/); assert.match(d.rows[4].why, /row 2/); assert.match(d.rows[5].why, /Golf NZ/); assert.match(d.rows[6].why, /name/);
  assert.equal(d.added, undefined);
  assert.equal(expect(await org.get("/members"), 200).members.length, before);
});
await step("An empty spreadsheet, or one of more than 300 members, is refused", async () => {
  expect(await org.post("/members/import", { members: [] }), 400);
  expect(await org.post("/members/import", { members: Array.from({ length: 301 }, (_, i) => ({ name: "P" + i, email: `p${i}@example.com` })) }), 400);
});
await step("A spreadsheet of 300 members with every column filled in can be checked in one go", async () => {
  const full = Array.from({ length: 300 }, (_, i) => ({ row: i + 2, name: "Sheet Member Number " + i, email: `sheet.member.number.${i}@example.com`,
    phone: "021 555 0123", golfNzNumber: "123-4567", handicapIndex: "12.4", suburb: "Grey Lynn, Auckland", company: "A Company Limited", title: "Operations Manager" }));
  assert.ok(JSON.stringify({ members: full }).length > 60000, "the request is large");
  const d = expect(await org.post("/members/import", { members: full }), 200);
  assert.equal(d.rows.filter((r) => r.status === "ready").length, 300);
});
await step("Adding puts the new ones (and a same-name one, when it's sent) on the list as invited members", async () => {
  const d = expect(await org.post("/members/import", { members: sheet.slice(0, 3), add: true }), 200);
  assert.equal(d.added, 2);
  const all = expect(await org.get("/members"), 200).members;
  const pita = all.find((m) => m.email === "pita@example.com");
  assert.equal(pita.status, "invited"); assert.equal(pita.role, "member"); assert.equal(pita.name, "Pita Ngata");
  assert.equal(pita.golfNzNumber, "123-4567"); assert.equal(pita.phone, "+64 21 555 0202");
  assert.deepEqual([pita.suburb, pita.company, pita.title], ["Waimauku", "Ngata Builders", "Owner"]);
  pitaId = pita.id; olivia2Id = all.find((m) => m.email === "olivia2@example.com").id;
  assert.equal(expect(await org.post("/members/import", { members: sheet.slice(0, 1) }), 200).rows[0].status, "member");
  expect(await org.post("/members/import", { members: sheet.slice(0, 1), add: true }), 400); // nobody new
});
await step("Someone added from a spreadsheet joins with the club link and the same email, and takes over their entry", async () => {
  const invite = tokenOf(expect(await org.post(`/members/${pitaId}/invite`, { sendEmail: false }), 200).link, "invite");
  const token = tokenOf(expect(await org.post("/join-link"), 200).link, "join");
  const p = new Person();
  const d = expect(await p.post("/join/" + token, { name: "Pita Ngata", email: "PITA@example.com", username: "pita", handicapIndex: "14.2" }), 200);
  assert.equal(d.me.id, pitaId); assert.equal(d.me.status, "active"); assert.equal(d.me.username, "pita"); assert.equal(d.me.joinedByLink, true);
  assert.equal(d.me.phone, "+64 21 555 0202", "what they left empty should keep what the organiser entered"); assert.equal(d.me.handicapIndex, "14.2");
  assert.equal(expect(await p.get("/status"), 200).me.name, "Pita Ngata");
  expect(await stranger.get("/invite/" + invite), NOT_FOUND); // their invite link is no longer needed
  expect(await new Person().post("/join/" + token, { name: "Pita Ngata", email: "pita@example.com", username: "pita2" }), 409); // only once
  const otto = expect(await admin.post("/members", { name: "Otto", email: "otto@example.com", role: "organiser" }), 200).member;
  expect(await new Person().post("/join/" + token, { name: "Otto", email: "otto@example.com", username: "otto" }), 409); // not an organiser's entry
  expect(await org.del("/join-link"), 200);
  for (const id of [pitaId, olivia2Id, otto.id]) expect(await admin.del("/members/" + id), 200);
});
await step("A Golf NZ number can have a - as on the card, but no letters", async () => {
  assert.equal(expect(await org.patch("/members/" + memId, { golfNzNumber: "123-4567" }), 200).member.golfNzNumber, "123-4567");
  expect(await org.patch("/members/" + memId, { golfNzNumber: "92A-1" }), 400);
  expect(await org.patch("/members/" + memId, { golfNzNumber: "" }), 200);
  // The Golf NZ ID from the Handicaps screen's Golf NZ bookmark: digits only, kept when other details change
  assert.equal(expect(await org.patch("/members/" + memId, { golfNzId: "1234567" }), 200).member.golfNzId, "1234567");
  expect(await org.patch("/members/" + memId, { golfNzId: "19x" }), 400);
  assert.equal(expect(await org.patch("/members/" + memId, { phone: "022 123 4567" }), 200).member.golfNzId, "1234567");
  assert.equal(expect(await org.patch("/members/" + memId, { golfNzId: "" }), 200).member.golfNzId, "");
});

console.log("\nSigning in and out");
await step("A wrong password is refused", async () => { expect(await stranger.post("/login", { login: "mike", password: "nope-nope" }), 401); });
await step("Signing in works with the username", async () => { expect(await new Person().post("/login", { login: "mike", password: "mikepass1" }), 200); });
await step("Signing in works with the email, in capitals", async () => { expect(await new Person().post("/login", { login: "MIKE@EXAMPLE.COM", password: "mikepass1" }), 200); });
await step("After 10 wrong passwords, sign-in waits 15 minutes", async () => {
  for (let i = 0; i < 10; i++) expect(await stranger.post("/login", { login: "guess-me", password: "wrong-" + i }), 401);
  expect(await stranger.post("/login", { login: "guess-me", password: "anything" }), 429);
});
await step("Signing out ends that session on the server", async () => {
  const p = new Person();
  expect(await p.post("/login", { login: "fran", password: "correct horse" }), 200);
  const old = p.cookie;
  expect(await p.post("/logout"), 200);
  assert.equal(p.cookie, "", "cookie not cleared");
  p.cookie = old;
  assert.equal(expect(await p.get("/status"), 200).me, null);
});
await step("Without a sign-in link email set up, asking for one says so", async () => { expect(await stranger.post("/signin-link", { login: "mike" }), 400); });

console.log("\nProtection against other websites");
await step("Changes sent as a form, not JSON, are refused", async () => {
  expect(await admin.call("POST", "/members", "name=Evil&email=evil@example.com", { "content-type": "application/x-www-form-urlencoded" }), 415);
});
await step("Changes from another website are refused", async () => {
  expect(await admin.call("POST", "/games", { playDate: nzDate(7), format: "two_stc" }, { origin: "https://evil.example" }), FORBIDDEN);
});

console.log("\nGames and bookings");
await step("An organiser creates a game", async () => {
  const d = expect(await org.post("/games", { playDate: nzDate(7), teeTime: "08:30", format: "two_stc", priceGame: "25", priceCart: "$30.50", notes: "Shotgun start" }), 200);
  assert.equal(d.game.priceGameCents, 2500); assert.equal(d.game.priceCartCents, 3050); assert.equal(d.game.status, "open"); assert.equal(d.game.course, "Wainui");
  gameId = d.game.id;
});
await step("A date that doesn't exist is refused", async () => { expect(await org.post("/games", { playDate: "2026-02-30", format: "two_stc" }), 400); });
await step("A member sees the game, not yet answered", async () => {
  const d = expect(await mem.get("/games"), 200);
  const g = d.games.find((x) => x.id === gameId);
  assert.ok(g); assert.equal(g.mine, null); assert.equal(g.yesCount, 0);
});
await step("A member books with a cart and owes the game plus the cart", async () => {
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
  const d = expect(await mem.get("/games/" + gameId), 200);
  assert.deepEqual(d.mine, { answer: "yes", cart: true, paid: false, owesCents: 5550, team: "", matchNo: 0, waitingPlace: null, roundClosed: false, sentPoints: null });
  assert.deepEqual(d.going, [{ key: "m" + memId, name: "Mike", cart: true, guest: false, team: "", matchNo: 0, groupPos: null, knockout: "", me: true }]);
  assert.equal(d.bookings, undefined, "members shouldn't see the booking table");
});
await step("Saying No drops the cart", async () => {
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "no", cart: true }), 200);
  const d = expect(await mem.get("/games/" + gameId), 200);
  assert.deepEqual(d.mine, { answer: "no", cart: false, paid: false, owesCents: 0, team: "", matchNo: 0, waitingPlace: null, roundClosed: false, sentPoints: null });
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
});
await step("The organiser sees every member’s answer and the money", async () => {
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.equal(d.bookings.length, 3);
  assert.deepEqual(d.totals, { yes: 1, guests: 0, waiting: 0, no: 0, noAnswer: 2, carts: 1, owedCents: 5550, paidCents: 0 });
});
await step("The organiser books the admin in and marks Mike paid", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${adminId}`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { paid: true }), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.deepEqual(d.totals, { yes: 2, guests: 0, waiting: 0, no: 0, noAnswer: 1, carts: 1, owedCents: 8050, paidCents: 5550 });
});
await step("A member changing their own answer keeps it marked paid", async () => {
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
  assert.equal(expect(await mem.get("/games/" + gameId), 200).mine.paid, true);
});
console.log("\nLine-up and guests");
await step("An organiser adds a guest with a cart, who owes the game plus the cart", async () => {
  const d = expect(await org.post(`/games/${gameId}/guests`, { name: "Gus Guest", handicapIndex: "+0.4", tee: "65", cart: true }), 200);
  assert.equal(d.guest.owesCents, 5550); assert.equal(d.guest.team, ""); assert.equal(d.guest.matchNo, 0);
  guestId = d.guest.id;
  const t = expect(await org.get("/games/" + gameId), 200).totals;
  assert.deepEqual(t, { yes: 2, guests: 1, waiting: 0, no: 0, noAnswer: 1, carts: 2, owedCents: 13600, paidCents: 5550 });
  const g = expect(await mem.get("/games"), 200).games.find((x) => x.id === gameId);
  assert.equal(g.yesCount, 2); assert.equal(g.guestCount, 1); assert.equal(g.cartCount, 2);
});
await step("A guest’s handicap and tee are checked", async () => {
  expect(await org.post(`/games/${gameId}/guests`, { name: "Bad", handicapIndex: "60" }), 400);
  expect(await org.post(`/games/${gameId}/guests`, { name: "Bad", tee: "99" }), 400);
  expect(await org.post(`/games/${gameId}/guests`, { name: "" }), 400);
});
await step("A member can't add a guest", async () => { expect(await mem.post(`/games/${gameId}/guests`, { name: "Sneaky" }), FORBIDDEN); });
await step("The organiser places players in matches and teams, and members see where everyone is", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "blue", matchNo: 1 }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${adminId}`, { team: "blue", matchNo: 1, tee: "55" }), 200);
  expect(await org.patch(`/games/${gameId}/guests/${guestId}`, { team: "red", matchNo: 1 }), 200);
  const d = expect(await mem.get("/games/" + gameId), 200);
  assert.equal(d.mine.team, "blue"); assert.equal(d.mine.matchNo, 1); assert.equal(d.mine.paid, true, "placing someone kept paid");
  assert.deepEqual(d.going.find((p) => p.guest), { key: "g" + guestId, name: "Gus Guest", cart: true, guest: true, team: "red", matchNo: 1, groupPos: 1, knockout: "", me: false });
  assert.ok(!JSON.stringify(d.going).includes("0.4"), "members' game page shouldn't show handicaps");
});
await step("A place must be Blue or Red in a match from 1 to 18", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "green", matchNo: 1 }), 400);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "red", matchNo: 19 }), 400);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "red" }), 400);
  expect(await org.patch(`/games/${gameId}/guests/${guestId}`, { team: "red", matchNo: 0 }), 400);
});
await step("Someone who isn't playing can't be put in a match", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${orgId}`, { answer: "no" }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${orgId}`, { team: "red", matchNo: 2 }), 400);
  expect(await org.put(`/games/${gameId}/bookings/${orgId}`, { answer: null }), 200);
});
await step("A playing member gets the line-up with handicaps and tees, for the scoring app", async () => {
  const d = expect(await mem.get(`/games/${gameId}/lineup`), 200);
  assert.equal(d.game.format, "two_stc"); assert.equal(d.players.length, 3);
  assert.equal(d.course.name, "Wainui", "a new game is at Wainui, with its card"); assert.equal(d.course.si.length, 18);
  assert.deepEqual(d.players.find((p) => p.name === "Mike"), { key: "m" + memId, name: "Mike", handicapIndex: "18.2", tee: "59", team: "blue", matchNo: 1, groupPos: 1, guest: false, cart: true, me: true, closed: false, adjust: 0, knockout: "" });
  assert.deepEqual(d.you, { key: "m" + memId, role: "member" }, "the scoring app knows who's asking");
  assert.equal(d.players.find((p) => p.name === "Fran").tee, "55", "the tee chosen for this game wins over the usual tee");
  assert.deepEqual(d.players.find((p) => p.guest), { key: "g" + guestId, name: "Gus Guest", handicapIndex: "+0.4", tee: "65", team: "red", matchNo: 1, groupPos: 1, guest: true, cart: true, me: false, closed: false, adjust: 0, knockout: "" });
  expect(await stranger.get(`/games/${gameId}/lineup`), 401);
});
await step("Saying No takes a member out of the line-up and its handicaps; a cart change keeps their place", async () => {
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "no" }), 200);
  expect(await mem.get(`/games/${gameId}/lineup`), FORBIDDEN);
  const b = expect(await org.get("/games/" + gameId), 200).bookings.find((x) => x.memberId === memId);
  assert.equal(b.team, ""); assert.equal(b.matchNo, 0); assert.equal(b.paid, true);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "blue", matchNo: 1 }), 200);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
  assert.equal(expect(await mem.get("/games/" + gameId), 200).mine.team, "blue");
});
await step("The organiser marks a guest paid, and removes a guest", async () => {
  assert.equal(expect(await org.patch(`/games/${gameId}/guests/${guestId}`, { paid: true }), 200).guest.paid, true);
  const tmp = expect(await org.post(`/games/${gameId}/guests`, { name: "Temp" }), 200).guest.id;
  expect(await org.del(`/games/${gameId}/guests/${tmp}`), 200);
  expect(await org.del(`/games/${gameId}/guests/${tmp}`), NOT_FOUND);
  assert.equal(expect(await org.get("/games/" + gameId), 200).guests.length, 1);
});
await step("A guest can only be changed through their own game", async () => {
  const other = expect(await org.post("/games", { playDate: nzDate(14), format: "stableford" }), 200).game.id;
  expect(await org.patch(`/games/${other}/guests/${guestId}`, { name: "Moved" }), NOT_FOUND);
  expect(await delGame(other), 200);
});
console.log("\nClosing and deleting games");
await step("After bookings close, members can only say they're not playing, which takes them out of the groups", async () => {
  expect(await org.patch("/games/" + gameId, { status: "closed" }), 200);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: false }), 400);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "no" }), 200);
  let b = expect(await org.get("/games/" + gameId), 200).bookings.find((x) => x.memberId === memId);
  assert.equal(b.answer, "no"); assert.equal(b.team, ""); assert.equal(b.matchNo, 0); assert.equal(b.cart, false);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes" }), 400, "only an organiser can put them back");
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { answer: "yes", cart: true }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "blue", matchNo: 1 }), 200);
  b = expect(await org.get("/games/" + gameId), 200).bookings.find((x) => x.memberId === memId);
  assert.equal(b.answer, "yes"); assert.equal(b.team, "blue");
});
await step("After bookings close, organisers still can", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { cart: false }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${adminId}`, { answer: null }), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.deepEqual(d.totals, { yes: 1, guests: 1, waiting: 0, no: 0, noAnswer: 2, carts: 1, owedCents: 8050, paidCents: 8050 });
});
await step("A game that's already been played can't be booked", async () => {
  pastGameId = expect(await org.post("/games", { playDate: nzDate(-3), format: "stableford" }), 200).game.id;
  expect(await mem.put(`/games/${pastGameId}/booking`, { answer: "yes" }), 400);
});
await step("Emailing members says email isn't set up yet", async () => { expect(await org.post(`/games/${gameId}/email`), 400); });
await step("Deleting a game removes it", async () => {
  expect(await delGame(pastGameId), 200);
  expect(await org.get("/games/" + pastGameId), NOT_FOUND);
});

console.log("\nGame names and the year calendar");
let namedId;
const calendarIds = [];
await step("A game can have a name, which members see and organisers can change or clear", async () => {
  const d = expect(await org.post("/games", { name: "  Club Champs  ", playDate: nzDate(10), format: "stableford" }), 200);
  assert.equal(d.game.name, "Club Champs");
  namedId = d.game.id;
  assert.equal(expect(await mem.get("/games"), 200).games.find((x) => x.id === namedId).name, "Club Champs");
  assert.equal(expect(await mem.get("/games/" + namedId), 200).game.name, "Club Champs");
  assert.equal(expect(await org.get("/games/" + gameId), 200).game.name, "", "a game made without a name has none");
  assert.equal(expect(await org.patch("/games/" + namedId, { name: "Christmas Ambrose" }), 200).game.name, "Christmas Ambrose");
  assert.equal(expect(await org.patch("/games/" + namedId, { notes: "Bring a plate" }), 200).game.name, "Christmas Ambrose", "changing something else kept the name");
  assert.equal(expect(await org.patch("/games/" + namedId, { name: "" }), 200).game.name, "");
});
await step("A game name over 80 characters is refused, and so is a date outside 2000 to 2100", async () => {
  expect(await org.post("/games", { name: "x".repeat(81), playDate: nzDate(10), format: "stableford" }), 400);
  expect(await org.post("/games", { playDate: "1999-12-31", format: "stableford" }), 400);
  expect(await org.post("/games", { playDate: "2101-01-01", format: "stableford" }), 400);
});
await step("The scoring app’s line-up includes the game’s name", async () => {
  expect(await org.patch("/games/" + namedId, { name: "Club Champs" }), 200);
  assert.equal(expect(await org.get(`/games/${namedId}/lineup`), 200).game.name, "Club Champs");
});
await step("The year calendar lists every game in that year, old ones too, and nothing from other years", async () => {
  for (const day of ["2030-12-31", "2031-01-01", "2031-06-15", "2031-12-31", "2032-01-01", "2020-03-15"]) {
    calendarIds.push(expect(await org.post("/games", { name: "Game " + day, playDate: day, format: "stableford" }), 200).game.id);
  }
  const y2031 = expect(await mem.get("/games?year=2031"), 200);
  assert.deepEqual(y2031.games.map((g) => g.playDate), ["2031-01-01", "2031-06-15", "2031-12-31"]);
  assert.equal(y2031.games[0].name, "Game 2031-01-01"); assert.equal(y2031.games[0].mine, null); assert.ok(y2031.today);
  assert.deepEqual(expect(await mem.get("/games?year=2020"), 200).games.map((g) => g.playDate), ["2020-03-15"]);
  assert.ok(!expect(await mem.get("/games"), 200).games.some((g) => g.playDate === "2020-03-15"), "the games list only goes back 90 days");
});
await step("The year calendar refuses a year that isn't one, and needs signing in", async () => {
  expect(await mem.get("/games?year=abc"), 400);
  expect(await mem.get("/games?year=1999"), 400);
  expect(await mem.get("/games?year=20311"), 400);
  expect(await stranger.get("/games?year=2031"), 401);
});
await step("Tidy up the calendar games", async () => {
  for (const id of [namedId, ...calendarIds]) expect(await delGame(id), 200);
});

console.log("\nClub champs: game types, points, the points table and the leaderboard");
let medalId, champsId, tourId, laterId, gusId;
const extraIds = [];
// Results are entered once the round is closed for everyone (a second close is refused, and that's fine here)
const pts = async (gid, points) => { await org.post(`/games/${gid}/close-round`); return org.put(`/games/${gid}/results`, { points }); };
await step("A game is normal unless it's set as a Major or golf tour, and it can't be both", async () => {
  const a = expect(await org.post("/games", { name: "March Medal", playDate: "2025-03-01", format: "stableford" }), 200).game;
  assert.equal(a.major, false); assert.equal(a.tour, false);
  medalId = a.id;
  const b = expect(await org.post("/games", { name: "Club Champs", playDate: "2025-04-01", format: "stableford", major: true }), 200).game;
  assert.equal(b.major, true);
  champsId = b.id;
  tourId = expect(await org.post("/games", { name: "Tour day", playDate: "2025-04-15", format: "stableford", tour: true }), 200).game.id;
  assert.equal(expect(await mem.get("/games?year=2025"), 200).games.find((g) => g.id === tourId).tour, true);
  assert.equal(expect(await org.patch("/games/" + champsId, { major: false }), 200).game.major, false);
  assert.equal(expect(await org.patch("/games/" + champsId, { notes: "Prizes" }), 200).game.major, false, "changing something else kept it");
  assert.equal(expect(await org.patch("/games/" + champsId, { major: true }), 200).game.major, true);
  expect(await org.patch("/games/" + champsId, { major: "yes" }), 400);
  expect(await org.patch("/games/" + champsId, { tour: true }), 400);
  expect(await org.post("/games", { playDate: "2025-04-20", format: "stableford", major: true, tour: true }), 400);
});
await step("Only organisers enter points, from the day of the game, for players in it, as whole numbers from 0 to 99", async () => {
  for (const who of [memId, orgId, adminId]) expect(await org.put(`/games/${medalId}/bookings/${who}`, { answer: "yes" }), 200);
  gusId = expect(await org.post(`/games/${medalId}/guests`, { name: "Gus" }), 200).guest.id;
  expect(await mem.put(`/games/${medalId}/results`, { points: { ["m" + memId]: 40 } }), FORBIDDEN);
  expect(await org.put(`/games/${medalId}/results`, { points: { ["m" + memId]: 40 } }), 400); // the round isn't closed yet
  laterId = expect(await org.post("/games", { playDate: nzDate(5), format: "stableford" }), 200).game.id;
  expect(await pts(laterId, {}), 400);
  expect(await pts(medalId, { m99999: 30 }), 400);
  for (const bad of ["40.5", 100, -1, "abc", true]) expect(await pts(medalId, { ["m" + memId]: bad }), 400);
  expect(await pts(medalId, { ["m" + memId]: "36", ["m" + orgId]: 38, ["m" + adminId]: 38, ["g" + gusId]: 41 }), 200);
});
await step("Everyone sees the results with each member's club champs points; equal Stableford both get the higher place", async () => {
  const d = expect(await mem.get("/games/" + medalId), 200);
  // The club's table: 1st 500, 2nd 300, 3rd 190. Fran and Olivia share 1st, so Mike is 3rd. The guest isn't placed,
  // and comes after the members.
  assert.deepEqual(d.results.map((r) => [r.name, r.points, r.place, r.champs]),
    [["Fran", 38, 1, 500], ["Olivia", 38, 1, 500], ["Mike", 36, 3, 190], ["Gus", 41, null, null]]);
  assert.equal(d.results.find((r) => r.me).name, "Mike");
  const o = expect(await org.get("/games/" + medalId), 200);
  assert.equal(o.bookings.find((b) => b.memberId === memId).points, 36);
  assert.equal(o.guests[0].points, 41);
});
await step("A Major uses the Major column, and a golf tour game counts for nothing", async () => {
  for (const g of [champsId, tourId]) for (const who of [memId, adminId]) expect(await org.put(`/games/${g}/bookings/${who}`, { answer: "yes" }), 200);
  expect(await pts(champsId, { ["m" + memId]: 40, ["m" + adminId]: 31 }), 200);
  expect(await pts(tourId, { ["m" + memId]: 45, ["m" + adminId]: 30 }), 200);
  assert.deepEqual(expect(await mem.get("/games/" + champsId), 200).results.map((r) => r.champs), [600, 330]);
  assert.deepEqual(expect(await mem.get("/games/" + tourId), 200).results.map((r) => r.champs), [null, null]);
  const d = expect(await mem.get("/leaderboard?year=2025"), 200);
  assert.equal(d.minGames, 5); assert.equal(d.bestOf, 7); assert.equal(d.tableFrom, 2000);
  // Nobody has 5 games yet. Fran 500 + 330 = 830, Mike 190 + 600 = 790 (the tour game doesn't count), Olivia 500.
  // Averages are the total divided by 7: 118.57, 112.86 and 71.43.
  assert.deepEqual(d.players.map((p) => [p.name, p.place, p.qualified, p.games, p.total, p.average]),
    [["Fran", null, false, 2, 830, 118.57], ["Mike", null, false, 2, 790, 112.86], ["Olivia", null, false, 1, 500, 71.43]]);
  const tour = d.games.find((g) => g.id === tourId);
  assert.deepEqual([tour.tour, tour.winners], [true, ["Mike"]], "the tour game still shows its winner");
  assert.deepEqual(d.games.find((g) => g.id === medalId).winners, ["Fran", "Olivia"], "the guest's 41 doesn't win");
});
await step("Members qualify after 5 games, and only their best 7 count", async () => {
  // Seven more normal games. Game 1: Mike 40 beats Olivia 35. Games 2 and 3: Olivia beats Mike. Games 4 to 7: only Olivia.
  for (let i = 1; i <= 7; i++) {
    const id = expect(await org.post("/games", { playDate: `2025-05-0${i}`, format: "stableford" }), 200).game.id;
    extraIds.push(id);
    expect(await org.put(`/games/${id}/bookings/${orgId}`, { answer: "yes" }), 200);
    if (i <= 3) expect(await org.put(`/games/${id}/bookings/${memId}`, { answer: "yes" }), 200);
    expect(await pts(id, i === 1 ? { ["m" + memId]: 40, ["m" + orgId]: 35 } : i <= 3 ? { ["m" + memId]: 30, ["m" + orgId]: 36 } : { ["m" + orgId]: 33 }), 200);
  }
  const d = expect(await mem.get("/leaderboard?year=2025"), 200);
  // Olivia: 500, then 300, then six wins of 500: 8 games, the 300 drops out, so 3500 and an average of 500.
  // Mike: 190 + 600 + 500 + 300 + 300 = 1890 in 5 games, an average of 270. Fran: 2 games, not qualified.
  assert.deepEqual(d.players.map((p) => [p.name, p.place, p.qualified, p.games, p.counted, p.total, p.average, p.wins]),
    [["Olivia", 1, true, 8, 7, 3500, 500, 7], ["Mike", 2, true, 5, 5, 1890, 270, 2], ["Fran", null, false, 2, 2, 830, 118.57, 1]]);
  assert.equal(d.players.find((p) => p.me).name, "Mike");
});
await step("Club champs rules: the admin sets the games that count, the games to qualify and the Pink Scooter's points for a year", async () => {
  const get = async (y) => expect(await mem.get("/champs-rules/" + y), 200);
  assert.deepEqual(await get(2025), { year: 2025, fromYear: 2000, bestOf: 7, minGames: 5, pinkPoints: 1 });
  const rules = { bestOf: "2", minGames: 1, pinkPoints: "1.5" };
  for (const who of [mem, org]) expect(await who.put("/champs-rules/2025", rules), FORBIDDEN);
  expect(await stranger.get("/champs-rules/2025"), 401);
  for (const bad of [{ bestOf: 0 }, { bestOf: 61 }, { bestOf: "" }, { bestOf: 2.5 }, { minGames: 0 }, { minGames: "lots" }, { pinkPoints: "-1" }, { pinkPoints: "x" }]) expect(await admin.put("/champs-rules/2025", { ...rules, ...bad }), 400);
  const before = expect(await mem.get("/leaderboard?year=2025"), 200);
  assert.deepEqual(expect(await admin.put("/champs-rules/2025", rules), 200), { year: 2025, fromYear: 2025, bestOf: 2, minGames: 1, pinkPoints: 1.5 });
  const d = expect(await mem.get("/leaderboard?year=2025"), 200);
  assert.deepEqual([d.bestOf, d.minGames, d.pinkPoints], [2, 1, 1.5]);
  // Best 2, divided by 2. Olivia 500 + 500 = 1000, Mike 600 + 500 = 1100, Fran 500 + 330 = 830 and now qualified with 2 games
  assert.deepEqual(d.players.map((p) => [p.name, p.place, p.games, p.counted, p.total, p.average]),
    [["Mike", 1, 5, 2, 1100, 550], ["Olivia", 2, 8, 2, 1000, 500], ["Fran", 3, 2, 2, 830, 415]]);
  assert.deepEqual(d.pink.map((p) => [p.name, p.points]), before.pink.map((p) => [p.name, p.points * 1.5]));
  assert.deepEqual([(await get(2026)).fromYear, (await get(2024)).fromYear], [2025, 2000], "later years follow it, earlier ones keep theirs");
  // Back to the starting rules
  expect(await admin.put("/champs-rules/2025", { bestOf: 7, minGames: 5, pinkPoints: 1 }), 200);
  assert.deepEqual(expect(await mem.get("/leaderboard?year=2025"), 200).players, before.players);
});
await step("Everyone can see the points table; a year uses the club's table until it has its own", async () => {
  const t = expect(await mem.get("/points-table/2025"), 200);
  assert.equal(t.fromYear, 2000); assert.equal(t.places.length, 50);
  assert.deepEqual(t.places[0], { place: 1, regular: 500, major: 600 });
  assert.deepEqual(t.places[20], { place: 21, regular: 43, major: 48.73 });
  assert.deepEqual(t.places[49], { place: 50, regular: 8.5, major: 9.63 });
  expect(await mem.get("/points-table/1999"), 400);
  expect(await stranger.get("/points-table/2025"), 401);
});
await step("The admin changes the table for a year; the leaderboard follows, and earlier years keep theirs", async () => {
  const small = [{ regular: "10", major: "20.5" }, { regular: 5, major: "7.25" }, { regular: "1", major: "2" }];
  expect(await mem.put("/points-table/2025", { places: small }), FORBIDDEN);
  expect(await org.put("/points-table/2025", { places: small }), FORBIDDEN); // the admin only, on the Admin screen
  expect(await admin.put("/points-table/2025", { places: [] }), 400);
  expect(await admin.put("/points-table/2025", { places: Array(201).fill({ regular: 1, major: 1 }) }), 400);
  expect(await admin.put("/points-table/2025", { places: [{ regular: "abc", major: 1 }] }), 400);
  expect(await admin.put("/points-table/2025", { places: [{ regular: "1.234", major: 1 }] }), 400);
  expect(await admin.put("/points-table/2025", { places: small }), 200);
  assert.equal(expect(await mem.get("/points-table/2025"), 200).places.length, 3);
  assert.equal(expect(await mem.get("/points-table/2026"), 200).fromYear, 2025, "later years follow it");
  assert.equal(expect(await mem.get("/points-table/2024"), 200).fromYear, 2000, "earlier years keep the club's table");
  // Olivia: 10, 5, then six 10s: best 7 = 70. Mike: 1 (3rd) + 20.5 (Major 1st) + 10 + 5 + 5 = 41.5, average 5.93.
  const d = expect(await mem.get("/leaderboard?year=2025"), 200);
  assert.deepEqual(d.players.map((p) => [p.name, p.total, p.average]), [["Olivia", 70, 10], ["Mike", 41.5, 5.93], ["Fran", 17.25, 2.46]]);
  assert.equal(d.tableFrom, 2025);
  const four = [1, 2, 3, 4].map((n) => ({ regular: 10 * n, major: 20 * n }));
  expect(await admin.put("/points-table/2030", { places: four }), 200);
  expect(await admin.put("/points-table/2030", { places: [{ regular: 9, major: 8 }, { regular: 7, major: 6 }] }), 200);
  assert.deepEqual(expect(await mem.get("/points-table/2030"), 200).places, [{ place: 1, regular: 9, major: 8 }, { place: 2, regular: 7, major: 6 }]);
});
await step("Changing a member to not playing clears their points, and a cancelled game leaves the leaderboard", async () => {
  // The round is closed for everyone, so the organiser makes it active again first
  expect(await org.put(`/games/${medalId}/bookings/${memId}`, { answer: "no" }), 400);
  expect(await org.post(`/games/${medalId}/reopen-round`), 200);
  expect(await org.put(`/games/${medalId}/bookings/${memId}`, { answer: "no" }), 200);
  expect(await org.put(`/games/${medalId}/bookings/${memId}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${medalId}/close-round`), 200);
  assert.ok(!expect(await mem.get("/games/" + medalId), 200).results.some((r) => r.name === "Mike"));
  expect(await org.patch("/games/" + champsId, { status: "cancelled" }), 400);
  expect(await org.post(`/games/${champsId}/reopen-round`), 200);
  expect(await org.patch("/games/" + champsId, { status: "cancelled" }), 200);
  expect(await pts(champsId, { ["m" + memId]: 40 }), 400);
  assert.deepEqual(expect(await mem.get("/games/" + champsId), 200).results.map((r) => r.champs), [null, null], "a cancelled game earns nothing");
  const d = expect(await mem.get("/leaderboard?year=2025"), 200);
  assert.ok(!d.games.some((g) => g.id === champsId));
  const mike = d.players.find((p) => p.name === "Mike");
  assert.deepEqual([mike.games, mike.qualified], [3, false], "Mike is down to 3 games");
});
await step("The leaderboard needs signing in and a real year, and shows this year when none is given", async () => {
  expect(await stranger.get("/leaderboard"), 401);
  expect(await mem.get("/leaderboard?year=abc"), 400);
  assert.equal(expect(await mem.get("/leaderboard"), 200).year, +nzDate(0).slice(0, 4));
});
await step("Tidy up the club champs games", async () => {
  for (const id of [medalId, champsId, tourId, laterId, ...extraIds]) expect(await delGame(id), 200);
});

console.log("\nNumber of players, the waiting list and the random draw");
let capId;
const capGame = (who) => who.get("/games/" + capId).then((r) => expect(r, 200));
await step("A game can have a number of players; empty means no limit", async () => {
  for (const bad of ["0", "201", "abc", "2.5"]) expect(await org.post("/games", { playDate: nzDate(12), format: "stableford", maxPlayers: bad }), 400);
  // Today: bookings for an event open the day after the event before it, so today's is always open (other steps leave
  // events in the days ahead)
  capId = expect(await org.post("/games", { name: "Capped", playDate: nzDate(0), format: "stableford", maxPlayers: "2" }), 200).game.id;
  assert.equal((await capGame(mem)).game.maxPlayers, 2);
  assert.equal(expect(await org.patch("/games/" + capId, { maxPlayers: "" }), 200).game.maxPlayers, null);
  expect(await org.patch("/games/" + capId, { maxPlayers: 2 }), 200);
  assert.equal(expect(await org.patch("/games/" + capId, { notes: "Bring a towel" }), 200).game.maxPlayers, 2, "left out keeps it");
});
await step("When the game is full, a Yes goes on the waiting list, in order", async () => {
  assert.equal(expect(await admin.put(`/games/${capId}/booking`, { answer: "yes" }), 200).answer, "yes");
  expect(await org.post(`/games/${capId}/guests`, { name: "Gail" }), 200);
  assert.deepEqual(expect(await org.put(`/games/${capId}/booking`, { answer: "yes" }), 200), { ok: true, answer: "wait", waitingPlace: 1 });
  assert.deepEqual(expect(await mem.put(`/games/${capId}/booking`, { answer: "yes", cart: true }), 200), { ok: true, answer: "wait", waitingPlace: 2 });
  const d = await capGame(mem);
  assert.deepEqual(d.spots, { max: 2, taken: 2, left: 0 });
  assert.deepEqual(d.waiting, [{ name: "Olivia", me: false }, { name: "Mike", me: true }]);
  assert.equal(d.mine.answer, "wait"); assert.equal(d.mine.waitingPlace, 2); assert.equal(d.going.length, 2);
  const listed = expect(await mem.get("/games"), 200).games.find((g) => g.id === capId);
  assert.deepEqual([listed.maxPlayers, listed.yesCount, listed.guestCount, listed.waitCount, listed.mine.answer], [2, 1, 1, 2, "wait"]);
  expect(await mem.get(`/games/${capId}/lineup`), FORBIDDEN);
});
await step("Someone waiting gets a free spot only when nobody is ahead of them", async () => {
  expect(await admin.put(`/games/${capId}/booking`, { answer: "no" }), 200);
  assert.equal(expect(await mem.put(`/games/${capId}/booking`, { answer: "yes", cart: true }), 200).waitingPlace, 2, "Olivia is ahead");
  assert.equal(expect(await org.put(`/games/${capId}/booking`, { answer: "yes" }), 200).answer, "yes");
  const d = await capGame(mem);
  assert.equal(d.mine.waitingPlace, 1); assert.equal(d.spots.left, 0);
  expect(await mem.put(`/games/${capId}/booking`, { answer: "wait" }), 400);
});
await step("Organisers see the waiting list; their Yes for someone when the event is full is a place on it", async () => {
  let d = await capGame(org);
  assert.equal(d.totals.waiting, 1);
  const mike = d.bookings.find((b) => b.memberId === memId);
  assert.deepEqual([mike.answer, mike.waitingPlace, mike.cart, mike.owesCents], ["wait", 1, true, 0]);
  assert.deepEqual(expect(await org.put(`/games/${capId}/bookings/${memId}`, { answer: "yes" }), 200), { ok: true, answer: "wait", full: true, waitingPlace: 1 });
  d = await capGame(org);
  assert.deepEqual(d.spots, { max: 2, taken: 2, left: 0 });
  assert.equal(d.bookings.find((b) => b.memberId === memId).cart, true, "the cart is kept");
  expect(await org.put(`/games/${capId}/bookings/${adminId}`, { answer: "maybe" }), 400);
  expect(await org.put(`/games/${capId}/bookings/${adminId}`, { answer: "wait" }), 200);
  assert.equal((await capGame(admin)).mine.waitingPlace, 2);
});
await step("Saying No leaves the waiting list; without a number of players nobody waits", async () => {
  expect(await admin.put(`/games/${capId}/booking`, { answer: "no" }), 200);
  assert.deepEqual((await capGame(admin)).waiting, [{ name: "Mike", me: false }]);
  expect(await org.patch("/games/" + capId, { maxPlayers: "" }), 200);
  assert.equal(expect(await org.put(`/games/${capId}/bookings/${memId}`, { answer: "yes" }), 200).answer, "yes", "moved in by an organiser");
  assert.equal(expect(await admin.put(`/games/${capId}/booking`, { answer: "yes" }), 200).answer, "yes");
  assert.equal((await capGame(admin)).spots.left, null);
});
await step("Two members saying Yes at the same moment for the last spot: one gets it, the other waits", async () => {
  const g = expect(await org.post("/games", { name: "Last spot", playDate: nzDate(0), format: "stableford", maxPlayers: 2 }), 200).game;
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes" }), 200);
  for (let round = 1; round <= 5; round++) {
    const answers = await Promise.all([org, mem].map((p) => p.put(`/games/${g.id}/booking`, { answer: "yes" }).then((r) => expect(r, 200).answer)));
    assert.deepEqual(answers.sort(), ["wait", "yes"], `round ${round}`);
    const d = expect(await org.get("/games/" + g.id), 200);
    assert.deepEqual([d.spots.taken, d.totals.waiting], [2, 1], `round ${round}`);
    await Promise.all([org, mem].map((p) => p.put(`/games/${g.id}/booking`, { answer: "no" })));
  }
  // An organiser can put someone in, and a member's spot is free again once they say No
  expect(await org.put(`/games/${g.id}/bookings/${memId}`, { answer: "yes" }), 200);
  assert.equal(expect(await org.put(`/games/${g.id}/booking`, { answer: "yes" }), 200).answer, "wait");
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "no" }), 200);
  expect(await org.put(`/games/${g.id}/bookings/${memId}`, { answer: "no" }), 200);
  assert.equal(expect(await org.put(`/games/${g.id}/booking`, { answer: "yes" }), 200).answer, "yes", "first on the waiting list takes the free spot");
  assert.equal(expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes" }), 200).answer, "yes");
  assert.equal(expect(await mem.put(`/games/${g.id}/booking`, { answer: "yes" }), 200).answer, "wait");
  expect(await delGame(g.id), 200);
});
await step("Over the number of players, those who said Yes last go first on the waiting list, and the draw leaves them out", async () => {
  const g = expect(await org.post("/games", { name: "Too many", playDate: nzDate(0), format: "stableford", maxPlayers: 3 }), 200).game;
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${g.id}/booking`, { answer: "yes" }), 200);
  assert.equal(expect(await org.put(`/games/${g.id}/bookings/${memId}`, { answer: "yes" }), 200).answer, "yes");
  // A guest takes a spot: the member who said Yes last (Mike) goes first on the waiting list
  assert.deepEqual(expect(await org.post(`/games/${g.id}/guests`, { name: "Gita" }), 200).movedToWaiting, ["Mike"]);
  let d = expect(await org.get("/games/" + g.id), 200);
  assert.deepEqual([d.spots.taken, d.bookings.find((b) => b.memberId === memId).waitingPlace], [3, 1]);
  // Fewer players: Olivia, who said Yes after Fran, goes in front of Mike
  assert.deepEqual(expect(await org.patch("/games/" + g.id, { maxPlayers: 2 }), 200).movedToWaiting, ["Olivia"]);
  d = expect(await org.get("/games/" + g.id), 200);
  assert.deepEqual(d.waiting.map((w) => w.name), ["Olivia", "Mike"]);
  assert.deepEqual(expect(await org.patch("/games/" + g.id, { notes: "Same number" }), 200).movedToWaiting, [], "unchanged moves nobody");
  // The draw has only those playing: Fran and the guest
  assert.equal(expect(await org.post(`/games/${g.id}/draw`, { perSide: 1 }), 200).players, 2);
  d = expect(await org.get("/games/" + g.id), 200);
  assert.deepEqual(d.bookings.filter((b) => b.team).map((b) => b.memberId), [adminId]);
  expect(await delGame(g.id), 200);
});
await step("An event can have a number of carts, two seats each: once the seats are taken, members can't ask for one, but organisers can give one", async () => {
  for (const bad of ["-1", "201", "abc", "1.5"]) expect(await org.post("/games", { playDate: nzDate(12), format: "stableford", maxCarts: bad }), 400);
  const g = expect(await org.post("/games", { name: "Carts", playDate: nzDate(0), format: "stableford", maxCarts: "1" }), 200).game;
  assert.equal(g.maxCarts, 1);
  // One cart is two seats. A guest's seat counts; one member gets the last seat, the next can't, but can still play without one
  expect(await org.post(`/games/${g.id}/guests`, { name: "Cart guest", cart: true }), 200);
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes", cart: true }), 200);
  let d = expect(await mem.get("/games/" + g.id), 200);
  assert.deepEqual(d.carts, { max: 1, seats: 2, taken: 2, left: 0 });
  assert.match(expect(await mem.put(`/games/${g.id}/booking`, { answer: "yes", cart: true }), 400).error, /All 2 cart seats/);
  expect(await mem.put(`/games/${g.id}/booking`, { answer: "yes" }), 200);
  // Someone who already has a cart keeps it when they change their booking
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes", cart: true }), 200);
  // Organisers can give a cart over the number
  expect(await org.put(`/games/${g.id}/bookings/${memId}`, { cart: true }), 200);
  d = expect(await mem.get("/games/" + g.id), 200);
  assert.deepEqual([d.carts, d.mine.cart], [{ max: 1, seats: 2, taken: 3, left: 0 }, true]);
  assert.deepEqual(expect(await mem.get("/games"), 200).games.find((x) => x.id === g.id).maxCarts, 1);
  // A cart given back frees it; empty means no limit; left out keeps it
  expect(await admin.put(`/games/${g.id}/booking`, { answer: "yes", cart: false }), 200);
  expect(await org.put(`/games/${g.id}/bookings/${memId}`, { cart: false }), 200);
  expect(await mem.put(`/games/${g.id}/booking`, { answer: "yes", cart: true }), 200);
  assert.equal(expect(await org.patch("/games/" + g.id, { notes: "Carts at the shop" }), 200).game.maxCarts, 1, "left out keeps it");
  assert.equal(expect(await org.patch("/games/" + g.id, { maxCarts: "" }), 200).game.maxCarts, null);
  assert.deepEqual(expect(await mem.get("/games/" + g.id), 200).carts, { max: null, seats: null, taken: 2, left: null });
  expect(await delGame(g.id), 200);
});
// Everyone's place after a draw: members playing and guests, with their cart
async function placesIn(gid) {
  const d = expect(await org.get("/games/" + gid), 200);
  return [...d.bookings.filter((b) => b.answer === "yes"), ...d.guests].map((p) => ({ name: p.name, cart: p.cart, team: p.team, matchNo: p.matchNo }));
}
function checkDraw(list, perSide) {
  const n = list.length, groups = Math.ceil(n / (2 * perSide));
  assert.ok(list.every((p) => (p.team === "blue" || p.team === "red") && p.matchNo >= 1 && p.matchNo <= groups), "everyone is in a match");
  const sizes = [], teams = [];
  for (let m = 1; m <= groups; m++) {
    const blue = list.filter((p) => p.matchNo === m && p.team === "blue"), red = list.filter((p) => p.matchNo === m && p.team === "red");
    sizes.push(blue.length + red.length); teams.push(blue, red);
    assert.ok(blue.length - red.length === 0 || blue.length - red.length === 1, `match ${m} teams ${blue.length} v ${red.length}`);
  }
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1 && Math.max(...sizes) <= 2 * perSide, "groups as even as possible: " + sizes);
  // Here every cart pair fits on one team, so cart players are always partners
  for (const t of teams) assert.equal(t.filter((p) => p.cart).length % 2, 0, "cart players split up: " + JSON.stringify(t));
}
await step("The random draw puts everyone playing into four-balls, cart players as partners", async () => {
  // Fran waits, so isn't drawn. Playing: Olivia, Mike (cart), Gail and 7 more guests, 3 with carts: 10 players, 4 with carts.
  expect(await org.put(`/games/${capId}/bookings/${adminId}`, { answer: "wait" }), 200);
  for (let i = 1; i <= 7; i++) expect(await org.post(`/games/${capId}/guests`, { name: "Guest " + i, cart: i <= 3 }), 200);
  for (let run = 0; run < 5; run++) {
    assert.deepEqual(expect(await org.post(`/games/${capId}/draw`, { perSide: 2 }), 200), { ok: true, players: 10, matches: 3, knockout: { matches: 0, together: 0 }, movedToWaiting: [] });
    checkDraw(await placesIn(capId), 2);
  }
  assert.equal((await capGame(org)).bookings.find((b) => b.memberId === adminId).team, "", "waiting players aren't drawn");
});
await step("The draw needs an organiser, 1 to 4 a side and 2 players", async () => {
  expect(await mem.post(`/games/${capId}/draw`, { perSide: 2 }), FORBIDDEN);
  for (const bad of [0, 5, "two", null]) expect(await org.post(`/games/${capId}/draw`, { perSide: bad }), 400);
  for (let i = 8; i <= 14; i++) expect(await org.post(`/games/${capId}/guests`, { name: "Guest " + i }), 200);
  const lone = expect(await org.post("/games", { playDate: nzDate(13), format: "singles" }), 200).game.id;
  expect(await org.post(`/games/${lone}/draw`, { perSide: 1 }), 400);
  expect(await delGame(lone), 200);
});
await step("Each team keeps the organiser's order: the draw's, a swap within a team, a new player at the end", async () => {
  const lineup = async () => expect(await org.get(`/games/${capId}/lineup`), 200).players;
  const team = (list, m, t) => list.filter((p) => p.matchNo === m && p.team === t).map((p) => p.key);
  let ps = await lineup();
  // A team with two players from the draw: they come numbered 1 and 2, in the line-up and on the event page
  const [m, t] = [1, 2, 3].flatMap((n) => [[n, "blue"], [n, "red"]]).find(([n, c]) => team(ps, n, c).length >= 2);
  const [first, second] = team(ps, m, t);
  assert.deepEqual(ps.filter((p) => p.matchNo === m && p.team === t).map((p) => p.groupPos), [1, 2]);
  const going = async () => team(expect(await org.get("/games/" + capId), 200).going, m, t);
  assert.deepEqual(await going(), [first, second]);
  // Swapping the two changes the order, everywhere
  expect(await org.post(`/games/${capId}/swap-players`, { a: first, b: second }), 200);
  ps = await lineup();
  assert.deepEqual(team(ps, m, t), [second, first]);
  assert.deepEqual(await going(), [second, first]);
  // A guest not in a group, put in that team, goes at its end
  const out = ps.find((p) => p.guest && !p.team);
  expect(await org.patch(`/games/${capId}/guests/${out.key.slice(1)}`, { team: t, matchNo: m }), 200);
  assert.deepEqual(team(await lineup(), m, t), [second, first, out.key]);
  // A player not in a group swapped with one in it takes their place in the order, and the other comes out
  const out2 = (await lineup()).find((p) => p.guest && !p.team && p.key !== out.key);
  expect(await org.post(`/games/${capId}/swap-players`, { a: out2.key, b: second }), 200);
  ps = await lineup();
  assert.deepEqual(team(ps, m, t), [out2.key, first, out.key]);
  assert.equal(ps.find((p) => p.key === second).team, "");
  // Only organisers; two different players in the game
  expect(await mem.post(`/games/${capId}/swap-players`, { a: first, b: out.key }), FORBIDDEN);
  for (const bad of [{ a: first, b: first }, { a: first }, { a: "x1", b: first }]) expect(await org.post(`/games/${capId}/swap-players`, bad), 400);
  expect(await org.post(`/games/${capId}/swap-players`, { a: first, b: "g999999" }), NOT_FOUND);
});
await step("Swapping two matches changes the tee-off order", async () => {
  const before = await placesIn(capId), inMatch = (list, m) => list.filter((p) => p.matchNo === m).map((p) => p.name + p.team).sort();
  expect(await org.post(`/games/${capId}/swap-matches`, { a: 1, b: 3 }), 200);
  let after = await placesIn(capId);
  assert.deepEqual(inMatch(after, 3), inMatch(before, 1)); assert.deepEqual(inMatch(after, 1), inMatch(before, 3)); assert.deepEqual(inMatch(after, 2), inMatch(before, 2));
  expect(await org.post(`/games/${capId}/swap-matches`, { a: 3, b: 7 }), 200); // to an empty match number
  after = await placesIn(capId);
  assert.deepEqual(inMatch(after, 7), inMatch(before, 1)); assert.deepEqual(inMatch(after, 3), []);
  for (const bad of [{ a: 1, b: 1 }, { a: 0, b: 2 }, { a: 2, b: 19 }, { a: "x", b: 2 }]) expect(await org.post(`/games/${capId}/swap-matches`, bad), 400);
  expect(await mem.post(`/games/${capId}/swap-matches`, { a: 1, b: 2 }), FORBIDDEN);
  expect(await delGame(capId), 200);
});

console.log("\nCourses");
const holes = (f) => Array.from({ length: 18 }, (_, i) => f(i));
const testCard = {
  name: "Test Links", par: holes(() => 4), si: holes((i) => i + 1), siWomen: holes(() => ""), notes: "Made up for the test",
  tees: [{ name: "Blue", par: 72, cr: "71.5", slope: 130, length: "6000" }, { name: "Red", par: 72, cr: "", slope: "" }]
};
let wainuiId, linksId, linksGame;
await step("Everyone signed in sees the courses from the course sheet", async () => {
  expect(await stranger.get("/courses"), 401);
  const d = expect(await mem.get("/courses"), 200);
  assert.equal(d.courses.length, 14);
  const w = d.courses.find((c) => c.name === "Wainui");
  wainuiId = w.id;
  assert.deepEqual(w.tees.map((t) => [t.id, t.cr, t.slope]), [["65", 70.7, 121], ["59", 69.2, 117], ["55", 68, 116], ["50W", 67.1, 113], ["45W", 66.9, 109]]);
  assert.deepEqual([w.usualTee, w.parTotal, w.si.length], ["59", 72, 18]);
  assert.equal(expect(await mem.get("/courses/" + w.id), 200).course.name, "Wainui");
  expect(await mem.get("/courses/99999"), NOT_FOUND);
});
await step("Only the admin adds a course; tees get ids, ratings can be left empty, names are unique", async () => {
  expect(await org.post("/courses", testCard), FORBIDDEN);
  expect(await mem.post("/courses", testCard), FORBIDDEN);
  const c = expect(await admin.post("/courses", testCard), 200).course;
  linksId = c.id;
  assert.deepEqual(c.tees, [{ id: "blue", name: "Blue", par: 72, cr: 71.5, slope: 130, length: 6000 }, { id: "red", name: "Red", par: 72, cr: null, slope: null, length: null }]);
  assert.deepEqual([c.usualTee, c.parTotal, c.siWomen], ["blue", 72, null]);
  expect(await admin.post("/courses", { ...testCard, name: "test links" }), 409);
});
await step("Only the admin asks Golf NZ for a course's card (checked without reaching Golf NZ)", async () => {
  expect(await org.get("/golfnz/courses?q=wainui"), FORBIDDEN);
  expect(await mem.get("/golfnz/courses/1653"), FORBIDDEN);
  assert.match(expect(await admin.get("/golfnz/courses?q=wa"), 400).error, /3 letters/);
  expect(await admin.get("/golfnz/courses/abc"), NOT_FOUND);
  assert.match(expect(await admin.get("/golfnz/courses/12345678"), 400).error, /isn’t a Golf NZ course/);
});
await step("A course needs 18 pars from 3 to 6, stroke indexes 1 to 18 once each, and named tees with sensible ratings", async () => {
  const blue = { name: "Blue", par: 72 };
  for (const bad of [
    { name: " " }, { par: holes(() => 4).slice(1) }, { par: holes((i) => (i ? 4 : 7)) }, { par: holes((i) => (i ? 4 : "4.5")) },
    { si: holes((i) => (i ? i + 1 : 2)) }, { siWomen: holes((i) => (i === 3 ? "" : i + 1)) }, { tees: [] }, { tees: Array(16).fill(0).map((_, i) => ({ name: "T" + i, par: 72 })) },
    { tees: [{ name: "", par: 72 }] }, { tees: [blue, { name: "BLUE", par: 72 }] }, { tees: [{ ...blue, cr: "100" }] }, { tees: [{ ...blue, cr: "70.25" }] },
    { tees: [{ ...blue, slope: 40 }] }, { tees: [{ name: "Blue", par: "" }] }, { tees: ["Blue"] }, { tees: [blue, 7] }
  ]) expect(await admin.put("/courses/" + linksId, { ...testCard, ...bad }), 400);
  assert.equal(expect(await mem.get("/courses/" + linksId), 200).course.name, "Test Links", "nothing changed");
});
await step("A game's course comes from the list, or stays as typed; a new game is matched by its name", async () => {
  expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", courseId: 99999 }), 400);
  const g = expect(await org.post("/games", { course: "Over the hill", playDate: nzDate(0), format: "stableford", courseId: linksId }), 200).game;
  assert.deepEqual([g.course, g.courseId], ["Test Links", linksId], "the list wins over the typed name");
  linksGame = g.id;
  const w = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford" }), 200).game;
  assert.deepEqual([w.course, w.courseId], ["Wainui", wainuiId]);
  const typed = expect(await org.post("/games", { course: "Over the hill", playDate: nzDate(0), format: "stableford" }), 200).game;
  assert.deepEqual([typed.course, typed.courseId], ["Over the hill", null]);
  assert.equal(expect(await org.patch("/games/" + typed.id, { notes: "BYO lunch" }), 200).game.courseId, null, "left out keeps it");
  assert.equal(expect(await org.patch("/games/" + w.id, { courseId: "" , course: "Wainui"}), 200).game.courseId, null, "an empty choice is no course from the list");
  for (const id of [w.id, typed.id]) expect(await delGame(id), 200);
});
await step("Players' tees come from the game's course, and the line-up has its card", async () => {
  expect(await org.put(`/games/${linksGame}/bookings/${memId}`, { answer: "yes", tee: "59" }), 400);
  expect(await org.put(`/games/${linksGame}/bookings/${memId}`, { answer: "yes", tee: "red" }), 200);
  expect(await org.put(`/games/${linksGame}/bookings/${orgId}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${linksGame}/guests`, { name: "Gil", tee: "65" }), 400);
  expect(await org.post(`/games/${linksGame}/guests`, { name: "Gil", tee: "blue" }), 200);
  let d = expect(await mem.get(`/games/${linksGame}/lineup`), 200);
  assert.deepEqual([d.course.name, d.course.par.length, d.course.usualTee], ["Test Links", 18, "blue"]);
  // Olivia's usual tee is a Wainui tee, so she gets the course's usual tee
  assert.deepEqual(d.players.map((p) => [p.name, p.tee]), [["Mike", "red"], ["Olivia", "blue"], ["Gil", "blue"]]);
  const g = expect(await mem.get("/games/" + linksGame), 200);
  assert.deepEqual(g.course, { id: linksId, name: "Test Links", tees: [{ id: "blue", name: "Blue" }, { id: "red", name: "Red" }], usualTee: "blue" });
  // Moving the game to Wainui puts everyone back on their usual tee
  expect(await org.patch("/games/" + linksGame, { courseId: wainuiId }), 200);
  d = expect(await org.get(`/games/${linksGame}/lineup`), 200);
  assert.equal(d.players.find((p) => p.guest).tee, "59");
  assert.equal(expect(await org.get("/games/" + linksGame), 200).bookings.find((b) => b.memberId === memId).tee, "");
  expect(await org.patch("/games/" + linksGame, { courseId: linksId }), 200);
});
await step("The admin changes a course: a renamed tee keeps its id, and the games follow the course's new name", async () => {
  const tees = [{ id: "blue", name: "Navy", par: 72, cr: 71.5, slope: 130 }, { name: "Blue", par: 70, cr: "68.0", slope: "120", usual: true }];
  expect(await org.put("/courses/" + linksId, { ...testCard, tees }), FORBIDDEN);
  const c = expect(await admin.put("/courses/" + linksId, { ...testCard, name: "Test Links GC", tees }), 200).course;
  assert.deepEqual(c.tees.map((t) => [t.id, t.name, t.cr]), [["blue", "Navy", 71.5], ["blue-2", "Blue", 68]]);
  assert.equal(c.usualTee, "blue-2");
  assert.equal(expect(await mem.get("/games/" + linksGame), 200).game.course, "Test Links GC");
  assert.equal(expect(await admin.put("/courses/" + linksId, { ...testCard, name: "Test Links GC", tees, usualTee: "blue" }), 200).course.usualTee, "blue-2", "a tee marked usual wins");
});
await step("Only the admin deletes a course, and not while games are played on it", async () => {
  expect(await org.del("/courses/" + linksId), FORBIDDEN);
  expect(await admin.del("/courses/" + linksId), 400);
  expect(await delGame(linksGame), 200);
  expect(await admin.del("/courses/" + linksId), 200);
  expect(await mem.get("/courses/" + linksId), NOT_FOUND);
});

console.log("\nClosing rounds and the final results");
let roundId, soonId, gilId;
const card = (last = "4") => [...Array(17).fill("4"), last];
const close = (who, gid, key, points, holesIn = card()) => who.post(`/games/${gid}/rounds/${key}/close`, { holes: holesIn, points });
const roundGame = (who) => who.get("/games/" + roundId).then((r) => expect(r, 200));
await step("A player closes a round once all 18 holes have a score, on the day of the game or after", async () => {
  roundId = expect(await org.post("/games", { name: "Round day", playDate: nzDate(0), format: "stableford" }), 200).game.id;
  for (const who of [orgId, adminId]) expect(await org.put(`/games/${roundId}/bookings/${who}`, { answer: "yes" }), 200);
  gilId = expect(await org.post(`/games/${roundId}/guests`, { name: "Gil" }), 200).guest.id;
  expect(await close(mem, roundId, "m" + orgId, 30), FORBIDDEN); // Mike isn't playing
  expect(await mem.put(`/games/${roundId}/booking`, { answer: "yes" }), 200);
  expect(await close(stranger, roundId, "m" + memId, 30), 401);
  for (const bad of [card().slice(1), card("16"), card("0"), card(4), card("p")]) expect(await close(mem, roundId, "m" + memId, 30, bad), 400);
  for (const bad of [100, -1, 30.5, "30", null]) expect(await close(mem, roundId, "m" + memId, bad), 400);
  expect(await close(mem, roundId, "m99999", 30), NOT_FOUND);
  soonId = expect(await org.post("/games", { playDate: nzDate(3), format: "stableford" }), 200).game.id;
  expect(await org.put(`/games/${soonId}/bookings/${memId}`, { answer: "yes" }), 200); // its bookings may not be open yet
  expect(await close(mem, soonId, "m" + memId, 30), 400);
  assert.deepEqual(expect(await close(mem, roundId, "m" + memId, 33, card("P")), 200), { ok: true, final: false });
  const d = await roundGame(mem);
  assert.deepEqual([d.mine.roundClosed, d.mine.sentPoints, d.results], [true, 33, []], "the points aren't final yet");
  assert.equal(expect(await mem.get(`/games/${roundId}/lineup`), 200).players.find((p) => p.me).closed, true);
});
await step("A closed round stays closed: only organisers and the admin reopen it", async () => {
  expect(await close(mem, roundId, "m" + memId, 35), 400);
  expect(await mem.post(`/games/${roundId}/rounds/m${memId}/reopen`), FORBIDDEN);
  expect(await org.post(`/games/${roundId}/rounds/m${memId}/reopen`), 200);
  expect(await org.post(`/games/${roundId}/rounds/m${memId}/reopen`), 400);
  assert.deepEqual([(await roundGame(mem)).mine.roundClosed, (await roundGame(mem)).mine.sentPoints], [false, null]);
  expect(await close(mem, roundId, "m" + memId, 33), 200);
  expect(await close(mem, roundId, "g" + gilId, 35), 200); // the phone scoring a match closes everyone's in it
  const o = await roundGame(org);
  assert.deepEqual([o.guests[0].roundClosed, o.guests[0].sentPoints], [true, 35]);
  assert.deepEqual(o.bookings.filter((b) => b.answer === "yes").map((b) => [b.name, b.roundClosed, b.sentPoints]),
    [["Fran", false, null], ["Mike", true, 33], ["Olivia", false, null]]);
});
await step("Once the groups are set, a member closes rounds in their own group only; organisers close any", async () => {
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { team: "blue", matchNo: 1 }), 200);
  expect(await org.put(`/games/${roundId}/bookings/${adminId}`, { team: "red", matchNo: 2 }), 200);
  expect(await close(mem, roundId, "m" + adminId, 30), FORBIDDEN); // Fran is in another group
  expect(await org.put(`/games/${roundId}/bookings/${adminId}`, { team: "red", matchNo: 1 }), 200);
  // In the same group the close is allowed, so it goes on to check the card (one hole short here)
  expect(await close(mem, roundId, "m" + adminId, 30, card().slice(1)), 400);
  expect(await org.put(`/games/${roundId}/bookings/${adminId}`, { team: "red", matchNo: 2 }), 200);
  expect(await close(org, roundId, "m" + adminId, 30, card().slice(1)), 400); // an organiser: any group
  for (const who of [memId, adminId]) expect(await org.put(`/games/${roundId}/bookings/${who}`, { team: "", matchNo: 0 }), 200);
});
await step("Results wait until an organiser closes the round for everyone; the phones' points come in", async () => {
  expect(await org.put(`/games/${roundId}/results`, { points: { ["m" + memId]: 30 } }), 400);
  expect(await mem.post(`/games/${roundId}/close-round`), FORBIDDEN);
  expect(await org.post(`/games/${soonId}/close-round`), 400);
  expect(await org.post(`/games/${roundId}/close-round`), 200);
  expect(await org.post(`/games/${roundId}/close-round`), 400);
  let o = await roundGame(org);
  assert.equal(o.game.roundClosed, true);
  assert.deepEqual(o.bookings.filter((b) => b.answer === "yes").map((b) => [b.name, b.roundClosed, b.points]), [["Fran", true, null], ["Mike", true, 33], ["Olivia", true, null]]);
  assert.deepEqual(o.results.map((r) => [r.name, r.points, r.place]), [["Mike", 33, 1], ["Gil", 35, null]]);
  // Nobody changes their own answer once the round is closed for everyone
  expect(await mem.put(`/games/${roundId}/booking`, { answer: "yes", cart: true }), 400);
  // Nothing in the event changes while it's closed, organisers included: make the round active first
  expect(await org.post(`/games/${roundId}/rounds/m${orgId}/reopen`), 400);
  expect(await close(org, roundId, "m" + orgId, 36), 400);
  for (const [path, body] of [[`/games/${roundId}`, { name: "Renamed" }], [`/games/${roundId}`, { status: "cancelled" }]]) expect(await org.patch(path, body), 400);
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { paid: true }), 400);
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { team: "red", matchNo: 3 }), 400);
  expect(await org.post(`/games/${roundId}/guests`, { name: "Late guest" }), 400);
  expect(await org.post(`/games/${roundId}/draw`, { perSide: 2 }), 400);
  expect(await org.post(`/games/${roundId}/swap-matches`, { a: 1, b: 2 }), 400);
  expect(await org.del("/games/" + roundId), 400);
  assert.equal(expect(await org.post(`/games/${roundId}/scores`, { changes: [{ key: "m" + orgId, hole: 1, score: "4" }] }), 200).refused, 1);
  expect(await org.post(`/games/${roundId}/reopen-round`), 200);
  expect(await org.post(`/games/${roundId}/rounds/m${orgId}/reopen`), 200);
  assert.deepEqual(expect(await close(org, roundId, "m" + orgId, 36), 200), { ok: true, final: false });
  expect(await org.post(`/games/${roundId}/close-round`), 200);
  o = await roundGame(org);
  assert.deepEqual(o.results.map((r) => [r.name, r.points, r.place]), [["Olivia", 36, 1], ["Mike", 33, 2], ["Gil", 35, null]]);
});
await step("An organiser gives every member who played a position; players can share one, and guests get none", async () => {
  const put = (body) => org.put(`/games/${roundId}/results`, body);
  expect(await put({ points: { ["m" + adminId]: 36 } }), 200);
  // Before positions are given, places come from the points: Fran and Olivia are level on 36, so Mike is 3rd
  let r = (await roundGame(mem)).results;
  assert.deepEqual(r.map((x) => [x.name, x.points, x.place, x.placeSet]), [["Fran", 36, 1, false], ["Olivia", 36, 1, false], ["Mike", 33, 3, false], ["Gil", 35, null, false]]);
  const o = "m" + orgId, f = "m" + adminId, m = "m" + memId;
  for (const bad of [{ [o]: 1, [f]: 2 }, { [o]: 1, [f]: 2, [m]: "" }, { [o]: 1, [f]: 2, [m]: 4 }, { [o]: 0, [f]: 2, [m]: 3 }, { [o]: 1.5, [f]: 2, [m]: 3 },
    { [o]: true, [f]: 2, [m]: 3 }, { [o]: "1st", [f]: 2, [m]: 3 }, { [o]: 1, [f]: 2, [m]: 3, ["g" + gilId]: 1 }, { [o]: 1, [f]: 2, [m]: 3, m99999: 1 }]) {
    expect(await put({ places: bad }), 400);
  }
  expect(await mem.put(`/games/${roundId}/results`, { places: { [o]: 1, [f]: 2, [m]: 3 } }), FORBIDDEN);
  // After a countback Olivia is 1st and Fran 2nd
  expect(await put({ places: { [o]: 1, [f]: "2", [m]: 3 } }), 200);
  r = (await roundGame(mem)).results;
  assert.deepEqual(r.map((x) => [x.name, x.place, x.placeSet]), [["Olivia", 1, true], ["Fran", 2, true], ["Mike", 3, true], ["Gil", null, false]]);
  assert.deepEqual((await roundGame(org)).bookings.filter((b) => b.answer === "yes").map((b) => [b.name, b.position]), [["Fran", 2], ["Mike", 3], ["Olivia", 1]]);
  assert.deepEqual(expect(await mem.get("/leaderboard"), 200).games.find((g) => g.id === roundId).winners, ["Olivia"]);
  // Positions stay when the points change, and the organiser can put Mike first and the others level 2nd
  expect(await put({ points: { [m]: 40 } }), 200);
  assert.deepEqual((await roundGame(mem)).results.map((x) => [x.name, x.place]), [["Olivia", 1], ["Fran", 2], ["Mike", 3], ["Gil", null]]);
  expect(await put({ places: { [o]: 2, [f]: 2, [m]: 1 } }), 200);
  assert.deepEqual((await roundGame(mem)).results.map((x) => [x.name, x.place]), [["Mike", 1], ["Fran", 2], ["Olivia", 2], ["Gil", null]]);
  expect(await put({ points: { [m]: 33 } }), 200);
});
await step("Previous rounds: games whose round is closed for everyone, newest first, with the winners and positions given", async () => {
  expect(await stranger.get("/rounds"), 401);
  expect(await mem.get("/rounds?year=abc"), 400);
  const x = expect(await mem.get("/rounds"), 200).rounds.find((g) => g.id === roundId);
  assert.deepEqual([x.roundClosed, x.members, x.guestCount, x.given, x.winners, x.mine], [true, 3, 1, 3, ["Mike"], { place: 1, points: 33 }]);
  assert.ok(!expect(await mem.get("/rounds"), 200).rounds.some((g) => g.id === soonId), "a game still to be played isn't a previous round");
  // A game from the start of the year, and one closed and then cancelled
  const year = nzDate(0).slice(0, 4);
  const earlyId = expect(await org.post("/games", { playDate: `${year}-01-01`, format: "stableford" }), 200).game.id;
  const cxId = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford" }), 200).game.id;
  for (const id of [earlyId, cxId]) expect(await org.post(`/games/${id}/close-round`), 200);
  expect(await org.patch("/games/" + cxId, { status: "cancelled" }), 400); // closed: made active first
  expect(await org.post(`/games/${cxId}/reopen-round`), 200);
  expect(await org.patch("/games/" + cxId, { status: "cancelled" }), 200);
  const y = expect(await org.get("/rounds?year=" + year), 200).rounds;
  assert.ok(y.some((g) => g.id === earlyId) && !y.some((g) => g.id === cxId), "a cancelled game isn't a previous round");
  assert.deepEqual(y.map((g) => g.playDate), y.map((g) => g.playDate).sort().reverse(), "newest first");
  assert.deepEqual([y.find((g) => g.id === earlyId).winners, y.find((g) => g.id === earlyId).members], [[], 0], "nobody played");
  assert.ok(!expect(await org.get("/rounds?year=" + (+year - 1)), 200).rounds.some((g) => g.id === earlyId), "only the year asked for");
  for (const id of [earlyId, cxId]) expect(await delGame(id), 200);
});
await step("Once positions are given, a member without one has no place until an organiser gives them one", async () => {
  const m = "m" + memId;
  expect(await org.post(`/games/${roundId}/reopen-round`), 200);
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { answer: "no" }), 200);
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${roundId}/close-round`), 200);
  expect(await org.put(`/games/${roundId}/results`, { points: { [m]: 33 } }), 200);
  assert.deepEqual((await roundGame(mem)).results.map((x) => [x.name, x.points, x.place, x.placeSet]),
    [["Fran", 36, 2, true], ["Olivia", 36, 2, true], ["Mike", 33, null, false], ["Gil", 35, null, false]]);
  const x = expect(await mem.get("/rounds"), 200).rounds.find((g) => g.id === roundId);
  assert.deepEqual([x.members, x.given, x.winners, x.mine], [3, 2, [], { place: null, points: 33 }]);
  assert.deepEqual(expect(await mem.get("/leaderboard"), 200).games.find((g) => g.id === roundId).winners, [], "nobody is 1st yet");
  expect(await org.put(`/games/${roundId}/results`, { places: { ["m" + orgId]: 2, ["m" + adminId]: 2, [m]: 1 } }), 200);
  // Mike's round was closed with everyone's: his phone can't send it again
  expect(await close(mem, roundId, m, 33), 400);
  assert.deepEqual(expect(await mem.get("/leaderboard"), 200).games.find((g) => g.id === roundId).winners, ["Mike"]);
});
await step("Reopening the round stops results changing and leaves the leaderboard; only an organiser can take out a player whose round is closed", async () => {
  expect(await mem.post(`/games/${roundId}/reopen-round`), FORBIDDEN);
  expect(await org.post(`/games/${roundId}/reopen-round`), 200);
  expect(await org.post(`/games/${roundId}/reopen-round`), 400);
  expect(await org.put(`/games/${roundId}/results`, { points: { ["m" + memId]: 30 } }), 400);
  let o = await roundGame(org);
  assert.deepEqual([o.game.roundClosed, o.results.length], [false, 4], "results so far stay");
  assert.ok(!expect(await mem.get("/rounds"), 200).rounds.some((g) => g.id === roundId), "an active round isn't a previous round");
  const lb = expect(await mem.get("/leaderboard"), 200);
  assert.deepEqual([lb.games.find((g) => g.id === roundId).roundClosed, lb.games.find((g) => g.id === roundId).winners], [false, []], "only previous rounds count");
  expect(await mem.put(`/games/${roundId}/booking`, { answer: "no" }), 400); // his own round is closed
  expect(await mem.put(`/games/${roundId}/booking`, { answer: "yes", cart: true }), 200); // a cart is fine
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { answer: "no" }), 200);
  expect(await org.put(`/games/${roundId}/bookings/${memId}`, { answer: "yes" }), 200);
  assert.deepEqual([(await roundGame(mem)).mine.roundClosed, (await roundGame(mem)).mine.sentPoints], [false, null]);
  expect(await org.patch("/games/" + soonId, { status: "cancelled" }), 200);
  expect(await close(mem, soonId, "m" + memId, 30), 400);
  for (const id of [roundId, soonId]) expect(await delGame(id), 200);
});

console.log("\nMembership, tee times and countbacks");
await step("Organisers set each member's membership: full member to start with, waiting to join or guest member", async () => {
  assert.ok(expect(await org.get("/members"), 200).members.every((m) => m.membership === "full"), "everyone starts as a full member");
  assert.equal(expect(await org.patch("/members/" + memId, { membership: "waiting" }), 200).member.membership, "waiting");
  for (const bad of ["Full", "", null, 1, "visitor"]) expect(await org.patch("/members/" + memId, { membership: bad }), 400);
  expect(await mem.patch("/members/" + memId, { membership: "full" }), FORBIDDEN);
  expect(await mem.put("/me", { membership: "full" }), 200); // a member can't change their own: it's ignored
  assert.equal(expect(await mem.get("/me"), 200).me.membership, "waiting");
  const gus = expect(await org.post("/members", { name: "Gus Guest", email: "gus@example.com", membership: "guest", sendEmail: false }), 200).member;
  assert.equal(gus.membership, "guest");
  expect(await org.post("/members", { name: "Bad Kind", email: "bad@example.com", membership: "visitor", sendEmail: false }), 400);
  expect(await admin.del("/members/" + gus.id), 200);
  expect(await org.patch("/members/" + memId, { membership: "full" }), 200);
});
await step("Events tee off from 6:00 am to 5:00 pm", async () => {
  for (const bad of ["05:55", "17:05", "23:00", "00:00"]) expect(await org.post("/games", { playDate: nzDate(5), teeTime: bad, format: "stableford" }), 400);
  const early = expect(await org.post("/games", { playDate: nzDate(5), teeTime: "06:00", format: "stableford" }), 200).game;
  const late = expect(await org.post("/games", { playDate: nzDate(5), teeTime: "17:00", format: "stableford" }), 200).game;
  expect(await org.patch("/games/" + early.id, { teeTime: "05:30" }), 400);
  expect(await org.patch("/games/" + early.id, { name: "Early", teeTime: "06:00" }), 200);
  expect(await org.patch("/games/" + early.id, { teeTime: "" }), 200); // no tee time is fine
  for (const g of [early, late]) expect(await delGame(g.id), 200);
});
await step("An event plays from one tee unless a player's tee is changed in the line-up, and can add singles match play and its own handicap allowance", async () => {
  const courses = expect(await org.get("/courses"), 200).courses;
  const wainui = courses.find((c) => c.name === "Wainui"), other = courses.find((c) => c.name !== "Wainui" && c.tees.length);
  assert.ok(wainui && other, "Wainui and another course are on the list");
  const plain = expect(await org.post("/games", { playDate: nzDate(3), format: "stableford" }), 200).game;
  assert.deepEqual([plain.tee, plain.matchPlay, plain.allowance], ["", false, null], "left out: the course's usual tee, no singles and the 100% default");
  expect(await org.put(`/games/${plain.id}/bookings/${memId}`, { answer: "yes" }), 200);
  assert.equal(expect(await org.get(`/games/${plain.id}/lineup`), 200).players.find((p) => p.key === "m" + memId).tee, "59", "no event tee: Wainui's usual tee");
  const g = expect(await org.post("/games", { playDate: nzDate(3), format: "stableford", courseId: wainui.id, tee: "50W", matchPlay: true, allowance: 100 }), 200).game;
  assert.deepEqual([g.tee, g.matchPlay, g.allowance], ["50W", true, 100]);
  for (const bad of [101, -5, 92.5, "lots"]) expect(await org.post("/games", { playDate: nzDate(3), format: "stableford", allowance: bad }), 400);
  expect(await org.post("/games", { playDate: nzDate(3), format: "stableford", courseId: wainui.id, tee: "XX" }), 400);
  expect(await org.post("/games", { playDate: nzDate(3), format: "stableford", matchPlay: "yes" }), 400);
  expect(await org.put(`/games/${g.id}/bookings/${memId}`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${g.id}/bookings/${orgId}`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${g.id}/bookings/${orgId}`, { tee: "55" }), 200);
  const gst = expect(await org.post(`/games/${g.id}/guests`, { name: "Tee guest" }), 200).guest;
  let l = expect(await org.get(`/games/${g.id}/lineup`), 200);
  const teeOf = (key) => l.players.find((p) => p.key === key).tee;
  assert.deepEqual([teeOf("m" + memId), teeOf("m" + orgId), teeOf("g" + gst.id)], ["50W", "55", "50W"], "the event's tee, Olivia's own tee, and the guest on the event's tee");
  assert.deepEqual([l.game.tee, l.game.matchPlay, l.game.allowance], ["50W", true, 100], "the scoring app gets the event's tee, singles and allowance");
  // Another course has other tees: the event's tee goes back to empty unless one is sent
  assert.equal(expect(await org.patch("/games/" + g.id, { courseId: other.id }), 200).game.tee, "");
  assert.equal(expect(await org.patch("/games/" + g.id, { tee: other.tees[0].id }), 200).game.tee, other.tees[0].id);
  expect(await org.patch("/games/" + g.id, { tee: "not a tee" }), 400);
  assert.equal(expect(await org.patch("/games/" + g.id, { name: "Renamed" }), 200).game.tee, other.tees[0].id, "left out, the tee stays");
  assert.equal(expect(await org.patch("/games/" + g.id, { matchPlay: false }), 200).game.matchPlay, false);
  assert.equal(expect(await org.patch("/games/" + g.id, { name: "Renamed again" }), 200).game.allowance, 100, "left out, the allowance stays");
  assert.equal(expect(await org.patch("/games/" + g.id, { allowance: "" }), 200).game.allowance, null, "empty: back to the 100% default");
  expect(await mem.patch("/games/" + g.id, { allowance: 80 }), 400);
  for (const id of [plain.id, g.id]) expect(await delGame(id), 200);
});
await step("Players level on points are placed on a countback of the cards the phones sent: the last 9, 6, 3 and last hole", async () => {
  const gid = expect(await org.post("/games", { name: "Countback day", playDate: nzDate(0), format: "stableford" }), 200).game.id;
  for (const who of [orgId, adminId, memId]) expect(await org.put(`/games/${gid}/bookings/${who}`, { answer: "yes" }), 200);
  const closeHp = (key, hp) => org.post(`/games/${gid}/rounds/${key}/close`, { holes: card(), points: 36, holePoints: hp });
  for (const bad of [Array(18).fill(1), Array(17).fill(2), [...Array(16).fill(2), 6, -2], [...Array(16).fill(2), 2.5, 1.5], "2,2", [...Array(17).fill(2), "2"]]) {
    expect(await closeHp("m" + orgId, bad), 400);
  }
  // All on 36 points. Olivia: 1 on hole 1 and 3 on the last (last 9: 19). Fran: 2 on every hole (18). Mike: 3 on hole 1 and 1 on hole 10 (17).
  expect(await closeHp("m" + orgId, [1, ...Array(16).fill(2), 3]), 200);
  expect(await closeHp("m" + adminId, Array(18).fill(2)), 200);
  expect(await closeHp("m" + memId, [3, ...Array(8).fill(2), 1, ...Array(8).fill(2)]), 200);
  expect(await org.post(`/games/${gid}/close-round`), 200);
  let o = expect(await org.get("/games/" + gid), 200);
  assert.deepEqual(o.results.map((r) => [r.name, r.points, r.place, r.tieBroken]), [["Olivia", 36, 1, true], ["Fran", 36, 2, true], ["Mike", 36, 3, true]]);
  assert.deepEqual(o.bookings.filter((b) => b.answer === "yes").map((b) => [b.name, b.tie.countback.slice(0, 4)]), [["Fran", [18, 12, 6, 2]], ["Mike", [17, 12, 6, 2]], ["Olivia", [19, 13, 7, 3]]]);
  assert.ok(!("hole_points" in o.results[0]) && !("tie" in o.results[0]), "the cards' points stay on the server");
  assert.deepEqual(expect(await mem.get("/rounds"), 200).rounds.find((g) => g.id === gid).winners, ["Olivia"]);
  assert.deepEqual(expect(await mem.get("/leaderboard"), 200).games.find((g) => g.id === gid).winners, ["Olivia"]);
  // Points changed by an organiser no longer match the card, so there's no countback for them: Mike on 36 is now alone
  expect(await org.put(`/games/${gid}/results`, { points: { ["m" + adminId]: 35 } }), 200);
  o = expect(await org.get("/games/" + gid), 200);
  assert.deepEqual(o.results.map((r) => [r.name, r.place]), [["Olivia", 1], ["Mike", 2], ["Fran", 3]]);
  expect(await org.put(`/games/${gid}/results`, { points: { ["m" + adminId]: 36 } }), 200);
  // A card closed without the points on each hole (an older phone): nobody on those points is split, so all three share 1st
  expect(await org.post(`/games/${gid}/reopen-round`), 200);
  expect(await org.post(`/games/${gid}/rounds/m${memId}/reopen`), 200);
  expect(await org.post(`/games/${gid}/rounds/m${memId}/close`, { holes: card(), points: 36 }), 200);
  expect(await org.post(`/games/${gid}/close-round`), 200);
  o = expect(await org.get("/games/" + gid), 200);
  assert.deepEqual(o.results.map((r) => [r.name, r.place, r.tieBroken]), [["Fran", 1, false], ["Mike", 1, false], ["Olivia", 1, false]]);
  assert.equal(o.bookings.find((b) => b.memberId === memId).tie.countback, null);
  expect(await delGame(gid), 200);
});

await step("Scores can't be sent before the round can start (the day before, at the tee time)", async () => {
  const gid = expect(await org.post("/games", { name: "Too soon", playDate: nzDate(3), format: "stableford" }), 200).game.id;
  expect(await org.put(`/games/${gid}/bookings/${orgId}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${gid}/scores`, { changes: [{ key: "m" + orgId, hole: 1, score: "4" }] }), 400);
  expect(await org.post(`/games/${gid}/scores`, { changes: [] }), 200); // reading them is fine
  expect(await delGame(gid), 200);
});
await step("Scores are shared between the phones in a game: each sends its changes and gets every score back", async () => {
  const gid = expect(await org.post("/games", { name: "Shared scores", playDate: nzDate(0), format: "stableford" }), 200).game.id;
  const send = (who, changes) => who.post(`/games/${gid}/scores`, { changes });
  expect(await send(mem, []), FORBIDDEN); // not playing yet
  // Olivia and Mike in match 1, Fran in match 2
  for (const [id, team, matchNo] of [[orgId, "blue", 1], [memId, "red", 1], [adminId, "blue", 2]]) {
    expect(await org.put(`/games/${gid}/bookings/${id}`, { answer: "yes" }), 200);
    expect(await org.put(`/games/${gid}/bookings/${id}`, { team, matchNo }), 200);
  }
  const M = "m" + memId, O = "m" + orgId, F = "m" + adminId;
  for (const bad of [[{ key: M, hole: 1, score: "16" }], [{ key: M, hole: 19, score: "4" }], [{ key: "x1", hole: 1, score: "4" }], [{ key: M, hole: "1", score: "4" }], [{ key: M, hole: 1, score: 4 }], [null], "4"]) {
    expect(await send(mem, bad), 400);
  }
  // Mike scores his group; Fran is in another group, so his score for her is left out
  let d = expect(await send(mem, [{ key: M, hole: 1, score: "4" }, { key: O, hole: 1, score: "5" }, { key: F, hole: 1, score: "3" }, { key: "T1A", hole: 1, score: "6" }, { key: "T2A", hole: 1, score: "6" }]), 200);
  assert.deepEqual([d.saved, d.refused], [3, 2]);
  assert.equal(d.roundClosed, false, "the round is still being played");
  // Another phone (the organiser's) sees them, and adds Fran's
  d = expect(await send(org, [{ key: F, hole: 1, score: "3" }, { key: F, hole: 2, score: "12" }]), 200);
  assert.deepEqual([d.scores[M][0], d.scores[O][0], d.scores.T1A[0], d.scores[F].slice(0, 3)], ["4", "5", "6", ["3", "12", ""]]);
  assert.equal(d.scores[M].length, 18);
  // A change, and a cleared hole, reach every phone
  expect(await send(mem, [{ key: O, hole: 1, score: "" }, { key: M, hole: 1, score: "5" }, { key: M, hole: 1, score: "6" }]), 200);
  d = expect(await mem.get(`/games/${gid}/scores`), 200);
  assert.deepEqual([d.scores[M][0], d.scores[O]], ["6", undefined], "the last change to a hole counts; a player without scores has none");
  // A closed round's scores stay as they were closed; once the round is closed for everyone, none change
  expect(await close(org, gid, M, 36), 200);
  assert.equal(expect(await send(mem, [{ key: M, hole: 2, score: "4" }]), 200).refused, 1);
  expect(await org.post(`/games/${gid}/close-round`), 200);
  d = expect(await send(org, [{ key: F, hole: 3, score: "4" }]), 200);
  assert.deepEqual([d.refused, d.scores[F][2], d.roundClosed], [1, "", true], "closed for everyone: the phones stop asking");
  assert.equal(expect(await mem.get(`/games/${gid}/scores`), 200).roundClosed, true);
  // Someone who isn't playing can't send them
  expect(await org.post(`/games/${gid}/reopen-round`), 200);
  assert.equal(expect(await send(org, []), 200).roundClosed, false, "made active again: the phones ask again");
  expect(await org.put(`/games/${gid}/bookings/${memId}`, { answer: "no" }), 200);
  expect(await send(mem, []), FORBIDDEN);
  expect(await delGame(gid), 200);
});

await step("Everyone signed in can watch a round in play: it shows as in play, and every group's scores and the line-up can be read", async () => {
  const gid = expect(await org.post("/games", { name: "Watching", playDate: nzDate(0), format: "stableford" }), 200).game.id;
  // Olivia and Fran in group 1 and 2; Mike isn't playing
  for (const [id, team, matchNo] of [[orgId, "blue", 1], [adminId, "blue", 2]]) {
    expect(await org.put(`/games/${gid}/bookings/${id}`, { answer: "yes" }), 200);
    expect(await org.put(`/games/${gid}/bookings/${id}`, { team, matchNo }), 200);
  }
  const O = "m" + orgId, F = "m" + adminId;
  assert.equal(expect(await mem.get("/games"), 200).games.find((g) => g.id === gid).scoring, null, "no scores yet: not in play");
  expect(await org.post(`/games/${gid}/scores`, { changes: [{ key: O, hole: 1, score: "4" }, { key: O, hole: 2, score: "5" }, { key: F, hole: 1, score: "5" }] }), 200);
  // Every member sees it's in play, in the list and on the event
  assert.equal(expect(await mem.get("/games"), 200).games.find((g) => g.id === gid).scoring.cards, 2);
  assert.equal(expect(await mem.get("/games/" + gid), 200).scoring.thru, 2);
  // Mike reads every group's scores and, for watching, the line-up; he still can't send scores or load it to score
  assert.deepEqual(Object.keys(expect(await mem.get(`/games/${gid}/scores`), 200).scores).sort(), [F, O].sort());
  const lu = expect(await mem.get(`/games/${gid}/lineup?watch=1`), 200);
  assert.deepEqual([lu.players.map((p) => p.key).sort(), lu.you.key], [[F, O].sort(), "m" + memId]);
  expect(await mem.get(`/games/${gid}/lineup`), FORBIDDEN);
  expect(await mem.post(`/games/${gid}/scores`, { changes: [] }), FORBIDDEN);
  expect(await stranger.get(`/games/${gid}/scores`), 401);
  // Closed for everyone: no longer in play
  expect(await org.post(`/games/${gid}/close-round`), 200);
  assert.equal(expect(await mem.get("/games"), 200).games.find((g) => g.id === gid).scoring, null);
  assert.equal(expect(await mem.get(`/games/${gid}/scores`), 200).roundClosed, true);
  expect(await delGame(gid), 200);
});

await step("An event can have divisions by handicap: the overall winner, each member's place in their division, and a leaderboard for each division", async () => {
  for (const divisions of [[{ name: "" }], [{ name: "A", from: "20", to: "10" }], [{ name: "A" }, { name: "a" }], [{ name: "A", to: "60" }],
    Array.from({ length: 9 }, (_, i) => ({ name: "D" + i })), "A"]) expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", divisions }), 400);
  const before = new Map(expect(await org.get("/members"), 200).members.map((m) => [m.id, m.handicapIndex]));
  for (const [id, index] of [[orgId, "10"], [adminId, "25"], [memId, "16"]]) expect(await admin.patch("/members/" + id, { handicapIndex: index }), 200);
  const g = expect(await org.post("/games", { name: "Divisions day", playDate: nzDate(0), format: "stableford",
    divisions: [{ name: "Division A", to: "18.0" }, { name: "Division B", from: "18.1" }] }), 200).game;
  assert.deepEqual(g.divisions, [{ name: "Division A", from: null, to: "18" }, { name: "Division B", from: "18.1", to: null }]);
  const plain = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford" }), 200).game;
  assert.deepEqual(plain.divisions, [], "none unless the form sends them");
  expect(await delGame(plain.id), 200);
  for (const id of [orgId, adminId, memId]) expect(await org.put(`/games/${g.id}/bookings/${id}`, { answer: "yes" }), 200);
  const gus = expect(await org.post(`/games/${g.id}/guests`, { name: "Gus", handicapIndex: "5" }), 200).guest.id;
  // Fran 38 (index 25, Division B), Olivia 36 (10, A), Mike 30 (16, A); Gus the guest 40
  for (const [key, points] of [["m" + orgId, 36], ["m" + adminId, 38], ["m" + memId, 30], ["g" + gus, 40]]) expect(await close(org, g.id, key, points), 200);
  // Mike's index goes up after his round is closed: he stays in the division he played in
  expect(await admin.patch("/members/" + memId, { handicapIndex: "20" }), 200);
  expect(await org.post(`/games/${g.id}/close-round`), 200);
  const o = expect(await mem.get("/games/" + g.id), 200);
  assert.deepEqual(o.results.map((r) => [r.name, r.place, r.division, r.divisionPlace]),
    [["Fran", 1, "Division B", 1], ["Olivia", 2, "Division A", 1], ["Mike", 3, "Division A", 2], ["Gus", null, "", null]]);
  const res = (name) => o.results.find((r) => r.name === name);
  assert.equal(res("Olivia").divisionChamps, res("Fran").champs, "1st in a division earns the points for 1st");
  assert.equal(res("Mike").divisionChamps, res("Olivia").champs, "2nd in a division earns the points for 2nd");
  assert.ok(!("index" in res("Mike")), "the index stays on the server");
  const r = expect(await mem.get("/rounds"), 200).rounds.find((x) => x.id === g.id);
  assert.deepEqual(r.divisionWinners, [{ name: "Division A", winners: ["Olivia"], winningPoints: 36 }, { name: "Division B", winners: ["Fran"], winningPoints: 38 }]);
  assert.deepEqual(r.mine, { place: 3, points: 30, division: "Division A", divisionPlace: 2 });
  const lb = expect(await mem.get("/leaderboard"), 200);
  assert.deepEqual(lb.divisions.map((d) => [d.name, d.players.map((p) => [p.name, p.games, p.total, p.me])]),
    [["Division A", [["Olivia", 1, res("Olivia").divisionChamps, false], ["Mike", 1, res("Mike").divisionChamps, true]]], ["Division B", [["Fran", 1, res("Fran").champs, false]]]]);
  assert.ok(!("memberId" in lb.divisions[0].players[0]));
  assert.deepEqual(lb.games.find((x) => x.id === g.id).divisionWinners.map((x) => x.winners), [["Olivia"], ["Fran"]]);
  // Saving the event without its divisions keeps them; an empty list takes them away, and everyone is placed together
  // (the round is made active to change the event, then closed again)
  expect(await org.post(`/games/${g.id}/reopen-round`), 200);
  assert.equal(expect(await org.patch("/games/" + g.id, { notes: "Prizegiving after" }), 200).game.divisions.length, 2);
  expect(await org.patch("/games/" + g.id, { divisions: [] }), 200);
  expect(await org.post(`/games/${g.id}/close-round`), 200);
  assert.ok(expect(await org.get("/games/" + g.id), 200).results.every((x) => x.division === "" && x.divisionPlace === null));
  assert.deepEqual(expect(await mem.get("/leaderboard"), 200).divisions, []);
  for (const [id, index] of before) if ([orgId, adminId, memId].includes(id)) expect(await admin.patch("/members/" + id, { handicapIndex: index ?? "" }), 200);
  expect(await delGame(g.id), 200);
});

console.log("\nMy details");
await step("A member updates their own handicap, suburb, company and title", async () => {
  const d = expect(await mem.put("/me", { handicapIndex: "+1.2", suburb: "Riverhead", company: "", title: "Retired" }), 200);
  assert.equal(d.me.handicapIndex, "+1.2"); assert.equal(d.me.phone, "022 123 4567");
  assert.deepEqual([d.me.suburb, d.me.company, d.me.title], ["Riverhead", "", "Retired"]);
  assert.equal(expect(await mem.put("/me", { phone: "022 123 4567" }), 200).me.suburb, "Riverhead", "left out, they stay");
});
await step("A member can't take someone else’s username", async () => { expect(await mem.put("/me", { username: "Olivia" }), 409); });
await step("Changing a password needs the current one", async () => { expect(await mem.post("/me/password", { current: "wrong-one", password: "newpass123" }), 400); });
await step("Changing a password signs out the member’s other phones, and sign-in links not used yet stop working", async () => {
  const unused = tokenOf(expect(await org.post(`/members/${memId}/signin-link`), 200).link, "link");
  expect(await mem.post("/me/password", { current: "mikepass1", password: "newpass123" }), 200);
  assert.equal(expect(await mem2.get("/status"), 200).me, null, "other phone still signed in");
  assert.equal(expect(await mem.get("/status"), 200).me.name, "Mike", "this phone was signed out");
  expect(await new Person().post("/signin", { token: unused }), 400);
});
await step("An organiser without a password can add one and sign in with it", async () => {
  expect(await org.post("/me/password", { password: "orgpass99" }), 200);
  expect(await new Person().post("/login", { login: "olivia", password: "orgpass99" }), 200);
});

console.log("\nForgotten passwords");
await step("Status says whether the browser sent a sign-in: none, one the server doesn't know, or a good one", async () => {
  assert.equal(expect(await new Person().get("/status"), 200).session, "none");
  assert.equal(expect(await new Person().call("GET", "/status", null, { cookie: "wainui_session=" + "x".repeat(43) }), 200).session, "unknown");
  assert.equal(expect(await org.get("/status"), 200).session, "ok");
});
await step("A sign-in link lets a member set a new password without the old one, once, and only their own", async () => {
  const signIn = async (p, id) => expect(await p.post("/signin", { token: tokenOf(expect(await admin.post(`/members/${id}/signin-link`), 200).link, "link") }), 200);
  const phone = new Person(), s = await signIn(phone, memId);
  assert.ok(s.reset, "no reset sent");
  expect(await phone.post("/me/password", { password: "forgot123" }), 400); // without the reset, the current password is needed
  expect(await phone.post("/me/password", { password: "short", reset: s.reset }), 400); // too short: the reset isn't used up
  const other = await signIn(new Person(), orgId);
  expect(await phone.post("/me/password", { password: "forgot123", reset: other.reset }), 400); // someone else's
  expect(await phone.post("/me/password", { password: "forgot123", reset: s.reset }), 200);
  expect(await new Person().post("/login", { login: "mike", password: "forgot123" }), 200);
  expect(await phone.post("/me/password", { password: "again1234", reset: s.reset }), 400); // used
  expect(await mem.post("/login", { login: "mike", password: "forgot123" }), 200); // the new password signed out his other phones
});
await step("Admin recovery needs ADMIN_RECOVERY_KEY in Netlify; with it, the admin signs in, ready to set a new password", async () => {
  const key = process.env.ADMIN_RECOVERY_KEY || "", p = new Person();
  if (key.length < 16) {
    const r = expect(await p.post("/recover", { login: "fran", key: "not the key at all" }), 400);
    assert.match(r.error, /ADMIN_RECOVERY_KEY/);
    assert.equal(p.cookie, "", "signed in without the key");
    console.log("        (ADMIN_RECOVERY_KEY isn’t given to the test, so only the refusal was checked)");
    return;
  }
  expect(await p.post("/recover", { login: "fran", key: key + "x" }), 400);
  expect(await p.post("/recover", { login: "olivia", key }), 400); // an organiser isn't the admin
  assert.equal(p.cookie, "", "signed in with a wrong key");
  const d = expect(await p.post("/recover", { login: "Fran@Example.com", key }), 200);
  assert.equal(d.me.role, "admin"); assert.ok(d.reset, "no reset sent");
  assert.equal(expect(await p.get("/status"), 200).me.name, "Fran");
  expect(await p.post("/me/password", { password: "new horse 2", reset: d.reset }), 200);
  expect(await admin.post("/login", { login: "fran", password: "new horse 2" }), 200);
  expect(await admin.post("/me/password", { current: "new horse 2", password: "correct horse" }), 200); // back as it was
});

console.log("\nWhen members can say Yes, and when a round can start");
await step("Bookings open the day after the event before (not a cancelled or golf tour event); members can't answer before, can change a No to Yes after", async () => {
  // Far ahead, so the other steps' events don't come between them
  const first = expect(await org.post("/games", { playDate: "2032-03-10", teeTime: "08:30", format: "stableford" }), 200).game;
  const next = expect(await org.post("/games", { playDate: "2032-04-14", teeTime: "08:30", format: "stableford" }), 200).game;
  assert.equal(next.bookingsOpenOn, "2032-03-11"); // the day after 10 March
  const off = expect(await org.post("/games", { playDate: "2032-04-01", format: "stableford" }), 200).game;
  assert.equal(expect(await mem.get(`/games/${next.id}`), 200).game.bookingsOpenOn, "2032-04-02"); // now the event before is 1 April
  expect(await org.patch("/games/" + off.id, { status: "cancelled" }), 200);
  const tour = expect(await org.post("/games", { playDate: "2032-04-07", format: "stableford", tour: true }), 200).game;
  assert.equal(tour.bookingsOpenOn, null); // members answer a golf tour event any time
  assert.equal(expect(await mem.get(`/games/${next.id}`), 200).game.bookingsOpenOn, "2032-03-11"); // cancelled and tour events don't count
  assert.match(expect(await mem.put(`/games/${next.id}/booking`, { answer: "yes" }), 400).error, /open on .*day after the event before/);
  assert.match(expect(await mem.put(`/games/${next.id}/booking`, { answer: "no" }), 400).error, /open on/); // No waits too (the owner's rule)
  expect(await org.put(`/games/${next.id}/bookings/${memId}`, { answer: "yes" }), 200); // an organiser can still put them in
  expect(await mem.put(`/games/${next.id}/booking`, { answer: "no" }), 400); // ... and the member still can't answer before then
  expect(await mem.put(`/games/${tour.id}/booking`, { answer: "yes" }), 200);
  // Today's event: the event before it was on an earlier day, so it's open; a No can change to Yes
  const today = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford" }), 200).game;
  assert.ok(!today.bookingsOpenOn || today.bookingsOpenOn <= nzDate(0));
  expect(await mem.put(`/games/${today.id}/booking`, { answer: "no" }), 200);
  expect(await mem.put(`/games/${today.id}/booking`, { answer: "yes" }), 200); // changed their mind after a No
  assert.equal(expect(await mem.get(`/games/${today.id}`), 200).mine.answer, "yes");
  for (const id of [first.id, next.id, off.id, tour.id, today.id]) expect(await delGame(id), 200);
});
await step("Each event says when its round can be started: the day before, at the tee time, New Zealand time", async () => {
  const summer = expect(await org.post("/games", { playDate: "2030-12-14", teeTime: "08:30", format: "stableford" }), 200).game;
  assert.equal(summer.startsFrom, "2030-12-12T19:30:00.000Z"); // 8:30 am on Friday 13 December, in daylight saving
  const winter = expect(await org.post("/games", { playDate: "2030-07-13", format: "stableford" }), 200).game;
  assert.equal(winter.startsFrom, "2030-07-11T12:00:00.000Z"); // from midnight on Friday 12 July: there's no tee time
  const change = expect(await org.post("/games", { playDate: "2030-04-07", teeTime: "07:00", format: "stableford" }), 200).game;
  assert.equal(change.startsFrom, "2030-04-05T18:00:00.000Z"); // 7 am on Saturday 6 April, the day before daylight saving ends
  for (const id of [summer.id, winter.id, change.id]) expect(await delGame(id), 200);
});

console.log("\nPast results from a spreadsheet");
// In 2001, so no other game is on that year's leaderboard
const past = (extra = {}) => [
  { date: "2001-03-04", course: "wainui", major: true, results: [
    { row: 2, name: "Fran", place: 1 }, { row: 3, name: " MIKE ", place: 2 }, { row: 4, name: "Nobody Here", place: 3, ...extra },
    { row: 5, name: "Olivia", place: "x" }, { row: 6, name: "fran", place: 4 }, { row: 7, name: "Renee", place: 5 }] },
  { date: "2001-04-01", course: "Formosa", results: [{ row: 8, name: "Olivia", place: 1 }] },
  { date: "2099-01-01", course: "Formosa", results: [{ row: 9, name: "Olivia", place: 1 }] },
  { date: "2001-03-04", course: "Wainui", results: [{ row: 10, name: "Olivia", place: 1 }] },
  { date: "4 March", course: "Wainui", results: [{ row: 11, name: "Olivia", place: 1 }] }
];
let reneeId;
await step("A member can't add past results", async () => { expect(await mem.post("/rounds/import", { events: past() }), FORBIDDEN); });
await step("Checking past results finds the members (ignoring capitals, spaces and accents), the course, and what to fix, and adds nothing", async () => {
  reneeId = expect(await admin.post("/members", { name: "Renée", email: "renee@example.com" }), 200).member.id;
  const d = expect(await org.post("/rounds/import", { events: past() }), 200);
  const [wainui, formosa, future, twice, badDate] = d.events;
  assert.equal(wainui.course, "Wainui"); assert.ok(wainui.courseId, "Wainui is on the list of courses"); assert.equal(wainui.major, true); assert.equal(wainui.existing, null);
  assert.deepEqual(wainui.results.map((r) => [r.row, r.status, r.memberName]),
    [[2, "ok", "Fran"], [3, "ok", "Mike"], [4, "choose", ""], [5, "problem", ""], [6, "problem", ""], [7, "ok", "Renée"]]);
  assert.match(wainui.results[3].why, /position/); assert.match(wainui.results[4].why, /row 2/);
  assert.equal(formosa.courseId, null); assert.equal(formosa.why, ""); assert.equal(formosa.major, false);
  assert.match(future.why, /hasn’t happened/); assert.match(twice.why, /another event/); assert.match(badDate.why, /date/);
  assert.ok(d.members.some((m) => m.name === "Olivia"));
  assert.equal(expect(await org.get("/rounds?year=2001"), 200).rounds.length, 0);
});
await step("Adding them makes closed Stableford events with each member's position, on the leaderboard straight away", async () => {
  const d = expect(await org.post("/rounds/import", { events: past({ memberId: orgId }).slice(0, 2), add: true }), 200);
  assert.equal(d.added, 2); assert.equal(d.results, 5);
  const rounds = expect(await mem.get("/rounds?year=2001"), 200).rounds;
  assert.deepEqual(rounds.map((r) => [r.playDate, r.course, r.major, r.format, r.status, r.roundClosed, r.members, r.given]),
    [["2001-04-01", "Formosa", false, "stableford", "closed", true, 1, 1], ["2001-03-04", "Wainui", true, "stableford", "closed", true, 4, 4]]);
  assert.deepEqual(rounds[1].mine, { place: 2, points: null });
  const lb = expect(await mem.get("/leaderboard?year=2001"), 200);
  // Olivia: 3rd in a Major (210) and 1st in a normal game (500); Fran: 1st in a Major (600); Mike: 2nd in a Major (330)
  assert.deepEqual(lb.players.map((p) => [p.name, p.games, p.total, p.qualified]),
    [["Olivia", 2, 710, false], ["Fran", 1, 600, false], ["Mike", 1, 330, false], ["Renée", 1, 120, false]]);
});
await step("Removing a member keeps what they played: they leave the members list, but their results stay on the leaderboard, and the admin can bring them back", async () => {
  expect(await org.del("/members/" + reneeId), FORBIDDEN);
  expect(await admin.del("/members/" + reneeId), 200);
  assert.ok(!expect(await org.get("/members"), 200).members.some((m) => m.id === reneeId), "not listed any more");
  assert.ok(expect(await mem.get("/leaderboard?year=2001"), 200).players.some((p) => p.name === "Renée" && p.total === 120), "still on the leaderboard");
  // Not managed or added to anything any more, and not removed twice
  expect(await admin.patch("/members/" + reneeId, { name: "Renée B" }), NOT_FOUND);
  expect(await admin.post(`/members/${reneeId}/invite`), NOT_FOUND);
  expect(await admin.del("/members/" + reneeId), NOT_FOUND);
  // Their email is free for someone new, who doesn't get their results
  const again = expect(await admin.post("/members", { name: "Renée New", email: "renee@example.com" }), 200).member;
  assert.notEqual(again.id, reneeId);
  assert.ok(expect(await mem.get("/leaderboard?year=2001"), 200).players.every((p) => p.name !== "Renée New"));
  // The admin sees the removed members and can bring one back, but not while someone else uses their email
  expect(await org.get("/members?removed=1"), FORBIDDEN);
  const gone = expect(await admin.get("/members?removed=1"), 200).members.find((m) => m.id === reneeId);
  assert.deepEqual([gone.status, gone.removedOn, gone.fullUntil], ["removed", nzDate(0), nzDate(0)]);
  expect(await org.post(`/members/${reneeId}/restore`), FORBIDDEN);
  assert.match(expect(await admin.post(`/members/${reneeId}/restore`), 409).error, /renee@example\.com/);
  expect(await admin.del("/members/" + again.id), 200);
  // Back as she was (invited: she never set up), her full membership no longer ended, listed again with her results
  const back = expect(await admin.post(`/members/${reneeId}/restore`), 200).member;
  assert.deepEqual([back.status, back.fullUntil, back.removedOn], ["invited", "", ""]);
  assert.ok(expect(await org.get("/members"), 200).members.some((m) => m.id === reneeId));
  assert.ok(!expect(await admin.get("/members?removed=1"), 200).members.some((m) => m.id === reneeId));
  expect(await admin.post(`/members/${reneeId}/restore`), 400);
  assert.ok(expect(await mem.get("/leaderboard?year=2001"), 200).players.some((p) => p.name === "Renée" && p.total === 120));
  expect(await admin.del("/members/" + reneeId), 200);
});
await step("The same results again are already in the app, and nothing is added twice", async () => {
  const d = expect(await org.post("/rounds/import", { events: past({ memberId: orgId }).slice(0, 2), add: true }), 200);
  assert.deepEqual(d.events.map((e) => !!e.existing), [true, true]); assert.equal(d.added, 0);
  const rounds = expect(await org.get("/rounds?year=2001"), 200).rounds;
  assert.equal(rounds.length, 2);
  for (const r of rounds) expect(await delGame(r.id), 200);
});

console.log("\nThe final game of the year and its handicap adjustments");
// In 2002, so no other game is on that year's leaderboard
let finalId;
const adjusted = async (year) => Object.fromEntries(expect(await mem.get("/leaderboard?year=" + year), 200).players.map((p) => [p.name, p.adjust]));
await step("The adjustments table: 4, 3, 3, 2, 2, 2, 1, 1, 1, 1 to start with; only organisers change it, for that year and later ones (2099, so no real year uses it)", async () => {
  const d = expect(await mem.get("/adjust-table/2002"), 200);
  assert.equal(d.fromYear, 2000); assert.deepEqual(d.places.map((x) => x.strokes), [4, 3, 3, 2, 2, 2, 1, 1, 1, 1]); assert.equal(d.final, null);
  expect(await mem.put("/adjust-table/2099", { places: [{ strokes: 5 }] }), FORBIDDEN);
  expect(await org.put("/adjust-table/2099", { places: [{ strokes: 19 }] }), 400);
  expect(await org.put("/adjust-table/2099", { places: [{ strokes: "x" }] }), 400);
  expect(await org.put("/adjust-table/2099", { places: [] }), 400);
  expect(await org.put("/adjust-table/2099", { places: [{ strokes: 5 }, { strokes: "3" }] }), 200);
  const later = expect(await mem.get("/adjust-table/2100"), 200);
  assert.equal(later.fromYear, 2099); assert.deepEqual(later.places.map((x) => x.strokes), [5, 3]);
  assert.equal(expect(await mem.get("/adjust-table/2002"), 200).fromYear, 2000);
});
await step("Qualified members get strokes for their rank, from the leaderboard before the final game", async () => {
  // Five events: Fran 1st, Mike 2nd and Olivia 3rd in each, so all three qualify in that order
  const events = ["02-01", "03-01", "04-01", "05-01", "06-01"].map((md) => ({ date: "2002-" + md, course: "Wainui",
    results: [{ row: 2, name: "Fran", place: 1 }, { row: 3, name: "Mike", place: 2 }, { row: 4, name: "Olivia", place: 3 }] }));
  assert.equal(expect(await org.post("/rounds/import", { events, add: true }), 200).added, 5);
  assert.deepEqual(await adjusted(2002), { Fran: 4, Mike: 3, Olivia: 3 });
  const d = expect(await mem.get("/adjust-table/2002"), 200);
  assert.deepEqual(d.players.map((p) => [p.name, p.place, p.strokes]), [["Fran", 1, 4], ["Mike", 2, 3], ["Olivia", 3, 3]]);
});
await step("An organiser marks one event a year as the final game; its line-up gives each member their extra strokes", async () => {
  const g = expect(await org.post("/games", { name: "Final", playDate: "2002-12-01", format: "stableford", final: true }), 200).game;
  finalId = g.id; assert.equal(g.final, true);
  const other = expect(await org.post("/games", { playDate: "2002-11-01", format: "stableford" }), 200).game;
  assert.equal(other.final, false);
  const refused = expect(await org.patch("/games/" + other.id, { final: true }), 400);
  assert.match(refused.error, /already the final game of 2002/);
  expect(await org.patch("/games/" + other.id, { final: "yes" }), 400);
  expect(await delGame(other.id), 200);
  assert.deepEqual(expect(await mem.get("/leaderboard?year=2002"), 200).final, { id: finalId, name: "Final", playDate: "2002-12-01" });
  expect(await org.put(`/games/${finalId}/bookings/${memId}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${finalId}/guests`, { name: "Gail Guest", handicapIndex: "10" }), 200);
  const lu = expect(await org.get(`/games/${finalId}/lineup`), 200);
  assert.equal(lu.game.final, true);
  assert.deepEqual(lu.players.map((p) => [p.name, p.adjust]), [["Mike", 3], ["Gail Guest", 0]]);
});
await step("Only games before the final count: moved to April, nobody has qualified yet, so nobody gets strokes", async () => {
  expect(await org.patch("/games/" + finalId, { playDate: "2002-04-15" }), 200);
  assert.deepEqual(await adjusted(2002), { Fran: 0, Mike: 0, Olivia: 0 });
  assert.equal(expect(await org.get(`/games/${finalId}/lineup`), 200).players[0].adjust, 0);
  expect(await org.patch("/games/" + finalId, { final: false }), 200);
  assert.equal(expect(await org.get(`/games/${finalId}/lineup`), 200).players[0].adjust, 0, "a game that isn't the final has no adjustments");
  assert.equal(expect(await mem.get("/leaderboard?year=2002"), 200).final, null);
  assert.deepEqual(await adjusted(2002), { Fran: 4, Mike: 3, Olivia: 3 }, "without a final game, today's standings");
  expect(await delGame(finalId), 200);
  for (const r of expect(await org.get("/rounds?year=2002"), 200).rounds) expect(await delGame(r.id), 200);
});

console.log("\nMatch play knockout");
let ko, koIds = {};
const koDiv = (d, name) => d.divisions.find((x) => x.name === name);
const koNames = (d, name) => d.entries.filter((e) => e.divisionId === (koDiv(d, name) || {}).id).map((e) => e.name).sort();
const koRound = (d, name, r) => koDiv(d, name).rounds[r - 1].matches.map((m) => [m.a && m.a.name, m.b && m.b.name, m.winner, m.score]);
const koMatch = (d, name, r, slot) => koDiv(d, name).rounds[r - 1].matches[slot - 1].id;
await step("Only organisers set up a knockout; it starts with Division A up to 18.0 and Division B from 18.1", async () => {
  expect(await mem.post("/knockouts", { name: "Club knockout" }), FORBIDDEN);
  ko = expect(await org.post("/knockouts", { name: "Club knockout", year: 2026 }), 200);
  assert.deepEqual(ko.divisions.map((x) => [x.name, x.from, x.to, x.drawn]), [["Division A", null, "18", false], ["Division B", "18.1", null, false]]);
  assert.ok(expect(await mem.get("/knockouts?year=2026"), 200).knockouts.some((k) => k.id === ko.knockout.id), "members see it");
  expect(await stranger.get("/knockouts?year=2026"), 401);
});
await step("Members join a knockout themselves, and can leave it until they're in the draw", async () => {
  const k = expect(await org.post("/knockouts", { name: "Join test", year: 2026 }), 200);
  const id = k.knockout.id, open = k.divisions[0];
  // One division with no limits, so everyone with a Handicap Index is in it
  expect(await org.put(`/knockouts/${id}/divisions`, { divisions: [{ id: open.id, name: "Open" }] }), 200);
  expect(await stranger.post(`/knockouts/${id}/join`), 401);
  expect(await mem.post("/knockouts/999999/join"), NOT_FOUND);
  let d = expect(await mem.post(`/knockouts/${id}/join`), 200);
  const mine = d.entries.filter((e) => e.memberId === memId);
  assert.deepEqual([mine.length, d.already, mine[0].divisionId], [1, false, open.id], "the member is in, in the division their index fits");
  d = expect(await mem.post(`/knockouts/${id}/join`), 200);
  assert.deepEqual([d.already, d.entries.filter((e) => e.memberId === memId).length], [true, 1], "joining again changes nothing");
  d = expect(await mem.del(`/knockouts/${id}/join`), 200);
  assert.ok(!d.entries.some((e) => e.memberId === memId), "and they can leave");
  expect(await mem.del(`/knockouts/${id}/join`), NOT_FOUND);
  // Once the division's draw is made: no joining it, and nobody in the draw leaves it here
  const pip = expect(await org.post(`/knockouts/${id}/entries`, { name: "Pip", handicapIndex: "10" }), 200).added[0];
  const quin = expect(await org.post(`/knockouts/${id}/entries`, { name: "Quin", handicapIndex: "12" }), 200).added[0];
  expect(await org.post(`/knockouts/${id}/divisions/${open.id}/draw`, { byes: [] }), 200);
  assert.match(expect(await mem.post(`/knockouts/${id}/join`), 400).error, /draw for Open is already made/);
  expect(await org.del(`/knockouts/${id}/divisions/${open.id}/draw`), 200);
  expect(await org.del(`/knockouts/${id}/entries/${quin}`), 200);
  expect(await mem.post(`/knockouts/${id}/join`), 200);
  d = expect(await org.post(`/knockouts/${id}/divisions/${open.id}/draw`, { byes: [] }), 200);
  assert.deepEqual(koRound(d, "Open", 1).map((m) => m.slice(0, 2).sort()), [["Mike", "Pip"].sort()].map((x) => x.sort()), "the member who joined is in the draw");
  expect(await mem.del(`/knockouts/${id}/join`), 400);
  assert.ok(pip, "Pip was added");
  expect(await org.del(`/knockouts/${id}`), 200);
});
await step("The division winners play an overall final, which an organiser sets up", async () => {
  const k = expect(await org.post("/knockouts", { name: "Overall test", year: 2026 }), 200);
  const id = k.knockout.id, [A, B] = k.divisions;
  assert.equal(k.overall, null, "no overall final to start with");
  expect(await mem.post(`/knockouts/${id}/overall`), FORBIDDEN);
  for (const [name, hi] of [["Ann", "5"], ["Abe", "9"], ["Bea", "20"], ["Bob", "25"]]) expect(await org.post(`/knockouts/${id}/entries`, { name, handicapIndex: hi }), 200);
  expect(await org.post(`/knockouts/${id}/divisions/${A.id}/draw`, { byes: [] }), 200);
  let d = expect(await org.post(`/knockouts/${id}/divisions/${B.id}/draw`, { byes: [] }), 200);
  const finalOf = (x, div) => x.divisions.find((v) => v.id === div).rounds.at(-1).matches[0];
  // Division A's final is played before the overall final is set up, and its winner goes straight in
  d = expect(await org.patch(`/knockouts/${id}/matches/${finalOf(d, A.id).id}`, { winner: "a", score: "3&2" }), 200);
  d = expect(await org.post(`/knockouts/${id}/overall`), 200);
  expect(await org.post(`/knockouts/${id}/overall`), 400);
  let of = d.overall.rounds[0].matches[0];
  assert.deepEqual([d.overall.rounds.length, d.overall.rounds[0].name, of.a && of.a.name, of.b, of.fromA, of.fromB, d.divisions.length],
    [1, "Final", "Ann", null, "Division A", "Division B", 2], "Division A's winner v Division B's, still to come; it isn't one of the divisions");
  assert.match(expect(await org.put(`/knockouts/${id}/divisions`, { divisions: [{ id: A.id, name: "A" }, { id: B.id, name: "B" }] }), 400).error, /Undo the overall final/);
  // Division B's winner goes in when their final has a result, and a changed result changes who's in it
  d = expect(await org.patch(`/knockouts/${id}/matches/${finalOf(d, B.id).id}`, { winner: "b", score: "1 up" }), 200);
  assert.equal(d.overall.rounds[0].matches[0].b.name, "Bob");
  d = expect(await org.patch(`/knockouts/${id}/matches/${finalOf(d, B.id).id}`, { winner: "a", score: "2&1" }), 200);
  of = d.overall.rounds[0].matches[0];
  assert.deepEqual([of.a.name, of.b.name], ["Ann", "Bea"]);
  d = expect(await org.patch(`/knockouts/${id}/matches/${of.id}`, { winner: "b", score: "4&3", playedOn: "2026-12-05" }), 200);
  assert.deepEqual([d.overall.champion.name, d.divisions.map((x) => x.champion.name)], ["Bea", ["Ann", "Bea"]], "the division winners, then the overall winner");
  assert.equal(expect(await mem.get("/knockouts?year=2026"), 200).knockouts.find((x) => x.id === id).overall.champion, "Bea");
  assert.match(expect(await org.patch(`/knockouts/${id}/matches/${finalOf(d, B.id).id}`, { winner: null }), 400).error, /overall final has been played/);
  expect(await org.del(`/knockouts/${id}/overall`), 400);
  expect(await mem.del(`/knockouts/${id}/overall`), FORBIDDEN);
  expect(await org.patch(`/knockouts/${id}/matches/${of.id}`, { winner: null }), 200);
  assert.equal(expect(await org.del(`/knockouts/${id}/overall`), 200).overall, null, "undone until it has a result");
  // Three divisions: the first division's winner goes straight into the final, the other two play a semi-final
  expect(await org.put(`/knockouts/${id}/divisions`, { divisions: [{ id: A.id, name: "A", to: "18" }, { id: B.id, name: "B", from: "18.1", to: "30" }, { name: "C", from: "30.1" }] }), 200);
  d = expect(await org.post(`/knockouts/${id}/overall`), 200);
  assert.deepEqual(d.overall.rounds.map((r) => [r.name, r.matches.map((m) => [m.slot, m.a && m.a.name, m.fromA, m.fromB])]),
    [["Semi-finals", [[2, "Bea", "B", "C"]]], ["Final", [[1, "Ann", "A", null]]]]);
  expect(await org.del(`/knockouts/${id}`), 200);
});
await step("Players go to the division their Handicap Index falls in, and move when the divisions change", async () => {
  let d = expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { memberIds: [memId] }), 200);
  assert.equal(expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { memberIds: [memId] }), 200).added.length, 0, "a member is only added once");
  // A member goes to the division their own Handicap Index fits, and can be taken out again
  const mike = d.entries.find((e) => e.memberId === memId), mikeHi = mike.handicapIndex;
  const fits = (/^\+/.test(mikeHi) ? -1 : 1) * parseFloat(mikeHi.replace("+", "")) <= 18 ? "Division A" : "Division B";
  assert.equal(mike.divisionId, koDiv(d, fits).id, `Mike’s ${mikeHi} is ${fits}`);
  expect(await org.del(`/knockouts/${ko.knockout.id}/entries/${mike.id}`), 200);
  for (const [name, hi] of [["Al", "2.0"], ["Bo", "+1.0"], ["Cy", "10.5"], ["Di", "18"], ["Ed", "25"], ["Flo", "30.1"], ["Gil", ""], ["Kai", "18.2"]]) {
    d = expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { name, handicapIndex: hi }), 200);
    koIds[name] = d.added[0];
  }
  expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { name: "Zed", handicapIndex: "60" }), 400);
  expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { name: "", handicapIndex: "10" }), 400);
  expect(await mem.post(`/knockouts/${ko.knockout.id}/entries`, { name: "Zed", handicapIndex: "10" }), FORBIDDEN);
  assert.deepEqual(koNames(d, "Division A"), ["Al", "Bo", "Cy", "Di"]);
  assert.deepEqual(koNames(d, "Division B"), ["Ed", "Flo", "Kai"], "Kai’s 18.2 is Division B");
  assert.equal(d.entries.find((e) => e.name === "Gil").divisionId, null, "no Handicap Index, no division yet");
  const [A, B] = d.divisions;
  d = expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "Division A", from: "", to: "10" }, { id: B.id, name: "Division B", from: "10.1", to: "" }] }), 200);
  assert.deepEqual(koNames(d, "Division A"), ["Al", "Bo"]); assert.deepEqual(koNames(d, "Division B"), ["Cy", "Di", "Ed", "Flo", "Kai"]);
  expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "A", from: "12", to: "10" }] }), 400);
  expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [] }), 400);
  // A new division in the middle takes the players it fits, and removing it again puts them back
  d = expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "Division A", to: "10" }, { name: "Division M", from: "10.1", to: "20" }, { id: B.id, name: "Division B", from: "20.1" }] }), 200);
  assert.deepEqual(d.divisions.map((x) => x.name), ["Division A", "Division M", "Division B"]);
  assert.deepEqual([koNames(d, "Division A"), koNames(d, "Division M"), koNames(d, "Division B")], [["Al", "Bo"], ["Cy", "Di", "Kai"], ["Ed", "Flo"]]);
  expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "Division A" }, { name: "", from: "10.1" }] }), 400);
  assert.equal(expect(await org.get(`/knockouts/${ko.knockout.id}`), 200).divisions.length, 3, "a refused change saves nothing");
  d = expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "Division A", to: "18" }, { id: B.id, name: "Division B", from: "18.1" }] }), 200);
  assert.deepEqual([d.divisions.length, koNames(d, "Division A"), koNames(d, "Division B")], [2, ["Al", "Bo", "Cy", "Di"], ["Ed", "Flo", "Kai"]]);
  d = expect(await org.patch(`/knockouts/${ko.knockout.id}/entries/${koIds.Gil}`, { handicapIndex: "12" }), 200);
  assert.deepEqual(koNames(d, "Division A"), ["Al", "Bo", "Cy", "Di", "Gil"], "a new Handicap Index puts Gil in Division A");
});
await step("The draw: the organiser chooses the byes, and the rest play lowest handicap against highest", async () => {
  const [A, B] = expect(await org.get(`/knockouts/${ko.knockout.id}`), 200).divisions;
  const refused = expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/draw`, { byes: [] }), 400);
  assert.match(refused.error, /5 players, so 3 of them need byes to make a draw of 8/);
  expect(await mem.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/draw`, { byes: [koIds.Bo, koIds.Al, koIds.Cy] }), FORBIDDEN);
  let d = expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/draw`, { byes: [koIds.Bo, koIds.Al, koIds.Cy] }), 200);
  // Bo (+1), Al (2) and Cy (10.5) have byes; Gil (12) plays Di (18). Bo, the lowest, is at the top and meets Al or Cy only in the final.
  assert.deepEqual(koDiv(d, "Division A").rounds.map((r) => r.name), ["Quarter-finals", "Semi-finals", "Final"]);
  assert.deepEqual(koRound(d, "Division A", 1), [["Bo", null, "a", "Bye"], ["Gil", "Di", null, ""], ["Al", null, "a", "Bye"], ["Cy", null, "a", "Bye"]]);
  assert.deepEqual(koRound(d, "Division A", 2), [["Bo", null, null, ""], ["Al", "Cy", null, ""]]);
  d = expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${B.id}/draw`, { byes: [koIds.Flo] }), 200);
  assert.deepEqual(koRound(d, "Division B", 1), [["Kai", "Ed", null, ""], ["Flo", null, "a", "Bye"]]);
  assert.deepEqual(koRound(d, "Division B", 2), [[null, "Flo", null, ""]]);
  assert.ok(koDiv(expect(await mem.get(`/knockouts/${ko.knockout.id}`), 200), "Division B").drawn, "members see the draw");
  // Moving players after the draw: two players swap places, and a bye can be swapped too (its player goes into round 2)
  const swap = (div, a, b, who = org) => who.post(`/knockouts/${ko.knockout.id}/divisions/${div.id}/swap`, { a: koIds[a], b: koIds[b] });
  expect(await swap(B, "Ed", "Flo", mem), FORBIDDEN);
  d = expect(await swap(B, "Ed", "Flo"), 200);
  assert.deepEqual([koRound(d, "Division B", 1), koRound(d, "Division B", 2)], [[["Kai", "Flo", null, ""], ["Ed", null, "a", "Bye"]], [[null, "Ed", null, ""]]]);
  d = expect(await swap(B, "Flo", "Ed"), 200);
  assert.deepEqual([koRound(d, "Division B", 1), koRound(d, "Division B", 2)], [[["Kai", "Ed", null, ""], ["Flo", null, "a", "Bye"]], [[null, "Flo", null, ""]]]);
  d = expect(await swap(A, "Gil", "Al"), 200);
  assert.deepEqual([koRound(d, "Division A", 1), koRound(d, "Division A", 2)], [[["Bo", null, "a", "Bye"], ["Al", "Di", null, ""], ["Gil", null, "a", "Bye"], ["Cy", null, "a", "Bye"]], [["Bo", null, null, ""], ["Gil", "Cy", null, ""]]]);
  d = expect(await swap(A, "Al", "Gil"), 200);
  assert.deepEqual(koRound(d, "Division A", 1), [["Bo", null, "a", "Bye"], ["Gil", "Di", null, ""], ["Al", null, "a", "Bye"], ["Cy", null, "a", "Bye"]]);
  expect(await swap(A, "Gil", "Ed"), 400);
  expect(await swap(A, "Gil", "Gil"), 400);
  expect(await org.put(`/knockouts/${ko.knockout.id}/divisions`, { divisions: [{ id: A.id, name: "Division A" }] }), 400);
  expect(await org.del(`/knockouts/${ko.knockout.id}/entries/${koIds.Di}`), 400);
  expect(await org.patch(`/knockouts/${ko.knockout.id}/entries/${koIds.Di}`, { divisionId: B.id }), 400);
});
await step("Organisers enter results; the winner goes through, and anyone can be put into a match still to be played", async () => {
  let d = expect(await org.get(`/knockouts/${ko.knockout.id}`), 200);
  const m = (r, slot) => `/knockouts/${ko.knockout.id}/matches/${koMatch(d, "Division A", r, slot)}`;
  expect(await mem.patch(m(1, 2), { winner: "b", score: "2&1" }), FORBIDDEN);
  d = expect(await org.patch(m(1, 2), { winner: "b", score: "2&1" }), 200);
  assert.deepEqual(koRound(d, "Division A", 2)[0], ["Bo", "Di", null, ""], "Di beat Gil and plays Bo");
  assert.equal(d.entries.find((e) => e.name === "Gil").out, true);
  expect(await org.patch(m(3, 1), { winner: "a" }), 400);
  d = expect(await org.patch(m(2, 1), { winner: "a", score: "1 up" }), 200);
  d = expect(await org.patch(m(2, 2), { winner: "b", score: "4&3" }), 200);
  assert.deepEqual(koRound(d, "Division A", 3), [["Bo", "Cy", null, ""]]);
  expect(await org.patch(m(1, 2), { winner: "a", score: "1 up" }), 400);
  // Cy can't play the final: their semi-final result is cleared and Gil, who went out, takes the place; then someone new
  d = expect(await org.patch(m(2, 2), { winner: null }), 200);
  assert.deepEqual(koRound(d, "Division A", 3), [["Bo", null, null, ""]]);
  d = expect(await org.patch(m(2, 2), { b: koIds.Gil }), 200);
  assert.deepEqual(koRound(d, "Division A", 2)[1], ["Al", "Gil", null, ""]);
  assert.equal(d.entries.find((e) => e.name === "Gil").out, false, "Gil is back in");
  const hal = expect(await org.post(`/knockouts/${ko.knockout.id}/entries`, { name: "Hal", handicapIndex: "9" }), 200).added[0];
  d = expect(await org.patch(m(2, 2), { a: hal }), 200);
  expect(await org.patch(m(2, 2), { a: koIds.Gil }), 400);
  d = expect(await org.patch(m(2, 2), { winner: "a", score: "3&2" }), 200);
  expect(await org.patch(m(2, 2), { b: koIds.Cy }), 400);
  d = expect(await org.patch(m(3, 1), { winner: "b", score: "2 up", playedOn: "2026-11-20" }), 200);
  assert.deepEqual(koDiv(d, "Division A").champion.name, "Hal");
  assert.equal(koDiv(d, "Division A").rounds[2].matches[0].playedOn, "2026-11-20");
  const list = expect(await mem.get("/knockouts?year=2026"), 200).knockouts.find((k) => k.id === ko.knockout.id);
  assert.deepEqual(list.divisions.map((x) => [x.name, x.champion]), [["Division A", "Hal"], ["Division B", null]]);
});
await step("A draw can be undone or made again only until a match has been played, and a knockout can be deleted", async () => {
  const d = expect(await org.get(`/knockouts/${ko.knockout.id}`), 200);
  const [A, B] = d.divisions;
  // Players can't move once their match has a result, nor a bye whose round 2 match has been played
  expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/swap`, { a: koIds.Di, b: koIds.Al }), 400);
  expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/swap`, { a: koIds.Bo, b: koIds.Cy }), 400);
  expect(await org.del(`/knockouts/${ko.knockout.id}/divisions/${A.id}/draw`), 400);
  expect(await org.post(`/knockouts/${ko.knockout.id}/divisions/${A.id}/draw`, { byes: [] }), 400);
  assert.equal(koDiv(expect(await org.del(`/knockouts/${ko.knockout.id}/divisions/${B.id}/draw`), 200), "Division B").drawn, false);
  expect(await mem.del(`/knockouts/${ko.knockout.id}`), FORBIDDEN);
  expect(await org.del(`/knockouts/${ko.knockout.id}`), 200);
  expect(await org.get(`/knockouts/${ko.knockout.id}`), NOT_FOUND);
});

await step("An event can be part of a knockout; its draw puts knockout opponents in the same group first", async () => {
  const koYear = +nzDate(12).slice(0, 4);
  const k = expect(await org.post("/knockouts", { name: "Event knockout", year: koYear }), 200).knockout;
  // Eight members, K1 (index 3) to K8 (17): the draw is K1 v K8, K2 v K7, K3 v K6 and K4 v K5
  const ids = [];
  for (let i = 1; i <= 8; i++) ids.push(expect(await admin.post("/members", { name: "K" + i, email: `k${i}@example.com`, handicapIndex: String(i * 2 + 1), sendEmail: false }), 200).member.id);
  let d = expect(await org.post(`/knockouts/${k.id}/entries`, { memberIds: ids }), 200);
  d = expect(await org.post(`/knockouts/${k.id}/divisions/${koDiv(d, "Division A").id}/draw`, { byes: [] }), 200);
  const r1 = koDiv(d, "Division A").rounds[0].matches;
  assert.deepEqual(r1.map((m) => [m.a.name, m.b.name].sort().join(" v ")).sort(), ["K1 v K8", "K2 v K7", "K3 v K6", "K4 v K5"]);
  // K4 beats K5: K5 is out, and K4 waits for an opponent, so neither has a match to play
  const m45 = r1.find((m) => [m.a.name, m.b.name].includes("K4"));
  expect(await org.patch(`/knockouts/${k.id}/matches/${m45.id}`, { winner: m45.a.name === "K4" ? "a" : "b", score: "2&1" }), 200);
  // The event: refused with a knockout that doesn't exist, then made part of this one
  expect(await org.post("/games", { playDate: nzDate(12), format: "stableford", knockoutId: 999999 }), 400);
  expect(await org.post("/games", { playDate: nzDate(12), format: "stableford", knockoutId: "one" }), 400);
  assert.match(expect(await org.post("/games", { playDate: `${koYear + 1}-03-01`, format: "stableford", knockoutId: k.id }), 400).error, /is for \d{4}/, "an event in another year can't be part of it");
  const g = expect(await org.post("/games", { playDate: nzDate(12), format: "stableford", matchPlay: true, knockoutId: k.id }), 200).game;
  assert.match(expect(await org.patch(`/knockouts/${k.id}`, { year: koYear + 1 }), 400).error, /can’t change/, "its year can't move away from its events");
  assert.deepEqual([g.knockoutId, g.knockoutName], [k.id, "Event knockout"]);
  assert.equal(expect(await org.get("/games"), 200).games.find((x) => x.id === g.id).knockoutId, k.id, "the list of events says so too");
  for (const id of ids) expect(await org.put(`/games/${g.id}/bookings/${id}`, { answer: "yes" }), 200);
  const byName = (list) => Object.fromEntries(list.map((p) => [p.name, p]));
  for (let run = 0; run < 6; run++) {
    assert.deepEqual(expect(await org.post(`/games/${g.id}/draw`, { perSide: 2 }), 200).knockout, { matches: 3, together: 3 });
    const at = byName(await placesIn(g.id));
    checkDraw(Object.values(at), 2);
    for (const [a, b] of [["K1", "K8"], ["K2", "K7"], ["K3", "K6"]]) {
      assert.equal(at[a].matchNo, at[b].matchNo, `${a} and ${b} are in the same group`);
      assert.notEqual(at[a].team, at[b].team, `${a} and ${b} are on opposite teams`);
    }
  }
  // Who plays whom: on the event page (names) and in the line-up for the scoring app (keys)
  let ev = expect(await org.get("/games/" + g.id), 200);
  assert.deepEqual(Object.fromEntries(ev.bookings.filter((b) => b.answer === "yes").map((b) => [b.name, b.knockout])),
    { K1: "K8", K2: "K7", K3: "K6", K4: "", K5: "", K6: "K3", K7: "K2", K8: "K1" });
  assert.equal(ev.going.find((p) => p.name === "K2").knockout, "K7");
  const lineup = expect(await org.get(`/games/${g.id}/lineup`), 200).players;
  assert.equal(lineup.find((p) => p.name === "K1").knockout, "m" + ids[7]);
  assert.equal(lineup.find((p) => p.name === "K5").knockout, "");
  // K8 can't play: K1 is drawn like everyone else
  expect(await org.put(`/games/${g.id}/bookings/${ids[7]}`, { answer: "no" }), 200);
  assert.deepEqual(expect(await org.post(`/games/${g.id}/draw`, { perSide: 2 }), 200).knockout, { matches: 2, together: 2 });
  ev = expect(await org.get("/games/" + g.id), 200);
  assert.equal(ev.bookings.find((b) => b.name === "K1").knockout, "");
  // Taken out of the knockout, the draw is the normal one
  assert.equal(expect(await org.patch("/games/" + g.id, { knockoutId: null }), 200).game.knockoutId, null);
  assert.deepEqual(expect(await org.post(`/games/${g.id}/draw`, { perSide: 2 }), 200).knockout, { matches: 0, together: 0 });
  expect(await org.patch("/games/" + g.id, { knockoutId: k.id }), 200);
  // Deleting the knockout leaves the event, no longer part of it
  expect(await org.del(`/knockouts/${k.id}`), 200);
  assert.equal(expect(await org.get("/games/" + g.id), 200).game.knockoutId, null);
  expect(await delGame(g.id), 200);
  for (const id of ids) expect(await admin.del("/members/" + id), 200);
});

await step("The scoring app sends a knockout result once both rounds are closed; organisers can turn this off", async () => {
  const year = +nzDate(0).slice(0, 4);
  const k = expect(await org.post("/knockouts", { name: "App results", year }), 200).knockout;
  assert.equal(k.appResults, true, "on to start with");
  const ids = [];
  for (let i = 1; i <= 3; i++) ids.push(expect(await admin.post("/members", { name: "R" + i, email: `r${i}@example.com`, handicapIndex: String(i * 4), sendEmail: false }), 200).member.id);
  expect(await org.patch("/members/" + memId, { handicapIndex: "16" }), 200);
  ids.push(memId); // Mike (16) plays R1 (4); R2 (8) plays R3 (12)
  let d = expect(await org.post(`/knockouts/${k.id}/entries`, { memberIds: ids }), 200);
  d = expect(await org.post(`/knockouts/${k.id}/divisions/${koDiv(d, "Division A").id}/draw`, { byes: [] }), 200);
  assert.deepEqual(koDiv(d, "Division A").rounds[0].matches.map((m) => [m.a.name, m.b.name].sort().join(" v ")).sort(), ["Mike v R1", "R2 v R3"]);
  const g = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", matchPlay: true, knockoutId: k.id, courseId: "" }), 200).game; // a course typed, not from the list: the club can't check the cards, so the phone's result is taken
  for (const [id, team, matchNo] of [[ids[0], "blue", 1], [ids[3], "red", 1], [ids[1], "blue", 2], [ids[2], "red", 2]]) {
    expect(await org.put(`/games/${g.id}/bookings/${id}`, { answer: "yes" }), 200);
    expect(await org.put(`/games/${g.id}/bookings/${id}`, { team, matchNo }), 200);
  }
  assert.equal(expect(await mem.get(`/games/${g.id}/lineup`), 200).knockoutResults, true);
  const key = (i) => "m" + ids[i];
  const send = (who, a, b, winner, score = "3&2") => who.post(`/games/${g.id}/knockout-result`, { a: key(a), b: key(b), winner: key(winner), score });
  assert.match(expect(await send(mem, 3, 0, 3), 400).error, /Close both players’ rounds first/);
  expect(await close(mem, g.id, key(3), 36), 200);
  expect(await send(mem, 3, 0, 3), 400);
  expect(await close(mem, g.id, key(0), 30), 200);
  expect(await send(mem, 1, 2, 1), FORBIDDEN);
  expect(await send(mem, 3, 0, 1), 400);
  expect(await mem.post(`/games/${g.id}/knockout-result`, { a: key(3), b: key(0), winner: key(3), score: "" }), 400);
  expect(await send(mem, 3, 0, 3, "2 up"), 200);
  d = expect(await org.get(`/knockouts/${k.id}`), 200);
  const played = koDiv(d, "Division A").rounds[0].matches.find((m) => [m.a.name, m.b.name].includes("Mike"));
  assert.deepEqual([played[played.winner].name, played.score, played.playedOn], ["Mike", "2 up", nzDate(0)]);
  assert.ok(koDiv(d, "Division A").rounds[1].matches[0].a?.name === "Mike" || koDiv(d, "Division A").rounds[1].matches[0].b?.name === "Mike", "Mike is in the final");
  assert.equal(expect(await send(mem, 3, 0, 3, "2 up"), 200).already, true, "the same result again is fine");
  assert.match(expect(await send(mem, 0, 3, 0), 400).error, /already has another result/);
  assert.equal(expect(await org.get(`/games/${g.id}/lineup`), 200).players.find((p) => p.key === key(0)).knockout, key(3), "still paired on the phones");
  // Turned off: organisers enter every result
  expect(await mem.patch(`/knockouts/${k.id}`, { appResults: true }), FORBIDDEN);
  expect(await org.patch(`/knockouts/${k.id}`, { appResults: "no" }), 400);
  assert.equal(expect(await org.patch(`/knockouts/${k.id}`, { appResults: false }), 200).knockout.appResults, false);
  expect(await close(org, g.id, key(1), 32), 200);
  expect(await close(org, g.id, key(2), 31), 200);
  assert.match(expect(await send(org, 1, 2, 1), 400).error, /takes its results from organisers/);
  assert.equal(expect(await org.get(`/games/${g.id}/lineup`), 200).knockoutResults, false);
  expect(await org.del(`/knockouts/${k.id}`), 200);
  expect(await delGame(g.id), 200);
  for (const id of ids.slice(0, 3)) expect(await admin.del("/members/" + id), 200);
});

await step("Knockout players are drawn together only for a match still to play, or in the event their result came from", async () => {
  const year = +nzDate(0).slice(0, 4);
  const k = expect(await org.post("/knockouts", { name: "Away test", year }), 200).knockout;
  const ids = [];
  for (let i = 1; i <= 4; i++) ids.push(expect(await admin.post("/members", { name: "K" + i, email: `k${i}@example.com`, handicapIndex: String(i * 3), sendEmail: false }), 200).member.id);
  const key = (i) => "m" + ids[i];
  let d = expect(await org.post(`/knockouts/${k.id}/entries`, { memberIds: ids }), 200);
  d = expect(await org.post(`/knockouts/${k.id}/divisions/${koDiv(d, "Division A").id}/draw`, { byes: [] }), 200);
  assert.deepEqual(koDiv(d, "Division A").rounds[0].matches.map((m) => [m.a.name, m.b.name]), [["K1", "K4"], ["K2", "K3"]]);
  // K1 beats K4 in one event, the result sent from the scoring app
  const g1 = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", matchPlay: true, knockoutId: k.id, courseId: "" }), 200).game; // a course typed, not from the list: the club can't check the cards, so the phone's result is taken
  for (const [i, team] of [[0, "blue"], [3, "red"]]) {
    expect(await org.put(`/games/${g1.id}/bookings/${ids[i]}`, { answer: "yes" }), 200);
    expect(await org.put(`/games/${g1.id}/bookings/${ids[i]}`, { team, matchNo: 1 }), 200);
    expect(await close(org, g1.id, key(i), 36), 200);
  }
  expect(await org.post(`/games/${g1.id}/knockout-result`, { a: key(0), b: key(3), winner: key(0), score: "3&2" }), 200);
  assert.equal(expect(await org.get(`/games/${g1.id}/lineup`), 200).players.find((p) => p.key === key(0)).knockout, key(3), "still paired in the event it was played in");
  // Another event the same day: K1 and K4's match is over, so they aren't paired again; K2 and K3 still are
  const g2 = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", matchPlay: true, knockoutId: k.id }), 200).game;
  for (const id of ids) expect(await org.put(`/games/${g2.id}/bookings/${id}`, { answer: "yes" }), 200);
  let lu = expect(await org.get(`/games/${g2.id}/lineup`), 200).players;
  assert.deepEqual(ids.map((_, i) => lu.find((p) => p.key === key(i)).knockout), ["", key(2), key(1), ""]);
  assert.deepEqual(expect(await org.post(`/games/${g2.id}/draw`, { perSide: 2 }), 200).knockout, { matches: 1, together: 1 });
  // K3 and K1 say No: the event page says they aren't available for their matches
  for (const i of [2, 0]) expect(await org.put(`/games/${g2.id}/bookings/${ids[i]}`, { answer: "no" }), 200);
  let o = expect(await mem.get("/games/" + g2.id), 200);
  assert.deepEqual(o.knockoutAway.map((x) => [x.name, x.round, x.division, x.opponent]), [["K3", "Semi-finals", "Division A", "K2"], ["K1", "Final", "Division A", ""]]);
  assert.ok(!("knockoutBusy" in o), "only organisers see who has a match to play");
  o = expect(await org.get("/games/" + g2.id), 200);
  assert.deepEqual(o.knockoutBusy.sort(), ids.slice(0, 3).sort(), "K4 is out");
  // An organiser puts someone else in K3's place: not a member, not someone with a match of their own, not K2
  const k3 = o.knockoutAway[0], swap = (who, b) => who.post(`/games/${g2.id}/knockout-replace`, { match: k3.match, out: k3.memberId, ...b });
  expect(await swap(mem, { in: memId }), FORBIDDEN);
  assert.match(expect(await swap(org, { in: ids[0] }), 400).error, /already has a knockout match/);
  assert.match(expect(await swap(org, { in: ids[1] }), 400).error, /already in this match/);
  expect(await swap(org, { in: 999999 }), 400);
  expect(await org.post(`/games/${g2.id}/knockout-replace`, { match: k3.match, out: ids[3], in: memId }), 400);
  assert.equal(expect(await swap(org, { in: memId }), 200).name, "Mike");
  d = expect(await org.get(`/knockouts/${k.id}`), 200);
  assert.deepEqual(koDiv(d, "Division A").rounds[0].matches.map((m) => [m.a.name, m.b.name]), [["K1", "K4"], ["K2", "Mike"]]);
  assert.ok(d.entries.some((e) => e.name === "Mike" && e.divisionId === koDiv(d, "Division A").id), "Mike joins the knockout in that division");
  assert.deepEqual(expect(await org.get("/games/" + g2.id), 200).knockoutAway.map((x) => x.name), ["K1"], "K3 is out of the knockout now");
  expect(await swap(org, { in: ids[3] }), 400); // K3 isn't in the match any more
  // Mike says Yes: he and K2 are paired
  expect(await org.put(`/games/${g2.id}/bookings/${memId}`, { answer: "yes" }), 200);
  lu = expect(await org.get(`/games/${g2.id}/lineup`), 200).players;
  assert.equal(lu.find((p) => p.key === key(1)).knockout, "m" + memId);
  expect(await org.del(`/knockouts/${k.id}`), 200);
  for (const g of [g1, g2]) expect(await delGame(g.id), 200);
  for (const id of ids) expect(await admin.del("/members/" + id), 200);
});

await step("Closing the round for everyone closes the rounds no phone closed, with the shared scores' card and Stableford points; then everyone sees the cards and the singles", async () => {
  const wainui = expect(await org.get("/courses"), 200).courses.find((c) => c.name === "Wainui");
  const g = expect(await org.post("/games", { name: "Close for all", playDate: nzDate(0), format: "stableford", matchPlay: true, courseId: wainui.id, tee: "59" }), 200).game;
  const guest = async (name, handicapIndex) => expect(await org.post(`/games/${g.id}/guests`, { name, handicapIndex }), 200).guest.id;
  const ten = await guest("Ten", "10.0"), plus = await guest("Plus", "+2.0"), none = await guest("None", "");
  // Ten (Blue) plays Plus (Red) in group 1
  expect(await org.patch(`/games/${g.id}/guests/${ten}`, { team: "blue", matchNo: 1 }), 200);
  expect(await org.patch(`/games/${g.id}/guests/${plus}`, { team: "red", matchNo: 1 }), 200);
  expect(await org.get(`/games/${g.id}/cards`), 400); // not until the round is closed for everyone
  expect(await org.put(`/games/${g.id}/bookings/${orgId}`, { answer: "yes" }), 200);
  // Wainui's pars; scores shared between the phones, nobody's round closed on a phone but Olivia's
  const par = [4, 4, 3, 5, 4, 5, 4, 3, 4, 4, 3, 4, 5, 5, 4, 4, 3, 4];
  const changes = [];
  par.forEach((p, i) => {
    changes.push({ key: "g" + ten, hole: i + 1, score: String(p + 1) });
    changes.push({ key: "g" + plus, hole: i + 1, score: String(p) });
    changes.push({ key: "g" + none, hole: i + 1, score: i ? String(p) : "P" });
  });
  expect(await org.post(`/games/${g.id}/scores`, { changes }), 200);
  expect(await close(org, g.id, "m" + orgId, 30), 200);
  expect(await org.post(`/games/${g.id}/close-round`), 200);
  const d = expect(await org.get("/games/" + g.id), 200);
  const gp = (id) => d.guests.find((x) => x.id === id);
  // Ten (10.0, Tee 59: 10 × 117 ÷ 113 + 69.2 − 72 = 7.55, course handicap 8; 95% = 7.6, plays off 8): a stroke on
  // stroke index 1 to 8, so bogeys there score 2 and elsewhere 1: 8 × 2 + 10 × 1 = 26.
  // Plus (+2.0: −2.07 − 2.8 = −4.87, course handicap +5; 95% = −4.75, plays off +5): gives back a stroke on stroke
  // index 14 to 18, so pars there score 1 and elsewhere 2: 5 × 1 + 13 × 2 = 31.
  // None (no handicap): a pickup on hole 1 scores 0, pars 2: 17 × 2 = 34. Olivia's phone sent 30.
  assert.deepEqual([gp(ten).points, gp(plus).points, gp(none).points], [26, 31, 34]);
  assert.ok([ten, plus, none].every((id) => gp(id).roundClosed), "every round is closed");
  assert.deepEqual(d.bookings.filter((b) => b.answer === "yes").map((b) => [b.roundClosed, b.points]), [[true, 30]]);
  // The countback reads each hole's points: Ten's last hole (stroke index 15, no stroke) scores 1
  const tenRow = d.results.find((r) => r.name === "Ten");
  assert.equal(tenRow.points, 26);
  // The cards: Ten plays off 8 (a dot on stroke index 1 to 8), Plus off +5 (one given back on 14 to 18), None off nothing
  const c = expect(await mem.get(`/games/${g.id}/cards`), 200);
  const card = (name) => c.players.find((p) => p.name === name);
  assert.deepEqual([card("Ten").hcp, card("Plus").hcp, card("None").hcp], [8, -5, null]);
  assert.equal(c.allowance, 100, "an event with no allowance chosen plays off 100%");
  assert.deepEqual([card("Ten").strokes.filter((x) => x === 1).length, card("Plus").strokes.filter((x) => x === -1).length], [8, 5]);
  assert.deepEqual([card("Ten").holePoints.reduce((a, b) => a + b), card("None").holePoints[0], card("None").card[0]], [26, 0, "P"]);
  assert.deepEqual(c.course.par, par);
  // Each player's Playing Handicap in the results, and how a card's was worked out: the index and the tee's ratings
  assert.deepEqual(["Ten", "Plus", "None"].map((n) => d.results.find((r) => r.name === n).playingHcp), [8, -5, null]);
  assert.deepEqual([card("Ten").index, card("Plus").index, card("None").index, card("Ten").courseHcp, card("Ten").adjust], ["10.0", "+2.0", null, 8, 0]);
  assert.deepEqual([Number(card("Ten").tee.slope), Number(card("Ten").tee.cr), Number(card("Ten").tee.par)], [117, 69.2, 72]);
  // The singles, at full handicap off the lower: Ten (8) gets 13 from Plus (−5). Ten's bogeys halve the holes he gets a
  // stroke on and lose the 5 he doesn't (stroke index 14 to 18: holes 3, 6, 8, 11 and 18). Plus is 4 up after 11, still after
  // 15, with 3 to play: Plus wins 4&3.
  assert.equal(c.singles.length, 1);
  const sg = c.singles[0];
  assert.deepEqual([sg.names, sg.hcps, sg.result.winner, sg.result.short, sg.knockout], [["Ten", "Plus"], [13, 0], "B", "4&3", false]);
  assert.deepEqual(sg.holes.map((w, i) => (w === "B" ? i + 1 : null)).filter(Boolean), [3, 6, 8, 11, 18]);
  assert.deepEqual(c.knockout, []);
  // Golf analysis: a member sees their own rounds (Olivia's 30 points), never someone else's; the admin chooses anyone
  const an = expect(await org.get("/analysis"), 200);
  assert.deepEqual([an.member.id, an.member.me, "members" in an], [orgId, true, false]);
  const mine = an.rounds.find((x) => x.id === g.id);
  assert.ok(mine && mine.points === 30 && mine.card, "Olivia's round, with her card, is in her analysis");
  // The phone app's My Golf: tour rounds counted, and their match play (the singles here are two guests', not hers)
  assert.equal(an.stats.tourRounds, 0);
  assert.deepEqual(an.matchPlay, { ko: { won: 0, lost: 0 }, singles: { won: 0, halved: 0, lost: 0 } });
  assert.equal(expect(await org.get("/analysis?member=" + memId), 200).member.id, orgId, "asking for someone else shows your own");
  const ad = expect(await admin.get(`/analysis?member=${orgId}&year=all`), 200);
  assert.ok(ad.members.length > 0 && ad.member.id === orgId && !ad.member.me && ad.year === "all" && ad.rounds.some((x) => x.id === g.id));
  // The cards are saved as they were when the round closed (migration 0056): the admin changing Tee 59's ratings later
  // doesn't change the playing handicaps, the singles or My Golf
  const before = expect(await admin.get("/courses/" + wainui.id), 200).course;
  expect(await admin.put("/courses/" + wainui.id, { ...before, tees: before.tees.map((t) => (t.id === "59" ? { ...t, slope: 140, cr: 75 } : t)) }), 200);
  const kept = expect(await mem.get(`/games/${g.id}/cards`), 200), tenKept = kept.players.find((p) => p.name === "Ten");
  assert.deepEqual([tenKept.hcp, Number(tenKept.tee.slope), kept.singles[0].result.short], [8, 117, "4&3"]);
  assert.equal(expect(await org.get("/games/" + g.id), 200).results.find((r) => r.name === "Ten").playingHcp, 8);
  assert.equal(expect(await org.get("/analysis"), 200).rounds.find((x) => x.id === g.id).playingHcp, mine.playingHcp);
  // Made active and closed again, they're saved afresh: Ten now 10 × 140 ÷ 113 + 75 − 72 = 15.39, so 15
  expect(await org.post(`/games/${g.id}/reopen-round`), 200);
  expect(await org.post(`/games/${g.id}/close-round`), 200);
  assert.equal(expect(await mem.get(`/games/${g.id}/cards`), 200).players.find((p) => p.name === "Ten").hcp, 15);
  expect(await admin.put("/courses/" + wainui.id, before), 200);
  expect(await delGame(g.id), 200);
});

await step("The club checks what a phone sends against the card: points it works out differently are shown to organisers, and a knockout winner the cards don't give is refused", async () => {
  const wainui = expect(await org.get("/courses"), 200).courses.find((c) => c.name === "Wainui");
  const g = expect(await org.post("/games", { name: "Check the cards", playDate: nzDate(0), format: "stableford", courseId: wainui.id }), 200).game;
  // No handicap, so no strokes: all 4s at Wainui (ten par 4s at 2, four par 3s at 1, four par 5s at 3) is 36 points
  const guest = async (name) => expect(await org.post(`/games/${g.id}/guests`, { name, handicapIndex: "" }), 200).guest.id;
  const wrong = await guest("Wrong"), right = await guest("Right");
  expect(await close(org, g.id, "g" + wrong, 30), 200);
  expect(await close(org, g.id, "g" + right, 36), 200);
  assert.deepEqual(expect(await org.get("/games/" + g.id), 200).pointsCheck, [{ name: "Wrong", guest: true, phone: 30, club: 36 }]);
  assert.equal(expect(await mem.get("/games/" + g.id), 200).pointsCheck, undefined, "only organisers see it");
  expect(await org.post(`/games/${g.id}/rounds/g${wrong}/reopen`), 200);
  assert.deepEqual(expect(await org.get("/games/" + g.id), 200).pointsCheck, [], "reopened, there's nothing to check");
  expect(await delGame(g.id), 200);
  // A knockout pair on Wainui, both off 10.0 from the same tee, so neither gets a stroke: K's 4s beat L's 5s on every
  // hole, 10 up with 8 to play after the 10th: K wins 10&8, whatever the phone says
  const year = +nzDate(0).slice(0, 4);
  const ids = [];
  for (const n of ["K", "L"]) ids.push(expect(await admin.post("/members", { name: "Cards " + n, email: `cards${n}@example.com`, handicapIndex: "10.0", sendEmail: false }), 200).member.id);
  const k = expect(await org.post("/knockouts", { name: "Checked", year }), 200).knockout;
  let d = expect(await org.post(`/knockouts/${k.id}/entries`, { memberIds: ids }), 200);
  expect(await org.post(`/knockouts/${k.id}/divisions/${koDiv(d, "Division A").id}/draw`, { byes: [] }), 200);
  const e = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", courseId: wainui.id, knockoutId: k.id }), 200).game;
  for (const [id, team] of [[ids[0], "blue"], [ids[1], "red"]]) {
    expect(await org.put(`/games/${e.id}/bookings/${id}`, { answer: "yes" }), 200);
    expect(await org.put(`/games/${e.id}/bookings/${id}`, { team, matchNo: 1 }), 200);
  }
  expect(await close(org, e.id, "m" + ids[0], 30), 200);
  expect(await close(org, e.id, "m" + ids[1], 20, Array(18).fill("5")), 200);
  const send = (winner, score) => org.post(`/games/${e.id}/knockout-result`, { a: "m" + ids[0], b: "m" + ids[1], winner: "m" + winner, score });
  assert.match(expect(await send(ids[1], "2 up"), 400).error, /Cards K won 10&8/);
  expect(await send(ids[0], "1 up"), 200);
  d = expect(await org.get(`/knockouts/${k.id}`), 200);
  const m = koDiv(d, "Division A").rounds[0].matches[0];
  assert.deepEqual([m[m.winner].name, m.score], ["Cards K", "10&8"], "the club's score is kept");
  expect(await org.del(`/knockouts/${k.id}`), 200);
  expect(await delGame(e.id), 200);
  for (const id of ids) expect(await admin.del("/members/" + id), 200);
});

console.log("\nThe golf tour");
let tripId;
const tourBody = (extra = {}) => ({
  name: "AGA Golf Tour", startDate: nzDate(40), endDate: nzDate(43), cost: "850", maxPlayers: "2", notes: "Bring a jacket.",
  courses: [
    { course: "Hill Course", playDate: nzDate(42), teeTime: "09:30", address: "1 Hill Road, Taupō" },
    { courseId: wainuiId, playDate: nzDate(41), teeTime: "08:00", mapsUrl: "https://maps.app.goo.gl/abc123" }
  ],
  stays: [{ name: "Lakeside Hotel", address: "5 Lake Terrace, Taupō", checkIn: nzDate(40), checkOut: nzDate(43) }],
  ...extra
});
const tourOf = (who) => who.get("/tours/" + tripId).then((r) => expect(r, 200));
await step("Only organisers and the admin set up a tour", async () => {
  expect(await mem.post("/tours", tourBody()), FORBIDDEN);
  expect(await stranger.get("/tours"), 401);
});
await step("A tour's dates, courses and map links are checked", async () => {
  expect(await org.post("/tours", tourBody({ name: "" })), 400);
  expect(await org.post("/tours", tourBody({ endDate: nzDate(39) })), 400);
  expect(await org.post("/tours", tourBody({ endDate: nzDate(80) })), 400);
  expect(await org.post("/tours", tourBody({ courses: [{ course: "Too Late", playDate: nzDate(44) }] })), 400);
  expect(await org.post("/tours", tourBody({ courses: [{ course: "", playDate: nzDate(41) }] })), 400);
  expect(await org.post("/tours", tourBody({ courses: [{ courseId: 99999, playDate: nzDate(41) }] })), 400);
  expect(await org.post("/tours", tourBody({ courses: [{ course: "Bad link", playDate: nzDate(41), mapsUrl: "javascript:alert(1)" }] })), 400);
  expect(await org.post("/tours", tourBody({ stays: [{ name: "Motel", checkIn: nzDate(42), checkOut: nzDate(41) }] })), 400);
  expect(await org.post("/tours", tourBody({ cost: "lots" })), 400);
  assert.equal(expect(await org.get("/tours"), 200).tours.length, 0, "nothing was saved");
});
await step("An organiser sets up a tour: its courses in the order they're played, each with directions", async () => {
  const d = expect(await org.post("/tours", tourBody()), 200);
  tripId = d.tour.id;
  assert.deepEqual([d.tour.name, d.tour.startDate, d.tour.endDate, d.tour.costCents, d.tour.maxPlayers, d.tour.notes],
    ["AGA Golf Tour", nzDate(40), nzDate(43), 85000, 2, "Bring a jacket."]);
  assert.deepEqual(d.courses.map((c) => [c.course, c.courseId, c.playDate, c.teeTime]), [["Wainui", wainuiId, nzDate(41), "08:00"], ["Hill Course", null, nzDate(42), "09:30"]]);
  assert.equal(d.courses[0].directions, "https://maps.app.goo.gl/abc123", "a pasted map link is the directions");
  assert.equal(d.courses[1].directions, "https://www.google.com/maps/dir/?api=1&destination=1%20Hill%20Road%2C%20Taup%C5%8D", "else directions to the address");
  assert.deepEqual(d.stays.map((s) => [s.name, s.checkIn, s.checkOut]), [["Lakeside Hotel", nzDate(40), nzDate(43)]]);
  assert.match(d.stays[0].directions, /destination=5%20Lake%20Terrace/);
  assert.deepEqual([d.players, d.waiting, d.mine, d.notJoining], [[], [], null, []]);
  const list = expect(await mem.get("/tours"), 200).tours;
  assert.deepEqual(list.map((t) => [t.id, t.courseCount, t.yesCount, t.mine]), [[tripId, 2, 0, null]]);
  assert.equal(expect(await mem.get("/tours/" + tripId), 200).notJoining, undefined, "members don't see who said No");
});
const tourIndexes = new Map(expect(await org.get("/members"), 200).members.map((m) => [m.id, m.handicapIndex]));
await step("Members join, with last year's team; once it's full, Yes goes on the waiting list", async () => {
  for (const [id, index] of [[orgId, "10"], [adminId, "+1.5"], [memId, "16"]]) expect(await admin.patch("/members/" + id, { handicapIndex: index }), 200);
  expect(await mem.put(`/tours/${tripId}/me`, { lastTeam: "blue" }), 400); // answer first
  expect(await mem.put(`/tours/${tripId}/me`, { answer: "perhaps" }), 400);
  expect(await mem.put(`/tours/${tripId}/me`, { answer: "yes", lastTeam: "green" }), 400);
  assert.equal(expect(await mem.put(`/tours/${tripId}/me`, { answer: "yes", lastTeam: "blue" }), 200).answer, "yes");
  assert.equal(expect(await org.put(`/tours/${tripId}/me`, { answer: "yes" }), 200).answer, "yes");
  const d = expect(await admin.put(`/tours/${tripId}/me`, { answer: "yes", lastTeam: "red" }), 200);
  assert.equal(d.answer, "wait"); assert.equal(d.mine.waitingPlace, 1);
  // In Handicap Index order: Olivia (10) before Mike (16)
  const t = await tourOf(mem);
  assert.deepEqual(t.players.map((p) => [p.name, p.handicapIndex, p.lastTeam, p.me]), [["Olivia", "10", "", false], ["Mike", "16", "blue", true]]);
  // Joining with last year's team puts them in it; someone waiting has no team
  assert.deepEqual(t.players.map((p) => p.team), ["", "blue"]);
  assert.equal(t.waiting[0].team, "");
  assert.deepEqual(t.waiting.map((p) => p.name), ["Fran"]);
  assert.deepEqual(t.spots, { max: 2, taken: 2, left: 0 });
  // Changing only last year's team keeps the answer
  assert.equal(expect(await mem.put(`/tours/${tripId}/me`, { lastTeam: "red" }), 200).mine.answer, "yes");
  const mine = (await tourOf(mem)).mine;
  assert.deepEqual([mine.lastTeam, mine.team], ["red", "blue"], "someone already in a team stays there");
});
await step("An organiser moves someone in over the number of players, and the list stays in Handicap Index order", async () => {
  expect(await mem.put(`/tours/${tripId}/players/${adminId}`, { answer: "yes" }), FORBIDDEN);
  expect(await org.put(`/tours/${tripId}/players/${adminId}`, { answer: "yes" }), 200);
  const t = await tourOf(org);
  assert.deepEqual(t.players.map((p) => p.name), ["Fran", "Olivia", "Mike"], "the plus handicap first");
  assert.equal(t.players[0].team, "red", "moved in, she goes into last year's team");
  assert.deepEqual([t.waiting, t.spots.left], [[], 0]);
});
await step("Organisers put players in Blue or Red and give each team one Captain, Vice Captain and Captain's Choice", async () => {
  expect(await org.put(`/tours/${tripId}/players/${orgId}`, { role: "captain" }), 400); // a team first (Olivia has none)
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { team: "green" }), 400);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { team: "blue", role: "boss" }), 400);
  let d = expect(await org.put(`/tours/${tripId}/players/${memId}`, { team: "blue", role: "captain" }), 200);
  assert.equal(d.replaced, null);
  expect(await org.put(`/tours/${tripId}/players/${orgId}`, { team: "red", role: "captain" }), 200);
  expect(await org.put(`/tours/${tripId}/players/${adminId}`, { team: "blue", role: "vice" }), 200);
  // Fran becomes Blue's Captain: Mike loses it, Red's Captain stays
  d = expect(await org.put(`/tours/${tripId}/players/${adminId}`, { role: "captain" }), 200);
  assert.deepEqual(d.replaced, { name: "Mike", role: "Captain" });
  const roles = (t) => t.players.map((p) => [p.name, p.team, p.role]);
  assert.deepEqual(roles(d), [["Fran", "blue", "captain"], ["Olivia", "red", "captain"], ["Mike", "blue", ""]]);
  // Moving team without a role loses it; Mike is Blue's Captain's Choice
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { role: "choice" }), 200);
  d = expect(await org.put(`/tours/${tripId}/players/${orgId}`, { team: "blue" }), 200);
  assert.deepEqual(roles(d), [["Fran", "blue", "captain"], ["Mike", "blue", "choice"], ["Olivia", "blue", ""]], "Captains, Vice Captains and Captain's Choices first, then by Handicap Index");
  // Last year's team can be set by an organiser too
  d = expect(await org.put(`/tours/${tripId}/players/${orgId}`, { lastTeam: "red", team: "red", role: "vice" }), 200);
  assert.deepEqual(d.players.find((p) => p.name === "Olivia"), { memberId: orgId, name: "Olivia", handicapIndex: "10", lastTeam: "red", team: "red", role: "vice", me: true });
  // A Vice Captain comes before a Captain's Choice with a lower Handicap Index
  expect(await admin.patch("/members/" + orgId, { handicapIndex: "30" }), 200);
  assert.deepEqual((await tourOf(org)).players.map((p) => [p.name, p.role]), [["Fran", "captain"], ["Olivia", "vice"], ["Mike", "choice"]]);
  expect(await admin.patch("/members/" + orgId, { handicapIndex: "10" }), 200);
  const list = expect(await mem.get("/tours"), 200).tours[0];
  assert.deepEqual([list.yesCount, list.mine], [3, { answer: "yes", team: "blue", role: "choice", lastTeam: "red" }]);
});
await step("Someone who isn't joining has no team or role", async () => {
  expect(await org.put(`/tours/${tripId}/players/${orgId}`, { answer: "no", team: "red" }), 400);
  const d = expect(await mem.put(`/tours/${tripId}/me`, { answer: "no" }), 200);
  assert.equal(d.mine.team, ""); assert.equal(d.mine.role, ""); assert.equal(d.mine.lastTeam, "red", "last year's team stays");
  assert.deepEqual(expect(await org.get("/tours/" + tripId), 200).notJoining.map((p) => p.name), ["Mike"]);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { team: "blue" }), 400);
  // A member's Yes when the tour is full goes on the waiting list; an organiser takes an answer away altogether
  assert.equal(expect(await mem.put(`/tours/${tripId}/me`, { answer: "yes" }), 200).answer, "wait");
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
  assert.equal((await tourOf(mem)).mine, null);
});
await step("A member can say Maybe: no spot, team or role, nothing to pay, and everyone sees who", async () => {
  let d = expect(await mem.put(`/tours/${tripId}/me`, { answer: "maybe", lastTeam: "blue" }), 200);
  assert.deepEqual([d.answer, d.mine.answer, d.mine.team, d.mine.lastTeam, d.mine.waitingPlace], ["maybe", "maybe", "", "blue", null]);
  assert.deepEqual([d.players.map((p) => p.name), d.waiting, d.spots.taken], [["Fran", "Olivia"], [], 2], "a Maybe takes no spot");
  assert.deepEqual(d.maybe.map((p) => [p.name, p.me]), [["Mike", true]], "members see who said Maybe");
  assert.equal(d.myPayments.totalCents, 0, "nothing to pay");
  assert.equal(expect(await mem.put(`/tours/${tripId}/me`, { answer: "maybe" }), 200).answer, "maybe", "again is fine");
  const list = expect(await mem.get("/tours"), 200).tours[0];
  assert.deepEqual([list.yesCount, list.waitCount, list.maybeCount, list.mine.answer], [2, 0, 1, "maybe"]);
  assert.deepEqual(expect(await org.get("/tours/" + tripId), 200).notJoining, [], "a Maybe isn't a No");
  // Organisers can set Maybe too, but a Maybe has no team
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "maybe", team: "blue" }), 400);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "perhaps" }), 400);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "wait" }), 200);
  d = expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "maybe" }), 200);
  assert.deepEqual([d.waiting, d.maybe.map((p) => p.name)], [[], ["Mike"]]);
  // From Maybe to Yes when the tour is full: the waiting list
  assert.equal(expect(await mem.put(`/tours/${tripId}/me`, { answer: "yes" }), 200).answer, "wait");
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
});
await step("Organisers record payments: each player's Total, Total payments and Balance outstanding", async () => {
  const pay = (who, mid, b) => who.post(`/tours/${tripId}/players/${mid}/payments`, b);
  const acct = (d, mid) => { const p = d.payments.players.find((x) => x.memberId === mid); return p && [p.totalCents, p.paidCents, p.balanceCents, p.answer]; };
  expect(await pay(mem, adminId, { amount: "100" }), FORBIDDEN);
  expect(await pay(org, memId, { amount: "100" }), 400); // Mike isn't in the tour
  for (const amount of ["", "0", "abc", "-5", "12.345", "1000000"]) expect(await pay(org, adminId, { amount }), 400);
  expect(await pay(org, adminId, { amount: "100", paidOn: "2026-13-01" }), 400);
  let d = expect(await pay(org, adminId, { amount: "500", paidOn: nzDate(-10), note: "Deposit" }), 200);
  assert.deepEqual(acct(d, adminId), [85000, 50000, 35000, "yes"]);
  d = expect(await pay(org, adminId, { amount: "$350" }), 200);
  const fran = d.payments.players.find((x) => x.memberId === adminId);
  assert.deepEqual(fran.payments.map((x) => [x.amountCents, x.paidOn, x.note]), [[50000, nzDate(-10), "Deposit"], [35000, nzDate(0), ""]], "today when no day is given");
  assert.equal(fran.balanceCents, 0, "paid in full");
  d = expect(await pay(admin, orgId, { amount: "100.50" }), 200);
  assert.deepEqual([d.payments.totalCents, d.payments.paidCents, d.payments.balanceCents], [170000, 95050, 74950], "the tour's totals");
  assert.deepEqual(d.payments.players.map((x) => x.name), ["Fran", "Olivia"]);
  // A member sees only their own; someone waiting has no total, so a payment from them is owed back
  const w = expect(await mem.put(`/tours/${tripId}/me`, { answer: "yes" }), 200);
  assert.equal(w.answer, "wait"); assert.equal(w.payments, undefined, "members don't see everyone's payments");
  assert.deepEqual(w.myPayments, { totalCents: 0, paidCents: 0, checkingCents: 0, balanceCents: 0, payments: [] });
  d = expect(await pay(org, memId, { amount: "200" }), 200);
  assert.deepEqual(acct(d, memId), [0, 20000, -20000, "wait"]);
  const m = (await tourOf(mem)).myPayments;
  assert.deepEqual([m.totalCents, m.paidCents, m.balanceCents, m.payments.length], [0, 20000, -20000, 1]);
  assert.deepEqual((await tourOf(org)).myPayments.paidCents, 10050, "an organiser sees their own too");
  // Taken out of the tour, their payment still shows until it's dealt with
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
  d = await tourOf(org);
  assert.deepEqual(acct(d, memId), [0, 20000, -20000, ""]);
  // A payment recorded by mistake is deleted
  const mikePay = d.payments.players.find((x) => x.memberId === memId).payments[0].id;
  expect(await mem.del(`/tours/${tripId}/payments/${mikePay}`), FORBIDDEN);
  d = expect(await org.del(`/tours/${tripId}/payments/${mikePay}`), 200);
  assert.equal(acct(d, memId), undefined, "gone from the list");
  expect(await org.del(`/tours/${tripId}/payments/${mikePay}`), NOT_FOUND);
});
await step("A member adds their own payment: it waits for an organiser to check it", async () => {
  const mine = (d) => d.myPayments, add = (who, b) => who.post(`/tours/${tripId}/me/payments`, b);
  expect(await add(mem, { amount: "100" }), 400); // Mike isn't in the tour
  expect(await mem.put(`/tours/${tripId}/me`, { answer: "maybe" }), 200);
  for (const amount of ["", "abc", "-5"]) expect(await add(mem, { amount }), 400);
  expect(await add(mem, { amount: "100", paidOn: nzDate(1) }), 400); // not a day still to come
  let d = expect(await add(mem, { amount: "250", paidOn: nzDate(-1), note: "Bank transfer" }), 200);
  assert.deepEqual([mine(d).paidCents, mine(d).checkingCents, mine(d).balanceCents], [0, 25000, 0], "it doesn't count yet");
  assert.deepEqual(mine(d).payments.map((x) => [x.amountCents, x.paidOn, x.note, x.confirmed]), [[25000, nzDate(-1), "Bank transfer", false]]);
  const pid = mine(d).payments[0].id;
  let o = await tourOf(org);
  assert.deepEqual([o.payments.toCheck, o.payments.checkingCents], [1, 25000]);
  // Mike deletes one of his own while it waits, but nobody else's, and he can't confirm his own
  const pid2 = mine(expect(await add(mem, { amount: "300" }), 200)).payments.find((x) => x.amountCents === 30000).id;
  d = expect(await mem.del(`/tours/${tripId}/payments/${pid2}`), 200);
  assert.deepEqual(mine(d).payments.map((x) => x.id), [pid]);
  expect(await mem.del(`/tours/${tripId}/payments/${o.payments.players.find((x) => x.memberId === adminId).payments[0].id}`), FORBIDDEN);
  expect(await mem.post(`/tours/${tripId}/payments/${pid}/confirm`), FORBIDDEN);
  // An organiser confirms it: it counts now, and only organisers can delete it
  o = expect(await org.post(`/tours/${tripId}/payments/${pid}/confirm`), 200);
  assert.equal(o.payments.toCheck, 0);
  expect(await org.post(`/tours/${tripId}/payments/${pid}/confirm`), 200); // again is fine
  expect(await org.post(`/tours/${tripId}/payments/999999/confirm`), NOT_FOUND);
  d = await tourOf(mem);
  assert.deepEqual([mine(d).paidCents, mine(d).checkingCents, mine(d).balanceCents, mine(d).payments[0].confirmed], [25000, 0, -25000, true]);
  expect(await mem.del(`/tours/${tripId}/payments/${pid}`), FORBIDDEN);
  // An organiser's own counts straight away
  d = expect(await add(org, { amount: "50" }), 200);
  assert.deepEqual([mine(d).paidCents, mine(d).checkingCents], [15050, 0]);
  const orgPay = mine(d).payments.find((x) => x.amountCents === 5000).id;
  for (const x of [orgPay, pid]) expect(await org.del(`/tours/${tripId}/payments/${x}`), 200);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
});
await step("An organiser changes the tour: the courses and places to stay are replaced", async () => {
  expect(await mem.put("/tours/" + tripId, tourBody()), FORBIDDEN);
  const d = expect(await org.put("/tours/" + tripId, tourBody({ name: "Taupō Tour", maxPlayers: "", cost: "",
    courses: [{ course: "Lake Course", playDate: nzDate(43) }], stays: [] })), 200);
  assert.deepEqual([d.tour.name, d.tour.maxPlayers, d.tour.costCents, d.courses.map((c) => [c.course, c.teeTime, c.directions]), d.stays],
    ["Taupō Tour", null, 0, [["Lake Course", "", ""]], []]);
  assert.equal(d.players.length, 2, "the players stay");
});
await step("Once the tour starts, members can't join here, but can still say they're not joining", async () => {
  const s = expect(await org.post("/tours", tourBody({ name: "On now", startDate: nzDate(-1), endDate: nzDate(1), courses: [], stays: [], maxPlayers: "" })), 200).tour.id;
  expect(await mem.put(`/tours/${s}/me`, { answer: "yes" }), 400);
  expect(await mem.put(`/tours/${s}/me`, { answer: "maybe" }), 400); // too late for Maybe
  assert.equal(expect(await mem.put(`/tours/${s}/me`, { answer: "no" }), 200).answer, "no");
  const over = expect(await org.post("/tours", tourBody({ name: "Over", startDate: nzDate(-5), endDate: nzDate(-2), courses: [], stays: [] })), 200).tour.id;
  expect(await mem.put(`/tours/${over}/me`, { answer: "no" }), 400);
  for (const x of [s, over]) expect(await org.del("/tours/" + x), 200);
});
await step("Before a tour's bookings open, members can't say Yes or Maybe; an organiser can still add them", async () => {
  expect(await org.post("/tours", tourBody({ name: "Later", bookingsOpenOn: nzDate(41), courses: [], stays: [] })), 400); // after it starts
  const d = expect(await org.post("/tours", tourBody({ name: "Later", bookingsOpenOn: nzDate(10), courses: [], stays: [], maxPlayers: "" })), 200);
  const s = d.tour.id;
  assert.deepEqual([d.tour.bookingsOpenOn, d.tour.bookingsOpen], [nzDate(10), false]);
  assert.equal(expect(await mem.get("/tours"), 200).tours.find((t) => t.id === s).bookingsOpen, false);
  expect(await mem.put(`/tours/${s}/me`, { answer: "yes" }), 400);
  expect(await mem.put(`/tours/${s}/me`, { answer: "maybe" }), 400);
  assert.equal(expect(await mem.put(`/tours/${s}/me`, { answer: "no" }), 200).answer, "no");
  expect(await org.put(`/tours/${s}/players/${memId}`, { answer: "yes" }), 200);
  assert.equal(expect(await mem.put(`/tours/${s}/me`, { lastTeam: "red" }), 200).mine.answer, "yes", "put in by an organiser, they keep it");
  const open = expect(await org.put("/tours/" + s, tourBody({ name: "Later", bookingsOpenOn: nzDate(0), courses: [], stays: [], maxPlayers: "" })), 200).tour;
  assert.deepEqual([open.bookingsOpenOn, open.bookingsOpen], [nzDate(0), true], "open from today");
  assert.equal(expect(await org.put("/tours/" + s, tourBody({ name: "Later", courses: [], stays: [] })), 200).tour.bookingsOpenOn, null, "left out: open now");
  expect(await org.del("/tours/" + s), 200);
});
// A tour's games are golf tour events (migration 0062): these set one up or change it as the event form does, and answer
// the tour with the game's id in it (gameId) and its event's (eventId)
const tourGame = async (tid, b) => {
  const g = expect(await org.post("/games", { format: "singles", tour: true, tourId: tid, ...b }), 200).game;
  return { ...expect(await org.get("/tours/" + tid), 200), gameId: g.tourGameId, eventId: g.id };
};
const eventOf = async (tid, gid) => expect(await org.get("/tours/" + tid), 200).games.find((g) => g.id === gid).eventId;
const changeGame = async (tid, gid, b) => org.patch("/games/" + (await eventOf(tid, gid)), b);
const changed = async (tid, gid, b) => { expect(await changeGame(tid, gid, b), 200); return expect(await org.get("/tours/" + tid), 200); };
await step("Organisers set up the tour's games and make each draw, Blue v Red; members see a draw once it's shown", async () => {
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "yes", team: "blue" }), 200);
  const lake = { courseId: "", course: "Lake Course" };
  expect(await mem.post("/games", { tour: true, tourId: tripId, playDate: nzDate(43), format: "singles" }), FORBIDDEN);
  expect(await org.post("/games", { tour: true, tourId: tripId, playDate: nzDate(39), format: "singles", ...lake }), 400); // not one of the tour's days
  expect(await org.post("/games", { tour: true, tourId: 999999, playDate: nzDate(43), format: "singles", ...lake }), NOT_FOUND);
  let d = await tourGame(tripId, { playDate: nzDate(43), teeTime: "13:00", ...lake });
  const sg = d.gameId;
  d = await tourGame(tripId, { playDate: nzDate(43), format: "better_ball", name: "Morning four-ball", teeTime: "08:00", ...lake });
  const fb = d.gameId;
  const game = (x, gid) => x.games.find((g) => g.id === gid);
  assert.deepEqual(d.games.map((g) => [g.id, g.name, g.format, g.courses, g.shown, g.matchCount]),
    [[fb, "Morning four-ball", "better_ball", ["Lake Course"], false, 0], [sg, "", "singles", ["Lake Course"], false, 0]], "by day, then first tee");
  // The draw: one player a side in singles, each on their own team's side, once a game
  const draw = (gid, matches, rev) => org.put(`/tours/${tripId}/games/${gid}/draw`, { rev, matches });
  expect(await mem.put(`/tours/${tripId}/games/${sg}/draw`, { matches: [] }), FORBIDDEN);
  expect(await draw(sg, [{ blue: [adminId, memId], red: [orgId] }]), 400);
  expect(await draw(sg, [{ blue: [orgId], red: [adminId] }]), 400);
  expect(await draw(sg, [{ blue: [adminId], red: [orgId] }, { blue: [adminId] }]), 400);
  expect(await draw(sg, [{ blue: [adminId], teeTime: "1pm" }]), 400);
  d = expect(await draw(sg, [{ teeTime: "13:00", blue: [adminId], red: [orgId] }, {}, { teeTime: "13:08", blue: [memId] }], 0), 200);
  assert.deepEqual(game(d, sg).matches.map((m) => [m.matchNo, m.teeTime, m.blue.map((p) => p.name), m.red.map((p) => p.name)]),
    [[1, "13:00", ["Fran"], ["Olivia"]], [2, "13:08", ["Mike"], []]], "a match with nobody in it is left out");
  assert.equal(game(d, sg).drawRev, 1);
  expect(await draw(sg, [], 0), 409); // someone else saved it since
  // Members don't see the draw until an organiser shows it
  let m = game(await tourOf(mem), sg);
  assert.deepEqual([m.matches, m.matchCount, m.shown], [[], 2, false]);
  d = expect(await org.put(`/tours/${tripId}/games/${sg}`, { shown: true }), 200);
  assert.deepEqual([game(d, sg).format, game(d, sg).teeTime, game(d, sg).shown], ["singles", "13:00", true], "the rest stays");
  m = game(await tourOf(mem), sg);
  assert.deepEqual(m.matches[1].blue.map((p) => [p.name, p.me]), [["Mike", true]]);
  // Four-ball: two a side; the format can't change to one with fewer a side while a match has more
  expect(await draw(fb, [{ blue: [adminId, memId], red: [orgId] }]), 200);
  expect(await changeGame(tripId, fb, { format: "singles" }), 400);
  expect(await changeGame(tripId, fb, { tourId: null }), 400); // not while it has a draw
  // Any of the standard formats, such as Stableford
  assert.equal(game(await changed(tripId, fb, { format: "stableford" }), fb).format, "stableford");
  await changed(tripId, fb, { format: "better_ball" });
  // Someone who moves team stays in the draw, marked for organisers, until it's changed; their old side is refused
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { team: "red" }), 200);
  assert.equal(game(await tourOf(org), fb).matches[0].blue.find((p) => p.name === "Mike").problem, "otherTeam");
  assert.equal(game(await tourOf(mem), sg).matches[1].blue[0].problem, undefined, "members aren't told");
  expect(await draw(fb, [{ blue: [adminId, memId], red: [orgId] }]), 400);
  // The tour's dates can't leave a game out
  expect(await org.put("/tours/" + tripId, tourBody({ name: "Taupō Tour", maxPlayers: "", cost: "", endDate: nzDate(42),
    courses: [{ course: "Lake Course", playDate: nzDate(42) }], stays: [] })), 400);
  // A game moves to another day, and is deleted with its draw
  d = await changed(tripId, fb, { playDate: nzDate(41) });
  assert.deepEqual([game(d, fb).playDate, game(d, fb).courses, game(d, fb).matchCount], [nzDate(41), ["Lake Course"], 1], "it brings its course, which the other game keeps on its own day");
  assert.deepEqual(d.courses.map((c) => [c.course, c.playDate]), [["Lake Course", nzDate(41)], ["Lake Course", nzDate(43)]]);
  expect(await mem.del(`/tours/${tripId}/games/${fb}`), FORBIDDEN);
  const kept = await eventOf(tripId, fb);
  d = expect(await org.del(`/tours/${tripId}/games/${fb}`), 200);
  assert.equal(expect(await org.get("/games/" + kept), 200).game.tourId, null, "taken off the tour, its event stays");
  expect(await org.del("/games/" + kept), 200);
  assert.deepEqual(d.games.map((g) => g.id), [sg]);
  expect(await org.del(`/tours/${tripId}/games/${fb}`), NOT_FOUND);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
  assert.equal(game(await tourOf(org), sg).matches[1].blue[0].problem, "notJoining");
});
await step("A tour game's course is chosen on the game and kept in step with the tour's courses", async () => {
  const t0 = expect(await org.post("/tours", tourBody({ name: "Course Tour", courses: [], stays: [] })), 200), tid = t0.tour.id;
  const cs = (d) => d.courses.map((c) => [c.course, c.playDate, c.teeTime, c.address]), game = (d, gid) => d.games.find((g) => g.id === gid);
  const wainui = expect(await org.get("/courses"), 200).courses.find((c) => c.id === wainuiId).name;
  const save = (courses) => org.put("/tours/" + tid, tourBody({ name: "Course Tour", courses, stays: [] }));
  // Choosing a course on a game adds it to the tour, on that day, with the first tee
  let d = await tourGame(tid, { playDate: nzDate(41), courseId: wainuiId, teeTime: "13:00" });
  const a = d.gameId;
  assert.deepEqual([cs(d), game(d, a).courses], [[[wainui, nzDate(41), "13:00", ""]], [wainui]]);
  // A second game there the same day uses the same course; its start time is the earliest first tee
  d = await tourGame(tid, { playDate: nzDate(41), courseId: wainuiId, teeTime: "08:00" });
  const b = d.gameId;
  assert.deepEqual(cs(d), [[wainui, nzDate(41), "08:00", ""]]);
  assert.equal(game(d, a).tourCourseId, game(d, b).tourCourseId);
  // Two courses the same day: each game says its own
  d = await changed(tid, a, { courseId: null, course: "Hill Course" });
  assert.deepEqual([game(d, a).courses, game(d, b).courses, cs(d).length], [["Hill Course"], [wainui], 2]);
  // On Edit tour, a course's day, start time and address change: its game goes with it; the other stays
  const [w, h] = [d.courses.find((c) => c.courseId), d.courses.find((c) => !c.courseId)];
  d = expect(await save([{ ...w, teeTime: "08:30" }, { ...h, playDate: nzDate(42), address: "1 Hill Road" }]), 200);
  assert.deepEqual([a, b].map((x) => [game(d, x).playDate, game(d, x).teeTime, game(d, x).courses]),
    [[nzDate(42), "13:00", ["Hill Course"]], [nzDate(41), "08:30", [wainui]]]);
  assert.deepEqual([h.id, w.id].sort(), d.courses.map((c) => c.id).sort(), "the courses keep their rows");
  // A page from before (no ids) keeps the games on their courses too
  d = expect(await save(d.courses.map(({ id, ...c }) => c)), 200);
  assert.deepEqual([h.id, w.id].sort(), d.courses.map((c) => c.id).sort());
  // The day's only game changes course: the course changes, without the old one's address; showing the draw touches nothing
  d = await changed(tid, a, { courseId: wainuiId });
  assert.deepEqual(cs(d), [[wainui, nzDate(41), "08:30", ""], [wainui, nzDate(42), "13:00", ""]]);
  d = expect(await org.put(`/tours/${tid}/games/${a}`, { shown: true }), 200);
  assert.deepEqual([game(d, a).courses, game(d, a).shown, d.courses.length], [[wainui], true, 2]);
  // A course with a game on it can't be taken off; it can become another course, and its event goes with it
  expect(await save([d.courses[0]]), 400);
  d = expect(await save([d.courses[0], { ...d.courses[1], courseId: null, course: "Lake Course" }]), 200);
  const ev = expect(await org.get("/games/" + game(d, a).eventId), 200).game;
  assert.deepEqual([game(d, a).courses, ev.course, ev.courseId, ev.playDate, ev.tourName], [["Lake Course"], "Lake Course", null, nzDate(42), "Course Tour"]);
  // An event already set up is linked, and taken off again, on the event
  const free = expect(await org.post("/games", { tour: true, playDate: nzDate(43), format: "scramble", courseId: wainuiId }), 200).game;
  assert.equal(free.tourId, null);
  assert.equal(expect(await org.patch("/games/" + free.id, { tourId: tid }), 200).game.tourId, tid);
  assert.equal((await tourGame(tid, { playDate: nzDate(43), courseId: wainuiId })).games.length, 4);
  // The tour's schedule has the event's details, and the list of events says which tour it's in
  expect(await org.patch("/games/" + free.id, { priceGame: "45", teeTime: "09:10", tee: "59", allowance: 90, format: "stableford" }), 200);
  expect(await mem.put(`/games/${free.id}/booking`, { answer: "yes" }), 200);
  const inTour = expect(await mem.get("/tours/" + tid), 200).games.find((g) => g.eventId === free.id);
  assert.deepEqual([inTour.priceGameCents, inTour.teeTime, inTour.teeName, inTour.allowance, inTour.playing, inTour.myAnswer], [4500, "09:10", "Tee 59", 90, 1, "yes"]);
  assert.equal(expect(await mem.get("/games"), 200).games.find((g) => g.id === free.id).tourId, tid);
  assert.equal(expect(await org.patch("/games/" + free.id, { notes: "Bring a jacket" }), 200).game.tourId, tid, "left out, it stays");
  assert.equal(expect(await org.patch("/games/" + free.id, { tour: false }), 200).game.tourId, null, "not a golf tour event, not in a tour");
  // An event deleted leaves the tour; a tour deleted leaves its events
  expect(await org.del("/games/" + game(d, b).eventId), 200);
  d = expect(await org.get("/tours/" + tid), 200);
  assert.equal(game(d, b), undefined);
  const events = d.games.map((g) => g.eventId).concat(free.id);
  expect(await org.del("/tours/" + tid), 200);
  for (const x of events) { assert.equal(expect(await org.get("/games/" + x), 200).game.tourId, null); expect(await org.del("/games/" + x), 200); }
});
await step("A tour game can be split at the turn: one format for the front 9, another for the back 9, with one draw", async () => {
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "yes", team: "blue" }), 200);
  const game = (x, gid) => x.games.find((g) => g.id === gid);
  const hill = { playDate: nzDate(42), courseId: "", course: "Hill Course", tour: true, tourId: tripId };
  expect(await org.post("/games", { ...hill, format: "foursomes", backFormat: "bingo" }), 400);
  expect(await org.post("/games", { ...hill, format: "singles", backFormat: "foursomes" }), 400); // 1 a side, then 2
  assert.equal(expect(await org.patch("/games/" + (await eventOf(tripId, (await org.get("/tours/" + tripId)).data.games[0].id)), { matchPlay: true }), 200).game.backFormat, "");
  let d = await tourGame(tripId, { ...hill, format: "foursomes", backFormat: "scramble" });
  expect(await org.get(`/games/${d.eventId}/lineup`), 400); // the scoring app can't score two formats
  const sp = d.gameId;
  assert.deepEqual([game(d, sp).format, game(d, sp).backFormat], ["foursomes", "scramble"]);
  // One draw for all 18 holes: two a side, which suits both nines
  d = expect(await org.put(`/tours/${tripId}/games/${sp}/draw`, { matches: [{ blue: [adminId, memId], red: [orgId] }] }), 200);
  assert.equal(game(d, sp).matchCount, 1);
  // The back 9 can't become singles while a side has two; the same format both nines is no split
  expect(await changeGame(tripId, sp, { backFormat: "singles" }), 400);
  d = await changed(tripId, sp, { backFormat: "foursomes" });
  assert.equal(game(d, sp).backFormat, "");
  d = await changed(tripId, sp, { format: "texas", backFormat: "scramble" });
  assert.deepEqual([game(d, sp).format, game(d, sp).backFormat], ["texas", "scramble"]);
  expect(await org.del("/games/" + (await eventOf(tripId, sp))), 200);
  expect(await org.put(`/tours/${tripId}/players/${memId}`, { answer: "" }), 200);
});
await step("Joining a tour accepts its games; leaving it takes the player out of them", async () => {
  const tid = expect(await org.post("/tours", tourBody({ name: "All Games Tour", courses: [], stays: [], maxPlayers: "" })), 200).tour.id;
  const lake = { courseId: "", course: "Lake Course" }, mine = async (who) => expect(await who.get("/tours/" + tid), 200).games.map((g) => g.myAnswer);
  const a = (await tourGame(tid, { playDate: nzDate(41), ...lake })).eventId;
  expect(await mem.put(`/games/${a}/booking`, { answer: "no" }), 200);
  // Joining is a Yes to the games already there (a No from before too), and to the ones added after
  assert.deepEqual(expect(await mem.put(`/tours/${tid}/me`, { answer: "yes" }), 200).games.map((g) => [g.myAnswer, g.playing]), [["yes", 1]]);
  const b = (await tourGame(tid, { playDate: nzDate(42), ...lake })).eventId;
  assert.deepEqual(await mine(mem), ["yes", "yes"]);
  // They can say No to one game, and it stays No whatever else changes
  expect(await mem.put(`/games/${b}/booking`, { answer: "no" }), 200);
  expect(await mem.put(`/tours/${tid}/me`, { lastTeam: "red" }), 200);
  expect(await org.put(`/tours/${tid}/players/${memId}`, { team: "blue" }), 200);
  expect(await org.patch("/games/" + b, { teeTime: "09:00" }), 200);
  assert.deepEqual(await mine(mem), ["yes", "no"]);
  // Someone an organiser puts in, and an event already set up that's linked to the tour
  expect(await org.put(`/tours/${tid}/players/${orgId}`, { answer: "yes" }), 200);
  assert.deepEqual(await mine(org), ["yes", "yes"]);
  const c = expect(await org.post("/games", { tour: true, playDate: nzDate(43), format: "stableford", ...lake }), 200).game.id;
  expect(await org.patch("/games/" + c, { tourId: tid }), 200);
  assert.deepEqual([await mine(mem), await mine(org), await mine(admin)], [["yes", "no", "yes"], ["yes", "yes", "yes"], ["", "", ""]]);
  // An event with a number of players never goes over it
  expect(await org.patch("/games/" + c, { maxPlayers: 2 }), 200);
  expect(await admin.put(`/tours/${tid}/me`, { answer: "yes" }), 200);
  assert.deepEqual(await mine(admin), ["yes", "yes", "wait"]);
  // Leaving the tour (Maybe, No, or taken out) takes them out of its games; a No to the tour from someone who wasn't
  // joining leaves their own answer to a game alone
  expect(await mem.put(`/tours/${tid}/me`, { answer: "maybe" }), 200);
  expect(await org.put(`/tours/${tid}/players/${orgId}`, { answer: "" }), 200);
  assert.deepEqual([await mine(mem), await mine(org)], [["", "", ""], ["", "", ""]]);
  expect(await mem.put(`/games/${a}/booking`, { answer: "yes" }), 200);
  expect(await mem.put(`/tours/${tid}/me`, { answer: "no" }), 200);
  assert.deepEqual(await mine(mem), ["yes", "", ""]);
  expect(await org.del("/tours/" + tid), 200);
  for (const x of [a, b, c]) expect(await org.del("/games/" + x), 200);
});
await step("A tour's draw is its event's groups, which the scoring app loads", async () => {
  const tid = expect(await org.post("/tours", tourBody({ name: "Draw Tour", startDate: nzDate(0), endDate: nzDate(20), courses: [], stays: [], maxPlayers: "" })), 200).tour.id;
  const lake = { courseId: "", course: "Lake Course" };
  for (const [id, team] of [[adminId, "blue"], [memId, "blue"], [orgId, "red"]]) expect(await org.put(`/tours/${tid}/players/${id}`, { answer: "yes", team }), 200);
  const made = await tourGame(tid, { playDate: nzDate(20), teeTime: "08:00", format: "two_stc", ...lake }), e = made.eventId, gid = made.gameId;
  const draw = (matches) => org.put(`/tours/${tid}/games/${gid}/draw`, { matches });
  const places = async (who) => Object.fromEntries(expect(await who.get(`/games/${e}/lineup`), 200).players.map((p) => [p.key, [p.team, p.matchNo, p.groupPos]]));
  const m = (id) => "m" + id;
  // Groups made on the event itself are replaced by the draw
  expect(await org.put(`/games/${e}/bookings/${memId}`, { team: "red", matchNo: 4 }), 200);
  expect(await draw([{ teeTime: "08:30", blue: [memId, adminId], red: [orgId] }]), 200);
  assert.deepEqual(await places(org), { [m(memId)]: ["blue", 1, 1], [m(adminId)]: ["blue", 1, 2], [m(orgId)]: ["red", 1, 1] });
  let d = expect(await org.get(`/games/${e}/lineup`), 200);
  assert.deepEqual([d.game.drawn, d.game.groups[0].time, d.game.groups[1].time], [true, "08:30", "08:08"], "the draw's tee time, then the event's");
  assert.equal(expect(await org.get(`/games/${e}/scores`), 200).groups[0].time, "08:30");
  // Members see no groups, and can't load the players, until the draw is shown
  d = expect(await mem.get("/games/" + e), 200);
  assert.deepEqual([d.mine.matchNo, d.going.map((p) => p.matchNo)], [0, [0, 0, 0]]);
  expect(await mem.get(`/games/${e}/lineup`), 400);
  expect(await org.put(`/tours/${tid}/games/${gid}`, { shown: true }), 200);
  assert.equal(expect(await mem.get("/games/" + e), 200).mine.matchNo, 1);
  assert.deepEqual((await places(mem))[m(memId)], ["blue", 1, 1]);
  // While there's a draw the groups are changed there only
  expect(await org.put(`/games/${e}/bookings/${memId}`, { team: "red", matchNo: 1 }), 400);
  expect(await org.post(`/games/${e}/draw`, { perSide: 2 }), 400);
  expect(await org.post(`/games/${e}/swap-matches`, { a: 1, b: 2 }), 400);
  expect(await org.post(`/games/${e}/swap-players`, { a: m(memId), b: m(orgId) }), 400);
  expect(await org.put(`/games/${e}/groups/1`, { time: "09:00" }), 400);
  assert.deepEqual(expect(await org.put(`/games/${e}/groups/1`, { hole: 10 }), 200).groups[0], { group: 1, time: "08:30", hole: 10 });
  const guest = expect(await org.post(`/games/${e}/guests`, { name: "Gail Guest" }), 200).guest.id;
  expect(await org.patch(`/games/${e}/guests/${guest}`, { team: "red", matchNo: 1 }), 200);
  expect(await org.put(`/games/${e}/bookings/${memId}`, { cart: true, team: "blue", matchNo: 1 }), 200);
  // Someone who says No comes out, the draw says so, and a Yes puts them back in their match
  expect(await mem.put(`/games/${e}/booking`, { answer: "no" }), 200);
  assert.equal((await places(org))[m(memId)], undefined);
  assert.equal(expect(await org.get("/tours/" + tid), 200).games[0].matches[0].blue[0].problem, "notPlaying");
  expect(await mem.put(`/games/${e}/booking`, { answer: "yes" }), 200);
  assert.deepEqual((await places(org))[m(memId)], ["blue", 1, 1]);
  // The same for someone who leaves the tour and joins it again
  expect(await org.put(`/tours/${tid}/players/${memId}`, { answer: "no" }), 200);
  expect(await org.put(`/tours/${tid}/players/${memId}`, { answer: "yes", team: "blue" }), 200);
  assert.deepEqual((await places(org))[m(memId)], ["blue", 1, 1]);
  // Changing the event keeps the groups; a changed draw changes them; no draw, no groups
  expect(await org.patch("/games/" + e, { teeTime: "08:10", notes: "Early start" }), 200);
  expect(await draw([{ blue: [adminId], red: [] }, { teeTime: "08:40", blue: [memId], red: [orgId] }]), 200);
  assert.deepEqual(await places(org), { [m(adminId)]: ["blue", 1, 1], [m(memId)]: ["blue", 2, 1], [m(orgId)]: ["red", 2, 1], ["g" + guest]: ["red", 1, 2] });
  // On the day members get the groups whether or not the draw was shown; closed for everyone, the draw can't change
  const now = await tourGame(tid, { playDate: nzDate(0), format: "singles", ...lake });
  const drawNow = () => org.put(`/tours/${tid}/games/${now.gameId}/draw`, { matches: [{ blue: [memId], red: [orgId] }] });
  expect(await drawNow(), 200);
  assert.equal(expect(await mem.get(`/games/${now.eventId}/lineup`), 200).players.find((p) => p.me).matchNo, 1);
  expect(await org.post(`/games/${now.eventId}/close-round`), 200);
  expect(await drawNow(), 400);
  expect(await org.post(`/games/${now.eventId}/reopen-round`), 200);
  expect(await drawNow(), 200);
  expect(await org.del("/games/" + now.eventId), 200);
  expect(await draw([]), 200);
  assert.deepEqual((await places(org))[m(memId)], ["", 0, null]);
  expect(await org.put(`/games/${e}/bookings/${memId}`, { team: "red", matchNo: 1 }), 200); // and the event's own groups again
  expect(await org.del("/tours/" + tid), 200);
  expect(await org.del("/games/" + e), 200);
});
await step("What each hole is decided on is chosen on the event: Stableford points for 2 scores to count and Singles match play", async () => {
  const make = async (b) => expect(await org.post("/games", { playDate: nzDate(3), ...b }), 200).game;
  const made = [];
  for (const [format, basis] of [["two_stc", "stableford"], ["singles", "stableford"], ["better_ball", "net"], ["best_balls", "stableford"], ["stableford", null], ["skins", null]]) {
    const g = await make({ format }); made.push(g.id); assert.equal(g.basis, basis, format);
  }
  const id = made[0];
  expect(await org.post("/games", { playDate: nzDate(3), format: "two_stc", basis: "gross" }), 400);
  assert.equal(expect(await org.patch("/games/" + id, { basis: "net" }), 200).game.basis, "net");
  assert.equal(expect(await org.patch("/games/" + id, { notes: "x" }), 200).game.basis, "net", "left out, it stays");
  assert.equal(expect(await org.get(`/games/${id}/lineup`), 200).game.basis, "net");
  assert.equal(expect(await org.patch("/games/" + id, { basis: "" }), 200).game.basis, "stableford");
  for (const x of made) expect(await org.del("/games/" + x), 200);
});
await step("An organiser deletes the tour, with its players", async () => {
  expect(await mem.del("/tours/" + tripId), FORBIDDEN);
  for (const g of (await tourOf(org)).games) expect(await org.del("/games/" + g.eventId), 200);
  expect(await org.del("/tours/" + tripId), 200);
  expect(await mem.get("/tours/" + tripId), NOT_FOUND);
  assert.equal(expect(await mem.get("/tours"), 200).tours.length, 0);
  for (const [id, index] of tourIndexes) if ([orgId, adminId, memId].includes(id)) expect(await admin.patch("/members/" + id, { handicapIndex: index ?? "" }), 200);
});

console.log("\nMoney in: payments for events, and the Finance page");
let finGame;
await step("A member adds their payment for an event: it counts once an organiser confirms it", async () => {
  const gid = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford", priceGame: "25", priceCart: "30" }), 200).game.id;
  expect(await mem.post(`/games/${gid}/me/payments`, { amount: "25" }), 400); // not playing yet
  expect(await mem.put(`/games/${gid}/booking`, { answer: "yes", cart: true }), 200);
  expect(await mem.post(`/games/${gid}/me/payments`, { amount: "55", particulars: "x".repeat(13) }), 400); // 12 characters at most
  expect(await mem.post(`/games/${gid}/me/payments`, { amount: "55", paidOn: nzDate(1) }), 400); // not a day still to come
  expect(await mem.post(`/games/${gid}/me/payments`, { amount: "55", paidOn: nzDate(-1), particulars: "MIKE", code: "GAME", reference: "TEST" }), 200);
  let d = expect(await mem.get("/games/" + gid), 200);
  assert.deepEqual([d.myPayments.totalCents, d.myPayments.paidCents, d.myPayments.checkingCents, d.mine.paid], [5500, 0, 5500, false]);
  assert.deepEqual(d.myPayments.payments.map((x) => [x.amountCents, x.paidOn, x.particulars, x.code, x.reference, x.confirmed]), [[5500, nzDate(-1), "MIKE", "GAME", "TEST", false]]);
  assert.equal(d.payments, undefined, "members don't see everyone's payments");
  const pid = d.myPayments.payments[0].id;
  assert.equal(expect(await org.get("/games/" + gid), 200).payments.toCheck, 1);
  expect(await mem.post(`/games/${gid}/payments/${pid}/confirm`), FORBIDDEN);
  expect(await org.post(`/games/${gameId}/payments/${pid}/confirm`), NOT_FOUND); // not that event's
  expect(await org.post(`/games/${gid}/payments/${pid}/confirm`), 200);
  d = expect(await mem.get("/games/" + gid), 200);
  assert.deepEqual([d.myPayments.paidCents, d.myPayments.balanceCents, d.mine.paid], [5500, 0, true], "paid in full counts as paid");
  assert.equal(expect(await mem.get("/games"), 200).games.find((x) => x.id === gid).mine.paid, true);
  let o = expect(await org.get("/games/" + gid), 200);
  const b = o.bookings.find((x) => x.memberId === memId);
  assert.deepEqual([b.paid, b.paidTick, b.paidCents, o.totals.paidCents], [true, false, 5500, 5500]);
  // A guest pays for themselves: an organiser records it
  const gst = expect(await org.post(`/games/${gid}/guests`, { name: "Gail Guest" }), 200).guest.id;
  expect(await mem.post(`/games/${gid}/payments`, { guestId: gst, amount: "25" }), FORBIDDEN);
  expect(await org.post(`/games/${gid}/payments`, { guestId: gst, amount: "20", reference: "GAIL" }), 200);
  o = expect(await org.get("/games/" + gid), 200);
  assert.deepEqual([o.guests[0].paid, o.guests[0].paidCents, o.totals.owedCents, o.totals.paidCents], [false, 2000, 8000, 7500], "part paid");
  finGame = gid;
});
await step("The Finance page is for the admin only: every payment in the financial year, and payments the admin enters", async () => {
  expect(await org.get("/finance"), FORBIDDEN);
  expect(await mem.get("/finance"), FORBIDDEN);
  let d = expect(await admin.get("/finance"), 200);
  assert.deepEqual([d.from.slice(5), d.to.slice(5), +d.to.slice(0, 4) - d.year], ["04-01", "03-31", 1], "1 April to 31 March");
  const ev = d.receipts.filter((r) => r.items.some((i) => i.gameId === finGame));
  assert.deepEqual(ev.map((r) => [r.payerName, r.amountCents, r.confirmed]).sort(), [["Gail Guest", 2000, true], ["Mike", 5500, true]]);
  // A payment split across the yearly fee and shirts: the parts must add up to the payment
  const body = { memberId: memId, amount: "120", paidOn: nzDate(0), particulars: "MIKE", code: "FEE", reference: "SHIRT" };
  const parts = [{ kind: "fee", amount: "100" }, { kind: "shirts", amount: "20" }];
  expect(await org.post("/finance/receipts", { ...body, items: parts }), FORBIDDEN);
  expect(await admin.post("/finance/receipts", { ...body, items: [{ kind: "fee", amount: "100" }, { kind: "shirts", amount: "10" }] }), 400);
  expect(await admin.post("/finance/receipts", { ...body, items: [] }), 400);
  expect(await admin.post("/finance/receipts", { ...body, items: [{ kind: "food", amount: "120" }] }), 400);
  expect(await admin.post("/finance/receipts", { ...body, items: [{ kind: "game", amount: "120" }] }), NOT_FOUND); // no event chosen
  const rid = expect(await admin.post("/finance/receipts", { ...body, items: parts }), 200).id;
  // Someone who isn't a member, by name
  expect(await admin.post("/finance/receipts", { payerName: "", amount: "5", items: [{ kind: "other", amount: "5" }] }), 400);
  const other = expect(await admin.post("/finance/receipts", { payerName: "A. Sponsor", amount: "500", items: [{ kind: "other", amount: "500" }] }), 200).id;
  d = expect(await admin.get("/finance"), 200);
  const kind = (k) => d.byKind.find((x) => x.kind === k).totalCents;
  assert.deepEqual([kind("fee"), kind("shirts"), kind("other")], [10000, 2000, 50000]);
  assert.deepEqual(d.receipts.find((r) => r.id === other), { id: other, paidOn: nzDate(0), memberId: null, payerName: "A. Sponsor", amountCents: 50000,
    particulars: "", code: "", reference: "", note: "", confirmed: true, items: [{ kind: "other", gameId: null, guestId: null, tourId: null, feeYear: null, amountCents: 50000, what: "" }] });
  // The admin changes a payment: all of it for the yearly fee
  expect(await admin.put("/finance/receipts/" + rid, { ...body, items: [{ kind: "fee", amount: "120" }] }), 200);
  d = expect(await admin.get("/finance"), 200);
  assert.deepEqual(d.receipts.find((r) => r.id === rid).items.map((i) => [i.kind, i.amountCents]), [["fee", 12000]]);
  // A payment that also pays for other things isn't deleted from an event's screen: the admin does it on the Finance page
  const split = expect(await admin.post("/finance/receipts", { memberId: memId, amount: "35", items: [{ kind: "game", gameId: finGame, amount: "25" }, { kind: "other", amount: "10" }] }), 200).id;
  assert.ok(expect(await org.get("/games/" + finGame), 200).payments.list.find((x) => x.id === split).split);
  expect(await org.del(`/games/${finGame}/payments/${split}`), 400);
  for (const x of [split, other, rid]) expect(await admin.del("/finance/receipts/" + x), 200);
  expect(await admin.del("/finance/receipts/" + other), NOT_FOUND);
});
await step("Reports: an event's payments and a tour's, for the admin", async () => {
  expect(await org.get("/finance/reports/game/" + finGame), FORBIDDEN);
  const d = expect(await admin.get("/finance/reports/game/" + finGame), 200);
  assert.deepEqual(d.rows.map((r) => [r.name, r.guest, r.gameCents, r.cartCents, r.totalCents, r.paidCents, r.outstandingCents]),
    [["Mike", false, 2500, 3000, 5500, 5500, 0], ["Gail Guest", true, 2500, 0, 2500, 2000, 500]]);
  const tid = expect(await org.post("/tours", tourBody({ name: "Report Tour", maxPlayers: "" })), 200).tour.id;
  expect(await mem.put(`/tours/${tid}/me`, { answer: "yes" }), 200);
  expect(await org.post(`/tours/${tid}/players/${memId}/payments`, { amount: "300", particulars: "MIKE", code: "TOUR" }), 200);
  const t = expect(await admin.get("/finance/reports/tour/" + tid), 200);
  assert.deepEqual(t.rows.map((r) => [r.name, r.totalCents, r.paidCents, r.outstandingCents]), [["Mike", 85000, 30000, 55000]]);
  const mine = expect(await mem.get("/tours/" + tid), 200).myPayments.payments[0];
  assert.deepEqual([mine.particulars, mine.code, mine.confirmed], ["MIKE", "TOUR", true]);
  expect(await org.del("/tours/" + tid), 200);
});
await step("Money out: the admin records what the club pays, its type (a usual one or their own) and the event it was for", async () => {
  const day = nzDate(-2), fy = +day.slice(5, 7) >= 4 ? +day.slice(0, 4) : +day.slice(0, 4) - 1;
  const body = { paidOn: day, payee: "Wainui Golf Club", description: "Green fees for 4 players", category: "green FEES", amount: "450", gameId: finGame };
  expect(await org.post("/finance/out", body), FORBIDDEN);
  expect(await org.get("/finance/out"), FORBIDDEN);
  expect(await admin.post("/finance/out", { ...body, amount: "" }), 400);
  expect(await admin.post("/finance/out", { ...body, payee: "" }), 400);
  expect(await admin.post("/finance/out", { ...body, category: "" }), 400);
  expect(await admin.post("/finance/out", { ...body, gameId: 999999 }), NOT_FOUND);
  // A usual type is written as the list has it; the admin's own words are kept
  const a = expect(await admin.post("/finance/out", body), 200).payment;
  assert.deepEqual([a.category, a.amountCents, a.gameId, a.payee, a.paidOn], ["Green fees", 45000, finGame, "Wainui Golf Club", day]);
  const b = expect(await admin.post("/finance/out", { paidOn: day, payee: "Trophy Shop", category: "Engraving", amount: "35.50" }), 200).payment;
  let d = expect(await admin.get("/finance/out?year=" + fy), 200);
  assert.deepEqual([d.payments.length, d.totalCents, d.byKind.map((k) => [k.name, k.totalCents])], [2, 48550, [["Green fees", 45000], ["Engraving", 3550]]]);
  assert.deepEqual([d.categories.slice(-1)[0], d.payees.sort()], ["Engraving", ["Trophy Shop", "Wainui Golf Club"]]);
  // Changed to a usual type and to the event: the event's report shows both costs and what it made
  expect(await admin.put("/finance/out/" + b.id, { paidOn: day, payee: "Trophy Shop", category: "Prizes", amount: "35.50", gameId: finGame }), 200);
  let r = expect(await admin.get("/finance/reports/game/" + finGame), 200);
  assert.deepEqual([r.costs.map((o) => [o.payee, o.category, o.amountCents]).sort(), r.costCents, r.netCents],
    [[["Trophy Shop", "Prizes", 3550], ["Wainui Golf Club", "Green fees", 45000]], 48550, r.receivedCents - 48550]);
  assert.ok(r.receivedCents > 0, "the event has money in");
  expect(await admin.del("/finance/out/" + a.id), 200);
  expect(await admin.del("/finance/out/" + a.id), NOT_FOUND);
  r = expect(await admin.get("/finance/reports/game/" + finGame), 200);
  assert.deepEqual([r.costCents, r.costs.length], [3550, 1]);
  expect(await admin.del("/finance/out/" + b.id), 200);
  d = expect(await admin.get("/finance/out?year=" + fy), 200);
  assert.deepEqual([d.payments.length, d.totalCents], [0, 0]);
});
await step("The club's bank account shows where members pay", async () => {
  expect(await admin.put("/finance/settings", { accountName: "AGA", accountNumber: "12345" }), 400);
  expect(await org.put("/finance/settings", { accountName: "AGA", accountNumber: "12-3456-7890123-00" }), FORBIDDEN);
  expect(await admin.put("/finance/settings", { accountName: "AGA", accountNumber: "12-3456-7890123-00" }), 200);
  assert.deepEqual(expect(await mem.get("/games/" + finGame), 200).payTo, { name: "AGA", number: "12-3456-7890123-00" });
  // An event with money in isn't deleted (cancel it instead): the admin deletes its payments on the Finance page first
  expect(await delGame(finGame), 409);
  const paid = expect(await admin.get("/finance"), 200).receipts.filter((r) => r.items.some((i) => i.gameId === finGame));
  assert.ok(paid.length >= 2, "Mike's and Gail's payments");
  for (const r of paid) expect(await admin.del("/finance/receipts/" + r.id), 200);
  expect(await delGame(finGame), 200);

});
await step("The AGA yearly fee: full members pay it in two halves, pro rata from the month they join, to the nearest dollar", async () => {
  const y = +nzDate(0).slice(0, 4) - 1; // last year, so both halves are due
  expect(await org.put(`/finance/fees/${y}`, { amount: "250" }), FORBIDDEN);
  expect(await org.get(`/finance/fees?year=${y}`), FORBIDDEN);
  expect(await admin.put(`/finance/fees/${y}`, { amount: "lots" }), 400);
  expect(await admin.put(`/finance/fees/${y}`, { amount: "250" }), 200);
  // Joined in February: 5 of January to June's 6 months (NZ$104.17, to the nearest dollar NZ$104), and all of July to December
  const fee = async (year = y) => expect(await mem.get(`/me/fee?year=${year}`), 200);
  // A joining day still to come: nothing for this year
  assert.equal(expect(await org.patch("/members/" + memId, { joinedOn: `${y + 2}-03-01` }), 200).member.joinedOn, `${y + 2}-03-01`);
  assert.deepEqual([(await fee()).applies, (await fee()).myPayments.totalCents], [true, 0]);
  assert.equal(expect(await org.patch("/members/" + memId, { joinedOn: `${y}-02-20` }), 200).member.joinedOn, `${y}-02-20`);
  let d = await fee();
  assert.deepEqual([d.applies, d.amountCents, d.myPayments.halves.map((h) => [h.months, h.cents, h.due]), d.myPayments.totalCents],
    [true, 25000, [[5, 10400, true], [6, 12500, true]], 22900]);
  // Joined in November: nothing for January to June, and 2 of July to December's 6 months (NZ$41.67, so NZ$42)
  expect(await org.patch("/members/" + memId, { joinedOn: `${y}-11-03` }), 200);
  assert.deepEqual((await fee()).myPayments.halves.map((h) => [h.months, h.cents]), [[0, 0], [2, 4200]]);
  expect(await org.patch("/members/" + memId, { joinedOn: `${y}-02-20` }), 200);
  // Moved from a full member to another membership: their full membership ends today, so they still pay for this year and
  // last, and nothing after it; a day the organiser gives; a full member again, it's cleared
  let m = expect(await org.patch("/members/" + memId, { membership: "waiting" }), 200).member;
  assert.equal(m.fullUntil, nzDate(0));
  assert.deepEqual([(await fee()).applies, (await fee(y + 1)).applies, (await fee(y + 2)).applies], [true, true, false]);
  expect(await org.patch("/members/" + memId, { fullUntil: `${y - 1}-12-31` }), 200);
  expect(await mem.post("/me/fee/payments", { amount: "100", year: y }), 400);
  assert.deepEqual([(await fee()).applies, (await fee()).myPayments.totalCents, (await fee()).endOn], [false, 0, `${y - 1}-12-31`]);
  assert.equal(expect(await org.patch("/members/" + memId, { membership: "full" }), 200).member.fullUntil, "");
  // Only for a year whose fee is set; a year still to come shows its whole fee
  expect(await admin.put(`/finance/fees/${y + 2}`, { amount: "300" }), 200);
  d = await fee(y + 2);
  assert.deepEqual([d.myPayments.totalCents, d.myPayments.dueSoFarCents, d.myPayments.balanceCents], [30000, 0, 30000]);
  expect(await admin.put(`/finance/fees/${y + 2}`, { amount: "" }), 200);
  expect(await mem.post("/me/fee/payments", { amount: "100", year: y - 1 }), 400);
  // A member adds their payment: it waits for the admin to check it, and they can delete it while it waits
  expect(await mem.post("/me/fee/payments", { amount: "5", year: y }), 200);
  expect(await mem.post("/me/fee/payments", { amount: "100", year: y, particulars: "MIKE", code: "FEE", reference: String(y) }), 200);
  d = await fee();
  assert.deepEqual([d.myPayments.paidCents, d.myPayments.checkingCents], [0, 10500]);
  expect(await mem.del("/me/fee/payments/" + d.myPayments.payments[0].id), 200);
  const pid = (await fee()).myPayments.payments[0].id;
  let r = expect(await admin.get(`/finance/fees?year=${y}`), 200);
  const mike = () => r.rows.find((x) => x.name === "Mike");
  assert.deepEqual([r.amountCents, mike().yearCents, mike().dueCents, mike().dueSoFarCents, mike().paidCents, mike().checkingCents, mike().outstandingCents], [25000, 22900, 22900, 22900, 0, 10000, 22900]);
  assert.ok(r.rows.every((x) => x.membership === "full"), "only full members owe it");
  expect(await admin.post(`/finance/receipts/${pid}/confirm`), 200);
  // The admin enters a payment for the year's fee on the Finance page
  expect(await admin.post("/finance/receipts", { memberId: memId, amount: "29", items: [{ kind: "fee", amount: "29", feeYear: y }] }), 200);
  r = expect(await admin.get(`/finance/fees?year=${y}`), 200);
  assert.deepEqual([mike().paidCents, mike().checkingCents, mike().outstandingCents], [12900, 0, 10000]);
  assert.deepEqual(expect(await admin.get("/finance"), 200).receipts.find((x) => x.amountCents === 2900 && x.payerName === "Mike").items.map((i) => [i.feeYear, i.what]), [[y, String(y)]]);
  // A confirmed payment stays the admin's to change; taking the fee away leaves nothing to pay
  expect(await mem.del("/me/fee/payments/" + pid), FORBIDDEN);
  // Nor can an organiser delete someone else's fee payment, confirmed or still waiting: the fees are the admin's
  expect(await org.del("/me/fee/payments/" + pid), FORBIDDEN);
  expect(await mem.post("/me/fee/payments", { amount: "7", year: y }), 200);
  const waiting = (await fee()).myPayments.payments.find((x) => x.confirmed === false).id;
  expect(await org.del("/me/fee/payments/" + waiting), FORBIDDEN);
  expect(await mem.del("/me/fee/payments/" + waiting), 200);
  expect(await admin.put(`/finance/fees/${y}`, { amount: "" }), 200);
  d = await fee();
  assert.deepEqual([d.amountCents, d.myPayments.totalCents, d.myPayments.paidCents], [null, 0, 12900]);
  assert.equal(expect(await org.patch("/members/" + memId, { joinedOn: "" }), 200).member.joinedOn, "");
});
await step("The AGA Handicap fee: AGA Handicap Members pay it once a year, pro rata from the month they start, to the nearest dollar", async () => {
  const y = +nzDate(0).slice(0, 4) - 1;
  expect(await org.put(`/finance/handicap/${y}`, { amount: "120" }), FORBIDDEN);
  expect(await admin.put(`/finance/handicap/${y}`, { amount: "120" }), 200);
  expect(await admin.put(`/finance/fees/${y}`, { amount: "250" }), 200); // the yearly fee is set apart from it
  expect(await org.patch("/members/" + memId, { joinedOn: `${y}-02-20` }), 200);
  const hcp = async () => expect(await mem.get(`/me/handicap?year=${y}`), 200);
  // Not a handicap member: nothing to pay, and no payments
  let d = await hcp();
  assert.deepEqual([d.kind, d.applies, d.amountCents, d.myPayments.totalCents], ["handicap", false, 12000, 0]);
  expect(await mem.post("/me/handicap/payments", { amount: "120", year: y }), 400);
  // Ticked, with no day of their own: from the day they joined (February, 11 of 12 months: NZ$110), due from that day
  let m = expect(await org.patch("/members/" + memId, { handicapMember: true }), 200).member;
  assert.deepEqual([m.handicapMember, m.handicapFrom, m.handicapUntil], [true, "", ""]);
  d = await hcp();
  assert.deepEqual([d.applies, d.startOn, d.myPayments.halves.map((h) => [h.months, h.of, h.cents, h.dueOn, h.due]), d.myPayments.totalCents],
    [true, `${y}-02-20`, [[11, 12, 11000, `${y}-02-20`, true]], 11000]);
  // Their own day: from March, 10 of 12 months (NZ$100); a day still to come is fine
  assert.equal(expect(await org.patch("/members/" + memId, { handicapFrom: `${y + 2}-01-01` }), 200).member.handicapFrom, `${y + 2}-01-01`);
  assert.equal(expect(await org.patch("/members/" + memId, { handicapFrom: `${y}-03-15` }), 200).member.handicapFrom, `${y}-03-15`);
  assert.deepEqual((await hcp()).myPayments.halves.map((h) => [h.months, h.cents]), [[10, 10000]]);
  // Whatever their membership; the yearly fee stays for full members only
  expect(await org.patch("/members/" + memId, { membership: "guest", fullUntil: `${y - 1}-06-30` }), 200);
  assert.equal((await hcp()).applies, true);
  assert.equal(expect(await mem.get(`/me/fee?year=${y}`), 200).applies, false);
  // Their payment waits for the admin, counts once confirmed, and only for the handicap fee
  const feePaid = expect(await mem.get(`/me/fee?year=${y}`), 200).myPayments.paidCents;
  expect(await mem.post("/me/handicap/payments", { amount: "60", year: y, particulars: "MIKE", code: "HCP", reference: String(y) }), 200);
  d = await hcp();
  assert.deepEqual([d.myPayments.paidCents, d.myPayments.checkingCents], [0, 6000]);
  let r = expect(await admin.get(`/finance/handicap?year=${y}`), 200);
  const mike = () => r.rows.find((x) => x.name === "Mike");
  assert.deepEqual([r.kind, r.amountCents, mike().yearCents, mike().dueCents, mike().checkingCents, mike().startOn], ["handicap", 12000, 10000, 10000, 6000, `${y}-03-15`]);
  expect(await admin.post(`/finance/receipts/${d.myPayments.payments[0].id}/confirm`), 200);
  expect(await admin.post("/finance/receipts", { memberId: memId, amount: "40", items: [{ kind: "handicap", amount: "40", feeYear: y }] }), 200);
  r = expect(await admin.get(`/finance/handicap?year=${y}`), 200);
  assert.deepEqual([mike().paidCents, mike().outstandingCents], [10000, 0]);
  assert.equal(expect(await mem.get(`/me/fee?year=${y}`), 200).myPayments.paidCents, feePaid);
  assert.deepEqual(expect(await admin.get("/finance"), 200).receipts.find((x) => x.amountCents === 4000 && x.payerName === "Mike").items.map((i) => [i.kind, i.feeYear]), [["handicap", y]]);
  // Unticked: resigned today, so they still pay for last year and this year, and nothing after it
  m = expect(await org.patch("/members/" + memId, { handicapMember: false }), 200).member;
  assert.deepEqual([m.handicapMember, m.handicapUntil], [false, nzDate(0)]);
  assert.deepEqual([(await hcp()).applies, expect(await mem.get(`/me/handicap?year=${y + 2}`), 200).applies], [true, false]);
  // Resigned before the year: nothing to pay; their payments stay as paid ahead; ticked again, it's cleared
  expect(await org.patch("/members/" + memId, { handicapUntil: `${y - 1}-12-31` }), 200);
  d = await hcp();
  assert.deepEqual([d.applies, d.myPayments.totalCents, d.myPayments.paidCents], [false, 0, 10000]);
  assert.equal(expect(await org.patch("/members/" + memId, { handicapMember: true }), 200).member.handicapUntil, "");
  expect(await org.patch("/members/" + memId, { handicapMember: false, handicapUntil: "", handicapFrom: "", membership: "full", joinedOn: "" }), 200);
  expect(await admin.put(`/finance/handicap/${y}`, { amount: "" }), 200);
  expect(await admin.put(`/finance/fees/${y}`, { amount: "" }), 200);
});

console.log("\nRemoving a member");
await step("The phone app's banner: the admin uploads pictures and chooses the one in use; everyone gets it", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]).toString("base64");
  assert.equal(expect(await stranger.get("/status"), 200).banner, null, "none chosen: the app shows its own");
  const pic = { image: png, mime: "image/png", width: 1, height: 1, name: "Seaside", pos: 40 };
  expect(await org.post("/banners", pic), FORBIDDEN);
  expect(await org.get("/banners"), FORBIDDEN);
  expect(await admin.post("/banners", { ...pic, mime: "image/gif" }), 400);
  expect(await admin.post("/banners", { ...pic, mime: "image/jpeg" }), 400); // a PNG said to be a JPEG
  expect(await admin.post("/banners", { ...pic, image: "not base64!" }), 400);
  expect(await admin.post("/banners", { ...pic, pos: 101 }), 400);
  expect(await admin.post("/banners", { ...pic, image: Buffer.alloc(285000, 1).toString("base64") }), 400); // over MAX_BANNER_BYTES
  const one = expect(await admin.post("/banners", pic), 200).banner;
  assert.deepEqual([one.inUse, one.pos, one.bytes, one.name], [false, 40, 70, "Seaside"]);
  assert.equal(expect(await stranger.get("/status"), 200).banner, null, "uploaded but not in use yet");
  const two = expect(await admin.post("/banners", { image: jpg, mime: "image/jpeg", width: 1200, height: 800, use: true }), 200).banner;
  assert.deepEqual(expect(await mem.get("/status"), 200).banner, { id: two.id, pos: 55 }, "in use straight away, the middle showing");
  // Choosing the other swaps them, and changes which part shows
  expect(await admin.patch(`/banners/${one.id}`, { use: true, pos: 20 }), 200);
  assert.deepEqual(expect(await stranger.get("/status"), 200).banner, { id: one.id, pos: 20 });
  let list = expect(await admin.get("/banners"), 200).banners;
  assert.deepEqual(list.map((b) => [b.id, b.inUse]), [[two.id, false], [one.id, true]], "newest first, one in use");
  // The picture itself, for anyone, kept by browsers
  const res = await fetch(BASE + "/api/banner/" + one.id);
  assert.deepEqual([res.status, res.headers.get("content-type"), Buffer.from(await res.arrayBuffer()).toString("base64")], [200, "image/png", png]);
  assert.match(res.headers.get("cache-control"), /immutable/);
  expect(await stranger.get("/banner/999999"), NOT_FOUND);
  // Back to the app's own, then deleting the one in use does the same
  expect(await admin.post("/banners/none"), 200);
  assert.equal(expect(await stranger.get("/status"), 200).banner, null);
  expect(await admin.patch(`/banners/${two.id}`, { use: true }), 200);
  expect(await org.del(`/banners/${two.id}`), FORBIDDEN);
  expect(await admin.del(`/banners/${two.id}`), 200);
  expect(await admin.del(`/banners/${two.id}`), NOT_FOUND);
  assert.equal(expect(await stranger.get("/status"), 200).banner, null, "deleting the one in use brings back the app's own");
  expect(await admin.del(`/banners/${one.id}`), 200);
});
await step("The phone app's payment places: all shown to start with, and only the admin changes them", async () => {
  const all = { fees: true, games: true, tours: true };
  assert.deepEqual(expect(await org.get("/status"), 200).appPay, all);
  assert.equal(expect(await stranger.get("/status"), 200).appPay, undefined, "signed out: not sent");
  expect(await org.put("/app-settings", { games: false }), FORBIDDEN);
  expect(await admin.put("/app-settings", { games: "no" }), 400);
  assert.deepEqual(expect(await admin.put("/app-settings", { games: false }), 200).appPay, { ...all, games: false });
  assert.deepEqual(expect(await admin.put("/app-settings", { fees: false, tours: false }), 200).appPay, { fees: false, games: false, tours: false }, "one left out stays");
  assert.deepEqual(expect(await org.get("/status"), 200).appPay, { fees: false, games: false, tours: false });
  assert.deepEqual(expect(await admin.put("/app-settings", all), 200).appPay, all);
});
await step("Vendors: the admin keeps the club's vendors, and Money out offers them without needing one", async () => {
  const v = { name: "Wainui Golf Club", address: "1 Wainui Road", location: "Silverdale", contactName: "Jane Pro", contactNumber: "09 555 0101", gstNumber: "123456789" };
  expect(await org.post("/vendors", v), FORBIDDEN);
  expect(await org.get("/vendors"), FORBIDDEN);
  expect(await admin.post("/vendors", { ...v, name: "" }), 400);
  expect(await admin.post("/vendors", { ...v, gstNumber: "12345" }), 400);
  expect(await admin.post("/vendors", { ...v, contactNumber: "call me" }), 400);
  const one = expect(await admin.post("/vendors", v), 200).vendor;
  assert.equal(one.gstNumber, "123-456-789", "the GST number written the usual way");
  expect(await admin.post("/vendors", { ...v, name: "WAINUI golf club" }), 409); // one vendor a name, whatever its capitals
  const two = expect(await admin.post("/vendors", { name: "Kiwi Engravers", gstNumber: "12 345 678" }), 200).vendor;
  assert.equal(two.gstNumber, "12-345-678");
  expect(await admin.put("/vendors/" + two.id, { name: "Kiwi Engraving Ltd", location: "Albany" }), 200);
  expect(await admin.put("/vendors/999999", { name: "Nobody" }), NOT_FOUND);
  // Money out: any name can be typed, and the vendors are offered first with their details
  const day = nzDate(-1);
  expect(await admin.post("/finance/out", { paidOn: day, payee: "Someone Else", category: "Prizes", amount: "20" }), 200);
  const paid = expect(await admin.post("/finance/out", { paidOn: day, payee: "wainui golf club", category: "Green fees", amount: "300" }), 200).payment;
  const out = expect(await admin.get("/finance/out"), 200);
  assert.deepEqual(out.payees.slice(0, 2), ["Kiwi Engraving Ltd", "Wainui Golf Club"], "the vendors first, by name");
  assert.ok(out.payees.includes("Someone Else") && !out.payees.includes("wainui golf club"), "then the other names used, a vendor's only once");
  assert.equal(out.vendors.find((x) => x.id === one.id).contactName, "Jane Pro");
  const list = expect(await admin.get("/vendors"), 200).vendors;
  assert.deepEqual(list.map((x) => [x.name, x.payments]), [["Kiwi Engraving Ltd", 0], ["Wainui Golf Club", 1]], "each with the payments made to them");
  // Deleting a vendor leaves their payments
  expect(await admin.del("/vendors/" + one.id), 200);
  expect(await admin.del("/vendors/" + one.id), NOT_FOUND);
  assert.ok(expect(await admin.get("/finance/out"), 200).payments.some((o) => o.id === paid.id));
  expect(await admin.del("/vendors/" + two.id), 200);
});
await step("The admin sets a new password for a member, which signs them out elsewhere", async () => {
  expect(await org.post(`/members/${memId}/password`, { password: "newpass123" }), FORBIDDEN);
  expect(await admin.post(`/members/${memId}/password`, { password: "short" }), 400);
  expect(await admin.post("/members/999999/password", { password: "newpass123" }), NOT_FOUND);
  const inv = expect(await admin.post("/members", { name: "Not Yet", email: "notyet@example.com" }), 200).member;
  expect(await admin.post(`/members/${inv.id}/password`, { password: "newpass123" }), 400); // hasn't set up yet
  expect(await admin.post(`/members/${memId}/password`, { password: "newpass123" }), 200);
  assert.equal(expect(await mem.get("/status"), 200).me, null, "signed out");
  expect(await mem.post("/login", { login: "mike", password: "newpass123" }), 200);
  assert.ok(expect(await admin.get("/status"), 200).me, "the admin stays signed in");
  expect(await admin.del("/members/" + inv.id), 200);
});
await step("Challenges: the admin keeps them and their points, events include them, players enter the winners (the last entry wins), and a member's win adds to their event points", async () => {
  let list = expect(await mem.get("/challenges"), 200).challenges;
  assert.deepEqual(list.map((c) => [c.name, c.points]), [["Longest drive", 0], ["Nearest the pin", 0], ["Straightest drive", 0], ["Longest putt", 0]], "the usual four, no points yet");
  const [ld, ntp, sd, lp] = list;
  assert.deepEqual(list.map((c) => c.icon), ["driver", "pin", "straight", "putter"], "the usual four have their icons");
  expect(await org.post("/challenges", { name: "Chip in", points: "5" }), FORBIDDEN);
  expect(await admin.post("/challenges", { name: "Chip in", icon: "rocket" }), 400);
  expect(await admin.post("/challenges", { name: "" }), 400);
  expect(await admin.post("/challenges", { name: "Chip in", points: "five" }), 400);
  expect(await admin.post("/challenges", { name: "LONGEST DRIVE" }), 409);
  expect(await admin.post("/challenges", { name: "longest PUTT" }), 409);
  const putt = expect(await admin.post("/challenges", { name: "Chip in", points: "5", icon: "star" }), 200).challenge;
  assert.equal(putt.icon, "star");
  assert.equal(expect(await admin.put("/challenges/" + putt.id, { name: "Chip in", points: "5" }), 200).challenge.icon, "star", "left out, the icon stays");
  expect(await admin.put("/challenges/" + ntp.id, { name: "Nearest the pin", points: "10" }), 200);
  expect(await admin.put("/challenges/" + ld.id, { name: "Longest drive", points: "12.5" }), 200);
  expect(await admin.del("/challenges/" + sd.id), 200);
  expect(await admin.del("/challenges/" + putt.id), 200);
  expect(await admin.del("/challenges/" + lp.id), 200);
  list = expect(await mem.get("/challenges"), 200).challenges;
  assert.deepEqual(list.map((c) => [c.name, c.points]), [["Longest drive", 12.5], ["Nearest the pin", 10]], "removed ones aren't offered");
  // An event with Nearest the pin twice, each on its own hole, and Longest drive
  const day = nzDate(-2), year = day.slice(0, 4);
  const ev = { playDate: day, format: "stableford" };
  expect(await org.post("/games", { ...ev, challenges: [{ challengeId: sd.id }] }), 400); // removed
  expect(await org.post("/games", { ...ev, challenges: [{ challengeId: ntp.id, hole: 19 }] }), 400);
  const gid = expect(await org.post("/games", { ...ev, challenges: [{ challengeId: ntp.id, hole: 3 }, { challengeId: ntp.id, hole: "7" }, { challengeId: ld.id }] }), 200).game.id;
  let g = expect(await mem.get("/games/" + gid), 200);
  assert.deepEqual(g.challenges.map((c) => [c.name, c.hole, c.points, c.winner]), [["Nearest the pin", 3, 10, null], ["Nearest the pin", 7, 10, null], ["Longest drive", null, 12.5, null]]);
  const [c1, c2, c3] = g.challenges.map((c) => c.id);
  const enter = (who, c, winner, detail) => who.post(`/games/${gid}/challenges/${c}/entries`, { winner, detail });
  // Only the players enter winners: Mike hasn't said Yes yet
  expect(await enter(mem, c1, "m" + memId), FORBIDDEN);
  expect(await org.put(`/games/${gid}/bookings/${memId}`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${gid}/bookings/${orgId}`, { answer: "yes" }), 200);
  const guest = expect(await org.post(`/games/${gid}/guests`, { name: "Gail Guest", handicapIndex: "10" }), 200).guest;
  assert.equal(expect(await mem.get("/games/" + gid), 200).challenges[0].canEnter, true);
  expect(await enter(org, c1, "m" + adminId), 400); // didn't play
  expect(await enter(org, c1, ""), 400);
  expect(await enter(org, c1, "m" + memId, "x".repeat(61)), 400);
  expect(await enter(org, 999999, "m" + memId), NOT_FOUND);
  // Olivia is nearest, then Mike gets nearer: the last entry wins; the guest's entry, deleted by mistake, brings Mike back
  expect(await enter(org, c1, "m" + orgId, "3 m"), 200);
  expect(await enter(mem, c1, "m" + memId, "1.5 m"), 200);
  let ch = expect(await enter(mem, c1, "g" + guest.id, "1 m"), 200).challenges[0];
  assert.deepEqual([ch.winner.name, ch.winner.detail, ch.entries.length, ch.entries[0].by, ch.entries[0].canDelete], ["Gail Guest", "1 m", 3, "Mike", true]);
  assert.equal(ch.entries[2].canDelete, false, "a member can't delete someone else's entry");
  expect(await mem.del(`/games/${gid}/challenges/${c1}/entries/${ch.entries[2].id}`), FORBIDDEN);
  ch = expect(await mem.del(`/games/${gid}/challenges/${c1}/entries/${ch.entries[0].id}`), 200).challenges[0];
  assert.deepEqual([ch.winner.name, ch.winner.detail, ch.winner.me, ch.entries.length], ["Mike", "1.5 m", true, 2]);
  expect(await enter(org, c2, "g" + guest.id), 200);
  expect(await enter(mem, c3, "m" + memId, "280 m"), 200);
  // The scoring app gets them with the line-up and the shared scores
  assert.equal(expect(await mem.get(`/games/${gid}/lineup`), 200).challenges.length, 3);
  const sc1 = expect(await mem.get(`/games/${gid}/scores`), 200);
  assert.equal(sc1.challenges[2].winner.detail, "280 m");
  // The scores asked again with the challenges' marker: they're left out while nothing about them changed (to use less
  // of the database), sent again once they do, and sent to anyone who sends no marker (an older scoring app)
  assert.ok(sc1.chMark);
  let sc2 = expect(await mem.get(`/games/${gid}/scores?ch=${sc1.chMark}`), 200);
  assert.deepEqual([sc2.sameCh, sc2.challenges, sc2.chMark, typeof sc2.scores], [true, undefined, sc1.chMark, "object"]);
  sc2 = expect(await mem.post(`/games/${gid}/scores`, { changes: [], ch: sc1.chMark }), 200);
  assert.deepEqual([sc2.sameCh, sc2.challenges], [true, undefined], "and when sending scores");
  expect(await enter(mem, c3, "m" + memId, "285 m"), 200);
  sc2 = expect(await mem.get(`/games/${gid}/scores?ch=${sc1.chMark}`), 200);
  assert.deepEqual([sc2.sameCh, sc2.challenges[2].winner.detail], [undefined, "285 m"], "a new entry sends them again");
  assert.notEqual(sc2.chMark, sc1.chMark);
  // The scores the same: sent only when they've changed since the phone's marker (sc)
  assert.match(sc1.scMark, /^[0-9a-f]{32}$/);
  let sm = expect(await mem.get(`/games/${gid}/scores?sc=${sc1.scMark}`), 200);
  assert.deepEqual([sm.sameScores, sm.scores, sm.scMark], [true, undefined, sc1.scMark], "unchanged scores aren't sent again");
  sm = expect(await org.post(`/games/${gid}/scores`, { changes: [{ key: "m" + memId, hole: 18, score: "7" }], sc: sc1.scMark }), 200);
  assert.deepEqual([sm.sameScores, sm.saved, sm.scores["m" + memId][17]], [undefined, 1, "7"], "a new score sends them");
  assert.notEqual(sm.scMark, sc1.scMark);
  sm = expect(await org.post(`/games/${gid}/scores`, { changes: [{ key: "m" + memId, hole: 18, score: "" }], sc: sm.scMark }), 200);
  assert.deepEqual([sm.scMark, sm.scores], [sc1.scMark, sc1.scores], "taking it out again gives the first answer");
  expect(await mem.del(`/games/${gid}/challenges/${c3}/entries/${sc2.challenges[2].entries[0].id}`), 200);
  const sc3 = expect(await mem.get(`/games/${gid}/scores?ch=${sc2.chMark}`), 200);
  assert.equal(sc3.challenges[2].winner.detail, "280 m", "deleting an entry sends them again, with the one before as the winner");
  assert.equal(expect(await mem.post(`/games/${gid}/scores`, { changes: [] }), 200).challenges.length, 3, "no marker: always sent");
  // A win keeps the points it was recorded with; the guest's challenge shows today's
  expect(await admin.put("/challenges/" + ntp.id, { name: "Nearest the pin", points: "50" }), 200);
  g = expect(await mem.get("/games/" + gid), 200);
  assert.deepEqual(g.challenges.map((c) => [c.hole, c.points, c.winner && c.winner.name, c.winner && c.winner.me]), [[3, 10, "Mike", true], [7, 50, "Gail Guest", false], [null, 12.5, "Mike", true]]);
  // Changing the event's challenges keeps each one's winner: the first Nearest the pin stays the first
  expect(await org.patch("/games/" + gid, { challenges: [{ challengeId: ld.id }, { challengeId: ntp.id, hole: 8 }] }), 200);
  g = expect(await mem.get("/games/" + gid), 200);
  assert.deepEqual(g.challenges.map((c) => [c.name, c.hole, c.winner && c.winner.name]), [["Longest drive", null, "Mike"], ["Nearest the pin", 8, "Mike"]]);
  expect(await org.patch("/games/" + gid, { name: "Challenge day" }), 200); // no challenges sent: they stay
  assert.equal(expect(await mem.get("/games/" + gid), 200).challenges.length, 2);
  // The results: Mike 1st earns the place's points plus 22.5 for his two wins; Olivia 2nd only her place's
  const table = expect(await mem.get("/points-table/" + year), 200).places;
  const before = expect(await mem.get("/leaderboard?year=" + year), 200).players.find((p) => p.me);
  expect(await pts(gid, { ["m" + memId]: 40, ["m" + orgId]: 30 }), 200);
  g = expect(await mem.get("/games/" + gid), 200);
  const mike = g.results.find((r) => r.name === "Mike"), olivia = g.results.find((r) => r.name === "Olivia");
  // The Pink Scooter: the full member who finished last (Olivia, 2nd of 2; Mike is 1st, or not a full member)
  assert.deepEqual(g.pinkShooter, ["Olivia"]);
  const lbPink = expect(await mem.get("/leaderboard?year=" + year), 200);
  assert.ok(lbPink.pink.some((p) => p.name === "Olivia" && p.points >= 1), "a point on the Pink Scooter board");
  assert.deepEqual(lbPink.games.find((x) => x.id === gid).pinkShooter, ["Olivia"]);
  // Once the round is closed for everyone only organisers change the entries
  expect(await enter(mem, c1, "m" + memId), 400);
  assert.equal(g.challenges[0].canEnter, false);
  assert.deepEqual([mike.place, mike.challengePoints, mike.champs], [1, 22.5, table[0].regular + 22.5]);
  assert.deepEqual([olivia.place, olivia.challengePoints, olivia.champs], [2, 0, table[1].regular]);
  const after = expect(await mem.get("/leaderboard?year=" + year), 200).players.find((p) => p.me);
  if (before && before.games < 7) assert.equal(Math.round((after.total - before.total) * 100), Math.round((table[0].regular + 22.5) * 100), "the wins count on the leaderboard");
  // The Challenges leaderboard: Mike's points for each challenge, and his total
  const cb = expect(await mem.get("/challenge-board?year=" + year), 200);
  const cbMike = cb.players.find((p) => p.me);
  assert.deepEqual([cbMike.wins, cbMike.total, cb.challenges.map((c) => c.icon)], [2, 22.5, ["driver", "pin"]]);
  assert.deepEqual(cbMike.by.map((x) => [x.wins, x.points]), [[1, 12.5], [1, 10]]);
  assert.ok(!cb.players.some((p) => p.name === "Gail Guest"), "guests aren't on it");
  // Removing a challenge leaves the events that had it
  expect(await admin.del("/challenges/" + ld.id), 200);
  assert.equal(expect(await mem.get("/games/" + gid), 200).challenges[0].name, "Longest drive");
  await org.post(`/games/${gid}/reopen-round`);
  expect(await org.del("/games/" + gid), 200);
});
await step("Match play points: the admin sets them for a year, and the Match Play leaderboard gives a knockout match won its round's points", async () => {
  const y = 2031;
  let d = expect(await mem.get("/match-points/" + y), 200);
  assert.deepEqual([d.fromYear, d.points], [2000, { koEarly: 1, koQuarter: 2, koSemi: 3, koFinal: 5, koOverall: 8, win: 1, halve: 0.5 }], "the starting set");
  const set = { koEarly: "1", koQuarter: "2", koSemi: "4", koFinal: "7.5", koOverall: "10", win: "2", halve: "1" };
  expect(await org.put("/match-points/" + y, set), FORBIDDEN);
  expect(await admin.put("/match-points/" + y, { ...set, win: "lots" }), 400);
  expect(await admin.put("/match-points/" + y, set), 200);
  d = expect(await mem.get("/match-points/" + (y + 1)), 200);
  assert.deepEqual([d.fromYear, d.points.koFinal, d.points.halve], [y, 7.5, 1], "later years use it");
  assert.equal(expect(await mem.get("/match-points/" + (y - 1)), 200).fromYear, 2000, "earlier years keep theirs");
  // A knockout with one division of Mike and Nia (not a member): their final, won by Mike
  const k = expect(await org.post("/knockouts", { name: "Points test", year: y }), 200), kid = k.knockout.id;
  expect(await org.put(`/knockouts/${kid}/divisions`, { divisions: [{ id: k.divisions[0].id, name: "Open" }] }), 200);
  expect(await org.post(`/knockouts/${kid}/entries`, { memberIds: [memId] }), 200);
  let kd = expect(await org.post(`/knockouts/${kid}/entries`, { name: "Nia", handicapIndex: "12" }), 200);
  kd = expect(await org.post(`/knockouts/${kid}/divisions/${kd.divisions[0].id}/draw`, { byes: [] }), 200);
  const fin = kd.divisions[0].rounds[0].matches[0];
  expect(await org.patch(`/knockouts/${kid}/matches/${fin.id}`, { winner: fin.a.name === "Nia" ? "b" : "a", score: "2&1", playedOn: y + "-03-01" }), 200);
  const b = expect(await mem.get("/matchplay?year=" + y), 200);
  assert.deepEqual([b.knockoutMatches, b.singles, b.points.koFinal], [1, 0, 7.5]);
  assert.deepEqual(b.players.map((p) => [p.name, p.me, p.place, p.ko, p.singles.won, p.total]), [["Mike", true, 1, { won: 1, lost: 0, points: 7.5 }, 0, 7.5]], "the final's winner gets the final's points; Nia isn't a member");
  expect(await org.del(`/knockouts/${kid}`), 200);
});
await step("Two-tee and shotgun starts: each group's tee time and starting hole, which organisers can change", async () => {
  const at = (d) => d.game.groups.slice(0, 4).map((x) => `${x.time} h${x.hole}`);
  const g = expect(await org.post("/games", { playDate: nzDate(0), teeTime: "08:00", format: "stableford", matchPlay: true, courseId: wainuiId }), 200).game, gid = g.id;
  assert.equal(g.startType, "one", "one tee unless the organiser chooses another start");
  const read = async () => expect(await org.get("/games/" + gid), 200);
  assert.deepEqual(at(await read()), ["08:00 h1", "08:08 h1", "08:16 h1", "08:24 h1"]);
  expect(await org.patch("/games/" + gid, { startType: "three" }), 400);
  expect(await org.patch("/games/" + gid, { startType: "two" }), 200);
  assert.deepEqual(at(await read()), ["08:00 h1", "08:00 h10", "08:08 h1", "08:08 h10"], "two at a time, from holes 1 and 10");
  // The organiser chooses the two holes; a group moved by hand goes back to them, and keeps its own time
  for (const bad of [{ startHoleA: 10 }, { startHoleB: 19 }, { startHoleA: "x" }]) expect(await org.patch("/games/" + gid, bad), 400);
  expect(await org.put(`/games/${gid}/groups/3`, { hole: 5, time: "08:30" }), 200);
  expect(await org.patch("/games/" + gid, { startHoleA: 4, startHoleB: "13" }), 200);
  assert.deepEqual(at(await read()), ["08:00 h4", "08:00 h13", "08:30 h4", "08:08 h13"], "the two holes the organiser chose");
  expect(await org.put(`/games/${gid}/groups/3`, { time: "" }), 200);
  expect(await org.patch("/games/" + gid, { startHoleA: 1, startHoleB: 10 }), 200);
  assert.deepEqual(at(await read()), ["08:00 h1", "08:00 h10", "08:08 h1", "08:08 h10"]);
  // An organiser changes group 3's time and hole, each on its own; members can't
  expect(await mem.put(`/games/${gid}/groups/3`, { hole: 5 }), FORBIDDEN);
  for (const bad of [{ hole: 19 }, { hole: 0 }, { hole: "x" }, { time: "25:00" }, { time: "05:00" }]) expect(await org.put(`/games/${gid}/groups/3`, bad), 400);
  expect(await org.put(`/games/${gid}/groups/19`, { hole: 1 }), 400);
  expect(await org.put(`/games/${gid}/groups/3`, { hole: 5 }), 200);
  expect(await org.put(`/games/${gid}/groups/3`, { time: "08:20" }), 200);
  assert.deepEqual(at(await read()), ["08:00 h1", "08:00 h10", "08:20 h5", "08:08 h10"]);
  expect(await org.patch("/games/" + gid, { name: "Two tees" }), 200);
  assert.equal(at(await read())[2], "08:20 h5", "another change to the event keeps it");
  // Another first tee time fills the times in again and keeps the holes; another start clears both
  expect(await org.patch("/games/" + gid, { teeTime: "09:00" }), 200);
  assert.deepEqual(at(await read()), ["09:00 h1", "09:00 h10", "09:08 h5", "09:08 h10"]);
  expect(await org.put(`/games/${gid}/groups/3`, { hole: "" }), 200);
  assert.equal(at(await read())[2], "09:08 h1", "empty goes back to the event's");
  expect(await org.put(`/games/${gid}/groups/3`, { hole: 7 }), 200);
  expect(await org.patch("/games/" + gid, { startType: "shotgun" }), 200);
  assert.deepEqual(at(await read()), ["09:00 h1", "09:00 h2", "09:00 h3", "09:00 h4"], "everyone at once, each on their own hole");

  // Singles match play, one a side: two matches go off together, and changing one changes the other
  const sid = expect(await org.post("/games", { playDate: nzDate(0), teeTime: "08:00", format: "singles", courseId: wainuiId }), 200).game.id;
  const sat = async () => at(expect(await org.get("/games/" + sid), 200));
  assert.deepEqual(await sat(), ["08:00 h1", "08:00 h1", "08:08 h1", "08:08 h1"]);
  expect(await org.put(`/games/${sid}/groups/4`, { time: "08:20" }), 200);
  assert.deepEqual(await sat(), ["08:00 h1", "08:00 h1", "08:20 h1", "08:20 h1"]);
  assert.deepEqual(expect(await org.get(`/games/${sid}/scores`), 200).groups.slice(0, 4).map((x) => x.time), ["08:00", "08:00", "08:20", "08:20"], "the phones too");
  expect(await org.put(`/games/${sid}/groups/3`, { time: "" }), 200);
  expect(await org.patch("/games/" + sid, { startType: "two" }), 200);
  assert.deepEqual(await sat(), ["08:00 h1", "08:00 h1", "08:00 h10", "08:00 h10"]);
  expect(await org.patch("/games/" + sid, { startType: "shotgun" }), 200);
  assert.deepEqual(await sat(), ["08:00 h1", "08:00 h1", "08:00 h2", "08:00 h2"]);
  expect(await org.put(`/games/${sid}/groups/1`, { hole: 5 }), 200);
  expect(await org.patch("/games/" + sid, { format: "stableford" }), 200);
  assert.deepEqual(await sat(), ["08:00 h1", "08:00 h2", "08:00 h3", "08:00 h4"], "another format: filled in again, a group at a time");
  expect(await org.del("/games/" + sid), 200);

  // Match play counts in the order the holes were played. Two guests with the same handicap play singles in group 2,
  // from hole 10: Blue wins 10 to 16, 17 to 3 are halved, Red wins 4 to 9. Blue is 7 up with 6 to play after hole 3: 7&6.
  expect(await org.patch("/games/" + gid, { startType: "two" }), 200);
  const keys = [];
  for (const [name, team] of [["Gus Blue", "blue"], ["Ron Red", "red"]]) {
    const x = expect(await org.post(`/games/${gid}/guests`, { name, handicapIndex: "10" }), 200).guest;
    expect(await org.patch(`/games/${gid}/guests/${x.id}`, { team, matchNo: 2 }), 200);
    keys.push("g" + x.id);
  }
  assert.equal(expect(await org.get(`/games/${gid}/lineup`), 200).game.groups[1].hole, 10, "the scoring app gets it with the line-up");
  const changes = [];
  for (let h = 1; h <= 18; h++) changes.push({ key: keys[0], hole: h, score: h >= 4 && h <= 9 ? "5" : "4" }, { key: keys[1], hole: h, score: h >= 10 && h <= 16 ? "5" : "4" });
  assert.equal(expect(await org.post(`/games/${gid}/scores`, { changes }), 200).groups[1].hole, 10, "and with every answer of the scores");
  const played = async () => { expect(await org.post(`/games/${gid}/close-round`), 200); const c = expect(await mem.get(`/games/${gid}/cards`), 200); return c; };
  let c = await played();
  assert.deepEqual([c.singles[0].start, c.singles[0].result.winner, c.singles[0].result.short, c.players[0].start], [10, "A", "7&6", 10]);
  expect(await org.put(`/games/${gid}/groups/2`, { hole: 1 }), 400); // closed for everyone: nothing changes
  // The same scores from hole 1: Red is 6 up after 9, then Blue wins 7, so Blue is 1 up after 18
  expect(await org.post(`/games/${gid}/reopen-round`), 200);
  expect(await org.put(`/games/${gid}/groups/2`, { hole: 1 }), 200);
  c = await played();
  assert.deepEqual([c.singles[0].start, c.singles[0].result.short], [1, "1 up"]);
  expect(await org.post(`/games/${gid}/reopen-round`), 200);
  expect(await org.del("/games/" + gid), 200);
});
await step("Tie-breaks: the admin chooses how players level on points are split, every one ticked is used in turn, and an event keeps the ones it was closed with", async () => {
  const set = async (methods) => expect(await admin.put("/tie-break", { methods }), 200);
  assert.deepEqual(expect(await admin.get("/tie-break"), 200).methods, ["countback"], "a countback to start with");
  for (const who of [org, mem]) { expect(await who.get("/tie-break"), FORBIDDEN); expect(await who.put("/tie-break", { methods: [] }), FORBIDDEN); }
  for (const bad of [undefined, "countback", ["coin toss"], ["si", "si"], ["countback4"]]) expect(await admin.put("/tie-break", { methods: bad }), 400);
  assert.deepEqual((await set(["split", "playoff", "handicap", "si"])).methods, ["handicap", "si", "playoff", "split"], "a playoff and splitting the points always come last");
  // An event last year on a course from the list, all three on 36 points. The hardest hole (stroke index 1) and the
  // easiest (18) come from the course. Handicap Indexes: Mike 10.0, Fran 12.0, Olivia 20.0.
  const course = expect(await org.get("/courses"), 200).courses.find((c) => c.name.startsWith("Wainui"));
  const si = course.si ?? expect(await org.get("/courses/" + course.id), 200).course.si;
  const names = { [adminId]: "12.0", [orgId]: "20.0", [memId]: "10.0" }, was = {};
  const day = nzDate(-400), year = day.slice(0, 4);
  const table = expect(await org.get("/points-table/" + year), 200), first3 = table.places.slice(0, 3).map((p) => p.regular);
  const gid = expect(await org.post("/games", { name: "Tie day", playDate: day, format: "stableford", courseId: course.id }), 200).game.id;
  for (const b of expect(await org.get("/games/" + gid), 200).bookings) if (names[b.memberId]) was[b.memberId] = b.handicapIndex;
  for (const id of Object.keys(names)) { expect(await admin.patch("/members/" + id, { handicapIndex: names[id] }), 200); expect(await org.put(`/games/${gid}/bookings/${id}`, { answer: "yes" }), 200); }
  const twos = (o = {}) => Array.from({ length: 18 }, (_, i) => o[i] ?? 2);
  const send = async (id, hp) => expect(await org.post(`/games/${gid}/rounds/m${id}/close`, { holes: card(), points: 36, holePoints: hp }), 200);
  await send(orgId, twos({ [si.indexOf(1)]: 3, [si.indexOf(18)]: 1 })); // Olivia: 3 on the hardest hole, 1 on the easiest
  await send(adminId, twos()); // Fran: 2 on every hole
  await send(memId, twos({ 7: 3, 8: 1 })); // Mike: the same last nine as Fran, but 1 on hole 9
  let open = true;
  const close = async (methods) => { await set(methods); if (!open) expect(await org.post(`/games/${gid}/reopen-round`), 200); expect(await org.post(`/games/${gid}/close-round`), 200); open = false; return expect(await org.get("/games/" + gid), 200); };
  const places = (d) => Object.fromEntries(d.results.map((r) => [r.name, r.place]));
  const total = async () => Object.fromEntries(expect(await org.get("/leaderboard?year=" + year), 200).players.map((p) => [p.name, p.total]));
  // The hardest holes only: Mike's 3 and 1 on holes 8 and 9 may count there too, so it's worked out from the course
  const onSi = (hp) => [1, 3, 6, 9].map((n) => hp.reduce((t, x, i) => t + (si[i] <= n ? x : 0), 0));
  const cmp = (a, b) => { const i = a.findIndex((x, k) => x !== b[k]); return i < 0 ? 0 : b[i] - a[i]; };
  let d = await close(["si"]);
  const keys = { Olivia: onSi(twos({ [si.indexOf(1)]: 3, [si.indexOf(18)]: 1 })), Fran: onSi(twos()), Mike: onSi(twos({ 7: 3, 8: 1 })) };
  assert.deepEqual(keys.Fran, [2, 6, 12, 18]); assert.equal(keys.Olivia[0], 3);
  for (const [n, k] of Object.entries(keys)) assert.equal(places(d)[n], 1 + Object.values(keys).filter((x) => cmp(x, k) < 0).length, n + " on the hardest holes");
  assert.equal(places(d).Olivia, 1);
  // Changing the setting doesn't move an event already closed
  await set(["handicap"]);
  assert.deepEqual(places(expect(await org.get("/games/" + gid), 200)), places(d));
  d = await close(["handicap", "si"]);
  assert.deepEqual(places(d), { Mike: 1, Fran: 2, Olivia: 3 }, "the lower handicap first");
  d = await close(["countback"]);
  // Last 9: Olivia has 18 plus or minus her two holes; Fran and Mike are level back to hole 10, and Fran's 2 beats Mike's 1 on hole 9
  assert.ok(places(d).Fran < places(d).Mike, "hole by hole back from the 18th");
  assert.equal(d.results.every((r) => r.tieBroken), true);
  // Two used in turn: nobody's cards have the points on each hole any more, so the countback can't split them and the handicap does
  expect(await org.post(`/games/${gid}/reopen-round`), 200); open = true;
  for (const id of Object.keys(names)) { expect(await org.post(`/games/${gid}/rounds/m${id}/reopen`), 200); expect(await org.post(`/games/${gid}/rounds/m${id}/close`, { holes: card(), points: 36 }), 200); }
  d = await close(["countback", "handicap"]);
  assert.deepEqual(places(d), { Mike: 1, Fran: 2, Olivia: 3 });
  assert.match(d.tieBreak.text, /split by a countback .*, then by the lower Handicap Index\. Players still level share the place\./);
  assert.deepEqual(expect(await org.get("/rounds?year=" + year), 200).rounds.find((g) => g.id === gid).winners, ["Mike"]);
  // None: all three share 1st, each with its points; with split they share the points of 1st, 2nd and 3rd
  d = await close([]);
  assert.deepEqual(d.results.map((r) => [r.place, r.tieBroken, r.playoff, r.champs]), Array(3).fill([1, false, false, first3[0]]));
  const full = await total();
  d = await close(["split"]);
  const share = Math.round((first3[0] + first3[1] + first3[2]) * 100 / 3) / 100;
  assert.deepEqual(d.results.map((r) => [r.place, r.champs]), Array(3).fill([1, share]));
  const halved = await total();
  for (const n of ["Fran", "Mike", "Olivia"]) assert.equal(Math.round((full[n] - halved[n]) * 100), Math.round((first3[0] - share) * 100), n + "'s total on the leaderboard");
  // A sudden-death playoff: the app says one is needed, until an organiser gives the positions
  d = await close(["playoff"]);
  assert.deepEqual(d.results.map((r) => [r.place, r.playoff]), Array(3).fill([1, true]));
  assert.match(d.tieBreak.text, /sudden-death playoff/);
  expect(await org.put(`/games/${gid}/results`, { places: { ["m" + orgId]: 1, ["m" + memId]: 2, ["m" + adminId]: 2 } }), 200);
  d = expect(await org.get("/games/" + gid), 200);
  assert.deepEqual(d.results.map((r) => [r.name, r.place, r.playoff]), [["Olivia", 1, false], ["Fran", 2, false], ["Mike", 2, false]]);
  // A one-ball team game: partners have the same points, so the handicap doesn't split them
  await set(["countback", "handicap", "split"]);
  const team = expect(await org.post("/games", { playDate: nzDate(3), format: "scramble" }), 200).game.id;
  const t = expect(await admin.get("/games/" + team), 200).tieBreak;
  assert.deepEqual([t.methods, t.split], [["countback"], false]);
  expect(await delGame(team), 200);
  const single = expect(await org.post("/games", { playDate: nzDate(3), format: "stableford" }), 200).game.id;
  assert.deepEqual(expect(await org.get(`/games/${single}/lineup`), 200).tieBreak.methods, ["countback", "handicap"], "the scoring app gets them with the line-up");
  expect(await delGame(single), 200);
  // Back as it was
  await set(["countback"]);
  expect(await org.post(`/games/${gid}/reopen-round`), 200);
  expect(await delGame(gid), 200);
  for (const id of Object.keys(was)) expect(await admin.patch("/members/" + id, { handicapIndex: was[id] }), 200);
});
await step("A big field: more than 50 players in up to 18 groups, drawn, started and scored", async () => {
  const gid = expect(await org.post("/games", { name: "Big day", playDate: nzDate(0), teeTime: "08:00", format: "stableford", startType: "shotgun" }), 200).game.id;
  // 13 new members and 40 guests (the most an event takes) make 53
  const rows = Array.from({ length: 13 }, (_, i) => ({ name: `Field Player${i + 1}`, email: `field${i + 1}@example.com`, handicapIndex: "18.0" }));
  expect(await org.post("/members/import", { members: rows, add: true }), 200);
  const field = expect(await admin.get("/members"), 200).members.filter((m) => m.name.startsWith("Field Player"));
  assert.equal(field.length, 13);
  for (const m of field) expect(await org.put(`/games/${gid}/bookings/${m.id}`, { answer: "yes" }), 200);
  for (let i = 1; i <= 40; i++) expect(await org.post(`/games/${gid}/guests`, { name: "Visitor " + i, handicapIndex: "18.0" }), 200);
  expect(await org.post(`/games/${gid}/guests`, { name: "One too many" }), 400);
  const d = expect(await org.post(`/games/${gid}/draw`, { perSide: 2 }), 200);
  assert.deepEqual([d.players, d.matches], [53, 14]);
  const before = await placesIn(gid);
  expect(await org.post(`/games/${gid}/draw`, { perSide: 1 }), 400); // one a side is 27 matches, over 18
  assert.deepEqual(await placesIn(gid), before, "a refused draw changes nothing");
  const l = expect(await org.get(`/games/${gid}/lineup`), 200);
  assert.equal(l.players.length, 53); assert.ok(l.players.every((p) => p.team && p.matchNo >= 1 && p.matchNo <= 14));
  assert.deepEqual(l.game.groups.map((x) => [x.group, x.hole]), Array.from({ length: 18 }, (_, i) => [i + 1, i + 1]), "a group for every hole");
  expect(await org.put(`/games/${gid}/groups/18`, { hole: 3 }), 200);
  // Every player's 18 scores in one go, then the round is closed: all 53 have a result
  const changes = l.players.flatMap((p) => Array.from({ length: 18 }, (_, h) => ({ key: p.key, hole: h + 1, score: "5" })));
  expect(await org.post(`/games/${gid}/scores`, { changes }), 200);
  expect(await org.post(`/games/${gid}/close-round`), 200);
  assert.equal(expect(await org.get("/games/" + gid), 200).results.length, 53);
  assert.equal(expect(await org.get(`/games/${gid}/cards`), 200).players.length, 53);
  expect(await delGame(gid), 200);
  for (const m of field) expect(await admin.del("/members/" + m.id), 200);
});
console.log("\nCall Outs");
await step("Call Outs: a member calls another out at an event; only they answer; the cards decide it by the format's method, off full handicap", async () => {
  const people = expect(await org.get("/members"), 200).members, oName = people.find((m) => m.id === orgId).name, mName = people.find((m) => m.id === memId).name;
  const was = { [orgId]: people.find((m) => m.id === orgId).handicapIndex, [memId]: people.find((m) => m.id === memId).handicapIndex };
  expect(await admin.patch("/members/" + orgId, { handicapIndex: "10.0" }), 200);
  expect(await admin.patch("/members/" + memId, { handicapIndex: "+2.0" }), 200);
  expect(await stranger.get("/callouts"), 401);
  // The lists the admin keeps, with the four formats and reasons to start with
  const f = expect(await org.get("/callouts?form=1"), 200);
  assert.deepEqual(f.formats.map((x) => [x.name, x.method]), [["Match play", "match"], ["Stableford", "stableford"], ["Stroke play", "net"], ["Gross stroke play", "gross"]]);
  assert.equal(f.reasons.length, 4);
  assert.ok(f.members.some((m) => m.id === memId) && !f.members.some((m) => m.id === orgId), "anyone but yourself");
  const fmt = (n) => f.formats.find((x) => x.name === n).id;
  // Five events today at Wainui off Tee 59, both playing
  const ev = [];
  for (const n of ["CO match", "CO stableford", "CO net", "CO gross", "CO no card"]) {
    const g = expect(await org.post("/games", { name: n, playDate: nzDate(0), format: "stableford", courseId: wainuiId, tee: "59" }), 200).game;
    expect(await org.put(`/games/${g.id}/bookings/${orgId}`, { answer: "yes" }), 200);
    if (n !== "CO no card") expect(await org.put(`/games/${g.id}/bookings/${memId}`, { answer: "yes" }), 200);
    ev.push(g.id);
  }
  assert.ok(expect(await org.get("/callouts?form=1"), 200).events.some((g) => g.id === ev[0] && g.mine === "yes"));
  const shared = expect(await org.post("/games", { name: "CO scramble", playDate: nzDate(0), format: "scramble", courseId: wainuiId }), 200).game.id;
  const body = (gameId, formatId, extra = {}) => ({ opponentId: memId, gameId, formatId, stake: "Loser buys the coffees", rules: "No gimmes", ...extra });
  // What's checked
  expect(await org.post("/callouts", body(ev[0], fmt("Match play"), { opponentId: orgId })), 400);
  expect(await org.post("/callouts", body(ev[0], fmt("Match play"), { stake: "" })), 400);
  expect(await org.post("/callouts", body(ev[0], 999999)), 400);
  assert.match(expect(await org.post("/callouts", body(shared, fmt("Match play"))), 400).error, /own ball/);
  expect(await delGame(shared), 200);
  // Mike calls Olivia out, and she declines with a reason
  let c = expect(await mem.post("/callouts", body(ev[0], fmt("Match play"), { opponentId: orgId })), 200).callout;
  assert.deepEqual([c.state, c.canWithdraw, c.canAnswer, c.challenger.me, c.opponent.name, c.format.method], ["open", true, false, true, oName, "match"]);
  expect(await mem.post(`/callouts/${c.id}/answer`, { answer: "accept" }), FORBIDDEN);
  expect(await admin.post(`/callouts/${c.id}/answer`, { answer: "accept" }), FORBIDDEN);
  expect(await org.post(`/callouts/${c.id}/answer`, { answer: "decline" }), 400); // no reason
  c = expect(await org.post(`/callouts/${c.id}/answer`, { answer: "decline", reasonId: f.reasons[1].id }), 200).callout;
  assert.deepEqual([c.state, c.reason], ["declined", f.reasons[1].text]);
  expect(await org.post(`/callouts/${c.id}/answer`, { answer: "accept" }), 400);
  // Olivia calls Mike out. She can only call out one person at a time, whoever and whichever event it is
  const ids = [], names = ["Match play", "Stableford", "Stroke play", "Gross stroke play", "Match play"], live = async (who) => expect(await who.get("/callouts?form=1"), 200).live;
  assert.equal(await live(org), null);
  ids.push(expect(await org.post("/callouts", body(ev[0], fmt("Match play"))), 200).callout.id);
  assert.deepEqual(await live(org), { id: ids[0], name: mName, accepted: false });
  assert.equal(await live(mem), null, "the one called out hasn't made one");
  assert.match(expect(await org.post("/callouts", body(ev[1], fmt("Stableford"), { opponentId: adminId })), 400).error, /one person at a time/);
  expect(await mem.post("/callouts", body(ev[0], fmt("Stableford"), { opponentId: orgId })), 409);
  // Withdrawn (only by the challenger, until it's answered), then made again
  expect(await mem.post(`/callouts/${ids[0]}/withdraw`), FORBIDDEN);
  assert.equal(expect(await org.post(`/callouts/${ids[0]}/withdraw`), 200).callout.state, "withdrawn");
  expect(await mem.post(`/callouts/${ids[0]}/answer`, { answer: "accept" }), 400);
  ids[0] = expect(await org.post("/callouts", body(ev[0], fmt("Match play"))), 200).callout.id;
  const second = expect(await admin.post("/callouts", body(ev[0], fmt("Stableford"))), 200).callout.id; // the admin calls Mike out there too
  // Everyone sees them; Mike answers each, and then it can't be withdrawn
  const list = expect(await admin.get("/callouts"), 200).callouts;
  assert.ok(ids.every((id) => list.some((x) => x.id === id && !x.canAnswer && x.canDelete)));
  assert.ok(expect(await mem.get("/callouts/" + ids[0]), 200).callout.canAnswer);
  assert.equal(expect(await mem.post(`/callouts/${ids[0]}/answer`, { answer: "accept" }), 200).callout.state, "on");
  // Mike can only accept one at an event: the admin's can only be declined, and nobody else can call him out there
  assert.equal(expect(await mem.get("/callouts/" + second), 200).callout.acceptedOther, oName);
  assert.match(expect(await mem.post(`/callouts/${second}/answer`, { answer: "accept" }), 400).error, /only accept one/);
  expect(await mem.post(`/callouts/${second}/answer`, { answer: "decline", reasonId: f.reasons[0].id }), 200);
  assert.match(expect(await admin.post("/callouts", body(ev[0], fmt("Stableford"))), 400).error, /already accepted/);
  // Accepted and still to be played: Olivia can't call anyone else out yet
  assert.equal((await live(org)).accepted, true);
  assert.match(expect(await org.post("/callouts", body(ev[1], fmt("Stableford"))), 400).error, /once that’s played/);
  expect(await org.post(`/callouts/${ids[0]}/withdraw`), 400);
  assert.deepEqual(expect(await org.get("/callouts/" + ids[0]), 200).callout.booked, { challenger: "yes", opponent: "yes" });
  // The scores: Olivia bogeys every hole (90), Mike pars every hole (72); in the last event only Olivia has a card
  const par = [4, 4, 3, 5, 4, 5, 4, 3, 4, 4, 3, 4, 5, 5, 4, 4, 3, 4];
  // The events list says which rounds are in play (scores in, not closed for everyone), for Home's Round in play card
  const scoringOf = async (gid) => expect(await org.get("/games"), 200).games.find((x) => x.id === gid).scoring;
  assert.equal(await scoringOf(ev[0]), null, "no scores yet");
  expect(await org.post(`/games/${ev[0]}/scores`, { changes: [{ key: "m" + orgId, hole: 1, score: "5" }, { key: "m" + orgId, hole: 2, score: "5" }, { key: "m" + memId, hole: 1, score: "4" }] }), 200);
  const now = await scoringOf(ev[0]);
  assert.deepEqual([now.cards, now.thru, now.closedRounds, typeof now.lastAt], [2, 2, 0, "string"]);
  for (const [i, gid] of ev.entries()) {
    // The event before is played, so she calls him out at the next one, and he accepts
    if (i) { ids.push(expect(await org.post("/callouts", body(gid, fmt(names[i]))), 200).callout.id); expect(await mem.post(`/callouts/${ids[i]}/answer`, { answer: "accept" }), 200); }
    const changes = par.flatMap((p, h) => [{ key: "m" + orgId, hole: h + 1, score: String(p + 1) }, ...(i < 4 ? [{ key: "m" + memId, hole: h + 1, score: String(p) }] : [])]);
    expect(await org.post(`/games/${gid}/scores`, { changes }), 200);
    if (i === 0) assert.equal((await scoringOf(gid)).thru, 18);
    expect(await org.post(`/games/${gid}/close-round`), 200);
  }
  assert.equal(await scoringOf(ev[0]), null, "not once the round is closed for everyone");
  const res = [];
  for (const id of ids) { const x = expect(await mem.get("/callouts/" + id), 200).callout; res.push([x.state, x.result && x.result.winner, x.result && x.result.text]); }
  // Olivia's course handicap is 8 and Mike's +5 (see the singles above). Match play off the lower: Olivia gets 13 and
  // Mike wins 4&3. Stableford at 100%: 26 to 31 points. Net: 90 − 8 = 82 to 72 + 5 = 77. Gross: 90 to 72.
  assert.deepEqual(res.slice(0, 4), [["played", "opponent", "4&3"], ["played", "opponent", "26 to 31 points"], ["played", "opponent", "Net 82 to 77"], ["played", "opponent", "90 to 72"]]);
  const nc = expect(await mem.get("/callouts/" + ids[4]), 200).callout;
  assert.deepEqual([nc.state, nc.result], ["noresult", null]); assert.match(nc.why, new RegExp(`no card for ${mName}`));
  // Golf analysis: Olivia made 6 (one withdrawn) and received 1 (declined); she lost 4. The admin sees Mike's: 4 won.
  const a = expect(await org.get("/analysis?year=all"), 200).callOuts;
  assert.deepEqual([a.made, a.received, a.accepted, a.declined, a.won, a.halved, a.lost, a.noResult], [6, 1, 5, 1, 0, 0, 4, 1]);
  assert.deepEqual(a.rivals, [{ id: memId, name: mName, won: 0, halved: 0, lost: 4 }]);
  const b = expect(await admin.get(`/analysis?member=${memId}&year=all`), 200).callOuts;
  assert.deepEqual([b.won, b.lost, b.list.length, b.list.filter((x) => x.made).length], [4, 0, 8, 1]);
  // The Call Outs leaderboard: Mike 4 points from 4 wins, Olivia none from 4 losses (the one with no result doesn't count)
  const cb = expect(await mem.get("/callout-board"), 200);
  assert.deepEqual(cb.players.map((p) => [p.name, p.place, p.played, p.won, p.lost, p.points, p.me]), [[mName, 1, 4, 4, 0, 4, true], [oName, 2, 4, 0, 4, 0, false]]);
  assert.ok(cb.results.length === 4 && cb.results.every((r) => r.winner === "opponent"));
  assert.equal(expect(await mem.get("/callout-board?year=2000"), 200).players.length, 0);
  // A previous round lists the call outs played at it, with the winner (Mike's declined one isn't there)
  assert.deepEqual(expect(await mem.get("/games/" + ev[0]), 200).callOuts.map((x) => [x.winner, x.text, x.challenger.name, x.opponent.name]), [["opponent", "4&3", oName, mName]]);
  assert.deepEqual(expect(await mem.get("/games/" + ev[4]), 200).callOuts.map((x) => x.winner), [null]);
  // The admin's lists
  expect(await mem.get("/callout-setup"), FORBIDDEN);
  expect(await org.post("/callout-formats", { name: "Grudge match", method: "match" }), FORBIDDEN);
  expect(await admin.post("/callout-formats", { name: "Grudge match", method: "skins" }), 400);
  const gf = expect(await admin.post("/callout-formats", { name: "Grudge match", method: "match" }), 200).format;
  expect(await admin.post("/callout-formats", { name: "grudge MATCH", method: "net" }), 409);
  expect(await admin.put("/callout-formats/" + gf.id, { name: "Grudge match", method: "stableford" }), 200);
  const rs = expect(await admin.post("/callout-reasons", { text: "Saving myself for the club champs" }), 200).reason;
  let s = expect(await admin.get("/callout-setup"), 200);
  assert.ok(s.formats.some((x) => x.id === gf.id && x.method === "stableford" && x.uses === 0) && s.reasons.some((x) => x.id === rs.id));
  assert.equal(s.formats.find((x) => x.name === "Match play").uses, 4);
  expect(await admin.del("/callout-formats/" + fmt("Match play")), 200);
  expect(await admin.del("/callout-reasons/" + rs.id), 200);
  s = expect(await mem.get("/callouts"), 200);
  assert.ok(!s.formats.some((x) => x.name === "Match play") && !s.reasons.some((x) => x.id === rs.id), "removed ones aren't offered");
  assert.equal(expect(await mem.get("/callouts/" + ids[0]), 200).callout.format.name, "Match play", "call outs keep a removed format");
  // Only the admin deletes a call out
  expect(await mem.del("/callouts/" + ids[0]), FORBIDDEN);
  expect(await admin.del("/callouts/" + ids[0]), 200);
  expect(await mem.get("/callouts/" + ids[0]), NOT_FOUND);
  for (const gid of ev) expect(await delGame(gid), 200);
  assert.equal(expect(await admin.get("/callouts?year=" + nzDate(0).slice(0, 4)), 200).callouts.length, 0, "deleting an event takes its call outs");
  expect(await admin.patch("/members/" + orgId, { handicapIndex: was[orgId] || "" }), 200);
  expect(await admin.patch("/members/" + memId, { handicapIndex: was[memId] || "" }), 200);
});

await step("Social games: any member sets one up and runs it; only its players see it; it counts for nothing and isn't a club event", async () => {
  const wainui = expect(await org.get("/courses"), 200).courses.find((c) => c.name === "Wainui");
  const year = nzDate(0).slice(0, 4);
  // Sam, another member, signed in on their own phone
  const sam = new Person();
  const added = expect(await admin.post("/members", { name: "Sam Social", email: "sam@example.com", handicapIndex: "20.0" }), 200), samId = added.member.id;
  expect(await sam.post("/invite/" + tokenOf(added.link, "invite"), { username: "samsocial", password: "sampass12" }), 200);
  // The admin can turn social games off (Admin › Phone app): new ones are refused until they're on again
  assert.equal(expect(await mem.get("/status"), 200).appSocial, true, "on to start with");
  expect(await org.put("/app-settings", { social: false }), FORBIDDEN);
  expect(await admin.put("/app-settings", { social: "no" }), 400);
  assert.equal(expect(await admin.put("/app-settings", { social: false }), 200).appSocial, false);
  assert.equal(expect(await mem.get("/status"), 200).appSocial, false);
  expect(await mem.post("/games", { social: true, playDate: nzDate(0), format: "stableford", courseId: wainui.id }), 400);
  assert.equal(expect(await admin.put("/app-settings", { social: true }), 200).appSocial, true);
  // Season Teams in the phone app the same way (migration 0069); what's left out stays
  assert.equal(expect(await mem.get("/status"), 200).appTeams, true, "on to start with");
  expect(await admin.put("/app-settings", { teams: "no" }), 400);
  const off = expect(await admin.put("/app-settings", { teams: false }), 200);
  assert.deepEqual([off.appTeams, off.appSocial, off.appPay.fees], [false, true, true]);
  assert.equal(expect(await mem.get("/status"), 200).appTeams, false);
  assert.equal(expect(await admin.put("/app-settings", { social: true }), 200).appTeams, false);
  assert.equal(expect(await admin.put("/app-settings", { teams: true }), 200).appTeams, true);
  // Mike sets one up: points, prices, a Major and the like are left out, and he's its first player
  const g = expect(await mem.post("/games", { social: true, name: "Saturday hit", playDate: nzDate(0), format: "stableford", courseId: wainui.id, tee: "59",
    major: true, priceGame: "30", maxPlayers: "4", final: true }), 200).game;
  assert.deepEqual([g.social, g.major, g.final, g.priceGameCents, g.maxPlayers, g.bookingsOpenOn], [true, false, false, 0, null, null]);
  expect(await mem.post("/games", { name: "Not social", playDate: nzDate(3), format: "stableford" }), FORBIDDEN);
  // It isn't in the club's lists, only in the phone app's (?social=1) for its players and the member who set it up
  const listed = async (who, q) => expect(await who.get("/games" + q), 200).games.some((x) => x.id === g.id);
  assert.deepEqual([await listed(org, ""), await listed(mem, ""), await listed(mem, "?social=1"), await listed(sam, "?social=1"), await listed(org, "?social=1")], [false, false, true, false, false]);
  expect(await sam.get("/games/" + g.id), NOT_FOUND);
  expect(await sam.get(`/games/${g.id}/lineup?watch=1`), NOT_FOUND);
  expect(await sam.get(`/games/${g.id}/scores`), NOT_FOUND);
  let d = expect(await mem.get("/games/" + g.id), 200);
  assert.deepEqual([d.canManage, d.socialBy.name, d.socialBy.me, d.going.map((p) => p.name)], [true, "Mike", true, ["Mike"]]);
  // Mike adds Sam and a guest; Sam sees it now, but can't change it or answer for himself
  expect(await mem.put(`/games/${g.id}/bookings/${samId}`, { answer: "yes" }), 200);
  const gus = expect(await mem.post(`/games/${g.id}/guests`, { name: "Gus Guest", handicapIndex: "12.0" }), 200).guest.id;
  assert.equal(await listed(sam, "?social=1"), true);
  d = expect(await sam.get("/games/" + g.id), 200);
  assert.deepEqual([d.canManage, d.socialBy.me, d.going.length, d.bookings], [false, false, 3, undefined]);
  expect(await sam.put(`/games/${g.id}/bookings/${memId}`, { answer: "" }), FORBIDDEN);
  expect(await sam.patch("/games/" + g.id, { name: "Mine now" }), FORBIDDEN);
  expect(await sam.put(`/games/${g.id}/booking`, { answer: "no" }), 400);
  // Mike can't change a club event
  const club = expect(await org.post("/games", { playDate: nzDate(3), format: "stableford" }), 200).game;
  expect(await mem.patch("/games/" + club.id, { name: "Mine" }), FORBIDDEN);
  expect(await mem.post(`/games/${club.id}/draw`, { perSide: 2 }), FORBIDDEN);
  expect(await org.del("/games/" + club.id), 200);
  // Mike draws the groups and runs the scoring like an organiser; in the scoring app he can change everything, Sam scores
  expect(await mem.post(`/games/${g.id}/draw`, { perSide: 2 }), 200);
  assert.equal(expect(await mem.get(`/games/${g.id}/lineup`), 200).you.role, "organiser");
  assert.equal(expect(await sam.get(`/games/${g.id}/lineup`), 200).you.role, "member");
  expect(await mem.patch("/games/" + g.id, { name: "Saturday hit at Wainui", priceGame: "25" }), 200);
  const par = [4, 4, 3, 5, 4, 5, 4, 3, 4, 4, 3, 4, 5, 5, 4, 4, 3, 4];
  const changes = [];
  for (const key of ["m" + memId, "m" + samId, "g" + gus]) par.forEach((p, i) => changes.push({ key, hole: i + 1, score: String(p) }));
  assert.equal(expect(await mem.post(`/games/${g.id}/scores`, { changes }), 200).refused, 0);
  expect(await mem.post(`/games/${g.id}/close-round`), 200);
  d = expect(await mem.get("/games/" + g.id), 200);
  assert.equal(d.game.name, "Saturday hit at Wainui"); assert.equal(d.game.priceGameCents, 0);
  assert.ok(d.results.length === 3 && d.results.every((r) => r.champs === null && !r.challengePoints), "no points");
  assert.deepEqual(d.pinkShooter, []);
  expect(await sam.get(`/games/${g.id}/cards`), 200);
  // Not on the leaderboards or under Previous rounds
  const lb = expect(await mem.get("/leaderboard?year=" + year), 200);
  assert.ok(!lb.games.some((x) => x.id === g.id) && !lb.players.some((p) => p.name === "Sam Social"));
  assert.ok(!expect(await mem.get("/rounds?year=" + year), 200).rounds.some((x) => x.id === g.id));
  // My Golf counts it as a social round, not a win
  const a = expect(await sam.get("/analysis?year=" + year), 200);
  const r = a.rounds.find((x) => x.id === g.id);
  assert.ok(r && r.social && a.stats.socialRounds === 1 && a.stats.wins === 0, JSON.stringify(a.stats));
  // A social game doesn't move the day a club event's bookings open
  // (a year ahead, where no other test has events)
  const e1 = expect(await org.post("/games", { playDate: nzDate(400), format: "stableford" }), 200).game;
  const s2 = expect(await mem.post("/games", { social: true, playDate: nzDate(402), format: "stableford" }), 200).game;
  const e2 = expect(await org.post("/games", { playDate: nzDate(405), format: "stableford" }), 200).game;
  assert.equal(expect(await org.get("/games/" + e2.id), 200).game.bookingsOpenOn, nzDate(401));
  // Up to 10 still to play for one member
  const more = [];
  for (let i = 0; i < 9; i++) more.push(expect(await mem.post("/games", { social: true, playDate: nzDate(8), format: "stableford" }), 200).game.id);
  expect(await mem.post("/games", { social: true, playDate: nzDate(8), format: "stableford" }), 400);
  // Mike deletes them (the played one once its round is active again); organisers can too
  expect(await sam.del("/games/" + s2.id), FORBIDDEN);
  for (const id of [s2.id, ...more]) expect(await mem.del("/games/" + id), 200);
  expect(await mem.del("/games/" + g.id), 400);
  expect(await mem.post(`/games/${g.id}/reopen-round`), 200);
  expect(await org.del("/games/" + g.id), 200);
  for (const id of [e1.id, e2.id]) expect(await org.del("/games/" + id), 200);
  expect(await admin.del("/members/" + samId), 200);
});

await step("A tour's team standings: 1 a match won, a half each halved, the points to win, and results an organiser enters", async () => {
  const year = nzDate(0).slice(0, 4), ids = [];
  for (const n of ["Bea Blue", "Ben Blue", "Ria Red", "Ron Red"]) ids.push(expect(await org.post("/members", { name: n, email: `${n.split(" ")[0].toLowerCase()}@standings.test`, handicapIndex: "0" }), 200).member.id);
  const [bea, ben, ria, ron] = ids;
  const t = expect(await org.post("/tours", { name: "Standings Tour", startDate: nzDate(0), endDate: nzDate(3), courses: [], stays: [] }), 200).tour.id;
  for (const [i, id] of ids.entries()) expect(await org.put(`/tours/${t}/players/${id}`, { answer: "yes", team: i < 2 ? "blue" : "red" }), 200);
  const wainui = expect(await org.get("/courses"), 200).courses.find((c) => c.name === "Wainui").id;
  const board = async (who = org) => expect(await who.get(`/tours/${t}/board`), 200);
  assert.deepEqual([(await board()).total, (await board()).toWin, (await board()).winner], [0, 0, null]);
  // Singles on Stableford points, everyone off the same handicap: no groups yet, so the matches are estimated (2)
  const e1 = expect(await org.post("/games", { tour: true, tourId: t, playDate: nzDate(0), courseId: wainui, format: "singles" }), 200).game.id;
  let b = await board();
  assert.deepEqual([b.total, b.toWin, b.estimated, b.winner], [2, 1.5, true, null]);
  const g1 = b.games[0].tourGameId;
  expect(await org.put(`/tours/${t}/games/${g1}/draw`, { matches: [{ teeTime: "08:00", blue: [bea], red: [ria] }, { teeTime: "08:00", blue: [ben], red: [ron] }] }), 200);
  // Bea has par everywhere, Ria a bogey on the first 10 holes: 10 up with 8 left. Ben and Ron both have par: halved.
  const par = [4, 4, 3, 5, 4, 5, 4, 3, 4, 4, 3, 4, 5, 5, 4, 4, 3, 4];
  const card = (id, from, to, add = 0) => par.slice(from, to).map((p, i) => ({ key: "m" + id, hole: from + i + 1, score: String(p + (add && from + i < 10 ? add : 0)) }));
  expect(await org.post(`/games/${e1}/scores`, { changes: [...card(bea, 0, 9), ...card(ria, 0, 9, 1), ...card(ben, 0, 9), ...card(ron, 0, 9)] }), 200);
  b = await board();
  assert.deepEqual([b.blue, b.red, b.decided, b.estimated, b.stands.blue, b.stands.red], [0, 0, 0, false, 1.5, 0.5]);
  assert.deepEqual(b.games[0].matches.map((m) => [m.short, m.lead, m.played, m.result]), [["9 up", "blue", 9, null], ["AS", null, 9, null]]);
  expect(await org.post(`/games/${e1}/scores`, { changes: [...card(bea, 9, 18), ...card(ria, 9, 18, 1), ...card(ben, 9, 18), ...card(ron, 9, 18)] }), 200);
  b = await board();
  assert.deepEqual([b.blue, b.red, b.decided, b.toWin, b.needs.red, b.winner], [1.5, 0.5, 2, 1.5, 1, "blue"]);
  assert.deepEqual(b.games[0].matches.map((m) => [m.short, m.result]), [["10&8", "blue"], ["AS", "halved"]]);
  assert.deepEqual(b.players.map((p) => [p.name, p.team, p.points, p.place]), [["Bea Blue", "blue", 1, 1], ["Ben Blue", "blue", 0.5, 2], ["Ron Red", "red", 0.5, 2], ["Ria Red", "red", 0, 4]]);
  // The same once the round is closed for everyone
  expect(await org.post(`/games/${e1}/close-round`), 200);
  b = await board();
  assert.deepEqual([b.blue, b.red, b.games[0].roundClosed], [1.5, 0.5, true]);
  // A game with two formats: an organiser enters the result, which can level the tour
  const e2 = expect(await org.post("/games", { tour: true, tourId: t, playDate: nzDate(0), courseId: wainui, format: "foursomes", backFormat: "scramble" }), 200).game.id;
  b = await board();
  const g2 = b.games.find((g) => g.eventId === e2).tourGameId;
  assert.deepEqual([b.total, b.toWin, b.estimated, b.winner], [3, 2, true, null]);
  expect(await org.put(`/tours/${t}/games/${g2}/draw`, { matches: [{ teeTime: "13:00", blue: [bea, ben], red: [ria, ron] }] }), 200);
  // The draw isn't hidden on the day; members see the standings but can't enter results
  const seen = await board(mem), m = seen.games.find((g) => g.eventId === e2).matches[0];
  assert.deepEqual([seen.canEdit, seen.games.find((g) => g.eventId === e2).kind, m.result], [false, "hand", null]);
  expect(await mem.put(`/tours/${t}/games/${g2}/result`, { key: m.key, result: "red" }), FORBIDDEN);
  expect(await org.put(`/tours/${t}/games/${g2}/result`, { key: m.key, result: "green" }), 400);
  expect(await org.put(`/tours/${t}/games/${g2}/result`, { key: "m1|m2", result: "red" }), 409);
  b = expect(await org.put(`/tours/${t}/games/${g2}/result`, { key: m.key, result: "red" }), 200);
  assert.deepEqual([b.blue, b.red, b.decided, b.winner], [1.5, 1.5, 3, "halved"]);
  b = expect(await org.put(`/tours/${t}/games/${g2}/result`, { key: m.key, result: "" }), 200);
  assert.deepEqual([b.blue, b.red, b.decided, b.winner], [1.5, 0.5, 2, null]);
  // A game still to come: its draw stays hidden from members until it's shown, and a cancelled game doesn't count
  const e3 = expect(await org.post("/games", { tour: true, tourId: t, playDate: nzDate(2), courseId: wainui, format: "singles" }), 200).game.id;
  b = await board();
  const g3 = b.games.find((g) => g.eventId === e3).tourGameId;
  expect(await org.put(`/tours/${t}/games/${g3}/draw`, { matches: [{ teeTime: "", blue: [ben], red: [ria] }, { teeTime: "", blue: [bea], red: [ron] }] }), 200);
  const h = (await board(mem)).games.find((g) => g.eventId === e3);
  assert.deepEqual([h.hidden, h.matches.length, h.total], [true, 0, 2]);
  const k3 = (await board()).games.find((g) => g.eventId === e3).matches[0].key;
  expect(await org.put(`/tours/${t}/games/${g3}/result`, { key: k3, result: "blue" }), 400);
  assert.equal((await board()).toWin, 3);
  expect(await org.patch("/games/" + e3, { status: "cancelled" }), 200);
  assert.equal((await board()).toWin, 2);
  // "Also play singles match play" is on Stableford points, the lower handicap off 0: 10 v 16 is 0 v 6. Hole 1 (stroke index
  // 12): 9 v 8 is no points each, so halved (net scores would give it to Ria); hole 2 (index 4): 5 v 6 with a stroke is halved.
  expect(await org.patch("/members/" + bea, { handicapIndex: "10" }), 200); expect(await org.patch("/members/" + ria, { handicapIndex: "15.8" }), 200);
  const e4 = expect(await org.post("/games", { tour: true, tourId: t, playDate: nzDate(0), courseId: wainui, format: "stableford", matchPlay: true }), 200).game.id;
  const g4 = (await board()).games.find((g) => g.eventId === e4).tourGameId;
  expect(await org.put(`/tours/${t}/games/${g4}/draw`, { matches: [{ teeTime: "", blue: [bea], red: [ria] }] }), 200);
  expect(await org.post(`/games/${e4}/scores`, { changes: [["m" + bea, 9, 5, 3], ["m" + ria, 8, 6, 4]].flatMap(([key, ...s]) => s.map((x, i) => ({ key, hole: i + 1, score: String(x) }))) }), 200);
  const s4 = (await board()).games.find((g) => g.eventId === e4).matches[0];
  assert.deepEqual([s4.short, s4.lead, s4.played], ["1 up", "blue", 3]);
  expect(await org.del("/games/" + e4), 200);
  // The year's leaderboard, and the short answer for the scoring app
  const y = expect(await mem.get("/tour-board?year=" + year), 200).tours.find((x) => x.id === t);
  assert.deepEqual([y.blue, y.red], [1.5, 0.5]);
  const brief = expect(await mem.get(`/tours/${t}/board?brief=1`), 200);
  assert.ok(!brief.players && brief.games.every((g) => !g.matches) && brief.blue === 1.5);
  assert.equal(expect(await org.get(`/games/${e1}/lineup`), 200).game.tourId, t);
  expect(await org.post(`/games/${e1}/reopen-round`), 200);
  for (const e of [e1, e2, e3]) expect(await org.del("/games/" + e), 200);
  expect(await org.del("/tours/" + t), 200);
  for (const id of ids) expect(await admin.del("/members/" + id), 200);
});

await step("Season teams: members in even teams by handicap and area, and their 3 best, 2 middle and worst scores at each event add up", async () => {
  const year = nzDate(0).slice(0, 4), ids = [], hcp = [], sub = ["Orewa", "Albany", ""];
  // 11 members, handicaps 2 to 32 in threes: 2 teams of 5 and 6
  for (let i = 0; i < 11; i++) { hcp.push(2 + 3 * i); ids.push(expect(await org.post("/members", { name: `Team Player ${String.fromCharCode(65 + i)}`, email: `tp${i}@teams.test`, handicapIndex: String(2 + 3 * i), suburb: i < 4 ? sub[0] : i < 8 ? sub[1] : "" }), 200).member.id); }
  const make = { name: "Test Teams", startDate: nzDate(0), endDate: nzDate(0), teams: 2, area: "mix", memberIds: ids };
  expect(await mem.post("/teams", make), FORBIDDEN);
  for (const bad of [{ teams: 1 }, { teams: 11 }, { memberIds: ids.slice(0, 3) }, { name: "" }, { endDate: nzDate(-1) }]) expect(await org.post("/teams", { ...make, ...bad }), 400);
  let c = expect(await org.post("/teams", make), 200).comp;
  const even = () => {
    assert.deepEqual(c.teams.map((t) => t.players.length).sort(), [5, 6]);
    assert.deepEqual(c.teams.flatMap((t) => t.players.map((p) => p.memberId)).sort((a, b) => a - b), ids);
    assert.ok(Math.abs(c.teams[0].average - c.teams[1].average) <= 1.5, JSON.stringify(c.teams.map((t) => t.average)));
  };
  even();
  c = expect(await org.post(`/teams/${c.id}/draw`), 200).comp; even();
  // Hidden from members until it's shown; then it can't be made again
  expect(await mem.get("/teams/" + c.id), 400);
  const home = async (who) => expect(await who.get("/teams?now=1"), 200).comps.find((x) => x.id === c.id); // the phone app's Home
  assert.deepEqual([await home(mem), (await home(org)).shown], [undefined, false]);
  assert.ok(!expect(await mem.get("/team-board?year=" + year), 200).comps.some((x) => x.id === c.id));
  c = expect(await org.patch("/teams/" + c.id, { shown: true, teamNames: { [c.teams[0].id]: "Birdies" } }), 200).comp;
  assert.deepEqual([c.shown, c.teams[0].name, c.teams[1].name], [true, "Birdies", "Hawks"]);
  expect(await org.post(`/teams/${c.id}/draw`), 400);
  const seen = expect(await mem.get("/teams/" + c.id), 200).comp;
  assert.deepEqual((await home(mem)).teams.map((t) => [t.id, t.total, t.players.length]), seen.teams.map((t) => [t.id, 0, t.players.length]));
  assert.ok(seen.teams[0].players[0].suburb === undefined && c.teams[0].players[0].suburb !== undefined, "suburbs are for organisers");
  // Set the teams by hand: A and B in Birdies, the rest in Hawks; the last player is taken out and put back
  const [t1, t2] = c.teams.map((t) => t.id);
  for (const [i, id] of ids.entries()) expect(await org.put(`/teams/${c.id}/members/${id}`, { teamId: i < 2 ? t1 : t2 }), 200);
  assert.equal(expect(await org.put(`/teams/${c.id}/members/${ids[10]}`, { teamId: null }), 200).comp.teams[1].players.length, 8);
  expect(await org.put(`/teams/${c.id}/members/${ids[10]}`, { teamId: 999999 }), 400);
  // Captains at random, one a team; only organisers choose, and choosing again gives someone else
  const caps = (x) => x.teams.map((t) => t.players.filter((p) => p.captain).map((p) => p.memberId));
  assert.deepEqual(caps(expect(await org.get("/teams/" + c.id), 200).comp), [[], []]);
  expect(await mem.post(`/teams/${c.id}/captains`), FORBIDDEN);
  const k1 = caps(expect(await org.post(`/teams/${c.id}/captains`), 200).comp);
  assert.ok(k1.every((k) => k.length === 1) && ids.slice(0, 2).includes(k1[0][0]) && ids.slice(2).includes(k1[1][0]), JSON.stringify(k1));
  const k2 = caps(expect(await org.post(`/teams/${c.id}/captains`, { teamId: t1 }), 200).comp);
  assert.deepEqual(k2, [[ids.slice(0, 2).find((x) => x !== k1[0][0])], k1[1]]);
  expect(await org.post(`/teams/${c.id}/captains`, { teamId: 999999 }), 400);
  // The captain changes their own team's name, not another's; nobody else can. Out of the team, they aren't captain any more
  const rename = (who, t, name) => who.put(`/teams/${c.id}/teams/${t}/name`, { name });
  expect(await rename(mem, t1, "Mine"), FORBIDDEN);
  expect(await org.put(`/teams/${c.id}/members/${memId}`, { teamId: t1 }), 200);
  expect(await rename(mem, t1, "Mine"), FORBIDDEN);
  for (let i = 0; i < 60; i++) if (caps(expect(await org.post(`/teams/${c.id}/captains`, { teamId: t1 }), 200).comp)[0][0] === memId) break;
  assert.equal(expect(await rename(mem, t1, " Albatrosses "), 200).name, "Albatrosses");
  assert.deepEqual((await home(mem)).teams.map((t) => t.name), ["Albatrosses", "Hawks"]);
  expect(await rename(mem, t2, "Mine"), FORBIDDEN);
  for (const bad of ["", "hawks", "x".repeat(41)]) expect(await rename(mem, t1, bad), 400);
  expect(await rename(mem, t1, "Birdies"), 200);
  assert.deepEqual(caps(expect(await org.put(`/teams/${c.id}/members/${memId}`, { teamId: t2 }), 200).comp), [[], k1[1]]);
  expect(await rename(mem, t1, "Mine"), FORBIDDEN);
  expect(await org.put(`/teams/${c.id}/members/${memId}`, { teamId: null }), 200);
  // An event: A 30 and B 36 points for Birdies, C 33 for Hawks. With this few players every score counts: 66 to 33.
  const e = expect(await org.post("/games", { playDate: nzDate(0), format: "stableford" }), 200).game.id;
  for (const id of ids.slice(0, 3)) expect(await org.put(`/games/${e}/bookings/${id}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${e}/close-round`), 200);
  const board = async () => expect(await mem.get("/team-board?year=" + year), 200).comps.find((x) => x.id === c.id);
  assert.deepEqual([(await board()).events.length, (await board()).teams.map((t) => t.total)], [0, [0, 0]]);
  expect(await org.put(`/games/${e}/results`, { points: { ["m" + ids[0]]: 30, ["m" + ids[1]]: 36, ["m" + ids[2]]: 33 } }), 200);
  let b = await board();
  assert.deepEqual(b.teams.map((t) => [t.name, t.total, t.place, t.wins]), [["Birdies", 66, 1, 1], ["Hawks", 33, 2, 0]]);
  assert.deepEqual(b.teams[0].players.map((p) => [p.memberId, p.played, p.points, p.counted]), [[ids[1], 1, 36, 36], [ids[0], 1, 30, 30]]);
  const h = await home(mem); // Home: the same points, without the events
  assert.deepEqual([h.teams.map((t) => [t.name, t.total, t.place]), h.events], [[["Birdies", 66, 1], ["Hawks", 33, 2]], undefined]);
  // The 3 best, the 2 in the middle and the worst count, worked out by hand for 4 to 10 players in one team
  for (const id of ids) expect(await org.put(`/teams/${c.id}/members/${id}`, { teamId: t1 }), 200);
  expect(await org.post(`/games/${e}/reopen-round`), 200);
  for (const id of ids.slice(3)) expect(await org.put(`/games/${e}/bookings/${id}`, { answer: "yes" }), 200);
  expect(await org.post(`/games/${e}/close-round`), 200);
  const all = [40, 38, 36, 34, 33, 31, 29, 27, 24, 12].slice(0, ids.length);
  for (const [n, middle] of [[4, []], [5, [34]], [6, [34, 33]], [7, [34, 33]], [8, [34, 33]], [9, [34, 33]], [10, [33, 31]]].filter(([n]) => n <= ids.length)) {
    expect(await org.put(`/games/${e}/results`, { points: Object.fromEntries(ids.map((id, i) => ["m" + id, i < n ? all[i] : ""])) }), 200);
    const s = (await board()).events[0].scores.find((x) => x.teamId === t1);
    assert.deepEqual([s.players, s.best, s.middle, s.worst, s.points], [n, [40, 38, 36], middle, [all[n - 1]], 114 + middle.reduce((a, x) => a + x, 0) + all[n - 1]]);
  }
  // Outside its days an event doesn't count
  expect(await org.patch("/teams/" + c.id, { startDate: nzDate(-3), endDate: nzDate(-1) }), 200);
  assert.ok(!(await home(mem))); // over
  const past = expect(await mem.get("/team-board?year=" + nzDate(-1).slice(0, 4)), 200).comps.find((x) => x.id === c.id);
  assert.deepEqual([past.events.length, past.teams[0].total], [0, 0]);
  expect(await mem.del("/teams/" + c.id), FORBIDDEN);
  expect(await org.del("/teams/" + c.id), 200);
  expect(await org.get("/teams/" + c.id), 400);
  expect(await org.post(`/games/${e}/reopen-round`), 200); expect(await org.del("/games/" + e), 200);
  for (const id of ids) expect(await admin.del("/members/" + id), 200);
});

await step("A member ticks that they'd like to play in the season teams, and organisers see it", async () => {
  const seen = async () => expect(await org.get("/members"), 200).members.find((m) => m.id === memId).wantsTeams;
  assert.equal(await seen(), false);
  assert.equal(expect(await mem.put("/me/teams", { wants: true }), 200).me.wantsTeams, true);
  expect(await mem.put("/me/teams", { wants: true }), 200); // again is fine
  assert.deepEqual([await seen(), expect(await mem.get("/status"), 200).me.wantsTeams, expect(await org.get("/status"), 200).me.wantsTeams], [true, true, false]);
  expect(await mem.put("/me/teams", { wants: "maybe" }), 400);
  expect(await new Person().put("/me/teams", { wants: true }), 401);
  expect(await mem.put("/me/teams", { wants: false }), 400); // it can't be taken back
  assert.equal(await seen(), true);
});

await step("The admin removes a member, with their answers to events still to come", async () => {
  expect(await admin.del("/members/" + memId), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.ok(!d.bookings.some((b) => b.memberId === memId)); assert.equal(d.totals.yes, 0);
});
await step("The removed member is signed out", async () => { assert.equal(expect(await mem.get("/status"), 200).me, null); });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
