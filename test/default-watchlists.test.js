import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qt-default-watchlists-"));
process.env.QT_DATA_DIR = directory;
const store = await import("../lib/store.js");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

async function fixture() {
  for (const name of fs.readdirSync(directory)) fs.rmSync(path.join(directory, name), { recursive: true, force: true });
  const owner = { id: randomUUID(), email: "owner@example.com" };
  const user = { id: randomUUID(), email: "member@example.com" };
  const source = {
    watchlists: { "US Stocks": ["US:AAPL", "US:MSFT"], "Indian Sectors": ["NSE:NIFTY_BANK", "YAHOO:^CNXIT"] },
    symbolNames: { "US:AAPL": "Apple", "US:MSFT": "Microsoft", "NSE:NIFTY_BANK": "Nifty Bank", "YAHOO:^CNXIT": "Nifty IT", "US:OWNER_PRIVATE": "Private chart label" },
    favoriteSymbols: ["US:OWNER_PRIVATE"],
    layout: "1", panes: [{ symbol: "US:OWNER_PRIVATE", tf: "1M", type: "bars", indicators: [{ id: "private-script" }] }],
    drawings: { "US:OWNER_PRIVATE": [{ private: true }] }, settings: { privateSetting: "owner-only" },
    paper: { cash: 12345 }, strategies: { privateStrategy: true }, ownerSecret: "do-not-share",
    watchlistsRevision: "owner-catalog-revision",
  };
  const writeRoot = (name, value) => fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(value));
  const put = (account, state) => store.withUser(account.id, () => store.write("state", state));
  const read = (account) => store.withUser(account.id, () => store.read("state", {}));
  writeRoot("auth", { version: 1, users: [{ ...owner, sub: "google-owner", disabled: false }], sessions: [] });
  writeRoot("state", { watchlists: { "Old root list": ["US:OLD"] }, symbolNames: { "US:OLD": "Old" }, rootSecret: "root-private" });
  put(owner, source);
  const module = await import(`../lib/default-watchlists.js?test=${randomUUID()}`);
  const options = { ownerEmail: owner.email };
  const ensure = (account) => store.withUser(account.id, () => module.ensureDefaultWatchlists(account, options));
  return { ...module, options, owner, user, source, put, read, ensure, writeRoot };
}

test("the frozen catalog comes from the registered owner's current watchlists and contains no other private data", async () => {
  const f = await fixture(), before = f.read(f.owner);
  const defaults = await f.getDefaultWatchlists(f.options);
  assert.match(defaults.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(defaults.watchlists, f.source.watchlists);
  assert.deepEqual(defaults.symbolNames, Object.fromEntries(Object.entries(f.source.symbolNames).filter(([symbol]) => symbol !== "US:OWNER_PRIVATE")));
  for (const key of ["favoriteSymbols", "panes", "drawings", "settings", "paper", "strategies", "ownerSecret", "rootSecret"]) assert.equal(defaults[key], undefined, key);
  assert(!JSON.stringify(defaults).includes("owner-only"));
  assert(!JSON.stringify(defaults).includes("US:OWNER_PRIVATE"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "default-watchlists.json"), "utf8")), defaults);
  assert.deepEqual(f.read(f.owner), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, "state.json"), "utf8")).rootSecret, "root-private");
});

test("legacy watchlists are used only when the configured owner has not saved account state yet", async () => {
  const f = await fixture();
  fs.rmSync(path.join(store.userDataDir(f.owner.id), "state.json"));
  const defaults = await f.getDefaultWatchlists(f.options);
  assert.deepEqual(defaults.watchlists, { "Old root list": ["US:OLD"] });
  assert.deepEqual(defaults.symbolNames, { "US:OLD": "Old" });
  assert.equal(defaults.rootSecret, undefined);
});

test("existing initialized accounts receive defaults without losing private lists, favorites or chart data", async () => {
  const f = await fixture();
  const existing = {
    watchlists: { "My private list": ["US:NVDA"], "US Stocks": ["US:TSLA", "US:AAPL", "US:TSLA"] },
    symbolNames: { "US:AAPL": "My Apple label", "US:TSLA": "Tesla", "US:PERSONAL": "Personal label" },
    favoriteSymbols: ["US:TSLA"], activeWatchlist: "My private list", layout: "1", panes: [{ symbol: "US:TSLA", tf: "1W" }],
    settings: { theme: "light", sidebarWidth: 450 }, strategies: { mine: true }, paper: { cash: 20 }, drawings: { mine: [] },
    watchlistsRevision: "member-old-revision",
  };
  f.put(f.user, existing);
  fs.writeFileSync(path.join(store.userDataDir(f.user.id), "account.json"), JSON.stringify({ initializedAt: "already-initialized" }));
  await f.ensure(f.user);
  const state = f.read(f.user), defaults = await f.getDefaultWatchlists(f.options);
  assert.deepEqual(Object.keys(state.watchlists), ["US Stocks", "Indian Sectors", "My private list"]);
  assert.deepEqual(state.watchlists["US Stocks"], ["US:AAPL", "US:MSFT", "US:TSLA"]);
  assert.deepEqual(state.watchlists["Indian Sectors"], f.source.watchlists["Indian Sectors"]);
  assert.deepEqual(state.watchlists["My private list"], ["US:NVDA"]);
  for (const key of ["favoriteSymbols", "activeWatchlist", "panes", "settings", "strategies", "paper", "drawings", "layout"]) assert.deepEqual(state[key], existing[key], key);
  assert.equal(state.symbolNames["US:AAPL"], "My Apple label");
  assert.equal(state.symbolNames["US:TSLA"], "Tesla");
  assert.equal(state.symbolNames["US:PERSONAL"], "Personal label");
  assert.equal(state.symbolNames["US:MSFT"], "Microsoft");
  assert.equal(state.symbolNames["US:OWNER_PRIVATE"], undefined);
  assert.equal(state.defaultWatchlistsVersion, defaults.version);
  assert.equal(state.watchlistsRevision, `defaults:${defaults.version}`);
  assert.equal(state.ownerSecret, undefined);
});

test("new accounts share only initial stock lists and keep independent personal changes", async () => {
  const f = await fixture(), second = { id: randomUUID(), email: "second@example.com" };
  await f.ensure(f.user);
  const first = f.read(f.user);
  assert.deepEqual(first.watchlists, f.source.watchlists);
  assert(!first.favoriteSymbols?.includes("US:OWNER_PRIVATE"));
  assert.equal(first.panes, undefined);
  assert.equal(first.paper, undefined);
  first.favoriteSymbols = ["US:AAPL"];
  first.watchlists["US Stocks"].push("US:PRIVATE_EXTRA");
  first.watchlists["My list"] = ["US:PERSONAL"];
  f.put(f.user, first);
  await f.ensure(second);
  const other = f.read(second);
  assert.deepEqual(other.watchlists, f.source.watchlists);
  assert.equal(other.watchlists["My list"], undefined);
  assert(!other.favoriteSymbols?.includes("US:AAPL"));
  assert.equal(other.symbolNames["US:OWNER_PRIVATE"], undefined);
});

test("a seeded account can delete defaults and a later owner edit does not silently reseed anyone", async () => {
  const f = await fixture();
  await f.ensure(f.user);
  const defaults = await f.getDefaultWatchlists(f.options), state = f.read(f.user);
  state.watchlists = { "Only my list": ["US:NVDA"] };
  state.favoriteSymbols = ["US:NVDA"];
  state.activeWatchlist = "Only my list";
  f.put(f.user, state);
  f.put(f.owner, { ...f.source, watchlists: { "Owner changed later": ["US:NEW"] } });
  await f.ensure(f.user);
  assert.deepEqual(f.read(f.user), state);
  assert.deepEqual(await f.getDefaultWatchlists(f.options), defaults);
  const later = { id: randomUUID(), email: "later@example.com" };
  await f.ensure(later);
  assert.deepEqual(f.read(later).watchlists, defaults.watchlists);
});

test("the owner receives the frozen defaults without losing personal lists or private workspace data", async () => {
  const f = await fixture(), defaults = await f.getDefaultWatchlists(f.options);
  const existing = {
    ...f.source,
    watchlists: { Main: ["US:OWNER_PRIVATE"], "US Stocks": ["US:TSLA"] },
    symbolNames: { ...f.source.symbolNames, "US:AAPL": "My Apple label", "US:TSLA": "Tesla" },
    favoriteSymbols: ["US:TSLA"], activeWatchlist: "Main",
  };
  f.put(f.owner, existing);
  assert.equal(await f.ensure(f.owner), true);
  const state = f.read(f.owner);
  assert.deepEqual(state.watchlists["US Stocks"], ["US:AAPL", "US:MSFT", "US:TSLA"]);
  assert.deepEqual(state.watchlists["Indian Sectors"], defaults.watchlists["Indian Sectors"]);
  assert.deepEqual(state.watchlists.Main, existing.watchlists.Main);
  for (const key of ["favoriteSymbols", "activeWatchlist", "panes", "drawings", "settings", "paper", "strategies", "layout", "ownerSecret"]) assert.deepEqual(state[key], existing[key], key);
  assert.equal(state.symbolNames["US:AAPL"], "My Apple label");
  assert.equal(state.symbolNames["US:OWNER_PRIVATE"], existing.symbolNames["US:OWNER_PRIVATE"]);
  assert.equal(state.defaultWatchlistsVersion, defaults.version);
  assert.equal(state.watchlistsRevision, `defaults:${defaults.version}`);
  assert.deepEqual(await f.getDefaultWatchlists(f.options), defaults);
  await f.ensure(f.user);
  assert.deepEqual(f.read(f.user).watchlists, defaults.watchlists);
  assert.equal(f.read(f.user).symbolNames["US:OWNER_PRIVATE"], undefined);
  delete state.watchlists["Indian Sectors"];
  f.put(f.owner, state);
  assert.equal(await f.ensure(f.owner), false);
  assert.deepEqual(f.read(f.owner), state);
});

test("the first owner read freezes the catalog and seeds its account only once", async () => {
  const f = await fixture();
  assert.equal(await f.ensure(f.owner), true);
  const defaults = await f.getDefaultWatchlists(f.options), state = f.read(f.owner);
  assert.deepEqual(defaults.watchlists, f.source.watchlists);
  assert.deepEqual(state.watchlists, f.source.watchlists);
  assert.equal(state.ownerSecret, f.source.ownerSecret);
  assert.equal(state.defaultWatchlistsVersion, defaults.version);
  assert.equal(await f.ensure(f.owner), false);
  assert.deepEqual(f.read(f.owner), state);
});

test("without a configured owner, no legacy catalog or owner data is distributed", async () => {
  const f = await fixture(), existing = { watchlists: { Mine: ["US:SPY"] }, favoriteSymbols: ["US:SPY"] };
  f.put(f.user, existing);
  assert.equal(await f.getDefaultWatchlists({ ownerEmail: "" }), null);
  await store.withUser(f.user.id, () => f.ensureDefaultWatchlists(f.user, { ownerEmail: "" }));
  assert.deepEqual(f.read(f.user), existing);
});
