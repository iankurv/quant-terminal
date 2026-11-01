import { test } from "node:test";
import assert from "node:assert/strict";
import { captureLayout, validateLayout, applyLayout } from "../public/lib/chart-layouts.js";

function fixture() {
  const first = { cfg: { symbol: "YAHOO:^NSEBANK", tf: "1M", type: "bars", compare: ["US:SPY"], log: true, indicators: [
    { id: "rsi", uid: "my-rsi", params: { length: 2 }, levels: [10, 15, 70] },
    { id: "custom:rsi-swing-drawdown", uid: "my-drawdown", params: { source: "ind:my-rsi:value", threshold: 10 } },
  ] } };
  const second = { cfg: { symbol: "US:AAPL", tf: "5m", type: "candles", indicators: [], compare: [] } };
  const state = { layout: "2v", settings: { syncSymbol: true, syncCrosshair: false, theme: "dark", bars: 3000 }, drawings: {
    "YAHOO:^NSEBANK": [{ id: "d1", type: "trend", points: [{ time: 100, price: 200 }, { time: 200, price: 150 }], text: "My level" }],
  }, watchlists: { Main: ["US:AAPL"] }, favoriteSymbols: ["US:AAPL"], paper: { cash: 1234 } };
  return { state, panes: [first, second] };
}

test("capturing clones nested indicators, comparisons and drawings without changing linked RSI IDs", () => {
  const { state, panes } = fixture();
  const saved = captureLayout(state, panes, panes[1]);
  assert.equal(saved.active, 1);
  assert.equal(saved.panes[0].indicators[1].params.source, "ind:my-rsi:value");
  assert.equal(saved.panes[0].indicators[0].uid, "my-rsi");
  assert.deepEqual(saved.chartSync, { syncSymbol: true, syncCrosshair: false, syncReplay: false });
  panes[0].cfg.indicators[0].levels[0] = 50;
  panes[0].cfg.compare.push("US:QQQ");
  state.drawings["YAHOO:^NSEBANK"][0].points[0].price = 999;
  assert.equal(saved.panes[0].indicators[0].levels[0], 10);
  assert.deepEqual(saved.panes[0].compare, ["US:SPY"]);
  assert.equal(saved.drawings["YAHOO:^NSEBANK"][0].points[0].price, 200);
  assert.equal(saved.watchlists, undefined);
  assert.equal(saved.favoriteSymbols, undefined);
});

test("applying a layout replaces chart state without touching watchlists, favorites, paper or unrelated preferences", () => {
  const { state, panes } = fixture(), saved = captureLayout(state, panes, panes[1]);
  const unrelated = { watchlists: state.watchlists, favoriteSymbols: state.favoriteSymbols, paper: state.paper, settings: state.settings };
  state.layout = "1";
  state.settings.theme = "light";
  state.settings.syncSymbol = false;
  applyLayout(state, saved);
  assert.equal(state.layout, "2v");
  assert.equal(state.active, 1);
  assert.equal(state.settings.theme, "light");
  assert.equal(state.settings.bars, 3000);
  assert.equal(state.settings.syncSymbol, true);
  for (const [key, value] of Object.entries(unrelated)) assert.equal(state[key], value);
  state.panes[0].indicators[0].params.length = 14;
  state.drawings["YAHOO:^NSEBANK"][0].points[0].price = 0;
  assert.equal(saved.panes[0].indicators[0].params.length, 2);
  assert.equal(saved.drawings["YAHOO:^NSEBANK"][0].points[0].price, 200);
});

test("every supported grid accepts the matching pane count and a valid active chart", () => {
  const { state, panes } = fixture();
  for (const [layout, count] of Object.entries({ "1": 1, "2v": 2, "2h": 2, "3": 3, "4": 4, "6": 6, "8": 8, "16": 16 })) {
    const saved = captureLayout(state, panes, panes[0]);
    Object.assign(saved, { layout, panes: Array.from({ length: count }, () => structuredClone(saved.panes[0])), active: count - 1 });
    assert.equal(validateLayout(saved), saved);
  }
});

test("corrupted snapshots fail before any live state is changed", () => {
  const { state, panes } = fixture(), valid = captureLayout(state, panes, panes[0]);
  const corruptions = [
    (s) => { s.layout = "9"; }, (s) => { s.panes.pop(); }, (s) => { s.active = Infinity; },
    (s) => { s.active = 0.5; }, (s) => { s.active = -1; }, (s) => { s.active = 2; },
    (s) => { s.panes[0].symbol = " "; }, (s) => { s.panes[0].tf = "0m"; },
    (s) => { s.panes[0].tf = "not a timeframe"; }, (s) => { s.panes[0].type = "unknown"; },
    (s) => { s.panes[0].indicators = {}; }, (s) => { s.panes[0].compare = [null]; },
    (s) => { s.panes[0].indicators[1].uid = "my-rsi"; }, (s) => { s.drawings = []; },
    (s) => { s.drawings["YAHOO:^NSEBANK"][0].points[0].price = NaN; },
    (s) => { s.drawings["YAHOO:^NSEBANK"][0].points.pop(); },
    (s) => { s.chartSync = { theme: "light" }; }, (s) => { s.chartSync = { syncSymbol: "yes" }; },
  ];
  for (const corrupt of corruptions) {
    const saved = structuredClone(valid), before = structuredClone(state);
    corrupt(saved);
    assert.throws(() => applyLayout(state, saved), /Invalid saved chart layout/);
    assert.deepEqual(state, before);
  }
  for (const saved of [null, [], {}]) assert.throws(() => validateLayout(saved), /Invalid saved chart layout/);
});

test("snapshots without optional chart sync preserve current synchronization settings", () => {
  const { state, panes } = fixture(), saved = captureLayout(state, panes, panes[0]);
  delete saved.chartSync;
  state.settings.syncReplay = true;
  applyLayout(state, saved);
  assert.equal(state.settings.syncReplay, true);
});
