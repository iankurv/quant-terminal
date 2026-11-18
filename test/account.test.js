import { test } from "node:test";
import assert from "node:assert/strict";
import { initAccount } from "../public/js/account.js";
import { sessionUserId } from "../public/js/session-context.js";

function fixture(t, session) {
  const previous = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, previous));
  function events(target = {}) {
    const listeners = new Map();
    target.addEventListener = (type, listener) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(listener); };
    target.dispatchEvent = (event) => { for (const listener of listeners.get(event.type) || []) listener(event); };
    target.emit = (type) => target.dispatchEvent({ type, stopPropagation() {}, preventDefault() {} });
    return target;
  }
  class Element {
    constructor(tag) {
      events(this);
      this.tagName = tag.toUpperCase(); this.children = []; this.attributes = new Map(); this.className = "";
      this._text = ""; this.disabled = false;
      this.classList = {
        contains: (name) => this.className.split(" ").includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(" ").filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(" ").filter((name) => !names.includes(name)).join(" "); },
      };
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map((child) => child.textContent).join(""); }
    append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
    prepend(node) { node.parentElement = this; this.children.unshift(node); }
    replaceChildren(...nodes) { this._text = ""; this.children = []; this.append(...nodes); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((node) => node !== this); }
    get childElementCount() { return this.children.filter((node) => node.tagName !== "#TEXT").length; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name); }
    focus() { if (!this.disabled) document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit("close"); }
    querySelectorAll(selector) {
      const all = this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]);
      const simple = (node, pattern) => pattern === "*" || pattern.startsWith("#") && node.id === pattern.slice(1) || pattern.startsWith(".") && node.classList.contains(pattern.slice(1)) || node.tagName.toLowerCase() === pattern;
      return all.filter((node) => selector.split(",").some((part) => {
        const terms = part.trim().split(/\s+/);
        if (!simple(node, terms.at(-1))) return false;
        if (terms.length === 1) return true;
        for (let parent = node.parentElement; parent; parent = parent.parentElement) if (simple(parent, terms[0])) return true;
        return false;
      }));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const body = new Element("body"), topbar = new Element("header");
  topbar.className = "topbar"; body.append(topbar);
  globalThis.document = events({ body, visibilityState: "visible", createElement: (tag) => new Element(tag), createTextNode: (text) => { const node = new Element("#text"); node.textContent = text; return node; }, querySelector: (selector) => body.querySelector(selector), querySelectorAll: (selector) => body.querySelectorAll(selector) });
  let reloads = 0, next = async () => ({ status: 200, data: session });
  const requests = [], confirmations = [];
  globalThis.window = events({ location: { origin: "http://localhost:3777", search: "", reload() { reloads++; } }, confirm(message) { confirmations.push(message); return true; } });
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    const response = await next(url, options);
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json: async () => response.data };
  };
  return { body, topbar, requests, confirmations, reloads: () => reloads, route: (handler) => { next = handler; }, query: (selector) => body.querySelector(selector), all: (selector) => body.querySelectorAll(selector) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const admin = { id: "owner", email: "iankurv@gmail.com", name: "Owner", role: "admin" };
const signedIn = (user = admin) => ({ authenticated: true, configured: true, user });
const findButton = (f, text) => f.all("button").find((button) => button.textContent === text);

test("unconfigured Google login blocks the app and shows setup without a fake sign-in", async (t) => {
  const f = fixture(t, { authenticated: false, configured: false, setupRequired: true });
  assert.equal(await initAccount(), false);
  assert.equal(f.body.classList.contains("auth-locked"), true);
  assert.equal(sessionUserId(), null);
  assert.match(f.query("#accountMount").textContent, /GOOGLE_CLIENT_ID/);
  assert.match(f.query("#accountMount").textContent, /http:\/\/localhost:3777\/api\/auth\/callback/);
  assert.equal(f.all("a").some((link) => link.href === "/api/auth/google"), false);
  assert.equal(findButton(f, "Google sign-in needs setup").disabled, true);
  assert.deepEqual(f.requests.map((request) => request.url), ["/api/auth/session"]);
});

test("configured login provides a real Google registration and login link", async (t) => {
  const f = fixture(t, { authenticated: false, configured: true });
  assert.equal(await initAccount(), false);
  assert.match(f.all("a").find((link) => link.href === "/api/auth/google").textContent, /Sign in with Google/);
  assert.match(f.query("#accountMount").textContent, /created when you sign in/);
  assert.equal(f.query(".auth-error"), null);
});

test("sign-in failures give an actionable message without reflecting query text", async (t) => {
  const f = fixture(t, { authenticated: false, configured: true });
  for (const [reason, message] of [
    ["not_invited", /sign in with an invited account/i],
    ["disabled", /ask your administrator to restore access/i],
    ["expired", /start again with sign in with google/i],
    ["cancelled", /google sign-in was cancelled/i],
    ["provider", /try again in a moment/i],
    ["1", /^Google sign-in could not finish\. Please try again\.$/],
    ["<img src=x onerror=alert(1)>", /^Google sign-in could not finish\. Please try again\.$/],
  ]) {
    window.location.search = `?${new URLSearchParams({ auth_error: reason })}`;
    assert.equal(await initAccount(), false);
    const status = f.query(".auth-error");
    assert.equal(status.getAttribute("role"), "alert");
    assert.match(status.textContent, message);
  }
});

test("session lookup errors fail closed and provide a retry", async (t) => {
  const f = fixture(t);
  f.route(async () => { throw new Error("Network unavailable"); });
  assert.equal(await initAccount(), false);
  assert.equal(f.body.classList.contains("auth-locked"), true);
  assert.match(f.query("#accountMount").textContent, /Network unavailable/);
  findButton(f, "Check again").emit("click");
  assert.equal(f.reloads(), 1);
});

test("members receive an account menu without administrator controls and logout uses the server", async (t) => {
  const user = { ...admin, role: "user", name: "<img src=x onerror=alert(1)>" };
  const f = fixture(t, signedIn(user));
  assert.equal(await initAccount(), true);
  assert.equal(f.body.classList.contains("auth-locked"), false);
  f.query(".account-button").emit("click");
  assert.equal(f.query(".account-profile-name").textContent, user.name);
  assert.equal(f.all("img").length, 0);
  assert.equal(findButton(f, "Administration"), undefined);
  f.route(async () => ({ status: 200, data: { ok: true } }));
  findButton(f, "Sign out").emit("click");
  await settle();
  const logout = f.requests.at(-1);
  assert.equal(logout.url, "/api/auth/logout");
  assert.equal(logout.options.method, "POST");
  assert.equal(logout.options.headers["x-qt"], "1");
  assert.equal(logout.options.headers["x-qt-user"], user.id);
  assert.equal(logout.options.credentials, "same-origin");
  assert.equal(f.reloads(), 1);
  assert.equal(f.body.classList.contains("auth-locked"), true);
  assert.equal(sessionUserId(), null);
});

test("admin dashboard manages access and sessions without showing private workspace content", async (t) => {
  const f = fixture(t, signedIn());
  await initAccount();
  let disabled = false;
  f.route(async (url, options) => {
    if (options.method === "PATCH") { disabled = JSON.parse(options.body).disabled; return { status: 200, data: { ok: true } }; }
    return { status: 200, data: { summary: { totalUsers: 2, activeUsers: disabled ? 1 : 2, disabledUsers: disabled ? 1 : 0, activeSessions: 2 }, users: [{ ...admin, activeSessionCount: 1 }, { id: "member/id", email: "reader@example.com", name: "Reader", role: "user", disabled, activeSessionCount: disabled ? 0 : 1 }] } };
  });
  f.query(".account-button").emit("click");
  findButton(f, "Administration").emit("click");
  await settle();
  assert.equal(f.all(".account-stat").length, 4);
  assert.equal(f.all(".account-action").filter((button) => button.textContent === "Disable").length, 1);
  const disable = findButton(f, "Disable");
  disable.emit("click");
  assert.equal(disable.disabled, true);
  await settle();
  assert.equal(f.requests.find((request) => request.options.method === "PATCH").url, "/api/admin/users/member%2Fid");
  assert.equal(f.requests.find((request) => request.options.method === "PATCH").options.headers["x-qt-user"], admin.id);
  assert.equal(findButton(f, "Enable").getAttribute("aria-label"), "Enable reader@example.com");
  assert.match(f.confirmations[0], /Disable reader@example.com/);
  const selfRevoke = f.all(".account-action").find((button) => button.getAttribute("aria-label") === "Revoke sessions for iankurv@gmail.com");
  selfRevoke.emit("click");
  await settle();
  assert.equal(f.requests.at(-1).url, "/api/admin/users/owner/revoke-sessions");
  assert.equal(f.requests.at(-1).options.method, "POST");
  assert.equal(f.reloads(), 1);
  assert(f.requests.every((request) => !/layouts|custom|state/.test(request.url)));
});

test("session expiry and a changed identity hide private UI before reloading", async (t) => {
  const f = fixture(t, signedIn());
  await initAccount();
  f.route(async () => ({ status: 200, data: signedIn({ ...admin, id: "different-user" }) }));
  window.emit("focus");
  await settle();
  assert.equal(f.reloads(), 1);
  assert.equal(f.body.classList.contains("auth-locked"), true);
  assert.equal(sessionUserId(), null);
  window.emit("qt:session-expired");
  assert.equal(f.reloads(), 1);
});

test("a failed session recheck clears the account context and blocks the private UI", async (t) => {
  const f = fixture(t, signedIn());
  await initAccount();
  assert.equal(sessionUserId(), admin.id);
  f.route(async () => { throw new Error("Network unavailable"); });
  window.emit("focus");
  await settle();
  assert.equal(sessionUserId(), null);
  assert.equal(f.body.classList.contains("auth-locked"), true);
  assert.match(f.query("#accountMount").textContent, /could not be checked/);
});

test("administrators share a selected account's indicator and withdraw a pending share", async (t) => {
  const f = fixture(t, signedIn());
  await initAccount();
  const reader = { id: "member/id", email: "reader@example.com", name: "Reader", role: "user", disabled: false };
  const disabled = { ...reader, id: "disabled", email: "disabled@example.com", disabled: true };
  let shares = [];
  f.route(async (url, options) => {
    if (url === "/api/admin/users") return { status: 200, data: { users: [admin, reader, disabled] } };
    if (url.startsWith("/api/admin/indicators?")) return { status: 200, data: { indicators: [{ file: "rsi-drawdown.js" }] } };
    if (options.method === "POST") {
      shares = [{ ...JSON.parse(options.body), id: "share/id", owner: admin, recipient: reader, sharedBy: admin, createdAt: "2026-11-17T12:00:00Z" }];
      return { status: 200, data: { share: shares[0] } };
    }
    if (options.method === "DELETE") shares = [];
    return { status: 200, data: { shares } };
  });
  f.query(".account-button").emit("click");
  findButton(f, "Administration").emit("click");
  await settle();
  findButton(f, "Indicator sharing").emit("click");
  await settle();
  const source = f.query(".account-share-owner"), indicator = f.query(".account-share-indicator"), recipient = f.query(".account-share-recipient");
  assert.equal(source.value, admin.id);
  assert(f.requests.some((request) => request.url === `/api/admin/indicators?ownerId=${encodeURIComponent(admin.id)}`));
  assert.match(source.children.find((option) => option.value === admin.id).textContent, /Your account.*Administrator/);
  assert.deepEqual(recipient.children.map((option) => option.value), ["", reader.id]);
  assert.equal(findButton(f, "Share indicator").disabled, true);
  indicator.value = "rsi-drawdown.js";
  indicator.emit("change");
  recipient.value = reader.id;
  recipient.emit("change");
  assert.equal(findButton(f, "Share indicator").disabled, false);
  f.query(".account-share-form").emit("submit");
  await settle();
  const posted = f.requests.find((request) => request.options.method === "POST");
  assert.equal(posted.url, "/api/admin/indicator-shares");
  assert.deepEqual(JSON.parse(posted.options.body), { ownerId: admin.id, file: "rsi-drawdown.js", recipientId: reader.id });
  assert.equal(posted.options.headers["x-qt-user"], admin.id);
  assert.equal(posted.options.headers["x-qt"], "1");
  assert.match(f.query(".account-status").textContent, /recipient can review/i);
  assert.match(f.query(".account-share-card").textContent, /reader@example.com/);
  findButton(f, "Withdraw").emit("click");
  await settle();
  assert.equal(f.requests.find((request) => request.options.method === "DELETE").url, "/api/admin/indicator-shares/member%2Fid/share%2Fid");
  assert.match(f.query(".account-share-list").textContent, /No pending shares/);
});

test("source account changes clear an old selection and ignore a late response", async (t) => {
  const f = fixture(t, signedIn());
  await initAccount();
  let finishReader;
  f.route(async (url) => {
    if (url === "/api/admin/users") return { status: 200, data: { users: [admin, { id: "reader", email: "reader@example.com" }] } };
    if (url.endsWith("ownerId=reader")) return new Promise((resolve) => { finishReader = resolve; });
    if (url.startsWith("/api/admin/indicators?")) return { status: 200, data: { indicators: [{ file: "owner-rsi.js" }] } };
    return { status: 200, data: { shares: [] } };
  });
  f.query(".account-button").emit("click");
  findButton(f, "Administration").emit("click");
  await settle();
  findButton(f, "Indicator sharing").emit("click");
  await settle();
  const owner = f.query(".account-share-owner"), indicator = f.query(".account-share-indicator");
  indicator.value = "owner-rsi.js";
  indicator.emit("change");
  owner.value = "reader";
  owner.emit("change");
  assert.equal(indicator.value, "");
  assert.equal(findButton(f, "Share indicator").disabled, true);
  owner.value = admin.id;
  owner.emit("change");
  await settle();
  finishReader({ status: 200, data: { indicators: [{ file: "reader-private.js" }] } });
  await settle();
  assert.deepEqual(indicator.children.map((option) => option.value), ["", "owner-rsi.js"]);
  assert.equal(indicator.value, "");
});

test("recipients review source as text and choose a new name after a collision before adding a copy", async (t) => {
  const member = { ...admin, id: "reader", role: "user", email: "reader@example.com" };
  const f = fixture(t, signedIn(member));
  await initAccount();
  const code = "globalThis.__qtSharedSourceExecuted = true; export default {name:'<img src=x>',calc(){return {}}};";
  const share = { id: "share/id", file: "rsi-drawdown.js", owner: { email: "author@example.com" }, sharedBy: admin, code };
  let pending = [share], saved = false;
  f.route(async (url, options) => {
    if (options.method === "POST") {
      if (JSON.parse(options.body).name === "rsi drawdown") return { status: 409, data: { error: "An indicator with this name already exists." } };
      saved = true;
      pending = [];
      return { status: 200, data: { ok: true, file: "shared-drawdown.js", id: "custom:shared-drawdown" } };
    }
    return { status: 200, data: url === "/api/indicator-shares" ? { shares: pending } : { share } };
  });
  f.query(".account-button").emit("click");
  assert.equal(findButton(f, "Administration"), undefined);
  findButton(f, "Shared indicators").emit("click");
  await settle();
  assert.equal(f.query(".account-share-preview").hidden, true);
  findButton(f, "Review source").emit("click");
  await settle();
  assert.equal(f.query(".account-share-source").value, code);
  assert.equal(f.query(".account-share-source").readOnly, true);
  assert.equal(f.query(".account-share-name").disabled, false);
  assert.equal(document.activeElement, f.query(".account-share-name"));
  assert.equal(globalThis.__qtSharedSourceExecuted, undefined);
  assert.equal(f.all("img").length, 0);
  assert.equal(f.requests.some((request) => request.options.method === "POST"), false);
  assert.match(f.query(".account-share-preview").textContent, /author you trust/);
  f.query(".account-share-form").emit("submit");
  await settle();
  assert.equal(saved, false);
  assert.equal(f.query(".account-status").getAttribute("role"), "alert");
  assert.match(f.query(".account-status").textContent, /already exists/);
  assert.equal(f.query(".account-share-name").value, "rsi drawdown");
  assert.equal(f.query(".account-share-preview").hidden, false);
  f.query(".account-share-name").value = "Shared drawdown";
  f.query(".account-share-form").emit("submit");
  await settle();
  const accepted = f.requests.filter((request) => request.options.method === "POST").at(-1);
  assert.equal(accepted.url, "/api/indicator-shares/share%2Fid/accept");
  assert.deepEqual(JSON.parse(accepted.options.body), { name: "Shared drawdown" });
  assert.equal(accepted.options.headers["x-qt-user"], member.id);
  assert.equal(saved, true);
  assert.equal(f.query(".account-share-preview").hidden, true);
  assert.match(f.query(".account-status").textContent, /Saved shared-drawdown.js/);
  assert.equal(globalThis.__qtSharedSourceExecuted, undefined);
  assert.equal(f.reloads(), 0);
  findButton(f, "Reload chart").emit("click");
  assert.equal(f.reloads(), 1);
});

test("recipient decline removes a pending offer and sharing is hidden in local mode", async (t) => {
  const f = fixture(t, signedIn({ ...admin, role: "user" }));
  await initAccount();
  let shares = [{ id: "offer", file: "example.js" }];
  f.route(async (url, options) => {
    if (options.method === "DELETE") shares = [];
    return { status: 200, data: { shares } };
  });
  f.query(".account-button").emit("click");
  findButton(f, "Shared indicators").emit("click");
  await settle();
  findButton(f, "Decline").emit("click");
  await settle();
  assert.equal(f.requests.find((request) => request.options.method === "DELETE").url, "/api/indicator-shares/offer");
  assert.match(f.query(".account-share-list").textContent, /No indicators have been shared/);
  findButton(f, "Close").emit("click");
  f.route(async () => ({ status: 200, data: { ...signedIn(), mode: "local" } }));
  await initAccount();
  f.all(".account-button").at(-1).emit("click");
  assert.equal(findButton(f, "Shared indicators"), undefined);
  findButton(f, "Administration").emit("click");
  await settle();
  assert.equal(findButton(f, "Indicator sharing"), undefined);
});
