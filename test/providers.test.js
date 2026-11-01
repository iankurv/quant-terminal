// Provider fallbacks with a fake network: no live calls. Each case is a real bug found by
// blocking hosts: Binance blocked made "BTCUSDT" resolve to a US stock, and a firewall that
// silently drops Binance cost a full timeout on every chart.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.QT_TIMEOUT_MS = "300";
process.env.QT_DATA_DIR = mkdtempSync(path.join(tmpdir(), "qt-provider-cache-"));
after(() => rmSync(process.env.QT_DATA_DIR, { recursive: true, force: true }));
const btc = JSON.parse(
  readFileSync(new URL("./fixtures/btc-1d.json", import.meta.url), "utf8"),
);
let mode = {}; // host -> 'drop' | 'dns' | status code
const calls = [];
let yahooResponse;
const yahooRequests = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  calls.push(u.host);
  const m = mode[u.host] ?? mode["*"];
  if (m === "drop") {
    // A real dropped connection holds a socket open. The fake one has nothing keeping the event
    // loop alive, and Node before 24 unrefs AbortSignal.timeout, so hold a timer until the abort.
    const keepAlive = setTimeout(() => {}, 10000);
    return new Promise((_, rej) =>
      opts.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        rej(opts.signal.reason);
      }),
    );
  }
  if (m === "dns")
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  if (m) return new Response("blocked", { status: m });
  if (u.host === "query1.finance.yahoo.com" && yahooResponse) {
    yahooRequests.push(u);
    return Response.json(yahooResponse);
  }
  if (u.host === "api.exchange.coinbase.com") {
    const end = Date.parse(u.searchParams.get("end")) / 1000;
    const rows = btc
      .filter((b) => b.time < end)
      .slice(-300)
      .reverse()
      .map((b) => [b.time, b.low, b.high, b.open, b.close, b.volume]);
    return Response.json(rows);
  }
  return new Response("not mocked", { status: 404 });
};
const P = await import("../lib/providers.js");

test("exchange-qualified Indian stock and long index symbols resolve without losing characters", async () => {
  for (const symbol of ["YAHOO:M&M.NS", "YAHOO:M&M.BO", "YAHOO:NIFTY_MIDSMALL_HEALTHCARE.NS", "US:BRK-B", "US:ABR-PD"])
    assert.equal((await P.resolve(symbol)).id, symbol);
  for (const symbol of ["YAHOO:BAD?<script>", "YAHOO:BAD#NAME", "BINANCE:BTC&interval=1m", "YAHOO:M&M.NS&interval=1m", "YAHOO:" + "A".repeat(61)])
    await assert.rejects(P.resolve(symbol));
});

test("NSE history keeps real closing values and flags missing OHLC instead of inventing candles", () => {
  const r = P.parseNseIndexHistory([
    { HistoricalDate: "28 Oct 2026", OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "15,503.60" },
    { HistoricalDate: "27 Oct 2026", OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "15480.24" },
    { HistoricalDate: "bad", CLOSE: "3" },
    { HistoricalDate: "26 Oct 2026", CLOSE: "-" },
  ]);
  assert.equal(r.closeOnly, true);
  assert.equal(r.candles.length, 2);
  assert.equal(r.candles[1].close, 15503.6);
  assert.equal(r.candles[0].time, Date.UTC(2026, 9, 27) / 1000);
  const real = P.parseNseIndexHistory([{ HistoricalDate: "28 Oct 2026", OPEN: "100", HIGH: "110", LOW: "95", CLOSE: "105" }]);
  assert.equal(real.closeOnly, false);
  assert.equal(real.candles[0].high, 110);
  assert.throws(() => P.parseNseIndexHistory({ html: "blocked" }), /historical index rows/);
});

test("missing Yahoo sectors load official NSE history with cached yearly requests and no intraday fabrication", async (t) => {
  const requests = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, "https://www.niftyindices.com/BackPage/getHistoricaldatatabletoString");
    const p = JSON.parse(JSON.parse(opts.body).cinfo);
    requests.push(p);
    assert.equal(p.name, "NIFTY POWER");
    assert.ok(Date.parse(p.endDate) - Date.parse(p.startDate) <= 365 * 86400e3);
    const year = p.startDate.slice(-4);
    return Response.json([{ HistoricalDate: `02 Jan ${year}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "100" }, { HistoricalDate: `03 Jan ${year}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "110" }]);
  };
  const r = await P.getCandles("NSE:NIFTY_POWER", "1D", 10);
  assert.equal(r.provider, "NSE Indices (daily history)");
  assert.equal(r.closeOnly, true);
  assert.ok(r.candles.length > 0);
  assert.match(r.notes.join(" "), /closing values only/);
  const before = requests.length;
  await P.getCandles("NSE:NIFTY_POWER", "1D", 10);
  assert.equal(requests.length, before);
  await assert.rejects(P.getCandles("NSE:NIFTY_POWER", "5m", 10), /Choose 1D, 1W or 1M/);
  assert.equal(requests.length, before);
});

test("a Yahoo sector with only one quote falls back to official history using NSE's trading name", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let yahooCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('finance.yahoo.com')) { yahooCalls++; return Response.json({ chart: { result: [{ timestamp: [Date.UTC(2026, 9, 28) / 1000], meta: {}, indicators: { quote: [{ open: [100], high: [100], low: [100], close: [100], volume: [0] }] } }] } }); }
    const p = JSON.parse(JSON.parse(opts.body).cinfo);
    assert.equal(p.name, "NIFTY CONSR DURBL");
    const year = p.startDate.slice(-4);
    return Response.json([{ HistoricalDate: `02 Jan ${year}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "100" }, { HistoricalDate: `03 Jan ${year}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "110" }]);
  };
  const r = await P.getCandles("YAHOO:NIFTY_CONSR_DURBL.NS", "1D", 10);
  assert.equal(r.symbol, "YAHOO:NIFTY_CONSR_DURBL.NS");
  assert.equal(r.provider, "NSE Indices (daily history)");
  assert.ok(r.candles.length > 1);
  await P.getCandles("YAHOO:NIFTY_CONSR_DURBL.NS", "1W", 10);
  assert.equal(yahooCalls, 1, "do not retry a known sparse Yahoo source on every chart selection");
  const fresh = await import(`../lib/providers.js?source-preference-test=${Date.now()}`);
  await fresh.getCandles("YAHOO:NIFTY_CONSR_DURBL.NS", "1D", 11);
  assert.equal(yahooCalls, 1, "keep the working source preference across restarts too");
});

test("failed speculative older years cannot hide complete recent NSE history", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, opts) => {
    const p = JSON.parse(JSON.parse(opts.body).cinfo), year = new Date().getUTCFullYear();
    if (Number(p.startDate.slice(-4)) !== year) return new Response("unavailable", { status: 500 });
    return Response.json(Array.from({ length: 30 }, (_, i) => ({ HistoricalDate: `${String(i + 1).padStart(2, "0")} Jan ${year}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "100" })));
  };
  const r = await P.getCandles("NSE:NIFTY_NBFC", "1D", 20);
  assert.equal(r.candles.length, 20);
});

test("NSE years load in bounded parallel batches and persist across provider restarts", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const year = new Date().getUTCFullYear();
  let release, started, active = 0, maximum = 0, calls = 0;
  const gate = new Promise((r) => { release = r; });
  const firstBatch = new Promise((r) => { started = r; });
  globalThis.fetch = async (url, opts) => {
    const p = JSON.parse(JSON.parse(opts.body).cinfo), y = Number(p.startDate.slice(-4));
    calls++; active++; maximum = Math.max(maximum, active);
    if (active === 4) started();
    await gate;
    active--;
    return Response.json(y >= year - 3 ? [{ HistoricalDate: `02 Jan ${y}`, OPEN: "-", HIGH: "-", LOW: "-", CLOSE: "100" }] : []);
  };
  const pending = P.getCandles("NSE:NIFTY_RETAIL", "1M", 120);
  await firstBatch;
  assert.equal(calls, 4);
  release();
  const result = await pending;
  assert.equal(maximum, 4);
  assert.equal(calls, 8, "stop after the history ends rather than requesting every remaining year");
  assert.equal(result.candles.length, 4);
  assert.ok(result.candles.every((b) => b.closeOnly && b.partialOhlc));
  const fresh = await import(`../lib/providers.js?persistent-cache-test=${Date.now()}`);
  globalThis.fetch = async () => { throw new Error("A saved historical year should not need the network"); };
  assert.deepEqual(await fresh.getCandles("NSE:NIFTY_RETAIL", "1M", 120), result);
});

test("with Binance blocked, crypto still resolves as crypto and loads from Coinbase", async () => {
  mode = {
    "api.binance.com": 451,
    "data-api.binance.vision": 451,
    "api.binance.us": 451,
  };
  for (const s of ["BTCUSDT", "btc", "ETH-USD", "SOL/USDT"])
    assert.equal((await P.resolve(s)).exchange, "BINANCE", s);
  assert.equal((await P.resolve("AAPL")).exchange, "US");
  const r = await P.getCandles("BTCUSDT", "1D", 100);
  assert.equal(r.provider, "Coinbase");
  assert.equal(r.candles.length, 100);
});

test("a silently dropped host costs one timeout, then is skipped", async () => {
  mode = {
    "api.binance.com": "drop",
    "data-api.binance.vision": "drop",
    "api.binance.us": "drop",
  };
  let t = Date.now();
  const a = await P.getCandles("BINANCE:ETHUSDT", "1D", 50);
  assert.equal(a.provider, "Coinbase");
  assert.ok(
    Date.now() - t < 1500,
    `first fallback took ${Date.now() - t} ms (three hosts should time out together)`,
  );
  t = Date.now();
  calls.length = 0;
  const b = await P.getCandles("BINANCE:SOLUSDT", "1D", 50);
  assert.equal(b.provider, "Coinbase");
  assert.ok(Date.now() - t < 200, "second chart skips the dead hosts");
  assert.ok(
    !calls.some((h) => h.includes("binance")),
    "no new Binance calls while it is marked down",
  );
});

test("network failures are upstream errors (the server answers 502)", async () => {
  mode = { "*": "dns" };
  await assert.rejects(P.economicCalendar(), (e) => e.upstream === true);
});

test("the chart note for a fallback is plain words: no hostnames or HTTP codes", async () => {
  // A Skool member saw "Using Kraken (Yahoo: query1.finance.yahoo.com returned HTTP 429)" on a chart and had to ask what it meant.
  mode = { "api.binance.com": 451, "data-api.binance.vision": 451, "api.binance.us": 451 };
  const r = await P.getCandles("BTCUSDT", "1D", 100);
  const text = r.notes.join(" ");
  assert.match(text, /Binance isn't answering right now, so this chart uses Coinbase\./);
  assert.doesNotMatch(text, /HTTP|\.com|returned/);
});

test("Kraken pairs are keyed by the names everyone else uses (BTC, DOGE), valued by Kraken's own", async () => {
  const { krakenPairMap } = await import("../lib/providers.js");
  const m = krakenPairMap({
    XXBTZUSD: { altname: "XBTUSD", wsname: "XBT/USD", status: "online" },
    XDGUSD: { altname: "XDGUSD", wsname: "XDG/USD", status: "online" },
    SOLUSD: { altname: "SOLUSD", wsname: "SOL/USD", status: "online" },
    OLDUSD: { altname: "OLDUSD", wsname: "OLD/USD", status: "delisted" },
  });
  assert.equal(m.get("BTCUSD"), "XBTUSD");
  assert.equal(m.get("DOGEUSD"), "XDGUSD");
  assert.equal(m.get("SOLUSD"), "SOLUSD");
  assert.equal(m.has("OLDUSD"), false);
});

test("Yahoo monthly history keeps its interval and merges the latest session into its month", async () => {
  mode = {};
  const month = (m) => Date.UTC(2026, m, 1) / 1000;
  yahooResponse = { chart: { result: [{
    meta: { gmtoffset: 19800 },
    timestamp: [month(8) - 19800, month(9) - 19800, month(9) + 18 * 86400 + 36000],
    indicators: { quote: [{
      open: [30, 31, 35], high: [33, 36, 37], low: [29, 30, 34],
      close: [31, 35, 36], volume: [100, 200, 50],
    }] },
  }] } };
  try {
    const r = await P.getCandles("YAHOO:ITBEES.NS", "1M", 100);
    assert.equal(r.provider, "Yahoo");
    assert.deepEqual(r.candles, [
      { time: month(8), open: 30, high: 33, low: 29, close: 31, volume: 100 },
      { time: month(9), open: 31, high: 37, low: 30, close: 36, volume: 250 },
    ]);
    const q = yahooRequests.at(-1).searchParams;
    assert.equal(q.get("interval"), "1mo");
    assert.equal(q.get("range"), null);
    assert.equal(q.get("period1"), "0");
    assert.ok(Number(q.get("period2")) > month(9));
  } finally {
    yahooResponse = undefined;
  }
});

test("Yahoo's live quote updates the current five-minute candle without resetting OHLC or volume", () => {
  const start = Date.UTC(2026, 9, 21, 5, 40) / 1000;
  const parsed = P.parseYahoo({ chart: { result: [{
    timestamp: [start, start + 81],
    indicators: { quote: [{ open: [100, 102], high: [105, 102], low: [99, 102], close: [101, 102], volume: [20, 0] }] },
  }] } }, "5m");
  assert.deepEqual(parsed, [{ time: start, open: 100, high: 105, low: 99, close: 102, volume: 20 }]);
});

test("Yahoo hourly live updates keep the exchange's session alignment", () => {
  const start = Date.UTC(2026, 9, 21, 3, 45) / 1000;
  const parsed = P.parseYahoo({ chart: { result: [{
    timestamp: [start, start + 900, start + 3600, start + 3605],
    indicators: { quote: [{ open: [100, 101, 103, 104], high: [102, 101, 105, 104], low: [99, 101, 102, 104], close: [100, 101, 103, 104], volume: [20, 0, 30, 0] }] },
  }] } }, "1h");
  assert.deepEqual(parsed.map((b) => b.time), [start, start + 3600]);
  assert.equal(parsed[0].close, 101);
  assert.equal(parsed[1].close, 104);
});

test("recent stock prices refresh within five seconds while full history stays cached", async (t) => {
  mode = {};
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  yahooResponse = { chart: { result: [{
    meta: { gmtoffset: 0 }, timestamp: [Date.UTC(2026, 9, 1) / 1000],
    indicators: { quote: [{ open: [30], high: [40], low: [29], close: [31], volume: [100] }] },
  }] } };
  try {
    for (const tf of ["1D", "1W", "1M"]) {
      const before = yahooRequests.length;
      await Promise.all([P.getCandles("YAHOO:FRESH.NS", tf, 5), P.getCandles("YAHOO:FRESH.NS", tf, 5)]);
      assert.equal(yahooRequests.length, before + 1, "concurrent updates share one upstream request");
      const q = yahooRequests.at(-1).searchParams;
      assert.ok(Number(q.get("period2")) - Number(q.get("period1")) < 2 * 365 * 86400, "refresh requests only recent history");
      await P.getCandles("YAHOO:FRESH.NS", tf, 100);
    }
    yahooResponse.chart.result[0].indicators.quote[0].close[0] = 39;
    t.mock.timers.tick(5000);
    for (const tf of ["1D", "1W", "1M"]) {
      assert.equal((await P.getCandles("YAHOO:FRESH.NS", tf, 5)).candles.at(-1).close, 39);
      assert.equal((await P.getCandles("YAHOO:FRESH.NS", tf, 100)).candles.at(-1).close, 31);
    }
  } finally {
    yahooResponse = undefined;
    t.mock.timers.reset();
  }
});

test("switching charts ignores an old price update and stops its refresh loop", async (t) => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const { api } = await import("../public/js/api.js");
  const original = api.candles;
  const pending = [], merged = [];
  api.candles = (symbol) => new Promise((resolve) => pending.push({ symbol, resolve }));
  const pane = { cfg: { symbol: "US:SPY", tf: "1D" }, merge: (bars) => merged.push(bars) };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    ChartPane.prototype.poll.call(pane);
    t.mock.timers.tick(5000);
    assert.equal(pending[0].symbol, "US:SPY");
    ChartPane.prototype.stopLive.call(pane);
    pane.cfg.symbol = "US:QQQ";
    ChartPane.prototype.poll.call(pane);
    pending[0].resolve({ candles: [{ close: 100 }] });
    await Promise.resolve();
    assert.deepEqual(merged, [], "SPY cannot overwrite the QQQ chart");
    t.mock.timers.tick(5000);
    assert.deepEqual(pending.map((p) => p.symbol), ["US:SPY", "US:QQQ"]);
    pending[1].resolve({ candles: [{ close: 200 }] });
    await Promise.resolve();
    assert.deepEqual(merged, [[{ close: 200 }]]);
    ChartPane.prototype.stopLive.call(pane);
    t.mock.timers.tick(60000);
    assert.equal(pending.length, 2, "stopping does not leave a refresh loop running");
  } finally {
    api.candles = original;
    t.mock.timers.reset();
    delete globalThis.window;
  }
});

test("stock refresh slows down after an error and returns to five seconds on success", async (t) => {
  globalThis.window = { LightweightCharts: {} };
  const { ChartPane } = await import("../public/js/chart.js");
  const { api } = await import("../public/js/api.js");
  const original = api.candles;
  let count = 0;
  api.candles = async () => {
    if (++count === 1) throw new Error("source busy");
    return { candles: [] };
  };
  const pane = { cfg: { symbol: "US:SPY", tf: "1D" }, merge() {} };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    ChartPane.prototype.poll.call(pane);
    t.mock.timers.tick(5000);
    await Promise.resolve();
    t.mock.timers.tick(9999);
    assert.equal(count, 1, "a failed source gets a longer pause");
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(count, 2);
    t.mock.timers.tick(5000);
    await Promise.resolve();
    assert.equal(count, 3, "successful updates restore the normal interval");
  } finally {
    ChartPane.prototype.stopLive.call(pane);
    api.candles = original;
    t.mock.timers.reset();
    delete globalThis.window;
  }
});

test("XAUUSD charts gold, and falls back to PAXG when Yahoo is down", async () => {
  mode = { "query1.finance.yahoo.com": 429, "query2.finance.yahoo.com": 429 };
  for (const s of ["XAUUSD", "xau/usd", "FX:XAUUSD"])
    assert.equal((await P.resolve(s)).id, "FX:XAUUSD", s);
  assert.equal((await P.resolve("XAGUSD")).id, "FX:XAGUSD");
  assert.equal((await P.resolve("GOLD")).exchange, "US", "Barrick's ticker stays a stock");
  for (const s of ["^FTSE", "YAHOO:^FTSE"])
    assert.equal((await P.resolve(s)).id, "YAHOO:^FTSE", s);
  calls.length = 0;
  const r = await P.getCandles("XAUUSD", "1D", 50).catch((e) => e);
  assert.ok(
    calls.some((h) => h.includes("binance") || h.includes("coinbase")),
    "gold tries the PAXG token feeds after Yahoo",
  );
  if (!(r instanceof Error)) assert.ok(r.notes.some((n) => n.includes("PAXG")));
});
