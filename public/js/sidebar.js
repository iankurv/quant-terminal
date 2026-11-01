// Resize the shared sidebar without rebuilding charts or reloading their data.
export function initSidebarResize(app) {
  const main = document.querySelector(".main");
  const drawbar = document.querySelector(".drawbar");
  const handle = document.querySelector("#sideResize");
  const side = document.querySelector("#sidePanel");
  const minimum = 260, defaultWidth = 300;
  let preferred = Number.isFinite(app.settings.sidebarWidth) ? app.settings.sidebarWidth : defaultWidth;
  let drag = null;

  const maximum = () => Math.max(minimum, Math.floor(main.getBoundingClientRect().width - drawbar.getBoundingClientRect().width - handle.getBoundingClientRect().width - 320));
  const clamp = (width) => Math.round(Math.max(minimum, Math.min(maximum(), width)));
  function render() {
    const width = clamp(preferred);
    side.style.width = `${width}px`;
    handle.setAttribute("aria-valuemin", minimum);
    handle.setAttribute("aria-valuemax", maximum());
    handle.setAttribute("aria-valuenow", width);
    handle.setAttribute("aria-valuetext", `Watchlist width ${width} pixels`);
    return width;
  }
  function save() {
    preferred = render();
    if (app.settings.sidebarWidth === preferred) return;
    app.settings.sidebarWidth = preferred;
    app.persist();
  }
  function move(event) {
    if (!drag || event.pointerId !== drag.id) return;
    preferred = clamp(drag.width + drag.x - event.clientX);
    render();
  }
  function finish(event) {
    if (!drag || event.pointerId !== undefined && event.pointerId !== drag.id) return;
    const { id } = drag;
    drag = null;
    document.body.classList.remove("sidebar-resizing");
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    save();
  }

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.isPrimary === false || drag) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    drag = { id: event.pointerId, x: event.clientX, width: render() };
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add("sidebar-resizing");
  });
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", (event) => {
    move(event);
    finish(event);
  });
  handle.addEventListener("pointercancel", finish);
  handle.addEventListener("lostpointercapture", finish);
  handle.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || drag) return;
    const step = event.shiftKey ? 50 : 20;
    const width = render();
    if (event.key === "ArrowLeft") preferred = width + step;
    else if (event.key === "ArrowRight") preferred = width - step;
    else if (event.key === "Home") preferred = minimum;
    else if (event.key === "End") preferred = maximum();
    else return;
    event.preventDefault();
    save();
  });
  handle.addEventListener("dblclick", () => { preferred = defaultWidth; save(); });
  window.addEventListener("resize", render);
  window.addEventListener("blur", finish);
  render();
}
