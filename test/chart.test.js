import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = { LightweightCharts: {}, innerWidth: 800, innerHeight: 560 };
const { ChartPane } = await import("../public/js/chart.js");
const { parseYahoo } = await import("../lib/providers.js");
const { api } = await import("../public/js/api.js");

test("official closing-only history respects Bars and Candles instead of forcing a line", () => {
  const LW = window.LightweightCharts;
  const originalStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "#123456" });
  globalThis.document = { documentElement: {} };
  LW.LineSeries = {};
  LW.BarSeries = {};
  LW.CandlestickSeries = {};
  LW.createSeriesMarkers = () => ({});
  let seriesCount = 0;
  try {
    for (const [type, series] of [["bars", LW.BarSeries], ["candles", LW.CandlestickSeries], ["line", LW.LineSeries]]) {
      const pane = { cfg: { type }, closeOnly: true, app: { settings: { volume: true } }, drawings: {}, chart: {
        addSeries(actual) { assert.equal(actual, series); seriesCount++; return { attachPrimitive() {} }; },
      } };
      ChartPane.prototype.makeMainSeries.call(pane);
      assert.equal(pane.mainType, type);
      assert.equal(pane.cfg.type, type);
      assert.equal(pane.volume, undefined);
    }
    assert.equal(seriesCount, 3);
  } finally { globalThis.getComputedStyle = originalStyle; }
});

test("main chart and indicator values render before a slow comparison finishes", async (t) => {
  const original = api.candles;
  t.after(() => { api.candles = original; });
  let finishCompare, painted;
  const firstPaint = new Promise((r) => { painted = r; });
  const bars = [{ time: 1, open: 100, high: 110, low: 90, close: 105 }];
  api.candles = async (symbol) => symbol === "US:SPY" ? { symbol, candles: bars, provider: "test" } : new Promise((r) => { finishCompare = r; });
  const events = [];
  const pane = {
    cfg: { symbol: "US:SPY", tf: "1D", compare: ["US:QQQ"] },
    app: { settings: {}, getDrawings: () => [], onPaneLoaded() { events.push("ready"); } },
    stopLive() {}, startLive() { events.push("live"); }, showMsg() {},
    el: { querySelector: () => null }, drawings: { setItems() {} },
    render() { events.push("render"); painted(); },
    loadCompare: ChartPane.prototype.loadCompare,
  };
  const loading = ChartPane.prototype.load.call(pane);
  await firstPaint;
  assert.deepEqual(events, ["render", "live", "ready"]);
  assert.deepEqual(pane.bars, bars);
  assert.deepEqual(pane.compareData, {});
  finishCompare({ candles: bars });
  await loading;
  assert.deepEqual(pane.compareData, { "US:QQQ": bars });
  assert.deepEqual(events, ["render", "live", "ready", "render"]);
});

test("a comparison from a previous symbol load cannot overwrite the new chart", async (t) => {
  const original = api.candles;
  t.after(() => { api.candles = original; });
  let finish;
  api.candles = () => new Promise((r) => { finish = r; });
  const pane = { cfg: { compare: ["US:QQQ"], tf: "1D" }, app: { settings: {} }, loadToken: {}, compareData: {} };
  const loading = ChartPane.prototype.loadCompare.call(pane);
  pane.loadToken = {};
  pane.compareData = { "US:DIA": [{ time: 2, close: 99 }] };
  finish({ candles: [{ time: 1, close: 100 }] });
  await loading;
  assert.deepEqual(pane.compareData, { "US:DIA": [{ time: 2, close: 99 }] });
});

function chartFixture() {
  const states = [{ autoScale: false, mode: "log" }, { autoScale: false, mode: "linear" }];
  const panes = states.map((state, i) => ({
    getHTMLElement: () => ({ getBoundingClientRect: () => ({ right: 800, top: i ? 401 : 100, bottom: i ? 550 : 400 }) }),
    priceScale: (id) => {
      assert.equal(id, "right");
      return { width: () => 60, setAutoScale: (on) => { state.autoScale = on; } };
    },
  }));
  const button = { focus() { this.focused = true; } };
  const menu = {
    style: {}, open: false,
    hidePopover() { this.open = false; }, showPopover() { this.open = true; },
    querySelector: () => button,
    getBoundingClientRect: () => ({ width: 190, height: 42 }),
  };
  const pane = {
    chart: { panes: () => panes, timeScale() { throw new Error("Reset must preserve the visible dates"); } },
    app: { setActive(p) { this.active = p; } },
    scaleMenu: menu,
  };
  const click = (x, y, altKey = false) => {
    const e = { clientX: x, clientY: y, altKey, prevented: false, preventDefault() { this.prevented = true; } };
    ChartPane.prototype.openPriceScaleMenu.call(pane, e);
    return e;
  };
  return { pane, panes, states, button, menu, click };
}

test("price-scale menu resets only the chosen pane and preserves scale mode and dates", () => {
  for (const [index, y] of [[0, 200], [1, 450]]) {
    const f = chartFixture();
    assert.equal(f.click(770, y).prevented, true);
    assert.equal(f.pane.app.active, f.pane);
    assert.equal(f.menu.open, true);
    assert.equal(f.button.focused, true);
    f.button.onclick();
    assert.equal(f.states[index].autoScale, true);
    assert.equal(f.states[1 - index].autoScale, false);
    assert.deepEqual(f.states.map((s) => s.mode), ["log", "linear"]);
    assert.equal(f.menu.open, false);
  }
});

test("chart plot, time axis, separators and outside clicks keep their normal context menu", () => {
  for (const [x, y] of [[739, 200], [770, 99], [770, 400], [770, 550], [800, 200]]) {
    for (const altKey of [false, true]) {
      const f = chartFixture();
      assert.equal(f.click(x, y, altKey).prevented, false);
      assert.equal(f.menu.open, false);
    }
  }
});

test("ordinary right-click replaces the browser menu on every price scale without requiring a modifier", () => {
  for (const y of [200, 450]) {
    const f = chartFixture();
    assert.equal(f.click(770, y).prevented, true);
    assert.equal(f.menu.open, true, "only the chart menu is opened");
    assert.equal(f.click(770, y, true).prevented, true);
    assert.equal(f.menu.open, true, "Option/Alt remains optional");
    assert.deepEqual(f.states.map((s) => s.autoScale), [false, false]);
  }
});

test("scale menu stays on screen and safely closes if its indicator pane was removed", () => {
  const f = chartFixture();
  f.click(790, 545);
  assert.deepEqual(f.menu.style, { left: "610px", top: "518px" });
  f.panes.pop();
  assert.doesNotThrow(() => f.button.onclick());
  assert.equal(f.states[0].autoScale, false);
  assert.equal(f.menu.open, false);
});

test("repeated price updates keep one five-minute candle until the next period starts", () => {
  const start = Date.UTC(2026, 9, 21, 5, 40) / 1000;
  const snapshot = (elapsed, price) => parseYahoo({ chart: { result: [{
    timestamp: [start, start + elapsed],
    indicators: { quote: [{ open: [100, price], high: [105, price], low: [99, price], close: [101, price], volume: [20, 0] }] },
  }] } }, "5m");
  const updates = [];
  const pane = {
    cfg: { symbol: "YAHOO:ICICIBANK.NS", tf: "5m", type: "candles" },
    bars: [{ time: start, open: 100, high: 105, low: 99, close: 101, volume: 20 }], times: [start], mtf: {}, lastFull: Date.now(),
    app: { onPrice() {} }, main: { update: (b) => updates.push(b) },
    toChart: (t) => t, pointFor: (b) => b, renderIndicators() {}, updateLegend() {},
  };
  ChartPane.prototype.merge.call(pane, snapshot(81, 102));
  ChartPane.prototype.merge.call(pane, snapshot(299, 98));
  assert.equal(pane.bars.length, 1);
  assert.deepEqual(pane.times, [start]);
  assert.equal(pane.bars[0].open, 100);
  assert.equal(pane.bars[0].high, 105);
  assert.equal(pane.bars[0].low, 98);
  assert.equal(pane.bars[0].close, 98);
  assert.equal(pane.bars[0].volume, 20);
  ChartPane.prototype.merge.call(pane, snapshot(300, 103));
  assert.equal(pane.bars.length, 2);
  assert.deepEqual(pane.times, [start, start + 300]);
  assert.equal(updates.at(-1).time, start + 300);
});

function countdownFixture() {
  return {
    cfg: { tf: "5m", type: "candles" },
    bars: [{ time: Date.UTC(2026, 9, 21, 5, 40) / 1000, close: 100 }],
    app: { settings: { candleCountdown: true } },
    countdownEl: { hidden: true, style: {} },
    main: { priceToCoordinate: () => 150 },
    chart: { panes: () => [{ getHeight: () => 400 }], priceScale: () => ({ width: () => 60 }) },
  };
}

test("candle countdown ticks to the current candle close and waits for the next price candle", () => {
  const p = countdownFixture(), start = p.bars[0].time;
  for (const [elapsed, expected] of [[0, "05:00"], [1, "04:59"], [299.5, "00:01"], [300, "00:00"], [320, "00:00"]]) {
    ChartPane.prototype.updateCountdown.call(p, start + elapsed);
    assert.equal(p.countdownEl.textContent, expected);
    assert.equal(p.countdownEl.hidden, false);
  }
  assert.match(p.countdownEl.title, /Waiting/);
  p.bars[0].time += 300;
  ChartPane.prototype.updateCountdown.call(p, start + 320);
  assert.equal(p.countdownEl.textContent, "04:40");
  p.cfg.tf = "4h";
  ChartPane.prototype.updateCountdown.call(p, p.bars[0].time);
  assert.equal(p.countdownEl.textContent, "04:00:00");
});

test("countdown can be disabled and stays hidden for replay, non-time charts, and off-screen prices", () => {
  const cases = [
    (p) => { p.app.settings.candleCountdown = false; },
    (p) => { p.replay = {}; },
    (p) => { p.cfg.type = "renko"; },
    (p) => { p.cfg.tf = "1D"; },
    (p) => { p.bars = []; },
    (p) => { p.main.priceToCoordinate = () => null; },
    (p) => { p.main.priceToCoordinate = () => 450; },
  ];
  for (const change of cases) {
    const p = countdownFixture();
    p.countdownEl.hidden = false;
    change(p);
    ChartPane.prototype.updateCountdown.call(p);
    assert.equal(p.countdownEl.hidden, true);
  }
});

test("raw price timestamps cannot create extra candles inside a five-minute period", () => {
  const start = Date.UTC(2026, 9, 21, 5, 40) / 1000;
  const p = {
    cfg: { symbol: "YAHOO:ICICIBANK.NS", tf: "5m", type: "candles" },
    bars: [{ time: start, open: 100, high: 105, low: 99, close: 101, volume: 20 }],
    times: [start], mtf: {}, lastFull: Date.now(), app: { onPrice() {} },
    main: { update() {} }, toChart: (t) => t, pointFor: (b) => b, renderIndicators() {}, updateLegend() {},
  };
  for (const [elapsed, price] of [[17, 107], [90, 98], [299, 103]]) {
    ChartPane.prototype.merge.call(p, [{ time: start + elapsed, open: price, high: price, low: price, close: price, volume: 0 }]);
  }
  assert.deepEqual(p.bars, [{ time: start, open: 100, high: 107, low: 98, close: 103, volume: 20 }]);
  ChartPane.prototype.merge.call(p, [{ time: start + 301, open: 104, high: 104, low: 104, close: 104, volume: 1 }]);
  assert.equal(p.bars.length, 2);
  assert.deepEqual(p.times, [start, start + 300]);
});
