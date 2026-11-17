import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCustomSource } from "../public/js/indicator-validation.js";
import { BY_ID, INDICATORS } from "../public/lib/indicators.js";

function urls(t) {
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  const blobs = [], revoked = [];
  URL.createObjectURL = (blob) => { blobs.push(blob); return `blob:preview-${blobs.length}`; };
  URL.revokeObjectURL = (url) => revoked.push(url);
  t.after(() => { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });
  return { blobs, revoked };
}

test("browser preview validates registry defaults without registering the script", async (t) => {
  const f = urls(t), before = [...INDICATORS], known = BY_ID.rsi;
  const source = "export default { name: 'Preview' };";
  const definition = { id: "rsi", name: "Preview", calc: (bars) => ({ value: bars.map((bar) => bar.close) }) };
  const result = await validateCustomSource(source, async (url) => {
    assert.equal(url, "blob:preview-1");
    assert.equal(await f.blobs[0].text(), source);
    assert.equal(f.blobs[0].type, "text/javascript");
    return { default: definition };
  });
  assert.equal(result.calc, definition.calc);
  assert.equal(result.overlay, true);
  assert.equal(result.group, "Custom");
  assert.deepEqual(result.inputs, []);
  assert.deepEqual(result.outputs, [{ key: "value", label: "Preview", kind: "line", color: "#ff9800" }]);
  assert.deepEqual(INDICATORS, before);
  assert.equal(BY_ID.rsi, known);
  assert.deepEqual(f.revoked, ["blob:preview-1"]);
});

test("invalid indicator semantics are refused and the preview URL is revoked", async (t) => {
  const f = urls(t), before = [...INDICATORS];
  const invalid = [
    {},
    { name: "Missing calc" },
    { name: "Short output", calc: () => ({ value: [1] }) },
    { name: "Broken drawings", outputs: [], calc: () => ({ drawings: [{ type: "arrow", points: [] }] }) },
  ];
  for (const definition of invalid)
    await assert.rejects(validateCustomSource("invalid source", async () => ({ default: definition })), /doesn't follow the format/);
  assert.equal(f.revoked.length, invalid.length);
  assert.deepEqual(INDICATORS, before);
});

test("a module parse or import failure revokes its preview URL and keeps the registry", async (t) => {
  const f = urls(t), before = [...INDICATORS];
  await assert.rejects(validateCustomSource("export default {", async () => { throw new SyntaxError("Unexpected end of input"); }), /Unexpected end of input/);
  assert.deepEqual(f.revoked, ["blob:preview-1"]);
  assert.deepEqual(INDICATORS, before);
});
