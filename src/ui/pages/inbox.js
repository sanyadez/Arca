// An inbox source: files agents upload through MCP. Each upload is a snapshot; this page lists them with
// refused and interrupted attempts, shows how to connect an agent, and the inbox's limits.
import { api, badge, bytes, can, copyText, cronText, h, ht, icon, menu, modal, num, raw, rel, t, tn, toast, toastError, when, clock, zone, expiryOptions, loadFailed, locale } from "../lib.js";
import { listOpenIn } from "../dropdown.js";

const PAGE = 20;

/** Upload status → badge: OK, Rejected, Interrupted, Uploading, Error. */
export function upBadge(s) {
  if (s === "rejected") return h`<span class="badge error"><span class="dot"></span>${t("Rejected")}</span>`;
  if (s === "uploading" || s === "running" || s === "queued") return h`<span class="badge running">${icon("loader-circle", "spin")}${t("Uploading")}</span>`;
  return badge(s);
}

/** What the source keeps, in words: "Uploads of the last 90 days, and always the last 20". */
export function keepText(r) {
  if (!r || !Object.keys(r).length) return t("Every upload, until you forget it");
  const other = ["hourly", "daily", "weekly", "monthly", "yearly"].filter((k) => r[k]);
  if (!other.length) {
    if (r.withinDays && r.last) return t("Uploads of the last {days} days, and always the last {n}", { days: r.withinDays, n: r.last });
    if (r.withinDays) return t("Uploads of the last {days} days", { days: r.withinDays });
    if (r.last) return tn("The last {n} upload", "The last {n} uploads", r.last);
  }
  const names = { last: t("last"), hourly: t("hourly"), daily: t("daily"), weekly: t("weekly"), monthly: t("monthly"), yearly: t("yearly"), withinDays: t("days, all") };
  return Object.entries(r).filter(([, v]) => v).map(([k, v]) => `${v} ${names[k] ?? k}`).join(", ");
}

export function limitsText(l) {
  return t("{size}, {files}", { size: bytes(l.maxBytes), files: tn("{n} file", "{n} files", l.maxFiles, { n: num(l.maxFiles) }) });
}

const typesText = (l) => (l.allowedExt?.length ? l.allowedExt.map((x) => `.${x}`).join(" ") : t("Any"));
const mcpUrl = () => `${location.origin}/mcp`;
const addCmd = (token = "arca_…") => `claude mcp add --transport http arca ${mcpUrl()} --header "Authorization: Bearer ${token}"`;

export async function inboxPage(el, d, { session, navigate, onStop }) {
  const name = d.name;
  let u = null;
  let agent = "";
  let limit = PAGE;
  let open = new Set();
  let tab = new URLSearchParams(location.hash.split("?")[1] ?? "").get("tab") ?? "uploads"; // phone
  let timer = null;
  let stopped = false;
  onStop(() => {
    stopped = true;
    clearTimeout(timer);
  });

  async function load() {
    clearTimeout(timer);
    try {
      const q = new URLSearchParams({ limit: String(limit), ...(agent ? { agent } : {}) });
      [u, d] = await Promise.all([api(`/api/sources/${encodeURIComponent(name)}/uploads?${q}`), api(`/api/sources/${encodeURIComponent(name)}`)]);
      if (!stopped && !listOpenIn(el)) draw();
    } catch (e) {
      loadFailed(e, el);
    } finally {
      const busy = u && (u.uploading.length || u.items.some((x) => x.status === "running" || x.status === "queued"));
      if (!stopped) timer = setTimeout(load, busy ? 3000 : 15000);
    }
  }

  const isAdmin = can(session, "admin");
  const empty = () => !u.items.length && !u.uploading.length && !agent;

  // The control that had the focus (or had it last, before a menu or a refresh took it) gets it back after a redraw
  let lastFocus = null;
  const focusKey = (n) => ["data-toggle", "data-umenu", "data-row", "data-sheet", "id"].map((a) => n?.getAttribute?.(a) && `[${a}="${CSS.escape(n.getAttribute(a))}"]`).find(Boolean) ?? null;
  el.addEventListener("focusin", (e) => (lastFocus = focusKey(e.target) ?? lastFocus));

  function draw() {
    const a = u.alert;
    const had = el.contains(document.activeElement) ? focusKey(document.activeElement) : document.activeElement === document.body ? lastFocus : null;
    el.innerHTML = h`
      <div class="crumbs"><a href="#/sources">${t("Sources")}</a>${icon("chevron-right")}<span class="cur">${name}</span></div>
      <div class="page-head">
        <div><h1 style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">${name} <span class="tag info">${icon("inbox")}${t("Inbox")}</span>${a?.kind === "rejected" ? h`<span class="badge warning"><span class="dot"></span>${t("Last upload rejected")}</span>` : a?.kind === "token-expired" ? h`<span class="badge warning"><span class="dot"></span>${t("Upload token expired")}</span>` : ""}</h1>
          <div class="sub">${u.description || t("Files that agents upload through MCP")} · ${t("repository {repo}", { repo: u.repo })} · ${empty() ? t("no uploads yet") : t("no schedule")}</div></div>
        <div class="actions inbox-acts">
          ${empty() ? "" : h`<button class="btn primary hide-phone" id="new-token" ${isAdmin ? "" : "disabled"}>${icon("key-round")}${t("New upload token")}</button>`}
          <button class="btn secondary icon" id="more" aria-label="${t("More")}">${icon("ellipsis")}</button>
        </div>
      </div>
      ${a?.kind === "rejected" && !empty() ? h`<div class="notice warn" style="margin-bottom:16px">${icon("triangle-alert")}<div class="grow"><b>${t("Last upload rejected:")}</b> ${a.summary} <span class="muted">· ${a.agent} · ${rel(a.at)}</span></div>${isAdmin ? h`<button class="btn ghost sm" id="dismiss">${t("Dismiss")}</button>` : ""}</div>` : ""}
      ${empty() ? emptyView() : full()}`.s;
    bind();
    if (had && !document.querySelector(".menu, .scrim")) el.querySelector(had)?.focus({ preventScroll: true });
  }

  // ── empty inbox: three steps ──

  function emptyView() {
    const a = u.alert;
    const example = JSON.stringify({ source: name, note: t("Notes, {date}", { date: new Date().toLocaleDateString(locale, { timeZone: zone, month: "short", day: "numeric" }) }), session: "my-session", files: [{ path: "notes.md", content: "…" }] }, null, 2);
    return h`<div class="side-grid">
      <div class="card pad stack" style="gap:20px">
        ${a?.kind === "token-expired" ? h`<div class="notice warn">${icon("key-round")}<div>${t("Upload token {token} expired {when}, so agents cannot upload here. Create a new token in step 1.", { token: a.token, when: rel(a.expired) })}</div></div>` : ""}
        <div class="empty-head"><span class="avatar big">${icon("inbox")}</span><div><h3 style="margin:0">${t("No uploads yet")}</h3>
          <div class="muted">${t("An agent puts files here with one MCP call. Nothing runs on a schedule: each upload becomes a snapshot of {repo} right away.", { repo: u.repo })}</div></div></div>
        <ol class="steps">
          <li><b>${t("Create a token that can only upload here")}</b><div class="muted">${t("Scope inbox, limited to {name}. The token is shown once.", { name })}</div>
            <button class="btn primary" id="new-token" ${isAdmin ? "" : "disabled"} style="margin-top:10px">${icon("key-round")}${t("Create upload token")}</button></li>
          <li><b>${t("Add Arca to the agent")}</b><div class="muted">${t("Claude Code; for other agents use the MCP address and the header.")}</div>
            ${oneLine(addCmd())}<div class="muted small">${t("One line: scroll sideways to see all of it. Paste the token from step 1 instead of arca_….")}</div></li>
          <li><b>${t("Ask the agent to save something")}</b>
            <div class="code soft">${t("Save the notes of this session to the {name} inbox in Arca.", { name })}</div>
            <div class="muted small">${t("The upload appears here with the agent, the session and the files.")}</div></li>
        </ol>
      </div>
      <div class="stack" style="gap:16px">
        <div class="card"><div class="card-head"><div>${t("What the agent sends")}<div class="muted small" style="font-weight:400">${t("Tool inbox_put of the Arca MCP server")}</div></div></div>
          <div style="padding:16px 20px 20px"><div class="code" style="padding-right:48px">${example}<button class="btn ghost icon sm copy" data-copy="${example}" aria-label="${t("Copy")}">${icon("copy")}</button></div>
          <p class="muted small" style="margin:12px 0 0">${t("Files over 8 MiB go through inbox_upload_url: the agent gets a one-time address and sends the file with PUT.")}</p></div></div>
        ${keepCard()}
      </div></div>`;
  }

  // ── with uploads ──

  function full() {
    const s = u.stats;
    const metrics = h`<div class="grid metrics" style="margin-bottom:24px">
      <div class="card metric"><span class="label">${t("Uploads, 30 days")}</span><span class="value">${num(s.uploads30)}</span><span class="note">${tn("from {n} agent", "from {n} agents", s.agents30)}${s.rejected30 ? ` · ${tn("{n} rejected", "{n} rejected", s.rejected30)}` : ""}</span></div>
      <div class="card metric"><span class="label">${t("Stored")}</span><span class="value">${bytes(s.stored)}</span><span class="note">${t("{size} uploaded", { size: bytes(s.uploaded) })}${s.stored && s.uploaded / s.stored >= 1.1 ? ` · ${t("dedup {x}×", { x: Math.round((s.uploaded / s.stored) * 10) / 10 })}` : ""}</span></div>
      <div class="card metric"><span class="label">${t("Last upload")}</span><span class="value">${s.last ? rel(s.last.at) : "—"}</span><span class="note">${s.last ? [s.last.agent, s.last.session].filter(Boolean).join(" · ") : t("none yet")}</span></div>
      <div class="card metric"><span class="label">${t("Limit per upload")}</span><span class="value">${bytes(u.limits.maxBytes)}</span><span class="note">${tn("and {n} file", "and {n} files", u.limits.maxFiles, { n: num(u.limits.maxFiles) })}</span></div>
    </div>`;
    return h`<div class="hide-phone">${metrics}</div>
      <div class="show-phone" style="margin-bottom:12px"><div class="seg wide" id="tabs">${[["uploads", t("Uploads")], ["connect", t("Connect")], ["settings", t("Settings")]].map(([k, l]) => h`<button type="button" data-tab="${k}" class="${tab === k ? "on" : ""}">${l}</button>`)}</div></div>
      <div class="side-grid">
        <div class="${tab === "uploads" ? "" : "hide-phone"}">${uploadsCard()}</div>
        <div class="stack" style="gap:16px">
          <div class="${tab === "connect" ? "" : "hide-phone"}">${connectCard()}</div>
          <div class="${tab === "settings" ? "" : "hide-phone"}">${keepCard()}</div>
        </div>
      </div>`;
  }

  function agentFilter() {
    return h`<label class="dd-filter"><span class="muted">${t("Agent")}</span><select id="agent">${[["", t("All")], ...u.agents.map((x) => [x, x])].map(([v, l]) => h`<option value="${v}" ${v === agent ? raw("selected") : ""}>${l}</option>`)}</select>${icon("chevron-down")}</label>`;
  }

  function uploadsCard() {
    const rows = [...u.uploading.map((p) => ({ ...p, status: "uploading", pending: true })), ...u.items];
    const older = u.total - u.items.length;
    return h`<div class="card">
      <div class="card-head"><div>${t("Uploads")}<div class="muted small hide-phone" style="font-weight:400">${t("Each upload is a snapshot of {repo}, newest first", { repo: u.repo })}</div></div>${agentFilter()}<span class="muted small show-phone-inline up-count">${tn("{n} upload", "{n} uploads", u.total)}</span></div>
      ${rows.length
        ? h`<div class="table-wrap hide-phone"><table class="t uploads"><thead><tr><th>${t("Status")}</th><th>${t("Upload")}</th><th>${t("Agent")}</th><th>${t("When")}</th><th class="right">${t("Size")}</th><th></th></tr></thead>
          <tbody>${rows.map(row)}</tbody></table></div>
          <div class="show-phone">${rows.map(phoneRow)}</div>
          ${older > 0 ? h`<button class="btn ghost more-row" id="older">${icon("chevron-down")}${tn("Show {n} older", "Show {n} older", older)}</button>` : ""}`
        : h`<div class="empty-ok">${icon("info")}${t("No uploads from this agent.")}</div>`}
    </div>`;
  }

  const title = (x) => x.note || (x.status === "rejected" ? x.summary : x.status === "interrupted" ? t("Upload") : x.list?.[0]?.path ?? t("Upload"));
  function meta(x) {
    if (x.pending) return t("{files} · {done} of {total} received", { files: tn("{n} file", "{n} files", x.files), done: x.filesDone, total: x.files });
    if (x.status === "interrupted") return x.summary;
    const first = x.list?.[0]?.path;
    return [x.files !== null ? tn("{n} file", "{n} files", x.files) : null, x.status === "rejected" ? first : x.newBytes !== null && x.files > 1 ? null : first, x.status === "ok" && x.files > 1 && x.newBytes !== null ? t("{size} new", { size: bytes(x.newBytes) }) : null]
      .filter(Boolean)
      .join(" · ");
  }
  const unchanged = (x) => (x.status === "ok" || x.status === "warning") && x.newBytes === 0;
  const agentCell = (x) => h`<div class="nowrap">${icon("bot")} ${x.agent}</div><div class="sub">${x.session ? t("session {name}", { name: x.session }) : t("no session name")}</div>`;
  const size = (x) => (x.pending ? bytes(x.received) : x.status === "rejected" || x.status === "interrupted" ? "—" : bytes(x.bytes));

  function row(x) {
    const id = x.pending ? `p${x.id}` : String(x.runId);
    const isOpen = open.has(id);
    const cls = x.status === "rejected" || x.status === "error" ? "ln danger" : "";
    const pct = x.pending && x.total ? Math.round((x.received / x.total) * 100) : null;
    return h`<tr class="click ${cls} ${isOpen ? "open" : ""}" data-row="${id}" aria-expanded="${isOpen ? "true" : "false"}">
      <td style="vertical-align:top;padding-top:12px">${upBadge(x.status)}</td>
      <td style="padding-top:10px;padding-bottom:10px;min-width:220px"><div class="name">${title(x)}</div>
        <div class="sub">${meta(x)}${unchanged(x) ? h` <span class="tag">${t("unchanged")}</span>` : ""}${x.forgotten ? h` <span class="tag">${t("forgotten")}</span>` : ""}</div>
        ${x.pending ? h`<div class="inline-bar"><div class="bar"><span style="width:${pct ?? 0}%"></span></div><b>${pct ?? 0}%</b><span class="muted">${t("{done} of {total}", { done: bytes(x.received), total: bytes(x.total) })}</span></div>` : ""}
        ${x.status === "rejected" ? h`<div class="row-msg err">${icon("info")}<span class="small"><b>${t("Nothing was stored.")}</b> ${x.note && x.summary ? h`${x.summary}. ` : ""}${x.reason?.hint ?? ""}</span></div>` : ""}
</td>
      <td style="vertical-align:top;padding-top:12px">${agentCell(x)}</td>
      <td class="mono nowrap" style="vertical-align:top;padding-top:12px">${x.pending ? t("now") : when(x.started)}</td>
      <td class="num" style="vertical-align:top;padding-top:12px">${size(x)}</td>
      <td style="vertical-align:top;padding-top:8px;width:84px" class="nowrap">${x.pending ? "" : h`<button class="btn ghost icon sm" data-toggle="${id}" aria-label="${t("Details")}">${icon(isOpen ? "chevron-down" : "chevron-right")}</button><button class="btn ghost icon sm" data-umenu="${x.runId}" aria-label="${t("Actions")}">${icon("ellipsis")}</button>`}</td>
    </tr>${isOpen && detail(x) ? h`<tr class="up-detail-row ${cls}"><td></td><td colspan="5">${detail(x)}</td></tr>` : ""}`;
  }

  function fileRows(x, n) {
    return h`<div class="file-list">${(x.list ?? []).slice(0, n).map((f) => h`<div>${icon("file")}<span class="mono small grow ellipsis">${f.path}</span>${f.state && f.state !== "unchanged" ? h`<span class="tag ${f.state}">${f.state === "new" ? t("new") : t("changed")}</span>` : ""}${f.size !== undefined ? h`<span class="mono small muted">${bytes(f.size)}</span>` : ""}</div>`)}
      ${x.files > n ? h`<a href="#/snapshots/${u.repo}/${x.snapshot}" class="small">${tn("{n} more file", "{n} more files", x.files - n)}</a>` : ""}</div>`;
  }

  function detail(x) {
    if (x.status === "rejected" || x.status === "interrupted" || !x.snapshot) return x.note ? h`<div class="note-box">${icon("message-square")}<span>${x.note}</span></div>` : "";
    return h`<div class="up-detail">
      ${x.note && x.note !== title(x) ? h`<div class="note-box">${icon("message-square")}<span>${x.note}</span></div>` : ""}
      ${fileRows(x, 5)}
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${x.forgotten ? "" : h`<a class="btn secondary sm" href="#/snapshots/${u.repo}/${x.snapshot}">${icon("folder")}${t("Browse")}</a><a class="btn secondary sm" href="#/snapshots/${u.repo}/${x.snapshot}?restore=all">${icon("history")}${t("Restore…")}</a>`}
        <span class="grow"></span><span class="mono small muted">${t("snapshot {id}", { id: x.snapshot.slice(0, 8) })} · ${t("{size} new", { size: bytes(x.newBytes ?? 0, { plus: true }) })}</span></div></div>`;
  }

  function phoneRow(x) {
    const pct = x.pending && x.total ? Math.round((x.received / x.total) * 100) : null;
    return h`<button type="button" class="m-up ${x.status === "rejected" ? "ln-danger" : ""}" data-sheet="${x.pending ? "" : x.runId}">
      <div class="top">${upBadge(x.status)}<span class="muted small">${x.pending ? t("{done} of {total} files", { done: x.filesDone, total: x.files }) : x.status === "interrupted" ? "" : x.files !== null ? tn("{n} file", "{n} files", x.files) : ""}${unchanged(x) ? ` · ${t("unchanged")}` : ""}</span><span class="grow"></span><span class="mono small">${size(x)}</span>${icon("chevron-right")}</div>
      <div class="ttl">${title(x)}</div>
      <div class="muted small">${icon("bot")} ${[x.agent, x.session, x.pending ? t("now") : rel(x.started)].filter(Boolean).join(" · ")}</div>
      ${x.pending ? h`<div class="inline-bar"><div class="bar"><span style="width:${pct ?? 0}%"></span></div><span class="muted">${t("{done} of {total}", { done: bytes(x.received), total: bytes(x.total) })}</span></div>` : ""}
    </button>`;
  }

  function connectCard() {
    const tokens = u.tokens;
    const tokState = (tk) => {
      if (tk.expires && Date.parse(tk.expires) < Date.now()) return h`<span class="small" style="color:var(--danger)">${t("expired {when}", { when: rel(tk.expires) })}</span>`;
      if (tk.expires && Date.parse(tk.expires) - Date.now() < 7 * 86400_000) return h`<span class="small" style="color:var(--warn)">${t("expires {when}", { when: rel(tk.expires) })}</span>`;
      return h`<span class="small muted">${tk.lastUsed ? t("used {when}", { when: rel(tk.lastUsed) }) : t("never used")}</span>`;
    };
    return h`<div class="card"><div class="card-head"><div>${t("Connect an agent")}<div class="muted small" style="font-weight:400">${t("Arca MCP server, tool inbox_put")}</div></div></div>
      <div class="stack" style="padding:16px 20px 20px;gap:12px">
        <p class="muted small" style="margin:0">${t("An agent uploads with one call of inbox_put. Its token decides which inboxes it can write to; it cannot read or delete anything.")}</p>
        <div><b class="small">${t("MCP address")}</b><div class="code one" style="margin-top:6px">${mcpUrl()}<button class="btn ghost icon sm copy" data-copy="${mcpUrl()}" aria-label="${t("Copy")}">${icon("copy")}</button></div></div>
        <div><b class="small">Claude Code</b>${oneLine(addCmd())}<div class="muted small" style="margin-top:6px">${t("One line: scroll sideways to see all of it.")}</div></div>
        <div><b class="small">${t("Tokens that can upload here")}</b>
          ${tokens.length ? h`<div class="tok-list">${tokens.map((tk) => h`<div>${icon("key-round")}<span class="grow tok-name"><span class="mono small">${tk.name}</span> ${tokState(tk)}</span><button class="btn ghost icon sm" data-tmenu="${tk.name}" aria-label="${t("Actions for {name}", { name: tk.name })}">${icon("ellipsis")}</button></div>`)}</div>` : h`<div class="muted small" style="margin-top:6px">${t("None yet.")}</div>`}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><a href="#/access" class="small">${t("Manage tokens in Access")} →</a><span class="grow"></span><button class="btn primary show-phone-inline tok-new" data-newtoken ${isAdmin ? "" : "disabled"}>${icon("key-round")}${t("New upload token")}</button></div>
      </div></div>`;
  }

  function keepCard() {
    return h`<div class="card"><div class="card-head"><span>${t("Keep and limits")}</span>${isAdmin ? h`<a class="btn ghost sm" href="#/sources/${encodeURIComponent(name)}/edit">${icon("pencil")}${t("Edit")}</a>` : ""}</div>
      <dl class="kv keep-kv">
        <dt>${t("Keep")}</dt><dd>${keepText(u.retention)}</dd>
        <dt>${t("Per upload")}</dt><dd>${limitsText(u.limits)}</dd>
        <dt>${t("File types")}</dt><dd>${typesText(u.limits)}</dd>
        <dt>${t("Prune")}</dt><dd>${u.prune ? t("With {repo}, {when}", { repo: u.repo, when: cronText(u.prune).toLowerCase() }) : t("Off")}</dd>
      </dl></div>`;
  }

  // ── actions ──

  function bind() {
    const $ = (s) => el.querySelector(s);
    el.querySelectorAll("#new-token,[data-newtoken]").forEach((b) => (b.onclick = newToken));
    $("#dismiss")?.addEventListener("click", async () => {
      await api(`/api/sources/${encodeURIComponent(name)}/dismiss`, { method: "POST" }).catch(toastError);
      load();
    });
    $("#more").onclick = (e) =>
      menu(e.currentTarget, [
        ...(isAdmin ? [{ label: t("New upload token"), icon: "key-round", onClick: newToken }, { label: t("Edit"), icon: "pencil", onClick: () => navigate(`sources/${encodeURIComponent(name)}/edit`) }] : []),
        { label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?source=${encodeURIComponent(name)}`) },
        { label: t("Runs of this source"), icon: "activity", onClick: () => navigate(`runs?source=${encodeURIComponent(name)}`) },
      ]);
    el.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    el.querySelectorAll("[data-tmenu]").forEach((b) => (b.onclick = () => menu(b, [
      { label: t("Copy name"), icon: "copy", onClick: () => copyText(b.dataset.tmenu) },
      { label: t("Manage in Access"), icon: "key-round", onClick: () => navigate("access") },
    ])));
    $("#agent")?.addEventListener("change", (e) => ((agent = e.target.value), (limit = PAGE), load()));
    $("#older")?.addEventListener("click", () => ((limit += 50), load()));
    el.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => ((tab = b.dataset.tab), draw())));
    el.querySelectorAll("[data-toggle]").forEach((b) => (b.onclick = () => (open.has(b.dataset.toggle) ? open.delete(b.dataset.toggle) : open.add(b.dataset.toggle), draw())));
    el.querySelectorAll("tr[data-row]").forEach((r) => (r.onclick = (e) => {
      if (e.target.closest("button,a,select")) return;
      const k = r.dataset.row;
      if (k.startsWith("p")) return;
      open.has(k) ? open.delete(k) : open.add(k);
      draw();
    }));
    el.querySelectorAll("[data-umenu]").forEach((b) => (b.onclick = () => upMenu(b, u.items.find((x) => String(x.runId) === b.dataset.umenu))));
    el.querySelectorAll("[data-sheet]").forEach((b) => (b.onclick = () => b.dataset.sheet && sheet(u.items.find((x) => String(x.runId) === b.dataset.sheet))));
  }

  /** `before` runs ahead of each action (closing the phone sheet first). */
  function upMenu(anchor, x, before = () => {}) {
    if (!x) return;
    const has = x.snapshot && !x.forgotten;
    const items = [];
    if (has) {
      items.push({ label: t("Browse files"), icon: "folder-search", onClick: () => navigate(`snapshots/${u.repo}/${x.snapshot}`) });
      if (can(session, "restore")) {
        items.push({ label: t("Restore…"), icon: "history", onClick: () => navigate(`snapshots/${u.repo}/${x.snapshot}?restore=all`) });
        items.push({ label: t("Download .tar.zst"), icon: "download", onClick: () => download(x) });
      }
      items.push({ label: t("Copy snapshot id"), icon: "copy", onClick: () => copyText(x.snapshot) });
    }
    items.push({ label: t("Open run #{id}", { id: x.runId }), icon: "activity", onClick: () => navigate(`runs/${x.runId}`) });
    if (has && isAdmin) items.push("-", { label: t("Forget upload…"), icon: "trash-2", danger: true, onClick: () => forget(x) });
    menu(anchor, items.map((it) => (it === "-" ? it : { ...it, onClick: () => (before(), it.onClick()) })));
  }

  async function download(x) {
    try {
      const r = await api(`/api/repos/${encodeURIComponent(u.repo)}/snapshots/${x.snapshot}/download`, { method: "POST", body: {} });
      location.href = r.url;
    } catch (e) {
      toastError(e);
    }
  }

  async function forget(x) {
    const ok = await modal({
      title: t("Forget this upload?"),
      body: h`<p style="margin:0">${ht("Snapshot {id} with {files} goes away; its data is freed by the next prune of {repo}. The agent is not told.", { id: h`<b class="mono">${x.snapshot.slice(0, 8)}</b>`, files: tn("{n} file", "{n} files", x.files ?? 0), repo: u.repo })}</p>
        <div class="field"><label for="confirm-word">${ht("Type {word} to confirm", { word: h`<b class="mono">forget</b>` })}</label><input class="input mono big" id="confirm-word" autocomplete="off" /></div>`,
      actions: [{ label: t("Forget upload"), kind: "danger", value: true }],
      onMount: (m) => {
        m.classList.add("bs");
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-word").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== "forget"));
      },
    });
    if (!ok) return;
    try {
      await api(`/api/repos/${encodeURIComponent(u.repo)}/forget`, { method: "POST", body: { ids: [x.snapshot] } });
      toast(t("Upload forgotten"), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  /** Phone: an upload in a bottom sheet. */
  async function sheet(x) {
    if (!x) return;
    const ok = x.snapshot && !x.forgotten && x.status !== "rejected";
    await modal({
      title: h`<div class="sheet-head"><div class="grow">${upBadge(x.status)}<div class="ttl">${title(x)}</div></div><button class="btn ghost icon" data-sheet-menu aria-label="${t("Actions")}">${icon("ellipsis")}</button></div>`,
      body: h`<dl class="kv sheet-kv">
          <dt>${t("Agent")}</dt><dd>${x.agent}</dd>
          <dt>${t("Session")}</dt><dd>${x.session ?? t("no session name")}</dd>
          <dt>${t("When")}</dt><dd>${rel(x.started)} · ${clock(x.started)}</dd>
          ${x.bytes !== null && x.status !== "rejected" ? h`<dt>${t("Size")}</dt><dd>${bytes(x.bytes)}${x.newBytes !== null ? ` · ${t("{size} new", { size: bytes(x.newBytes, { plus: true }) })}` : ""}</dd>` : ""}
          ${x.snapshot ? h`<dt>${t("Snapshot")}</dt><dd class="mono">${x.snapshot.slice(0, 8)}</dd>` : ""}
        </dl>
        ${x.status === "rejected" ? h`<div class="notice danger" style="margin-top:12px">${icon("circle-x")}<div><b>${x.summary}</b><div>${t("Nothing was stored.")} ${x.reason?.hint ?? ""}</div></div></div>` : ""}
        ${x.status === "interrupted" ? h`<div class="notice info" style="margin-top:12px">${icon("info")}<div>${x.summary}. ${t("Nothing was stored.")}</div></div>` : ""}
        ${x.note && x.note !== title(x) ? h`<div class="note-box">${icon("message-square")}<span>${x.note}</span></div>` : ""}
        ${ok && x.list?.length ? h`<b style="display:block;margin:16px 0 8px">${tn("{n} file", "{n} files", x.files)}</b>${fileRows(x, 4)}` : ""}`,
      actions: ok ? [{ label: t("Browse"), kind: "secondary", icon: "folder", value: "browse" }, { label: t("Restore…"), kind: "secondary", icon: "history", value: "restore" }] : [],
      cancel: t("Close"),
      onMount: (m) => {
        m.classList.add("bs", "up-sheet");
        m.insertAdjacentHTML("afterbegin", '<div class="grab" aria-hidden="true"></div>');
        m.querySelector(".sheet-head").insertAdjacentHTML("beforeend", h`<button class="btn ghost icon" data-sheet-x aria-label="${t("Close")}">${icon("x")}</button>`.s);
        m.querySelector("[data-sheet-x]").onclick = () => m.querySelector("[data-v='__cancel']")?.click();
        m.querySelector("[data-sheet-menu]").onclick = (e) => upMenu(e.currentTarget, x, () => m.querySelector("[data-v='__cancel']")?.click());
      },
    }).then((v) => {
      if (v === "browse") navigate(`snapshots/${u.repo}/${x.snapshot}`);
      if (v === "restore") navigate(`snapshots/${u.repo}/${x.snapshot}?restore=all`);
    });
  }

  async function newToken() {
    const tk = await uploadToken(name);
    if (tk) load();
  }

  await load();
}

/** A one-line command with a fade at the right edge and Copy inside. */
function oneLine(cmd) {
  return h`<div class="code one fade" style="margin-top:6px"><span class="scroll">${cmd}</span><button class="btn ghost icon sm copy" data-copy="${cmd}" aria-label="${t("Copy")}">${icon("copy")}</button></div>`;
}

/** Create a token that can only upload into this inbox; shows it once with the command filled in. */
export async function uploadToken(inbox) {
  let mEl;
  const v = await modal({
    title: t("New upload token"),
    body: h`<p class="muted" style="margin:0">${t("Scope inbox, limited to {name}: the token can upload here and nothing else.", { name: inbox })}</p>
      <div class="field"><label for="t-name">${t("Name")}</label><input class="input big" id="t-name" placeholder="${t("agent name, e.g. n8n-invoices")}" autocomplete="off" /><span class="hint">${t("Uploads show this name as the agent. Lowercase letters, digits, - and _.")}</span></div>
      <div class="field"><label for="t-exp">${t("Expires")}</label><select class="input" id="t-exp">${expiryOptions(90)}</select></div>`,
    actions: [{ label: t("Create token"), kind: "primary", icon: "plus", value: "go" }],
    onMount: (m) => {
      mEl = m;
      m.classList.add("bs");
      const go = m.querySelector(".m-foot .btn.primary");
      const sync = () => (go.disabled = !m.querySelector("#t-name").value.trim());
      m.addEventListener("input", sync);
      sync();
      m.querySelector("#t-name").focus();
    },
  });
  if (v !== "go") return null;
  let tk;
  try {
    tk = await api("/api/tokens", { method: "POST", body: { name: mEl.querySelector("#t-name").value.trim(), scopes: ["inbox"], inbox: [inbox], expiresDays: Number(mEl.querySelector("#t-exp").value) } });
  } catch (e) {
    toastError(e);
    return null;
  }
  const cmd = addCmd(tk.token);
  await modal({
    title: h`<span style="display:flex;gap:10px;align-items:center"><span class="avatar" style="background:var(--ok-soft);color:var(--ok)">${icon("check")}</span>${t("Token created — copy it now")}</span>`,
    body: h`<div class="field"><label>${t("Token")}</label><div class="code" style="white-space:normal;word-break:break-all;padding-right:130px;font-size:var(--text-sm)">${tk.token}<button class="btn primary sm copy" data-copy="${tk.token}">${icon("copy")}${t("Copy")}</button></div></div>
      <div class="notice warn">${icon("triangle-alert")}<div>${t("You won't see it again. Arca stores only its hash.")}</div></div>
      <div class="field"><label>${t("Add to Claude Code")}</label><span class="hint">${t("This command includes the full token, so keep it private.")}</span>
        <div class="code" style="margin-top:6px;padding-right:130px">${cmd}<button class="btn secondary sm copy" data-copy="${cmd}">${icon("copy")}${t("Copy")}</button></div></div>`,
    actions: [{ label: t("Done"), kind: "secondary", value: true }],
    onMount: (m) => {
      m.querySelector(".m-foot [data-v='__cancel']").remove();
      m.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    },
  });
  return tk;
}
