// Account UI stays outside the chart app so private data is never loaded before sign-in.
import { setSessionUserId, sessionHeaders } from "./session-context.js";

const SIGN_IN_ERRORS = new Map([
  ["not_invited", "This Google account hasn’t been invited. Sign in with an invited account or ask your administrator for access."],
  ["disabled", "Your account is disabled. Ask your administrator to restore access."],
  ["expired", "This sign-in attempt expired. Start again with Sign in with Google."],
  ["cancelled", "Google sign-in was cancelled. You can start again when you’re ready."],
  ["provider", "Google sign-in couldn’t finish. Try again in a moment. If it keeps failing, contact your administrator."],
]);

const make = (tag, className = "", text = "") => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
};

async function request(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "Accept": "application/json", "x-qt": "1", ...sessionHeaders(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  let data;
  try { data = await response.json(); } catch { /* report the HTTP error without rendering a server page */ }
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/auth/session") window.dispatchEvent(new CustomEvent("qt:session-expired"));
    throw new Error(data?.error || `Request failed (${response.status})`);
  }
  return data;
}

function loginScreen(session = {}, message = "") {
  setSessionUserId(null);
  document.body.classList.add("auth-locked");
  for (const dialog of document.querySelectorAll(".account-dialog")) dialog.remove();
  document.querySelector("#accountMount")?.remove();
  const shell = make("main", "auth-shell");
  shell.id = "accountMount";
  const card = make("section", "auth-card");
  const mark = make("div", "auth-mark", "QT");
  mark.setAttribute("aria-hidden", "true");
  const title = make("h1", "", "Your markets. Your workspace.");
  title.tabIndex = -1;
  const subtitle = make("p", "auth-intro", "Sign in to Quant Terminal to keep your chart layouts, indicators and watchlists in your own account.");
  const features = make("div", "auth-features");
  for (const text of ["Personal chart layouts", "Saved custom indicators", "Your watchlists and favorites"]) features.append(make("span", "", text));
  card.append(mark, make("p", "auth-eyebrow", "QUANT TERMINAL"), title, subtitle, features);
  if (session.configured && !session.setupRequired) {
    const signIn = make("a", "auth-google", "Sign in with Google");
    signIn.href = "/api/auth/google";
    const icon = make("span", "auth-google-icon", "G");
    icon.setAttribute("aria-hidden", "true");
    signIn.prepend(icon);
    card.append(signIn, make("p", "auth-note", "New here? Your account is created when you sign in for the first time."));
  } else if (session.setupRequired || session.configured === false) {
    const disabled = make("button", "auth-google", "Google sign-in needs setup");
    disabled.disabled = true;
    card.append(disabled, make("p", "auth-note", "The owner of this installation needs to configure Google sign-in before accounts can be used."));
    const guide = make("details", "auth-setup");
    guide.open = true;
    guide.append(make("summary", "", "Set up Google sign-in on this computer"));
    const steps = make("ol");
    const create = make("li", "", "Create an OAuth client of type Web application in Google Cloud, then add this authorized redirect URI: ");
    create.append(make("code", "", `${window.location.origin}/api/auth/callback`));
    const configure = make("li", "", "Set these variables in the app’s .env file: ");
    for (const [index, name] of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "QT_APP_ORIGIN"].entries()) {
      if (index) configure.append(document.createTextNode(", "));
      configure.append(make("code", "", name));
    }
    const restart = make("li", "", "Set QT_APP_ORIGIN to ");
    restart.append(make("code", "", window.location.origin), document.createTextNode(" and restart Quant Terminal. Keep the client secret in .env."));
    steps.append(create, configure, restart);
    const docs = make("a", "", "Read the setup guide");
    docs.href = "/docs/authentication.md";
    guide.append(steps, make("p", "auth-note", "The administrator account is iankurv@gmail.com."), docs);
    card.append(guide);
  }
  if (message) {
    const status = make("p", "auth-error", message);
    status.setAttribute("role", "alert");
    card.append(status);
  }
  const retry = make("button", "btn auth-retry", "Check again");
  retry.type = "button";
  retry.addEventListener("click", () => window.location.reload());
  card.append(retry, make("p", "auth-footnote", "Your Google password is entered only on Google’s sign-in page."));
  shell.append(card);
  document.body.append(shell);
  title.focus({ preventScroll: true });
}

let dialogSequence = 0;
function openDialog(title, opener) {
  const dialog = make("dialog", "account-dialog");
  const head = make("div", "account-dialog-head");
  const heading = make("h2", "", title);
  heading.id = `accountDialogTitle${++dialogSequence}`;
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = make("button", "btn", "Close");
  close.type = "button";
  close.addEventListener("click", () => dialog.close());
  head.append(heading, close);
  dialog.append(head);
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  dialog.addEventListener("close", () => { dialog.remove(); if (!document.querySelector(".account-dialog")) opener?.focus(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const formatDate = (value) => {
  if (value === undefined || value === null || value === "") return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "—";
};

function openAdmin(user, opener, expire, sharing = true) {
  const dialog = openDialog("Administration", opener);
  dialog.classList.add("account-admin");
  const intro = make("p", "hint-text", "Manage account access, sign-in sessions and indicator sharing. Users keep their own charts and saved indicators.");
  const stats = make("div", "account-stats");
  const toolbar = make("div", "account-admin-toolbar");
  const refresh = make("button", "btn", "Refresh accounts");
  refresh.type = "button";
  const status = make("p", "account-status");
  status.setAttribute("role", "status");
  toolbar.append(refresh, status);
  if (sharing) {
    const share = make("button", "btn", "Indicator sharing");
    share.type = "button";
    share.addEventListener("click", () => { dialog.close(); openIndicatorAdmin(user, opener); });
    toolbar.prepend(share);
  }
  const scroll = make("div", "account-table-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "User accounts");
  const table = make("table", "account-table");
  const caption = make("caption", "account-visually-hidden", "Registered users and access controls");
  const thead = make("thead"), headers = make("tr"), tbody = make("tbody");
  for (const label of ["Account", "Role", "Status", "Joined", "Last sign-in", "Sessions", "Actions"]) {
    const th = make("th", "", label);
    th.scope = "col";
    headers.append(th);
  }
  thead.append(headers);
  table.append(caption, thead, tbody);
  scroll.append(table);
  dialog.append(intro, stats, toolbar, scroll);
  let busy = false;

  async function run(action, success = "", endsOwnSession = false) {
    if (busy) return;
    busy = true;
    dialog.setAttribute("aria-busy", "true");
    const controls = [...dialog.querySelectorAll(".account-action, .account-admin-toolbar button")].map((button) => [button, button.disabled]);
    for (const [button] of controls) button.disabled = true;
    status.classList.remove("account-error");
    status.setAttribute("role", "status");
    status.textContent = action ? "Updating account…" : "Loading accounts…";
    try {
      if (action) await action();
      if (endsOwnSession) { expire(); return; }
      const data = await request("/api/admin/users");
      stats.replaceChildren();
      for (const [label, key] of [["Total users", "totalUsers"], ["Active users", "activeUsers"], ["Disabled users", "disabledUsers"], ["Active sessions", "activeSessions"]]) {
        const box = make("div", "account-stat");
        box.append(make("strong", "", String(data.summary?.[key] ?? 0)), make("span", "", label));
        stats.append(box);
      }
      tbody.replaceChildren();
      for (const account of data.users || []) {
        const row = make("tr"), identity = make("td");
        identity.append(make("strong", "account-name", account.name || account.email), make("span", "account-email", account.email));
        const state = make("td");
        state.append(make("span", `account-badge${account.disabled ? " account-disabled" : ""}`, account.disabled ? "Disabled" : "Active"));
        row.append(identity, make("td", "", account.role), state, make("td", "account-date", formatDate(account.createdAt)), make("td", "account-date", formatDate(account.lastLoginAt)), make("td", "", String(account.activeSessionCount ?? 0)));
        const actions = make("td", "account-actions");
        if (account.id !== user.id) {
          const access = make("button", `btn small account-action${account.disabled ? "" : " danger"}`, account.disabled ? "Enable" : "Disable");
          access.type = "button";
          access.setAttribute("aria-label", `${account.disabled ? "Enable" : "Disable"} ${account.email}`);
          access.addEventListener("click", () => {
            if (!account.disabled && !window.confirm(`Disable ${account.email}? Their active sessions will be ended.`)) return;
            run(() => request(`/api/admin/users/${encodeURIComponent(account.id)}`, "PATCH", { disabled: !account.disabled }), `Access updated for ${account.email}.`);
          });
          actions.append(access);
        }
        const revoke = make("button", "btn small account-action", "Revoke sessions");
        revoke.type = "button";
        revoke.disabled = !account.activeSessionCount;
        revoke.setAttribute("aria-label", `Revoke sessions for ${account.email}`);
        revoke.addEventListener("click", () => {
          if (!window.confirm(`End all sign-in sessions for ${account.email}?${account.id === user.id ? " This will sign you out." : ""}`)) return;
          run(() => request(`/api/admin/users/${encodeURIComponent(account.id)}/revoke-sessions`, "POST", {}), `Sessions revoked for ${account.email}.`, account.id === user.id);
        });
        actions.append(revoke);
        row.append(actions);
        tbody.append(row);
      }
      if (!tbody.childElementCount) {
        const row = make("tr"), cell = make("td", "hint-text", "No registered users yet.");
        cell.colSpan = 7;
        row.append(cell);
        tbody.append(row);
      }
      status.textContent = success || `${data.users?.length || 0} accounts loaded.`;
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("account-error");
      status.setAttribute("role", "alert");
    } finally {
      busy = false;
      dialog.setAttribute("aria-busy", "false");
      for (const [button, disabled] of controls) button.disabled = disabled;
    }
  }
  refresh.addEventListener("click", () => run());
  run();
}

function shareStatus(status, message, error = false) {
  status.textContent = message;
  status.classList.remove("account-error");
  if (error) status.classList.add("account-error");
  status.setAttribute("role", error ? "alert" : "status");
}

function shareField(text, control) {
  const label = make("label", "account-share-field", text);
  label.append(control);
  return label;
}

function shareOptions(select, entries, placeholder, selected = "") {
  select.replaceChildren();
  for (const [value, text] of [["", placeholder], ...entries]) {
    const option = make("option", "", text);
    option.value = value;
    select.append(option);
  }
  select.value = entries.some(([value]) => value === selected) ? selected : "";
}

function openIndicatorAdmin(user, opener) {
  const dialog = openDialog("Indicator sharing", opener);
  dialog.classList.add("account-sharing");
  const intro = make("p", "hint-text", "Share indicators you created as an administrator, or indicators saved by another user. Select the source account and recipient below. They review the source before adding their own copy. Later edits are not shared automatically.");
  const form = make("form", "account-share-form");
  const owner = make("select", "in account-share-owner"), indicator = make("select", "in account-share-indicator"), recipient = make("select", "in account-share-recipient");
  const submit = make("button", "btn primary", "Share indicator");
  submit.type = "submit";
  form.append(shareField("Source account", owner), shareField("Saved indicator", indicator), shareField("Recipient", recipient), submit);
  const refresh = make("button", "btn", "Refresh sharing");
  refresh.type = "button";
  const status = make("p", "account-status");
  status.setAttribute("role", "status");
  const pending = make("div", "account-share-list");
  dialog.append(intro, form, status, make("h3", "", "Pending shares"), make("p", "hint-text", "Withdraw removes a pending share. Copies already added to a user’s indicators remain theirs."), refresh, pending);
  let accounts = [], busy = false, sourceVersion = 0, sourceLoading = false;

  function controls() {
    owner.disabled = recipient.disabled = refresh.disabled = busy;
    indicator.disabled = busy || sourceLoading;
    submit.disabled = busy || sourceLoading || !owner.value || !indicator.value || !recipient.value || owner.value === recipient.value;
    for (const button of pending.querySelectorAll("button")) button.disabled = busy;
    dialog.setAttribute("aria-busy", busy || sourceLoading ? "true" : "false");
  }
  function recipients() {
    shareOptions(recipient, accounts.filter((account) => !account.disabled && account.id !== owner.value).map((account) => [account.id, account.email]), "Choose a recipient", recipient.value);
  }
  async function loadSource() {
    const version = ++sourceVersion, ownerId = owner.value;
    sourceLoading = true;
    shareOptions(indicator, [], ownerId ? "Loading indicators…" : "Choose a source account");
    recipients();
    controls();
    try {
      const data = ownerId ? await request(`/api/admin/indicators?ownerId=${encodeURIComponent(ownerId)}`) : { indicators: [] };
      if (version !== sourceVersion || !dialog.open) return;
      shareOptions(indicator, (data.indicators || []).map((item) => [item.file, item.file]), data.indicators?.length ? "Choose an indicator" : "No saved indicators");
    } catch (error) {
      if (version === sourceVersion && dialog.open) throw error;
    } finally {
      if (version === sourceVersion) { sourceLoading = false; controls(); }
    }
  }
  async function loadPending() {
    const data = await request("/api/admin/indicator-shares");
    pending.replaceChildren();
    for (const share of data.shares || []) {
      const card = make("div", "account-share-card");
      const withdraw = make("button", "btn small", "Withdraw");
      withdraw.type = "button";
      withdraw.setAttribute("aria-label", `Withdraw ${share.file} shared with ${share.recipient?.email || "recipient"}`);
      withdraw.addEventListener("click", () => run(async () => {
        await request(`/api/admin/indicator-shares/${encodeURIComponent(share.recipientId)}/${encodeURIComponent(share.id)}`, "DELETE");
        await loadPending();
      }, "Pending share withdrawn."));
      card.append(make("strong", "", share.file), make("p", "hint-text", `${share.owner?.email || "Source account"} → ${share.recipient?.email || "Recipient"} · ${formatDate(share.createdAt)}`), withdraw);
      pending.append(card);
    }
    if (!pending.childElementCount) pending.append(make("p", "hint-text", "No pending shares."));
  }
  async function run(action, success = "") {
    if (busy) return;
    busy = true;
    controls();
    shareStatus(status, "Loading sharing…");
    try { await action(); shareStatus(status, success); }
    catch (error) { shareStatus(status, error.message, true); }
    finally { busy = false; controls(); }
  }
  async function reload() {
    const data = await request("/api/admin/users");
    accounts = data.users || [];
    const chosen = owner.value || user.id;
    shareOptions(owner, accounts.map((account) => [account.id, `${account.email}${account.id === user.id ? " — Your account" : ""}${account.role === "admin" ? " (Administrator)" : ""}${account.disabled ? " (disabled)" : ""}`]), "Choose a source account", chosen);
    await Promise.all([loadSource(), loadPending()]);
  }
  owner.addEventListener("change", () => loadSource().catch((error) => shareStatus(status, error.message, true)));
  indicator.addEventListener("change", controls);
  recipient.addEventListener("change", controls);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const input = { ownerId: owner.value, file: indicator.value, recipientId: recipient.value };
    run(async () => {
      await request("/api/admin/indicator-shares", "POST", input);
      await loadPending();
    }, `Shared ${input.file}. The recipient can review it in Shared indicators.`);
  });
  refresh.addEventListener("click", () => run(reload));
  run(reload);
}

function openSharedIndicators(opener) {
  const dialog = openDialog("Shared indicators", opener);
  dialog.classList.add("account-sharing");
  const status = make("p", "account-status");
  status.setAttribute("role", "status");
  const refresh = make("button", "btn", "Refresh shares");
  refresh.type = "button";
  const list = make("div", "account-share-list"), preview = make("section", "account-share-preview");
  const title = make("h3"), source = make("textarea", "in account-share-source");
  source.readOnly = true;
  source.spellcheck = false;
  const name = make("input", "in account-share-name");
  name.required = true;
  const form = make("form", "account-share-form"), add = make("button", "btn primary", "Add a copy");
  add.type = "submit";
  form.append(shareField("Save indicator as", name), add);
  preview.append(title, shareField("Indicator source", source), make("p", "hint-text", "Only add code from an author you trust. Added indicators run in your browser when the chart reloads. This is an independent copy; later source edits will not change it."), form);
  preview.hidden = true;
  const reload = make("button", "btn", "Reload chart");
  reload.type = "button";
  reload.hidden = true;
  reload.addEventListener("click", () => window.location.reload());
  dialog.append(make("p", "hint-text", "An administrator can share indicators with you. Review the source, then choose whether to add a copy to your indicators."), refresh, status, reload, list, preview);
  let busy = false, selected = null;
  function controls() {
    refresh.disabled = busy;
    add.disabled = busy || !selected;
    name.disabled = busy;
    for (const button of list.querySelectorAll("button")) button.disabled = busy;
    dialog.setAttribute("aria-busy", busy ? "true" : "false");
  }
  function clearPreview() { selected = null; source.value = ""; preview.hidden = true; }
  async function run(action, success = "") {
    if (busy) return;
    busy = true;
    controls();
    shareStatus(status, "Loading shared indicators…");
    try { shareStatus(status, await action() || success); }
    catch (error) { shareStatus(status, error.message, true); }
    finally { busy = false; controls(); }
  }
  async function load() {
    const data = await request("/api/indicator-shares");
    list.replaceChildren();
    for (const share of data.shares || []) {
      const card = make("div", "account-share-card"), review = make("button", "btn small", "Review source"), decline = make("button", "btn small", "Decline");
      review.type = decline.type = "button";
      review.setAttribute("aria-label", `Review ${share.file}`);
      decline.setAttribute("aria-label", `Decline ${share.file}`);
      review.addEventListener("click", async () => {
        await run(async () => {
          clearPreview();
          const data = await request(`/api/indicator-shares/${encodeURIComponent(share.id)}`);
          if (!dialog.open) return;
          selected = data.share;
          source.value = selected.code;
          name.value = selected.file.replace(/\.js$/, "").replace(/-/g, " ");
          title.textContent = `${selected.file} — ${selected.owner?.email || "Shared author"}`;
          preview.hidden = false;
        });
        if (dialog.open && !busy && selected?.id === share.id && !preview.hidden) name.focus();
      });
      decline.addEventListener("click", () => run(async () => {
        await request(`/api/indicator-shares/${encodeURIComponent(share.id)}`, "DELETE");
        if (selected?.id === share.id) clearPreview();
        await load();
      }, "Shared indicator declined."));
      card.append(make("strong", "", share.file), make("p", "hint-text", `By ${share.owner?.email || "another user"} · Shared by ${share.sharedBy?.email || "an administrator"} · ${formatDate(share.createdAt)}`), review, decline);
      list.append(card);
    }
    if (!list.childElementCount) list.append(make("p", "hint-text", "No indicators have been shared with you."));
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (add.disabled || !name.value.trim()) return;
    const share = selected, copyName = name.value.trim();
    run(async () => {
      const saved = await request(`/api/indicator-shares/${encodeURIComponent(share.id)}/accept`, "POST", { name: copyName });
      clearPreview();
      reload.hidden = false;
      await load();
      return `Saved ${saved.file}. Reload the chart to make it available in your indicators.`;
    });
  });
  refresh.addEventListener("click", () => run(async () => { clearPreview(); await load(); }));
  run(load);
}

export async function initAccount() {
  setSessionUserId(null);
  document.body.classList.add("auth-locked");
  let session;
  try {
    session = await request("/api/auth/session");
    if (!session || typeof session.authenticated !== "boolean") throw new Error("The account service returned an invalid response.");
  } catch (error) {
    loginScreen({}, `Could not check your account. ${error.message}`);
    return false;
  }
  if (!session.authenticated || !session.user?.id) {
    const reason = new URLSearchParams(window.location.search).get("auth_error");
    const error = reason === null ? "" : SIGN_IN_ERRORS.get(reason) ?? "Google sign-in could not finish. Please try again.";
    loginScreen(session, error);
    return false;
  }
  const user = session.user;
  setSessionUserId(user.id);
  document.querySelector("#accountMount")?.remove();
  document.body.classList.remove("auth-locked");
  const button = make("button", "tb account-button");
  button.type = "button";
  button.setAttribute("aria-label", `Account: ${user.email}`);
  button.setAttribute("aria-haspopup", "dialog");
  button.title = user.email;
  const initial = make("span", "account-avatar", (user.name || user.email || "Q").trim().slice(0, 1).toUpperCase());
  initial.setAttribute("aria-hidden", "true");
  button.append(initial, make("span", "account-button-label", user.name || "Account"));
  document.querySelector(".topbar").append(button);
  let leaving = false, checking = false;
  const expire = () => {
    if (leaving) return;
    leaving = true;
    setSessionUserId(null);
    document.body.classList.add("auth-locked");
    window.location.reload();
  };
  button.addEventListener("click", () => {
    const dialog = openDialog("Your account", button);
    dialog.append(make("strong", "account-profile-name", user.name || "Quant Terminal"), make("p", "account-profile-email", user.email), make("span", "account-badge", user.role === "admin" ? "Administrator" : "Member"));
    const actions = make("div", "account-profile-actions");
    if (user.role === "admin") {
      const admin = make("button", "btn", "Administration");
      admin.type = "button";
      admin.addEventListener("click", () => { dialog.close(); openAdmin(user, button, expire, session.mode !== "local"); });
      actions.append(admin);
    }
    if (session.mode !== "local") {
      const shared = make("button", "btn", "Shared indicators");
      shared.type = "button";
      shared.addEventListener("click", () => { dialog.close(); openSharedIndicators(button); });
      actions.append(shared);
    }
    const logout = make("button", "btn danger", "Sign out");
    logout.type = "button";
    const status = make("p", "account-status");
    status.setAttribute("role", "alert");
    logout.addEventListener("click", async () => {
      logout.disabled = true;
      status.textContent = "Signing out…";
      try { await request("/api/auth/logout", "POST", {}); expire(); }
      catch (error) { status.textContent = error.message; logout.disabled = false; }
    });
    actions.append(logout);
    dialog.append(actions, status);
  });
  window.addEventListener("qt:session-expired", expire);
  const recheck = async () => {
    if (leaving || checking || document.visibilityState === "hidden") return;
    checking = true;
    try {
      const current = await request("/api/auth/session");
      if (!current?.authenticated || current.user?.id !== user.id || current.user?.role !== user.role) expire();
    } catch (error) {
      leaving = true;
      loginScreen({}, `Your account could not be checked. ${error.message}`);
    } finally { checking = false; }
  };
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", recheck);
  return true;
}
