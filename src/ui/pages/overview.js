// Overview: is everything protected, and what to do if not. First run shows a checklist instead.
import { duration, shortAt, api, badge, bytes, can, clock, h, ht, icon, locale, num, rel, sourcePath, stripe, t, tn, toast, toastError, menu, when, zone, dayKey, zoneTag, zoneNote, loadFailed } from "../lib.js";
import { copyProgress } from "../copies.js";
import { listOpenIn } from "../dropdown.js";

const KIND = { backup: t("Backup"), prune: t("Prune"), check: t("Check"), restore: t("Restore"), forget: t("Forget"), repair: t("Index repair"), upload: t("Upload"), download: t("Download"), "restore-test": t("Restore test"), copy: t("Copy|noun") };
const kindTag = (k) => (KIND[k] ?? k).toLowerCase();

const REFRESH_MS = 5000;

export async function page(el, _params, { session, navigate }) {
  let timer = null;
  let stopped = false;

  async function load() {
    try {
      const o = await api("/api/overview");
      if (stopped) return;
      if (!listOpenIn(el)) draw(o);
    } catch (e) {
      loadFailed(e, el);
    } finally {
      if (!stopped) timer = setTimeout(load, REFRESH_MS);
    }
  }

  function draw(o) {
    // The checklist stays until the first backup has run, so steps 2 and 3 are seen too.
    if (o.repos.length === 0 || (o.sources.every((s) => !s.lastRun && !s.runId) && o.repos.every((r) => !r.stats?.snapshots))) return drawFirstRun(o);
    const m = o.metrics;
    const canBackup = can(session, "backup");
    const pageActions = () => h`<button class="btn secondary" data-all="check" ${canBackup ? "" : "disabled"}>${icon("shield-check")}${t("Check repositories")}</button>
          <button class="btn primary" data-all="backup" ${canBackup && o.sources.length ? "" : "disabled"}>${icon("play")}${t("Back up all now")}</button>`;
    el.innerHTML = h`
      <div class="page-head">
        <div><h1 class="top-h1">${t("Overview")}</h1><div class="sub">${o.server.host} · Arca ${o.server.version.split(" ")[0]} · ${zoneNote() ? t("times in {zone}", { zone: zoneNote() }) : t("all times local")}</div></div>
        <div class="actions hide-phone">${pageActions()}</div>
      </div>
      ${banners(o)}
      <div class="grid metrics">
        ${metric(t("Sources"), num(m.sources.total), [t("{n} OK", { n: m.sources.ok }), m.sources.running && t("{n} running", { n: m.sources.running }), m.sources.issues && tn("{n} issue", "{n} issues", m.sources.issues)])}
        ${metric(t("Protected data"), bytes(m.protected), [t("{size} stored", { size: bytes(m.stored) }), m.dedup && t("dedup {x}×", { x: m.dedup })])}
        ${metric(t("Last 24 h"), tn("{n} run", "{n} runs", m.runs24h.total), [t("{n} ok", { n: m.runs24h.ok }), m.runs24h.warning && t("{n} warning", { n: m.runs24h.warning }), m.runs24h.error && t("{n} error", { n: m.runs24h.error })])}
        ${metric(t("Next run"), m.next ? rel(m.next.at) : "—", [m.next ? m.next.name : t("no schedule")])}
      </div>

      <div class="two-col">
        <div>
          <h2 class="section">${t("Needs attention")}</h2>
          <div class="stack">${o.attention.length ? o.attention.map(attentionItem) : h`<div class="card empty-ok">${icon("check")}${t("Nothing needs attention: every source's last backup went fine.")}</div>`}</div>
        </div>
        <div>
          <h2 class="section">${t("Running now")}</h2>
          <div class="stack">${o.running.length ? o.running.map((r) => runningCard(r, o)) : h`<div class="card empty-ok">${icon("clock")}<span>${m.next ? ht("Nothing is running. Next: {name} {when}", { name: m.next.name, when: when(m.next.at) }) : t("Nothing is running")}</span></div>`}</div>
        </div>
      </div>

      <div class="section-row"><h2 class="section">${t("Sources")}</h2><span class="muted small show-phone">${t("{n} · problems first", { n: o.sources.length })}</span>
        <div class="legend hide-phone">${t("Oldest to newest")}
          ${[["ok", t("OK")], ["warning", t("Warning")], ["error", t("Error")], ["interrupted", t("Interrupted")], ["running", t("Running")]].map(([c, l]) => h`<span><i class="stripe-dot" style="background:var(--${c === "warning" ? "warn" : c === "error" ? "danger" : c === "running" ? "info" : c})"></i>${l}</span>`)}
        </div>
      </div>
      <div class="card hide-phone">${sourcesTable(o.sources)}</div>
      <div class="card show-phone">${phoneSources(o.sources)}</div>
      <div class="actions show-phone ov-acts">${pageActions()}</div>

      <div class="two-col">
        <div><h2 class="section">${t("Repositories")}</h2><div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(280px,1fr))">${o.repos.map(repoCard)}</div></div>
        <div><div class="section-row"><h2 class="section">${t("Upcoming")}${zoneTag()}</h2><span class="muted small">${tn("Next {n} run", "Next {n} runs", o.upcoming.length)}</span></div>
          <div class="card">${o.upcoming.length ? o.upcoming.map(upcomingRow) : h`<div class="empty-ok">${t("No schedules yet.")}</div>`}</div></div>
      </div>`.s;

    el.querySelectorAll(".legend i").forEach((i) => Object.assign(i.style, { width: "8px", height: "8px", borderRadius: "2px", display: "inline-block" }));
    el.querySelectorAll("[data-all=backup]").forEach((b) => (b.onclick = () => runAll("backup", o.sources.map((s) => s.name))));
    el.querySelectorAll("[data-all=check]").forEach((b) => (b.onclick = () => runAll("check", o.repos.map((r) => r.name))));
    el.querySelectorAll("[data-retry]").forEach((b) => (b.onclick = () => runAll("backup", [b.dataset.retry])));
    el.querySelectorAll("[data-cancel]").forEach((b) => (b.onclick = () => cancel(b.dataset.cancel)));
    el.querySelectorAll("[data-menu]").forEach((b) => (b.onclick = (e) => {
      e.stopPropagation();
      const name = b.dataset.menu;
      const page = (q = "") => navigate(`sources/${encodeURIComponent(name)}${q}`);
      const items = b.dataset.inbox
        ? [{ label: t("Uploads"), icon: "inbox", onClick: () => page() }, { label: t("Connect an agent"), icon: "plug", onClick: () => page("?tab=connect") }]
        : [
            ...(can(session, "backup") ? [{ label: t("Back up now"), icon: "play", onClick: () => runAll("backup", [name]) }] : []),
            { label: t("Open"), icon: "folder-sync", onClick: () => page() },
            { label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?source=${encodeURIComponent(name)}`) },
            { label: t("Runs"), icon: "activity", onClick: () => navigate(`runs?source=${encodeURIComponent(name)}`) },
          ];
      menu(b, items);
    }));
    el.querySelectorAll("tr[data-href],[data-href].card").forEach((r) => (r.onclick = (e) => {
      if (!e.target.closest("button,a")) navigate(r.dataset.href);
    }));
  }

  let kitSaved = null;
  function drawFirstRun(o) {
    const repo = o.repos.length > 0, source = o.sources.length > 0, kit = repo && !!kitSaved && o.repos.every((r) => kitSaved[r.name]);
    if (repo && kitSaved === null) {
      kitSaved = {};
      api("/api/recovery").then((k) => { kitSaved = k.state.saved; if (!stopped && !listOpenIn(el)) draw(o); }).catch(() => {});
    }
    const done = [repo, source, kit].filter(Boolean).length;
    const state = (ok, ready) => (ok ? "done" : ready ? "current" : "");
    const later = h`<span class="muted small">${t("After step 1")}</span>`;
    const doneTag = h`<span class="muted small hide-phone">${t("Done")}</span>`;
    el.innerHTML = h`
      <div class="page-head">
        <div><h1>${t("Welcome to Arca")}</h1><div class="sub">${t("Nothing is backed up yet. Three steps to set up backups you can restore.")}</div></div>
        <div class="actions"><span class="mono small muted">${o.server.host} · Arca ${o.server.version.split(" ")[0]}</span></div>
      </div>
      <div class="two-col">
        <div class="card checklist">
          <div class="card-head"><span>${t("Get started")}</span><span class="mono small muted" style="font-weight:400">${t("{done} of {total} done", { done, total: 3 })}</span></div>
          ${step(1, state(repo, true), t("Create a repository"), t("Where encrypted backups live"), repo ? doneTag : h`<a class="btn primary" href="#/repositories?new=1">${icon("plus")}${t("Create repository")}</a>`)}
          ${step(2, state(source, repo), t("Add a source"), t("A folder here or on another machine"), source ? doneTag : repo ? h`<a class="btn primary" href="#/sources/new">${icon("plus")}${t("New source")}</a>` : later)}
          ${step(3, state(kit, repo && source), t("Keep the recovery kit"), ht("{cmd} and the password, away from this server", { cmd: h`<span class="mono">arca-restore</span>` }), kit ? doneTag : repo ? h`<a class="btn ${source ? "primary" : "secondary"}" href="#/recovery">${icon("life-buoy")}${t("Open recovery kit")}</a>` : later)}
          ${source ? h`<div class="first-backup">${icon("play")}<div class="grow small">${o.sources.some((s) => s.next) ? t("The first backup runs on schedule: {when}.", { when: rel(o.sources.filter((s) => s.next).map((s) => s.next).sort()[0]) }) : t("Run the first backup to finish setting up.")}</div>${can(session, "backup") ? h`<button class="btn ${kit ? "primary" : "secondary"} sm" id="first-backup">${t("Back up now")}</button>` : ""}</div>` : ""}
        </div>
        <div class="card pad how">
          <b style="font-weight:600">${t("How Arca works")}</b>
          <div class="item">${icon("archive")}<div><b>${t("Encrypts before upload")}</b><span>${t("AES-256-GCM. Storage only ever holds ciphertext.")}</span></div></div>
          <div class="item">${icon("database")}<div><b>${t("Stores each chunk once")}</b><span>${t("Data repeated across snapshots takes no extra space.")}</span></div></div>
          <div class="item">${icon("life-buoy")}<div><b>${t("Restores without the server")}</b><span>${ht("via {cmd}", { cmd: h`<span class="mono">arca-restore</span>` })}</span></div></div>
        </div>
      </div>
      <p class="muted small" style="margin-top:20px">${ht("Prefer the command line? {init}, then {backup}.", { init: h`<span class="mono">arca init</span>`, backup: h`<span class="mono">arca backup</span>` })}</p>`.s;
    const fb = el.querySelector("#first-backup");
    if (fb) fb.onclick = () => runAll("backup", o.sources.map((s) => s.name));
  }

  async function runAll(kind, names) {
    let ok = 0;
    for (const n of names) {
      try {
        await api(kind === "backup" ? `/api/sources/${encodeURIComponent(n)}/backup` : `/api/repos/${encodeURIComponent(n)}/check`, { method: "POST", body: {} });
        ok++;
      } catch (e) {
        toastError(e);
      }
    }
    if (ok) {
      const msg = kind === "backup"
        ? ok === 1 ? t("Backup queued for {name}", { name: names[0] }) : tn("Backup queued for {n} source", "Backup queued for {n} sources", ok)
        : ok === 1 ? t("Check queued for {name}", { name: names[0] }) : tn("Check queued for {n} repository", "Check queued for {n} repositories", ok);
      toast(msg, "ok");
    }
    clearTimeout(timer);
    load();
  }

  async function cancel(id) {
    try {
      await api(`/api/runs/${id}/cancel`, { method: "POST" });
      toast(t("Run #{id} is being cancelled", { id }), "info");
    } catch (e) {
      toastError(e);
    }
  }

  el.innerHTML = h`<div class="page-head"><div><h1 class="top-h1">${t("Overview")}</h1><div class="sub"><span class="sk" style="width:220px"></span></div></div></div>
    <div class="grid metrics">${[1, 2, 3, 4].map(() => h`<div class="card metric"><span class="sk" style="width:60px"></span><span class="sk big"></span><span class="sk" style="width:120px"></span></div>`)}</div>
    <h2 class="section">${t("Sources")}</h2>
    <div class="card sk-table" aria-busy="true">${[160, 120, 200, 140, 180].map((w) => h`<div class="sk-tr"><span class="sk" style="width:56px"></span><span class="sk" style="width:${w}px"></span><span class="sk grow"></span><span class="sk" style="width:64px"></span></div>`)}</div>`.s;
  await load();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

const ORDER = { error: 0, warning: 1, running: 2, queued: 3, interrupted: 4, never: 5, ok: 6 };

const EVENT = { "run-failed": t("Run failed"), "check-failed": t("Check failed"), "client-offline": t("Client offline"), "repo-full": t("Repository almost full"), "weekly-summary": t("Weekly summary") };

/**
 * Above the metrics, desktop and phone alike: sources whose last backup failed or warned (and who was told), and
 * notification channels that do not deliver. On a phone the whole banner is the link.
 */
function banners(o) {
  const src = o.attention.filter((a) => a.kind === "source");
  const n = o.notifications;
  const bad = n?.failing ?? [];
  const out = [];
  if (src.length) {
    const e = src.filter((a) => a.status === "error").length;
    const w = src.length - e;
    const a = n?.alert;
    const told = !n?.channels
      ? t("No notification channels: nobody is told about this.")
      : a
        ? h`${t("Alert sent to {list} at {time}", { list: a.channels.join(", "), time: shortAt(a.at) })}<span class="hide-phone"> (${EVENT[a.event] ?? a.event}: ${a.subject})</span>`
        : t("No alert about these has been sent yet.");
    out.push(h`<a class="nb ${e ? "danger" : "warn"}" href="#/sources?filter=failing">${icon("circle-alert")}
      <div class="grow"><div class="nb-t">${tn("{n} source failing", "{n} sources failing", src.length)} · ${[e && tn("{n} error", "{n} errors", e), w && tn("{n} warning", "{n} warnings", w)].filter(Boolean).join(", ")}</div>
        <div class="nb-s">${told}${w && n?.channels ? h`<span class="hide-phone"> · ${t("warnings go to the weekly summary")}</span>` : ""}</div></div>
      <span class="btn secondary hide-phone">${icon("filter")}${t("Show failing sources")}</span>${icon("chevron-right", "show-phone")}</a>`);
  }
  if (bad.length)
    out.push(h`<a class="nb warn" href="#/settings/notifications">${icon("bell-off")}
      <div class="grow"><div class="nb-t">${tn("{n} notification channel failing", "{n} notification channels failing", bad.length)}</div>
        <div class="nb-s">${bad.map((c, i) => h`${i ? " · " : ""}${c.name} · ${c.error}<span class="hide-phone"> ${t("since {time}", { time: shortAt(c.since) })}</span>`)}</div></div>
      <span class="btn secondary hide-phone">${icon("bell")}${t("Open notifications")}</span>${icon("chevron-right", "show-phone")}</a>`);
  return out.length ? h`<div class="nb-stack">${out}</div>` : "";
}

function phoneSources(sources) {
  if (!sources.length) return h`<div class="empty-ok">${t("No sources yet.")}</div>`;
  const label = { ok: t("OK"), warning: t("Warning"), error: t("Error"), running: t("Running"), queued: t("Queued"), interrupted: t("Interrupted"), never: t("Never run") };
  return [...sources].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9)).map((s) => {
    const pr = s.status === "running" ? progressOf(s.progress) : null;
    return h`<a class="m-row" href="#/sources/${encodeURIComponent(s.name)}"><span class="dot ${s.status}"></span><span class="grow">${s.name}</span>
      <span class="small">${label[s.status] ?? s.status}</span><span class="mono small muted" style="width:76px;text-align:right">${pr ? (pr.pct === null ? "…" : `${pr.pct}%`) : s.lastBackup ? rel(s.lastBackup) : t("never")}</span>${icon("chevron-right")}</a>`;
  });
}

function metric(label, value, notes) {
  return h`<div class="card metric"><div class="label">${label}</div><div class="value">${value}</div><div class="note">${notes.filter(Boolean).join(" · ")}</div></div>`;
}

/** A short cause for a failed backup, from its error text; null when it is not one of the common ones. */
function failReason(s = "") {
  if (/publickey|Permission denied \(|host key|Host key verification/i.test(s)) return t("SSH login refused");
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|timed out|No route to host|Could not resolve|Connection refused|unreachable/i.test(s)) return t("Host unreachable");
  if (/ENOSPC|No space left/i.test(s)) return t("Out of space");
  if (/EACCES|Permission denied/i.test(s)) return t("Permission denied");
  if (/ENOENT|No such file or directory|does not exist/i.test(s)) return t("Folder not found");
  if (/client .*(offline|not connected)|not seen/i.test(s)) return t("Client offline");
  return null;
}

function attentionItem(a) {
  const isRepo = a.kind === "repo";
  const paused = a.prunePaused ? ` · ${t("Prune is paused")}` : "";
  const title = !isRepo
    ? a.what === "token-expired" ? t("Upload token expired")
    : a.what === "upload-rejected" ? t("Last upload rejected")
    : a.what === "upload" ? (a.status === "error" ? t("Last upload failed") : t("Last upload finished with warnings"))
    : a.status === "error" ? failReason(a.summary) ?? t("Last backup failed") : t("Last backup finished with warnings")
    : a.what === "restore-test" ? (a.mismatched ? t("Restore test failed: {n} of {total} files did not match", { n: num(a.mismatched), total: num(a.picked) }) : t("Restore test failed")) + paused
    : a.what === "restore-test-unfinished" ? t("Restore test did not finish")
    : a.what === "prune" ? t("Prune is paused")
    : a.what === "copy" ? t("The copy to another repository failed")
    : t("Check failed");
  // The counts already say it; the summary would repeat them.
  if (a.what === "restore-test" && a.mismatched) a = { ...a, summary: "" };
  return h`<div class="card alert-item ${a.status}">
    <div class="body">
      <div class="title">${a.name} ${badge(a.status)}</div>
      <div class="detail">${title}${a.at ? h` · ${when(a.at)}` : ""}</div>
      ${a.summary ? h`<div class="err" title="${a.summary}">${a.summary}</div>` : ""}
    </div>
    <div class="acts">
      ${!isRepo && a.status === "error" && a.what === "backup" ? h`<button class="btn secondary" data-retry="${a.name}">${icon("rotate-cw")}${t("Retry")}</button>` : ""}
      ${(() => {
        const files = !isRepo && a.status === "warning" && a.what === "backup";
        const href = a.runId ? `#/runs/${a.runId}` : isRepo ? "#/repositories" : `#/sources/${encodeURIComponent(a.name)}`;
        return h`<a class="btn ${a.status === "error" && !isRepo ? "ghost" : "secondary"}" href="${href}">${icon(files ? "folder-search" : "arrow-right")}${files ? t("View files") : t("Open")}</a>`;
      })()}
    </div>
  </div>`;
}

export function progressOf(p) {
  if (!p) return { pct: null, line: "" };
  if (p.stage === "scan") return { pct: null, line: t("Scanning… {n} files so far", { n: num(p.filesTotal) }) };
  if (p.stage === "write" || p.stage === "done") return { pct: 100, line: t("Writing the snapshot") };
  if (p.stage === "restore-test") return { pct: null, line: t("Restoring {source}: {files}, {size} read", { source: p.source, files: tn("{n} file checked", "{n} files checked", p.files, { n: num(p.files) }), size: bytes(p.bytesRead) }) };
  if (p.stage === "copy") return copyProgress(p);
  const pct = p.bytesToRead ? Math.min(100, Math.floor((p.bytesRead / p.bytesToRead) * 100)) : 100;
  return { pct, line: t("{done} of {total}", { done: bytes(p.bytesRead), total: bytes(p.bytesToRead) }), files: t("{done} of {total} files", { done: num(p.filesRead), total: num(p.toRead) }) };
}

/** Time left from the reading rate so far; nothing in the first seconds or while scanning, when it would only guess. */
export function etaOf(r, now = Date.now()) {
  const p = r.progress;
  if (!p || p.stage !== "read" || !p.bytesToRead || !p.bytesRead || !r.started) return "";
  const spent = (now - Date.parse(r.started)) / 1000;
  const share = p.bytesRead / p.bytesToRead;
  if (spent < 15 || share < 0.02 || share >= 1) return "";
  return duration((spent / share) * (1 - share));
}

function runningCard(r, o) {
  const src = r.source && o.sources.find((s) => s.name === r.source);
  const pr = progressOf(r.progress);
  return h`<div class="card running-card" data-href="runs/${r.id}" style="cursor:pointer">
    <div class="row"><b>${r.to ? `${r.repo} → ${r.to}` : (r.source ?? r.repo)}</b>${badge(r.status)}</div>
    ${src ? h`<div>${sourcePath(src.path)}</div>` : h`<div class="muted small">${kindTag(r.kind)} · ${r.repo}</div>`}
    ${r.status === "queued"
      ? h`<div class="muted small">${t("Waits for the previous job on {repo}", { repo: r.to ?? r.repo })}</div>`
      : h`<div class="row"><span class="mono" style="font-size:22px">${pr.pct === null ? "…" : `${pr.pct}%`}</span>${etaOf(r) ? h`<span class="muted small">${t("~{time} left", { time: etaOf(r) })}</span>` : ""}</div>
        <div class="bar ${pr.pct === null ? "indeterminate" : ""}"><span style="width:${pr.pct ?? 0}%"></span></div>
        <div class="row mono small muted"><span>${pr.line}</span><span>${pr.files ?? ""}</span></div>`}
    <div class="row" style="justify-content:flex-end"><button class="btn secondary" data-cancel="${r.id}">${icon("x")}${t("Cancel")}</button></div>
  </div>`;
}

function sourcesTable(sources) {
  if (!sources.length) return h`<div class="empty-ok">${icon("info")}${t("No sources yet.")}<a class="btn primary sm" href="#/sources/new" style="margin-left:auto">${icon("plus")}${t("New source")}</a></div>`;
  return h`<div class="table-wrap"><table class="t">
    <thead><tr><th>${t("Status")}</th><th>${t("Name")}</th><th class="hide-phone">${t("Repository")}</th><th class="hide-phone">${t("Next")}</th><th>${t("Last backup")}</th><th class="right hide-phone">${t("Size")}</th><th class="hide-phone">${t("Last 14 runs")}</th><th></th></tr></thead>
    <tbody>${sources.map((s) => {
      const isErr = s.status === "error";
      return h`<tr class="click ${isErr ? "err" : ""}" data-href="sources/${encodeURIComponent(s.name)}">
        <td>${badge(s.status)}</td>
        <td><div class="name">${s.name}</div><div class="sub">${s.path.startsWith("inbox://") ? h`${icon("bot")} ${s.inbox ? tn("{n} agent uploads through MCP", "{n} agents upload through MCP", s.inbox.agents ?? 0) : t("Inbox for agents")}` : sourcePath(s.path)}</div>${isErr && s.lastRun?.summary ? h`<div class="sub err">${s.lastRun.summary}</div>` : ""}</td>
        <td class="mono hide-phone nowrap">${s.repo}</td>
        <td class="mono hide-phone nowrap">${s.next ? when(s.next) : s.path.startsWith("inbox://") ? h`<span class="muted">${t("on upload")}</span>` : h`<span class="muted">${t("manual")}</span>`}</td>
        <td class="mono nowrap">${s.status === "running" ? t("in progress") : s.lastBackup ? when(s.lastBackup) : h`<span class="muted">${t("never")}</span>`}</td>
        <td class="num hide-phone">${s.size !== null ? bytes(s.size) : "—"}</td>
        <td class="hide-phone">${stripe(s.runs)}</td>
        <td style="width:44px"><button class="btn ghost icon sm" data-menu="${s.name}" data-inbox="${s.path.startsWith("inbox://") ? "1" : ""}" aria-haspopup="menu" aria-label="${t("Actions for {name}", { name: s.name })}">${icon("ellipsis")}</button></td>
      </tr>`;
    })}</tbody></table></div>`;
}

function repoCard(r) {
  const st = r.stats;
  const u = st?.usage;
  const pct = u && u.total ? Math.round((u.used / u.total) * 100) : null;
  const status = r.lastCheck?.status === "error" ? "error" : pct !== null && pct >= 85 ? "warning" : r.lastCheck ? r.lastCheck.status : "ok";
  return h`<div class="card pad" style="display:flex;flex-direction:column;gap:10px">
    <div style="display:flex;justify-content:space-between;align-items:center"><b>${r.name}</b>${badge(status === "running" || status === "queued" ? "ok" : status)}</div>
    <div class="path" style="max-width:100%">${r.url}</div>
    ${u ? h`<div class="row" style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span class="muted">${t("Disk")}</span><span class="mono small">${pct}% · ${t("{done} of {total}", { done: bytes(u.used), total: bytes(u.total) })}</span></div>
      <div class="bar ${pct >= 85 ? "warn" : "neutral"}"><span style="width:${pct}%"></span></div>` : ""}
    <dl class="kv">
      <dt>${t("Stored")}</dt><dd class="mono">${st ? bytes(st.stored) : h`<span class="sk" style="width:60px"></span>`}</dd>
      <dt>${t("Dedup")}</dt><dd class="mono">${st?.dedup ? `${st.dedup}×` : "—"}</dd>
      <dt>${t("Snapshots")}</dt><dd class="mono">${st ? num(st.snapshots) : "—"}</dd>
      <dt>${t("Last check")}</dt><dd class="mono">${r.lastCheck ? h`${when(r.lastCheck.finished)} · ${r.lastCheck.status === "ok" ? t("OK") : r.lastCheck.status}` : h`<span class="muted">${t("never")}</span>`}</dd>
    </dl>
  </div>`;
}

function upcomingRow(u) {
  const d = new Date(u.at);
  const today = dayKey(d) === dayKey(Date.now());
  const day = today ? "" : d.toLocaleDateString(locale, { timeZone: zone, weekday: "short" }) + " ";
  return h`<div class="list-row"><span class="mono small" style="width:84px">${day}${clock(u.at)}</span>
    <span class="grow">${u.name}${u.kind !== "backup" ? h` <span class="tag">${kindTag(u.kind)}</span>` : ""}</span><span class="mono small muted">${rel(u.at)}</span></div>`;
}

function step(n, state, title, sub, action) {
  return h`<div class="step ${state}"><span class="num-c">${state === "done" ? icon("check") : n}</span><div><div class="t1">${title}</div><div class="t2">${sub}</div></div><div>${action}</div></div>`;
}
