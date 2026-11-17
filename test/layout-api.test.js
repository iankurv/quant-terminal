process.env.QT_AUTH_MODE = "local";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureLayout } from "../public/lib/chart-layouts.js";

process.env.QT_OFFLINE = "1";
process.env.QT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "qt-layout-api-"));
const { start } = await import("../server.js");
const H = { "x-qt": "1", "Content-Type": "application/json" };
let server, base;

async function launch() {
  const running = await start(43000 + Math.floor(Math.random() * 1000));
  server = running.server;
  base = `http://127.0.0.1:${running.port}`;
}
const close = () => new Promise((resolve, reject) => server ? server.close((error) => error ? reject(error) : resolve()) : resolve());
const request = (route, method = "GET", body, headers = H) => fetch(`${base}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const read = async (route) => (await request(route)).json();
const endpoint = (id) => `/api/layouts/${encodeURIComponent(id)}`;

function snapshot(symbol = "YAHOO:^NSEBANK") {
  const pane = { cfg: { symbol, tf: "1M", type: "bars", compare: [], indicators: [
    { id: "rsi", uid: "saved-rsi", params: { length: 2 }, levels: [10, 15, 70] },
    { id: "custom:rsi-swing-drawdown", uid: "saved-drawdown", params: { source: "ind:saved-rsi:value", threshold: 10 } },
  ] } };
  return captureLayout({ layout: "1", settings: { syncCrosshair: true }, drawings: { [symbol]: [{ id: "saved-line", type: "hline", points: [{ time: 100, price: 200 }] }] } }, [pane], pane);
}

before(launch);
after(async () => { await close(); fs.rmSync(process.env.QT_DATA_DIR, { recursive: true, force: true }); });

test("named chart layouts support create, metadata list, load, rename, update and delete", async () => {
  assert.deepEqual(await read("/api/layouts"), []);
  const first = snapshot();
  const createdResponse = await request("/api/layouts", "POST", { name: "NSE monthly", snapshot: first });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.name, "NSE monthly");
  assert.equal(typeof created.id, "string");
  assert.ok(created.id.length > 0);
  assert.ok(Number.isFinite(new Date(created.updatedAt).getTime()));
  assert.deepEqual(created.snapshot, first);
  const listed = await read("/api/layouts");
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), ["id", "layout", "name", "paneCount", "updatedAt"]);
  assert.equal(listed[0].layout, "1");
  assert.equal(listed[0].paneCount, 1);
  assert.equal(listed[0].snapshot, undefined);
  assert.deepEqual(await read(endpoint(created.id)), created);

  const renamed = await (await request(endpoint(created.id), "PUT", { name: "NSE close review" })).json();
  assert.equal(renamed.id, created.id);
  assert.equal(renamed.name, "NSE close review");
  assert.deepEqual(renamed.snapshot, first);
  const next = snapshot("US:SPY");
  const updatedResponse = await request(endpoint(created.id), "PUT", { snapshot: next });
  assert.equal(updatedResponse.status, 200);
  const updated = await updatedResponse.json();
  assert.equal(updated.name, renamed.name);
  assert.deepEqual(updated.snapshot, next);
  assert.equal(updated.snapshot.panes[0].indicators[1].params.source, "ind:saved-rsi:value");
  assert.deepEqual(await (await request(endpoint(created.id), "DELETE")).json(), { ok: true });
  assert.deepEqual(await read("/api/layouts"), []);
});

test("invalid names or corrupt snapshots never overwrite an existing saved layout", async (t) => {
  const original = await (await request("/api/layouts", "POST", { name: "Safe layout", snapshot: snapshot() })).json();
  t.after(() => request(endpoint(original.id), "DELETE"));
  const bad = snapshot();
  bad.panes[0].tf = "not a timeframe";
  for (const body of [{ name: "" }, { name: "  " }, { name: ["Bad name"] }, { snapshot: bad }, { snapshot: { ...snapshot(), active: 3 } }]) {
    const response = await request(endpoint(original.id), "PUT", body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof (await response.json()).error, "string");
    assert.deepEqual(await read(endpoint(original.id)), original);
  }
  for (const body of [{ name: "", snapshot: snapshot() }, { name: "Bad snapshot", snapshot: bad }, { name: "Missing snapshot" }]) {
    assert.equal((await request("/api/layouts", "POST", body)).status, 400);
  }
  assert.equal((await read("/api/layouts")).length, 1);
});

test("case-insensitive duplicate names are rejected on both create and rename", async (t) => {
  const first = await (await request("/api/layouts", "POST", { name: "Sector review", snapshot: snapshot() })).json();
  const second = await (await request("/api/layouts", "POST", { name: "US review", snapshot: snapshot("US:SPY") })).json();
  t.after(async () => { await request(endpoint(first.id), "DELETE"); await request(endpoint(second.id), "DELETE"); });
  assert.equal((await request("/api/layouts", "POST", { name: "SECTOR REVIEW", snapshot: snapshot() })).status, 409);
  assert.equal((await request(endpoint(second.id), "PUT", { name: "sector review" })).status, 409);
  assert.deepEqual(await read(endpoint(second.id)), second);
  assert.equal((await read("/api/layouts")).length, 2);
});

test("missing IDs return 404 and all layout mutations require the local write header", async (t) => {
  const created = await (await request("/api/layouts", "POST", { name: "Protected layout", snapshot: snapshot() })).json();
  t.after(() => request(endpoint(created.id), "DELETE"));
  for (const [method, body] of [["GET", undefined], ["PUT", { name: "Missing" }], ["DELETE", undefined]]) {
    assert.equal((await request("/api/layouts/not-a-layout", method, body)).status, 404);
  }
  const withoutHeader = { "Content-Type": "application/json" };
  assert.equal((await request("/api/layouts", "POST", { name: "Forbidden", snapshot: snapshot() }, withoutHeader)).status, 403);
  assert.equal((await request(endpoint(created.id), "PUT", { name: "Forbidden" }, withoutHeader)).status, 403);
  assert.equal((await request(endpoint(created.id), "DELETE", undefined, withoutHeader)).status, 403);
  assert.deepEqual(await read(endpoint(created.id)), created);
});

test("saved layouts survive unrelated state writes and a server restart in their separate store", async (t) => {
  const created = await (await request("/api/layouts", "POST", { name: "Durable layout", snapshot: snapshot() })).json();
  t.after(() => request(endpoint(created.id), "DELETE"));
  assert.equal((await request("/api/state", "PUT", { layouts: [], chartLayouts: { fake: "overwrite" }, panes: [], favoriteSymbols: ["US:AAPL"] })).status, 200);
  assert.deepEqual(await read(endpoint(created.id)), created);
  const file = path.join(process.env.QT_DATA_DIR, "chart-layouts.json");
  assert.ok(fs.existsSync(file));
  const persisted = fs.readFileSync(file, "utf8");
  assert.doesNotThrow(() => JSON.parse(persisted));
  assert.ok(persisted.includes(created.id));
  await close();
  await launch();
  assert.deepEqual(await read(endpoint(created.id)), created);
  assert.equal((await read("/api/layouts")).length, 1);
});
