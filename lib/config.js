import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Environment variables take precedence; the local file is never served or committed.
export function loadEnv(file = fileURLToPath(new URL("../.env", import.meta.url)), env = process.env) {
  let source;
  try { source = fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || env[match[1]] !== undefined) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "").trim();
    env[match[1]] = value;
  }
}
loadEnv();
