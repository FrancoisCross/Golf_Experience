// End-to-end check of the club API (netlify/functions/api.mjs) against a local "netlify dev"
// with an empty database. It plays the admin, an organiser, a member and a stranger.
//
//   1. Start the local server:          netlify dev
//   2. In another terminal, empty the local database and recreate the tables:
//        netlify database reset
//        netlify database migrations apply
//   3. Run:                              npm run test:api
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
  assert.match(d.link, /^http:\/\/(localhost|127\.0\.0\.1):\d+\/club\.html#invite=[A-Za-z0-9_-]{43}$/);
  orgId = d.member.id; orgInvite = tokenOf(d.link, "invite");
});
await step("The admin adds a member", async () => {
  const d = expect(await admin.post("/members", { name: "Mike", email: "mike@example.com", handicapIndex: "18.2", defaultTee: "59" }), 200);
  memId = d.member.id; memInvite = tokenOf(d.link, "invite");
});
await step("The same email can't be used twice, whatever the capitals", async () => {
  expect(await admin.post("/members", { name: "Mike 2", email: "MIKE@example.com" }), 409);
});
await step("A Handicap Index of 55 is refused", async () => { expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", handicapIndex: "55" }), 400); });
await step("An unknown tee is refused", async () => { expect(await admin.post("/members", { name: "Zed", email: "zed@example.com", defaultTee: "99" }), 400); });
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
  assert.match(d.link, /^http:\/\/(localhost|127\.0\.0\.1):\d+\/club\.html#join=[A-Za-z0-9_-]{32}$/);
  joinToken = tokenOf(d.link, "join");
  assert.equal(expect(await org.get("/join-link"), 200).link, d.link);
});
await step("Someone new opens the link, enters their details without a password, and is signed in as a member", async () => {
  expect(await stranger.get("/join/" + joinToken), 200);
  const nina = new Person();
  const d = expect(await nina.post("/join/" + joinToken, { name: "Nina", email: "Nina@Example.com", phone: "021 777 0000", golfNzNumber: "1234567",
    handicapIndex: "22.1", defaultTee: "55", username: "nina", password: "" }), 200);
  assert.equal(d.me.role, "member"); assert.equal(d.me.status, "active"); assert.equal(d.me.email, "nina@example.com");
  assert.equal(d.me.hasPassword, false); assert.equal(d.me.joinedByLink, true); assert.ok(nina.cookie, "not signed in");
  assert.equal(expect(await nina.get("/status"), 200).me.name, "Nina");
  ninaId = d.me.id;
  const m = expect(await org.get("/members"), 200).members.find((x) => x.id === ninaId);
  assert.equal(m.handicapIndex, "22.1"); assert.equal(m.defaultTee, "55"); assert.equal(m.joinedByLink, true);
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
  assert.deepEqual(d.mine, { answer: "yes", cart: true, paid: false, owesCents: 5550, team: "", matchNo: 0 });
  assert.deepEqual(d.going, [{ name: "Mike", cart: true, guest: false, team: "", matchNo: 0 }]);
  assert.equal(d.bookings, undefined, "members shouldn't see the booking table");
});
await step("Saying No drops the cart", async () => {
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "no", cart: true }), 200);
  const d = expect(await mem.get("/games/" + gameId), 200);
  assert.deepEqual(d.mine, { answer: "no", cart: false, paid: false, owesCents: 0, team: "", matchNo: 0 });
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "yes", cart: true }), 200);
});
await step("The organiser sees every member’s answer and the money", async () => {
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.equal(d.bookings.length, 3);
  assert.deepEqual(d.totals, { yes: 1, guests: 0, no: 0, noAnswer: 2, carts: 1, owedCents: 5550, paidCents: 0 });
});
await step("The organiser books the admin in and marks Mike paid", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${adminId}`, { answer: "yes" }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { paid: true }), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.deepEqual(d.totals, { yes: 2, guests: 0, no: 0, noAnswer: 1, carts: 1, owedCents: 8050, paidCents: 5550 });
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
  assert.deepEqual(t, { yes: 2, guests: 1, no: 0, noAnswer: 1, carts: 2, owedCents: 13600, paidCents: 5550 });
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
  assert.deepEqual(d.going.find((p) => p.guest), { name: "Gus Guest", cart: true, guest: true, team: "red", matchNo: 1 });
  assert.ok(!JSON.stringify(d.going).includes("0.4"), "members' game page shouldn't show handicaps");
});
await step("A place must be Blue or Red in a match from 1 to 8", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "green", matchNo: 1 }), 400);
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { team: "red", matchNo: 9 }), 400);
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
  assert.deepEqual(d.players.find((p) => p.name === "Mike"), { key: "m" + memId, name: "Mike", handicapIndex: "18.2", tee: "59", team: "blue", matchNo: 1, guest: false, me: true });
  assert.equal(d.players.find((p) => p.name === "Fran").tee, "55", "the tee chosen for this game wins over the usual tee");
  assert.deepEqual(d.players.find((p) => p.guest), { key: "g" + guestId, name: "Gus Guest", handicapIndex: "+0.4", tee: "65", team: "red", matchNo: 1, guest: true, me: false });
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
  expect(await org.del("/games/" + other), 200);
});
console.log("\nClosing and deleting games");
await step("After bookings close, members can't change their answer", async () => {
  expect(await org.patch("/games/" + gameId, { status: "closed" }), 200);
  expect(await mem.put(`/games/${gameId}/booking`, { answer: "no" }), 400);
});
await step("After bookings close, organisers still can", async () => {
  expect(await org.put(`/games/${gameId}/bookings/${memId}`, { cart: false }), 200);
  expect(await org.put(`/games/${gameId}/bookings/${adminId}`, { answer: null }), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.deepEqual(d.totals, { yes: 1, guests: 1, no: 0, noAnswer: 2, carts: 1, owedCents: 8050, paidCents: 8050 });
});
await step("A game that's already been played can't be booked", async () => {
  pastGameId = expect(await org.post("/games", { playDate: nzDate(-3), format: "stableford" }), 200).game.id;
  expect(await mem.put(`/games/${pastGameId}/booking`, { answer: "yes" }), 400);
});
await step("Emailing members says email isn't set up yet", async () => { expect(await org.post(`/games/${gameId}/email`), 400); });
await step("Deleting a game removes it", async () => {
  expect(await org.del("/games/" + pastGameId), 200);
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
  for (const id of [namedId, ...calendarIds]) expect(await org.del("/games/" + id), 200);
});

console.log("\nMy details");
await step("A member updates their own handicap and tee", async () => {
  const d = expect(await mem.put("/me", { handicapIndex: "+1.2", defaultTee: "65" }), 200);
  assert.equal(d.me.handicapIndex, "+1.2"); assert.equal(d.me.defaultTee, "65"); assert.equal(d.me.phone, "022 123 4567");
});
await step("A member can't take someone else’s username", async () => { expect(await mem.put("/me", { username: "Olivia" }), 409); });
await step("Changing a password needs the current one", async () => { expect(await mem.post("/me/password", { current: "wrong-one", password: "newpass123" }), 400); });
await step("Changing a password signs out the member’s other phones", async () => {
  expect(await mem.post("/me/password", { current: "mikepass1", password: "newpass123" }), 200);
  assert.equal(expect(await mem2.get("/status"), 200).me, null, "other phone still signed in");
  assert.equal(expect(await mem.get("/status"), 200).me.name, "Mike", "this phone was signed out");
});
await step("An organiser without a password can add one and sign in with it", async () => {
  expect(await org.post("/me/password", { password: "orgpass99" }), 200);
  expect(await new Person().post("/login", { login: "olivia", password: "orgpass99" }), 200);
});

console.log("\nRemoving a member");
await step("The admin removes a member, with their bookings", async () => {
  expect(await admin.del("/members/" + memId), 200);
  const d = expect(await org.get("/games/" + gameId), 200);
  assert.ok(!d.bookings.some((b) => b.memberId === memId)); assert.equal(d.totals.yes, 0);
});
await step("The removed member is signed out", async () => { assert.equal(expect(await mem.get("/status"), 200).me, null); });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
