import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { createAuth } from "../lib/auth.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qt-multi-user-"));
const reserve = net.createServer();
await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const base = `http://localhost:${port}`;
const ownerEmail = "owner@gmail.com";
process.env.QT_AUTH_MODE = "google";
process.env.QT_DATA_DIR = directory;
process.env.QT_OWNER_EMAIL = ownerEmail;
process.env.QT_APP_ORIGIN = base;
process.env.QT_OFFLINE = "1";

const legacy = { watchlists: { "Owner's legacy list": ["US:AAPL"] }, favoriteSymbols: ["US:AAPL"], paper: { cash: 12345 }, legacySecret: "owner-only-setting" };
fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify(legacy));
const { start } = await import("../server.js");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = { ...pair.publicKey.export({ format: "jwk" }), kid: "integration-google-key", alg: "RS256", use: "sig" };
const clientId = "multi-user-test.apps.googleusercontent.com";
const now = Date.UTC(2026, 10, 5, 12);
const exchanges = new Map();
let exchangeNumber = 0, server, alice, bob, owner;
const auth = createAuth({
  dataDir: directory, now: () => now,
  env: { QT_AUTH_MODE: "google", QT_APP_ORIGIN: base, GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: "offline-test-secret", QT_ADMIN_EMAILS: ownerEmail, QT_ALLOWED_EMAILS: `${ownerEmail},alice@example.com,bob@example.com` },
  fetch: async (url, options) => {
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return new Response(JSON.stringify({ keys: [publicKey] }), { headers: { "cache-control": "max-age=3600" } });
    assert.equal(url, "https://oauth2.googleapis.com/token");
    const code = options.body.get("code");
    const flow = exchanges.get(code);
    assert.ok(flow, "the authorization code belongs to a test login");
    exchanges.delete(code);
    assert.equal(options.body.get("redirect_uri"), `${base}/api/auth/callback`);
    assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), flow.challenge);
    const claims = { iss: "https://accounts.google.com", aud: clientId, sub: flow.sub, email: flow.email, email_verified: true, name: flow.name, nonce: flow.nonce, iat: now / 1000, exp: now / 1000 + 3600 };
    const encoded = [{ alg: "RS256", kid: publicKey.kid }, claims].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
    const jwt = `${encoded}.${sign("RSA-SHA256", Buffer.from(encoded), pair.privateKey).toString("base64url")}`;
    return new Response(JSON.stringify({ id_token: jwt, access_token: "discard-this-provider-token" }));
  },
});

async function request(route, user = null, method = "GET", body, headers = {}) {
  return fetch(`${base}${route}`, { method, redirect: "manual", headers: { "x-qt": "1", Origin: base, ...(typeof body === "string" ? { "Content-Type": "text/csv" } : { "Content-Type": "application/json" }), ...(user ? { Cookie: user.cookie } : {}), ...(user?.profile ? { "x-qt-user": user.profile.id } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
async function json(route, user, method = "GET", body) {
  const response = await request(route, user, method, body);
  assert.equal(response.ok, true, `${method} ${route}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}
function setCookie(response, name) {
  const header = response.headers.get("set-cookie") || "";
  const result = new RegExp(`(?:^|,\\s*)(${name}=[^;,]+)`).exec(header)?.[1];
  assert.ok(result, `${name} was set`);
  return result;
}
async function completeGoogleSignIn(sub, email, name) {
  const begin = await request("/api/auth/google");
  assert.equal(begin.status, 302);
  const redirect = new URL(begin.headers.get("location"));
  const code = `mock-code-${++exchangeNumber}`;
  exchanges.set(code, { sub, email, name, nonce: redirect.searchParams.get("nonce"), challenge: redirect.searchParams.get("code_challenge") });
  return request(`/api/auth/callback?state=${redirect.searchParams.get("state")}&code=${code}`, null, "GET", undefined, { Cookie: setCookie(begin, "qt_oauth") });
}
async function login(sub, email, name = sub) {
  const callback = await completeGoogleSignIn(sub, email, name);
  assert.equal(callback.status, 302, await callback.clone().text());
  const user = { cookie: setCookie(callback, "qt_session") };
  user.profile = (await json("/api/auth/session", user)).user;
  return user;
}
function snapshot(symbol) {
  return { layout: "1", active: 0, panes: [{ symbol, tf: "1D", type: "bars", indicators: [], compare: [] }], drawings: {}, chartSync: { syncSymbol: false, syncCrosshair: true, syncReplay: false } };
}
function csv(offset) {
  return "time,open,high,low,close,volume\n" + Array.from({ length: 30 }, (_, i) => `${1793871000 + i * 60},${offset + i},${offset + i + 2},${offset + i - 1},${offset + i + 1},100`).join("\n");
}
async function timed(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out waiting for scoped alert event")), 2000); })]); }
  finally { clearTimeout(timer); }
}

before(async () => {
  ({ server } = await start(port, 0, { auth }));
  alice = await login("google-alice", "alice@example.com", "Alice");
  bob = await login("google-bob", "bob@example.com", "Bob");
  owner = await login("google-owner", ownerEmail, "Owner");
});
after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server ? server.close(resolve) : resolve());
  fs.rmSync(directory, { recursive: true, force: true });
  delete globalThis.__qtMultiUserScriptExecuted;
});

test("anonymous users cannot read private APIs or custom scripts", async () => {
  for (const route of ["/api/state", "/api/layouts", "/api/custom", "/custom/any.js", "/api/files", "/api/imports", "/api/alerts", "/api/events", "/api/admin/users"]) {
    const response = await request(route);
    assert.equal(response.status, 401, route);
  }
  assert.equal((await request("/")).status, 200);
  const session = await json("/api/auth/session");
  assert.equal(session.authenticated, false);
});

test("an uninvited Google account receives an actionable error and no session", async () => {
  const callback = await completeGoogleSignIn("google-visitor", "visitor@example.com", "Visitor");
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/?auth_error=not_invited");
  assert.doesNotMatch(callback.headers.get("set-cookie") || "", /qt_session=/);
  const expired = await request("/api/auth/callback?error_description=private-provider-details");
  assert.equal(expired.headers.get("location"), "/?auth_error=expired");
  assert.equal(await expired.text(), "");
});

test("an HTTPS deployment omits internal diagnostics from public health", async (t) => {
  const hostedAuth = createAuth({ dataDir: directory, now: () => now, env: { QT_APP_ORIGIN: "https://terminal.example.com" } });
  const { server: hosted, port: hostedPort } = await start(0, 0, { auth: hostedAuth });
  t.after(() => { hosted.closeAllConnections(); return new Promise((resolve) => hosted.close(resolve)); });
  const endpoint = `http://localhost:${hostedPort}/api/health`;
  const response = await fetch(endpoint);
  assert.equal(response.status, 200);
  const publicHealth = await response.json();
  assert.deepEqual(Object.keys(publicHealth).sort(), ["app", "ok", "version"]);
  const privateHealth = await (await fetch(endpoint, { headers: { Cookie: owner.cookie } })).json();
  assert.deepEqual(Object.keys(privateHealth).sort(), ["app", "ok", "providers", "version"]);
  for (const provider of Object.values(privateHealth.providers)) assert.deepEqual(Object.keys(provider), ["ok"]);
});

test("only the configured installation owner inherits the old workspace", async () => {
  const a = await json("/api/state", alice), b = await json("/api/state", bob), own = await json("/api/state", owner);
  assert.equal(a.legacySecret, undefined);
  assert.equal(b.legacySecret, undefined);
  assert.deepEqual(a.watchlists, legacy.watchlists);
  assert.deepEqual(b.watchlists, legacy.watchlists);
  assert.equal(a.favoriteSymbols, undefined);
  assert.equal(b.favoriteSymbols, undefined);
  assert.equal(a.paper, undefined);
  assert.equal(b.paper, undefined);
  assert.match(a.defaultWatchlistsVersion, /^[a-f0-9]{64}$/);
  assert.equal(b.defaultWatchlistsVersion, a.defaultWatchlistsVersion);
  assert.deepEqual(own, { ...legacy, symbolNames: {}, defaultWatchlistsVersion: a.defaultWatchlistsVersion, watchlistsRevision: a.watchlistsRevision, activeWatchlist: "Owner's legacy list" });
  assert.equal(owner.profile.role, "admin");
  assert.equal(alice.profile.role, "user");
  for (const [user, imported] of [[alice, false], [bob, false], [owner, true]]) {
    const account = JSON.parse(fs.readFileSync(path.join(directory, "users", user.profile.id, "account.json"), "utf8"));
    assert.equal(account.importedLegacyWorkspace, imported);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "state.json"), "utf8")), legacy);
});

test("watchlists, favorites and concurrent state reads/writes remain private", async () => {
  const seededAlice = await json("/api/state", alice), seededBob = await json("/api/state", bob);
  for (let round = 0; round < 8; round++) {
    await Promise.all([
      json("/api/state", alice, "PUT", { watchlists: { ...legacy.watchlists, Alice: [`US:A${round}`] }, watchlistsRevision: seededAlice.watchlistsRevision, favoriteSymbols: ["US:AAPL"], customOwner: "alice", round }),
      json("/api/state", bob, "PUT", { watchlists: { ...legacy.watchlists, Bob: [`US:B${round}`] }, watchlistsRevision: seededBob.watchlistsRevision, favoriteSymbols: ["US:MSFT"], customOwner: "bob", round }),
    ]);
    const [a, b] = await Promise.all([json("/api/state", alice), json("/api/state", bob)]);
    assert.equal(a.customOwner, "alice");
    assert.equal(b.customOwner, "bob");
    assert.equal(a.round, round);
    assert.equal(b.round, round);
    assert.deepEqual(a.watchlists, { ...legacy.watchlists, Alice: [`US:A${round}`] });
    assert.deepEqual(b.watchlists, { ...legacy.watchlists, Bob: [`US:B${round}`] });
    assert.deepEqual(a.favoriteSymbols, ["US:AAPL"]);
    assert.deepEqual(b.favoriteSymbols, ["US:MSFT"]);
  }
  assert.equal((await json("/api/state", owner)).legacySecret, legacy.legacySecret);
});

test("a stale browser save preserves default stocks while retaining its personal additions and favorites", async () => {
  const before = await json("/api/state", alice), bobBefore = await json("/api/state", bob), ownerBefore = await json("/api/state", owner);
  const response = await json("/api/state", alice, "PUT", {
    watchlists: { "Owner's legacy list": ["US:MSFT"], "Alice private addition": ["US:NVDA"] },
    symbolNames: { "US:MSFT": "Microsoft", "US:NVDA": "My NVIDIA" },
    favoriteSymbols: ["US:NVDA"], watchlistsRevision: "stale-browser-catalog", defaultWatchlistsVersion: "client-cannot-replace-this-marker",
  });
  assert.equal(response.watchlistsStale, true);
  const after = await json("/api/state", alice);
  assert.deepEqual(after.watchlists["Owner's legacy list"], ["US:AAPL", "US:MSFT"]);
  assert.deepEqual(after.watchlists["Alice private addition"], ["US:NVDA"]);
  assert.deepEqual(after.watchlists.Alice, before.watchlists.Alice);
  assert.deepEqual(after.favoriteSymbols, ["US:NVDA"]);
  assert.equal(after.symbolNames["US:NVDA"], "My NVIDIA");
  assert.equal(after.defaultWatchlistsVersion, before.defaultWatchlistsVersion);
  assert.equal(after.watchlistsRevision, before.watchlistsRevision);
  assert.deepEqual(await json("/api/state", bob), bobBefore);
  assert.deepEqual(await json("/api/state", owner), ownerBefore);
});

test("saved layout IDs confer no access across accounts", async () => {
  const a = await json("/api/layouts", alice, "POST", { name: "My same layout name", snapshot: snapshot("US:AAPL") });
  const b = await json("/api/layouts", bob, "POST", { name: "My same layout name", snapshot: snapshot("US:MSFT") });
  assert.notEqual(a.id, b.id);
  assert.deepEqual((await json("/api/layouts", alice)).map((x) => x.id), [a.id]);
  assert.deepEqual((await json("/api/layouts", bob)).map((x) => x.id), [b.id]);
  for (const [method, body] of [["GET", undefined], ["PUT", { name: "stolen" }], ["DELETE", undefined]]) {
    assert.equal((await request(`/api/layouts/${a.id}`, bob, method, body)).status, 404);
  }
  assert.equal((await json(`/api/layouts/${a.id}`, alice)).snapshot.panes[0].symbol, "US:AAPL");
});

test("same-named custom scripts are private and never execute on the server; invalid syntax preserves the saved copy", async () => {
  const code = (label) => `globalThis.__qtMultiUserScriptExecuted = true; export default { name: '${label}', calc(bars) { return { value: bars.map(b => b.close) }; } };`;
  const a = await json("/api/custom", alice, "POST", { name: "Private script", code: code("ALICE_PRIVATE") });
  const b = await json("/api/custom", bob, "POST", { name: "Private script", code: code("BOB_PRIVATE") });
  assert.equal(a.file, b.file);
  assert.equal(globalThis.__qtMultiUserScriptExecuted, undefined);
  const aSource = await (await request(`/custom/${a.file}`, alice)).text();
  const bSource = await (await request(`/custom/${a.file}?userId=${alice.profile.id}`, bob)).text();
  assert.match(aSource, /ALICE_PRIVATE/);
  assert.match(bSource, /BOB_PRIVATE/);
  assert.doesNotMatch(bSource, /ALICE_PRIVATE/);
  const bad = await request("/api/custom", alice, "POST", { name: "Private script", code: "export default { broken syntax !!!" });
  assert.equal(bad.status, 400);
  assert.equal(await (await request(`/custom/${a.file}`, alice)).text(), aSource);
  assert.ok([400, 404].includes((await request(`/custom/${alice.profile.id}/${a.file}`, bob)).status));
  await json(`/api/custom/${b.file}`, bob, "DELETE");
  assert.equal((await request(`/custom/${a.file}`, bob)).status, 404);
  assert.equal((await request(`/custom/${a.file}`, alice)).status, 200);
  assert.equal(globalThis.__qtMultiUserScriptExecuted, undefined);
});

test("same-named CSV imports and their parsed/resampled caches are isolated", async () => {
  await Promise.all([json("/api/import/bars?name=shared.csv", alice, "POST", csv(100)), json("/api/import/bars?name=shared.csv", bob, "POST", csv(900))]);
  const route = "/api/candles?symbol=CSV:SHARED&tf=5m&limit=100";
  for (let round = 0; round < 4; round++) {
    const [a, b] = await Promise.all([json(route, alice), json(route, bob)]);
    assert.equal(a.candles[0].open, 100);
    assert.equal(b.candles[0].open, 900);
  }
  await json("/api/import/bars?name=only-alice.csv", alice, "POST", csv(300));
  assert.equal((await json("/api/imports", bob)).some((entry) => entry.symbol === "CSV:ONLY_ALICE"), false);
  assert.equal((await request("/api/candles?symbol=CSV:ONLY_ALICE&tf=1m", bob)).status, 404);
  assert.equal((await json("/api/imports", owner)).length, 0);
});

test("administrators share immutable indicator snapshots which only the recipient can review and accept", async () => {
  const source = "globalThis.__qtMultiUserScriptExecuted = true; export default { name: 'Shared RSI', calc() { return {}; } };";
  const original = await json("/api/custom", alice, "POST", { name: "Share snapshot", code: source });
  const adminScript = await json("/api/custom", owner, "POST", { name: "Admin sample", code: source });
  const listing = await json(`/api/admin/indicators?ownerId=${alice.profile.id}`, owner);
  assert(listing.indicators.some((entry) => entry.file === original.file));
  assert(!JSON.stringify(listing).includes(source));
  const { share } = await json("/api/admin/indicator-shares", owner, "POST", { ownerId: alice.profile.id, recipientId: bob.profile.id, file: original.file });
  assert.equal(share.owner.email, alice.profile.email);
  assert.equal(share.sharedBy.id, owner.profile.id);
  assert.equal(share.recipient.id, bob.profile.id);
  assert.equal(share.code, undefined);
  assert.equal((await json("/api/admin/indicator-shares", owner)).shares.find((entry) => entry.id === share.id).code, undefined);
  assert.equal((await json("/api/indicator-shares", bob)).shares.find((entry) => entry.id === share.id).code, undefined);
  assert.equal((await json("/api/custom", bob)).some((entry) => entry.file === original.file), false);
  for (const user of [alice, owner]) {
    assert.equal((await request(`/api/indicator-shares/${share.id}`, user)).status, 404);
    assert.equal((await request(`/api/indicator-shares/${share.id}/accept`, user, "POST", { name: "Stolen" })).status, 404);
    assert.equal((await request(`/api/indicator-shares/${share.id}`, user, "DELETE")).status, 404);
  }
  await json("/api/custom", alice, "POST", { name: "Share snapshot", code: source.replace("Shared RSI", "Updated RSI") });
  const received = await json(`/api/indicator-shares/${share.id}`, bob);
  assert.equal(received.share.code, source);
  assert.equal(globalThis.__qtMultiUserScriptExecuted, undefined);
  const existing = await json("/api/custom", bob, "POST", { name: "My copy", code: "export default { name: 'Keep my work', calc() { return {}; } };" });
  assert.equal((await request(`/api/indicator-shares/${share.id}/accept`, bob, "POST", { name: "My copy" })).status, 409);
  assert.match(await (await request(`/custom/${existing.file}`, bob)).text(), /Keep my work/);
  assert.equal((await json(`/api/indicator-shares/${share.id}`, bob)).share.code, source);
  const imported = await json(`/api/indicator-shares/${share.id}/accept`, bob, "POST", { name: "Imported RSI" });
  assert.equal(await (await request(`/custom/${imported.file}`, bob)).text(), source);
  assert.equal((await request(`/custom/${imported.file}`, alice)).status, 404);
  assert.equal((await request(`/api/indicator-shares/${share.id}`, bob)).status, 404);
  assert.equal(globalThis.__qtMultiUserScriptExecuted, undefined);
  await json(`/api/custom/${original.file}`, alice, "DELETE");
  assert.equal(await (await request(`/custom/${imported.file}`, bob)).text(), source);

  assert((await json(`/api/admin/indicators?ownerId=${owner.profile.id}`, owner)).indicators.some((entry) => entry.file === adminScript.file));
  const adminInput = { ownerId: owner.profile.id, recipientId: alice.profile.id, file: adminScript.file };
  const adminShare = await json("/api/admin/indicator-shares", owner, "POST", adminInput);
  assert.equal((await json(`/api/indicator-shares/${adminShare.share.id}`, alice)).share.owner.id, owner.profile.id);
  const adminCopy = await json(`/api/indicator-shares/${adminShare.share.id}/accept`, alice, "POST", { name: "RSI from administrator" });
  assert.equal(await (await request(`/custom/${adminCopy.file}`, alice)).text(), source);
  assert.equal(await (await request(`/custom/${adminScript.file}`, owner)).text(), source);
  assert.equal(globalThis.__qtMultiUserScriptExecuted, undefined);
  const withdrawn = await json("/api/admin/indicator-shares", owner, "POST", adminInput);
  await json(`/api/admin/indicator-shares/${alice.profile.id}/${withdrawn.share.id}`, owner, "DELETE");
  assert.equal((await request(`/api/indicator-shares/${withdrawn.share.id}/accept`, alice, "POST", { name: "Withdrawn copy" })).status, 404);
  assert.equal((await request(`/custom/${adminCopy.file}`, alice)).status, 200);
  assert.equal((await request(`/custom/${imported.file}`, bob)).status, 200);
});

test("indicator sharing enforces administrator, account, origin and request validation", async () => {
  const saved = await json("/api/custom", owner, "POST", { name: "Share permission test", code: "export default { name: 'Sample', calc() { return {}; } };" });
  const body = { ownerId: owner.profile.id, recipientId: bob.profile.id, file: saved.file };
  for (const [route, method, value] of [
    [`/api/admin/indicators?ownerId=${owner.profile.id}`, "GET"],
    ["/api/admin/indicator-shares", "GET"],
    ["/api/admin/indicator-shares", "POST", body],
    [`/api/admin/indicator-shares/${bob.profile.id}/00000000-0000-0000-0000-000000000000`, "DELETE"],
  ]) assert.equal((await request(route, alice, method, value)).status, 403, route);
  assert.equal((await request("/api/admin/indicator-shares", null, "POST", body)).status, 401);
  assert.equal((await request("/api/indicator-shares")).status, 401);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", body, { "x-qt": "" })).status, 403);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", body, { Origin: "https://attacker.example" })).status, 403);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", body, { "x-qt-user": alice.profile.id })).status, 401);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", { ...body, recipientId: "not-registered" })).status, 404);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", { ...body, recipientId: owner.profile.id })).status, 400);
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", { ...body, file: "../auth.json" })).status, 400);
  assert.equal((await request(`/api/admin/indicators?ownerId=${owner.profile.id}`, owner, "POST", {})).status, 405);
  const { share } = await json("/api/admin/indicator-shares", owner, "POST", body);
  assert.equal((await request(`/api/indicator-shares/${share.id}/accept`, bob, "POST", { name: "Wrong account" }, { "x-qt-user": alice.profile.id })).status, 401);
  assert.equal((await request(`/api/indicator-shares/${share.id}/accept`, bob, "POST", { name: "No header" }, { "x-qt": "" })).status, 403);
  await json(`/api/indicator-shares/${share.id}`, bob, "DELETE");
  assert.equal((await request(`/api/indicator-shares/${share.id}`, bob)).status, 404);
  await json(`/api/admin/users/${bob.profile.id}`, owner, "PATCH", { disabled: true });
  assert.equal((await request("/api/admin/indicator-shares", owner, "POST", body)).status, 400);
  await json(`/api/admin/users/${bob.profile.id}`, owner, "PATCH", { disabled: false });
  bob = await login("google-bob", "bob@example.com", "Bob");
});

test("alert lists, histories and live SSE deliveries stay with their account", async () => {
  const condition = { symbol: "BINANCE:BTCUSDT", tf: "1D", left: "close", op: ">", right: 1, trigger: "once" };
  const a = await json("/api/alerts", alice, "POST", { ...condition, message: "Alice private signal" });
  const b = await json("/api/alerts", bob, "POST", { ...condition, message: "Bob private signal" });
  assert.deepEqual((await json("/api/alerts", alice)).map((x) => x.id), [a.id]);
  assert.deepEqual((await json("/api/alerts", bob)).map((x) => x.id), [b.id]);
  assert.equal((await request(`/api/alerts/${a.id}`, bob, "PATCH", { message: "stolen" })).status, 404);
  const controllers = [new AbortController(), new AbortController()];
  const streams = await Promise.all([alice, bob].map((user, i) => fetch(`${base}/api/events`, { headers: { Cookie: user.cookie }, signal: controllers[i].signal })));
  const readers = streams.map((response) => response.body.getReader());
  try {
    for (const reader of readers) assert.match(new TextDecoder().decode((await timed(reader.read())).value), /retry: 3000/);
    const readA = readers[0].read(), readB = readers[1].read();
    await json("/api/alerts/check", alice, "POST");
    const eventA = new TextDecoder().decode((await timed(readA)).value);
    assert.match(eventA, new RegExp(a.id));
    assert.doesNotMatch(eventA, new RegExp(b.id));
    await json("/api/alerts/check", bob, "POST");
    const eventB = new TextDecoder().decode((await timed(readB)).value);
    assert.match(eventB, new RegExp(b.id));
    assert.doesNotMatch(eventB, new RegExp(a.id));
    assert.deepEqual((await json("/api/alerts/log", alice)).map((x) => x.alertId), [a.id]);
    assert.deepEqual((await json("/api/alerts/log", bob)).map((x) => x.alertId), [b.id]);
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(readers.map((reader) => reader.cancel()));
  }
});

test("session cookies cannot bypass configured host or exact request origin", async () => {
  // Node's fetch replaces a supplied Host header; the HTTP client sends this alias as written.
  const aliasStatus = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: "/api/state", headers: { Host: `127.0.0.1:${port}`, Cookie: alice.cookie } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
  });
  assert.equal(aliasStatus, 403);
  assert.equal((await request("/api/state", alice, "PUT", { attempted: true }, { Origin: `https://localhost:${port}` })).status, 403);
  assert.equal((await request("/api/state", alice, "PUT", { attempted: true }, { Origin: "https://attacker.example" })).status, 403);
  assert.equal((await request("/api/state", alice, "PUT", { attempted: true }, { "x-qt": "" })).status, 403);
  assert.equal((await json("/api/state", alice)).attempted, undefined);
});

test("regular accounts cannot access system controls or administration", async () => {
  for (const [route, method, body] of [["/api/ptq/status", "GET"], ["/api/ptq/overview", "GET"], ["/api/shutdown", "POST"], ["/api/webhook-test", "POST", { url: "http://localhost" }]]) {
    assert.equal((await request(route, alice, method, body)).status, 403, route);
  }
  assert.equal((await request("/api/admin/users", alice)).status, 403);
  assert.equal((await request("/api/alerts", alice, "POST", { symbol: "BTCUSDT", tf: "1D", left: "close", op: ">", right: 1, webhook: "http://localhost" })).status, 403);
});

test("a stale tab cannot write, read or log out a different account after the shared cookie changes", async () => {
  const staleAlice = { "x-qt-user": alice.profile.id };
  assert.equal((await request("/api/state", bob, "PUT", { staleTabWrite: true }, staleAlice)).status, 401);
  assert.equal((await request("/api/state", bob, "GET", undefined, staleAlice)).status, 401);
  assert.equal((await request("/api/state", { cookie: bob.cookie }, "PUT", { staleTabWrite: true })).status, 401);
  assert.equal((await request(`/custom/private-script.js?account=${alice.profile.id}`, bob)).status, 401);
  assert.equal((await request(`/api/events?account=${alice.profile.id}`, bob)).status, 401);
  assert.equal((await request("/api/auth/logout", bob, "POST", undefined, staleAlice)).status, 401);
  assert.equal((await request(`/api/admin/users/${bob.profile.id}/revoke-sessions`, owner, "POST", undefined, staleAlice)).status, 401);
  assert.equal((await request(`/api/admin/users/${bob.profile.id}`, bob, "PATCH", { disabled: true }, { "x-qt-user": owner.profile.id })).status, 401);
  assert.equal((await json("/api/auth/session", bob)).authenticated, true);
  assert.equal((await json("/api/state", bob)).staleTabWrite, undefined);
});

test("administrator can revoke and disable accounts while preserving their private data", async () => {
  const listed = await json("/api/admin/users", owner);
  assert.equal(listed.users.length, 3);
  assert.equal(listed.users.find((x) => x.id === alice.profile.id).activeSessionCount, 1);
  await json(`/api/admin/users/${alice.profile.id}/revoke-sessions`, owner, "POST");
  assert.equal((await request("/api/state", alice)).status, 401);
  alice = await login("google-alice", "alice@example.com", "Alice");
  assert.equal((await json("/api/state", alice)).customOwner, "alice");
  await json(`/api/admin/users/${bob.profile.id}`, owner, "PATCH", { disabled: true });
  assert.equal((await request("/api/state", bob)).status, 401);
  assert.equal((await request("/api/admin/users", bob)).status, 401);
  await json(`/api/admin/users/${bob.profile.id}`, owner, "PATCH", { disabled: false });
  bob = await login("google-bob", "bob@example.com", "Bob");
  assert.equal((await json("/api/state", bob)).customOwner, "bob");
  assert.equal((await request(`/api/admin/users/${owner.profile.id}`, owner, "PATCH", { disabled: true })).status, 400);
});
