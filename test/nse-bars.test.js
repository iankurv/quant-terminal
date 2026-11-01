import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNseIndexHistory, aggregateNseBars } from "../public/lib/nse-bars.js";

const row = (HistoricalDate, CLOSE, OPEN = "-", HIGH = "-", LOW = "-") => ({ HistoricalDate, OPEN, HIGH, LOW, CLOSE });

test("NSE parsing retains actual OHLC next to earlier closing-only history", () => {
  const result = parseNseIndexHistory([
    row("28 Oct 2026", "13,383.50", "13,376.95", "13,457.75", "13,325.50"),
    row("01 Jan 2020", "6,450.31"),
  ]);
  assert.equal(result.closeOnly, true);
  assert.equal(result.candles[0].closeOnly, true);
  assert.equal(result.candles[1].closeOnly, false);
  assert.equal(result.candles[1].open, 13376.95);
  assert.equal(result.candles[1].high, 13457.75);
  assert.equal(result.candles[1].low, 13325.5);
  assert.equal(result.candles[1].time, Date.UTC(2026, 9, 28) / 1000);
  const recent = aggregateNseBars(result.candles, "1D", 1);
  assert.equal(recent.closeOnly, false);
  assert.equal(recent.partialOhlc, false);
});

test("weekly closing-derived bars use only the first, highest, lowest and last observed closes", () => {
  const daily = parseNseIndexHistory([row("28 Oct 2026", "120"), row("26 Oct 2026", "100"), row("27 Oct 2026", "90"), row("29 Oct 2026", "110")]).candles;
  const result = aggregateNseBars(daily, "1W");
  assert.deepEqual(result.candles, [{ time: Date.UTC(2026, 9, 26) / 1000, open: 100, high: 120, low: 90, close: 110, volume: 0, closeOnly: true, partialOhlc: true }]);
  assert.equal(result.closeOnly, true);
  assert.equal(result.partialOhlc, true);
});

test("mixed monthly bars preserve source OHLC and mark uncertainty in the complete month range", () => {
  const daily = parseNseIndexHistory([
    row("01 Oct 2026", "110", "105", "115", "100"),
    row("02 Oct 2026", "120"),
    row("03 Oct 2026", "108", "119", "125", "106"),
    row("02 Nov 2026", "130", "128", "135", "125"),
  ]).candles;
  const result = aggregateNseBars(daily, "1M");
  assert.deepEqual(result.candles[0], { time: Date.UTC(2026, 9, 1) / 1000, open: 105, high: 125, low: 100, close: 108, volume: 0, closeOnly: false, partialOhlc: true });
  assert.equal(result.candles[1].partialOhlc, false);
  assert.equal(result.closeOnly, false);
  assert.equal(result.partialOhlc, true);
  assert.equal(aggregateNseBars(daily, "1M", 1).partialOhlc, false);
});

test("invalid dates and closes are ignored, while inconsistent OHL is downgraded to a closing observation", () => {
  const parsed = parseNseIndexHistory([
    null, row("31 Feb 2026", "100"), row("00 Oct 2026", "100"), row("28 bad 2026", "100"),
    row("28 Oct 2026", "Infinity"), row("28 Oct 2026", ""), row("28 Oct 2026", "0"),
    row("27 Oct 2026", "100", "110", "90", "80"),
  ]);
  assert.deepEqual(parsed.candles, [{ time: Date.UTC(2026, 9, 27) / 1000, open: 100, high: 100, low: 100, close: 100, volume: 0, closeOnly: true }]);
  assert.throws(() => parseNseIndexHistory({ error: "HTML instead of rows" }), /historical index rows/);
});

test("duplicate days prefer real OHLC, aggregation guards finite ranges and sorts without mutating input", () => {
  const bars = parseNseIndexHistory([row("28 Oct 2026", "100"), row("28 Oct 2026", "100", "90", "110", "85"), row("27 Oct 2026", "95")]).candles;
  assert.equal(bars.length, 2);
  assert.equal(bars[1].closeOnly, false);
  const unordered = [bars[1], { ...bars[0], time: NaN }, { ...bars[0], high: Infinity }, bars[0]];
  const original = [...unordered];
  const result = aggregateNseBars(unordered, "1D");
  assert.equal(result.candles.length, 2);
  assert.equal(result.candles[0].time, bars[0].time);
  assert.equal(result.candles[1].time, bars[1].time);
  assert.deepEqual(unordered, original);
});

test("empty history stays empty and daily observations cannot masquerade as intraday bars", () => {
  assert.deepEqual(parseNseIndexHistory([]), { candles: [], closeOnly: false });
  assert.deepEqual(aggregateNseBars([], "1M"), { candles: [], closeOnly: false, partialOhlc: false });
  assert.throws(() => aggregateNseBars([], "5m"), /cannot provide intraday/);
  for (const limit of [0, -1, NaN, 1.5]) assert.throws(() => aggregateNseBars([], "1D", limit), /positive integer/);
});
