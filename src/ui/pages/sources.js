// Sources: every folder Arca backs up, with its schedule and the state of its last backup.
import { exact, api, badge, bytes, can, clock, cronText, h, ht, icon, menu, num, rel, sourcePath, t, tn, toast, toastError, when, zoneNote, stripe, loadFailed } from "../lib.js";
import { listOpenIn } from "../dropdown.js";
import { progressOf } from "./overview.js";

const ORDER = { error: 0, warning: 1, running: 2, queued: 3, interrupted: 4, never: 5, ok: 6 };

export async function page(el, _params, { session, navigate }) {
  let filter = new URLSearchParams(location.hash.split("?")[1] ?? "").get("filter") ?? "all";
  let q = "";
  let data = null;
  let timer = null;
  let stopped = false;

  el.innerHTML = h`
    <div class="page-head">
      <div><h1 class="top-h1">${t("Sources")}</h1><div class="sub" id="sub">&nbsp;</div></div>
      <div class="actions">
        <label class="search">${icon("search")}<input class="input" id="q" type="search" placeholder="${t("Search sources")}" /></label>
        <div class="chip-group" id="chips"></div>
        <a class="btn primary" href="#/sources/new" title="${t("Add a folder to back up")}">${icon("plus")}${t("New source")}</a>
      </div>
    </div>
    <div class="card" id="list"></div>`.s;
  el.querySelector("#q").addEventListener("input", (e) => {
    q = e.target.value.trim().toLowerCase();
    draw();
  });

  async function load() {
    try {
      data = await api("/api/overview");
      if (!stopped && !listOpenIn(el)) draw();
    } catch (e) {
      loadFailed(e, el);
    } finally {
      if (!stopped) timer = setTimeout(load, 5000);
    }
  }

  const isDb = (s) => !!s.command;
  const isSsh = (s) => s.path.startsWith("ssh://") && !isDb(s);
  const isClient = (s) => s.path.startsWith("client://") && !isDb(s);
  const isInbox = (s) => s.path.startsWith("inbox://");
  const isLocal = (s) => !isSsh(s) && !isClient(s) && !isInbox(s) && !isDb(s);
  const DB_LABEL = { postgres: "PostgreSQL", mysql: "MySQL / MariaDB", sqlite: "SQLite", custom: t("Command") };
  const failing = (s) => s.status === "error" || s.status === "warning";
  const running = (s) => s.status === "running" || s.status === "queued";

  function draw() {
    if (!data) return;
    const all = data.sources;
    const inboxes = all.filter(isInbox).length;
    el.querySelector("#sub").textContent = [tn("{n} source", "{n} sources", all.length), tn("{n} repository", "{n} repositories", data.repos.length), ...(inboxes ? [tn("{n} inbox for agents", "{n} inboxes for agents", inboxes)] : []), ...(zoneNote() ? [t("times in {zone}", { zone: zoneNote() })] : [])].join(" · ");
    const counts = { all: all.length, failing: all.filter(failing).length, running: all.filter(running).length, local: all.filter(isLocal).length, ssh: all.filter(isSsh).length, client: all.filter(isClient).length, inbox: inboxes, db: all.filter(isDb).length };
    el.querySelector("#chips").innerHTML = [["all", t("All")], ["failing", t("Failing")], ["running", t("Running")], ["local", t("Local")], ["ssh", "SSH"], ["client", t("Clients")], ...(counts.db ? [["db", t("Database"), "database"]] : []), ...(inboxes ? [["inbox", t("Inbox"), "inbox"]] : [])]
      .map(([k, l, ic]) => h`<button class="chip ${filter === k ? "on" : ""}" data-k="${k}">${ic ? icon(ic) : ""}${l} <span class="count">${counts[k]}</span></button>`.s)
      .join("");
    el.querySelectorAll("#chips [data-k]").forEach((b) => (b.onclick = () => ((filter = b.dataset.k), draw())));

    const shown = all
      .filter((s) => filter === "all" || (filter === "failing" && failing(s)) || (filter === "running" && running(s)) || (filter === "local" && isLocal(s)) || (filter === "ssh" && isSsh(s)) || (filter === "client" && isClient(s)) || (filter === "inbox" && isInbox(s)) || (filter === "db" && isDb(s)))
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.path.toLowerCase().includes(q))
      .sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || a.name.localeCompare(b.name));

    el.querySelector("#list").innerHTML = (shown.length
      ? h`<div class="show-phone">${shown.map((s) => h`<a class="m-row" href="#/sources/${encodeURIComponent(s.name)}"><span class="dot ${s.status}"></span><span class="grow">${s.name}${isInbox(s) ? h` <span class="tag info">${icon("inbox")}${t("Inbox")}</span>` : ""}<div class="mono small muted ellipsis" style="font-weight:400">${isInbox(s) ? inboxLine(s) : s.path}</div>${isInbox(s) ? inboxMsg(s) : ""}</span><span class="mono small muted">${s.lastBackup ? rel(s.lastBackup) : t("never")}</span>${icon("chevron-right")}</a>`)}</div>
        <div class="table-wrap hide-phone"><table class="t">
        <thead><tr><th>${t("Status")} ↓</th><th>${t("Source")}</th><th class="hide-phone">${t("Repository")}</th><th class="hide-phone">${t("Schedule")}</th><th>${t("Last backup")}</th><th class="hide-phone">${t("Next")}</th><th class="right hide-phone">${t("Size")}</th><th class="hide-phone hide-narrow">${t("Last 14 runs")}</th><th></th></tr></thead>
        <tbody>${shown.map(row)}</tbody></table></div>`
      : h`<div class="empty-ok">${icon("info")}${all.length ? t("No source matches.") : ht("No sources yet. {link}.", { link: h`<a href="#/sources/new">${t("Add the first one")}</a>` })}</div>`).s;
    el.querySelectorAll("tr[data-name]").forEach((r) => (r.onclick = (e) => {
      if (!e.target.closest("button,a")) navigate(`sources/${encodeURIComponent(r.dataset.name)}`);
    }));
    el.querySelectorAll("[data-menu]").forEach((b) => (b.onclick = () => (b.dataset.inbox ? inboxMenu(b, b.dataset.menu) : rowMenu(b, b.dataset.menu))));
  }

  function inboxLine(s) {
    const n = s.inbox?.agents ?? 0;
    return s.lastBackup ? tn("{n} agent uploads through MCP", "{n} agents upload through MCP", n) : t("No uploads yet");
  }

  /** The line under an inbox: why it needs attention. */
  function inboxMsg(s) {
    const a = s.inbox?.alert;
    if (a?.kind === "rejected") return h`<div class="row-msg warn">${icon("triangle-alert")}<span class="small ellipsis" title="${`${a.summary} · ${a.agent} · ${exact(a.at)}`}"><b>${t("Last upload rejected:")}</b> ${a.summary} · ${a.agent} · ${rel(a.at)}</span></div>`;
    if (a?.kind === "token-expired") return h`<div class="row-msg warn">${icon("key-round")}<span class="small ellipsis"><b>${t("Upload token expired:")}</b> <span class="mono">${a.token}</span> ${t("expired {when}", { when: rel(a.expired) })} · ${t("agents cannot upload here")}</span></div>`;
    if (s.status === "error" && s.lastRun?.summary) return h`<div class="row-msg err">${icon("triangle-alert")}<span class="mono small ellipsis" title="${s.lastRun.summary}">${s.lastRun.summary}</span></div>`;
    return "";
  }

  function inboxRow(s) {
    return h`<tr class="click ${s.status === "error" ? "err" : ""}" data-name="${s.name}">
      <td style="vertical-align:top;padding-top:14px">${s.status === "never" ? h`<span class="badge never"><span class="dot"></span>${t("No uploads")}</span>` : badge(s.status)}</td>
      <td style="padding-top:10px;padding-bottom:10px"><div class="name">${s.name} <span class="tag info">${icon("inbox")}${t("Inbox")}</span></div><div class="sub">${icon("bot")} ${inboxLine(s)}</div>${inboxMsg(s)}</td>
      <td class="hide-phone nowrap" style="vertical-align:top;padding-top:14px">${icon("database")} ${s.repo}</td>
      <td class="hide-phone nowrap" style="vertical-align:top;padding-top:12px"><div class="muted">${t("No schedule")}</div><div class="sub">${t("on upload")}</div></td>
      <td class="mono nowrap" style="vertical-align:top;padding-top:12px">${s.status === "running" ? h`<div>${t("Uploading")}</div>` : s.lastBackup ? h`<div>${when(s.lastBackup)}</div>${s.inbox?.lastAgent ? h`<div class="sub">${t("by {agent}", { agent: s.inbox.lastAgent })}</div>` : ""}` : h`<div class="muted">${t("never")}</div>`}</td>
      <td class="mono nowrap hide-phone muted" style="vertical-align:top;padding-top:12px">—</td>
      <td class="num hide-phone" style="vertical-align:top;padding-top:14px">${s.size !== null ? bytes(s.size) : "—"}</td>
      <td class="hide-phone hide-narrow" style="vertical-align:top;padding-top:16px">${stripe(s.runs)}</td>
      <td style="vertical-align:top;padding-top:8px;width:44px"><button class="btn ghost icon sm" data-menu="${s.name}" data-inbox="1" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td>
    </tr>`;
  }

  function row(s) {
    if (isInbox(s)) return inboxRow(s);
    const pr = s.progress ? progressOf(s.progress) : null;
    const msgKind = s.status === "error" ? "err" : s.status === "warning" ? "warn" : null;
    return h`<tr class="click ${s.status === "error" ? "err" : ""}" data-name="${s.name}">
      <td style="vertical-align:top;padding-top:14px">${badge(s.status)}</td>
      <td style="padding-top:10px;padding-bottom:10px">
        <div class="name">${s.name}${isDb(s) ? h` <span class="tag">${icon(s.command === "custom" ? "terminal" : "database")}${DB_LABEL[s.command] ?? t("Database")}</span>` : ""}${s.hooks ? h` <span class="tag" title="${t("Runs commands before and after the backup")}">${icon("arrow-left-right")}${t("hooks")}</span>` : ""}</div><div class="sub">${isDb(s) ? s.path.replace(/^command:\/\/local$/, t("this server")).replace(/^ssh:\/\//, "").replace(/^client:\/\/([^/]+)\/?$/, "$1") : sourcePath(s.path)}</div>
        ${msgKind && s.lastRun?.summary ? h`<div class="row-msg ${msgKind}" title="${s.lastRun.summary}">${icon("triangle-alert")}<span class="mono small ellipsis">${s.lastRun.summary}</span></div>` : ""}
        ${s.status === "running" && pr ? h`<div class="inline-bar"><div class="bar ${pr.pct === null ? "indeterminate" : ""}"><span style="width:${pr.pct ?? 0}%"></span></div><b>${pr.pct === null ? "…" : `${pr.pct}%`}</b><span class="muted">${pr.line}${pr.files ? ` · ${pr.files}` : ""}</span></div>` : ""}
      </td>
      <td class="hide-phone nowrap" style="vertical-align:top;padding-top:14px">${icon("database")} ${s.repo}</td>
      <td class="hide-phone nowrap" style="vertical-align:top;padding-top:12px"><div>${cronText(s.schedule)}</div>${s.schedule ? h`<div class="sub mono">${s.schedule}</div>` : ""}</td>
      <td class="mono nowrap" style="vertical-align:top;padding-top:12px">${
        s.status === "running" ? h`<div>${t("Running now")}</div>` : s.lastBackup ? h`<div>${when(s.lastBackup)}</div>` : h`<div class="muted">${t("never")}</div>`}
        ${s.status === "error" ? h`<div class="sub">${t("attempt failed")}</div>` : s.newBytes ? h`<div class="sub">${t("{size} new", { size: bytes(s.newBytes, { plus: true }) })}</div>` : ""}</td>
      <td class="mono nowrap hide-phone" style="vertical-align:top;padding-top:12px">${s.next ? h`<div>${rel(s.next)}</div><div class="sub">${clock(s.next)}</div>` : h`<span class="muted">${t("manual")}</span>`}</td>
      <td class="num hide-phone" style="vertical-align:top;padding-top:14px">${s.size !== null ? bytes(s.size) : "—"}</td>
      <td class="hide-phone hide-narrow" style="vertical-align:top;padding-top:16px">${stripe(s.runs)}</td>
      <td style="vertical-align:top;padding-top:8px;width:44px"><button class="btn ghost icon sm" data-menu="${s.name}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td>
    </tr>`;
  }

  function rowMenu(anchor, name) {
    const items = [];
    if (can(session, "backup")) items.push({ label: t("Back up now"), icon: "play", onClick: () => backupNow(name) });
    items.push({ label: t("Edit"), icon: "pencil", onClick: () => navigate(`sources/${encodeURIComponent(name)}/edit`) });
    items.push({ label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?source=${encodeURIComponent(name)}`) });
    items.push({ label: t("Runs"), icon: "activity", onClick: () => navigate(`runs?source=${encodeURIComponent(name)}`) });
    menu(anchor, items);
  }

  /** An inbox has no "Back up now": agents start its uploads. */
  function inboxMenu(anchor, name) {
    const open = (tab) => navigate(`sources/${encodeURIComponent(name)}${tab ? `?tab=${tab}` : ""}`);
    const items = [{ label: t("Connect an agent"), icon: "plug", onClick: () => open("connect") }, { label: t("Uploads"), icon: "inbox", onClick: () => open() }];
    if (can(session, "admin")) items.push({ label: t("Edit"), icon: "settings", onClick: () => navigate(`sources/${encodeURIComponent(name)}/edit`) }, "-", { label: t("Remove…"), icon: "trash-2", danger: true, onClick: () => navigate(`sources/${encodeURIComponent(name)}/edit?remove=1`) });
    menu(anchor, items);
  }

  async function backupNow(name) {
    try {
      const r = await api(`/api/sources/${encodeURIComponent(name)}/backup`, { method: "POST" });
      toast(ht("Backup of {name} queued · {link}", { name, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
      clearTimeout(timer);
      load();
    } catch (e) {
      toastError(e);
    }
  }

  await load();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export { num };
