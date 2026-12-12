// Arca web UI: shell (sidebar / phone tab bar), hash router, session, theme, sign-in, connection banner.
import { SPRITE } from "./icons.js";
import { close as closeDropdown, watch as watchDropdowns } from "./dropdown.js";
import { api, ApiError, bindLang, confirmLeave, h, historyIndex, historyReplace, ht, icon, langSelect, leaveGuard, setHistoryIndex, unsaved, num, offlineWait, onApi, raw, setServerHost, setZone, shortAt, staleSince, t, tn, toast, unloadOk } from "./lib.js";

const NAV = [
  { path: "", label: t("Overview"), icon: "layout-grid" },
  { path: "sources", label: t("Sources"), icon: "folder-sync" },
  { path: "snapshots", label: t("Snapshots"), icon: "camera" },
  { path: "runs", label: t("Runs"), icon: "activity" },
  { path: "clients", label: t("Clients"), icon: "laptop" },
  { path: "repositories", label: t("Repositories"), icon: "database" },
  { path: "access", label: t("Access"), icon: "key-round" },
];
const NAV_BOTTOM = [
  { path: "recovery", label: t("Recovery kit"), icon: "life-buoy" },
  { path: "settings", label: t("Settings"), icon: "settings" },
];
const TABS = [NAV[0], NAV[1], NAV[2], NAV[3], { path: "more", label: t("More"), icon: "ellipsis" }];

/** Route table: first matching pattern wins; `:x` captures one segment. */
const ROUTES = [
  ["", () => import("./pages/overview.js")],
  ["runs", () => import("./pages/runs.js")],
  ["runs/:id", () => import("./pages/run.js")],
  ["sources", () => import("./pages/sources.js")],
  ["sources/new", () => import("./pages/sourceform.js")],
  ["sources/:name", () => import("./pages/source.js")],
  ["sources/:name/edit", () => import("./pages/sourceform.js")],
  ["clients", () => import("./pages/clients.js")],
  ["repositories", () => import("./pages/repositories.js")],
  ["access", () => import("./pages/access.js")],
  ["recovery", () => import("./pages/recovery.js")],
  ["settings", () => import("./pages/settings.js")],
  ["settings/notifications", () => import("./pages/notifications.js")],
  ["snapshots", () => import("./pages/snapshots.js")],
  ["snapshots/:repo/:id", () => import("./pages/snapshot.js")],
];

const app = document.getElementById("app");
// every <select> and time field becomes the Arca dropdown (dropdown.js)
watchDropdowns(document.body);
let session = null;
let cleanup = null;
let reason = null; // why the sign-in screen is shown: expired / revoked

// ── theme ──

const THEME_KEY = "arca-theme";
function applyTheme(t) {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
const theme = () => localStorage.getItem(THEME_KEY) || "system";
function setTheme(t) {
  localStorage.setItem(THEME_KEY, t);
  applyTheme(t);
  document.querySelectorAll(".seg [data-theme-set]").forEach((b) => b.classList.toggle("on", b.dataset.themeSet === t));
}
applyTheme(theme());

const themeSwitch = () =>
  h`<div class="seg" role="radiogroup" aria-label="${t("Theme")}">${[
    ["light", "sun", t("Light")],
    ["dark", "moon", t("Dark")],
    ["system", "monitor", t("System")],
  ].map(([v, i, l]) => h`<button type="button" data-theme-set="${v}" class="${theme() === v ? "on" : ""}" title="${l}" aria-label="${l}">${icon(i)}</button>`)}</div>`;

// ── routing ──

function currentPath() {
  return decodeURIComponent(location.hash.replace(/^#\/?/, "").split("?")[0]).replace(/\/+$/, "");
}

function matchRoute(path) {
  const segs = path ? path.split("/") : [];
  for (const [pattern, load] of ROUTES) {
    const ps = pattern ? pattern.split("/") : [];
    if (ps.length !== segs.length) continue;
    const params = {};
    if (ps.every((p, i) => (p.startsWith(":") ? ((params[p.slice(1)] = segs[i]), true) : p === segs[i]))) return { load, params };
  }
  return null;
}

export const navigate = (path) => (location.hash = `#/${path}`);

// ── shell ──

function navLink(item, active, cls = "nav-item") {
  return h`<a class="${cls} ${active ? "active" : ""}" href="#/${item.path}">${icon(item.icon)}<span>${item.label}</span></a>`;
}

function renderShell() {
  app.innerHTML = h`
    <div class="shell">
      <aside class="sidebar">
        <a class="logo" href="#/"><span class="logo-mark">${icon("archive")}</span>Arca</a>
        <nav class="nav" id="nav"></nav>
        <div class="sidebar-bottom">
          <nav class="nav" id="nav-bottom"></nav>
          <div class="user-card">
            <button class="who btn ghost sm" id="user-menu" title="${t("Signed in with the token “{name}”", { name: session.name })}">
              <span class="avatar">${icon("user")}</span><span>${session.name}</span>
            </button>
            ${themeSwitch()}
          </div>
        </div>
      </aside>
      <div class="main-col">
        <header class="topbar"><span class="logo-mark">${icon("archive")}</span><span class="brand">Arca</span><span class="title" id="topbar-title"></span><span class="host">${icon("server")}${session.server.host}</span></header>
        <div id="banner"></div>
        <main class="content"><div class="page" id="page"></div></main>
        <nav class="tabbar" id="tabbar"></nav>
      </div>
    </div>`.s;
  app.addEventListener("click", (e) => {
    const t = e.target.closest("[data-theme-set]");
    if (t) setTheme(t.dataset.themeSet);
  });
  document.getElementById("user-menu").onclick = async (e) => {
    const anchor = e.currentTarget; // null once the import below has awaited
    const { menu } = await import("./lib.js");
    menu(anchor, [
      { label: t("Sign out"), icon: "log-out", onClick: signOut },
      { label: t("Sign out everywhere"), icon: "log-out", onClick: () => signOut(true) },
    ]);
  };
}

function updateNav(path) {
  const top = path.split("/")[0];
  document.getElementById("nav").innerHTML = NAV.map((n) => navLink(n, n.path === top).s).join("");
  document.getElementById("nav-bottom").innerHTML = NAV_BOTTOM.map((n) => navLink(n, n.path === top).s).join("");
  const inTabs = TABS.some((t) => t.path === top);
  document.getElementById("tabbar").innerHTML = TABS.map((n) => navLink(n, n.path === top || (n.path === "more" && !inTabs), "").s).join("");
  const label = [...NAV, ...NAV_BOTTOM, ...TABS].find((n) => n.path === top)?.label ?? "";
  document.getElementById("topbar-title").textContent = label;
}

/** The page finished drawing, and whether something was typed in it since: then a reconnect must not redraw it. */
let pageLoaded = false;
let pageEdited = false;
const FORM_PAGE = /^(sources\/new|sources\/[^/]+\/edit|settings(\/.*)?)$/;
document.addEventListener("input", (e) => {
  if (e.target.closest?.("#page")) pageEdited = true;
});

async function route() {
  if (!session) return;
  const path = currentPath();
  pageLoaded = false;
  pageEdited = false;
  updateNav(path);
  // Back, Forward or a typed address leave the page: its dialogs, menus and open lists go with it
  closeDropdown(false);
  document.querySelector(".menu")?.remove();
  document.querySelectorAll(".scrim").forEach((s) => (s.forceClose ? s.forceClose() : s.querySelector(".m-foot [data-v='__cancel']")?.click()));
  leaveGuard.dirty = null;
  shownHash = location.hash;
  cleanup?.();
  cleanup = null;
  const pageEl = document.getElementById("page");
  window.scrollTo(0, 0);
  const m = matchRoute(path);
  if (path === "more") return renderMore(pageEl);
  if (!m) return renderLater(pageEl, path);
  // While loading, and while the server cannot be reached, the page keeps its title.
  const item = [...NAV, ...NAV_BOTTOM].find((n) => n.path === path.split("/")[0]);
  pageEl.innerHTML = h`<div class="page-head"><div>${item ? h`<h1 class="top-h1">${item.label}</h1>` : h`<span class="sk big" style="width:240px"></span>`}</div></div>
    <div class="card sk-page">${offlineWait()}${[70, 90, 60, 80, 75].map((w) => h`<div class="sk-row"><span class="sk" style="width:${w}%"></span></div>`)}</div>`.s;
  try {
    const mod = await m.load();
    if (currentPath() !== path) return; // navigated away while loading
    cleanup = (await mod.page(pageEl, m.params, { session, navigate })) ?? null;
    pageLoaded = true;
  } catch (e) {
    if (e instanceof ApiError && !e.status) return; // offline: the skeleton and its title stay until the connection is back
    pageEl.innerHTML = h`<div class="notice danger">${icon("triangle-alert")}<div>${e.message ?? e}</div></div>`.s;
  }
}

function renderMore(el) {
  el.innerHTML = h`<div class="page-head"><div><h1 class="top-h1">${t("More")}</h1></div></div>
    <div class="card pad more-me" style="margin-bottom:16px">${icon("key-round")}<div class="grow"><div class="name">${session.name}</div><div class="muted small mono">${session.scopes.join(" · ")} · ${session.server.host}</div></div></div>
    <div class="card">${[...NAV.slice(4), ...NAV_BOTTOM].map((n) => h`<a class="list-row" href="#/${n.path}">${icon(n.icon)}<span class="grow">${n.label}</span><span data-count="${n.path}"></span>${icon("chevron-right")}</a>`)}
    <button class="list-row btn ghost" style="width:100%;justify-content:flex-start;border-radius:0" id="more-out">${icon("log-out")}<span class="grow" style="text-align:left">${t("Sign out")}</span></button></div>
    <div style="margin-top:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">${themeSwitch()}${langSelect()}</div>`.s;
  el.querySelector("#more-out").onclick = () => signOut();
  bindLang(el);
  // what still needs doing, next to the page it is on
  api("/api/recovery").then((k) => {
    const left = (k.repos.some((r) => !k.state.saved[r.name]) ? 1 : 0) + (k.state.testedAt ? 0 : 1);
    const c = el.querySelector('[data-count="recovery"]');
    if (c && left) c.innerHTML = h`<span class="badge warning"><span class="dot"></span>${tn("{n} step left", "{n} steps left", left)}</span>`.s;
  }).catch(() => {});
  const count = (path, html) => {
    const c = el.querySelector(`[data-count="${path}"]`);
    if (c) c.innerHTML = html.s;
  };
  api("/api/overview").then((o) => {
    const bad = (r) => (r.lastCheck?.status === "error" || r.integrity?.errors || r.lastRestoreTest?.status === "error" ? "error" : r.lastCheck?.status === "warning" || (r.stats?.usage?.total && r.stats.usage.used / r.stats.usage.total >= 0.85) ? "warning" : null);
    const errors = o.repos.filter((r) => bad(r) === "error").length;
    const warnings = o.repos.filter((r) => bad(r) === "warning").length;
    count("repositories", h`<span class="more-n">${num(o.repos.length)}</span>${errors ? h`<span class="badge error"><span class="dot"></span>${tn("{n} error", "{n} errors", errors)}</span>` : warnings ? h`<span class="badge warning"><span class="dot"></span>${tn("{n} warning", "{n} warnings", warnings)}</span>` : ""}`);
  }).catch(() => {});
  if (session.scopes.includes("admin")) api("/api/tokens").then((tk) => count("access", h`<span class="more-n">${tn("{n} token", "{n} tokens", tk.length)}</span>`)).catch(() => {});
  api("/api/clients").then((cl) => cl.length && count("clients", h`<span class="more-n">${tn("{n} client", "{n} clients", cl.length)}</span>`)).catch(() => {});
}

/** Pages of later stages: a clear note instead of a broken screen. */
function renderLater(el, path) {
  const item = [...NAV, ...NAV_BOTTOM].find((n) => n.path === path.split("/")[0]);
  el.innerHTML = h`<div class="page-head"><div><h1>${item?.label ?? t("Not found")}</h1></div></div>
    <div class="card pad"><div class="notice info">${icon("info")}<div>${
      item ? t("This page is not in the web UI yet. Until then the command line has it: run arca --help on the server.") : t("There is no such page.")
    }</div></div></div>`.s;
}

// ── connection banner ──

let retryTimer = null;
let offlineSince = 0; // 0 while connected; the banner draws only while this offline spell lasts
onApi("offline", () => {
  const b = document.getElementById("banner");
  if (!b) return;
  const spell = (offlineSince = Date.now());
  let left = 8;
  const draw = () =>
    (b.innerHTML = h`<div class="banner">${icon("unplug")}<span class="grow">${t("Lost connection to {host}. Retrying in {n} s…", { host: serverHost ?? location.host, n: left })}${staleSince() ? h` <b id="stale-at" style="font-weight:500">${t("Showing data from {time}.", { time: shortAt(staleSince()) })}</b>` : ""}</span>
      <button class="btn secondary sm" id="retry-now">${icon("rotate-cw")}${t("Retry now")}</button></div>`.s);
  const tick = async () => {
    if (left <= 0) {
      left = 8;
      await fetch("/api/health").then(() => api("/api/session")).catch(() => {});
    }
    // the retry above may have brought the connection back ("online" cleared the banner): draw nothing then
    if (offlineSince !== spell) return;
    draw();
    b.querySelector("#retry-now").onclick = () => ((left = 0), tick());
    left--;
  };
  clearInterval(retryTimer);
  retryTimer = setInterval(tick, 1000);
  tick();
});
onApi("online", () => {
  offlineSince = 0;
  clearInterval(retryTimer);
  const b = document.getElementById("banner");
  if (b) b.innerHTML = "";
  toast(t("Connection restored"), "ok");
  // A page that never loaded is drawn now. One with a form, a typed value or an open dialog stays as it is:
  // redrawing would throw away what was entered (its own refresh brings fresh data).
  const keep = pageLoaded && (FORM_PAGE.test(currentPath().split("?")[0]) || pageEdited || document.querySelector(".scrim .modal"));
  if (!keep) route();
});
onApi("unauthorized", (r) => {
  if (!session) return;
  session = null;
  reason = r;
  cleanup?.();
  renderSignIn();
});

// ── sign-in ──

let serverHost = null;
fetch("/api/health")
  .then((r) => r.json())
  .then((j) => {
    serverHost = j.host ?? null;
    setServerHost(serverHost);
    const title = document.querySelector(".signin h1");
    if (title && serverHost) title.textContent = t("Sign in to {host}", { host: serverHost });
  })
  .catch(() => {});

/** Text with the commands in it ("arca token <name>") set as code. */
const codeChips = (s) => raw(String(s).split(/(arca token <name>|arca token \S+)/).map((p, i) => (i % 2 ? h`<code>${p}</code>`.s : h`${p}`.s)).join(""));

function renderSignIn(error) {
  const note =
    reason === "revoked"
      ? t("The token of your session was revoked. Sign in with another token.")
      : reason === "expired"
        ? t("Your session has expired. Sign in again.")
        : null;
  app.innerHTML = h`
    <div class="signin-bg">
      ${note ? h`<div class="notice info signin-note" role="status">${icon("info")}<div>${note}</div></div>` : ""}
      <form class="signin card" id="signin" autocomplete="off">
        <div class="logo"><span class="logo-mark">${icon("archive")}</span>Arca</div>
        <h1>${t("Sign in to {host}", { host: serverHost ?? "Arca" })}</h1>
        <div class="field">
          <label for="token">${t("Access token")}</label>
          <div class="input-wrap">
            <input class="input big mono" id="token" type="password" autocomplete="current-password" spellcheck="false" required aria-describedby="token-err" ${error ? raw('aria-invalid="true" style="border-color:var(--danger)"') : ""} />
            <button type="button" class="btn ghost icon sm" id="reveal" aria-label="${t("Show token")}">${icon("eye")}</button>
          </div>
          <div id="token-err" aria-live="polite">${error ? h`<div class="err-text">${icon("triangle-alert")}<span>${codeChips(error)}</span></div>` : ""}</div>
        </div>
        <label class="check"><input type="checkbox" id="remember" /> ${t("Keep me signed in on this device")}</label>
        <button class="btn primary lg" type="submit">${t("Sign in")}</button>
      </form>
      <div class="signin-foot">
        <div>${ht("Create one on the server: {cmd}", { cmd: h`<code>arca token &lt;name&gt;</code>` })}</div>
        <a href="https://github.com/sanyadez/Arca#readme" target="_blank" rel="noopener">${t("Docs")} ${icon("external-link")}</a>
        ${langSelect()}
      </div>
    </div>`.s;
  bindLang(app);
  const input = document.getElementById("token");
  input.focus();
  document.getElementById("reveal").onclick = () => {
    input.type = input.type === "password" ? "text" : "password";
  };
  document.getElementById("signin").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await api("/api/session", { method: "POST", body: { token: input.value, remember: document.getElementById("remember").checked } });
      reason = null;
      await start();
    } catch (err) {
      renderSignIn(err.status === 401 ? t("This token is not valid on this server. Check it, or create a new one with arca token <name>.") : err.message);
    }
  };
}

async function signOut(everywhere = false) {
  await api(everywhere ? "/api/sessions" : "/api/session", { method: "DELETE" }).catch(() => {});
  session = null;
  cleanup?.();
  reason = null;
  renderSignIn();
}

// ── keyboard: clickable rows and cards are reachable with Tab and open with Enter or Space ──

const CLICKABLE = "tr.click, .card[data-href]";
// Pages redraw their lists every few seconds; a focused row is found again by its data attributes.
let focusedRow = null;
const rowKey = (r) => [...r.attributes].filter((a) => a.name.startsWith("data-")).map((a) => `[${a.name}="${CSS.escape(a.value)}"]`).join("");
document.addEventListener("focusin", (e) => (focusedRow = e.target.matches?.(CLICKABLE) ? { key: rowKey(e.target), el: e.target } : null));
new MutationObserver(() => {
  for (const r of app.querySelectorAll(CLICKABLE)) if (!r.hasAttribute("tabindex")) r.tabIndex = 0;
  if (focusedRow && !focusedRow.el.isConnected && focusedRow.key && (document.activeElement === document.body || !document.activeElement)) {
    const again = app.querySelector(focusedRow.key);
    if (again?.matches(CLICKABLE)) again.focus({ preventScroll: true });
  }
}).observe(document.getElementById("app"), { childList: true, subtree: true });
document.addEventListener("keydown", (e) => {
  if ((e.key !== "Enter" && e.key !== " ") || e.altKey || e.ctrlKey || e.metaKey) return;
  const r = e.target.closest?.(CLICKABLE);
  if (r !== e.target) return; // a button or checkbox inside the row handles its own keys
  e.preventDefault();
  r.click();
});

// ── start ──

let coldTimer = null;
async function start() {
  try {
    session = await api("/api/session");
  } catch (e) {
    if (e.status === 401) return renderSignIn();
    // Opened while the server is away: say so, and keep trying; the page comes alive by itself when it answers.
    app.innerHTML = h`<div class="signin-bg"><div class="notice danger" id="cold-offline">${icon("unplug")}<div class="grow">${t("Cannot reach the Arca server: {error}", { error: e.message })}
      <div class="small muted" style="margin-top:4px">${t("Retrying every few seconds.")}</div></div><button class="btn secondary sm" id="cold-retry">${icon("rotate-cw")}${t("Retry now")}</button></div></div>`.s;
    clearTimeout(coldTimer);
    coldTimer = setTimeout(start, 5000);
    app.querySelector("#cold-retry").onclick = () => (clearTimeout(coldTimer), start());
    return;
  }
  if (session.via === "token") {
    // A Bearer token in the browser is not a thing; treat it as signed out.
    return renderSignIn();
  }
  setZone(session.server.timeZone);
  document.title = `Arca · ${session.server.host}`;
  renderShell();
  route();
}

document.body.insertAdjacentHTML("afterbegin", SPRITE);
// Leaving a page with unsaved input asks first. The move is undone at once, the way it came (Back: forward again; a
// link: back), so Stay leaves the history as it was; Leave then makes the same move. One question at a time.
let shownHash = location.hash;
let asking = false;
window.addEventListener("popstate", () => {
  // a step of the same page (the wizard): only the position changes
  if (location.hash === shownHash && typeof history.state?.arcaIdx === "number") setHistoryIndex(history.state.arcaIdx);
});
window.addEventListener("hashchange", async () => {
  const target = location.hash;
  if (target === shownHash) return; // also the undo below coming back
  const to = typeof history.state?.arcaIdx === "number" ? history.state.arcaIdx : null;
  if (session && unsaved()) {
    const from = historyIndex();
    if (to === null) history.back();
    else history.go(from - to);
    if (asking) return;
    asking = true;
    const leave = await confirmLeave();
    asking = false;
    if (!leave) return;
    leaveGuard.dirty = null;
    if (to === null) location.hash = target;
    else history.go(to - from);
    return;
  }
  if (to === null) {
    setHistoryIndex(historyIndex() + 1);
    historyReplace(history.state, location.href);
  } else setHistoryIndex(to);
  shownHash = target;
  route();
});
window.addEventListener("beforeunload", (e) => {
  if (session && !unloadOk.now && unsaved()) e.preventDefault();
});
start();
