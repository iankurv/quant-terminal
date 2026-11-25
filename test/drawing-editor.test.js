import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = { LightweightCharts: {} };
const { App } = await import("../public/js/app.js");

function fixture(type = "trend") {
  const drawing = { id: "saved-drawing", type, points: [{ time: 10.123456, price: 100, anchor: "first" }, { time: 70, price: 110 }], color: "#123456", extra: "kept" };
  if (type === "text") {
    drawing.points.length = 1;
    drawing.text = '<script>alert("saved note")</script>';
  }
  if (type === "long" || type === "short") drawing.rr = 2;
  const app = new App(), fields = new Map(), writes = [], notices = [];
  let updates = 0, closed = 0, markup = "";
  const pane = { cfg: { symbol: "US:SPY" }, drawings: { selected: drawing, items: [drawing], update() { updates++; } } };
  app.panes = [pane]; app.active = pane;
  for (let i = 0; i < drawing.points.length; i++) {
    fields.set(`[data-drawing-time="${i}"]`, { value: new Date(drawing.points[i].time * 1000).toISOString().slice(0, -1), focus() {} });
    fields.set(`[data-drawing-price="${i}"]`, { value: String(drawing.points[i].price) });
  }
  fields.set("[data-drawing-color]", { value: drawing.color });
  fields.set("[data-drawing-error]", { textContent: "" });
  fields.set("[data-drawing-cancel]", {});
  fields.set("#drawingEditForm", { reportValidity: () => true });
  if (type === "text") fields.set("[data-drawing-text]", { value: drawing.text });
  if (drawing.rr) fields.set("[data-drawing-rr]", { value: String(drawing.rr) });
  const card = { querySelector: (selector) => fields.get(selector) || null };
  app.modal = (title, body) => { markup = body; return card; };
  app.closeModal = () => { closed++; };
  app.toast = (message) => { notices.push(message); };
  app.saveDrawings = (symbol, items) => { writes.push({ symbol, items: structuredClone(items) }); };
  const open = () => app.editSelectedDrawing();
  const submit = () => fields.get("#drawingEditForm").onsubmit({ preventDefault() {} });
  return { app, pane, drawing, fields, writes, notices, open, submit, updates: () => updates, closed: () => closed, markup: () => markup };
}

test("drawing editor saves coordinates and color in place while preserving unchanged timestamp precision and extra fields", () => {
  const f = fixture(); f.open();
  f.fields.get('[data-drawing-price="0"]').value = "125.25";
  f.fields.get('[data-drawing-time="1"]').value = "1970-01-01T00:02:00";
  f.fields.get("[data-drawing-color]").value = "#abcdef";
  f.submit();
  assert.equal(f.drawing.points[0].time, 10.123456);
  assert.equal(f.drawing.points[0].price, 125.25);
  assert.equal(f.drawing.points[0].anchor, "first");
  assert.equal(f.drawing.points[1].time, 120);
  assert.equal(f.drawing.color, "#abcdef");
  assert.equal(f.drawing.extra, "kept");
  assert.equal(f.pane.drawings.items[0], f.drawing);
  assert.deepEqual(f.writes, [{ symbol: "US:SPY", items: [f.drawing] }]);
  assert.equal(f.updates(), 1); assert.equal(f.closed(), 1);
});

test("cancel does not change an existing note and its text is escaped in the editor", () => {
  const f = fixture("text"), before = structuredClone(f.drawing); f.open();
  assert.match(f.markup(), /&lt;script&gt;/);
  assert.doesNotMatch(f.markup(), /<script>/);
  f.fields.get("[data-drawing-text]").value = "Unapplied change";
  f.fields.get('[data-drawing-price="0"]').value = "150";
  f.fields.get("[data-drawing-cancel]").onclick();
  assert.deepEqual(f.drawing, before);
  assert.equal(f.writes.length, 0); assert.equal(f.updates(), 0); assert.equal(f.closed(), 1);
});

test("opening the editor cancels an active pointer preview before reading its coordinates", () => {
  const f = fixture(), original = structuredClone(f.drawing.points);
  f.drawing.points[0].price = 500;
  f.pane.drawingDrag = {};
  f.pane.finishDrawingDrag = (commit) => {
    assert.equal(commit, false);
    f.drawing.points = original;
    f.pane.drawingDrag = null;
  };
  f.open();
  assert.equal(f.pane.drawingDrag, null);
  assert.match(f.markup(), /data-drawing-price="0"[^>]*value="100"/);
  assert.equal(f.writes.length, 0);
});

test("invalid coordinates, blank notes, colors and nonpositive risk ratios cannot partially change a drawing", () => {
  const cases = [
    ["trend", '[data-drawing-price="0"]', "", /valid time and price/],
    ["trend", '[data-drawing-price="0"]', "Infinity", /valid time and price/],
    ["trend", '[data-drawing-time="1"]', "not-a-date", /valid time and price/],
    ["trend", "[data-drawing-color]", "red", /valid color/],
    ["text", "[data-drawing-text]", "  ", /note text/],
    ["long", "[data-drawing-rr]", "0", /greater than zero/],
    ["short", "[data-drawing-rr]", "-1", /greater than zero/],
    ["long", "[data-drawing-rr]", "Infinity", /greater than zero/],
  ];
  for (const [type, selector, value, message] of cases) {
    const f = fixture(type), before = structuredClone(f.drawing); f.open();
    f.fields.get('[data-drawing-price="0"]').value = "123";
    f.fields.get(selector).value = value;
    f.submit();
    assert.match(f.fields.get("[data-drawing-error]").textContent, message);
    assert.deepEqual(f.drawing, before);
    assert.equal(f.writes.length, 0); assert.equal(f.closed(), 0); assert.equal(f.updates(), 0);
  }
  const native = fixture(), before = structuredClone(native.drawing); native.open();
  native.fields.get("#drawingEditForm").reportValidity = () => false;
  native.submit();
  assert.deepEqual(native.drawing, before); assert.equal(native.writes.length, 0);
});

test("note text and position reward/risk edits persist through the normal drawing save", () => {
  const note = fixture("text"); note.open();
  note.fields.get("[data-drawing-text]").value = "Updated <note>"; note.submit();
  assert.equal(note.drawing.text, "Updated <note>");
  assert.equal(note.writes[0].items[0].text, "Updated <note>");
  const position = fixture("long"); position.open();
  position.fields.get("[data-drawing-rr]").value = "3.5"; position.submit();
  assert.equal(position.drawing.rr, 3.5);
  assert.equal(position.writes[0].items[0].rr, 3.5);
});

test("an editor cannot save into a different symbol, replaced drawing or removed layout pane", () => {
  const changes = [
    (f) => { f.pane.cfg.symbol = "US:QQQ"; },
    (f) => { f.pane.drawings.items = [structuredClone(f.drawing)]; },
    (f) => { f.app.panes = []; },
    (f) => { f.drawing.points.push({ time: 120, price: 120 }); },
  ];
  for (const change of changes) {
    const f = fixture(); f.open(); change(f);
    const before = structuredClone(f.drawing);
    f.fields.get('[data-drawing-price="0"]').value = "222"; f.submit();
    assert.match(f.fields.get("[data-drawing-error]").textContent, /chart or drawing changed/);
    assert.deepEqual(f.drawing, before);
    assert.equal(f.writes.length, 0); assert.equal(f.closed(), 0);
  }
});

test("the edit command requires a selected manual drawing", () => {
  for (const selected of [null, { id: "indicator-arrow", points: [] }]) {
    const f = fixture(); f.pane.drawings.selected = selected; f.open();
    assert.deepEqual(f.notices, ["Click a drawing first to select it."]);
    assert.equal(f.markup(), ""); assert.equal(f.writes.length, 0);
  }
});

test("Enter edits the selected drawing while text fields, open modals and modified shortcuts retain their normal keys", (t) => {
  const original = globalThis.document;
  t.after(() => { globalThis.document = original; });
  const app = new App();
  let listener, edits = 0, modalOpen = false;
  globalThis.document = {
    activeElement: { tagName: "BODY" },
    addEventListener(event, callback) { assert.equal(event, "keydown"); listener = callback; },
    querySelector(selector) { assert.equal(selector, "#modal"); return { classList: { contains: () => !modalOpen } }; },
  };
  app.active = { drawings: { selected: { id: "drawing" } } };
  app.editSelectedDrawing = () => { edits++; };
  app.bindKeys();
  let prevented = 0;
  const enter = (extra = {}) => listener({ key: "Enter", preventDefault() { prevented++; }, ...extra });
  enter(); assert.equal(edits, 1); assert.equal(prevented, 1);
  globalThis.document.activeElement.tagName = "INPUT"; enter();
  globalThis.document.activeElement.tagName = "BODY"; modalOpen = true; enter();
  modalOpen = false; enter({ ctrlKey: true }); enter({ altKey: true }); enter({ metaKey: true });
  app.active.drawings.selected = null; enter();
  assert.equal(edits, 1); assert.equal(prevented, 1);
});
