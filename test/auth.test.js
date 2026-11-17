import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createAuth } from "../lib/auth.js";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "google-test-key", alg: "RS256", use: "sig" };
const CLIENT = "unit-test.apps.googleusercontent.com";
const START = Date.UTC(2026, 10, 5, 12);
const jsonResponse = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });

function fixture(t, env = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qt-auth-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = { time: START, nonce: "", claims: {}, header: {}, sub: "google-sub-1", email: "person@example.com", keyCalls: 0, tokenCalls: 0, failToken: false, badSignature: false };
  const config = { GOOGLE_CLIENT_ID: CLIENT, GOOGLE_CLIENT_SECRET: "test-secret-never-persist", QT_ADMIN_EMAILS: "owner@gmail.com", QT_APP_ORIGIN: "http://localhost:3777", ...env };
  const fetch = async (url, options) => {
    if (url.endsWith("/certs")) { state.keyCalls++; return jsonResponse({ keys: [jwk] }, 200, { "cache-control": "public, max-age=3600" }); }
    assert.equal(url, "https://oauth2.googleapis.com/token");
    state.tokenCalls++;
    assert.equal(options.method, "POST");
    const body = options.body;
    assert.equal(body.get("client_id"), CLIENT);
    assert.equal(body.get("client_secret"), config.GOOGLE_CLIENT_SECRET);
    assert.equal(body.get("redirect_uri"), `${config.QT_APP_ORIGIN}/api/auth/callback`);
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"), state.challenge);
    if (state.failToken) return jsonResponse({ error: "invalid_grant" }, 400);
    const header = { alg: "RS256", kid: jwk.kid, typ: "JWT", ...state.header };
    const claims = { iss: "https://accounts.google.com", aud: CLIENT, sub: state.sub, email: state.email, email_verified: true, name: "Test Person", picture: "https://lh3.googleusercontent.com/test", iat: Math.floor(state.time / 1000), exp: Math.floor(state.time / 1000) + 3600, nonce: state.nonce, ...state.claims };
    const encoded = [header, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    const signature = state.badSignature ? Buffer.alloc(256).toString("base64url") : sign("RSA-SHA256", Buffer.from(encoded), pair.privateKey).toString("base64url");
    return jsonResponse({ id_token: `${encoded}.${signature}`, access_token: "never-store-google-access-token" });
  };
  const options = { dataDir: directory, env: config, now: () => state.time, fetch };
  const auth = createAuth(options);
  async function request(route, method = "GET", cookie = "", body, headers = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { host: new URL(config.QT_APP_ORIGIN).host, "x-qt": "1", origin: config.QT_APP_ORIGIN, cookie, ...headers };
    const response = { headers: {}, status: null, body: "", setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, writeHead(status, more) { this.status = status; for (const [key, value] of Object.entries(more)) this.setHeader(key, value); }, end(body = "") { this.body = body; } };
    const url = new URL(route, config.QT_APP_ORIGIN);
    response.handled = await auth.handle(req, response, url.pathname, url.searchParams);
    response.json = () => JSON.parse(response.body);
    return response;
  }
  async function begin() {
    const response = await request("/api/auth/google");
    assert.equal(response.status, 302);
    const url = new URL(response.headers.location);
    state.nonce = url.searchParams.get("nonce");
    state.challenge = url.searchParams.get("code_challenge");
    return { url, cookie: response.headers["set-cookie"].split(";")[0], callback: `/api/auth/callback?state=${url.searchParams.get("state")}&code=authorization-code` };
  }
  async function login() {
    const flow = await begin();
    const response = await request(flow.callback, "GET", flow.cookie);
    assert.equal(response.status, 302);
    const setCookie = response.headers["set-cookie"].find((value) => value.startsWith("qt_session="));
    return { cookie: setCookie.split(";")[0], setCookie, response };
  }
  return { auth, state, config, options, directory, request, begin, login, db: () => JSON.parse(fs.readFileSync(path.join(directory, "auth.json"), "utf8")), req: (cookie) => ({ headers: { cookie } }) };
}

test("Google mode fails closed until credentials exist; local bypass is explicit", async (t) => {
  const f = fixture(t, { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
  const response = (await f.request("/api/auth/session")).json();
  assert.deepEqual(response, { authenticated: false, user: null, configured: false, mode: "google", loginUrl: "/api/auth/google", setupRequired: true });
  assert.throws(() => f.auth.requireUser(f.req("")), { status: 401 });
  await assert.rejects(f.request("/api/auth/google"), { status: 503 });
  const local = createAuth({ ...f.options, env: { QT_AUTH_MODE: "local" } });
  assert.equal(local.requireAdmin(f.req("")).id, "local");
  assert.equal(local.isLocal, true);
  assert.throws(() => createAuth({ ...f.options, env: { QT_AUTH_MODE: "off" } }), /QT_AUTH_MODE/);
  for (const QT_APP_ORIGIN of ["https://example.com/path", "http://example.com", "https://user:password@example.com", "https://example.com?x=1"]) {
    assert.throws(() => createAuth({ ...f.options, env: { QT_APP_ORIGIN } }), /QT_APP_ORIGIN/);
  }
});

test("authorization uses PKCE/state/nonce; callback sets opaque cookies and stores only hashes", async (t) => {
  const f = fixture(t);
  const flow = await f.begin();
  assert.equal(flow.url.origin, "https://accounts.google.com");
  assert.equal(flow.url.searchParams.get("scope"), "openid email profile");
  assert.equal(flow.url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(flow.url.searchParams.get("redirect_uri"), "http://localhost:3777/api/auth/callback");
  assert.notEqual(flow.url.searchParams.get("state"), f.state.nonce);
  const callback = await f.request(flow.callback, "GET", flow.cookie);
  const sessionCookie = callback.headers["set-cookie"].find((value) => value.startsWith("qt_session="));
  assert.match(sessionCookie, /HttpOnly; SameSite=Lax; Max-Age=604800/);
  const cookie = sessionCookie.split(";")[0];
  const user = f.auth.requireUser(f.req(cookie));
  assert.equal(user.email, "person@example.com");
  assert.equal(user.role, "user"); // A first visitor never becomes an administrator.
  assert.equal(f.state.keyCalls, 1);
  const persisted = fs.readFileSync(path.join(f.directory, "auth.json"), "utf8");
  assert.equal(persisted.includes(cookie.split("=")[1]), false);
  assert.equal(persisted.includes("test-secret-never-persist"), false);
  assert.equal(persisted.includes("never-store-google-access-token"), false);
  assert.equal(f.db().sessions[0].tokenHash.length, 64);
  assert.equal(fs.statSync(path.join(f.directory, "auth.json")).mode & 0o777, 0o600);
  assert.equal((await f.request("/api/auth/session", "GET", cookie)).json().user.id, user.id);
  const restarted = createAuth(f.options);
  assert.deepEqual(restarted.requireUser(f.req(cookie)), user);
});

test("sign-in binds stable Google subject, updates profile, and derives administrator only from allowlist", async (t) => {
  const f = fixture(t);
  const first = await f.login();
  const id = f.auth.requireUser(f.req(first.cookie)).id;
  f.state.email = "OWNER@gmail.com";
  f.state.claims.picture = "javascript:alert(1)";
  const second = await f.login();
  const user = f.auth.requireAdmin(f.req(second.cookie));
  assert.equal(user.id, id);
  assert.equal(user.email, "owner@gmail.com");
  assert.equal(user.picture, "");
  assert.equal(f.db().users.length, 1);
  const noAdmins = createAuth({ ...f.options, env: { ...f.config, QT_ADMIN_EMAILS: "" } });
  assert.throws(() => noAdmins.requireAdmin(f.req(second.cookie)), { status: 403 });
});

test("an invite-only installation admits only listed verified emails and excludes removed users' sessions", async (t) => {
  const f = fixture(t, { QT_ALLOWED_EMAILS: " Person@Example.com , owner@gmail.com " });
  f.state.email = "uninvited@example.com";
  const flow = await f.begin();
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 403 });
  assert.equal(fs.existsSync(path.join(f.directory, "auth.json")), false);
  f.state.email = "person@example.com";
  const user = await f.login();
  assert.equal(f.auth.requireUser(f.req(user.cookie)).email, f.state.email);
  const reopened = createAuth({ ...f.options, env: { ...f.config, QT_ALLOWED_EMAILS: "owner@gmail.com" } });
  assert.equal(reopened.currentUser(f.req(user.cookie)), null);
  assert.deepEqual(reopened.activeUserIds(), []);
  assert.equal(f.db().users.length, 1);
});

test("flow state, matching browser cookie, expiry and one-time use are required", async (t) => {
  const f = fixture(t);
  let flow = await f.begin();
  await assert.rejects(f.request(flow.callback), { status: 400 });
  await assert.rejects(f.request(flow.callback, "GET", "qt_oauth=wrong"), { status: 400 });
  await assert.rejects(f.request(flow.callback.replace(/state=[^&]+/, "state=unknown"), "GET", flow.cookie), { status: 400 });
  assert.equal(f.state.tokenCalls, 0);
  await f.request(flow.callback, "GET", flow.cookie);
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 400 });
  assert.equal(f.state.tokenCalls, 1);
  flow = await f.begin();
  f.state.time += 10 * 60 * 1000;
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 400 });
  assert.equal(f.state.tokenCalls, 1);
});

test("invalid signed JWT claims, signing algorithms and signatures never create sessions", async (t) => {
  const f = fixture(t);
  const invalidClaims = [
    { iss: "https://attacker.example" }, { aud: "other-client" }, { aud: [CLIENT, "other-client"] },
    { azp: "other-client" }, { exp: START / 1000 }, { iat: START / 1000 + 61 }, { iat: START / 1000 - 61 },
    { exp: "99999999999" }, { nonce: "wrong" }, { email_verified: false }, { email_verified: "true" },
    { sub: "" }, { sub: "bad\nsubject" }, { email: "bad-email" },
  ];
  for (const claims of invalidClaims) {
    f.state.claims = claims;
    const flow = await f.begin();
    await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 401 }, JSON.stringify(claims));
  }
  f.state.claims = {};
  for (const header of [{ alg: "none" }, { alg: "HS256" }, { kid: "unknown-key" }, { crit: ["custom"] }]) {
    f.state.header = header;
    const flow = await f.begin();
    await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 401 });
  }
  f.state.header = {};
  f.state.badSignature = true;
  const flow = await f.begin();
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 401 });
  assert.equal(fs.existsSync(path.join(f.directory, "auth.json")), false);
});

test("audience arrays require matching authorized presenter; Google's bare issuer is accepted", async (t) => {
  const f = fixture(t);
  f.state.claims = { aud: [CLIENT, "related-client"], azp: CLIENT, iss: "accounts.google.com" };
  const session = await f.login();
  assert.equal(f.auth.requireUser(f.req(session.cookie)).role, "user");
});

test("failed code exchange consumes the flow and never persists provider tokens", async (t) => {
  const f = fixture(t);
  f.state.failToken = true;
  const flow = await f.begin();
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 401 });
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 400 });
  assert.equal(f.state.tokenCalls, 1);
  assert.equal(fs.existsSync(path.join(f.directory, "auth.json")), false);
});

test("logout revokes the stored session, while another device remains signed in", async (t) => {
  const f = fixture(t);
  const first = await f.login(), second = await f.login();
  const response = await f.request("/api/auth/logout", "POST", first.cookie);
  assert.deepEqual(response.json(), { ok: true });
  assert.match(response.headers["set-cookie"], /Max-Age=0/);
  assert.equal(f.auth.currentUser(f.req(first.cookie)), null);
  assert.equal(f.auth.currentUser(f.req(second.cookie)).email, f.state.email);
  assert.equal(f.db().sessions.length, 1);
  f.state.time += 7 * 24 * 60 * 60 * 1000;
  assert.throws(() => f.auth.requireUser(f.req(second.cookie)), { status: 401 });
});

test("admin listing, disable, reactivate and revocation require admin; self-disable and role edits are refused", async (t) => {
  const f = fixture(t);
  const regular = await f.login();
  const regularId = f.auth.currentUser(f.req(regular.cookie)).id;
  await assert.rejects(f.request("/api/admin/users", "GET", regular.cookie), { status: 403 });
  f.state.sub = "google-owner";
  f.state.email = "owner@gmail.com";
  const owner = await f.login();
  const ownerId = f.auth.currentUser(f.req(owner.cookie)).id;
  assert.deepEqual(new Set(f.auth.activeUserIds()), new Set([regularId, ownerId]));
  const listed = (await f.request("/api/admin/users", "GET", owner.cookie)).json();
  assert.deepEqual(listed.summary, { totalUsers: 2, activeUsers: 2, disabledUsers: 0, activeSessions: 2 });
  assert.equal(listed.users.find((u) => u.id === regularId).activeSessionCount, 1);
  assert.equal(listed.users[0].sub, undefined);
  await assert.rejects(f.request(`/api/admin/users/${ownerId}`, "PATCH", owner.cookie, { disabled: true }), { status: 400 });
  await assert.rejects(f.request(`/api/admin/users/${regularId}`, "PATCH", owner.cookie, { disabled: false, role: "admin" }), { status: 400 });
  await f.request(`/api/admin/users/${regularId}`, "PATCH", owner.cookie, { disabled: true });
  assert.deepEqual(f.auth.activeUserIds(), [ownerId]);
  assert.equal(f.auth.currentUser(f.req(regular.cookie)), null);
  f.state.sub = "google-sub-1";
  f.state.email = "person@example.com";
  let flow = await f.begin();
  await assert.rejects(f.request(flow.callback, "GET", flow.cookie), { status: 403 });
  await f.request(`/api/admin/users/${regularId}`, "PATCH", owner.cookie, { disabled: false });
  const renewed = await f.login();
  const revoked = await f.request(`/api/admin/users/${regularId}/revoke-sessions`, "POST", owner.cookie);
  assert.equal(revoked.json().revokedSessions, 1);
  assert.equal(f.auth.currentUser(f.req(renewed.cookie)), null);
  assert.equal(f.auth.requireAdmin(f.req(owner.cookie)).id, ownerId);
});

test("auth routes require configured host and same origin writes, with secure cookies under HTTPS", async (t) => {
  const f = fixture(t, { QT_APP_ORIGIN: "https://terminal.example.com" });
  await assert.rejects(f.request("/api/auth/session", "GET", "", undefined, { host: "attacker.example" }), { status: 403 });
  await assert.rejects(f.request("/api/auth/logout", "POST", "", undefined, { origin: "https://attacker.example" }), { status: 403 });
  await assert.rejects(f.request("/api/auth/logout", "POST", "", undefined, { "x-qt": undefined }), { status: 403 });
  await assert.rejects(f.request("/api/auth/session", "POST"), { status: 405 });
  const flow = await f.begin();
  const callback = await f.request(flow.callback, "GET", flow.cookie);
  for (const cookie of callback.headers["set-cookie"]) assert.match(cookie, /; Secure$/);
  const session = callback.headers["set-cookie"].find((value) => value.startsWith("qt_session=")).split(";")[0];
  assert.equal(f.auth.currentUser(f.req(`${session}; ${session}`)), null);
  assert.equal(await f.auth.handle({ headers: {} }, {}, "/api/candles"), false);
});

test("malformed persisted auth database fails closed instead of replacing registered users", (t) => {
  const f = fixture(t);
  const file = path.join(f.directory, "auth.json");
  fs.writeFileSync(file, "{corrupt");
  assert.throws(() => createAuth(f.options), /Could not read auth.json/);
  assert.equal(fs.readFileSync(file, "utf8"), "{corrupt");
});
