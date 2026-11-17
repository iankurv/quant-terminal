// Everything you save (layouts, watchlists, drawings, alerts, paper account) lives in ./data as
// plain JSON files you own. Writes go to a temp file first so a crash can't corrupt them.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.QT_DATA_DIR || path.join(root, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const scope = new AsyncLocalStorage();
export const currentUserId = () => scope.getStore() || null;
export function userDataDir(id) {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new Error("Invalid user storage identifier");
  return path.join(DATA_DIR, "users", id);
}
export const currentDataDir = () => currentUserId() ? userDataDir(currentUserId()) : DATA_DIR;
export function withUser(id, action) {
  userDataDir(id);
  return scope.run(id, action);
}

export function read(name, fallback) {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(currentDataDir(), `${name}.json`), "utf8"),
    );
  } catch {
    return fallback;
  }
}

export function write(name, value) {
  const directory = currentDataDir();
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows refuses to rename over a file that antivirus or the indexer has open.
    // Fall back to writing in place rather than losing the save.
    if (!["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
    fs.writeFileSync(file, text);
    fs.rmSync(tmp, { force: true });
  }
}
