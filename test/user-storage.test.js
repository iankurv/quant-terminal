import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qt-user-storage-"));
process.env.QT_DATA_DIR = directory;
const store = await import("../lib/store.js");
const { initializeUserStorage } = await import("../lib/user-storage.js");
const { loadEnv } = await import("../lib/config.js");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

test("concurrent asynchronous storage scopes cannot read or overwrite another account", async () => {
  const first = randomUUID(), second = randomUUID();
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  store.write("state", { owner: "legacy" });
  const pending = store.withUser(first, async () => {
    await ready;
    assert.equal(store.currentUserId(), first);
    store.write("state", { owner: "first" });
  });
  await store.withUser(second, async () => {
    store.write("state", { owner: "second" });
    release();
    await pending;
    assert.deepEqual(store.read("state"), { owner: "second" });
  });
  assert.deepEqual(store.withUser(first, () => store.read("state")), { owner: "first" });
  assert.deepEqual(store.read("state"), { owner: "legacy" });
  assert.equal(store.currentUserId(), null);
  assert.throws(() => store.withUser("../other", () => {}), /Invalid user/);
});

test("only the designated owner inherits the legacy workspace and copying never replaces saved changes", () => {
  const owner = { id: randomUUID(), email: "owner@gmail.com" };
  const member = { id: randomUUID(), email: "member@gmail.com" };
  const custom = path.join(directory, "legacy-custom");
  fs.mkdirSync(custom);
  fs.writeFileSync(path.join(custom, "my-indicator.js"), "export default { name: 'Legacy' };");
  store.write("state", { privateLayout: "legacy" });
  store.write("chart-layouts", [{ id: "legacy-saved" }]);
  const options = { ownerEmail: "OWNER@gmail.com", customDirectory: custom };
  initializeUserStorage(member, options);
  assert.equal(store.withUser(member.id, () => store.read("state", null)), null);
  assert.equal(fs.existsSync(path.join(store.userDataDir(member.id), "custom", "my-indicator.js")), false);
  initializeUserStorage(owner, options);
  assert.deepEqual(store.withUser(owner.id, () => store.read("state")), { privateLayout: "legacy" });
  assert.match(fs.readFileSync(path.join(store.userDataDir(owner.id), "custom", "my-indicator.js"), "utf8"), /Legacy/);
  store.withUser(owner.id, () => store.write("state", { privateLayout: "changed" }));
  initializeUserStorage(owner, options);
  assert.deepEqual(store.withUser(owner.id, () => store.read("state")), { privateLayout: "changed" });
  assert.deepEqual(store.read("state"), { privateLayout: "legacy" });
});

test("local environment loading preserves explicit settings and never evaluates secret values", () => {
  const file = path.join(directory, "settings.env");
  fs.writeFileSync(file, '# ignored\nGOOGLE_CLIENT_ID="file-client"\nGOOGLE_CLIENT_SECRET=\'literal $(not-a-command)\'\nQT_APP_ORIGIN=http://localhost:3777 # comment\nexport QT_AUTH_MODE=google\n');
  const env = { GOOGLE_CLIENT_ID: "explicit-client" };
  loadEnv(file, env);
  assert.deepEqual(env, { GOOGLE_CLIENT_ID: "explicit-client", GOOGLE_CLIENT_SECRET: "literal $(not-a-command)", QT_APP_ORIGIN: "http://localhost:3777", QT_AUTH_MODE: "google" });
});
