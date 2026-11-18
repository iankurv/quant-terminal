// Uploaded modules are parsed here, then evaluated only in their owner's browser.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./store.js";

const USER_ID = /^[a-f0-9-]{36}$/i;
const FILE = /^[a-z0-9][a-z0-9-]{0,63}\.js$/;
const MAX_BYTES = 250000, MAX_FILES = 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "indicator";

function syntaxCheck(code) {
  return new Promise((resolve, reject) => {
    const env = process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const child = spawn(process.execPath, ["--input-type=module", "--check"], {
      env, stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
    });
    let stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 5000);
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    child.stdin.on("error", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      reject(fail(500, "Could not check the script. Please try again."));
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) return reject(fail(400, "The script took too long to check. Try a smaller script."));
      if (status !== 0 && status !== 1) return reject(fail(500, "Could not check the script. Please try again."));
      resolve({ status, stderr });
    });
    child.stdin.end(code);
  });
}

export async function validateUserCustomSource(code) {
  if (typeof code !== "string" || !code.trim()) throw fail(400, "Enter the indicator's JavaScript source.");
  if (Buffer.byteLength(code, "utf8") > MAX_BYTES) throw fail(400, "The script must be 250,000 bytes or smaller.");
  if ((await syntaxCheck(code)).status !== 0) throw fail(400, "The script has a JavaScript syntax error. Check it before saving.");
  // A second default export makes the parser identify a real export, including one hidden by comments or strings in a text search.
  const duplicate = await syntaxCheck(`${code}\nexport default null;\n`);
  if (duplicate.status !== 1 || !/^SyntaxError: (?:Duplicate export of ['"]default['"]|Identifier ['"]\.default['"] has already been declared)/m.test(duplicate.stderr))
    throw fail(400, "The script must export a default indicator: export default { name, calc(bars, params, ta) { ... } }.");
}

export function createUserCustomStore({ dataDir = DATA_DIR } = {}) {
  const base = path.resolve(dataDir);
  function userDirectory(userId) {
    if (typeof userId !== "string" || !USER_ID.test(userId)) throw fail(400, "Invalid user account.");
    return path.join(base, "users", userId.toLowerCase());
  }
  function directory(userId, create = false) {
    const user = userDirectory(userId);
    if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    for (const dir of [path.join(base, "users"), user, path.join(user, "custom")]) {
      let stat;
      try { stat = fs.lstatSync(dir); } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) return null;
        fs.mkdirSync(dir, { mode: 0o700 });
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail(400, "Invalid script storage.");
    }
    return path.join(user, "custom");
  }
  function filename(file) {
    if (typeof file !== "string" || !FILE.test(file)) throw fail(400, "Invalid script filename.");
    return file;
  }
  function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && FILE.test(entry.name)).map((entry) => entry.name).sort();
  }
  function publicError(error, message) {
    return error.status ? error : fail(error.code === "ENOENT" ? 404 : 500, error.code === "ENOENT" ? "Script not found." : message);
  }
  function listUserCustom(userId) {
    try {
      const dir = directory(userId);
      return dir ? files(dir).flatMap((file) => {
        try { return [{ file, id: `custom:${file.slice(0, -3)}`, mtime: fs.statSync(path.join(dir, file)).mtimeMs, error: null }]; }
        catch (error) { if (error.code === "ENOENT") return []; throw error; }
      }) : [];
    } catch (error) { throw publicError(error, "Could not list your scripts."); }
  }
  async function saveUserCustom(userId, input = {}, { overwrite = true, beforeWrite } = {}) {
    userDirectory(userId);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "Provide a script name and JavaScript source.");
    const { name, code } = input;
    if (typeof name !== "string" || !name.trim()) throw fail(400, "Enter a name for this indicator.");
    const file = filename(`${slug(name)}.js`);
    await validateUserCustomSource(code);
    let temporary;
    try {
      const dir = directory(userId, true), full = path.join(dir, file);
      let existing;
      try { existing = fs.lstatSync(full); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw fail(400, "Invalid script storage.");
      if (existing && !overwrite) throw fail(409, "An indicator with this name already exists. Choose another name.");
      // Check after the asynchronous parse so concurrent uploads cannot exceed the quota.
      if (!existing && files(dir).length >= MAX_FILES) throw fail(400, "You can save up to 100 custom indicators. Delete one before adding another.");
      // A pending share can be withdrawn while its syntax check is running.
      beforeWrite?.();
      temporary = path.join(dir, `.${file}.${randomUUID()}.tmp`);
      fs.writeFileSync(temporary, code, { flag: "wx", mode: 0o600 });
      if (overwrite) fs.renameSync(temporary, full);
      else {
        try { fs.linkSync(temporary, full); }
        catch (error) { if (error.code === "EEXIST") throw fail(409, "An indicator with this name already exists. Choose another name."); throw error; }
      }
      return { ok: true, file, id: `custom:${file.slice(0, -3)}` };
    } catch (error) { throw publicError(error, "Could not save your script. Your previous version was kept."); }
    finally { if (temporary) { try { fs.rmSync(temporary, { force: true }); } catch { /* do not replace the original save error */ } } }
  }
  function readUserCustom(userId, file) {
    filename(file);
    let fd;
    try {
      const dir = directory(userId);
      if (!dir) throw fail(404, "Script not found.");
      const full = path.join(dir, file), stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) throw fail(404, "Script not found.");
      fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!fs.fstatSync(fd).isFile()) throw fail(404, "Script not found.");
      return fs.readFileSync(fd, "utf8");
    } catch (error) { throw publicError(error, "Could not read your script."); }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* file contents or the original read error are already available */ } } }
  }
  function deleteUserCustom(userId, file) {
    filename(file);
    try {
      const dir = directory(userId);
      if (!dir) return { ok: true };
      const full = path.join(dir, file);
      let stat;
      try { stat = fs.lstatSync(full); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw fail(400, "Invalid script storage.");
      fs.rmSync(full, { force: true });
      return { ok: true };
    } catch (error) { throw publicError(error, "Could not delete your script."); }
  }
  return { userDirectory, listUserCustom, saveUserCustom, readUserCustom, deleteUserCustom };
}

export const { userDirectory, listUserCustom, saveUserCustom, readUserCustom, deleteUserCustom } = createUserCustomStore();
