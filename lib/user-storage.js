import fs from "node:fs";
import path from "node:path";
import * as store from "./store.js";

// Only the configured installation owner inherits the existing single-user workspace.
export function initializeUserStorage(user, { ownerEmail = process.env.QT_OWNER_EMAIL || "", customDirectory } = {}) {
  const directory = store.userDataDir(user.id);
  const marker = path.join(directory, "account.json");
  if (fs.existsSync(marker)) return;
  fs.mkdirSync(directory, { recursive: true });
  const owner = ownerEmail && user.email.toLowerCase() === ownerEmail.trim().toLowerCase();
  if (owner) {
    for (const name of ["state.json", "chart-layouts.json", "alerts.json", "alert-log.json"]) {
      const source = path.join(store.DATA_DIR, name), target = path.join(directory, name);
      if (fs.existsSync(source) && !fs.existsSync(target)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    }
    for (const [source, name] of [[path.join(store.DATA_DIR, "imports"), "imports"], [customDirectory, "custom"]]) {
      if (!source || !fs.existsSync(source)) continue;
      const target = path.join(directory, name);
      fs.mkdirSync(target, { recursive: true });
      for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        if (!entry.isFile() || !(name === "custom" ? /^[a-z0-9][a-z0-9-]{0,63}\.js$/ : /^[A-Z0-9_]+\.csv$/).test(entry.name)) continue;
        if (!fs.existsSync(path.join(target, entry.name))) fs.copyFileSync(path.join(source, entry.name), path.join(target, entry.name), fs.constants.COPYFILE_EXCL);
      }
    }
  }
  fs.writeFileSync(marker, JSON.stringify({ initializedAt: new Date().toISOString(), importedLegacyWorkspace: !!owner }), { flag: "wx" });
}
