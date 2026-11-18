import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./store.js";
import { createUserCustomStore, validateUserCustomSource } from "./user-custom.js";

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FILE = /^[a-z0-9][a-z0-9-]{0,63}\.js$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const metadata = ({ code, ...share }) => share;

// Offers stay outside custom/: unaccepted JavaScript must never be auto-imported.
export function createIndicatorShareStore({ dataDir = DATA_DIR, customStore = createUserCustomStore({ dataDir }) } = {}) {
  const base = path.resolve(dataDir);
  const id = (value) => {
    if (typeof value !== "string" || !ID.test(value)) throw fail(400, "Invalid sharing account or identifier.");
    return value.toLowerCase();
  };
  function directory(recipientId, create = false) {
    const user = path.join(base, "users", id(recipientId));
    if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    for (const dir of [path.join(base, "users"), user, path.join(user, "indicator-shares")]) {
      let stat;
      try { stat = fs.lstatSync(dir); } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) return null;
        fs.mkdirSync(dir, { mode: 0o700 });
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail(400, "Invalid indicator sharing storage.");
    }
    return path.join(user, "indicator-shares");
  }
  const entries = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith(".json") && ID.test(name.slice(0, -5)));
  const publicError = (error, message) => error.status ? error : fail(error.code === "ENOENT" ? 404 : 500, error.code === "ENOENT" ? "Shared indicator not found." : message);
  function readShare(recipientId, shareId) {
    recipientId = id(recipientId);
    shareId = id(shareId);
    let descriptor;
    try {
      const dir = directory(recipientId);
      if (!dir) throw fail(404, "Shared indicator not found.");
      const full = path.join(dir, `${shareId}.json`), stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) throw fail(400, "Invalid indicator sharing storage.");
      descriptor = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = fs.fstatSync(descriptor);
      if (!opened.isFile() || opened.size > 2000000) throw fail(500, "Could not read the stored shared indicator.");
      const share = JSON.parse(fs.readFileSync(descriptor, "utf8"));
      if (!share || typeof share !== "object" || Array.isArray(share) || share.id !== shareId || share.recipientId !== recipientId ||
          !ID.test(share.ownerId) || !ID.test(share.sharedById) || typeof share.file !== "string" || !FILE.test(share.file) ||
          typeof share.createdAt !== "string" || !Number.isFinite(Date.parse(share.createdAt)) || typeof share.code !== "string" || Buffer.byteLength(share.code) > 250000)
        throw fail(500, "Could not read the stored shared indicator.");
      return { id: share.id, ownerId: share.ownerId, recipientId: share.recipientId, sharedById: share.sharedById, file: share.file, createdAt: share.createdAt, code: share.code };
    } catch (error) { throw publicError(error, "Could not read the stored shared indicator."); }
    finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }
  function listShares(recipientId) {
    try {
      const dir = directory(recipientId);
      if (!dir) return [];
      return entries(dir).flatMap((file) => {
        try { return [metadata(readShare(recipientId, file.slice(0, -5)))]; }
        catch (error) { if (error.status === 404) return []; throw error; }
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch (error) { throw publicError(error, "Could not list shared indicators."); }
  }
  async function createShare({ ownerId, recipientId, sharedById, file } = {}) {
    ownerId = id(ownerId); recipientId = id(recipientId); sharedById = id(sharedById);
    if (ownerId === recipientId) throw fail(400, "Choose another user to receive the indicator.");
    const code = customStore.readUserCustom(ownerId, file);
    await validateUserCustomSource(code);
    let temporary;
    try {
      const dir = directory(recipientId, true);
      if (entries(dir).length >= 100) throw fail(400, "This user already has 100 pending shared indicators.");
      const share = { id: randomUUID(), ownerId, recipientId, sharedById, file, createdAt: new Date().toISOString(), code };
      temporary = path.join(dir, `.${share.id}.tmp`);
      fs.writeFileSync(temporary, JSON.stringify(share), { flag: "wx", mode: 0o600 });
      fs.linkSync(temporary, path.join(dir, `${share.id}.json`));
      return metadata(share);
    } catch (error) { throw publicError(error, "Could not share the indicator."); }
    finally { if (temporary) { try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the sharing result */ } } }
  }
  function deleteShare(recipientId, shareId) {
    const share = readShare(recipientId, shareId);
    try {
      fs.unlinkSync(path.join(directory(recipientId), `${share.id}.json`));
      return { ok: true };
    } catch (error) { throw publicError(error, "Could not remove the shared indicator."); }
  }
  async function acceptShare(recipientId, shareId, input) {
    const share = readShare(recipientId, shareId);
    const saved = await customStore.saveUserCustom(recipientId, { name: input?.name, code: share.code }, {
      overwrite: false,
      beforeWrite: () => readShare(recipientId, shareId),
    });
    try { deleteShare(recipientId, shareId); }
    catch (error) {
      customStore.deleteUserCustom(recipientId, saved.file);
      throw error;
    }
    return saved;
  }
  return { listShares, readShare, createShare, deleteShare, acceptShare };
}
