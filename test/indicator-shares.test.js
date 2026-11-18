import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createUserCustomStore } from "../lib/user-custom.js";
import { createIndicatorShareStore } from "../lib/indicator-shares.js";

const code = "export default { name: 'Example', calc() { return {}; } };\n";
const status = (expected) => (error) => error.status === expected;
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "qt-indicator-shares-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const customStore = createUserCustomStore({ dataDir });
  const ownerId = randomUUID(), recipientId = randomUUID(), sharedById = randomUUID();
  const shares = createIndicatorShareStore({ dataDir, customStore });
  return { ...shares, dataDir, customStore, ownerId, recipientId, sharedById, offer: async (source = code) => {
    await customStore.saveUserCustom(ownerId, { name: "Example", code: source });
    return shares.createShare({ ownerId, recipientId, sharedById, file: "example.js" });
  } };
}

test("pending shares are private snapshots, survive restart, and become independent copies only after acceptance", async (t) => {
  const f = fixture(t), share = await f.offer();
  assert.equal(share.code, undefined);
  assert.deepEqual(f.customStore.listUserCustom(f.recipientId), []);
  assert.deepEqual(f.listShares(f.recipientId), [share]);
  await f.customStore.saveUserCustom(f.ownerId, { name: "Example", code: code.replace("Example", "Changed") });
  const restarted = createIndicatorShareStore({ dataDir: f.dataDir });
  assert.equal(restarted.readShare(f.recipientId, share.id).code, code);
  const saved = await restarted.acceptShare(f.recipientId, share.id, { name: "Shared example" });
  assert.equal(saved.file, "shared-example.js");
  assert.equal(f.customStore.readUserCustom(f.recipientId, saved.file), code);
  assert.match(f.customStore.readUserCustom(f.ownerId, "example.js"), /Changed/);
  assert.deepEqual(f.listShares(f.recipientId), []);
  assert.throws(() => f.deleteShare(f.recipientId, share.id), status(404));
  assert.equal(f.customStore.readUserCustom(f.recipientId, saved.file), code);
});

test("sharing and accepting parse source without executing top-level code or imports", async (t) => {
  const f = fixture(t), marker = path.join(f.dataDir, "executed");
  const source = `import fs from 'node:fs'; import './missing.js'; fs.writeFileSync(${JSON.stringify(marker)}, 'bad'); while (true) {}\n${code}`;
  const share = await f.offer(source);
  assert.equal(f.readShare(f.recipientId, share.id).code, source);
  await f.acceptShare(f.recipientId, share.id, { name: "Never run here" });
  assert.equal(fs.existsSync(marker), false);
});

test("recipient ownership and all path inputs are validated", async (t) => {
  const f = fixture(t), share = await f.offer();
  assert.deepEqual(f.listShares(f.ownerId), []);
  assert.throws(() => f.readShare(f.ownerId, share.id), status(404));
  assert.throws(() => f.deleteShare(f.ownerId, share.id), status(404));
  await assert.rejects(f.acceptShare(f.ownerId, share.id, { name: "Stolen" }), status(404));
  for (const invalid of ["../outside", "../" + share.id, "", null, {}, `${share.id}/more`]) {
    assert.throws(() => f.listShares(invalid), status(400));
    assert.throws(() => f.readShare(f.recipientId, invalid), status(400));
    assert.throws(() => f.deleteShare(f.recipientId, invalid), status(400));
    await assert.rejects(f.acceptShare(f.recipientId, invalid, { name: "Invalid" }), status(400));
  }
  await assert.rejects(f.createShare({ ...f, file: "../example.js" }), status(400));
  await assert.rejects(f.createShare({ ...f, recipientId: f.ownerId, file: "example.js" }), status(400));
  await assert.rejects(f.createShare({ ...f, file: "missing.js" }), status(404));
});

test("name conflicts preserve both private scripts and pending shares, including concurrent copies", async (t) => {
  const f = fixture(t), share = await f.offer();
  const privateCode = code.replace("Example", "Private");
  await f.customStore.saveUserCustom(f.recipientId, { name: "Existing", code: privateCode });
  await assert.rejects(f.acceptShare(f.recipientId, share.id, { name: "Existing" }), status(409));
  assert.equal(f.customStore.readUserCustom(f.recipientId, "existing.js"), privateCode);
  assert.equal(f.listShares(f.recipientId).length, 1);
  const attempts = await Promise.allSettled([
    f.customStore.saveUserCustom(f.recipientId, { name: "Same", code }, { overwrite: false }),
    f.customStore.saveUserCustom(f.recipientId, { name: "Same", code: privateCode }, { overwrite: false }),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.find((result) => result.status === "rejected").reason.status, 409);
  assert(!fs.readdirSync(path.join(f.customStore.userDirectory(f.recipientId), "custom")).some((file) => file.endsWith(".tmp")));
});

test("a withdrawn share cannot be accepted during an asynchronous syntax check", async (t) => {
  const f = fixture(t), share = await f.offer();
  const accepting = f.acceptShare(f.recipientId, share.id, { name: "Withdrawn" });
  f.deleteShare(f.recipientId, share.id);
  await assert.rejects(accepting, status(404));
  assert.deepEqual(f.customStore.listUserCustom(f.recipientId), []);
});

test("concurrent acceptance installs one copy of an offer", async (t) => {
  const f = fixture(t), share = await f.offer();
  const attempts = await Promise.allSettled([
    f.acceptShare(f.recipientId, share.id, { name: "First" }),
    f.acceptShare(f.recipientId, share.id, { name: "Second" }),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.find((result) => result.status === "rejected").reason.status, 404);
  assert.equal(f.customStore.listUserCustom(f.recipientId).length, 1);
  assert.deepEqual(f.listShares(f.recipientId), []);
});

test("pending-share and indicator quotas do not lose offers or overwrite existing files", async (t) => {
  const f = fixture(t), share = await f.offer(), dir = path.join(f.customStore.userDirectory(f.recipientId), "indicator-shares");
  const snapshot = f.readShare(f.recipientId, share.id);
  for (let i = 1; i < 100; i++) {
    const id = randomUUID();
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...snapshot, id }));
  }
  await assert.rejects(f.createShare({ ...f, file: "example.js" }), status(400));
  const customDir = path.join(f.customStore.userDirectory(f.recipientId), "custom");
  fs.mkdirSync(customDir);
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(customDir, `example-${i}.js`), code);
  await assert.rejects(f.acceptShare(f.recipientId, share.id, { name: "Overflow" }), status(400));
  assert.equal(f.listShares(f.recipientId).length, 100);
  assert.equal(f.customStore.listUserCustom(f.recipientId).length, 100);
});

test("corrupt and symlinked share storage fails closed without deleting the snapshot", async (t) => {
  const f = fixture(t), share = await f.offer(), dir = path.join(f.customStore.userDirectory(f.recipientId), "indicator-shares");
  const full = path.join(dir, `${share.id}.json`), valid = fs.readFileSync(full, "utf8");
  fs.writeFileSync(full, "{");
  assert.throws(() => f.listShares(f.recipientId), status(500));
  await assert.rejects(f.acceptShare(f.recipientId, share.id, { name: "Broken" }), status(500));
  assert.equal(fs.readFileSync(full, "utf8"), "{");
  fs.writeFileSync(full, valid);
  const elsewhere = path.join(f.dataDir, "elsewhere.json");
  fs.renameSync(full, elsewhere);
  fs.symlinkSync(elsewhere, full);
  assert.throws(() => f.readShare(f.recipientId, share.id), status(400));
  assert.throws(() => f.deleteShare(f.recipientId, share.id), status(400));
  assert.equal(fs.readFileSync(elsewhere, "utf8"), valid);
  fs.unlinkSync(full);
  fs.rmdirSync(dir);
  fs.symlinkSync(path.dirname(elsewhere), dir);
  assert.throws(() => f.listShares(f.recipientId), status(400));
});
