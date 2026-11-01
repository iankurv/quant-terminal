import { parseTf } from "./series.js";

const GRIDS = { "1": 1, "2v": 2, "2h": 2, "3": 3, "4": 4, "6": 6, "8": 8, "16": 16 };
const TYPES = new Set(["candles", "hollow", "bars", "heikin", "line", "linemarkers", "step", "area", "baseline", "columns", "renko", "linebreak", "range", "kagi", "pnf"]);
const SYNC = ["syncSymbol", "syncCrosshair", "syncReplay"];
const DRAWING_POINTS = { trend: 2, ray: 2, extended: 2, hline: 1, hray: 1, vline: 1, channel: 3, rect: 2, fib: 2, measure: 2, long: 2, short: 2, text: 1 };
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim().length > 0;
const fail = (message) => { throw new Error(`Invalid saved chart layout: ${message}`); };

export function validateLayout(snapshot) {
  if (!record(snapshot) || !Object.hasOwn(GRIDS, snapshot.layout)) fail("choose a supported chart grid");
  if (!Array.isArray(snapshot.panes) || snapshot.panes.length !== GRIDS[snapshot.layout]) fail("pane count does not match the chart grid");
  if (!Number.isInteger(snapshot.active) || snapshot.active < 0 || snapshot.active >= snapshot.panes.length) fail("active chart index is out of range");
  for (const pane of snapshot.panes) {
    if (!record(pane) || !text(pane.symbol)) fail("every chart needs a symbol");
    let validTf = false;
    try { validTf = typeof pane.tf === "string" && Number.isFinite(parseTf(pane.tf).seconds); } catch { /* invalid timeframe */ }
    if (!validTf) fail("every chart needs a valid timeframe");
    if (!TYPES.has(pane.type)) fail("unknown chart type");
    if (!Array.isArray(pane.indicators) || !Array.isArray(pane.compare) || !pane.compare.every(text)) fail("indicator and comparison lists are malformed");
    const uids = new Set();
    for (const ind of pane.indicators) {
      if (!record(ind) || !text(ind.id) || !text(ind.uid) || uids.has(ind.uid) || ind.params !== undefined && !record(ind.params)) fail("indicator settings are malformed");
      uids.add(ind.uid);
    }
  }
  if (!record(snapshot.drawings)) fail("drawing storage is malformed");
  for (const [symbol, drawings] of Object.entries(snapshot.drawings)) {
    if (!text(symbol) || !Array.isArray(drawings)) fail("drawing lists are malformed");
    for (const drawing of drawings) {
      if (!record(drawing) || !text(drawing.id) || !Object.hasOwn(DRAWING_POINTS, drawing.type) || !Array.isArray(drawing.points) || drawing.points.length !== DRAWING_POINTS[drawing.type] || !drawing.points.every((p) => record(p) && Number.isFinite(p.time) && Number.isFinite(p.price))) fail("drawing points are malformed");
    }
  }
  if (snapshot.chartSync !== undefined && (!record(snapshot.chartSync) || Object.entries(snapshot.chartSync).some(([key, value]) => !SYNC.includes(key) || typeof value !== "boolean"))) fail("chart synchronization settings are malformed");
  return snapshot;
}

export function captureLayout(state, panes, activePane) {
  const snapshot = structuredClone({
    layout: String(state.layout), panes: panes.map((pane) => pane.cfg), active: panes.indexOf(activePane),
    drawings: state.drawings || {}, chartSync: Object.fromEntries(SYNC.map((key) => [key, !!state.settings?.[key]])),
  });
  return validateLayout(snapshot);
}

export function applyLayout(state, snapshot) {
  // Clone and validate everything before replacing any live chart or drawing state.
  const next = structuredClone(validateLayout(snapshot));
  Object.assign(state, { layout: String(next.layout), panes: next.panes, active: next.active, drawings: next.drawings });
  if (next.chartSync) Object.assign(state.settings ||= {}, next.chartSync);
  return state;
}
