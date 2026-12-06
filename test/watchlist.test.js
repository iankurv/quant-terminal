import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = { LightweightCharts: {}, addEventListener() {} };
const { initPanels } = await import("../public/js/panels.js");
const { api } = await import("../public/js/api.js");

function fixture(t) {
  const originalGet = api.get, originalQuotes = api.quotes, originalDocument = globalThis.document;
  const elements = new Map(["#sideBody", "#bottomBody", "#bottom", "#sideTabs", "#bottomTabs", "#bottomToggle", "#wlSel", "#wlNew", "#wlDel", "#wlAdd", "#wlAddBtn", "#wlRows", "#wlFilter", "#wlPrev", "#wlNext", "#wlCount", "#wlStockPrev", "#wlStockNext", "#wlSelection"].map((id) => [id, {
    value: "", innerHTML: "", classList: { contains: () => id === "#bottom", toggle() {} },
    focus() { globalThis.document.activeElement = this; }, querySelector: () => null, querySelectorAll: () => [],
  }]));
  globalThis.document = {
    querySelector: (id) => { assert(elements.has(id), `unexpected element ${id}`); return elements.get(id); },
    querySelectorAll: () => [],
  };
  api.get = async (url) => ({ id: new URL(url, "http://localhost").searchParams.get("symbol") });
  api.quotes = async () => ({});
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    api.get = originalGet;
    api.quotes = originalQuotes;
    globalThis.document = originalDocument;
    t.mock.timers.reset();
  });
  const notices = [];
  let picker, saves = 0;
  const app = {
    state: { watchlists: { Main: ["US:SPY"], India: [] }, activeWatchlist: "Main" },
    active: { cfg: { symbol: "US:SPY" } }, prices: {}, priceListeners: new Set(),
    persist() { saves++; }, toast: (message, type) => notices.push({ message, type }),
    openSymbolSearch(initial, pick, title) { picker = { initial, pick, title }; },
    setSymbol() { throw new Error("Adding to a watchlist must not change the chart"); },
  };
  initPanels(app);
  return { app, elements, notices, picker: () => picker, saves: () => saves };
}

const visibleSymbols = (f) => [...f.elements.get("#wlRows").innerHTML.matchAll(/data-sym="([^"]+)"/g)].map((m) => m[1]);
function star(f, symbol) {
  const row = { dataset: { sym: symbol } };
  f.elements.get("#wlRows").onclick({ target: { closest: (selector) => selector === ".wl-row" ? row : selector === ".wl-favorite" ? {} : null } });
}

test("watchlist Add uses the shared search and saves the selected exchange-specific symbol", async (t) => {
  const f = fixture(t);
  f.app.state.activeWatchlist = "India";
  f.elements.get("#wlAdd").value = "ICICI Bank";
  f.elements.get("#wlAddBtn").onclick();
  assert.equal(f.picker().initial, "ICICI Bank");
  await f.picker().pick("YAHOO:ICICIBANK.NS");
  assert.deepEqual(f.app.state.watchlists.India, ["YAHOO:ICICIBANK.NS"]);
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
  assert.equal(f.saves(), 1);
  assert.equal(f.elements.get("#wlAdd").value, "");
  assert.match(f.notices.at(-1).message, /Added ICICIBANK.NS to India/);
});

test("Enter opens search, and an asynchronous add stays with its original watchlist", async (t) => {
  const f = fixture(t);
  f.elements.get("#wlAdd").value = "Nasdaq ETF";
  let prevented = false;
  f.elements.get("#wlAdd").onkeydown({ key: "Enter", target: f.elements.get("#wlAdd"), preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.picker().initial, "Nasdaq ETF");
  let resolve;
  api.get = () => new Promise((done) => { resolve = done; });
  const pending = f.picker().pick("US:QQQ");
  f.app.state.activeWatchlist = "India";
  resolve({ id: "US:QQQ" });
  await pending;
  assert.deepEqual(f.app.state.watchlists.Main, ["US:SPY", "US:QQQ"]);
  assert.deepEqual(f.app.state.watchlists.India, []);
});

test("an already saved symbol is reported without adding a duplicate", async (t) => {
  const f = fixture(t);
  f.elements.get("#wlAddBtn").onclick();
  await f.picker().pick("US:SPY");
  assert.deepEqual(f.app.state.watchlists.Main, ["US:SPY"]);
  assert.equal(f.saves(), 0);
  assert.match(f.notices.at(-1).message, /already in Main/);
});

test("a lookup error or deleted watchlist cannot silently lose an addition", async (t) => {
  const f = fixture(t);
  f.elements.get("#wlAdd").value = "Microsoft";
  f.elements.get("#wlAddBtn").onclick();
  api.get = async () => { throw new Error("Price source unavailable"); };
  await f.picker().pick("US:MSFT");
  assert.equal(f.notices.at(-1).type, "err");
  assert.equal(f.elements.get("#wlAdd").value, "Microsoft");
  api.get = async () => ({ id: "US:MSFT" });
  delete f.app.state.watchlists.Main;
  await f.picker().pick("US:MSFT");
  assert.match(f.notices.at(-1).message, /watchlist no longer exists/);
  assert.equal(f.saves(), 0);
  assert.deepEqual(f.app.state.watchlists.India, []);
});

test("large watchlists page through every symbol and quote only the displayed page", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  f.app.state.watchlists.Main = Array.from({ length: 10001 }, (_, i) => `US:TEST${String(i).padStart(5, "0")}`);
  const calls = [];
  api.quotes = async (symbols) => { calls.push(symbols); return {}; };
  const select = f.elements.get("#wlSel");
  select.onchange({ target: { value: "Main" } });
  await Promise.resolve();
  assert.equal((f.elements.get("#wlRows").innerHTML.match(/data-sym=/g) || []).length, 25);
  assert.deepEqual(calls.at(-1), f.app.state.watchlists.Main.slice(0, 25));
  assert.equal(f.elements.get("#wlPrev").disabled, true);
  f.elements.get("#wlNext").onclick();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), f.app.state.watchlists.Main.slice(25, 50));
  assert.match(f.elements.get("#wlCount").textContent, /26–50 of 10,001/);
  assert.equal(f.app.state.watchlists.Main.length, 10001);
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
});

test("watchlist filter reaches symbols after the first 200, resets on list switch and handles no matches", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  f.app.state.watchlists.Main = Array.from({ length: 300 }, (_, i) => `US:TEST${i}`);
  f.elements.get("#wlFilter").oninput({ target: { value: "test299" } });
  await Promise.resolve();
  assert.match(f.elements.get("#wlRows").innerHTML, /US:TEST299/);
  assert.match(f.elements.get("#wlCount").textContent, /1–1 of 1 \(300 total\)/);
  assert.equal(f.elements.get("#wlNext").disabled, true);
  f.elements.get("#wlFilter").oninput({ target: { value: "nonexistent" } });
  assert.match(f.elements.get("#wlRows").innerHTML, /No symbols match/);
  assert.match(f.elements.get("#wlCount").textContent, /0–0 of 0/);
  f.elements.get("#wlSel").onchange({ target: { value: "India" } });
  assert.match(f.elements.get("#wlRows").innerHTML, /Empty list/);
});

test("slow quote requests never overlap as large lists are paged", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  f.app.state.watchlists.Main = Array.from({ length: 100 }, (_, i) => `US:TEST${i}`);
  let done, count = 0;
  api.quotes = () => { count++; return new Promise((resolve) => { done = resolve; }); };
  f.elements.get("#wlNext").onclick();
  f.elements.get("#wlNext").onclick();
  t.mock.timers.tick(15000);
  assert.equal(count, 1);
  done({});
  await Promise.resolve();
  api.quotes = async () => { count++; return {}; };
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(count, 2);
});

test("stock arrow buttons change the chart and automatically cross watchlist pages", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  const symbols = Array.from({ length: 27 }, (_, i) => `US:STOCK${i}`);
  f.app.state.watchlists.Main = symbols;
  f.app.active.cfg.symbol = symbols[0];
  const selected = [];
  f.app.setSymbol = (symbol) => { selected.push(symbol); f.app.active.cfg.symbol = symbol; };
  f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
  assert.equal(f.elements.get("#wlStockPrev").disabled, true);
  f.elements.get("#wlStockPrev").onclick();
  assert.equal(selected.length, 0);
  for (let i = 0; i < 25; i++) f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, symbols[25]);
  assert.match(f.elements.get("#wlCount").textContent, /26–27 of 27/);
  assert.match(f.elements.get("#wlRows").innerHTML, /aria-current="true">STOCK25/);
  f.elements.get("#wlStockPrev").onclick();
  assert.equal(f.app.active.cfg.symbol, symbols[24]);
  assert.match(f.elements.get("#wlCount").textContent, /1–25 of 27/);
  f.app.active.cfg.symbol = symbols[26];
  f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, symbols[26]);
  assert.equal(f.elements.get("#wlStockNext").disabled, true);
});

test("Up and Down keys select stocks while preserving list focus and normal removal keys", (t) => {
  const f = fixture(t);
  f.app.state.watchlists.Main.push("US:QQQ", "US:VTI");
  f.app.setSymbol = (symbol) => { f.app.active.cfg.symbol = symbol; };
  const box = f.elements.get("#wlRows");
  let prevented = 0, stopped = 0;
  const event = { key: "ArrowDown", target: { closest: () => null }, preventDefault() { prevented++; }, stopPropagation() { stopped++; } };
  box.onkeydown(event);
  assert.equal(f.app.active.cfg.symbol, "US:QQQ");
  assert.equal(globalThis.document.activeElement, box);
  assert.equal(f.elements.get("#wlSelection").textContent, "QQQ");
  box.onkeydown({ ...event, key: "ArrowUp" });
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
  assert.equal(prevented, 2);
  assert.equal(stopped, 2);
  for (const extra of [{ key: "Enter" }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { target: { closest: () => ({}) } }]) box.onkeydown({ ...event, ...extra });
  assert.equal(prevented, 2);
  assert.equal(f.elements.get("#wlFilter").onkeydown, undefined);
});

test("stock navigation uses only filtered matches and safely handles empty lists or an outside chart symbol", (t) => {
  const f = fixture(t);
  f.app.state.watchlists.Main = ["US:SPY", "US:QQQ", "US:QQQM", "US:VTI"];
  f.app.setSymbol = (symbol) => { f.app.active.cfg.symbol = symbol; };
  f.elements.get("#wlFilter").oninput({ target: { value: "QQQ" } });
  f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, "US:QQQ");
  f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, "US:QQQM");
  assert.equal(f.elements.get("#wlStockNext").disabled, true);
  f.elements.get("#wlStockPrev").onclick();
  assert.equal(f.app.active.cfg.symbol, "US:QQQ");
  f.elements.get("#wlFilter").oninput({ target: { value: "missing" } });
  f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, "US:QQQ");
  assert.equal(f.elements.get("#wlStockPrev").disabled, true);
  assert.equal(f.elements.get("#wlStockNext").disabled, true);
});

test("price refresh restores focus to the same stock button without changing chart selection", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  let restored = 0;
  const row = { dataset: { sym: "US:SPY" }, querySelector: () => ({ focus() { restored++; } }) };
  f.elements.get("#wlRows").querySelectorAll = () => [row];
  globalThis.document.activeElement = { closest: () => row, classList: { contains: () => false } };
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(restored, 1);
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
});

test("sector names are displayed and searchable without knowing Yahoo's index codes", (t) => {
  const f = fixture(t);
  f.app.state.watchlists.Main = ["YAHOO:^CNXMETAL", "YAHOO:^CNXMEDIA"];
  f.app.state.symbolNames = { "YAHOO:^CNXMETAL": "Nifty Metal", "YAHOO:^CNXMEDIA": "Nifty Media" };
  f.elements.get("#wlFilter").oninput({ target: { value: "nifty metal" } });
  const html = f.elements.get("#wlRows").innerHTML;
  assert.match(html, /Show Nifty Metal chart/);
  assert.match(html, /YAHOO:\^CNXMETAL/);
  assert.ok(!html.includes("^CNXMEDIA"));
});

test("US and USA fund lists show both the ticker and the searchable fund description", (t) => {
  const f = fixture(t);
  f.app.state.symbolNames = { "US:XLK": "Technology Select Sector SPDR Fund", "US:XLF": "Financial Select Sector SPDR Fund" };
  f.app.setSymbol = (symbol) => { f.app.active.cfg.symbol = symbol; };
  for (const name of ["US Sectors", "US ETFs", "USA Sectors", "usa etfs"]) {
    f.app.state.watchlists[name] = ["US:XLK", "US:XLF"];
    f.elements.get("#wlSel").onchange({ target: { value: name } });
    const html = f.elements.get("#wlRows").innerHTML;
    assert.match(html, /aria-current="false">XLK <span class="ex">US<\/span><\/button>/);
    assert.match(html, /<span class="wl-description">Technology Select Sector SPDR Fund<\/span>/);
    assert.match(html, /Show XLK — Technology Select Sector SPDR Fund chart/);
    assert.match(html, /title="XLK — Technology Select Sector SPDR Fund \(US:XLK\)"/);
    f.elements.get("#wlFilter").oninput({ target: { value: "financial" } });
    assert.deepEqual(visibleSymbols(f), ["US:XLF"]);
    f.elements.get("#wlStockNext").onclick();
    assert.equal(f.app.active.cfg.symbol, "US:XLF");
  }
});

test("clicking a fund description selects its chart through the watchlist row", (t) => {
  const f = fixture(t);
  f.app.state.watchlists["US ETFs"] = ["US:XLK"];
  f.app.state.symbolNames = { "US:XLK": "Technology Select Sector SPDR Fund" };
  f.app.setSymbol = (symbol) => { f.app.active.cfg.symbol = symbol; };
  f.elements.get("#wlSel").onchange({ target: { value: "US ETFs" } });
  const row = { dataset: { sym: "US:XLK" } };
  f.elements.get("#wlRows").onclick({ target: { closest: (selector) => selector === ".wl-row" ? row : null } });
  assert.equal(f.app.active.cfg.symbol, "US:XLK");
});

test("fund descriptions are escaped and missing or ticker-only names keep a usable symbol row", (t) => {
  const f = fixture(t), name = "US ETFs";
  f.app.state.watchlists[name] = ["US:XLK", "US:SPY", "US:QQQ", "US:VTI", "US:DIA"];
  f.app.state.symbolNames = { "US:XLK": '<img src=x onerror="alert(1)"> & Technology', "US:QQQ": "qqq", "US:VTI": "  ", "US:DIA": "US:DIA" };
  f.elements.get("#wlSel").onchange({ target: { value: name } });
  const html = f.elements.get("#wlRows").innerHTML;
  assert.match(html, /<span class="wl-description">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; Technology<\/span>/);
  assert.doesNotMatch(html, /<img/);
  assert.equal((html.match(/class="wl-description"/g) || []).length, 1);
  for (const symbol of ["SPY", "QQQ", "VTI", "DIA"]) assert.match(html, new RegExp(`>${symbol} <span class="ex">US<\\/span>`));
  assert.match(html, /Show VTI chart/);
  assert.deepEqual(visibleSymbols(f), f.app.state.watchlists[name]);
});

test("starring a stock or index jumps from a later page to the first page without changing the chart", (t) => {
  const f = fixture(t);
  const symbols = Array.from({ length: 80 }, (_, i) => `US:STOCK${i}`);
  f.app.state.watchlists.Main = [...symbols, "YAHOO:^CNXMETAL"];
  f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
  for (let i = 0; i < 3; i++) f.elements.get("#wlNext").onclick();
  assert.ok(visibleSymbols(f).includes("YAHOO:^CNXMETAL"));
  const before = f.saves();
  star(f, "YAHOO:^CNXMETAL");
  assert.deepEqual(f.app.state.favoriteSymbols, ["YAHOO:^CNXMETAL"]);
  assert.equal(visibleSymbols(f)[0], "YAHOO:^CNXMETAL");
  assert.match(f.elements.get("#wlCount").textContent, /1–25 of 81/);
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
  assert.equal(f.saves(), before + 1);
  assert.deepEqual(f.app.state.watchlists.Main, [...symbols, "YAHOO:^CNXMETAL"]);
  const saved = structuredClone(f.app.state);
  f.app.state = saved;
  initPanels(f.app);
  assert.equal(visibleSymbols(f)[0], "YAHOO:^CNXMETAL");
  assert.match(f.elements.get("#wlRows").innerHTML, /aria-label="Unfavorite \^CNXMETAL" aria-pressed="true">★/);
});

test("all favorites remain on page one even when they exceed the usual 25 rows", (t) => {
  const f = fixture(t), symbols = Array.from({ length: 90 }, (_, i) => `US:STOCK${i}`);
  f.app.state.watchlists.Main = [...symbols];
  for (const count of [0, 1, 25, 26, 55, 90]) {
    const favorites = count ? symbols.slice(-count) : [];
    f.app.state.favoriteSymbols = favorites;
    f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
    const order = [...favorites, ...symbols.filter((s) => !favorites.includes(s))];
    const firstSize = Math.max(25, count);
    assert.deepEqual(visibleSymbols(f), order.slice(0, firstSize));
    assert.match(f.elements.get("#wlCount").textContent, new RegExp(`1–${firstSize} of 90`));
    assert.equal(f.elements.get("#wlNext").disabled, count === 90);
    if (count < 90) {
      f.elements.get("#wlNext").onclick();
      assert.deepEqual(visibleSymbols(f), order.slice(firstSize, firstSize + 25));
    }
  }
});

test("navigation follows favorite order across the expanded first-page boundary", (t) => {
  const f = fixture(t), symbols = Array.from({ length: 80 }, (_, i) => `US:STOCK${i}`);
  f.app.state.watchlists.Main = symbols;
  f.app.state.favoriteSymbols = symbols.slice(50);
  f.app.active.cfg.symbol = symbols[79];
  f.app.setSymbol = (symbol) => { f.app.active.cfg.symbol = symbol; };
  f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
  f.elements.get("#wlStockNext").onclick();
  assert.equal(f.app.active.cfg.symbol, symbols[0]);
  assert.match(f.elements.get("#wlCount").textContent, /31–55 of 80/);
  f.elements.get("#wlStockPrev").onclick();
  assert.equal(f.app.active.cfg.symbol, symbols[79]);
  assert.match(f.elements.get("#wlCount").textContent, /1–30 of 80/);
});

test("unfavoriting restores original order, respects filters and shares stars across lists", (t) => {
  const f = fixture(t);
  f.app.state.watchlists.Main = ["US:SPY", "US:QQQ", "YAHOO:^CNXMETAL"];
  f.app.state.watchlists.India = ["YAHOO:RELIANCE.NS", "YAHOO:^CNXMETAL"];
  f.app.state.symbolNames = { "YAHOO:^CNXMETAL": "Nifty Metal" };
  star(f, "YAHOO:^CNXMETAL");
  f.elements.get("#wlSel").onchange({ target: { value: "India" } });
  assert.deepEqual(visibleSymbols(f), ["YAHOO:^CNXMETAL", "YAHOO:RELIANCE.NS"]);
  f.elements.get("#wlFilter").oninput({ target: { value: "Reliance" } });
  assert.deepEqual(visibleSymbols(f), ["YAHOO:RELIANCE.NS"]);
  f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
  star(f, "YAHOO:^CNXMETAL");
  assert.deepEqual(f.app.state.favoriteSymbols, []);
  assert.deepEqual(visibleSymbols(f), f.app.state.watchlists.Main);
});

test("large favorite pages request quotes in bounded batches without missing symbols after 200", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  const symbols = Array.from({ length: 240 }, (_, i) => `US:STOCK${i}`), calls = [];
  f.app.state.watchlists.Main = symbols;
  f.app.state.favoriteSymbols = [...symbols];
  api.quotes = async (syms) => { calls.push(syms); return {}; };
  f.elements.get("#wlSel").onchange({ target: { value: "Main" } });
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.deepEqual(calls.map((s) => s.length), [100, 100, 40]);
  assert.deepEqual(calls.flat(), symbols);
  assert.equal(visibleSymbols(f).length, 240);
});

test("price refresh keeps star-button focus and arrow keys do not activate star buttons", async (t) => {
  const f = fixture(t);
  await Promise.resolve();
  let restored = false;
  const row = { dataset: { sym: "US:SPY" }, querySelector: (selector) => { assert.equal(selector, ".wl-favorite"); return { focus() { restored = true; } }; } };
  f.elements.get("#wlRows").querySelectorAll = () => [row];
  globalThis.document.activeElement = { closest: () => row, classList: { contains: (c) => c === "wl-favorite" } };
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(restored, true);
  f.elements.get("#wlRows").onkeydown({ key: "ArrowDown", target: { closest: () => ({}) }, preventDefault() { assert.fail("Native star-button keys must be preserved"); } });
  assert.equal(f.app.active.cfg.symbol, "US:SPY");
});
