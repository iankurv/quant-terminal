#!/usr/bin/env node
// Quant Terminal server. Node 18+ and nothing else: no npm install, no build step.
//   node server.js            start on http://localhost:3777 (or the next free port)
//   node server.js --open     start and open your browser
//   PORT=4000 node server.js  pick a port

import "./lib/config.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as data from "./lib/providers.js";
import * as feeds from "./lib/feeds.js";
import * as imports from "./lib/imports.js";
import * as alerts from "./lib/alerts.js";
import * as store from "./lib/store.js";
import * as ptq from "./lib/ptq.js";
import * as info from "./lib/market-info.js";
import { registerIndicator, INDICATORS } from "./public/lib/indicators.js";
import { conditionFn, backtest, magnifierTf } from "./public/lib/backtest.js";
import { quantChecks } from "./public/lib/quant.js";
import { parseTf } from "./public/lib/series.js";
import { validateLayout } from "./public/lib/chart-layouts.js";
import { relaunchForProxy, proxyNote } from "./lib/proxy.js";
import { createAuth } from "./lib/auth.js";
import { createUserCustomStore } from "./lib/user-custom.js";
import { createIndicatorShareStore } from "./lib/indicator-shares.js";
import { initializeUserStorage } from "./lib/user-storage.js";
import { ensureDefaultWatchlists, mergeWatchlists } from "./lib/default-watchlists.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");
const CUSTOM = path.join(ROOT, "custom");
const VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
).version;
const HOST = process.env.HOST || "127.0.0.1";
const START_PORT = Number(process.env.PORT) || 3777;
const AUTH = createAuth();
const userCustom = createUserCustomStore();
const indicatorShares = createIndicatorShareStore({ customStore: userCustom });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

// ---------- helpers ----------
const httpError = (status, message) => Object.assign(new Error(message), { status });

function send(res, status, body, headers = {}) {
  const isStr = typeof body === "string" || Buffer.isBuffer(body);
  res.writeHead(status, {
    "Content-Type": isStr ? "text/plain; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

async function readBody(req, limit = 2e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit)
      throw Object.assign(new Error("Request too large"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw httpError(400, "The request body isn't valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw httpError(400, "The request body must be a JSON object");
  return body;
}

// A raw text body (CSV imports), up to `limit` bytes.
async function readText(req, limit = 300e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw httpError(413, `The file is over ${Math.round(limit / 1e6)} MB`);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The server only answers to this machine's browser. Writes need a custom header, which a random
// website can't add to a cross-site request, so other pages can't drive your terminal.
function allowed(req) {
  const host = (req.headers.host || "")
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "");
  const okHosts = new Set(["localhost", "127.0.0.1", "::1", ...lanAddresses()]);
  if (process.env.QT_APP_ORIGIN) okHosts.add(new URL(process.env.QT_APP_ORIGIN).hostname);
  if (!okHosts.has(host)) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (req.headers["x-qt"] !== "1") return false;
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return false;
      } catch {
        return false; // "null" and other opaque origins
      }
    }
  }
  return true;
}

function lanAddresses() {
  if (HOST === "127.0.0.1" || HOST === "localhost") return [];
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .map((i) => i.address);
}

function serveStatic(res, baseDir, rel) {
  const file = path.normalize(path.join(baseDir, rel));
  if (!file.startsWith(baseDir + path.sep)) return send(res, 403, "Forbidden");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": rel.startsWith("vendor/")
        ? "public, max-age=86400"
        : "no-cache",
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- custom indicators (your own "Pine scripts", as plain JS files in /custom) ----------
const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "indicator";
const customErrors = {};

function listCustom() {
  fs.mkdirSync(CUSTOM, { recursive: true });
  return fs
    .readdirSync(CUSTOM)
    .filter((f) => f.endsWith(".js"))
    .map((f) => ({
      file: f,
      id: `custom:${f.replace(/\.js$/, "")}`,
      mtime: fs.statSync(path.join(CUSTOM, f)).mtimeMs,
      error: customErrors[f] || null,
    }));
}

async function loadCustom(file) {
  try {
    const full = path.join(CUSTOM, file);
    const mod = await import(
      `${pathToFileURL(full).href}?v=${fs.statSync(full).mtimeMs}`
    );
    registerIndicator({
      ...mod.default,
      id: `custom:${file.replace(/\.js$/, "")}`,
    });
    delete customErrors[file];
  } catch (e) {
    customErrors[file] = e.message;
  }
}

// ---------- server-sent events (alerts pop up in the browser) ----------
const clients = new Map();
function broadcast(type, payload, userId) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const [res, client] of clients)
    if (client.userId === userId && (client.auth.isLocal || client.auth.currentUser(client.req)?.id === userId)) res.write(msg);
}
alerts.onFire((e, userId) => broadcast("alert", e, userId));
setInterval(() => {
  for (const [res, client] of clients) {
    if (!client.auth.isLocal && client.auth.currentUser(client.req)?.id !== client.userId) { res.end(); clients.delete(res); }
    else res.write(": keep-alive\n\n");
  }
}, 25000).unref();

async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// ---------- routes ----------
async function handle(req, res, auth = AUTH) {
  if (!allowed(req)) return send(res, 403, { error: "Request origin is not allowed" });
  try {
    const url = new URL(req.url, auth.origin);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw httpError(400, "Bad URL"); }
    if (auth.isLocal && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) throw httpError(403, "Local mode is only available on this computer");
    if (!auth.isLocal && (pathname === "/api/auth/logout" || pathname.startsWith("/api/admin/")) && (!["GET", "HEAD"].includes(req.method) || req.headers["x-qt-user"])) {
      const account = auth.requireUser(req);
      if (req.headers["x-qt-user"] !== account.id) throw httpError(401, "Your account changed. Reload the page before making changes.");
    }
    if (await auth.handle(req, res, pathname, url.searchParams)) return;
    if (pathname === "/api/health") return handlePrivate(req, res, auth, auth.currentUser(req));
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/custom/")) return handlePrivate(req, res, auth, null);
    if (!auth.isLocal && ((req.headers.host || "").toLowerCase() !== new URL(auth.origin).host.toLowerCase() || req.headers.origin && req.headers.origin !== auth.origin))
      throw httpError(403, `Open the app at ${auth.origin}`);
    const user = auth.requireUser(req);
    const writing = !["GET", "HEAD"].includes(req.method);
    const expectedUser = req.headers["x-qt-user"];
    if (!auth.isLocal && ((writing && expectedUser !== user.id) || (expectedUser && expectedUser !== user.id) || (url.searchParams.has("account") && url.searchParams.get("account") !== user.id)))
      throw httpError(401, "Your account changed. Reload the page before continuing.");
    if (pathname.startsWith("/api/admin/") || pathname.startsWith("/api/ptq/") || pathname === "/api/shutdown" || pathname === "/api/webhook-test") auth.requireAdmin(req);
    if (auth.isLocal) return handlePrivate(req, res, auth, user);
    initializeUserStorage(user, { customDirectory: CUSTOM });
    return await store.withUser(user.id, () => handlePrivate(req, res, auth, user));
  } catch (error) {
    if (req.url.split("?")[0] === "/api/auth/callback") {
      const reason = ["not_invited", "disabled", "expired", "cancelled", "provider"].includes(error.authReason) ? error.authReason : "1";
      return send(res, 303, "", { Location: `/?auth_error=${reason}`, "Referrer-Policy": "no-referrer" });
    }
    return send(res, error.status || 500, { error: error.message });
  }
}

async function handlePrivate(req, res, auth, user) {
  if (!allowed(req))
    return send(
      res,
      403,
      "Forbidden: Quant Terminal only answers to this computer.",
    );
  const url = new URL(req.url, "http://localhost");
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, "Bad URL");
  }
  const q = Object.fromEntries(url.searchParams);

  if (!p.startsWith("/api/")) {
    if (p === "/" || p === "/index.html")
      return serveStatic(res, PUBLIC, "index.html");
    if (p === "/docs/authentication.md") return serveStatic(res, path.join(ROOT, "docs"), "authentication.md");
    if (p.startsWith("/custom/")) {
      if (auth.isLocal) return serveStatic(res, CUSTOM, p.slice(8));
      try { return send(res, 200, userCustom.readUserCustom(user.id, p.slice(8)), { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-store", Vary: "Cookie" }); }
      catch (error) { return send(res, error.status || 404, { error: error.message }); }
    }
    return serveStatic(res, PUBLIC, p.slice(1));
  }

  try {
    if (p === "/api/health") {
      if (!auth.isLocal && auth.origin.startsWith("https://")) {
        const providers = Object.fromEntries(Object.entries(data.health).map(([name, value]) => [name, { ok: !!value.ok }]));
        return send(res, 200, { ok: true, app: "quant-terminal", version: VERSION, ...(user ? { providers } : {}) });
      }
      return send(res, 200, {
        ok: true,
        app: "quant-terminal",
        root: ROOT,
        pid: process.pid,
        version: VERSION,
        node: process.version,
        platform: process.platform,
        providers: data.health,
        feeds: feeds.configured(),
        yahoo: data.yahooAvailable() ? "available" : "rate limited",
        alerts: auth.isLocal ? alerts.list().filter((a) => a.active).length : 0,
      });
    }
    if (p === "/api/probe") return send(res, 200, await data.probeAll());
    if (p === "/api/resolve")
      return send(res, 200, await data.resolve(q.symbol));
    if (p === "/api/search") return send(res, 200, await data.search(q.q));
    if (p === "/api/spread") return send(res, 200, await data.getSpread(q.symbol));
    if (p === "/api/candles")
      return send(
        res,
        200,
        await data.getCandles(q.symbol, q.tf || "1D", q.limit),
      );
    if (p === "/api/quotes")
      return send(
        res,
        200,
        await data.getQuotes(
          (q.symbols || "").split(",").filter(Boolean).slice(0, 200),
        ),
      );
    if (p === "/api/calendar")
      return send(res, 200, await data.economicCalendar());
    if (p === "/api/earnings") return send(res, 200, await info.earnings(Number(q.days) || 5));
    if (p === "/api/dividends") return send(res, 200, await info.dividends(Number(q.days) || 5));
    if (p === "/api/news") return send(res, 200, await info.news(q.symbol));
    if (p === "/api/financials") return send(res, 200, await info.financials(q.symbol, q.frequency));
    if (p === "/api/screener") {
      const u = q.universe || "crypto";
      const rows =
        u === "crypto"
          ? await data.cryptoScreener()
          : await data.nasdaqScreener(u === "etf" ? "etf" : "stocks");
      return send(res, 200, rows);
    }
    if (p === "/api/scan" && req.method === "POST") {
      const body = await readBody(req);
      if (!Array.isArray(body.symbols) || !Array.isArray(body.rules ?? []))
        throw httpError(400, "Send { symbols: [...], rules: [...] }");
      const symbols = body.symbols.slice(0, 150);
      const rules = body.rules || [];
      const results = await mapLimit(symbols, 4, async (symbol) => {
        try {
          const { candles } = await data.getCandles(
            symbol,
            body.tf || "1D",
            400,
          );
          const make = conditionFn(candles, body.indicators || {});
          const i = candles.length - 1;
          const passes = rules.map((r) => make(r)(i));
          return {
            symbol,
            pass: passes.every(Boolean),
            passes,
            close: candles[i].close,
          };
        } catch (e) {
          return { symbol, error: e.message };
        }
      });
      return send(res, 200, results);
    }
    // The strategy tester on the server, for your own code (docs/api.md). Same rule format as the tester.
    if (p === "/api/backtest" && req.method === "POST") {
      const body = await readBody(req);
      const strategy = body.strategy;
      if (!body.symbol || !strategy || typeof strategy !== "object" || Array.isArray(strategy))
        throw httpError(400, "Send { symbol, tf, strategy: { indicators, entryLong, exitLong, ... } }");
      const tf = body.tf || "1D";
      const { symbol, provider, candles } = await data.getCandles(body.symbol, tf, body.limit || 1500);
      if (candles.length < 2) throw httpError(422, "Not enough bars to test on");
      let subBars = null;
      if (strategy.intrabar === "magnifier") {
        const sec = parseTf(tf).seconds;
        const span = candles.at(-1).time - candles[0].time + sec;
        const m = magnifierTf(sec, span);
        if (m) {
          const r = await data.getCandles(symbol, m.tf, Math.ceil(span / m.seconds) + 10);
          subBars = r.candles.filter((c) => c.time >= candles[0].time && c.time < candles.at(-1).time + sec);
        }
      }
      let r, q;
      try {
        r = backtest(candles, strategy, { subBars });
        if (body.quantChecks) q = quantChecks(candles, strategy, { subBars });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, {
        symbol,
        tf,
        provider,
        bars: candles.length,
        from: candles[0].time,
        to: candles.at(-1).time,
        stats: r.stats,
        trades: r.trades,
        ...(body.equity ? { equity: r.equity } : {}),
        ...(q
          ? {
              quantChecks: {
                passed: q.passed,
                total: q.gates.length,
                gates: q.gates.map(({ label, value, pass }) => ({ label, value, pass })),
                walkForward: q.walkForward,
                monteCarlo: q.monteCarlo,
              },
            }
          : {}),
      });
    }
    // Your own data files (lib/imports.js): bars chart as CSV:<NAME>; a signal becomes an indicator.
    if (p === "/api/imports") return send(res, 200, imports.listImports());
    if (p === "/api/import/bars" && req.method === "POST")
      return send(res, 200, imports.importBars(q.name, await readText(req)));
    if (p === "/api/import/signal" && req.method === "POST") {
      const name = imports.cleanName(q.name);
      const sig = imports.parseSignals(await readText(req, 100e6));
      const file = `signal-${name.toLowerCase()}.js`;
      if (!auth.isLocal) {
        const saved = await userCustom.saveUserCustom(user.id, { name: `signal-${name.toLowerCase()}`, code: imports.signalIndicatorSource(name, sig, q.name) });
        return send(res, 200, { ...saved, name, rows: sig.rows, changes: sig.changes.length, from: sig.from, to: sig.to, strategy: imports.signalStrategy(saved.id) });
      }
      const full = path.join(CUSTOM, file);
      fs.mkdirSync(CUSTOM, { recursive: true });
      const before = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
      fs.writeFileSync(full, imports.signalIndicatorSource(name, sig, q.name));
      await loadCustom(file);
      const error = customErrors[file];
      if (error) {
        if (before == null) fs.rmSync(full, { force: true });
        else fs.writeFileSync(full, before);
        delete customErrors[file];
        throw httpError(400, error);
      }
      const id = `custom:${file.replace(/\.js$/, "")}`;
      return send(res, 200, { ok: true, name, id, file, rows: sig.rows, changes: sig.changes.length, from: sig.from, to: sig.to, strategy: imports.signalStrategy(id) });
    }
    if (p === "/api/indicators")
      return send(
        res,
        200,
        INDICATORS.map((d) => ({
          id: d.id,
          name: d.name,
          inputs: (d.inputs || []).map(({ key, type, default: def, options }) => ({ key, type, default: def, ...(options ? { options } : {}) })),
          outputs: (d.outputs || []).map((o) => o.key),
        })),
      );
    if (p === "/api/layouts" || p.startsWith("/api/layouts/")) {
      const id = p === "/api/layouts" ? null : p.slice("/api/layouts/".length);
      if (req.method === "GET") {
        const layouts = store.read("chart-layouts", []);
        if (id) {
          const saved = layouts.find((x) => x.id === id);
          if (!saved) throw httpError(404, "Saved layout not found");
          return send(res, 200, saved);
        }
        return send(res, 200, layouts.map(({ id, name, updatedAt, snapshot }) => ({ id, name, updatedAt, layout: snapshot.layout, paneCount: snapshot.panes.length })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      }
      if (req.method === "POST" && !id || req.method === "PUT" && id) {
        const body = await readBody(req, 20e6);
        const layouts = store.read("chart-layouts", []);
        const saved = id ? layouts.find((x) => x.id === id) : null;
        if (id && !saved) throw httpError(404, "Saved layout not found");
        const name = body.name === undefined && saved ? saved.name : typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 80) throw httpError(400, "Use a layout name between 1 and 80 characters");
        if (layouts.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) throw httpError(409, "That layout name already exists. Choose another name.");
        const snapshot = body.snapshot === undefined && saved ? saved.snapshot : body.snapshot;
        try { validateLayout(snapshot); } catch (e) { throw httpError(400, e.message); }
        const next = { id: id || randomUUID(), name, updatedAt: new Date().toISOString(), snapshot };
        store.write("chart-layouts", saved ? layouts.map((x) => x.id === id ? next : x) : [...layouts, next]);
        return send(res, saved ? 200 : 201, next);
      }
      if (req.method === "DELETE" && id) {
        const layouts = store.read("chart-layouts", []);
        if (!layouts.some((x) => x.id === id)) throw httpError(404, "Saved layout not found");
        store.write("chart-layouts", layouts.filter((x) => x.id !== id));
        return send(res, 200, { ok: true });
      }
      throw httpError(405, "Method not allowed");
    }
    if (p === "/api/state") {
      if (!auth.isLocal) ensureDefaultWatchlists(user);
      if (req.method === "GET") return send(res, 200, store.read("state", {}));
      if (req.method === "PUT") {
        const patch = await readBody(req, 20e6);
        const current = store.read("state", {});
        const staleWatchlists = current.watchlistsRevision && patch.watchlists !== undefined && patch.watchlistsRevision !== current.watchlistsRevision;
        const next = { ...current, ...patch };
        // An open tab from before a catalog import must not replace that import on its next chart save.
        if (current.watchlistsRevision) next.watchlistsRevision = current.watchlistsRevision;
        if (current.defaultWatchlistsVersion) next.defaultWatchlistsVersion = current.defaultWatchlistsVersion;
        else delete next.defaultWatchlistsVersion;
        if (staleWatchlists) {
          next.watchlists = current.defaultWatchlistsVersion ? mergeWatchlists(current.watchlists, patch.watchlists) : current.watchlists;
          next.symbolNames = current.defaultWatchlistsVersion ? { ...patch.symbolNames, ...current.symbolNames } : current.symbolNames || {};
          if (!next.watchlists[next.activeWatchlist]) next.activeWatchlist = current.activeWatchlist;
        }
        store.write("state", next);
        return send(res, 200, { ok: true, ...(staleWatchlists ? { watchlistsStale: true, watchlists: next.watchlists, watchlistsRevision: next.watchlistsRevision, symbolNames: next.symbolNames, ...(next.defaultWatchlistsVersion ? { defaultWatchlistsVersion: next.defaultWatchlistsVersion } : {}) } : {}) });
      }
    }
    if (p === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("retry: 3000\n\n");
      clients.set(res, { req, auth, userId: auth.isLocal ? null : user.id });
      req.on("close", () => clients.delete(res));
      return;
    }
    if (p === "/api/alerts") {
      if (req.method === "GET") return send(res, 200, alerts.list());
      if (req.method === "POST") {
        const body = await readBody(req);
        if (!auth.isLocal && body.webhook) auth.requireAdmin(req);
        return send(res, 200, alerts.add(body));
      }
    }
    if (p === "/api/alerts/log") return send(res, 200, alerts.history());
    if (p === "/api/alerts/check" && req.method === "POST") {
      await alerts.evaluate();
      return send(res, 200, { ok: true });
    }
    if (p.startsWith("/api/alerts/")) {
      const id = p.split("/")[3];
      if (req.method === "DELETE") {
        alerts.remove(id);
        return send(res, 200, { ok: true });
      }
      if (req.method === "PATCH") {
        const body = await readBody(req);
        if (!auth.isLocal && body.webhook) auth.requireAdmin(req);
        return send(res, 200, alerts.update(id, body));
      }
    }
    if (p === "/api/webhook-test" && req.method === "POST") {
      const { url: hook } = await readBody(req);
      if (!/^https?:\/\/[^\s]+$/i.test(String(hook || "")))
        throw httpError(400, "Webhook must be an http(s) URL");
      const r = await fetch(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Quant Terminal test alert",
          content: "Quant Terminal test alert",
        }),
        signal: AbortSignal.timeout(10000),
      });
      return send(res, 200, { ok: r.ok, status: r.status });
    }
    if (p === "/api/admin/indicators" || p.startsWith("/api/admin/indicator-shares") || p.startsWith("/api/indicator-shares")) {
      if (auth.isLocal) throw httpError(400, "Indicator sharing requires Google user accounts.");
      const users = auth.registeredUsers();
      const account = (id) => {
        const found = users.find((entry) => entry.id === id);
        if (!found) throw httpError(404, "User not found.");
        return found;
      };
      const identity = (id) => { const entry = account(id); return { id: entry.id, name: entry.name, email: entry.email }; };
      const describe = (share) => ({ ...share, owner: identity(share.ownerId), recipient: identity(share.recipientId), sharedBy: identity(share.sharedById) });
      if (p === "/api/admin/indicators") {
        if (req.method !== "GET") throw httpError(405, "Method not allowed");
        const owner = account(q.ownerId);
        initializeUserStorage(owner, { customDirectory: CUSTOM });
        return send(res, 200, { indicators: userCustom.listUserCustom(owner.id) });
      }
      if (p === "/api/admin/indicator-shares") {
        if (req.method === "GET") return send(res, 200, { shares: users.flatMap((entry) => indicatorShares.listShares(entry.id)).map(describe) });
        if (req.method !== "POST") throw httpError(405, "Method not allowed");
        const body = await readBody(req, 8192), owner = account(body.ownerId), recipient = account(body.recipientId);
        if (!auth.activeUserIds().includes(recipient.id)) throw httpError(400, "Choose a recipient with active portal access.");
        initializeUserStorage(owner, { customDirectory: CUSTOM });
        const share = await indicatorShares.createShare({ ownerId: owner.id, recipientId: recipient.id, sharedById: user.id, file: body.file });
        return send(res, 201, { share: describe(share) });
      }
      const withdrawal = /^\/api\/admin\/indicator-shares\/([^/]+)\/([^/]+)$/.exec(p);
      if (withdrawal) {
        if (req.method !== "DELETE") throw httpError(405, "Method not allowed");
        account(withdrawal[1]);
        return send(res, 200, indicatorShares.deleteShare(withdrawal[1], withdrawal[2]));
      }
      if (p === "/api/indicator-shares") {
        if (req.method !== "GET") throw httpError(405, "Method not allowed");
        return send(res, 200, { shares: indicatorShares.listShares(user.id).map(describe) });
      }
      const received = /^\/api\/indicator-shares\/([^/]+)(\/accept)?$/.exec(p);
      if (received) {
        if (received[2]) {
          if (req.method !== "POST") throw httpError(405, "Method not allowed");
          return send(res, 200, await indicatorShares.acceptShare(user.id, received[1], await readBody(req, 2048)));
        }
        if (req.method === "GET") return send(res, 200, { share: describe(indicatorShares.readShare(user.id, received[1])) });
        if (req.method === "DELETE") return send(res, 200, indicatorShares.deleteShare(user.id, received[1]));
        throw httpError(405, "Method not allowed");
      }
      throw httpError(404, "Not found");
    }
    if (p === "/api/custom") {
      if (!auth.isLocal) {
        if (req.method === "GET") return send(res, 200, userCustom.listUserCustom(user.id));
        if (req.method === "POST") return send(res, 200, await userCustom.saveUserCustom(user.id, await readBody(req, 300000)));
        throw httpError(405, "Method not allowed");
      }
      if (req.method === "GET") return send(res, 200, listCustom());
      if (req.method === "POST") {
        const { name, code } = await readBody(req);
        if (!code || !/export\s+default/.test(code))
          throw Object.assign(
            new Error(
              "The file must `export default { name, calc(bars, params, ta) { ... } }`",
            ),
            { status: 400 },
          );
        const file = `${slug(name)}.js`;
        const full = path.join(CUSTOM, file);
        fs.mkdirSync(CUSTOM, { recursive: true });
        const before = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
        fs.writeFileSync(full, code);
        await loadCustom(file);
        const error = customErrors[file];
        if (error) {
          // Refused: put back what was there (or nothing), so a broken save never replaces a working file.
          // The refused code never registered, so the working version is still the one loaded.
          if (before == null) fs.rmSync(full, { force: true });
          else fs.writeFileSync(full, before);
          delete customErrors[file];
          return send(res, 400, { error, file });
        }
        return send(res, 200, { ok: true, file, id: `custom:${file.replace(/\.js$/, "")}` });
      }
    }
    if (p.startsWith("/api/custom/") && req.method === "DELETE") {
      if (!auth.isLocal) return send(res, 200, userCustom.deleteUserCustom(user.id, p.slice(12)));
      const file = path.basename(p.slice(12));
      fs.rmSync(path.join(CUSTOM, file), { force: true });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/shutdown" && req.method === "POST") {
      // Lets the installer stop a running copy before updating it, on any OS.
      send(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 100);
      return;
    }
    // PTQ connector: reads and fail-safe controls only. There is no route here that arms a
    // strategy or places an order; that stays inside PTQ (`ptq arm-strategy`).
    if (p === "/api/ptq/status") return send(res, 200, await ptq.status());
    if (p === "/api/ptq/overview") return send(res, 200, await ptq.overview());
    if (p === "/api/ptq/check" && req.method === "POST") {
      try {
        return send(res, 200, await ptq.check(await readBody(req)));
      } catch (e) {
        return send(res, e.status || 502, { error: e.message, code: e.code, problems: e.problems || [], notes: e.notes || [] });
      }
    }
    if (p === "/api/ptq/kill-switch" && req.method === "POST") return send(res, 200, await ptq.engageKillSwitch());
    const disarmMatch = /^\/api\/ptq\/arms\/([^/]+)\/disarm$/.exec(p);
    if (disarmMatch && req.method === "POST") return send(res, 200, await ptq.disarm(decodeURIComponent(disarmMatch[1])));
    return send(res, 404, { error: "Unknown endpoint" });
  } catch (e) {
    // Upstream failures are a bad gateway, whatever status the provider used.
    const code = e.upstream ? 502 : e.status >= 400 && e.status < 600 ? e.status : 500;
    return send(res, code, { error: e.message });
  }
}

// ---------- start ----------
function openBrowser(url) {
  const cmd =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", '""', url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* no desktop: the URL is printed anyway */
  }
}

export function start(port = START_PORT, tries = 20, { auth = AUTH } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handle(req, res, auth).catch((e) => {
        if (!res.headersSent) send(res, 500, { error: e.message });
      });
    });
    server.once("error", (e) => {
      if (e.code === "EADDRINUSE" && tries > 0 && auth.isLocal)
        resolve(start(port + 1, tries - 1, { auth }));
      else reject(e);
    });
    server.listen(port, HOST, () => resolve({ server, port: server.address().port }));
  });
}

function isMainModule() {
  if (import.meta.main !== undefined) return import.meta.main;
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
const isMain = isMainModule();
const relaunched = isMain ? relaunchForProxy() : null;
if (relaunched) process.exit(await relaunched);
if (isMain) {
  if (AUTH.isLocal) for (const c of listCustom()) await loadCustom(c.file);
  const { port } = await start();
  const url = `http://localhost:${port}`;
  alerts.start(15000, AUTH.isLocal ? null : () => AUTH.activeUserIds().filter((id) => fs.existsSync(path.join(store.userDataDir(id), "account.json"))));
  console.log(
    `\n  Quant Terminal ${VERSION} is running\n\n  Open:  ${url}\n  Stop:  Ctrl+C\n  Data:  ${store.DATA_DIR}\n`,
  );
  if (proxyNote()) console.log(`  ${proxyNote()}\n`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost")
    console.log(
      `  Also on your network: ${lanAddresses()
        .filter((a) => a.includes(".") && a !== "127.0.0.1")
        .map((a) => `http://${a}:${port}`)
        .join("  ")}\n`,
    );
  if (process.argv.includes("--open") || process.env.QT_OPEN === "1")
    openBrowser(url);
  const bye = () => {
    console.log("\n  Stopped.");
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
}
