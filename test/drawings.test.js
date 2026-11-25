import { test } from "node:test";
import assert from "node:assert/strict";
import { DrawingLayer } from "../public/js/drawings.js";

globalThis.window = { LightweightCharts: {} };
const { ChartPane } = await import("../public/js/chart.js");
const { App } = await import("../public/js/app.js");

const drawing = (type, points, extra = {}) => ({ id: `${type}-test`, type, points: points.map(([time, price]) => ({ time, price })), ...extra });

function layerFixture(items = []) {
  const pane = {
    app: { tool: "cursor" },
    timeToX: (time) => time,
    chart: { timeScale: () => ({ width: () => 500 }), panes: () => [{ getHeight: () => 350 }] },
  };
  const layer = new DrawingLayer(pane);
  layer.attached({ series: { priceToCoordinate: (price) => price }, requestUpdate() {} });
  layer.setItems(items);
  return layer;
}

test("a saved drawing can be picked by its body or its individual control points", () => {
  const item = drawing("trend", [[50, 50], [200, 200]]), layer = layerFixture([item]);
  assert.deepEqual(layer.pick(52, 51), { item, pointIndex: 0 });
  assert.deepEqual(layer.pick(198, 201), { item, pointIndex: 1 });
  assert.deepEqual(layer.pick(125, 125), { item, pointIndex: null });
  assert.equal(layer.pick(400, 30), null);
});

test("horizontal and vertical lines remain selectable when their anchor is off screen", () => {
  const horizontal = drawing("hline", [[-400, 80]]), vertical = drawing("vline", [[80, -400]]);
  assert.deepEqual(layerFixture([horizontal]).pick(250, 82), { item: horizontal, pointIndex: null });
  assert.deepEqual(layerFixture([vertical]).pick(82, 250), { item: vertical, pointIndex: null });
});

test("the second parallel-channel boundary and its third control point are editable", () => {
  const item = drawing("channel", [[50, 50], [200, 80], [100, 150]]), layer = layerFixture([item]);
  assert.deepEqual(layer.pick(125, 155), { item, pointIndex: null });
  assert.deepEqual(layer.pick(100, 150), { item, pointIndex: 2 });
});

test("Fibonacci extension levels can be selected beyond the original anchor rectangle", () => {
  const item = drawing("fib", [[50, 140], [200, 240]]), layer = layerFixture([item]);
  assert.deepEqual(layer.pick(125, 240 + (140 - 240) * 1.618), { item, pointIndex: null });
});

test("position drawings include their complete target and stop regions in selection", () => {
  for (const [type, targetY] of [["long", 290], ["short", 70]]) {
    const item = drawing(type, [[50, 180], [200, 220]], { rr: 3 }), layer = layerFixture([item]);
    assert.deepEqual(layer.pick(125, targetY), { item, pointIndex: null }, type);
  }
});

test("filled drawing regions and the visible text label can be picked without hitting an anchor", () => {
  for (const type of ["rect", "measure"]) {
    const item = drawing(type, [[50, 50], [200, 200]]);
    assert.deepEqual(layerFixture([item]).pick(125, 125), { item, pointIndex: null }, type);
  }
  const note = drawing("text", [[50, 100]], { text: "An editable note that is wider than 120 pixels" }), layer = layerFixture([note]);
  assert.deepEqual(layer.pick(200, 100), { item: note, pointIndex: null });
  assert.equal(layer.pick(200, 150), null);
});

test("indicator-generated drawings cannot be selected or changed as manual drawings", () => {
  const layer = layerFixture();
  layer.indicatorItems = [drawing("trend", [[50, 50], [200, 200]])];
  assert.equal(layer.pick(125, 125), null);
  assert.ok(layer.hitTest(125, 125) == null);
});

test("the chart primitive returns hover metadata instead of leaking a raw drawing as its hit result", () => {
  const layer = layerFixture([drawing("trend", [[50, 50], [200, 200]])]);
  const hover = layer.hitTest(125, 125);
  assert.equal(typeof hover.externalId, "string");
  assert.equal(hover.zOrder, "top");
  assert.equal(typeof hover.cursorStyle, "string");
  assert.equal(hover.points, undefined);
  assert.ok(layer.hitTest(400, 30) == null);
});

function pointerFixture(item, logarithmic = false) {
  const options = { handleScroll: true, handleScale: true }, saves = [], captured = new Set();
  const app = new App();
  app.settings = {};
  app.state = { drawings: {} };
  app.persist = () => {};
  app.setActive = (pane) => { app.active = pane; };
  app.saveDrawings = (symbol, items) => {
    saves.push({ symbol, items: structuredClone(items) });
    App.prototype.saveDrawings.call(app, symbol, items);
  };
  const scale = { width: () => 500, coordinateToLogical: (x) => x / 100, logicalToCoordinate: (logical) => logical * 100 };
  const main = {
    priceToCoordinate: (price) => logarithmic ? Math.log(price) * 50 : price,
    coordinateToPrice: (y) => logarithmic ? Math.exp(y / 50) : y,
  };
  const pane = Object.assign(Object.create(ChartPane.prototype), {
    app, cfg: { symbol: "US:SPY", tf: "1D" }, times: [0, 100, 200, 300, 400, 500], main,
    chartEl: {
      style: { cursor: "" },
      closest: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 560, height: 450 }),
      setPointerCapture: (id) => captured.add(id),
      hasPointerCapture: (id) => captured.has(id),
      releasePointerCapture: (id) => captured.delete(id),
    },
    chart: {
      timeScale: () => scale,
      panes: () => [{ getHeight: () => 350 }],
      options: () => options,
      applyOptions(next) { Object.assign(options, next); },
    },
  });
  pane.drawings = new DrawingLayer(pane);
  pane.drawings.attached({ series: main, requestUpdate() {} });
  pane.drawings.setItems([item]);
  app.panes = [pane];
  app.active = pane;
  App.prototype.saveDrawings.call(app, pane.cfg.symbol, pane.drawings.items);
  function event(x, y, extra = {}) {
    return {
      pointerId: 7, button: 0, buttons: 1, isPrimary: true, pointerType: "mouse",
      clientX: x + 10, clientY: y + 20,
      target: pane.chartEl,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; },
      ...extra,
    };
  }
  return { pane, app, item, saves, options, captured, event };
}

test("dragging a saved endpoint changes only that point and saves once after pointer release", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]], { color: "#ff8800" }));
  const down = f.event(50, 50);
  f.pane.onDrawingPointerDown(down);
  assert.equal(down.defaultPrevented, true);
  assert.equal(f.captured.has(7), true);
  assert.equal(f.options.handleScroll, false);
  assert.equal(f.options.handleScale, false);
  f.pane.onDrawingPointerMove(f.event(80, 90));
  assert.deepEqual(f.item.points, [{ time: 80, price: 90 }, { time: 200, price: 200 }]);
  assert.equal(f.saves.length, 0);
  f.pane.onDrawingPointerUp(f.event(80, 90, { buttons: 0 }));
  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.saves[0], { symbol: "US:SPY", items: [f.item] });
  assert.equal(f.item.color, "#ff8800");
  assert.equal(f.captured.size, 0);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
  f.pane.onDrawingPointerUp(f.event(80, 90, { buttons: 0 }));
  assert.equal(f.saves.length, 1);
});

test("dragging a drawing body moves all points, persists it, and synchronizes another chart of the same symbol", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  const same = { cfg: { symbol: "US:SPY" }, drawings: layerFixture() };
  const other = { cfg: { symbol: "US:QQQ" }, drawings: layerFixture() };
  f.app.panes.push(same, other);
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerMove(f.event(145, 135));
  for (const [i, expected] of [70, 220].entries()) assert.ok(Math.abs(f.item.points[i].time - expected) < 1e-9);
  assert.deepEqual(f.item.points.map((p) => p.price), [60, 210]);
  assert.deepEqual(f.app.state.drawings["US:SPY"][0].points, [{ time: 50, price: 50 }, { time: 200, price: 200 }]);
  assert.equal(f.saves.length, 0);
  f.pane.onDrawingPointerUp(f.event(145, 135, { buttons: 0 }));
  assert.deepEqual(JSON.parse(JSON.stringify(f.app.state.drawings["US:SPY"])), [f.item]);
  assert.deepEqual(JSON.parse(JSON.stringify(same.drawings.items)), [f.item]);
  assert.notEqual(same.drawings.items[0], f.item);
  assert.deepEqual(other.drawings.items, []);
});

test("body dragging respects logarithmic price coordinates instead of adding a linear price delta", () => {
  const f = pointerFixture(drawing("trend", [[50, Math.exp(2)], [200, Math.exp(4)]]), true);
  f.pane.onDrawingPointerDown(f.event(125, 150));
  f.pane.onDrawingPointerMove(f.event(145, 175));
  f.pane.onDrawingPointerUp(f.event(145, 175, { buttons: 0 }));
  assert.equal(f.saves.length, 1);
  assert.ok(Math.abs(f.item.points[0].price - Math.exp(2.5)) < 1e-10);
  assert.ok(Math.abs(f.item.points[1].price - Math.exp(4.5)) < 1e-10);
  for (const [i, expected] of [70, 220].entries()) assert.ok(Math.abs(f.item.points[i].time - expected) < 1e-9);
});

test("canceling a drawing drag restores its original coordinates and chart interaction without saving", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  const original = structuredClone(f.item.points);
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerMove(f.event(145, 135));
  f.pane.onDrawingPointerCancel(f.event(145, 135));
  assert.deepEqual(f.item.points, original);
  assert.equal(f.saves.length, 0);
  assert.equal(f.captured.size, 0);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
});

test("selecting without moving does not rewrite a saved drawing", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerUp(f.event(125, 125, { buttons: 0 }));
  assert.equal(f.pane.drawings.selected, f.item);
  assert.equal(f.saves.length, 0);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
});

test("empty plot clicks, non-primary buttons and indicator-pane clicks keep normal chart panning", () => {
  for (const [x, y, extra] of [[400, 20, {}], [125, 125, { button: 2 }], [125, 125, { isPrimary: false }], [125, 400, {}]]) {
    const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
    const down = f.event(x, y, extra);
    f.pane.onDrawingPointerDown(down);
    assert.equal(down.defaultPrevented, undefined);
    assert.equal(f.captured.size, 0);
    assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
    assert.equal(f.saves.length, 0);
  }
});

test("an unrelated pointer cannot move, finish or cancel another pointer's drawing edit", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  f.pane.onDrawingPointerDown(f.event(50, 50));
  f.pane.onDrawingPointerMove(f.event(80, 90, { pointerId: 8 }));
  f.pane.onDrawingPointerUp(f.event(80, 90, { pointerId: 8, buttons: 0 }));
  f.pane.onDrawingPointerCancel(f.event(80, 90, { pointerId: 8 }));
  assert.deepEqual(f.item.points, [{ time: 50, price: 50 }, { time: 200, price: 200 }]);
  assert.equal(f.captured.has(7), true);
  assert.equal(f.saves.length, 0);
  f.pane.onDrawingPointerUp(f.event(80, 90, { buttons: 0 }));
  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.item.points[0], { time: 80, price: 90 });
});

test("changing the symbol during a drag aborts the edit rather than saving it under another symbol", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  const before = structuredClone(f.item.points);
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerMove(f.event(145, 135));
  f.pane.cfg.symbol = "US:QQQ";
  f.pane.onDrawingPointerUp(f.event(150, 140, { buttons: 0 }));
  assert.deepEqual(f.item.points, before);
  assert.deepEqual(f.app.state.drawings["US:SPY"][0].points, before);
  assert.equal(f.app.state.drawings["US:QQQ"], undefined);
  assert.equal(f.saves.length, 0);
  assert.equal(f.captured.size, 0);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
});

test("changing drawing tools cancels an in-progress edit and keeps the chosen tool's interaction mode", () => {
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  const before = structuredClone(f.item.points);
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerMove(f.event(145, 135));
  f.pane.setInteractive(false);
  assert.deepEqual(f.item.points, before);
  assert.equal(f.saves.length, 0);
  assert.equal(f.captured.size, 0);
  assert.deepEqual(f.options, { handleScroll: false, handleScale: false });
  f.pane.setInteractive(true);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
});

test("Escape cancels an in-progress drawing edit without changing its saved geometry", (t) => {
  const originalDocument = globalThis.document;
  t.after(() => { globalThis.document = originalDocument; });
  let keydown;
  globalThis.document = {
    activeElement: { tagName: "BODY" },
    addEventListener(name, callback) { assert.equal(name, "keydown"); keydown = callback; },
    querySelector(selector) { assert.equal(selector, "#modal"); return { classList: { contains: () => true } }; },
  };
  const f = pointerFixture(drawing("trend", [[50, 50], [200, 200]]));
  const before = structuredClone(f.item.points);
  f.app.bindKeys();
  f.pane.onDrawingPointerDown(f.event(125, 125));
  f.pane.onDrawingPointerMove(f.event(145, 135));
  keydown({ key: "Escape" });
  assert.deepEqual(f.item.points, before);
  assert.deepEqual(f.app.state.drawings["US:SPY"][0].points, before);
  assert.equal(f.saves.length, 0);
  assert.equal(f.captured.size, 0);
  assert.deepEqual(f.options, { handleScroll: true, handleScale: true });
});
