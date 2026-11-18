// Google sign-in and opaque local sessions. Google access/refresh tokens are never saved.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const FLOW_MS = 10 * 60 * 1000;
const SESSION_COOKIE = "qt_session";
const FLOW_COOKIE = "qt_oauth";
const error = (status, message) => Object.assign(new Error(message), { status });
const oauthFailure = (status, message, reason) => Object.assign(error(status, message), { authReason: reason });
const hash = (text) => createHash("sha256").update(text).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const equal = (a, b) => typeof a === "string" && typeof b === "string" && timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function cookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) {
      const name = part.slice(0, index).trim();
      // Duplicate cookies can indicate shadowing by a different path; fail closed.
      result[name] = Object.hasOwn(result, name) ? "" : part.slice(index + 1).trim();
    }
  }
  return result;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...headers });
  res.end(body === null ? "" : JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) throw error(413, "Request too large");
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw error(400, "The request body isn't valid JSON"); }
  if (!record(body)) throw error(400, "The request body must be a JSON object");
  return body;
}

function appOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("QT_APP_ORIGIN must be an absolute HTTP(S) origin"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && loopback)))
    throw new Error("QT_APP_ORIGIN must use HTTPS, or HTTP on localhost, with no path or credentials");
  return url;
}

export function createAuth(options = {}) {
  const env = options.env || process.env;
  const mode = env.QT_AUTH_MODE || "google";
  if (!["google", "local"].includes(mode)) throw new Error("QT_AUTH_MODE must be google or local");
  const isLocal = mode === "local";
  const originURL = appOrigin(env.QT_APP_ORIGIN || "http://localhost:3777");
  const origin = originURL.origin;
  const redirectUri = `${origin}/api/auth/callback`;
  const clientId = (env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (env.GOOGLE_CLIENT_SECRET || "").trim();
  const configured = isLocal || !!(clientId && clientSecret);
  const emailSet = (value = "") => new Set(value.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
  const adminEmails = emailSet(env.QT_ADMIN_EMAILS);
  const allowedEmails = emailSet(env.QT_ALLOWED_EMAILS);
  const admitted = (email) => !allowedEmails.size || allowedEmails.has(email.toLowerCase());
  const enabled = (user) => !user.disabled && admitted(user.email);
  const dataDir = options.dataDir || env.QT_DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  const dbFile = path.join(dataDir, "auth.json");
  const now = options.now || Date.now;
  const fetchGoogle = options.fetch || globalThis.fetch;
  let db = { version: 1, users: [], sessions: [] };
  try {
    db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
    if (!record(db) || db.version !== 1 || !Array.isArray(db.users) || !Array.isArray(db.sessions) ||
        db.users.some((u) => !record(u) || typeof u.id !== "string" || !u.id || typeof u.sub !== "string" || !u.sub || typeof u.email !== "string" || typeof u.disabled !== "boolean") ||
        new Set(db.users.map((u) => u.id)).size !== db.users.length || new Set(db.users.map((u) => u.sub)).size !== db.users.length ||
        db.sessions.some((s) => !record(s) || typeof s.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(s.tokenHash) || !db.users.some((u) => u.id === s.userId) || !Number.isFinite(s.expiresAt) || !Number.isFinite(s.createdAt))) throw new Error("Invalid auth database");
  } catch (e) {
    if (e.code !== "ENOENT") throw new Error("Could not read auth.json; restore its backup before starting", { cause: e });
  }
  const flows = new Map();
  let keys = [], keysUntil = 0, keysRequest = null;
  const role = (user) => adminEmails.has(user.email.toLowerCase()) ? "admin" : "user";
  const publicUser = (user) => ({ id: user.id, email: user.email, name: user.name, picture: user.picture, role: role(user), disabled: !!user.disabled, createdAt: user.createdAt, lastLoginAt: user.lastLoginAt });
  const localUser = { id: "local", email: "", name: "Local user", picture: "", role: "admin", disabled: false, createdAt: null, lastLoginAt: null };
  const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${originURL.protocol === "https:" ? "; Secure" : ""}`;
  const validSession = (session) => Number.isFinite(session.expiresAt) && session.expiresAt > now();

  function persist() {
    db.sessions = db.sessions.filter(validSession);
    for (const user of db.users) user.role = role(user);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${dbFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, dbFile);
  }

  function sessionUser(req) {
    const raw = cookies(req)[SESSION_COOKIE];
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    const session = db.sessions.find((s) => s.tokenHash === hash(raw) && validSession(s));
    return session ? db.users.find((u) => u.id === session.userId) || null : null;
  }

  function currentUser(req) {
    if (isLocal) return { ...localUser };
    const user = sessionUser(req);
    return user && enabled(user) ? publicUser(user) : null;
  }

  function requireUser(req) {
    const user = currentUser(req);
    if (user) return user;
    if (sessionUser(req)?.disabled) throw error(403, "This account is disabled");
    throw error(401, "Sign in with Google to continue");
  }

  function requireAdmin(req) {
    const user = requireUser(req);
    if (user.role !== "admin") throw error(403, "Administrator access required");
    return user;
  }

  function checkOrigin(req, writing = false) {
    if (isLocal) return;
    if ((req.headers.host || "").toLowerCase() !== originURL.host.toLowerCase()) throw error(403, `Open the app at ${origin}`);
    if (req.headers.origin && req.headers.origin !== origin) throw error(403, "Request origin is not allowed");
    if (writing && req.headers["x-qt"] !== "1") throw error(403, "The application request header is required");
  }

  async function getKeys(force = false) {
    if (!force && now() < keysUntil) return keys;
    if (!keysRequest) {
      keysRequest = (async () => {
        let response;
        try { response = await fetchGoogle(GOOGLE_KEYS, { signal: AbortSignal.timeout(10000), redirect: "error" }); }
        catch { throw error(502, "Google sign-in keys are unavailable. Please try again"); }
        if (!response.ok) throw error(502, "Google sign-in keys are unavailable. Please try again");
        let result;
        try { result = await response.json(); } catch { throw error(502, "Google returned invalid sign-in keys"); }
        if (!record(result) || !Array.isArray(result.keys)) throw error(502, "Google returned invalid sign-in keys");
        keys = result.keys.filter((key) => key.kty === "RSA" && key.alg === "RS256" && (!key.use || key.use === "sig"));
        const maxAge = Number(/(?:^|[,\s])max-age=(\d+)/i.exec(response.headers.get("cache-control") || "")?.[1] || 300);
        keysUntil = now() + Math.max(0, Math.min(maxAge, 86400)) * 1000;
        return keys;
      })().finally(() => { keysRequest = null; });
    }
    return keysRequest;
  }

  async function verifyIdToken(jwt, nonce, flowCreatedAt) {
    const invalid = () => error(401, "Google returned an invalid sign-in token. Please sign in again");
    if (typeof jwt !== "string" || jwt.length > 20000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) throw invalid();
    const [encodedHeader, encodedClaims, signature] = jwt.split(".");
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8"));
    } catch { throw invalid(); }
    if (!record(header) || !record(claims) || header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length > 256 || header.crit) throw invalid();
    let key = (await getKeys()).find((item) => item.kid === header.kid);
    if (!key) key = (await getKeys(true)).find((item) => item.kid === header.kid);
    if (!key) throw invalid();
    try {
      if (!verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), createPublicKey({ key, format: "jwk" }), Buffer.from(signature, "base64url"))) throw invalid();
    } catch { throw invalid(); }
    const seconds = now() / 1000;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!["https://accounts.google.com", "accounts.google.com"].includes(claims.iss) ||
        !audience.includes(clientId) || (audience.length > 1 && claims.azp !== clientId) ||
        (claims.azp !== undefined && claims.azp !== clientId) ||
        !Number.isInteger(claims.exp) || !Number.isInteger(claims.iat) || claims.exp <= seconds ||
        claims.exp <= claims.iat || claims.iat > seconds + 60 || claims.iat < flowCreatedAt / 1000 - 60 ||
        !equal(claims.nonce, nonce) || claims.email_verified !== true ||
        typeof claims.sub !== "string" || !/^[\x21-\x7E]{1,255}$/.test(claims.sub) ||
        typeof claims.email !== "string" || claims.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email)) throw invalid();
    return claims;
  }

  function revokeSessions(userId) {
    const count = db.sessions.filter((session) => session.userId === userId && validSession(session)).length;
    db.sessions = db.sessions.filter((session) => session.userId !== userId);
    persist();
    return count;
  }

  async function handle(req, res, pathname, query = new URLSearchParams()) {
    if (!pathname.startsWith("/api/auth/") && !pathname.startsWith("/api/admin/users")) return false;
    checkOrigin(req, !["GET", "HEAD"].includes(req.method));
    const method = (expected) => { if (req.method !== expected) throw error(405, "Method not allowed"); };
    if (pathname === "/api/auth/session") {
      method("GET");
      const user = currentUser(req);
      send(res, 200, { authenticated: !!user, user, configured, mode, loginUrl: "/api/auth/google", setupRequired: !configured });
    } else if (pathname === "/api/auth/google") {
      method("GET");
      if (isLocal) { send(res, 302, null, { Location: "/" }); return true; }
      if (!configured) throw error(503, "Google sign-in needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. See docs/authentication.md");
      for (const [id, flow] of flows) if (flow.expiresAt <= now()) flows.delete(id);
      if (flows.size >= 1024) throw error(429, "Too many sign-in attempts. Please try again shortly");
      const state = token(), browserToken = token(), verifier = token(), nonce = token();
      flows.set(hash(state), { browserHash: hash(browserToken), verifier, nonce, createdAt: now(), expiresAt: now() + FLOW_MS });
      const url = new URL(GOOGLE_AUTH);
      url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile", state, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", prompt: "select_account" }).toString();
      send(res, 302, null, { Location: url.href, "Set-Cookie": cookie(FLOW_COOKIE, browserToken, FLOW_MS / 1000) });
    } else if (pathname === "/api/auth/callback") {
      method("GET");
      if (!configured || isLocal) throw error(400, "Google sign-in is not configured");
      const state = query.get("state") || "", rawCookie = cookies(req)[FLOW_COOKIE] || "";
      const flow = state.length <= 128 ? flows.get(hash(state)) : null;
      res.setHeader("Set-Cookie", cookie(FLOW_COOKIE, "", 0));
      if (!flow || flow.expiresAt <= now() || !equal(flow.browserHash, hash(rawCookie))) throw oauthFailure(400, "Sign-in expired or could not be verified. Please sign in again", "expired");
      flows.delete(hash(state)); // A callback can be used only once, even if the token exchange fails.
      if (query.get("error") === "access_denied") throw oauthFailure(400, "Google sign-in was cancelled. Please try again", "cancelled");
      if (query.has("error")) throw oauthFailure(400, "Google could not complete sign-in. Please try again", "provider");
      const code = query.get("code");
      if (!code || code.length > 4096) throw error(400, "Google did not return a sign-in code");
      let response;
      try {
        response = await fetchGoogle(GOOGLE_TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: flow.verifier }), signal: AbortSignal.timeout(10000), redirect: "error" });
      } catch { throw oauthFailure(502, "Could not reach Google sign-in. Please try again", "provider"); }
      if (!response.ok) throw oauthFailure(401, "Google could not complete sign-in. Please try again", "provider");
      let result;
      try { result = await response.json(); } catch { throw error(502, "Google returned an invalid sign-in response"); }
      if (!record(result)) throw error(502, "Google returned an invalid sign-in response");
      const claims = await verifyIdToken(result.id_token, flow.nonce, flow.createdAt);
      if (!admitted(claims.email)) throw oauthFailure(403, "This account is not invited to this installation", "not_invited");
      let user = db.users.find((u) => u.sub === claims.sub);
      if (user?.disabled) throw oauthFailure(403, "This account is disabled", "disabled");
      const date = new Date(now()).toISOString();
      if (!user) { user = { id: randomUUID(), sub: claims.sub, createdAt: date, disabled: false }; db.users.push(user); }
      let picture = "";
      try { if (typeof claims.picture === "string" && claims.picture.length <= 2048 && new URL(claims.picture).protocol === "https:") picture = claims.picture; } catch { /* Profile pictures are optional. */ }
      Object.assign(user, { email: claims.email.toLowerCase(), name: typeof claims.name === "string" ? claims.name.slice(0, 200) : claims.email, picture, lastLoginAt: date });
      const rawSession = token();
      const previous = cookies(req)[SESSION_COOKIE];
      if (previous) db.sessions = db.sessions.filter((s) => s.tokenHash !== hash(previous));
      db.sessions.push({ tokenHash: hash(rawSession), userId: user.id, createdAt: now(), expiresAt: now() + SESSION_MS });
      persist();
      send(res, 302, null, { Location: "/", "Set-Cookie": [cookie(FLOW_COOKIE, "", 0), cookie(SESSION_COOKIE, rawSession, SESSION_MS / 1000)] });
    } else if (pathname === "/api/auth/logout") {
      method("POST");
      const raw = cookies(req)[SESSION_COOKIE];
      if (raw) { db.sessions = db.sessions.filter((s) => s.tokenHash !== hash(raw)); persist(); }
      send(res, 200, { ok: true }, { "Set-Cookie": cookie(SESSION_COOKIE, "", 0) });
    } else if (pathname === "/api/admin/users") {
      method("GET");
      requireAdmin(req);
      const users = db.users.map((user) => ({ ...publicUser(user), activeSessionCount: enabled(user) ? db.sessions.filter((s) => s.userId === user.id && validSession(s)).length : 0 }));
      send(res, 200, { users, summary: { totalUsers: users.length, activeUsers: users.filter((u) => !u.disabled).length, disabledUsers: users.filter((u) => u.disabled).length, activeSessions: users.reduce((count, user) => count + user.activeSessionCount, 0) } });
    } else {
      const match = /^\/api\/admin\/users\/([^/]+)(\/revoke-sessions)?$/.exec(pathname);
      if (!match) throw error(404, "Not found");
      const admin = requireAdmin(req);
      const user = db.users.find((u) => u.id === match[1]);
      if (!user) throw error(404, "User not found");
      if (match[2]) {
        method("POST");
        send(res, 200, { ok: true, revokedSessions: revokeSessions(user.id) });
      } else {
        method("PATCH");
        const body = await readBody(req);
        if (typeof body.disabled !== "boolean" || Object.keys(body).some((key) => key !== "disabled")) throw error(400, "Send only { disabled: true or false }");
        if (user.id === admin.id && body.disabled) throw error(400, "You cannot disable your own administrator account");
        user.disabled = body.disabled;
        if (user.disabled) revokeSessions(user.id); else persist();
        send(res, 200, { user: publicUser(user) });
      }
    }
    return true;
  }

  const activeUserIds = () => isLocal ? ["local"] : db.users.filter(enabled).map((user) => user.id);
  const registeredUsers = () => db.users.map(publicUser);
  return { isLocal, configured, mode, origin, currentUser, requireUser, requireAdmin, handle, revokeSessions, activeUserIds, registeredUsers };
}
