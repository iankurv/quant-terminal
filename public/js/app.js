import { api, download, esc, ticker, exchange } from "./api.js";
import { ChartPane, CHART_TYPES, newUid, RSI_DRAWDOWN_ID } from "./chart.js";
import { TOOLS } from "./drawings.js";
import {
  INDICATORS,
  BY_ID,
  registerIndicator,
  compute,
} from "../lib/indicators.js";
import { parseTf, toCsv } from "../lib/series.js";
import { initPanels } from "./panels.js";
import { initSidebarResize } from "./sidebar.js";
import { initAccount } from "./account.js";
import { sessionUserId } from "./session-context.js";
import { captureLayout, validateLayout, applyLayout } from "../lib/chart-layouts.js";

const $ = (s, el = document) => el.querySelector(s);
const TF_QUICK = ["1m", "5m", "15m", "1h", "4h", "1D", "1W", "1M"];
const LAYOUTS = { 1: 1, "2v": 2, "2h": 2, 3: 3, 4: 4, 6: 6, 8: 8, 16: 16 };
const DEFAULT_WATCHLISTS = {
  Main: [
    "BINANCE:BTCUSDT",
    "BINANCE:ETHUSDT",
    "BINANCE:SOLUSDT",
    "US:AAPL",
    "US:NVDA",
    "US:SPY",
    "US:QQQ",
    "FX:EURUSD",
  ],
};

export class App {
  constructor() {
    this.panes = [];
    this.active = null;
    this.tool = "cursor";
    this.prices = {};
    this.priceListeners = new Set();
    this.saveTimer = null;
    this.layoutSaveQueue = Promise.resolve();
    this.layoutHashes = new Map();
  }

  async init() {
    if (!await initAccount()) return;
    let state = {};
    try {
      state = await api.get("/api/state");
    } catch {
      /* first run */
    }
    this.state = {
      layout: "1",
      panes: [
        {
          symbol: "BINANCE:BTCUSDT",
          tf: "1D",
          type: "candles",
          indicators: [
            { uid: newUid(), id: "ema", params: { length: 21 } },
            { uid: newUid(), id: "rsi", params: {} },
          ],
        },
      ],
      watchlists: DEFAULT_WATCHLISTS,
      favoriteSymbols: [],
      activeWatchlist: "Main",
      drawings: {},
      settings: {},
      paper: null,
      strategies: {},
      ...state,
    };
    this.settings = {
      theme: "dark",
      volume: true,
      candleCountdown: true,
      bars: 3000,
      utc: false,
      stayInDrawMode: false,
      syncCrosshair: false,
      ...this.state.settings,
    };
    this.state.settings = this.settings;
    try {
      const layouts = await api.get("/api/layouts");
      this.currentSavedLayout = layouts.find((x) => x.id === this.state.activeChartLayoutId) || null;
    } catch { /* named layouts can still be opened again after a connection failure */ }
    document.documentElement.dataset.theme = this.settings.theme;
    await this.loadCustomIndicators();
    this.buildToolbar();
    this.buildDrawbar();
    this.setLayout(this.state.layout, false);
    this.panels = initPanels(this);
    initSidebarResize(this);
    this.bindKeys();
    this.listenAlerts();
    this.checkHealth();
    setInterval(() => this.checkHealth(), 60000);
  }

  // ---------- persistence ----------
  persist() {
    this.state.panes = this.panes.map((p) => p.cfg);
    this.state.active = this.panes.indexOf(this.active);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(
      () => {
        this.saveNamedLayout().catch((e) => this.toast(`Couldn't save layout: ${esc(e.message)}`, "err"));
        api
          .put("/api/state", this.state)
          .then((r) => {
            if (!r.watchlistsStale) return;
            Object.assign(this.state, { watchlists: r.watchlists, watchlistsRevision: r.watchlistsRevision, symbolNames: r.symbolNames });
            if (r.defaultWatchlistsVersion) this.state.defaultWatchlistsVersion = r.defaultWatchlistsVersion;
            if (!this.state.watchlists[this.state.activeWatchlist]) this.state.activeWatchlist = Object.keys(this.state.watchlists)[0];
            this.panels?.refreshWatchlists?.();
          })
          .catch((e) => this.toast(`Couldn't save: ${e.message}`, "err"));
      },
      400,
    );
  }
  getDrawings(symbol) {
    return structuredClone(this.state.drawings[symbol] || []);
  }
  saveDrawings(symbol, items) {
    this.state.drawings[symbol] = items.map(
      ({ id, type, points, text, color, rr }) => ({
        id,
        type,
        points,
        text,
        color,
        rr,
      }),
    );
    for (const p of this.panes)
      if (p.cfg.symbol === symbol && p.drawings.items !== items)
        p.drawings.setItems(this.getDrawings(symbol));
    this.persist();
  }

  // ---------- custom indicators ----------
  async loadCustomIndicators() {
    try {
      const list = await api.get("/api/custom");
      for (const c of list) await this.importCustom(c.file, c.mtime);
    } catch {
      /* none */
    }
  }
  async importCustom(file, v = Date.now()) {
    try {
      const mod = await import(`/custom/${encodeURIComponent(file)}?v=${v}&account=${encodeURIComponent(sessionUserId() || "")}`);
      return registerIndicator({
        ...mod.default,
        id: `custom:${file.replace(/\.js$/, "")}`,
      });
    } catch (e) {
      this.toast(
        `Custom indicator ${file} failed to load: ${e.message}`,
        "err",
      );
      return null;
    }
  }

  // ---------- layout ----------
  updateSavedLayoutLabel() {
    const button = $("#savedLayoutsBtn");
    button.textContent = this.currentSavedLayout ? `Layouts · ${this.currentSavedLayout.name}` : "Layouts";
    button.title = this.currentSavedLayout ? `${this.currentSavedLayout.name} — changes save automatically` : "Save and load named chart layouts";
  }

  async saveNamedLayout() {
    const id = this.currentSavedLayout?.id;
    if (!id || !this.panes.length) return this.layoutSaveQueue;
    const snapshot = captureLayout(this.state, this.panes, this.active);
    const hash = JSON.stringify(snapshot);
    const save = this.layoutSaveQueue.catch(() => {}).then(async () => {
      if (this.layoutHashes.get(id) === hash) return;
      const saved = await api.put(`/api/layouts/${encodeURIComponent(id)}`, { snapshot });
      this.layoutHashes.set(id, hash);
      if (this.currentSavedLayout?.id === id) this.currentSavedLayout = saved;
    });
    this.layoutSaveQueue = save;
    return save;
  }

  async saveLayoutAs(name) {
    const snapshot = captureLayout(this.state, this.panes, this.active);
    await this.saveNamedLayout();
    const saved = await api.post("/api/layouts", { name, snapshot });
    this.currentSavedLayout = saved;
    this.state.activeChartLayoutId = saved.id;
    this.layoutHashes.set(saved.id, JSON.stringify(snapshot));
    this.updateSavedLayoutLabel();
    this.persist();
    return saved;
  }

  async loadNamedLayout(id) {
    const saved = await api.get(`/api/layouts/${encodeURIComponent(id)}`);
    validateLayout(saved.snapshot);
    if (this.currentSavedLayout) await this.saveNamedLayout();
    else await api.post("/api/layouts", { name: `Unsaved charts ${new Date().toISOString()}`, snapshot: captureLayout(this.state, this.panes, this.active) });
    // Reload the target after flushing the outgoing autosave, including when loading the current name.
    const target = await api.get(`/api/layouts/${encodeURIComponent(id)}`);
    validateLayout(target.snapshot);
    clearTimeout(this.saveTimer);
    this.setTool("cursor");
    for (const pane of this.panes) pane.destroy();
    this.panes = [];
    this.active = null;
    applyLayout(this.state, target.snapshot);
    this.currentSavedLayout = target;
    this.state.activeChartLayoutId = target.id;
    this.layoutHashes.set(id, JSON.stringify(target.snapshot));
    this.setLayout(this.state.layout, false);
    $("#syncSymbol").checked = !!this.settings.syncSymbol;
    this.updateSavedLayoutLabel();
    this.persist();
  }

  async openSavedLayouts() {
    try {
      await this.saveNamedLayout();
      const layouts = await api.get("/api/layouts");
      const card = this.modal("Chart layouts", `<p class="hint-text">Named layouts save automatically. They include chart grids, symbols, timeframes, indicators, comparisons and drawings. Watchlists and favorites stay shared.</p>
        <label class="field">Saved layouts<select id="savedLayoutList" class="in saved-layout-list" size="6" aria-label="Saved chart layouts">${layouts.map((x) => `<option value="${esc(x.id)}" ${x.id === this.currentSavedLayout?.id ? "selected" : ""}>${esc(x.name)} · ${x.paneCount} chart${x.paneCount === 1 ? "" : "s"}</option>`).join("")}</select></label>
        <div class="row-flex"><button class="btn primary" data-load ${layouts.length ? "" : "disabled"}>Load</button><button class="btn" data-rename ${layouts.length ? "" : "disabled"}>Rename</button><button class="btn" data-delete ${layouts.length ? "" : "disabled"}>Delete saved copy</button></div>
        <hr><form id="saveLayoutForm"><label class="field">New layout name<input id="layoutName" class="in" maxlength="80" required placeholder="For example: Indian sectors"></label><button class="btn" type="submit">Save as new layout</button></form><p id="layoutMessage" class="hint-text" role="status"></p>`);
      const selected = () => layouts.find((x) => x.id === card.querySelector("#savedLayoutList").value);
      const run = async (action) => {
        const buttons = [...card.querySelectorAll("button")].map((b) => [b, b.disabled]);
        buttons.forEach(([b]) => { b.disabled = true; });
        try { await action(); } catch (e) {
          const message = card.querySelector("#layoutMessage");
          if (message) message.textContent = e.message;
          else this.toast(esc(e.message), "err");
        }
        finally { buttons.forEach(([b, disabled]) => { b.disabled = disabled; }); }
      };
      card.querySelector("#saveLayoutForm").onsubmit = (e) => {
        e.preventDefault();
        return run(async () => { await this.saveLayoutAs(card.querySelector("#layoutName").value.trim()); this.closeModal(); this.toast("Layout saved."); });
      };
      card.querySelector("[data-load]").onclick = () => run(async () => {
        const item = selected(); if (!item) return;
        await this.loadNamedLayout(item.id); this.closeModal(); this.toast(`Loaded ${esc(item.name)}.`);
      });
      card.querySelector("[data-rename]").onclick = () => run(async () => {
        const item = selected(); if (!item) return;
        const name = prompt("New layout name:", item.name); if (name === null) return;
        const saved = await api.put(`/api/layouts/${encodeURIComponent(item.id)}`, { name });
        if (this.currentSavedLayout?.id === item.id) this.currentSavedLayout = saved;
        this.updateSavedLayoutLabel(); await this.openSavedLayouts();
      });
      card.querySelector("[data-delete]").onclick = () => run(async () => {
        const item = selected(); if (!item || !confirm(`Delete the saved layout “${item.name}”? Your open charts will stay.`)) return;
        await this.layoutSaveQueue.catch(() => {});
        await api.del(`/api/layouts/${encodeURIComponent(item.id)}`);
        if (this.currentSavedLayout?.id === item.id) { this.currentSavedLayout = null; this.state.activeChartLayoutId = null; this.persist(); }
        this.layoutHashes.delete(item.id);
        this.updateSavedLayoutLabel(); await this.openSavedLayouts();
      });
      if (!layouts.length) card.querySelector("#layoutName").focus();
    } catch (e) { this.toast(`Couldn't open layouts: ${esc(e.message)}`, "err"); }
  }

  setLayout(layout, save = true) {
    const count = LAYOUTS[layout] || 1;
    this.state.layout = String(layout);
    const grid = $("#grid");
    grid.dataset.count = count;
    const cols = {
      1: "1fr",
      2: layout === "2h" ? "1fr" : "1fr 1fr",
      3: "2fr 1fr",
      4: "1fr 1fr",
      6: "1fr 1fr 1fr",
      8: "1fr 1fr 1fr 1fr",
      16: "repeat(4, 1fr)",
    }[count];
    const rows = {
      1: "1fr",
      2: layout === "2h" ? "1fr 1fr" : "1fr",
      3: "1fr 1fr",
      4: "1fr 1fr",
      6: "1fr 1fr",
      8: "1fr 1fr",
      16: "repeat(4, 1fr)",
    }[count];
    grid.style.gridTemplateColumns = cols;
    grid.style.gridTemplateRows = rows;
    const cfgs = this.panes.length
      ? this.panes.map((p) => p.cfg)
      : this.state.panes;
    while (this.panes.length > count) this.panes.pop().destroy();
    const tfs = ["1D", "4h", "1h", "15m", "1W", "5m", "30m", "2h"];
    for (let i = 0; i < count; i++) {
      if (this.panes[i]) continue;
      const el = document.createElement("div");
      el.className = "pane";
      grid.appendChild(el);
      const base = cfgs[i] || {
        ...structuredClone(cfgs[0] || {}),
        tf: tfs[i % tfs.length],
        indicators: [],
      };
      const pane = new ChartPane(this, el, base);
      this.panes.push(pane);
      pane.load();
    }
    [...grid.children].forEach((el) => {
      if (!this.panes.some((p) => p.el === el)) el.remove();
    });
    if (count === 3) this.panes[0].el.style.gridRow = "span 2";
    else if (this.panes[0]) this.panes[0].el.style.gridRow = "";
    this.setActive(
      this.panes[Math.min(this.state.active ?? 0, count - 1)] || this.panes[0],
    );
    $("#layoutSel").value = this.state.layout;
    if (save) this.persist();
  }

  setActive(pane) {
    if (!pane || this.active === pane) return;
    this.active?.el.classList.remove("active");
    this.active = pane;
    pane.el.classList.add("active");
    this.syncToolbar();
    this.panels?.onActiveChange?.();
    if (this.panels) this.persist();
  }

  onPaneLoaded(pane) {
    if (pane === this.active) {
      this.syncToolbar();
      this.panels?.onActiveChange?.();
    }
  }

  // ---------- toolbar ----------
  buildToolbar() {
    const tfBox = $("#tfButtons");
    tfBox.innerHTML = TF_QUICK.map(
      (t) => `<button data-tf="${t}">${t}</button>`,
    ).join("");
    tfBox.onclick = (e) => {
      const tf = e.target.dataset.tf;
      if (tf) this.setTf(tf);
    };
    $("#tfCustom").onkeydown = (e) => {
      if (e.key !== "Enter") return;
      const v = e.target.value
        .trim()
        .replace(/^(\d+)d$/i, "$1D")
        .replace(/^(\d+)w$/i, "$1W");
      try {
        parseTf(v);
        this.setTf(v);
        e.target.value = "";
        e.target.blur();
      } catch (err) {
        this.toast(err.message, "err");
      }
    };
    $("#chartType").innerHTML = CHART_TYPES.map(
      ([v, l]) => `<option value="${v}">${l}</option>`,
    ).join("");
    $("#chartType").onchange = (e) => {
      this.active.cfg.type = e.target.value;
      this.active.render(true);
      this.persist();
    };
    $("#symbolBtn").onclick = () => this.openSymbolSearch();
    $("#indicatorsBtn").onclick = () => this.openIndicatorPicker();
    $("#compareBtn").onclick = () =>
      this.openSymbolSearch(
        "",
        (sym) => {
          this.active.cfg.compare.push(sym);
          this.persist();
          this.active.load({ keepView: true });
        },
        "Compare with…",
      );
    $("#layoutSel").onchange = (e) => this.setLayout(e.target.value);
    $("#savedLayoutsBtn").onclick = () => this.openSavedLayouts();
    $("#saveLayoutBtn").onclick = async () => {
      if (!this.currentSavedLayout) return this.openSavedLayouts();
      try { await this.saveNamedLayout(); this.toast(`Saved ${esc(this.currentSavedLayout.name)}.`); }
      catch (e) { this.toast(`Couldn't save layout: ${esc(e.message)}`, "err"); }
    };
    this.updateSavedLayoutLabel();
    $("#syncSymbol").checked = !!this.settings.syncSymbol;
    $("#syncSymbol").onchange = (e) => {
      this.settings.syncSymbol = e.target.checked;
      this.persist();
    };
    $("#replayBtn").onclick = () => {
      if (this.active.replay) return this.active.stopReplay();
      this.setTool("replay-pick");
      this.toast("Click the bar you want replay to start from.");
    };
    $("#alertBtn").onclick = () => this.panels.openAlertDialog();
    $("#logBtn").onclick = () => {
      this.active.cfg.log = !this.active.cfg.log;
      this.active.render(false);
      this.syncToolbar();
      this.persist();
    };
    $("#snapBtn").onclick = () =>
      this.active
        .screenshot()
        .toBlob((b) =>
          download(
            `${ticker(this.active.cfg.symbol)}-${this.active.cfg.tf}.png`,
            b,
          ),
        );
    $("#csvBtn").onclick = () => this.exportCsv();
    $("#themeBtn").onclick = () => {
      this.settings.theme = this.settings.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = this.settings.theme;
      this.panes.forEach((p) => p.applyTheme());
      this.panels.onTheme?.();
      this.persist();
    };
    $("#settingsBtn").onclick = () => this.openSettings();
  }

  syncToolbar() {
    const p = this.active;
    if (!p) return;
    $("#symbolLabel").textContent = ticker(p.cfg.symbol);
    $("#symbolBtn").title =
      `${p.cfg.symbol} — change symbol (or just start typing)`;
    document
      .querySelectorAll("#tfButtons button")
      .forEach((b) => b.classList.toggle("active", b.dataset.tf === p.cfg.tf));
    $("#tfCustom").placeholder = TF_QUICK.includes(p.cfg.tf) ? "7m" : p.cfg.tf;
    $("#tfCustom").classList.toggle("on", !TF_QUICK.includes(p.cfg.tf));
    $("#chartType").value = p.cfg.type;
    $("#logBtn").classList.toggle("on", !!p.cfg.log);
    $("#replayBtn").classList.toggle("on", !!p.replay);
  }

  setTf(tf) {
    this.active.cfg.tf = tf;
    this.active.load();
    this.syncToolbar();
    this.persist();
  }

  setSymbol(sym, pane = this.active) {
    const targets = this.settings.syncSymbol ? this.panes : [pane];
    for (const p of targets) {
      p.cfg.symbol = sym;
      p.cfg.compare = p.cfg.compare.filter((s) => s !== sym);
      p.load();
    }
    this.syncToolbar();
    this.persist();
  }

  buildDrawbar() {
    const bar = $("#drawbar");
    bar.innerHTML =
      TOOLS.map(
        (t, i) =>
          `${i === 1 ? "<hr>" : ""}<button data-tool="${t.id}" title="${t.label}"><svg viewBox="0 0 24 24">${t.icon}</svg></button>`,
      ).join("") +
      '<hr><button data-act="alert" title="Alert when price crosses the selected line"><svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 20h4"/></svg></button>' +
      '<button data-act="edit" title="Edit selected drawing (Enter or double-click)"><svg viewBox="0 0 24 24"><path d="M4 20l4-1L20 7l-3-3L5 16zM14 7l3 3"/></svg></button>' +
      '<button data-act="delete" title="Delete selected drawing (Delete key)"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>' +
      '<button data-act="clear" title="Remove all drawings on this symbol"><svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5L5 19"/></svg></button>';
    for (const button of bar.querySelectorAll("button")) {
      button.setAttribute("aria-label", button.title);
      button.removeAttribute("title");
      button.querySelector("svg").setAttribute("aria-hidden", "true");
    }
    bar.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.tool)
        this.setTool(this.tool === b.dataset.tool ? "cursor" : b.dataset.tool);
      if (b.dataset.act === "alert") this.alertOnSelectedDrawing();
      if (b.dataset.act === "edit") this.editSelectedDrawing();
      if (b.dataset.act === "delete" && !this.active.deleteSelectedDrawing())
        this.toast("Click a drawing first to select it.");
      if (
        b.dataset.act === "clear" &&
        confirm(`Remove every drawing on ${ticker(this.active.cfg.symbol)}?`)
      )
        this.active.clearDrawings();
    };
    this.setTool("cursor");
  }

  editSelectedDrawing(pane = this.active) {
    if (pane?.drawingDrag) pane.finishDrawingDrag(false);
    const drawing = pane?.drawings.selected;
    if (!drawing || !pane.drawings.items.includes(drawing)) {
      this.toast("Click a drawing first to select it.");
      return;
    }
    if (!Array.isArray(drawing.points) || !drawing.points.length || drawing.points.some((p) =>
      !Number.isFinite(p.time) || !Number.isFinite(p.price) || !Number.isFinite(new Date(p.time * 1000).getTime()))) {
      this.toast("This drawing has invalid coordinates.", "err");
      return;
    }
    const symbol = pane.cfg.symbol, points = drawing.points.map((p) => ({ ...p }));
    const color = /^#[0-9a-f]{6}$/i.test(drawing.color || "") ? drawing.color : drawing.type === "fib" ? "#787b86" : "#2962ff";
    const label = TOOLS.find((tool) => tool.id === drawing.type)?.label || "Drawing";
    const card = this.modal(`Edit ${label}`, `<form id="drawingEditForm" aria-label="Drawing settings">
      <p class="hint-text">Drag the drawing to move it, or drag its round handles to adjust its points. Coordinates below use UTC.</p>
      <div class="form-grid">${points.map((point, index) => `<label class="field">Point ${index + 1} time (UTC)<input data-drawing-time="${index}" type="datetime-local" step="any" required value="${esc(new Date(point.time * 1000).toISOString().slice(0, -1))}"></label><label class="field">Point ${index + 1} price<input data-drawing-price="${index}" type="number" step="any" required value="${esc(point.price)}"></label>`).join("")}
      <label class="field">Color<input data-drawing-color type="color" value="${esc(color)}" required></label>
      ${drawing.type === "long" || drawing.type === "short" ? `<label class="field">Reward / risk ratio<input data-drawing-rr type="number" step="any" min="0" required value="${esc(drawing.rr ?? 2)}"></label>` : ""}</div>
      ${drawing.type === "text" ? `<label class="field">Note text<textarea data-drawing-text required>${esc(drawing.text || "")}</textarea></label>` : ""}
      <p data-drawing-error class="hint-text" role="alert"></p></form>`,
    { foot: '<button class="btn" type="button" data-drawing-cancel>Cancel</button><button class="btn primary" type="submit" form="drawingEditForm">Apply</button>' });
    card.querySelector("[data-drawing-cancel]").onclick = () => this.closeModal();
    const form = card.querySelector("#drawingEditForm"), error = card.querySelector("[data-drawing-error]");
    form.onsubmit = (event) => {
      event.preventDefault();
      error.textContent = "";
      if (!this.panes.includes(pane) || pane.cfg.symbol !== symbol || !pane.drawings.items.includes(drawing) || !Array.isArray(drawing.points) || drawing.points.length !== points.length) {
        error.textContent = "This chart or drawing changed. Close this window and select it again.";
        return;
      }
      if (!form.reportValidity()) return;
      const next = points.map((point, index) => {
        const time = Date.parse(`${card.querySelector(`[data-drawing-time="${index}"]`).value}Z`) / 1000;
        const value = card.querySelector(`[data-drawing-price="${index}"]`).value.trim();
        return { ...drawing.points[index], time: time === new Date(point.time * 1000).getTime() / 1000 ? point.time : time, price: value ? Number(value) : NaN };
      });
      if (next.some((point) => !Number.isFinite(point.time) || !Number.isFinite(point.price))) {
        error.textContent = "Enter a valid time and price for every point.";
        return;
      }
      const rrInput = card.querySelector("[data-drawing-rr]"), rr = rrInput ? Number(rrInput.value) : null;
      if (rrInput && (!Number.isFinite(rr) || rr <= 0)) {
        error.textContent = "Reward / risk ratio must be greater than zero.";
        return;
      }
      const text = card.querySelector("[data-drawing-text]")?.value;
      if (text !== undefined && !text.trim()) {
        error.textContent = "Enter note text.";
        return;
      }
      const nextColor = card.querySelector("[data-drawing-color]").value;
      if (!/^#[0-9a-f]{6}$/i.test(nextColor)) {
        error.textContent = "Choose a valid color.";
        return;
      }
      drawing.points = next;
      drawing.color = nextColor;
      if (text !== undefined) drawing.text = text;
      if (rrInput) drawing.rr = rr;
      pane.drawings.update();
      this.saveDrawings(symbol, pane.drawings.items);
      this.closeModal();
    };
    card.querySelector('[data-drawing-time="0"]').focus();
  }

  setTool(tool) {
    this.tool = tool;
    document
      .querySelectorAll("#drawbar [data-tool]")
      .forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
    for (const p of this.panes) p.setInteractive(tool === "cursor");
    document.body.style.cursor = tool === "cursor" ? "" : "crosshair";
  }

  // ---------- modals ----------
  modal(title, bodyHtml, { foot = "", wide = false } = {}) {
    const card = $("#modalCard");
    card.style.width = wide ? "min(780px, 96vw)" : "";
    card.innerHTML = `<div class="modal-head"><span>${esc(title)}</span><button data-close title="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div><div class="modal-body">${bodyHtml}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ""}`;
    $("#modal").classList.remove("hidden");
    card.querySelector("[data-close]").onclick = () => this.closeModal();
    $("#modal").onmousedown = (e) => {
      if (e.target.id === "modal") this.closeModal();
    };
    return card;
  }
  closeModal() {
    $("#modal").classList.add("hidden");
    $("#modalCard").innerHTML = "";
  }

  openSymbolSearch(initial = "", onPick = null, title = "Symbol search") {
    const card = this.modal(
      title,
      `<input class="search-in" id="symQ" placeholder="BTC, AAPL, EURUSD, ^FTSE, VOD.L…" autocomplete="off" value="${esc(initial)}"><div class="list" id="symList"></div><div class="hint-text" style="margin-top:8px">Crypto: Binance (falls back to Coinbase and Kraken). US stocks and ETFs: Nasdaq. Forex: Kraken. Global indices, futures and non-US stocks use Yahoo symbols (YAHOO:^FTSE, YAHOO:GC=F) when Yahoo is reachable.</div>`,
    );
    const q = card.querySelector("#symQ"),
      list = card.querySelector("#symList");
    let sel = 0,
      results = [],
      timer;
    const pick = (sym) => {
      this.closeModal();
      if (onPick) onPick(sym);
      else this.setSymbol(sym);
    };
    const draw = () => {
      list.innerHTML =
        results
          .map(
            (r, i) =>
              `<div class="item ${i === sel ? "sel" : ""}" data-i="${i}"><span><b>${esc(ticker(r.symbol))}</b> <span class="muted">${esc(r.name || "")}</span></span><span class="meta">${esc(r.type || "")} · ${esc(r.exchange || "")}</span></div>`,
          )
          .join("") ||
        (q.value.trim()
          ? `<div class="item" data-raw="1"><span>Open <b>${esc(q.value.trim().toUpperCase())}</b></span><span class="meta">press Enter</span></div>`
          : "");
    };
    const run = async () => {
      const v = q.value.trim();
      if (!v) {
        results = [];
        draw();
        return;
      }
      try {
        results = await api.search(v);
      } catch {
        results = [];
      }
      if (q.value.trim() === v) {
        sel = 0;
        draw();
      }
    };
    q.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(run, 180);
    };
    q.onkeydown = (e) => {
      if (e.key === "ArrowDown") {
        sel = Math.min(sel + 1, results.length - 1);
        draw();
        e.preventDefault();
      }
      if (e.key === "ArrowUp") {
        sel = Math.max(sel - 1, 0);
        draw();
        e.preventDefault();
      }
      if (e.key === "Enter") pick(results[sel]?.symbol || q.value.trim());
    };
    list.onclick = (e) => {
      const it = e.target.closest(".item");
      if (!it) return;
      pick(
        it.dataset.raw ? q.value.trim() : results[Number(it.dataset.i)].symbol,
      );
    };
    q.focus();
    q.setSelectionRange(q.value.length, q.value.length);
    if (initial) run();
  }

  openIndicatorPicker() {
    const card = this.modal(
      "Indicators",
      `<input class="search-in" id="indQ" placeholder="Search ${INDICATORS.length} indicators…" autocomplete="off"><div class="list" id="indList"></div>`,
      {
        foot: '<span class="hint-text" style="margin-right:auto">No limit per chart. Write your own in the Indicator editor tab.</span><button class="btn" data-new>New custom indicator</button>',
      },
    );
    const q = card.querySelector("#indQ"),
      list = card.querySelector("#indList");
    const draw = () => {
      const term = q.value.trim().toLowerCase();
      const groups = {};
      for (const d of INDICATORS) {
        if (
          term &&
          !`${d.name} ${d.id} ${d.group}`.toLowerCase().includes(term)
        )
          continue;
        (groups[d.group || "Other"] ||= []).push(d);
      }
      list.innerHTML = Object.entries(groups)
        .sort(([g1], [g2]) => (g2 === "Quant (bonus)") - (g1 === "Quant (bonus)"))
        .map(
          ([g, ds]) =>
            `<div class="group ${g === "Quant (bonus)" ? "gold-text" : ""}">${esc(g)}</div>${ds.map((d) => `<div class="item" data-id="${esc(d.id)}"><span>${esc(d.name)}</span><span class="meta">${d.overlay ? "on price" : "own pane"}</span></div>`).join("")}`,
        )
        .join("");
    };
    q.oninput = draw;
    list.onclick = (e) => {
      const it = e.target.closest("[data-id]");
      if (!it) return;
      const uid = this.active.addIndicator(it.dataset.id);
      const anchor = (BY_ID[it.dataset.id].inputs || []).find((i) => i.type === "time");
      if (anchor) {
        this.closeModal();
        this.pickAnchor(this.active, uid, anchor.key);
      } else this.toast(`Added ${BY_ID[it.dataset.id].name}`);
    };
    card.querySelector("[data-new]").onclick = () => {
      this.closeModal();
      this.panels.showBottom("editor");
    };
    draw();
    q.focus();
  }

  /** Wait for a click on the chart and anchor indicator `uid` there (Anchored VWAP). Escape keeps the current anchor. */
  pickAnchor(pane, uid, key) {
    this.pendingAnchor = { pane, uid, key };
    this.setTool("anchor-pick");
    this.toast("Click the bar to anchor it to.");
  }

  openIndicatorSettings(pane, ind) {
    const def = BY_ID[ind.id];
    const drawdown = ind.id === RSI_DRAWDOWN_ID;
    const fields = (def.inputs || [])
      .map((i) => {
        const v = ind.params?.[i.key] ?? i.default;
        if (i.type === "source") {
          // Indicators on indicators: any output of another indicator on this chart can be the source.
          const others = pane.cfg.indicators
            .filter((x) => x.uid !== ind.uid && !String(x.params?.source || "").includes(ind.uid) && BY_ID[x.id]?.outputs.length && (!drawdown || x.id === "rsi"))
            .flatMap((x) => BY_ID[x.id].outputs.filter((o) => !drawdown || o.key === "value").map((o) => [`ind:${x.uid}:${o.key}`, `${(/\(([^)]+)\)$/.exec(BY_ID[x.id].name)?.[1].split(" / ")[0] || BY_ID[x.id].name)} ${pane.indicatorParamsLabel(x)}: ${o.label}`]));
          const price = ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4", "hlcc4"].map((s) => `<option ${s === v ? "selected" : ""}>${s}</option>`).join("");
          const inds = others.map(([val, label]) => `<option value="${esc(val)}" ${val === v ? "selected" : ""}>${esc(label)}</option>`).join("");
          if (drawdown) return `<label class="field">${esc(i.label)}<select data-k="${i.key}" required>${others.some(([val]) => val === v) ? "" : `<option value="" selected disabled>${others.length ? "Choose an RSI output" : "Add an RSI indicator first"}</option>`}${inds}</select></label>`;
          return `<label class="field">${esc(i.label)}<select data-k="${i.key}"><optgroup label="Price">${price}</optgroup>${inds ? `<optgroup label="Another indicator">${inds}</optgroup>` : ""}</select></label>`;
        }
        if (i.type === "select")
          return `<label class="field">${esc(i.label)}<select data-k="${i.key}">${i.options.map((s) => `<option ${s === v ? "selected" : ""}>${s}</option>`).join("")}</select></label>`;
        if (i.type === "time") {
          const local = v ? new Date((v - new Date(v * 1000).getTimezoneOffset() * 60) * 1000).toISOString().slice(0, 16) : "";
          return `<label class="field">${esc(i.label)}<input data-k="${i.key}" data-type="time" type="datetime-local" value="${local}"><button class="btn small" type="button" data-pick="${i.key}">Pick on chart</button></label>`;
        }
        return `<label class="field">${esc(i.label)}<input data-k="${i.key}" data-type="${i.type}" type="number" step="${i.type === "int" ? 1 : "any"}" value="${v}"></label>`;
      })
      .join("");
    const colors = def.outputs
      .map(
        (o) =>
          `<label class="field">${esc(o.label)}<input data-c="${o.key}" type="color" value="${(ind.colors?.[o.key] || o.color).slice(0, 7)}"></label>`,
      )
      .join("");
    const levels = ind.id === "rsi"
      ? `<h4>Highlight levels</h4><div class="form-grid">${["Lower", "Middle", "Upper"].map((name, i) => `<label class="field">${name} level<input data-level="${i}" type="number" min="0" max="100" step="any" required value="${esc(ind.levels?.[i] ?? def.levels[i])}"></label><label class="field">${name} line colour<input data-level-color="${i}" type="color" value="${esc(ind.levelColors?.[i] || ["#26a69a", "#f7c600", "#ef5350"][i])}"></label>`).join("")}<label class="field">RSI scale<select data-rsi-scale><option value="linear" ${ind.rsiScale !== "log" ? "selected" : ""}>Linear (0–100)</option><option value="log" ${ind.rsiScale === "log" ? "selected" : ""}>Logarithmic</option></select></label></div><label class="row-flex"><input data-rsi-shading type="checkbox" ${ind.shadeZones ? "checked" : ""}> Shade above upper and below middle level</label><label class="row-flex"><input data-rsi-subtle type="checkbox" ${ind.subtleLevels ? "checked" : ""}> Subtle dashed levels without coloured labels</label>`
      : "";
    const card = this.modal(
      def.name,
      `<div class="form-grid">${fields || '<span class="hint-text">No inputs.</span>'}<label class="field">Timeframe<select data-tf ${drawdown ? "disabled" : ""}>${(drawdown ? [""] : ["", "5m", "15m", "1h", "4h", "1D", "1W", "1M"]).map((t) => `<option value="${t}" ${(ind.tf || "") === t ? "selected" : ""}>${t || `Same as chart (${pane.cfg.tf})`}</option>`).join("")}</select></label></div><p class="hint-text">${drawdown ? "Uses the selected RSI's settings and timeframe. Arrows and drawdown use this chart's prices." : "A higher timeframe shows its value once each of its bars has closed, so history never peeks ahead."}</p>${levels}${colors ? `<h4>Colours</h4><div class="form-grid">${colors}</div>` : ""}`,
      {
        foot: '<button class="btn" data-reset>Defaults</button><button class="btn primary" data-ok>Apply</button>',
      },
    );
    card.querySelector("[data-ok]").onclick = () => {
      if (drawdown && !card.querySelector('[data-k="source"]').reportValidity()) return;
      const levelInputs = [...card.querySelectorAll("[data-level]")];
      if (levelInputs.some((el) => !el.reportValidity())) return;
      if (levelInputs.length) {
        ind.levels = levelInputs.map((el) => el.valueAsNumber);
        ind.levelColors = [...card.querySelectorAll("[data-level-color]")].map((el) => el.value);
        ind.rsiScale = card.querySelector("[data-rsi-scale]").value;
        ind.shadeZones = card.querySelector("[data-rsi-shading]").checked;
        ind.subtleLevels = card.querySelector("[data-rsi-subtle]").checked;
      }
      ind.params = {};
      card.querySelectorAll("[data-k]").forEach((el) => {
        ind.params[el.dataset.k] =
          el.dataset.type === "time"
            ? el.value
              ? Math.floor(new Date(el.value).getTime() / 1000)
              : 0
            : el.dataset.type
              ? Number(el.value)
              : el.value;
      });
      ind.colors = {};
      card.querySelectorAll("[data-c]").forEach((el) => {
        ind.colors[el.dataset.c] = el.value;
      });
      ind.tf = card.querySelector("[data-tf]").value || undefined;
      this.closeModal();
      pane.render(false);
      this.persist();
    };
    card.querySelectorAll("[data-pick]").forEach((b) => {
      b.onclick = () => {
        this.closeModal();
        this.pickAnchor(pane, ind.uid, b.dataset.pick);
      };
    });
    card.querySelector("[data-reset]").onclick = () => {
      ind.params = {};
      ind.colors = {};
      delete ind.levels;
      delete ind.levelColors;
      delete ind.rsiScale;
      delete ind.shadeZones;
      delete ind.subtleLevels;
      this.closeModal();
      pane.render(false);
      this.persist();
    };
  }

  openSettings() {
    const s = this.settings;
    const card = this.modal(
      "Settings",
      `<div class="form-grid">
      <label class="field">Bars to load per chart<input id="sBars" type="number" min="200" max="20000" step="100" value="${s.bars}"></label>
      <label class="field">Time axis<select id="sUtc"><option value="0" ${!s.utc ? "selected" : ""}>My local time</option><option value="1" ${s.utc ? "selected" : ""}>UTC</option></select></label>
      <label class="field">Volume on the price chart<select id="sVol"><option value="1" ${s.volume ? "selected" : ""}>Show</option><option value="0" ${!s.volume ? "selected" : ""}>Hide</option></select></label>
      <label class="field">Candle countdown<select id="sCountdown"><option value="1" ${s.candleCountdown !== false ? "selected" : ""}>Show</option><option value="0" ${s.candleCountdown === false ? "selected" : ""}>Hide</option></select></label>
      <label class="field">After placing a drawing<select id="sStay"><option value="0" ${!s.stayInDrawMode ? "selected" : ""}>Back to cursor</option><option value="1" ${s.stayInDrawMode ? "selected" : ""}>Keep the tool</option></select></label>
      <label class="field">Crosshair across charts<select id="sSync"><option value="0" ${!s.syncCrosshair ? "selected" : ""}>Independent</option><option value="1" ${s.syncCrosshair ? "selected" : ""}>Synced</option></select></label>
    </div><p class="hint-text">The candle countdown works on minute and hour charts. It follows the latest candle received; delayed prices can leave it waiting at 00:00.</p><p class="hint-text">Everything you save lives in the <code>data</code> folder next to the app, on your machine.</p>`,
      { foot: '<button class="btn primary" data-ok>Save</button>' },
    );
    card.querySelector("[data-ok]").onclick = () => {
      Object.assign(s, {
        bars: Math.max(200, Math.min(20000, Number($("#sBars").value) || 3000)),
        utc: $("#sUtc").value === "1",
        volume: $("#sVol").value === "1",
        candleCountdown: $("#sCountdown").value === "1",
        stayInDrawMode: $("#sStay").value === "1",
        syncCrosshair: $("#sSync").value === "1",
      });
      this.closeModal();
      this.persist();
      this.panes.forEach((p) => p.load({ keepView: true }));
    };
  }

  syncCrosshair(src, p) {
    const utc = src.timeOfLogical(p.logical);
    for (const pane of this.panes) {
      if (pane === src || !pane.shown.length) continue;
      const l = pane.logicalOf(utc);
      const i = Math.max(0, Math.min(pane.shown.length - 1, Math.round(l)));
      const b = pane.shown[i];
      if (b) pane.chart.setCrosshairPosition(b.close, pane.times[i], pane.main);
    }
  }

  exportCsv() {
    const p = this.active;
    const extra = {};
    for (const ind of p.cfg.indicators) {
      const def = BY_ID[ind.id];
      const res = p.indResults[ind.uid] || {};
      for (const o of def?.outputs || [])
        if (Array.isArray(res[o.key])) extra[`${ind.id}_${o.key}`] = res[o.key];
    }
    download(`${ticker(p.cfg.symbol)}-${p.cfg.tf}.csv`, toCsv(p.shown, extra));
  }

  // ---------- keys ----------
  bindKeys() {
    document.addEventListener("keydown", (e) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test(
        document.activeElement?.tagName,
      );
      if (e.key === "Escape") {
        if (!$("#modal").classList.contains("hidden")) return this.closeModal();
        if (this.active?.drawingDrag) {
          this.active.finishDrawingDrag(false);
          return;
        }
        if (this.tool !== "cursor") return this.setTool("cursor");
        if (this.active?.drawings.selected) {
          this.active.drawings.selected = null;
          this.active.drawings.update();
        }
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        this.active?.deleteSelectedDrawing()
      ) {
        e.preventDefault();
        return;
      }
      if (!$("#modal").classList.contains("hidden")) return;
      if (e.key === "Enter" && this.active?.drawings.selected) {
        e.preventDefault();
        this.editSelectedDrawing();
        return;
      }
      if (/^[a-z0-9^]$/i.test(e.key)) {
        e.preventDefault();
        this.openSymbolSearch(e.key.toUpperCase());
      }
    });
  }

  // A drawn line as an alert condition: trend lines and rays are checked at the line's price on
  // each bar, on the server, so they fire with this tab closed.
  lineOperandFor(d) {
    const [a, b] = d.points;
    const line = (extend, label) => ({ kind: "line", label, line: { t1: a.time, p1: a.price, t2: b.time, p2: b.price, extend } });
    switch (d.type) {
      case "hline": return { kind: "value", v: Number(a.price.toPrecision(8)) };
      case "hray": return { kind: "line", label: "Horizontal ray", line: { t1: a.time, p1: a.price, t2: a.time + 1, p2: a.price, extend: "right" } };
      case "trend": return line("none", "Trend line (between its two points)");
      case "ray": return line("right", "Ray");
      case "extended": return line("both", "Extended line");
      case "channel": return line("none", "Channel's first line");
      default: return null;
    }
  }

  alertOnSelectedDrawing() {
    const d = this.active?.drawings.selected;
    if (!d) return this.toast("Click a line on the chart first to select it.");
    const right = this.lineOperandFor(d);
    if (!right) return this.toast("Alerts work on trend lines, rays, extended and horizontal lines.");
    this.panels.openAlertDialog({ rules: [{ left: { kind: "price", field: "close" }, op: "crosses", right }] });
  }

  // ---------- replay across charts ----------
  syncReplayFrom(pane, bar) {
    if (!bar) return;
    const end = bar.time + parseTf(pane.cfg.tf).seconds;
    for (const p of this.panes) if (p !== pane && p.bars.length && !(p.replay && !p.replay.follower)) p.replayTo(end);
  }
  onReplayStart(pane) {
    if (this.settings.syncReplay && !pane.replay?.follower) this.syncReplayFrom(pane, pane.bars[pane.replay.index]);
    this.syncToolbar();
    this.panels?.onReplayChange?.();
  }
  onReplayBar(pane, bar) {
    if (this.settings.syncReplay && !pane.replay?.follower) this.syncReplayFrom(pane, bar);
    this.panels?.onReplayBar?.(pane, bar);
  }
  onReplayStop(pane) {
    for (const p of this.panes) if (p !== pane && p.replay?.follower) p.stopReplay();
    this.syncToolbar();
    this.panels?.onReplayChange?.();
  }

  // ---------- prices, alerts, status ----------
  onPrice(symbol, price) {
    this.prices[symbol] = price;
    for (const fn of this.priceListeners) fn(symbol, price);
  }

  listenAlerts() {
    const es = new EventSource(`/api/events?account=${encodeURIComponent(sessionUserId() || "")}`);
    es.addEventListener("alert", (m) => {
      const e = JSON.parse(m.data);
      this.toast(`<b>Alert</b><br>${esc(e.text)}`, "alert", 12000);
      this.beep();
      if ("Notification" in window && Notification.permission === "granted")
        new Notification("Quant Terminal alert", { body: e.text });
      this.panels?.onAlertFired?.(e);
    });
  }

  beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(),
        g = ctx.createGain();
      o.connect(g);
      g.connect(ctx.destination);
      o.frequency.value = 880;
      g.gain.value = 0.08;
      o.start();
      o.stop(ctx.currentTime + 0.25);
    } catch {
      /* no audio */
    }
  }

  async checkHealth() {
    try {
      const h = await api.get("/api/health");
      const failing = Object.entries(h.providers || {})
        .filter(([, v]) => !v.ok)
        .map(([k]) => k);
      this.setStatus(
        failing.length ? "warn" : "ok",
        failing.length
          ? `Some sources are failing (${failing.join(", ")}); fallbacks are in use.`
          : "All data sources responding",
      );
    } catch {
      this.setStatus(
        "bad",
        "The local server is not responding. Is it still running?",
      );
    }
  }
  setStatus(level, title) {
    const el = $("#status");
    el.className = `status ${level}`;
    if (title) el.title = title;
  }

  toast(html, kind = "", ms = 3500) {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.innerHTML = html;
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), ms);
  }
}

if (typeof document !== "undefined") {
  const app = new App();
  window.app = app;
  app.init().catch((e) => {
  console.error(e);
  document.body.insertAdjacentHTML(
    "beforeend",
    `<div class="toast err" style="position:fixed;left:20px;bottom:20px">Startup failed: ${esc(e.message)}</div>`,
  );
  });
}
