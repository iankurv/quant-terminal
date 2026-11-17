import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createUserCustomStore } from "../lib/user-custom.js";

const code = "export default { name: 'Example', calc() { return {}; } };\n";
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "qt-user-custom-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { ...createUserCustomStore({ dataDir }), dataDir, user: randomUUID(), other: randomUUID() };
}
const status = (expected) => (error) => error.status === expected;

test("custom scripts with the same name are isolated by authenticated user", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.listUserCustom(f.user), []);
  const first = await f.saveUserCustom(f.user, { name: "RSI Example", code });
  assert.deepEqual(first, { ok: true, file: "rsi-example.js", id: "custom:rsi-example" });
  assert.throws(() => f.readUserCustom(f.other, first.file), status(404));
  const secondCode = code.replace("Example", "Other");
  await f.saveUserCustom(f.other, { name: "RSI Example", code: secondCode });
  assert.equal(f.readUserCustom(f.user, first.file), code);
  assert.equal(f.readUserCustom(f.other, first.file), secondCode);
  const list = f.listUserCustom(f.user);
  assert.equal(list.length, 1);
  assert.deepEqual({ ...list[0], mtime: 1 }, { file: first.file, id: first.id, mtime: 1, error: null });
  assert(Number.isFinite(list[0].mtime));
  assert.deepEqual(f.deleteUserCustom(f.user, first.file), { ok: true });
  assert.deepEqual(f.deleteUserCustom(f.user, first.file), { ok: true });
  assert.equal(f.readUserCustom(f.other, first.file), secondCode);
});

test("syntax checks never execute uploaded top-level code or imports", async (t) => {
  const f = fixture(t), marker = path.join(f.dataDir, "executed");
  const malicious = `import fs from 'node:fs';\nimport './nonexistent-private-module.js';\nfs.writeFileSync(${JSON.stringify(marker)}, 'executed');\nwhile (true) {}\nthrow new Error('This must never run');\nexport default { name: 'Danger', calc() { throw new Error('No trial runs'); } };`;
  await f.saveUserCustom(f.user, { name: "Danger", code: malicious });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(f.readUserCustom(f.user, "danger.js"), malicious);
  assert.equal(f.listUserCustom(f.user)[0].error, null);
});

test("invalid JavaScript and missing default exports preserve the previous file", async (t) => {
  const f = fixture(t);
  await f.saveUserCustom(f.user, { name: "Example", code });
  for (const source of ["export default {", "// export default {}\nconst text = 'export default';", "export const something = 1;", "", null]) {
    await assert.rejects(f.saveUserCustom(f.user, { name: "Example", code: source }), (error) => {
      assert.equal(error.status, 400);
      assert(!error.message.includes(f.dataDir));
      assert(!error.message.includes("[stdin]"));
      return true;
    });
    assert.equal(f.readUserCustom(f.user, "example.js"), code);
  }
  assert.deepEqual(fs.readdirSync(path.join(f.userDirectory(f.user), "custom")), ["example.js"]);
});

test("real default exports are recognized and semantic validation stays in the browser", async (t) => {
  const f = fixture(t);
  for (const [index, source] of ["export default 42;", "const def = {}; export { def as default };", "/* comments */\nexport /* comment */ default {};"].entries()) {
    const result = await f.saveUserCustom(f.user, { name: `Variant ${index}`, code: source });
    assert.equal(f.readUserCustom(f.user, result.file), source);
  }
});

test("filenames and user identifiers cannot escape their storage directory", async (t) => {
  const f = fixture(t);
  for (const user of ["../outside", `${f.user}/../${f.other}`, "g".repeat(36), null, {}, ""]) {
    assert.throws(() => f.userDirectory(user), status(400));
    assert.throws(() => f.listUserCustom(user), status(400));
    await assert.rejects(f.saveUserCustom(user, { name: "Example", code }), status(400));
  }
  for (const file of ["../example.js", `${f.other}/example.js`, "%2e%2e%2fexample.js", "a\\b.js", "/example.js", "A.js", "a_b.js", ".hidden.js", "a".repeat(65) + ".js"]) {
    assert.throws(() => f.readUserCustom(f.user, file), status(400));
    assert.throws(() => f.deleteUserCustom(f.user, file), status(400));
  }
  const result = await f.saveUserCustom(f.user, { name: "../../My Indicator! " + "x".repeat(100), code });
  assert.equal(result.file.length, 63);
  assert.match(result.file, /^[a-z0-9][a-z0-9-]{0,63}\.js$/);
  assert.equal(f.userDirectory(f.user.toUpperCase()), f.userDirectory(f.user));
});

test("malformed save requests return a user-facing validation error", async (t) => {
  const f = fixture(t);
  for (const input of [null, [], "code", 3, {}, { name: 4, code }, { name: " ", code }])
    await assert.rejects(f.saveUserCustom(f.user, input), status(400));
  assert.deepEqual(f.listUserCustom(f.user), []);
});

test("script size is limited in UTF-8 bytes before writing", async (t) => {
  const f = fixture(t);
  const exact = code + "/*" + "x".repeat(250000 - Buffer.byteLength(code) - 4) + "*/";
  assert.equal(Buffer.byteLength(exact), 250000);
  await f.saveUserCustom(f.user, { name: "Large", code: exact });
  await assert.rejects(f.saveUserCustom(f.user, { name: "Large", code: exact + "x" }), status(400));
  await assert.rejects(f.saveUserCustom(f.user, { name: "Unicode", code: code + "/*" + "😃".repeat(65000) + "*/" }), status(400));
  assert.equal(f.readUserCustom(f.user, "large.js"), exact);
  assert.equal(f.listUserCustom(f.user).length, 1);
});

test("100-file quota permits replacements and cannot be exceeded by concurrent saves", async (t) => {
  const f = fixture(t), dir = path.join(f.userDirectory(f.user), "custom");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 99; i++) fs.writeFileSync(path.join(dir, `indicator-${i}.js`), code);
  const results = await Promise.allSettled([f.saveUserCustom(f.user, { name: "One", code }), f.saveUserCustom(f.user, { name: "Two", code })]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.find((result) => result.status === "rejected").reason.status, 400);
  assert.equal(f.listUserCustom(f.user).length, 100);
  await f.saveUserCustom(f.user, { name: "Indicator 0", code: "export default {};" });
  assert.equal(f.readUserCustom(f.user, "indicator-0.js"), "export default {};");
  assert.equal(f.listUserCustom(f.user).length, 100);
});

test("symlink files and user directories cannot expose another user's scripts", { skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t);
  await f.saveUserCustom(f.other, { name: "Private", code });
  const dir = path.join(f.userDirectory(f.user), "custom");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(f.userDirectory(f.other), "custom", "private.js"), path.join(dir, "private.js"));
  assert.deepEqual(f.listUserCustom(f.user), []);
  assert.throws(() => f.readUserCustom(f.user, "private.js"), status(404));
  assert.throws(() => f.deleteUserCustom(f.user, "private.js"), status(400));
  await assert.rejects(f.saveUserCustom(f.user, { name: "Private", code }), status(400));
  assert.equal(f.readUserCustom(f.other, "private.js"), code);
  const third = randomUUID();
  fs.symlinkSync(f.userDirectory(f.other), f.userDirectory(third));
  assert.throws(() => f.listUserCustom(third), status(400));
  assert.throws(() => f.readUserCustom(third, "private.js"), status(400));
});
