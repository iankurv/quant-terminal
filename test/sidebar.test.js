import { test } from "node:test";
import assert from "node:assert/strict";
import { initSidebarResize } from "../public/js/sidebar.js";

function fixture(t, sidebarWidth) {
  const previous = { document: globalThis.document, window: globalThis.window };
  t.after(() => Object.assign(globalThis, previous));
  function element(width = 0) {
    const listeners = new Map(), attributes = new Map(), classes = new Set();
    return {
      style: {}, width, captured: null,
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
      getBoundingClientRect() { return { width: parseFloat(this.style.width) || this.width }; },
      setAttribute: (name, value) => attributes.set(name, String(value)),
      getAttribute: (name) => attributes.get(name),
      addEventListener(name, callback) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(callback); },
      removeEventListener(name, callback) { listeners.set(name, (listeners.get(name) || []).filter((fn) => fn !== callback)); },
      setPointerCapture(id) { this.captured = id; },
      hasPointerCapture(id) { return this.captured === id; },
      releasePointerCapture(id) { if (this.captured === id) { this.captured = null; this.emit("lostpointercapture", { pointerId: id }); } },
      focus() { globalThis.document.activeElement = this; },
      emit(name, overrides = {}) {
        const event = { pointerId: 1, button: 0, isPrimary: true, clientX: 1000, preventDefault() { this.defaultPrevented = true; }, ...overrides };
        for (const fn of listeners.get(name) || []) fn(event);
        this[`on${name}`]?.(event);
        return event;
      },
    };
  }
  const main = element(1400), drawbar = element(44), handle = element(6), side = element(300), body = element(), viewport = element();
  const elements = { ".main": main, ".drawbar": drawbar, "#sideResize": handle, "#sidePanel": side };
  globalThis.document = { body, querySelector: (selector) => { assert(elements[selector], `Unexpected selector: ${selector}`); return elements[selector]; } };
  globalThis.window = viewport;
  const app = { settings: { sidebarWidth }, saves: 0, persist() { this.saves++; } };
  initSidebarResize(app);
  return { app, main, handle, side, body, viewport, width: () => parseFloat(side.style.width) };
}

test("dragging the divider widens the watchlist and saves only when the drag ends", (t) => {
  const f = fixture(t);
  const down = f.handle.emit("pointerdown");
  assert.equal(down.defaultPrevented, true);
  assert.equal(f.handle.captured, 1);
  assert.equal(f.body.classList.contains("sidebar-resizing"), true);
  f.handle.emit("pointermove", { clientX: 900 });
  assert.equal(f.width(), 400);
  f.handle.emit("pointermove", { clientX: 850 });
  assert.equal(f.width(), 450);
  assert.equal(f.app.saves, 0);
  f.handle.emit("pointerup", { clientX: 850 });
  assert.equal(f.app.settings.sidebarWidth, 450);
  assert.equal(f.app.saves, 1);
  assert.equal(f.handle.captured, null);
  assert.equal(f.body.classList.contains("sidebar-resizing"), false);
  assert.equal(f.handle.getAttribute("aria-valuenow"), "450");
});

test("unrelated pointers and non-primary buttons do not resize the sidebar", (t) => {
  const f = fixture(t);
  f.handle.emit("pointerdown", { button: 2 });
  f.handle.emit("pointermove", { clientX: 700 });
  assert.equal(f.width(), 300);
  f.handle.emit("pointerdown", { isPrimary: false });
  assert.equal(f.handle.captured, null);
  f.handle.emit("pointerdown");
  f.handle.emit("pointermove", { pointerId: 2, clientX: 700 });
  f.handle.emit("pointerup", { pointerId: 2, clientX: 700 });
  assert.equal(f.width(), 300);
  assert.equal(f.app.saves, 0);
  f.handle.emit("pointermove", { clientX: 950 });
  f.handle.emit("pointerup", { clientX: 950 });
  assert.equal(f.width(), 350);
  assert.equal(f.app.saves, 1);
});

for (const ending of ["pointercancel", "lostpointercapture", "blur"]) {
  test(`${ending} ends a drag without leaving the page in resize mode`, (t) => {
    const f = fixture(t);
    f.handle.emit("pointerdown");
    f.handle.emit("pointermove", { clientX: 920 });
    (ending === "blur" ? f.viewport : f.handle).emit(ending);
    assert.equal(f.body.classList.contains("sidebar-resizing"), false);
    assert.equal(f.app.settings.sidebarWidth, 380);
    assert.equal(f.app.saves, 1);
    f.handle.emit("pointermove", { clientX: 700 });
    f.handle.emit("pointerup", { clientX: 700 });
    assert.equal(f.width(), 380);
    assert.equal(f.app.saves, 1);
  });
}

test("saved widths restore, resize within bounds, and survive a temporarily smaller window", (t) => {
  const f = fixture(t, 700);
  assert.equal(f.width(), 700);
  assert.equal(f.handle.getAttribute("aria-valuemin"), "260");
  assert.equal(f.handle.getAttribute("aria-valuemax"), "1030");
  f.main.width = 1000;
  f.viewport.emit("resize");
  assert.equal(f.width(), 630);
  assert.equal(f.app.settings.sidebarWidth, 700);
  f.main.width = 1400;
  f.viewport.emit("resize");
  assert.equal(f.width(), 700);
  assert.equal(f.app.saves, 0);
  f.handle.emit("pointerdown");
  f.handle.emit("pointermove", { clientX: -5000 });
  assert.equal(f.width(), 1030);
  f.handle.emit("pointermove", { clientX: 5000 });
  assert.equal(f.width(), 260);
  f.handle.emit("pointerup", { clientX: 5000 });
  assert.equal(f.app.settings.sidebarWidth, 260);
});

test("invalid saved widths use the default", async (t) => {
  for (const value of [undefined, null, "600", NaN, Infinity]) {
    await t.test(String(value), (t) => {
      const f = fixture(t, value);
      assert.equal(f.width(), 300);
      assert.equal(f.app.saves, 0);
    });
  }
});

test("keyboard resizing and double-click reset are accessible and persisted", (t) => {
  const f = fixture(t, 400);
  assert.equal(f.handle.emit("keydown", { key: "ArrowLeft" }).defaultPrevented, true);
  assert.equal(f.width(), 420);
  f.handle.emit("keydown", { key: "ArrowRight", shiftKey: true });
  assert.equal(f.width(), 370);
  f.handle.emit("keydown", { key: "Home" });
  assert.equal(f.width(), 260);
  f.handle.emit("keydown", { key: "End" });
  assert.equal(f.width(), 1030);
  const saves = f.app.saves;
  assert.equal(f.handle.emit("keydown", { key: "Tab" }).defaultPrevented, undefined);
  assert.equal(f.app.saves, saves);
  f.handle.emit("dblclick");
  assert.equal(f.width(), 300);
  assert.equal(f.app.settings.sidebarWidth, 300);
  assert.equal(f.app.saves, saves + 1);
  assert.match(f.handle.getAttribute("aria-valuetext"), /300/);
});
