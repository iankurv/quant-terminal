import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = { LightweightCharts: {} };
const { App } = await import("../public/js/app.js");
const { ChartPane } = await import("../public/js/chart.js");
const { api } = await import("../public/js/api.js");
const { captureLayout } = await import("../public/lib/chart-layouts.js");

function fixture(t) {
  const original = { get: api.get, put: api.put, post: api.post, document: globalThis.document };
  t.after(() => { Object.assign(api, { get: original.get, put: original.put, post: original.post }); globalThis.document = original.document; });
  const elements = { "#syncSymbol": {}, "#savedLayoutsBtn": {} };
  globalThis.document = { querySelector: (s) => elements[s] };
  const app = new App(), writes = [], records = new Map();
  app.state = { layout: "1", drawings: {}, settings: { theme: "dark", syncSymbol: false }, watchlists: { Main: ["US:SPY"] }, favoriteSymbols: ["US:SPY"], paper: { cash: 200 } };
  app.settings = app.state.settings;
  let destroyed = 0, persisted = 0;
  app.panes = [{ cfg: { symbol: "US:SPY", tf: "1D", type: "bars", compare: [], indicators: [{ id: "rsi", uid: "my-rsi", params: { length: 2 } }] }, destroy() { destroyed++; } }];
  app.active = app.panes[0];
  app.persist = () => { persisted++; };
  app.setTool = () => {};
  app.setLayout = () => { app.panes = app.state.panes.map((cfg) => ({ cfg })); app.active = app.panes[app.state.active]; };
  api.get = async (url) => {
    const saved = records.get(url.split("/").at(-1));
    if (!saved) throw new Error("Missing saved layout");
    return structuredClone(saved);
  };
  api.put = async (url, body) => {
    const id = url.split("/").at(-1), saved = { ...records.get(id), ...structuredClone(body), id };
    writes.push({ id, body: structuredClone(body) }); records.set(id, saved); return structuredClone(saved);
  };
  api.post = async (url, body) => {
    assert.equal(url, "/api/layouts");
    const saved = { ...structuredClone(body), id: `new-${records.size}` };
    records.set(saved.id, saved); return structuredClone(saved);
  };
  return { app, elements, records, writes, destroyed: () => destroyed, persisted: () => persisted };
}

test("Save as creates an independent named snapshot and unchanged autosaves do not rewrite it", async (t) => {
  const { app, records, writes } = fixture(t);
  const saved = await app.saveLayoutAs("India");
  assert.equal(app.state.activeChartLayoutId, saved.id);
  assert.equal(app.currentSavedLayout.name, "India");
  await Promise.all([app.saveNamedLayout(), app.saveNamedLayout()]);
  assert.equal(writes.length, 0);
  app.panes[0].cfg.indicators[0].params.length = 14;
  assert.equal(records.get(saved.id).snapshot.panes[0].indicators[0].params.length, 2);
  await Promise.all([app.saveNamedLayout(), app.saveNamedLayout()]);
  assert.equal(writes.length, 1);
  assert.equal(records.get(saved.id).snapshot.panes[0].indicators[0].params.length, 14);
});

test("loading saves outgoing changes, restores chart sync and preserves shared account data", async (t) => {
  const f = fixture(t), { app, records } = f;
  app.currentSavedLayout = { id: "old", name: "US" };
  records.set("old", { ...app.currentSavedLayout, snapshot: captureLayout(app.state, app.panes, app.active) });
  const target = captureLayout(app.state, app.panes, app.active);
  target.panes[0].symbol = "YAHOO:^NSEBANK";
  target.panes[0].tf = "1M";
  target.chartSync.syncSymbol = true;
  records.set("new", { id: "new", name: "India", snapshot: target });
  app.panes[0].cfg.indicators[0].params.length = 7;
  const shared = structuredClone({ watchlists: app.state.watchlists, favorites: app.state.favoriteSymbols, paper: app.state.paper });
  await app.loadNamedLayout("new");
  assert.equal(records.get("old").snapshot.panes[0].indicators[0].params.length, 7);
  assert.equal(app.active.cfg.symbol, "YAHOO:^NSEBANK");
  assert.equal(app.active.cfg.tf, "1M");
  assert.equal(f.destroyed(), 1);
  assert.equal(app.currentSavedLayout.name, "India");
  assert.equal(app.settings.syncSymbol, true);
  assert.equal(f.elements["#syncSymbol"].checked, true);
  assert.equal(app.settings.theme, "dark");
  assert.deepEqual({ watchlists: app.state.watchlists, favorites: app.state.favoriteSymbols, paper: app.state.paper }, shared);
});

test("loading from unnamed charts first creates a recoverable saved backup", async (t) => {
  const { app, records } = fixture(t);
  const target = captureLayout(app.state, app.panes, app.active);
  target.panes[0].symbol = "US:QQQ";
  records.set("target", { id: "target", name: "ETFs", snapshot: target });
  await app.loadNamedLayout("target");
  const backup = [...records.values()].find((x) => x.name.startsWith("Unsaved charts "));
  assert.equal(backup.snapshot.panes[0].symbol, "US:SPY");
  assert.equal(app.active.cfg.symbol, "US:QQQ");
});

test("a corrupt saved layout fails before destroying any open charts or saving over them", async (t) => {
  const f = fixture(t);
  f.records.set("bad", { id: "bad", snapshot: { layout: "16", panes: [] } });
  await assert.rejects(f.app.loadNamedLayout("bad"), /Invalid saved chart layout/);
  assert.equal(f.destroyed(), 0);
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
  assert.equal(f.writes.length, 0);
});

test("destroyed layout panes ignore pending candle responses", async (t) => {
  const original = api.candles;
  t.after(() => { api.candles = original; });
  let finish;
  api.candles = () => new Promise((r) => { finish = r; });
  const pane = { cfg: { symbol: "US:SPY", tf: "1D" }, app: { settings: {} }, stopLive() {}, showMsg() {},
    chart: { remove() {} }, render() { assert.fail("A destroyed chart must not render"); } };
  const loading = ChartPane.prototype.load.call(pane);
  ChartPane.prototype.destroy.call(pane);
  finish({ symbol: "US:SPY", candles: [{ time: 1, close: 100 }] });
  await loading;
  assert.equal(pane.destroyed, true);
});
