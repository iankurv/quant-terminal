import { bucketStart, parseTf, resample } from "./series.js";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const number = (value) => value == null || String(value).trim() === "" ? NaN : Number(String(value).replace(/,/g, ""));
const validRange = (b) => [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0) && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close);

function historyTime(value) {
  const m = /^(\d{1,2})\s+([a-z]{3})\s+(\d{4})$/i.exec(String(value || "").trim());
  if (!m) return NaN;
  const day = Number(m[1]), month = MONTHS.indexOf(m[2].toLowerCase()), year = Number(m[3]);
  if (month < 0) return NaN;
  const time = Date.UTC(year, month, day), date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day ? time / 1000 : NaN;
}

function orderedUnique(bars) {
  const byTime = new Map();
  for (const b of bars) {
    const previous = byTime.get(b.time);
    // Prefer the source's real OHLC when the same day also appears as a closing-only observation.
    if (!previous || previous.closeOnly && !b.closeOnly) byTime.set(b.time, b);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export function parseNseIndexHistory(rows) {
  if (!Array.isArray(rows)) throw Object.assign(new Error("NSE did not return historical index rows"), { upstream: true });
  const bars = [];
  for (const row of rows) {
    const time = historyTime(row?.HistoricalDate), close = number(row?.CLOSE);
    if (!Number.isFinite(time) || !Number.isFinite(close) || close <= 0) continue;
    const bar = { time, open: number(row.OPEN), high: number(row.HIGH), low: number(row.LOW), close, volume: 0 };
    const closeOnly = !validRange(bar);
    bars.push(closeOnly ? { ...bar, open: close, high: close, low: close, closeOnly } : { ...bar, closeOnly });
  }
  const candles = orderedUnique(bars);
  return { candles, closeOnly: candles.some((b) => b.closeOnly) };
}

// A range containing a closing-only day is an observed range, not a complete intraday high/low.
export function aggregateNseBars(daily, tf, limit = Infinity) {
  if (parseTf(tf).seconds < 86400) throw new RangeError("NSE daily history cannot provide intraday bars");
  if (!(limit === Infinity || Number.isInteger(limit) && limit > 0)) throw new RangeError("NSE bar limit must be a positive integer");
  const bars = orderedUnique(daily.filter((b) => b && Number.isFinite(b.time) && validRange(b)));
  const provenance = new Map();
  for (const b of bars) {
    const time = bucketStart(b.time, tf);
    const p = provenance.get(time) || { closeOnly: true, partialOhlc: false };
    p.closeOnly &&= !!b.closeOnly;
    p.partialOhlc ||= !!b.closeOnly || !!b.partialOhlc;
    provenance.set(time, p);
  }
  const candles = resample(bars, tf).slice(-limit).map((b) => ({ ...b, ...provenance.get(b.time) }));
  return { candles, closeOnly: candles.length > 0 && candles.every((b) => b.closeOnly), partialOhlc: candles.some((b) => b.partialOhlc) };
}
