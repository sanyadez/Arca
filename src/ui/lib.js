// Shared helpers of the web UI: HTML templating with escaping, translations, formatting, API calls, toasts, modals, menus.
import { UK } from "./uk.js";

// ── HTML ──

class Raw {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}

/** Trusted HTML that `h` inserts as is. */
export const raw = (s) => new Raw(String(s));

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

function part(v) {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(part).join("");
  return esc(v);
}

/** Tagged template: values are escaped, arrays joined, raw() and nested h`` kept. */
export function h(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += part(values[i]) + strings[i + 1];
  return new Raw(out);
}

/** What kind of storage a repository URL is, the same word everywhere in the UI. */
export function repoKind(url = "") {
  if (url.startsWith("sftp:")) return "SFTP";
  if (/^s3(\+https?)?:/.test(url)) return "S3";
  if (/^webdav(\+https?)?:/.test(url)) return "WebDAV";
  if (url.startsWith("rest:")) return "REST";
  return t("Local");
}

/**
 * A WebDAV fingerprint typed in the wrong form: the field turns red, its section opens and the box says what is
 * wanted, before anything is sent. True when it was wrong.
 */
export function badFingerprint(input, details, box) {
  const v = input?.value.trim() ?? "";
  if (!v || /^[0-9a-f]{64}$/i.test(v.replace(/[:\s]/g, ""))) return false;
  input.classList.add("error");
  if (details) details.open = true;
  box.innerHTML = h`<div class="notice danger">${icon("circle-x")}<div><b style="font-weight:500">${t("Check the fingerprint: 64 hex digits")}</b><div class="small" style="margin-top:4px">${t("SHA-256, with or without colons, as openssl x509 -noout -fingerprint -sha256 -in cert.pem prints it.")}</div></div></div>`.s;
  input.focus();
  return true;
}

// ── languages ──
//
// The English text is the key: t("Sources") → "Джерела". Placeholders are {name}. Every key must be a string
// literal at the call site (tests/i18n.test.ts checks that each one has a Ukrainian translation).

export const LANGS = [
  ["en", "English"],
  ["uk", "Українська"],
];
const LANG_KEY = "arca-lang";
const DICTS = { uk: UK };

function pickLang() {
  const saved = localStorage.getItem(LANG_KEY);
  if (LANGS.some(([c]) => c === saved)) return saved;
  return (navigator.languages ?? [navigator.language]).some((l) => /^uk\b/i.test(l ?? "")) ? "uk" : "en";
}

export const lang = pickLang();
/** The locale for dates and times; English keeps the browser's English variant (en-GB, en-US…). */
export const locale = lang === "uk" ? "uk-UA" : /^en\b/i.test(navigator.language ?? "") ? navigator.language : "en-GB";
document.documentElement.lang = lang;

/**
 * Switch the language: the page reloads in it. With unsaved input, "Leave without saving?" comes first and nothing is
 * saved before the answer: Stay keeps the old language (false). Leave reloads without asking a second time.
 */
export async function setLang(code) {
  if (code === lang) return true;
  if (unsaved() && !(await confirmLeave())) return false;
  localStorage.setItem(LANG_KEY, code);
  unloadOk.now = true;
  location.reload();
  return true;
}
/** Set when leaving was already confirmed: the browser's own "Leave site?" is not asked again. */
export const unloadOk = { now: false };

const fill = (s, params) => (params ? s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : s);

/** Translated plain text. "Download|action": the part after | tells apart texts that read the same in English. */
export const t = (s, params) => fill(DICTS[lang]?.[s] ?? s.replace(/\|[a-z ]+$/, ""), params);

/** Translated text as HTML: the text is escaped, raw()/h`` params are kept as they are. */
export function ht(s, params) {
  const tpl = DICTS[lang]?.[s] ?? s;
  return new Raw(tpl.split(/(\{\w+\})/).map((p) => {
    const k = /^\{(\w+)\}$/.exec(p)?.[1];
    return k && params && k in params ? part(params[k]) : esc(p);
  }).join(""));
}

const PLURAL = new Intl.PluralRules(lang);
/**
 * A count with the noun in the right form: tn("{n} source", "{n} sources", 3) → "3 sources" / "3 джерела".
 * The Ukrainian entry of the plural key is [one, few, many].
 */
export function tn(one, other, n, params) {
  const forms = DICTS[lang]?.[other];
  const cat = PLURAL.select(n);
  const s = Array.isArray(forms) ? forms[cat === "one" ? 0 : cat === "few" ? 1 : cat === "many" ? 2 : 1] : n === 1 ? one : other;
  return fill(s, { n: num(n), ...params });
}

export const icon = (name, cls = "") => raw(`<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`);

// ── formatting ──

const THIN = " ";

/** 1 412 — thin-space digit groups. */
export function num(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, THIN);
}

/** Binary sizes with three significant digits: 612 GiB, 84.6 GiB, 4.1 GiB, 1.94 TiB. */
export function bytes(n, { plus = false } = {}) {
  if (n === null || n === undefined) return "—";
  const sign = plus && n > 0 ? "+" : "";
  if (Math.abs(n) < 1024) return `${sign}${n} ${t("B")}`;
  const units = [t("KiB"), t("MiB"), t("GiB"), t("TiB"), t("PiB")];
  let v = Math.abs(n) / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const s = v >= 100 ? Math.round(v).toString() : v >= 10 ? v.toFixed(1) : v.toFixed(2);
  const trimmed = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
  return `${sign}${n < 0 ? "-" : ""}${lang === "uk" ? trimmed.replace(".", ",") : trimmed} ${units[i]}`;
}

/** Relative time: "14 min ago", "in 18 h", "3 d ago". */
export function rel(iso, now = Date.now()) {
  if (!iso) return "—";
  const d = (Date.parse(iso) - now) / 1000;
  const a = Math.abs(d);
  let s;
  if (a < 45) return d <= 1 ? t("just now") : t("in a moment");
  if (a < 3600) s = t("{n} min", { n: Math.round(a / 60) });
  else if (a < 86400) s = t("{n} h", { n: Math.round(a / 3600) });
  else if (a < 86400 * 60) s = t("{n} d", { n: Math.round(a / 86400) });
  else return new Date(iso).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short", year: "numeric" });
  return d < 0 ? t("{time} ago", { time: s }) : t("in {time}", { time: s });
}

/**
 * The server's time zone. Schedules run in it, so every time on screen is shown in it too; when the browser
 * is elsewhere, the places that show times of day say which zone (zoneNote).
 */
export let zone;
export function setZone(z) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    zone = z;
  } catch {
    zone = undefined;
  }
}
export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** The server's zone name when it differs from the browser's, else "". */
export const zoneNote = () => (zone && zone !== browserZone ? zone : "");
/** A small label with the server's zone, next to times of day, when the browser is elsewhere. */
export const zoneTag = () => (zoneNote() ? h` <span class="tag zone-tag" title="${t("Times are in the server's time zone")}">${zoneNote()}</span>` : "");
/** Calendar day of a moment in the server's zone: "2026-12-11". */
export const dayKey = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: zone });
/** "Today", "Yesterday" or "Dec 9" in the server's zone. */
export function dayName(iso, now = Date.now()) {
  const k = dayKey(iso);
  if (k === dayKey(now)) return t("Today");
  if (k === dayKey(now - 86400_000)) return t("Yesterday");
  return new Date(iso).toLocaleDateString(locale, { timeZone: zone, month: "short", day: "numeric" });
}

/** "Today 22:03", "Dec 9 22:03" (and the year when not this one), the exact time on hover. */
export function dayTime(iso, now = Date.now()) {
  if (!iso) return "—";
  const d = new Date(iso);
  const day = dayName(iso, now);
  const y = d.toLocaleDateString("en-CA", { timeZone: zone, year: "numeric" }) !== new Date(now).toLocaleDateString("en-CA", { timeZone: zone, year: "numeric" });
  return h`<time datetime="${iso}" title="${exact(iso)}">${y ? d.toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short", year: "numeric" }) : day} ${clock(iso)}</time>`;
}

/** "Dec 9" for a dayKey. */
export const dayKeyLabel = (k, opts = { month: "short", day: "numeric" }) => new Date(`${k}T12:00:00Z`).toLocaleDateString(locale, { ...opts, timeZone: "UTC" });
/** The last n dayKeys, oldest first, ending today. */
export function lastDays(n, now = Date.now()) {
  const base = Date.parse(`${dayKey(now)}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(base - (n - 1 - i) * 86400_000).toISOString().slice(0, 10));
}

/** Exact time for a title attribute. */
export const exact = (iso) => (iso ? new Date(iso).toLocaleString(locale, { timeZone: zone }) : "");

/** Relative time in a <time> with the exact time on hover. */
export const when = (iso) => h`<time datetime="${iso ?? ""}" title="${exact(iso)}">${rel(iso)}</time>`;

/** 6m 41s, 1h 08m, 38s. */
export function duration(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return "—";
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return t("{s}s", { s: sec });
  if (sec < 3600) return t("{m}m {s}s", { m: Math.floor(sec / 60), s: String(sec % 60).padStart(2, "0") });
  return t("{h}h {m}m", { h: Math.floor(sec / 3600), m: String(Math.floor((sec % 3600) / 60)).padStart(2, "0") });
}

export function runDuration(run, now = Date.now()) {
  if (!run.started || run.status === "queued") return null;
  return ((run.finished ? Date.parse(run.finished) : now) - Date.parse(run.started)) / 1000;
}

export const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString(locale, { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }) : "");

/** A recent moment, short: "13:10" today, "Tue 02:00" within a week, "Nov 30" before that. */
export function shortAt(iso, now = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  if (dayKey(d) === dayKey(now)) return clock(iso);
  if (now - d < 6 * 86400_000) return `${d.toLocaleDateString(locale, { timeZone: zone, weekday: "short" })} ${clock(iso)}`;
  return d.toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short" });
}

/** When a caught-up run should have started ("schedule:missed <ISO time>"), or null. */
const missedAt = (tr) => /^schedule:missed (\S+)$/.exec(tr ?? "")?.[1] ?? null;

/** The run this one repeats, because the server went down during it ("schedule:repeat <id>"), or null. */
const cutOff = (tr) => /^schedule:repeat (\d+)$/.exec(tr ?? "")?.[1] ?? null;

/** "api:admin-laptop" → "api: admin-laptop"; a caught-up run: "caught up, was due at 03:30" (with the date unless it is the day of the run). */
export function trigger(tr, started) {
  const at = missedAt(tr);
  const after = /^after:(\d+)$/.exec(tr ?? "");
  if (after) return t("after run #{id}", { id: after[1] });
  const cut = cutOff(tr);
  if (cut) return t("run again, #{id} was cut off", { id: cut });
  if (!at) return tr ? tr.replace(/^(api|mcp):/, "$1: ") : "";
  if (started && dayKey(at) === dayKey(started)) return t("caught up, was due at {time}", { time: clock(at) });
  return t("caught up, was due on {date} at {time}", { date: new Date(at).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short" }), time: clock(at) });
}

/** "started by api: admin"; for a caught-up run only what trigger() says, it is a sentence of its own. */
export const startedBy = (run) => (isCaughtUp(run) || /^after:/.test(run.trigger ?? "") ? trigger(run.trigger, run.started) : t("started by {trigger}", { trigger: trigger(run.trigger) }));
/** trigger() reads as "Started 03:40, <that>", not "by <that>". */
export const ownWords = (run) => isCaughtUp(run) || /^after:/.test(run.trigger ?? "");
export const isCaughtUp = (run) => !!(missedAt(run.trigger) ?? cutOff(run.trigger));

// ── status badges ──

const LABELS = { ok: t("OK"), warning: t("Warning"), error: t("Error"), running: t("Running"), queued: t("Queued"), interrupted: t("Interrupted"), never: t("Never run"), failed: t("Failed|stage") };

export function badge(status) {
  const s = status in LABELS ? status : "never";
  const mark =
    s === "running" ? icon("loader-circle", "spin") : s === "queued" ? icon("clock") : raw('<span class="dot"></span>');
  return h`<span class="badge ${s}">${mark}${LABELS[s]}</span>`;
}

export const stripe = (statuses, n = 14) =>
  h`<span class="stripe" aria-label="${t("Last {n} runs", { n })}">${Array.from({ length: n }, (_, i) => {
    const s = statuses[statuses.length - n + i];
    return h`<i class="${s ?? ""}" title="${s ? LABELS[s] ?? s : t("no run")}"></i>`;
  })}</span>`;

/** The state of a client machine. */
export function clientBadge(c) {
  if (!c.known) return h`<span class="badge error"><span class="dot"></span>${t("Unknown client")}</span>`;
  if (c.running) return h`<span class="badge running">${icon("loader-circle", "spin")}${t("Backing up")}</span>`;
  if (c.online) return h`<span class="badge ok"><span class="dot"></span>${t("Online")}</span>`;
  if (c.lastSeen) return h`<span class="badge error"><span class="dot"></span>${t("Offline")}</span>`;
  return h`<span class="badge never"><span class="dot"></span>${t("Not connected yet")}</span>`;
}

/** A source path: ssh sources show the host and then the path, client sources the client and then the path. */
export function sourcePath(path) {
  const c = /^client:\/\/([^/]+)(\/.*)$/.exec(path ?? "");
  if (c) return h`<span class="path" title="${path}">${icon("laptop")}<b>${c[1]}</b>${c[2]}</span>`;
  const m = /^ssh:\/\/(?:([^@/]+)@)?([^/:]+)(?::\d+)?(\/.*)$/.exec(path ?? "");
  if (!m) return h`<span class="path" title="${path}">${path}</span>`;
  return h`<span class="path" title="${path}">${icon("server")}<b>${m[2]}</b>${m[3]}</span>`;
}

// ── API ──

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const listeners = { unauthorized: [], offline: [], online: [] };
/** Listen for unauthorized / offline / online; returns a function that stops listening (for a page's cleanup). */
export const onApi = (event, fn) => {
  listeners[event].push(fn);
  return () => {
    const i = listeners[event].indexOf(fn);
    if (i >= 0) listeners[event].splice(i, 1);
  };
};
let offline = false;

function setOffline(v) {
  if (offline === v) return;
  offline = v;
  if (!v) staleFrom = null;
  document.body.classList.toggle("offline", v);
  for (const fn of listeners[v ? "offline" : "online"]) fn();
}

// The last answer to each GET, so a page opened while the server is unreachable still shows what it last knew.
const lastGood = new Map(); // path → { data, at }
const LAST_GOOD_MAX = 40;
let staleFrom = null; // while offline: when the oldest answer shown from lastGood was fetched
/** While offline, the time (ISO) of the oldest data a page shows from memory; null when everything is live. */
export const staleSince = () => staleFrom;

export async function api(path, { method = "GET", body, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      signal,
      credentials: "same-origin",
      headers: { "X-Arca-Request": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    setOffline(true);
    if (method === "GET" && lastGood.has(path)) {
      const { data, at } = lastGood.get(path);
      if (!staleFrom || at < staleFrom) staleFrom = at;
      return structuredClone(data);
    }
    throw new ApiError(0, t("Lost connection to the server"));
  }
  setOffline(false);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/session") for (const fn of listeners.unauthorized) fn(data.reason);
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`, data);
  if (method === "GET") {
    lastGood.delete(path);
    lastGood.set(path, { data, at: new Date().toISOString() });
    if (lastGood.size > LAST_GOOD_MAX) lastGood.delete(lastGood.keys().next().value);
  }
  return data;
}

/**
 * A POST whose answer is JSON lines (a command test): each line goes to onLine; returns the last one. An error
 * before the stream starts throws like api().
 */
export async function apiStream(path, { body, signal, onLine }) {
  let res;
  try {
    res = await fetch(path, { method: "POST", signal, credentials: "same-origin", headers: { "X-Arca-Request": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    setOffline(true);
    throw new ApiError(0, t("Lost connection to the server"));
  }
  setOffline(false);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) for (const fn of listeners.unauthorized) fn(data.reason);
    throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`, data);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let last = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      last = JSON.parse(line);
      onLine?.(last);
    }
  }
  return last;
}

export const isOffline = () => offline;

let serverHost = null;
export const setServerHost = (host) => (serverHost = host);
export const offlineWait = () => h`<div class="sk-wait muted small">${icon("loader-circle")}<span>${t("Waiting for {host}…", { host: serverHost ?? location.host })}</span></div>`;

/**
 * A page's load failed. A lost connection shows the offline banner; a server error is a toast; anything else is a
 * bug in the page: it goes to the console and onto the page, instead of leaving a skeleton forever.
 */
export function loadFailed(e, el) {
  if (e?.name === "AbortError") return;
  if (e instanceof ApiError) {
    if (e.status) toastError(e);
    // Nothing loaded yet: say what the page is waiting for under its title.
    else if (el && !el.querySelector(".sk-wait")) el.querySelector(".page-head")?.insertAdjacentHTML("afterend", offlineWait().s);
    return;
  }
  console.error(e);
  const box = h`<div class="notice danger page-error">${icon("triangle-alert")}<div>${t("This page failed: {error}", { error: e?.message ?? String(e) })}</div></div>`.s;
  if (el && !el.querySelector(".page-error")) el.innerHTML = box;
}

// ── toasts ──

function toastsEl() {
  let el = document.querySelector(".toasts");
  if (!el) {
    el = document.createElement("div");
    el.className = "toasts";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  return el;
}

export function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = h`${icon(kind === "ok" ? "check" : kind === "error" ? "triangle-alert" : "info")}<div class="grow">${message}</div>
    <button class="btn ghost icon sm" aria-label="${t("Dismiss")}">${icon("x")}</button>`.s;
  const box = toastsEl();
  while (box.children.length >= 3) box.firstElementChild.remove();
  box.append(el);
  const close = () => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 150);
  };
  el.querySelector("button").onclick = close;
  // Errors stay until dismissed; others go after 6 s unless hovered.
  if (kind !== "error") {
    let t = setTimeout(close, 6000);
    el.onmouseenter = () => clearTimeout(t);
    el.onmouseleave = () => (t = setTimeout(close, 6000));
  }
}

// A lost connection has its own banner, so it is not a toast too.
export const toastError = (e) => (e instanceof ApiError && !e.status ? undefined : toast(e?.message ?? String(e), "error"));

// ── modal ──

/**
 * Show a modal. `body` is h`` content; `actions` — [{label, kind, value}] from left to right.
 * Resolves with the value of the pressed action, or null on Cancel/Escape.
 * An action with `onClick(modalEl, done, button)` does not close the modal by itself: it calls done(value) when it is
 * finished (a save that may fail). `left: true` puts it at the left of the footer (Send test). `cancel` names the
 * button that closes it (Close for a modal that only shows something).
 */
export function modal({ title, body, actions = [{ label: t("OK"), kind: "primary", value: true }], onMount, cancel = t("Cancel"), dirty }) {
  return new Promise((resolve) => {
    const scrim = document.createElement("div");
    scrim.className = "scrim";
    const plainTitle = String(title).replace(/<[^>]*>/g, "");
    scrim.innerHTML = h`<div class="modal" role="dialog" aria-modal="true" aria-label="${plainTitle}">
      <div class="m-head"><div class="m-title">${title}</div><button type="button" class="btn ghost icon m-x" data-v="__cancel" aria-label="${t("Close")}">${icon("x", "m-x-close")}${icon("chevron-left", "m-x-back")}</button></div>
      <div class="m-body">${body}</div>
      <div class="m-foot">
        ${actions.map((a, i) => (a.left ? h`<button class="btn ${a.kind ?? "secondary"} m-left" data-i="${i}">${a.icon ? icon(a.icon) : ""}${a.label}</button>` : ""))}
        <button class="btn secondary" data-v="__cancel">${cancel}</button>
        ${actions.map((a, i) => (a.left ? "" : h`<button class="btn ${a.kind ?? "primary"}" data-i="${i}">${a.icon ? icon(a.icon) : ""}${a.label}</button>`))}
      </div></div>`.s;
    const opener = document.activeElement;
    const done = (v) => {
      document.removeEventListener("keydown", onKey, true);
      scrim.remove();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(v);
    };
    // Closing without saving (Escape, Cancel, ×, a click outside) asks first when the dialog says it has unsaved input.
    let asking = false;
    const dismiss = async () => {
      if (asking) return;
      if (dirty?.()) {
        asking = true;
        const leave = await confirmLeave();
        asking = false;
        if (!leave) return;
      }
      done(null);
    };
    // Escape closes; Tab stays inside the dialog
    const onKey = (e) => {
      if (!scrim.isConnected) return;
      if ([...document.querySelectorAll(".scrim")].at(-1) !== scrim) return; // a dialog on top of this one has the keys
      if (document.querySelector(".dd-panel, .dd-sheet")) return; // an open dropdown takes its own keys first
      if (e.key === "Escape") return (e.stopPropagation(), dismiss());
      if (e.key !== "Tab") return;
      const f = [...scrim.querySelectorAll("button,a[href],input,select,textarea,[tabindex]:not([tabindex='-1'])")].filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const [first, last] = [f[0], f.at(-1)];
      if (e.shiftKey && (document.activeElement === first || !scrim.contains(document.activeElement))) (e.preventDefault(), last.focus());
      else if (!e.shiftKey && (document.activeElement === last || !scrim.contains(document.activeElement))) (e.preventDefault(), first.focus());
    };
    document.addEventListener("keydown", onKey, true);
    scrim.addEventListener("click", (e) => {
      if (e.target === scrim) return dismiss();
      const b = e.target.closest("button[data-i],button[data-v]");
      if (!b) return;
      if (b.dataset.v === "__cancel") return dismiss();
      const a = actions[Number(b.dataset.i)];
      if (a.onClick) a.onClick(scrim.querySelector(".modal"), done, b);
      else done(a.value);
    });
    // for the router: whether leaving the page loses this dialog's input, and closing it without asking
    scrim.isDirty = () => !!dirty?.();
    scrim.forceClose = () => done(null);
    document.body.append(scrim);
    onMount?.(scrim.querySelector(".modal"));
    // first focus: what onMount chose, else the first field, else Cancel (never a danger button)
    if (!scrim.contains(document.activeElement)) {
      const field = [...scrim.querySelectorAll(".m-body input:not([type=hidden]):not([disabled]),.m-body select:not([disabled]),.m-body textarea:not([disabled])")].find((x) => x.offsetParent !== null);
      (field ?? scrim.querySelector(".m-foot [data-v='__cancel']")).focus({ preventScroll: true });
    }
  });
}

// ── menu ──

/** A popup menu under `anchor`: items [{label, icon, danger, meta, disabled, onClick}] or "-" for a divider. */
export function menu(anchor, items) {
  document.querySelector(".menu")?.remove();
  const el = document.createElement("div");
  el.className = "menu";
  el.setAttribute("role", "menu");
  el.innerHTML = items
    .map((it, i) => (it === "-" ? "<hr>" : h`<button role="menuitem" data-i="${i}" class="${it.danger ? "danger" : ""}" ${it.disabled ? raw("disabled") : ""}>${it.icon ? icon(it.icon) : ""}<span class="grow">${it.label}</span>${it.meta ? h`<span class="m-meta">${it.meta}</span>` : ""}${it.disabled && it.disabledTag ? h`<span class="tag">${it.disabledTag}</span>` : ""}</button>`.s))
    .join("");
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  el.style.top = `${Math.min(r.bottom + 4, innerHeight - el.offsetHeight - 8)}px`;
  el.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  anchor.setAttribute("aria-expanded", "true");
  const buttons = [...el.querySelectorAll("button[data-i]:not([disabled])")];
  const attr = anchor.id ? ["id", anchor.id] : [...anchor.attributes].map((a) => [a.name, a.value]).find(([n]) => n.startsWith("data-"));
  const again = attr ? `${attr[0] === "id" ? "#" + CSS.escape(attr[1]) : `[${attr[0]}="${CSS.escape(attr[1])}"]`}` : null;
  const close = (refocus = true) => {
    if (!el.isConnected) return;
    el.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", outside, true);
    document.removeEventListener("keydown", keys, true);
    if (!refocus) return;
    // the page may have been drawn again while the menu was open: focus the new copy of the same button
    const same = anchor.isConnected ? anchor : again && document.querySelector(again);
    same?.focus();
  };
  // a click elsewhere closes the menu; focus stays where that click put it
  const outside = (e) => !el.contains(e.target) && close(e.target === anchor || !e.target.closest("button,a,input,select,textarea,[tabindex]"));
  // the keyboard: arrows, Home and End move, Enter and Space pick (native for buttons), Escape and Tab close
  const keys = (e) => {
    const i = buttons.indexOf(document.activeElement);
    const go = (j) => (e.preventDefault(), buttons[(j + buttons.length) % buttons.length]?.focus());
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), close());
    else if (e.key === "Tab") close(false);
  };
  setTimeout(() => document.addEventListener("mousedown", outside, true));
  document.addEventListener("keydown", keys, true);
  buttons[0]?.focus();
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-i]");
    if (!b) return;
    close();
    items[Number(b.dataset.i)].onClick?.();
  });
}

// ── misc ──

/**
 * Unsaved work on the current page: a page sets leaveGuard.dirty to a function that says whether something entered
 * would be lost; leaving the page (a link, Back, closing the tab) then asks first. The router clears it on each page.
 */
export const leaveGuard = { dirty: null };
/**
 * Where we are in this tab's history: every entry the app makes carries `arcaIdx` in history.state, so leaving with
 * unsaved input can be undone exactly (Back → forward again, a link → back) instead of rewriting an entry.
 */
let histIdx = typeof history.state?.arcaIdx === "number" ? history.state.arcaIdx : 0;
if (typeof history.state?.arcaIdx !== "number") history.replaceState({ ...(history.state ?? {}), arcaIdx: histIdx }, "");
export const historyIndex = () => histIdx;
export function setHistoryIndex(i) {
  histIdx = i;
}
/** A new history entry for the same address (a wizard step), numbered like the others. */
export function historyPush(state) {
  histIdx += 1;
  history.pushState({ ...state, arcaIdx: histIdx }, "", location.href);
}
/** Replace this entry's address or state, keeping its number. */
export function historyReplace(state, url) {
  history.replaceState({ ...(state ?? {}), arcaIdx: histIdx }, "", url);
}

/** Unsaved input on the page or in an open dialog. */
export const unsaved = () => !!leaveGuard.dirty?.() || [...document.querySelectorAll(".scrim")].some((s) => s.isDirty?.());

/** "Leave without saving?": true to leave. */
export function confirmLeave() {
  return modal({
    title: t("Leave without saving?"),
    body: h`<p style="margin:0">${t("What you entered here is not saved yet and will be lost.")}</p>`,
    actions: [{ label: t("Leave"), kind: "danger", value: true }],
    cancel: t("Stay"),
  }).then((v) => v === true);
}

/**
 * Copy to the clipboard. Over plain http:// there is no navigator.clipboard: a hidden field and execCommand do it then
 * (inside an open dialog, so its focus trap keeps working). If that fails too, the text is shown selected with
 * "Press Ctrl+C": a Copy button never stays silent.
 */
export async function copyText(text) {
  const from = document.activeElement;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return toast(t("Copied"), "ok");
    }
  } catch {}
  if (legacyCopy(text, from)) return toast(t("Copied"), "ok");
  return manualCopy(text);
}

function legacyCopy(text, from) {
  const host = from?.closest?.(".modal") ?? [...document.querySelectorAll(".scrim .modal")].at(-1) ?? document.body;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.readOnly = true;
  ta.setAttribute("aria-hidden", "true");
  ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
  host.appendChild(ta);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ok = document.execCommand("copy");
  } catch {}
  ta.remove();
  if (from?.isConnected) from.focus({ preventScroll: true });
  return ok;
}

function manualCopy(text) {
  return modal({
    title: t("Copy"),
    body: h`<p style="margin:0 0 10px">${t("The browser did not let Arca copy. The text is selected: press Ctrl+C (⌘C on a Mac), then close this.")}</p>
      <textarea class="input mono small" id="manual-copy" rows="${Math.min(8, Math.max(2, text.split("\n").length))}" readonly spellcheck="false" style="width:100%">${text}</textarea>`,
    actions: [],
    cancel: t("Close"),
    onMount: (m) => {
      const ta = m.querySelector("#manual-copy");
      ta.focus();
      ta.select();
    },
  });
}

export const can = (session, scope) => session.scopes.includes("admin") || session.scopes.includes(scope);

export const adminTag = () => h`<span class="admin-tag">${icon("shield")}admin</span>`;

// ── schedules and file modes ──

const WEEKLY = [
  (time) => t("Every Sunday at {time}", { time }),
  (time) => t("Every Monday at {time}", { time }),
  (time) => t("Every Tuesday at {time}", { time }),
  (time) => t("Every Wednesday at {time}", { time }),
  (time) => t("Every Thursday at {time}", { time }),
  (time) => t("Every Friday at {time}", { time }),
  (time) => t("Every Saturday at {time}", { time }),
];
const pad2 = (n) => String(n).padStart(2, "0");

/** Cron in words for the common shapes; anything else is shown as is. */
export function cronText(expr) {
  if (!expr) return t("Manual only");
  const alias = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *" }[expr.trim()];
  const [mi, ho, dom, mon, dow] = (alias ?? expr).trim().split(/\s+/);
  const isNum = (x) => /^\d+$/.test(x ?? "");
  if (dom === "*" && mon === "*" && dow === "*") {
    if (isNum(mi) && isNum(ho)) return t("Every day at {time}", { time: `${pad2(ho)}:${pad2(mi)}` });
    if (isNum(mi) && ho === "*") return mi === "0" ? t("Every hour") : t("Every hour at :{m}", { m: pad2(mi) });
    if (isNum(mi) && /^\*\/\d+$/.test(ho)) return tn("Every hour", "Every {n} hours", Number(ho.slice(2)));
    if (/^\*\/\d+$/.test(mi) && ho === "*") return tn("Every minute", "Every {n} minutes", Number(mi.slice(2)));
  }
  if (isNum(mi) && isNum(ho) && dom === "*" && mon === "*" && /^[0-7]$/.test(dow)) return WEEKLY[Number(dow) % 7](`${pad2(ho)}:${pad2(mi)}`);
  if (isNum(mi) && isNum(ho) && isNum(dom) && mon === "*" && dow === "*") return t("Monthly on day {day} at {time}", { day: dom, time: `${pad2(ho)}:${pad2(mi)}` });
  return expr;
}

/** 0o755 and a type → "drwxr-xr-x". */
export function modeString(mode, type) {
  const t = type === "dir" ? "d" : type === "symlink" ? "l" : "-";
  let s = "";
  for (const shift of [6, 3, 0]) {
    const b = (mode >> shift) & 7;
    s += (b & 4 ? "r" : "-") + (b & 2 ? "w" : "-") + (b & 1 ? "x" : "-");
  }
  return t + s;
}

/** "2026-10-29 18:47" in the server's zone. */
export function stamp(ms) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * A filter button: label, value, a list (dropdown.js). options: [value, label, meta?]; the first is "all".
 * o.search: the search placeholder ("Search {n} sources…"); o.note: a line under the list.
 */
export const select = (id, label, options, value, o = {}) => {
  // [value, label, meta?, short?]: short is what the button shows ("All" for "All sources")
  const opt = ([v, l, meta, short]) => h`<option value="${v}" ${meta ? h`data-meta="${meta}"` : ""} ${short ? h`data-short="${short}"` : ""} ${v === value ? raw("selected") : ""}>${l}</option>`;
  // o.group: the options after the first ("All") go under a heading with their count
  const body = o.group && options.length > 1 ? h`${opt(options[0])}<optgroup label="${o.group}" data-count="${o.groupCount ?? options.length - 1}">${options.slice(1).map(opt)}</optgroup>` : h`${options.map(opt)}`;
  return h`<label class="sel"><span class="muted">${label}</span><select id="${id}" ${o.search ? h`data-search="${o.search}"` : ""} ${o.note ? h`data-note="${o.note}"` : ""}>${body}</select>${icon("chevron-down")}</label>`;
};

/** The language picker; the page reloads in the chosen language. Wire it up with bindLang(). */
export const langSelect = (id = "lang", label = t("Language")) => select(id, label, LANGS.map(([v, l]) => [v, l, v]), lang, { note: t("Dates and numbers follow the language") });

/** Options of a token's "Expires" field: Never, in 7/30/90/365 days, each with its date as meta. */
export const expiryOptions = (selected = 0) =>
  h`${[[0, t("Never")], [7, t("In 7 days")], [30, t("In 30 days")], [90, t("In 90 days")], [365, t("In a year")]].map(([d, l]) => h`<option value="${d}" data-meta="${d ? new Date(Date.now() + d * 86400_000).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short", year: "numeric" }) : "—"}" ${d === selected ? raw("selected") : ""}>${l}</option>`)}`;

/** The language as a form field (Settings): the language icon, the code as meta. */
export const langField = (id = "lang") =>
  h`<select class="input" id="${id}" aria-label="${t("Language")}" data-note="${t("Dates and numbers follow the language")}">${LANGS.map(([v, l]) => h`<option value="${v}" data-meta="${v}" data-icon="languages" ${v === lang ? raw("selected") : ""}>${l}</option>`)}</select>`;
export function bindLang(root, id = "lang") {
  const s = root.querySelector(`#${id}`);
  if (s)
    s.onchange = async () => {
      if (!(await setLang(s.value))) s.value = lang; // Stay: the picker shows the language still in use
    };
}

export function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
