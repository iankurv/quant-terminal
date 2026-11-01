import { test } from "node:test";
import assert from "node:assert/strict";
import indicator from "../custom/rsi-swing-drawdown.js";
import { registerIndicator, compute, ta, indicatorProblems } from "../public/lib/indicators.js";
import { DrawingLayer } from "../public/js/drawings.js";

const id = "custom:rsi-swing-drawdown";
registerIndicator({ ...indicator, id });
const start = Date.UTC(2026, 9, 1) / 1000;
const prices = (highs) => highs.map((high, i) => ({ time: start + i * 300, open: high - 2, high, low: high - 5, close: high - 3, volume: 100 }));
const highs = [80, 90, 100, 95, 92, 88, 85, 80];
const rsi = [60, 70, 80, 50, 20, 9, 5, 12];
const run = (bars, values, params = {}) => compute(id, bars.map((b, i) => ({ ...b, close: values[i] })), { threshold: 10, left: 2, right: 2, ...params }, { priceBars: bars });

test("drawdown arrow uses the confirmed price high and RSI-cross candle low", () => {
  const bars = prices(highs), r = run(bars, rsi);
  assert.equal(r.drawings.length, 1);
  assert.deepEqual(r.drawings[0].points, [{ time: bars[2].time, price: 100 }, { time: bars[5].time, price: 83 }]);
  assert.equal(r.drawings[0].text, "−17.00% · RSI < 10");
  assert.deepEqual(indicatorProblems(indicator), []);
});

test("a later lower swing high replaces the old higher peak", () => {
  const bars = prices([80, 90, 100, 95, 90, 92, 94, 90, 88, 85]);
  const r = run(bars, [50, 50, 60, 40, 30, 40, 70, 30, 20, 9]);
  assert.equal(r.drawings[0].points[0].price, 94);
  assert.equal(r.drawings[0].text, "−14.89% · RSI < 10");
});

test("unconfirmed peaks cannot be used to backfill an earlier RSI crossing", () => {
  const bars = prices(highs.slice(0, 6));
  assert.deepEqual(run(bars, [60, 70, 80, 9, 8, 7], { right: 3 }).drawings, []);
});

test("only a crossing below the threshold marks a drawdown, not every low-RSI bar", () => {
  const bars = prices([...highs, 78, 76]);
  const r = run(bars, [60, 70, 80, 50, 10, 9, 5, 4, 11, 9]);
  assert.deepEqual(r.drawings.map((d) => d.points[1].time), [bars[5].time, bars[9].time]);
  assert.equal(run(bars, Array(bars.length).fill(5)).drawings.length, 0);
});

test("appending future bars does not move a previously confirmed historical signal", () => {
  const bars = prices(highs);
  const prefix = run(bars.slice(0, 6), rsi.slice(0, 6)).drawings;
  const extended = run([...bars, ...prices([150, 140]).map((b, i) => ({ ...b, time: start + (8 + i) * 300 }))], [...rsi, 60, 30]).drawings;
  assert.deepEqual(extended.filter((d) => d.points[1].time <= bars[5].time), prefix);
});

test("custom indicator consumes the existing RSI output while retaining real price candles", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const bars = prices(highs);
  const source = { uid: "my-rsi", id: "rsi", params: { length: 2 } };
  const ind = { id, uid: "drawdown", params: { source: "ind:my-rsi:value" } };
  const pane = { cfg: { tf: "5m", indicators: [source, ind] }, indResults: { "my-rsi": { value: rsi } } };
  assert.equal(ChartPane.prototype.computeIndicator.call(pane, ind, bars).drawings[0].points[0].price, 100);
  pane.indResults["my-rsi"].value = rsi.map(() => 50);
  assert.deepEqual(ChartPane.prototype.computeIndicator.call(pane, ind, bars).drawings, []);
});

test("new, reset and stale drawdown sources automatically bind to the chart's only RSI", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { linkRsiDrawdown } = await import("../public/js/chart.js");
  for (const source of [undefined, "close", "high", "ind:removed:value", "ind:ema:value", "ind:my-rsi:ma"]) {
    const rsi = { uid: "my-rsi", id: "rsi", params: { length: 2, source: "close" }, tf: "1D" };
    const ema = { uid: "ema", id: "ema", params: { length: 20, source: "close" } };
    const ind = { id, uid: "drawdown", params: { source, threshold: 8, left: 3, right: 4 }, hidden: true, colors: { value: "#ff0000" }, tf: "1W" };
    assert.equal(linkRsiDrawdown([ind, ema, rsi]), true);
    assert.equal(ind.params.source, "ind:my-rsi:value");
    assert.deepEqual(ind.params, { source: "ind:my-rsi:value", threshold: 8, left: 3, right: 4 });
    assert.equal(ind.tf, undefined);
    assert.equal(ind.hidden, true);
    assert.deepEqual(ind.colors, { value: "#ff0000" });
    assert.equal(rsi.tf, "1D");
    assert.deepEqual(ema.params, { length: 20, source: "close" });
    assert.equal(linkRsiDrawdown([ind, ema, rsi]), false);
  }
});

test("automatic linking preserves an explicit RSI selection and does not guess between multiple RSIs", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { linkRsiDrawdown } = await import("../public/js/chart.js");
  const rsis = [{ uid: "fast-rsi", id: "rsi", params: { length: 2 } }, { uid: "slow-rsi", id: "rsi", params: { length: 14 }, tf: "1D" }];
  const selected = { id, uid: "selected", params: { source: "ind:slow-rsi:value" } };
  assert.equal(linkRsiDrawdown([selected, ...rsis]), false);
  assert.equal(selected.params.source, "ind:slow-rsi:value");
  for (const candidates of [[], rsis]) {
    const unbound = { id, uid: "unbound", params: { source: "close" } };
    assert.equal(linkRsiDrawdown([unbound, ...candidates]), false);
    assert.equal(unbound.params.source, "close");
  }
  const unrelated = { id: "ema", uid: "other", params: { source: "close" }, tf: "1W" };
  assert.equal(linkRsiDrawdown([unrelated, ...rsis]), false);
  assert.equal(unrelated.params.source, "close");
  assert.equal(unrelated.tf, "1W");
});

test("missing or ambiguous RSI sources give actionable errors instead of calculating from prices", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const bars = prices(highs), ind = { id, uid: "drawdown", params: { source: "close" } };
  const pane = { cfg: { tf: "5m", indicators: [ind] }, indResults: {} };
  assert.match(ChartPane.prototype.computeIndicator.call(pane, ind, bars).error, /add.*RSI/i);
  pane.cfg.indicators.push({ uid: "rsi-2", id: "rsi" }, { uid: "rsi-14", id: "rsi" });
  assert.match(ChartPane.prototype.computeIndicator.call(pane, ind, bars).error, /choose.*RSI/i);
  ind.params.source = "ind:rsi-2:ma";
  pane.indResults["rsi-2"] = { ma: rsi };
  assert.match(ChartPane.prototype.computeIndicator.call(pane, ind, bars).error, /choose.*RSI/i);
});

test("drawdown links before dependency sorting even when it precedes the RSI in a saved chart", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const bars = prices(highs), order = [];
  const source = { uid: "my-rsi", id: "rsi", params: { length: 2 }, hidden: true };
  const ind = { id, uid: "drawdown", params: { source: "close" } };
  let saves = 0;
  const pane = {
    cfg: { tf: "5m", indicators: [ind, source] }, shown: bars, times: bars.map((b) => b.time), step: 300,
    app: { persist() { saves++; } }, indSeries: new Map(), extraMarkers: [], indicatorTablesEl: {},
    chart: { panes: () => [{ setStretchFactor() {} }] }, markers: { setMarkers() {} },
    drawings: { update() {} }, toChart: (time) => time,
    computeIndicator(indicator, values) { order.push(indicator.uid); return ChartPane.prototype.computeIndicator.call(this, indicator, values); },
    renderIndicatorTables: ChartPane.prototype.renderIndicatorTables,
  };
  ChartPane.prototype.renderIndicators.call(pane);
  assert.deepEqual(order, ["my-rsi", "drawdown"]);
  assert.equal(ind.params.source, "ind:my-rsi:value");
  assert.equal(pane.indResults.drawdown.error, undefined);
  assert.deepEqual(pane.drawings.indicatorItems, run(bars, compute("rsi", bars, source.params).value).drawings);
  assert.ok(pane.drawings.indicatorItems.length > 0);
  assert.match(pane.indicatorTablesEl.innerHTML, /Avg drawdown/);
  assert.equal(saves, 1);
  ChartPane.prototype.renderIndicators.call(pane);
  assert.equal(saves, 1);
});

test("drawdown settings offer RSI outputs only and reject an empty selection without changing ordinary indicator settings", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { App } = await import("../public/js/app.js");
  let html, closed = 0, saved = 0, validityChecks = 0;
  const buttons = { "[data-ok]": {}, "[data-reset]": {}, '[data-k="source"]': { reportValidity() { validityChecks++; return false; } } };
  const card = { querySelector: (selector) => buttons[selector], querySelectorAll: () => [] };
  const app = { modal(title, content) { html = content; return card; }, closeModal() { closed++; }, persist() { saved++; } };
  const rsi = { id: "rsi", uid: "my-rsi", params: { length: 2 } };
  const ema = { id: "ema", uid: "my-ema", params: { length: 20 } };
  const ind = { id, uid: "drawdown", params: { source: "ind:my-rsi:value", threshold: 10 } };
  const pane = { cfg: { tf: "5m", indicators: [ind, rsi, ema] }, indicatorParamsLabel: () => "2", render() { assert.fail("Invalid settings must not render"); } };
  App.prototype.openIndicatorSettings.call(app, pane, ind);
  const sourceOptions = html.match(/<select data-k="source"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(sourceOptions, /ind:my-rsi:value/);
  assert.doesNotMatch(sourceOptions, /ind:my-rsi:ma|ind:my-ema:value|optgroup label="Price"|>close<\/option>/);
  const timeframe = html.match(/<select data-tf[^>]*>([\s\S]*?)<\/select>/)[0];
  assert.match(timeframe, /disabled/);
  assert.match(timeframe, /Same as chart/);
  assert.equal((timeframe.match(/<option/g) || []).length, 1);

  pane.cfg.indicators = [ind, ema];
  App.prototype.openIndicatorSettings.call(app, pane, ind);
  assert.match(html, /Add an RSI indicator first/);
  const before = structuredClone(ind);
  buttons["[data-ok]"].onclick();
  assert.equal(validityChecks, 1);
  assert.deepEqual(ind, before);
  assert.equal(closed, 0);
  assert.equal(saved, 0);

  pane.cfg.indicators.push(rsi);
  App.prototype.openIndicatorSettings.call(app, pane, ema);
  assert.match(html, /optgroup label="Price"/);
  assert.match(html, /ind:my-rsi:ma/);
  const ordinaryTimeframe = html.match(/<select data-tf[^>]*>([\s\S]*?)<\/select>/)[0];
  assert.doesNotMatch(ordinaryTimeframe, /disabled/);
  assert.match(ordinaryTimeframe, /value="1W"/);
});

test("missing RSI binding reports what to change, and invalid arrows are refused", () => {
  assert.match(indicator.calc(prices(highs), {}, ta).error, /Set Source to the RSI/);
  const bad = { ...indicator, calc: () => ({ drawings: [{ type: "arrow", points: [{ time: 1, price: NaN }] }] }) };
  assert.match(indicatorProblems(bad).join(" "), /two finite time\/price points/);
});

test("arrow drawing renders a connecting line, arrowhead and percentage label", () => {
  const calls = [];
  const ctx = { beginPath() {}, moveTo() {}, lineTo() {}, stroke() { calls.push("line"); }, closePath() {}, fill() { calls.push("arrowhead"); }, setLineDash() {}, measureText: () => ({ width: 50 }), fillRect() {}, fillText(text) { calls.push(text); } };
  const layer = { x: (t) => t, y: (p) => 100 - p, pane: { formatPrice: String } };
  DrawingLayer.prototype.drawOne.call(layer, ctx, { width: 500, height: 300 }, { type: "arrow", points: [{ time: 1, price: 100 }, { time: 3, price: 83 }], text: "−17.00%", color: "#f23645" }, false);
  assert.deepEqual(calls, ["line", "arrowhead", "−17.00%"]);
});

test("history table averages completed signals and excludes the latest candle", () => {
  const bars = prices([...highs, 78, 76, 75]);
  const values = [60, 70, 80, 50, 10, 9, 5, 4, 11, 9, 5];
  const pending = run(bars.slice(0, 10), values.slice(0, 10));
  assert.equal(pending.drawings.length, 2);
  assert.deepEqual(pending.table.rows, [["Avg drawdown", "17.00%"], ["Historical signals", "1"]]);
  const completed = run(bars, values);
  assert.deepEqual(completed.table.rows, [["Avg drawdown", "23.00%"], ["Historical signals", "2"]]);
  assert.match(completed.table.note, /Loaded history only.*latest candle excluded/);
  assert.equal(run(bars, values, { threshold: 8 }).table.rows[0][1], "20.00%");
});

test("history table shows no average for zero historical signals or empty history", () => {
  for (const result of [run(prices(highs), rsi.map(() => 50)), run([], []), run(prices(highs.slice(0, 6)), rsi.slice(0, 6))]) {
    assert.deepEqual(result.table.rows, [["Avg drawdown", "—"], ["Historical signals", "0"]]);
  }
});

test("chart table renders escaped text and clears when hidden, removed or invalid", async () => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const ind = { uid: "drawdown", id };
  const result = run(prices(highs), rsi);
  const pane = { cfg: { indicators: [ind] }, indResults: { drawdown: result }, indicatorTablesEl: {} };
  const render = () => ChartPane.prototype.renderIndicatorTables.call(pane);
  render();
  assert.equal(pane.indicatorTablesEl.hidden, false);
  assert.match(pane.indicatorTablesEl.innerHTML, /Avg drawdown.*17\.00%/);
  result.table.title = '<script>"x"</script>';
  render();
  assert.ok(!pane.indicatorTablesEl.innerHTML.includes("<script>"));
  for (const field of ["hidden", "tf"]) {
    ind[field] = true;
    render();
    assert.equal(pane.indicatorTablesEl.hidden, true);
    assert.equal(pane.indicatorTablesEl.innerHTML, "");
    delete ind[field];
  }
  result.error = "Missing RSI";
  render();
  assert.equal(pane.indicatorTablesEl.hidden, true);
  delete result.error;
  pane.cfg.indicators = [];
  render();
  assert.equal(pane.indicatorTablesEl.innerHTML, "");
});

test("custom table validation rejects malformed cells", () => {
  const bad = { ...indicator, calc: () => ({ table: { title: "History", rows: [["Avg", NaN]] } }) };
  assert.match(indicatorProblems(bad).join(" "), /table.*two text cells/);
});
