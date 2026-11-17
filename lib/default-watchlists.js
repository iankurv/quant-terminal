import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as store from "./store.js";

const file = path.join(store.DATA_DIR, "default-watchlists.json");
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const invalid = () => new Error("Default watchlist configuration is invalid. Existing account data was kept.");
function readJson(source) {
  try { return JSON.parse(fs.readFileSync(source, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw invalid(); }
}
function cleanLists(lists) {
  if (!record(lists)) throw invalid();
  return Object.fromEntries(Object.entries(lists).map(([name, symbols]) => {
    if (!name.trim() || !Array.isArray(symbols) || symbols.some((symbol) => typeof symbol !== "string" || !symbol.trim())) throw invalid();
    return [name, [...new Set(symbols)]];
  }));
}
const versionOf = ({ watchlists, symbolNames }) => createHash("sha256").update(JSON.stringify({ watchlists, symbolNames })).digest("hex");

// This snapshot contains only the lists explicitly shared by the installation owner.
export function getDefaultWatchlists({ ownerEmail = process.env.QT_OWNER_EMAIL || "" } = {}) {
  const saved = readJson(file);
  if (saved) {
    const watchlists = cleanLists(saved.watchlists);
    if (!record(saved.symbolNames) || saved.version !== versionOf({ watchlists, symbolNames: saved.symbolNames })) throw invalid();
    return saved;
  }
  if (!ownerEmail.trim()) return null;
  const users = readJson(path.join(store.DATA_DIR, "auth.json"))?.users || [];
  const owner = users.find((user) => user.email?.toLowerCase() === ownerEmail.trim().toLowerCase());
  let source = owner ? readJson(path.join(store.userDataDir(owner.id), "state.json")) : null;
  if (!source?.watchlists) source = readJson(path.join(store.DATA_DIR, "state.json"));
  if (!source?.watchlists || !Object.keys(source.watchlists).length) return null;
  const watchlists = cleanLists(source.watchlists);
  const symbols = new Set(Object.values(watchlists).flat());
  const symbolNames = Object.fromEntries(Object.entries(source.symbolNames || {}).filter(([symbol, name]) => symbols.has(symbol) && typeof name === "string"));
  const snapshot = { version: versionOf({ watchlists, symbolNames }), watchlists, symbolNames };
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(snapshot, null, 2), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return snapshot;
}

export function mergeWatchlists(defaults, personal) {
  const base = cleanLists(defaults), own = cleanLists(personal);
  const names = [...new Set([...Object.keys(base), ...Object.keys(own)])];
  return Object.fromEntries(names.map((name) => [name, [...new Set([...(Object.hasOwn(base, name) ? base[name] : []), ...(Object.hasOwn(own, name) ? own[name] : [])])]]));
}

export function ensureDefaultWatchlists(user, { ownerEmail = process.env.QT_OWNER_EMAIL || "" } = {}) {
  if (store.currentUserId() !== user.id) throw new Error("Default watchlists require the signed-in user's storage scope");
  if (ownerEmail && user.email.toLowerCase() === ownerEmail.trim().toLowerCase()) return false;
  const defaults = getDefaultWatchlists({ ownerEmail });
  if (!defaults) return false;
  const state = store.read("state", {});
  if (state.defaultWatchlistsVersion === defaults.version) return false;
  const watchlists = mergeWatchlists(defaults.watchlists, state.watchlists || {});
  const next = { ...state, watchlists, symbolNames: { ...defaults.symbolNames, ...state.symbolNames }, defaultWatchlistsVersion: defaults.version, watchlistsRevision: `defaults:${defaults.version}` };
  if (!Object.hasOwn(watchlists, next.activeWatchlist)) next.activeWatchlist = Object.keys(watchlists)[0];
  store.write("state", next);
  return true;
}
