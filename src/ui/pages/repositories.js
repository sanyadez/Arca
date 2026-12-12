// Repositories: storage state, check and prune (with a dry-run preview), history, adding a repository.
import { adminTag, api, badFingerprint, badge, bytes, can, copyText, cronText, duration, h, ht, icon, isCaughtUp, menu, modal, num, raw, rel, repoKind, runDuration, shortAt, t, tn, toast, toastError, trigger, when, loadFailed } from "../lib.js";
import { listOpenIn } from "../dropdown.js";
import { checkMode, forgetUnreadable, PROBLEM, reasonText, short, who } from "../integrity.js";
import { copyPhoneRow, copyRow, copySettings, startCopy } from "../copies.js";
import { editConnection, passwordsDialog, unlockDialog } from "../repomaint.js";
import { restoreTestFailed, restoreTestRow, restoreTestSettings, rtUnfinished, startRestoreTest } from "../restoretest.js";

export async function page(el, _params, { session, navigate }) {
  const isAdmin = can(session, "admin");
  let data = null;
  let history = [];
  const keys = {}; // repo name → key list, null while loading, "error"
  let stopped = false;
  let timer = null;
  let focus = new URLSearchParams(location.hash.split("?")[1] ?? "").get("check"); // scroll to this check result once

  async function load() {
    try {
      const [o, runs] = await Promise.all([api("/api/overview"), api("/api/runs?kind=check,prune,restore-test,copy&limit=8")]);
      data = o;
      history = runs.runs;
      if (!stopped && !listOpenIn(el)) draw();
    } catch (e) {
      loadFailed(e, el);
    } finally {
      if (!stopped) timer = setTimeout(load, 10000);
    }
  }

  function draw() {
    const repos = data.repos;
    const attention = repos.filter((r) => repoStatus(r) !== "ok").length;
    el.innerHTML = h`
      <div class="page-head">
        <div><h1 class="top-h1">${t("Repositories")}</h1><div class="sub">${attention
          ? tn("Encrypted storage for {host}: {repos}, {n} needs attention", "Encrypted storage for {host}: {repos}, {n} need attention", attention, { host: data.server.host, repos: tn("{n} repository", "{n} repositories", repos.length) })
          : t("Encrypted storage for {host}: {repos}", { host: data.server.host, repos: tn("{n} repository", "{n} repositories", repos.length) })}</div></div>
        <div class="actions"><button class="btn primary" id="add" ${isAdmin ? "" : "disabled"}>${icon("plus")}${t("Add repository")}</button>${isAdmin ? "" : adminTag()}</div>
      </div>
      ${repos.length ? h`<div class="grid repo-grid">${repos.map((r) => repoCard(r))}${isAdmin ? h`<button type="button" class="card add-card" id="add2">${icon("plus")}<div class="grow" style="text-align:left"><b style="font-weight:500">${t("Add repository")}</b><div class="muted small">${t("Local folder, SFTP, S3 or WebDAV · an off-site copy protects from fire and theft")}</div></div>${icon("chevron-right")}</button>` : ""}</div>${repos.filter((r) => r.integrity && (r.integrity.errors || r.integrity.warnings)).map(checkResult)}` : h`<div class="card pad"><div class="notice info">${icon("info")}<div>${t("No repository yet. A repository is where encrypted backups live: a local disk, an SFTP server, an S3 bucket or a WebDAV server.")}</div></div></div>`}
      <div class="card" style="margin-top:24px">
        <div class="card-head"><div>${t("Maintenance history")}<div class="muted small" style="font-weight:400">${t("Latest checks, prunes, restore tests and copies")}</div></div><a class="btn ghost" href="#/runs?kind=check">${icon("activity")}${t("View all runs")}</a></div>
        ${history.length ? h`<div class="show-phone">${history.map((r) => h`<a class="list-row ph-hist" href="#/runs/${r.id}">${badge(r.status)}<span class="grow">${r.kind === "check" ? t("Check") : r.kind === "prune" ? t("Prune") : r.kind === "copy" ? t("Copy|noun") : t("Restore test")} <span class="mono small muted">${r.repo}</span></span><span class="mono small muted right">${rel(r.started)}<br>${duration(runDuration(r))}</span></a>`)}</div>
          <div class="table-wrap hide-phone"><table class="t"><thead><tr><th>${t("Status")}</th><th>${t("Operation")}</th><th>${t("Repository")}</th><th class="hide-phone">${t("Summary")}</th><th>${t("When · trigger")}</th><th class="right">${t("Duration")}</th></tr></thead>
          <tbody>${history.map((r) => h`<tr class="click" data-run="${r.id}"><td>${badge(r.status)}</td><td class="nowrap">${r.kind === "check" ? h`${t("Check")}${checkModeOf(r.summary) ? h` <span class="muted small">· ${checkModeOf(r.summary)}</span>` : ""}` : r.kind === "prune" ? t("Prune") : r.kind === "copy" ? t("Copy|noun") : t("Restore test")}</td><td class="mono">${r.repo}</td>
            <td class="hide-phone muted wrap-any">${r.summary ?? ""}</td><td class="mono small nowrap">${when(r.started)} · ${r.trigger === "schedule" ? t("schedule") : isCaughtUp(r) ? t("caught up") : /^after:/.test(r.trigger) ? trigger(r.trigger) : r.trigger.split(":")[0]}</td><td class="num">${duration(runDuration(r))}</td></tr>`)}</tbody></table></div>`
          : h`<div class="empty-ok">${icon("info")}${t("No checks or prunes yet.")}</div>`}
      </div>
      <div class="card pad enc-card" style="margin-top:24px">
        <div><h3 style="display:flex;gap:8px;align-items:center">${icon("key-round")}${t("Encryption")}</h3><div class="mono">AES-256-GCM</div>
          <div class="notice warn" style="margin-top:14px">${icon("triangle-alert")}<div>${t("A lost password cannot be recovered. Keep the recovery kit.")}<div style="margin-top:6px"><a href="#/recovery">${t("Open recovery kit")} ${icon("arrow-right")}</a></div></div></div></div>
        <div><b>${t("Passwords by repository")}</b><div style="margin-top:10px">${repos.map((r) => h`<div class="list-row" style="padding:0">${icon("key-round")}<span class="mono small">${r.name}</span><span class="muted small grow" style="min-width:0;overflow-wrap:anywhere">${keysText(r.name)}</span>${isAdmin ? h`<button type="button" class="btn ghost sm" data-keys="${r.name}">${t("Manage")}</button>` : ""}</div>`)}</div></div>
      </div>`.s;

    el.querySelector("#add").onclick = () => addRepo();
    el.querySelectorAll("[data-keys]").forEach((b) => (b.onclick = () => passwordsDialog(data.repos.find((x) => x.name === b.dataset.keys)).then(() => loadKeys(b.dataset.keys))));
    if (isAdmin) for (const r of data.repos) if (!(r.name in keys)) loadKeys(r.name);
    el.querySelector("#add2")?.addEventListener("click", () => addRepo());
    el.querySelectorAll("tr[data-run]").forEach((r) => (r.onclick = () => navigate(`runs/${r.dataset.run}`)));
    el.querySelectorAll("[data-check]").forEach((b) => (b.onclick = () => checkMenu(b, b.dataset.check)));
    el.querySelectorAll("[data-prune]").forEach((b) => (b.onclick = () => pruneDialog(b.dataset.prune)));
    el.querySelectorAll("[data-more]").forEach((b) => (b.onclick = () => repoMenu(b, b.dataset.more)));
    el.querySelectorAll("[data-rt-settings]").forEach((b) => (b.onclick = () => rtSettings(b.dataset.rtSettings)));
    el.querySelectorAll("[data-copy-settings]").forEach((b) => (b.onclick = () => copyDialog(b.dataset.copySettings)));
    el.querySelectorAll("[data-step]").forEach((b) => (b.onclick = () => step(b.dataset.repo, b.dataset.step, b)));
    if (focus) {
      el.querySelector(`[data-cr="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "start" });
      focus = null;
    }
  }

  /** Password key files per repository (admin): fetched once per page, again after the Passwords dialog. */
  async function loadKeys(name) {
    keys[name] = keys[name] ?? null;
    try {
      keys[name] = (await api(`/api/repos/${encodeURIComponent(name)}/keys`)).keys;
    } catch {
      keys[name] = "error";
    }
    if (!stopped && !listOpenIn(el) && !document.querySelector(".scrim")) draw();
  }

  function keysText(name) {
    const k = keys[name];
    if (!Array.isArray(k)) return t("stored in a password file next to the config");
    const named = k.filter((x) => x.label).map((x) => x.label);
    const newest = k.at(-1)?.created;
    return [tn("{n} password", "{n} passwords", k.length), named.length ? named.join(", ") : "", newest ? t("last added {when}", { when: rel(newest) }) : ""].filter(Boolean).join(" · ");
  }

  /** The mode of a finished check, from its summary ("read all data", "read 10% of data", "structure only"). */
  function checkModeOf(summary) {
    const m = /^(read all data|read (\d+)% of data|structure only)/.exec(summary ?? "");
    return !m ? "" : m[1] === "read all data" ? checkMode(1) : m[2] ? checkMode(Number(m[2]) / 100) : checkMode(0);
  }

  function repoStatus(r) {
    const u = r.stats?.usage;
    const pct = u?.total ? (u.used / u.total) * 100 : 0;
    if (r.lastCheck?.status === "error" || r.integrity?.errors) return "error";
    if (pct >= 85 || r.lastCheck?.status === "warning") return "warning";
    return "ok";
  }

  function repoCard(r) {
    const st = r.stats;
    const u = st?.usage;
    const pct = u?.total ? Math.round((u.used / u.total) * 100) : null;
    const status = repoStatus(r);
    const s3 = /^s3(\+https?)?:\/\//.test(r.url);
    const dav = /^webdav(\+http)?:\/\//.test(r.url);
    const conf = data.repoConf?.[r.name];
    const sources = data.sources.filter((s) => s.repo === r.name).length;
    const iv = r.integrity;
    const paused = !!iv?.prunePaused || !!r.prunePause;
    const rtFailed = r.lastRestoreTest?.status === "error" && !rtUnfinished(r.lastRestoreTest);
    const rtStopped = rtUnfinished(r.lastRestoreTest);
    const full = pct >= 85 ? h`<span class="badge warning"><span class="dot"></span>${t("Warning: disk {pct}% full", { pct })}</span>` : "";
    return h`<div class="card pad" style="display:flex;flex-direction:column;gap:14px;${iv?.errors || rtFailed ? "border-color:var(--danger)" : ""}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><div style="display:flex;gap:8px;align-items:center"><b style="font-size:18px">${r.name}</b><span class="tag">${repoKind(r.url)}</span></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${iv?.errors ? h`${full}<span class="badge error"><span class="dot"></span>${problemCounts(iv)}</span>` : rtFailed ? h`${full}<span class="badge error"><span class="dot"></span>${t("Restore test failed")}</span>` : rtStopped && status === "ok" ? h`${full}<span class="badge warning"><span class="dot"></span>${r.lastRestoreTest.incomplete ? t("Restore test not finished") : t("Restore test did not start")}</span>` : full || badge(status)}</div></div>
      <div class="path" style="max-width:100%;margin-top:-8px">${r.url}</div>
      ${s3 ? h`<div class="muted small" style="margin-top:-10px">${[providerOf(r.url)?.name ?? t("S3-compatible"), r.s3?.region, r.s3?.pathStyle ? t("path-style") : t("virtual-hosted")].filter(Boolean).join(" · ")}</div>` : ""}
      ${s3 && st?.protection ? h`<div class="small" style="margin-top:-10px">${protectionLine(st.protection)}</div>` : ""}
      ${dav ? h`<div class="muted small" style="margin-top:-10px">${r.url.startsWith("webdav+http://") ? t("plain http: the login is not encrypted") : r.webdav?.pinned === "fingerprint" ? t("https · certificate pinned by fingerprint") : r.webdav?.pinned === "ca" ? t("https · certificate pinned by its CA") : "https"}</div>` : ""}
      ${s3 && !u ? h`<div><div style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span class="muted">${t("Space")}</span><span class="mono small">${t("no limit set")}<span class="show-phone-inline"> · ${t("quota unknown")}</span></span></div>
        <div class="space-note hide-phone" style="margin-top:8px">${icon("infinity")}<span>${t("Quota unknown: the provider bills per GiB. Set a soft limit in ⋯ to get “Repository almost full” alerts.")}</span></div></div>` : ""}
      ${u ? h`<div><div style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span class="muted">${s3 ? t("Space") : t("Disk usage")}</span><span class="mono small">${s3 ? t("{used} of {total} limit · {pct}%", { used: bytes(u.used), total: bytes(u.total), pct }) : t("{used} of {total} · {pct}%", { used: bytes(u.used), total: bytes(u.total), pct })}</span></div>
        <div class="bar ${pct >= 85 ? "warn" : "neutral"}" style="margin-top:8px"><span style="width:${pct}%"></span></div></div>` : ""}
      <div class="grid" style="grid-template-columns:repeat(3,1fr);gap:14px 16px">
        ${big(t("Stored"), st ? bytes(st.stored) : "—")}${big(t("Logical"), st ? bytes(st.protected) : "—", "hide-phone")}${big(t("Dedup"), st?.dedup ? `${st.dedup}×` : "—")}
        ${big(t("Snapshots"), st ? num(st.snapshots) : "—")}${big(t("Sources"), num(sources), "hide-phone")}${big(t("Packs"), st ? num(st.packs) : "—", "hide-phone")}
      </div>
      <div class="show-phone ph-lastcheck"><span class="muted">${t("Last check")}</span><span style="flex:1"></span>${r.lastCheck ? h`${badge(r.lastCheck.status)}<span class="mono small">${rel(r.lastCheck.finished)}</span>` : h`<span class="muted small">${t("never ran")}</span>`}
        ${paused ? h`<div class="warn-text small" style="flex-basis:100%;display:flex;gap:4px;align-items:center">${icon("pause")}${r.damage ? t("Prune is paused until a clean Read all check") : t("Prune is paused until a clean check")}</div>` : ""}</div>
      ${copyPhoneRow(r)}
      <div class="hide-phone" style="border-top:1px solid var(--border);padding-top:14px;display:flex;flex-direction:column;gap:8px;font-size:var(--text-sm)">
        <div class="rrow">${icon("shield")}<b class="rl">${t("Check")}</b><span class="mono small">${cronText(r.schedules?.check)}</span>${r.schedules?.check ? h`<span class="muted small">· ${checkMode(r.schedules.checkReadData)}</span>` : ""}
          ${r.lastCheck ? h`<span class="muted small">· ${ht("last {when}", { when: when(r.lastCheck.finished) })}</span> ${badge(r.lastCheck.status)}` : h`<span class="muted small">· ${t("never ran")}</span>`}</div>
        <div class="rrow">${icon("scissors")}<b class="rl">${t("Prune")}</b><span class="mono small">${cronText(r.schedules?.prune)}</span>${r.schedules?.nextPrune && !paused ? h`<span class="muted small">· ${t("next {when}", { when: rel(r.schedules.nextPrune) })}</span>` : ""}
          ${paused ? h`<span class="warn-text" style="display:inline-flex;gap:4px;align-items:center" title="${r.prunePause ?? ""}">${icon("pause")}${r.damage ? t("paused until a clean Read all check") : t("paused until a clean check")}</span>` : ""}</div>
        ${restoreTestRow(r, { isAdmin })}
        ${copyRow(r, { isAdmin })}
      </div>
      ${restoreTestFailed(r)}
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn secondary ph-grow" data-check="${r.name}" ${can(session, "backup") ? "" : "disabled"}>${icon("shield-check")}${t("Check now")}${icon("chevron-down")}</button>
        <button class="btn secondary hide-phone ${paused ? "paused" : ""}" data-prune="${r.name}" ${isAdmin && !paused ? "" : "disabled"} title="${paused ? (r.damage ? t("Prune is paused until a clean Read all check") : t("Prune is paused until a clean check")) : ""}">${icon("scissors")}${t("Prune now")}</button>${isAdmin ? "" : adminTag()}
        <span class="hide-phone" style="flex:1"></span><button class="btn secondary icon" data-more="${r.name}" aria-label="${t("More")}">${icon("ellipsis")}</button>
      </div>
    </div>`;
  }

  const problemCounts = (iv) => [iv.errors ? tn("{n} error", "{n} errors", iv.errors) : "", iv.warnings ? tn("{n} warning", "{n} warnings", iv.warnings) : ""].filter(Boolean).join(" · ");

  /** What the last check found, what to do about it in order, and each problem with the snapshots it reaches. */
  function checkResult(r) {
    const iv = { ...r.integrity, problems: [...r.integrity.problems].sort((a, b) => rank(a) - rank(b)) };
    const T = iv.totals;
    const done = iv.steps.filter((s) => s.done).length;
    const join = (a) => a.filter(Boolean).join(" · ");
    const tiles = [
      [t("Snapshots"), num(T.snapshots), join([T.unreadable ? tn("{n} unreadable", "{n} unreadable", T.unreadable) : "", T.damagedSnapshots ? tn("{n} with damaged files", "{n} with damaged files", T.damagedSnapshots) : ""]) || t("all readable")],
      [t("Packs"), num(T.packs), join([T.missingPacks ? tn("{n} missing", "{n} missing", T.missingPacks) : "", T.damagedPacks ? tn("{n} damaged", "{n} damaged", T.damagedPacks) : "", T.extraPacks ? tn("{n} extra", "{n} extra", T.extraPacks) : ""]) || t("all present")],
      [t("Data read"), bytes(T.bytesRead), iv.readData >= 1 ? t("all packs, 100%") : iv.readData ? t("{n} of {total} packs", { n: num(T.packsRead), total: num(T.packs) }) : t("metadata only")],
      [t("Blobs"), num(T.blobs), T.badBlobs ? tn("{n} fails authentication", "{n} fail authentication", T.badBlobs) : iv.readData ? t("read ones verified") : t("not read")],
    ];
    const canDo = { forget: isAdmin, repair: isAdmin, backup: can(session, "backup"), check: can(session, "backup") };
    return h`<div class="card cr" data-cr="${r.name}" style="margin-top:24px">
      <div class="cr-head"><div><b style="font-size:var(--text-md)">${t("Check result · {repo}", { repo: r.name })}</b>
        <div class="muted small">${checkMode(iv.readData)} · ${shortAt(iv.at)} · ${t("run #{id}", { id: iv.runId })}</div></div>
        <div style="display:flex;gap:8px"><a class="btn ghost" href="#/runs/${iv.runId}">${icon("activity")}${t("View run")}</a>
          <button class="btn secondary" data-step="again" data-repo="${r.name}" ${can(session, "backup") ? "" : "disabled"}>${icon("shield")}${t("Check again")}</button></div></div>
      <div class="cr-tiles">${tiles.map(([l, v, sub]) => h`<div><div class="muted small">${l}</div><div class="v">${v}</div><div class="muted small">${sub}</div></div>`)}</div>
      ${iv.steps.length ? h`<div class="cr-steps"><div style="display:flex;justify-content:space-between"><b class="small">${t("What to do, in this order")}</b><span class="muted small">${t("{done} of {n} done", { done, n: iv.steps.length })}</span></div>
        ${iv.steps.map((s, i) => h`<div class="cr-step ${s.done ? "done" : ""}"><span class="n">${s.done ? icon("check") : i + 1}</span><div class="grow">${stepText(s, iv)}</div>
          ${s.done ? h`<span class="when">${icon("check")}${doneText(s)}</span>` : h`<span class="act"><button class="btn secondary sm" data-step="${s.id}" data-repo="${r.name}" ${canDo[s.id] ? "" : "disabled"}>${stepButton(s)}</button>${canDo[s.id] ? "" : adminTag()}</span>`}</div>`)}</div>` : ""}
      ${iv.problems.length ? h`<div class="table-wrap hide-phone"><table class="t problems"><thead><tr><th style="width:22%">${t("Problem")}</th><th style="width:22%">${t("Object")}</th><th>${t("Affected snapshots")}</th><th style="width:26%">${t("Advice")}</th></tr></thead>
        <tbody>${iv.problems.map((p) => h`<tr class="${p.resolved ? "solved" : p.severity === "error" ? "ln danger" : ""}"><td>${problemTitle(p)}<div class="muted small">${problemSub(p)}</div></td>
          <td>${objectText(p)}</td><td>${affected(p, r.name)}</td><td class="small">${advice(p, r.name)}</td></tr>`)}</tbody></table></div>
        <div class="pb-list show-phone"><div style="border-top:1px solid var(--border)"><b class="small muted">${t("Problems")}</b></div>${iv.problems.map((p) => h`<div class="${!p.resolved && p.severity === "error" ? "ln" : ""}">${problemTitle(p)}
          <div class="mono small muted">${objectLine(p)}</div><div class="small">${t("Affects: {what}", { what: affectedLine(p) })}</div><div class="pb-advice">${icon(p.resolved ? "check" : "lightbulb")}<span>${advice(p, r.name)}</span></div></div>`)}</div>` : ""}
    </div>`;
  }

  /** Errors before warnings, in the order of the steps that deal with them. */
  const ORDER = Object.keys(PROBLEM);
  const rank = (p) => (p.severity === "error" ? 0 : 100) + ORDER.indexOf(p.kind);

  function stepText(s, iv) {
    const list = (a) => (a.length > 3 ? `${a.slice(0, 3).join(", ")}…` : a.join(", "));
    if (s.id === "forget") return tn("Forget the unreadable snapshot {ids}.", "Forget the unreadable snapshots {ids}.", s.snapshots.length, { ids: list(s.snapshots.map(short)) });
    if (s.id === "repair") return t("Repair the index: Arca drops entries for the missing and damaged data, so the next backup uploads those files again.");
    if (s.id === "backup") return t("Back up {sources}. Files whose data was lost are read again from the source.", { sources: list(s.sources) });
    const disk = iv.totals.damagedPacks || iv.totals.badBlobs;
    return `${t("Check again with Read all. Prune runs again after a clean check.")}${disk ? ` ${t("Damaged data on disk often means the disk is wearing out: look at its health (SMART).")}` : ""}`;
  }

  const stepButton = (s) =>
    s.id === "forget" ? h`${icon("trash-2")}${t("Forget…")}`
    : s.id === "repair" ? h`${icon("wrench")}${t("Repair index…")}`
    : s.id === "backup" ? h`${icon("play")}${tn("Back up {n} source", "Back up {n} sources", s.sources.length)}`
    : h`${icon("shield")}${t("Check · Read all")}`;

  function doneText(s) {
    const ago = rel(s.done.at);
    if (s.id === "forget") return t("Forgotten {when}", { when: ago });
    if (s.id === "repair") return t("Repaired {when}", { when: ago });
    return t("Backed up {when}", { when: ago });
  }

  function problemTitle(p) {
    const ic = p.resolved ? h`<span class="ok-text">${icon("circle-check")}</span>` : p.severity === "error" ? h`<span class="danger-text">${icon("circle-x")}</span>` : h`<span class="warn-text">${icon("triangle-alert")}</span>`;
    return h`<div class="pb-title">${ic}${PROBLEM[p.kind]?.() ?? p.kind}</div>`;
  }

  function problemSub(p) {
    if (p.resolved) return p.resolved.how === "forgotten" ? t("resolved: forgotten") : t("resolved: backed up again");
    switch (p.kind) {
      case "snapshot-unreadable": return reasonText({ reason: p.reason, size: p.size }).short;
      case "pack-missing": return t("in the index, not in storage");
      case "pack-damaged": case "blob-auth-failed": return t("data damaged on disk");
      case "pack-header-mismatch": return t("the index disagrees with the pack");
      case "blob-not-in-index": return tn("{n} blob used by snapshots", "{n} blobs used by snapshots", p.blobs ?? 0);
      case "tree-unreadable": return t("a folder listing cannot be read");
      case "pack-unreferenced": return t("left by an interrupted backup");
      default: return "";
    }
  }

  const id12 = (x) => (x ?? "").slice(0, 12);
  function objectLine(p) {
    if (p.kind === "snapshot-unreadable") return `snapshots/${short(p.snapshot)}…`;
    if (p.kind === "blob-auth-failed") return t("blob {blob} in pack {pack}", { blob: id12(p.blob), pack: id12(p.pack) });
    if (p.kind === "tree-unreadable") return `tree ${id12(p.tree)}`;
    if (p.kind === "blob-not-in-index") return tn("{n} blob", "{n} blobs", p.blobs ?? 0);
    return [`pack ${id12(p.pack)}`, p.blobs ? tn("{n} blob", "{n} blobs", p.blobs) : "", p.size !== undefined ? bytes(p.size) : ""].filter(Boolean).join(" · ");
  }

  function objectText(p) {
    if (p.kind === "snapshot-unreadable") return h`<div class="mono small">snapshots/${short(p.snapshot)}…</div><div class="muted small">${reasonText({ reason: p.reason, size: p.size }).mono ?? reasonText({ reason: p.reason }).short}</div>`;
    if (p.kind === "blob-auth-failed") return h`<div class="mono small">blob ${id12(p.blob)}</div><div class="muted small">${t("in pack {pack}", { pack: id12(p.pack) })}</div>`;
    if (p.kind === "tree-unreadable") return h`<div class="mono small">tree ${id12(p.tree)}</div>`;
    if (p.kind === "blob-not-in-index") return h`<div class="mono small">${tn("{n} blob", "{n} blobs", p.blobs ?? 0)}</div>`;
    return h`<div class="mono small">pack ${id12(p.pack)}</div><div class="muted small mono">${[`data/${(p.pack ?? "").slice(0, 2)}/${id12(p.pack)}…`, p.blobs ? tn("{n} blob", "{n} blobs", p.blobs) : "", p.size !== undefined ? bytes(p.size) : ""].filter(Boolean).join(" · ")}</div>`;
  }

  function affected(p, repo) {
    if (p.kind === "snapshot-unreadable") return h`<div class="chips"><span class="chip"><span class="mono">${short(p.snapshot)}</span><span class="muted">${t("source unknown")}</span></span></div>`;
    if (!p.affected.length) return h`<span class="muted">${t("None")}</span>`;
    const files = p.affected.reduce((a, x) => a + x.files, 0);
    const more = p.affectedCount - p.affected.length;
    return h`<div class="chips">${p.affected.slice(0, 6).map((a) => h`<a class="chip" href="#/snapshots/${repo}/${a.snapshot}"><span class="mono">${short(a.snapshot)}</span><span>${a.source}</span><span class="muted">${shortAt(a.time)}</span></a>`)}</div>
      <div class="muted small" style="margin-top:6px">${tn("{n} file, e.g. {path}", "{n} files, e.g. {path}", files, { path: p.affected[0].example })}${more + Math.max(0, p.affected.length - 6) > 0 ? ` · ${tn("{n} more snapshot", "{n} more snapshots", more + Math.max(0, p.affected.length - 6))}` : ""}</div>`;
  }

  function affectedLine(p) {
    if (p.kind === "snapshot-unreadable") return `${short(p.snapshot)} (${t("source unknown")})`;
    if (!p.affected.length) return t("none");
    const srcs = [...new Set(p.affected.map((a) => a.source))].join(", ");
    const files = p.affected.reduce((a, x) => a + x.files, 0);
    return `${p.affected.slice(0, 3).map((a) => short(a.snapshot)).join(", ")}${p.affectedCount > 3 ? "…" : ""} (${srcs}) · ${tn("{n} file", "{n} files", files)}`;
  }

  function advice(p, repo) {
    const srcs = [...new Set(p.affected.map((a) => a.source))].join(", ");
    if (p.resolved)
      return p.resolved.how === "forgotten"
        ? t("Done. Forgotten {when} by {who}.", { when: rel(p.resolved.at), who: who(p.resolved.by) })
        : t("Done. Backed up again {when}.", { when: rel(p.resolved.at) });
    switch (p.kind) {
      case "snapshot-unreadable":
        return /does not decrypt/.test(p.reason ?? "") ? t("Check the passwords first: the file may belong to another one. Then forget it.") : t("Forget it. Other snapshots are not affected.");
      case "pack-missing":
        return srcs ? t("Repair the index, then back up {sources}. Other files of these snapshots restore normally.", { sources: srcs }) : t("Repair the index. No snapshot uses this data.");
      case "pack-damaged": case "pack-header-mismatch": case "blob-auth-failed":
        return srcs ? t("Repair the index, then back up {sources}. Damaged data on disk often means the disk is wearing out.", { sources: srcs }) : t("Repair the index. Damaged data on disk often means the disk is wearing out.");
      case "blob-not-in-index": case "tree-unreadable":
        return srcs ? t("Back up {sources}: the next backup uploads the data again.", { sources: srcs }) : t("Back up the affected sources again.");
      case "pack-unreferenced":
        return t("Nothing to do: the next prune of {repo} removes it.", { repo });
      default:
        return "";
    }
  }

  async function step(repo, id, btn) {
    const iv = data.repos.find((r) => r.name === repo)?.integrity;
    const queued = (r, msg) => toast(ht(msg, { name: repo, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
    try {
      if (id === "again" || id === "check") {
        const readData = id === "check" ? 1 : (iv?.readData ?? 0);
        queued(await api(`/api/repos/${encodeURIComponent(repo)}/check`, { method: "POST", body: { readData } }), "Check of {name} queued · {link}");
      } else if (id === "forget") {
        const left = iv.problems.filter((p) => p.kind === "snapshot-unreadable" && !p.resolved);
        for (const p of left) if (!(await forgetUnreadable({ id: p.snapshot, repo, reason: p.reason, size: p.size ?? null, wrongKey: /does not decrypt/.test(p.reason ?? "") }))) break;
      } else if (id === "repair") {
        if (!(await repairDialog(repo))) return;
      } else if (id === "backup") {
        const s = iv.steps.find((x) => x.id === "backup");
        btn.disabled = true;
        for (const n of s.sources) await api(`/api/sources/${encodeURIComponent(n)}/backup`, { method: "POST", body: {} });
        toast(tn("Backup of {n} source queued", "Backups of {n} sources queued", s.sources.length), "ok");
      }
      load();
    } catch (e) {
      toastError(e);
      if (btn) btn.disabled = false;
    }
  }

  /** Repair index with a dry-run preview first. Resolves true when the repair was queued. */
  async function repairDialog(repo) {
    let mEl;
    const p = modal({
      title: t("Repair the index of {name}?", { name: repo }),
      body: h`<p class="muted" style="margin:-6px 0 0">${t("Arca drops index entries for data that is missing or damaged, so the next backup uploads those files again. Snapshots stay; files that lost data stay damaged in old snapshots.")}</p>
        <div class="card" style="background:var(--surface-2);border:0;padding:16px 20px" id="preview"><div style="display:flex;justify-content:space-between"><b>${t("Preview")}</b><span class="muted small">${t("Dry run")}</span></div>
          <div class="empty-ok" style="padding:12px 0 0">${icon("loader-circle", "spin")}${t("Looking for entries to drop…")}</div></div>`,
      actions: [{ label: t("Repair index"), kind: "primary", icon: "wrench", value: true }],
      onMount: (m) => {
        mEl = m;
        m.classList.add("bs");
      },
    });
    api(`/api/repos/${encodeURIComponent(repo)}/repair-index?wait=1`, { method: "POST", body: { dryRun: true } })
      .then((r) => {
        const box = mEl?.querySelector("#preview");
        if (!box) return;
        if (r.status === "error") throw new Error(r.summary ?? r.error ?? "error");
        const d = r.details ?? {};
        box.innerHTML = h`<div style="display:flex;justify-content:space-between"><b>${t("Preview")}</b><span class="muted small">${t("Dry-run result")}</span></div>
          <dl class="kv" style="margin-top:10px"><dt>${t("Index entries to drop")}</dt><dd class="mono">${num(d.dropped ?? 0)}</dd>
          <dt>${t("Missing packs")}</dt><dd class="mono">${num(d.missingPacks?.length ?? 0)}</dd><dt>${t("Damaged blobs")}</dt><dd class="mono">${num(d.damagedBlobs ?? 0)}</dd></dl>`.s;
      })
      .catch((e) => {
        const box = mEl?.querySelector("#preview");
        if (box) box.innerHTML = h`<div class="err-text">${icon("triangle-alert")}<span>${e.message}</span></div>`.s;
      });
    if (!(await p)) return false;
    const r = await api(`/api/repos/${encodeURIComponent(repo)}/repair-index`, { method: "POST", body: { dryRun: false } });
    toast(ht("Index repair of {name} queued · {link}", { name: repo, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
    return true;
  }

  const big = (l, v, cls = "") => h`<div class="${cls}"><div class="muted small">${l}</div><div class="mono big-v">${v}</div></div>`;

  function checkMenu(anchor, name) {
    const st = data.repos.find((r) => r.name === name)?.stats;
    const run = async (readData, msg) => {
      try {
        const r = await api(`/api/repos/${encodeURIComponent(name)}/check`, { method: "POST", body: { readData } });
        toast(msg({ name, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
        load();
      } catch (e) {
        toastError(e);
      }
    };
    menu(anchor, [
      { label: t("Quick — metadata only"), icon: "check", onClick: () => run(0, (p) => ht("Quick check of {name} queued · {link}", p)) },
      { label: st ? t("Read 10% ({size})", { size: bytes(st.stored * 0.1) }) : t("Read 10%"), icon: "shield", onClick: () => run(0.1, (p) => ht("Check of {name} queued · {link}", p)) },
      { label: st ? t("Read all ({size})", { size: bytes(st.stored) }) : t("Read all"), icon: "database", onClick: () => run(1, (p) => ht("Full check of {name} queued · {link}", p)) },
      "-",
      ...restoreTestItems(name),
    ]);
  }

  function restoreTestItems(name) {
    const r = data.repos.find((x) => x.name === name);
    const rt = r.restoreTest ?? {};
    const meta = rt.mode === "full" ? t("whole snapshot") : t("{n} per source", { n: rt.files ?? 200 });
    const tag = isAdmin ? undefined : "admin";
    return [
      { label: t("Test restore now"), icon: "archive-restore", meta, disabled: !isAdmin, disabledTag: tag, onClick: async () => (await startRestoreTest(name), load()) },
      { label: t("Restore test settings…"), icon: "sliders-horizontal", disabled: !isAdmin, disabledTag: tag, onClick: () => rtSettings(name) },
    ];
  }

  async function rtSettings(name) {
    const r = data.repos.find((x) => x.name === name);
    if (!r) return;
    const sources = data.sources.filter((s) => s.repo === name).map((s) => ({ name: s.name }));
    const v = await restoreTestSettings(r, sources, { isAdmin });
    if (v) load();
  }

  async function copyDialog(name) {
    if (await copySettings(data.repos.find((x) => x.name === name), data.sources.filter((s) => s.repo === name), data.repos)) load();
  }

  function repoMenu(anchor, name) {
    const r = data.repos.find((x) => x.name === name);
    const s3 = /^s3(\+https?)?:\/\//.test(r.url);
    const adm = (item) => [isAdmin ? item : { ...item, onClick: undefined, disabled: true, disabledTag: "admin" }];
    const paused = !!r.integrity?.prunePaused || !!r.prunePause;
    menu(anchor, [
      // On a phone the card has room for Check now only: Prune now moves here.
      ...(matchMedia("(max-width: 767px)").matches ? adm({ label: t("Prune now"), icon: "scissors", disabled: paused, onClick: () => pruneDialog(name) }) : []),
      ...adm({ label: t("Test restore now"), icon: "archive-restore", onClick: () => startRestoreTest(name).then((x) => x && navigate(`runs/${x.runId}`)) }),
      { label: t("Restore test settings…"), icon: "sliders-horizontal", disabled: !isAdmin, disabledTag: isAdmin ? undefined : "admin", onClick: () => rtSettings(name) },
      ...(r.copy ? [{ label: t("Copy to {repo} now", { repo: r.copy.to }), icon: "play", disabled: !can(session, "backup"), onClick: () => startCopy(name).then((x) => x && navigate(`runs/${x.runId}`)) }] : []),
      ...adm({ label: t("Copy to another repository…"), icon: "copy", onClick: () => copyDialog(name) }),
      ...(s3 && isAdmin ? [{ label: t("Set soft limit…"), icon: "gauge", onClick: () => softLimitDialog(r) }] : []),
      ...adm({ label: t("Edit connection…"), icon: "pencil", onClick: () => editConnection(r).then((ok) => ok && load()) }),
      ...adm({ label: t("Passwords"), icon: "key-round", onClick: () => passwordsDialog(r) }),
      ...adm({ label: t("Unlock…"), icon: "lock-open", onClick: () => unlockDialog(r) }),
      { label: t("Copy address"), icon: "copy", onClick: () => copyText(r.url) },
      { label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?repo=${encodeURIComponent(name)}`) },
      ...(isAdmin ? ["-", { label: t("Forget this repository…"), icon: "trash-2", danger: true, onClick: () => removeRepo(name) }] : []),
    ]);
  }

  /** A soft limit for storage that cannot tell its size (S3): the card gets a bar and "almost full" alerts work. */
  async function softLimitDialog(r) {
    const GiB = 1024 ** 3;
    let typed = r.softLimit ? String(Math.round(r.softLimit / GiB)) : "";
    const v = await modal({
      title: t("Soft limit for {name}", { name: r.name }),
      body: h`<p class="muted" style="margin:-6px 0 0">${t("The provider does not tell Arca how much space it allows. Set how much this repository may use: the card shows a bar and the “Repository almost full” notification works from it. Nothing is enforced.")}</p>
        <div class="field"><label for="soft-limit">${t("Limit, GiB")}</label><input class="input big mono" id="soft-limit" type="number" min="1" step="1" value="${r.softLimit ? Math.round(r.softLimit / GiB) : ""}" placeholder="1024" /></div>`,
      actions: [
        ...(r.softLimit ? [{ label: t("Remove the limit"), kind: "secondary", left: true, value: "clear" }] : []),
        { label: t("Save"), kind: "primary", value: "save" },
      ],
      onMount: (m) => {
        m.classList.add("bs");
        m.querySelector("#soft-limit").addEventListener("input", (e) => (typed = e.target.value));
        m.querySelector("#soft-limit").focus();
      },
    }).then((x) => (x === "save" ? Number(typed || 0) : x));
    if (v === null || v === undefined) return;
    const softLimit = v === "clear" ? null : Math.round(Number(v) * GiB);
    if (softLimit !== null && !(softLimit > 0)) return toastError(new Error(t("Enter a number of GiB")));
    try {
      await api(`/api/repos/${encodeURIComponent(r.name)}`, { method: "PUT", body: { softLimit } });
      toast(softLimit ? t("Soft limit of {name}: {size}", { name: r.name, size: bytes(softLimit) }) : t("Soft limit of {name} removed", { name: r.name }), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  async function removeRepo(name) {
    const ok = await modal({
      title: t("Forget {name}?", { name }),
      body: h`<p style="margin:0">${ht("The server stops using this repository. {b}, and it can be connected again with its password.", { b: h`<b>${t("The data in the storage is not deleted")}</b>` })}</p>
        <div class="field"><label for="confirm-name">${ht("Type {name} to confirm", { name: h`<b class="mono">${name}</b>` })}</label><input class="input mono" id="confirm-name" autocomplete="off" /></div>`,
      actions: [{ label: t("Forget repository"), kind: "danger", value: true }],
      onMount: (m) => {
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-name").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== name));
      },
    });
    if (!ok) return;
    try {
      await api(`/api/repos/${encodeURIComponent(name)}`, { method: "DELETE" });
      toast(t("{name} removed from the config", { name }), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  async function pruneDialog(name) {
    let mEl;
    const p = modal({
      title: t("Prune {name}?", { name }),
      body: h`<p class="muted" style="margin:-6px 0 0">${t("Removes data no snapshot uses any more. Snapshots stay. Backups to {name} wait while it runs.", { name })}</p>
        <div class="card" style="background:var(--surface-2);border:0;padding:16px 20px" id="preview"><div style="display:flex;justify-content:space-between"><b>${t("Preview")}</b><span class="muted small">${t("Dry run")}</span></div>
          <div class="empty-ok" style="padding:12px 0 0">${icon("loader-circle", "spin")}${t("Counting what can be freed…")}</div></div>
        <div class="field"><label for="confirm-name">${ht("Type {name} to confirm", { name: h`<b class="mono">${name}</b>` })}</label><input class="input mono" id="confirm-name" autocomplete="off" /></div>`,
      actions: [{ label: t("Prune {name}", { name }), kind: "danger", icon: "scissors", value: true }],
      onMount: (m) => {
        mEl = m;
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-name").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== name));
        m.querySelector("#confirm-name").focus();
      },
    });
    api(`/api/repos/${encodeURIComponent(name)}/prune-preview`, { method: "POST" })
      .then((r) => {
        const box = mEl?.querySelector("#preview");
        if (!box) return;
        box.innerHTML = h`<div style="display:flex;justify-content:space-between"><b>${t("Preview")}</b><span class="muted small">${t("Dry-run result")}</span></div>
          <dl class="kv" style="margin-top:10px"><dt>${t("Space to free")}</dt><dd class="mono">${bytes(r.bytesFreed)}</dd>
          <dt>${t("Packs to delete")}</dt><dd class="mono">${num(r.packsDeleted)}</dd><dt>${t("Packs to repack")}</dt><dd class="mono">${num(r.packsRepacked)}</dd>
          <dt>${t("Snapshots affected")}</dt><dd class="mono"><span style="color:var(--ok)">${icon("check")}</span> ${t("0 of {total}", { total: num(r.snapshots) })}</dd></dl>`.s;
      })
      .catch((e) => {
        const box = mEl?.querySelector("#preview");
        if (box) box.innerHTML = h`<div class="err-text">${icon("triangle-alert")}<span>${e.message}</span></div>`.s;
      });
    if (!(await p)) return;
    try {
      const r = await api(`/api/repos/${encodeURIComponent(name)}/prune`, { method: "POST" });
      toast(ht("Prune of {name} queued · {link}", { name, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  await load();
  if (new URLSearchParams(location.hash.split("?")[1] ?? "").get("new") === "1" && isAdmin) addRepo();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };

  async function addRepo() {
    const r = await repoDialog();
    if (r) {
      toast(r.created ? t("Repository {name} created", { name: r.name }) : t("Repository {name} connected", { name: r.name }), "ok");
      load();
    }
  }
}

/** Passphrase from the browser's CSPRNG: 5 groups of 5 base32 characters (125 bits). */
export function passphrase() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(25));
  const s = [...b].map((x) => A[x % 32]).join("");
  return s.match(/.{5}/g).join("-");
}

/** S3 providers: the endpoint template ({region} is filled in), a default region, path-style addressing. */
export const PROVIDERS = [
  { id: "aws", name: "Amazon S3", domain: "amazonaws.com", endpoint: "s3.{region}.amazonaws.com", region: "us-east-1", pathStyle: false },
  { id: "b2", name: "Backblaze B2", domain: "backblazeb2.com", endpoint: "s3.{region}.backblazeb2.com", region: "eu-central-003", pathStyle: false },
  { id: "r2", name: "Cloudflare R2", domain: "r2.cloudflarestorage.com", endpoint: "<account-id>.r2.cloudflarestorage.com", region: "auto", pathStyle: false },
  { id: "hetzner", name: "Hetzner Object Storage", domain: "your-objectstorage.com", endpoint: "{region}.your-objectstorage.com", region: "fsn1", pathStyle: false },
  { id: "wasabi", name: "Wasabi", domain: "wasabisys.com", endpoint: "s3.{region}.wasabisys.com", region: "us-east-1", pathStyle: false },
  { id: "minio", name: "MinIO / self-hosted", domain: "", endpoint: "", region: "us-east-1", pathStyle: true },
  { id: "other", name: "Other S3-compatible", domain: "", endpoint: "", region: "", pathStyle: false },
];

/** Which provider an s3:// address belongs to, by the endpoint domain. */
export function providerOf(url) {
  const host = /^s3(\+https?)?:\/\/([^/]+)/.exec(url)?.[2] ?? "";
  return PROVIDERS.find((p) => p.domain && host.endsWith(p.domain)) ?? null;
}

/** The address shown under the S3 fields: s3://endpoint/bucket/prefix (s3+http:// for plain http). */
function s3Preview(endpoint, bucket, prefix) {
  const http = /^http:\/\//i.test(endpoint);
  const host = endpoint.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const pre = prefix.split("/").filter(Boolean).join("/");
  return `${http ? "s3+http" : "s3"}://${host || "…"}/${bucket || "…"}${pre ? `/${pre}` : ""}`;
}

/** Create or connect a repository: a local folder, SFTP or an S3 bucket. Resolves with the API result or null. */
export async function repoDialog() {
  let mEl;
  let pass = passphrase();
  let typed = false; // closing after typing asks first
  let s3Tested = null; // the S3 settings of the last successful test (JSON), for "Create" to be allowed
  const v = await modal({
    title: t("Add repository"),
    body: h`<div class="muted" style="margin-top:-8px">${t("Where encrypted backups live")}</div>
      <div class="field"><label>${t("Type")}</label><div class="seg wide" id="type"><button type="button" data-t="local" class="on">${icon("folder")}${t("Local folder")}</button><button type="button" data-t="sftp">${icon("server")}SFTP</button><button type="button" data-t="s3">${icon("cloud")}S3</button><button type="button" data-t="webdav">${icon("link")}WebDAV</button></div></div>
      <div class="field"><label>${t("Mode")}</label><div class="seg wide" id="mode"><button type="button" data-m="create" class="on">${t("Create new")}</button><button type="button" data-m="connect">${t("Connect existing")}</button></div></div>
      <div class="f-row name-row"><div class="field" id="name-field"><label for="r-name">${t("Name")}</label><input class="input big" id="r-name" placeholder="nas" autocomplete="off" /></div>
        <div class="field s3-only hidden"><label for="s3-provider">${t("Provider")}</label><select class="input big" id="s3-provider"><option value="">${t("Choose a provider")}</option>${PROVIDERS.map((p) => h`<option value="${p.id}" ${p.domain ? h`data-meta="${p.domain}"` : ""}>${p.id === "other" ? t("Other S3-compatible") : p.name}</option>`)}</select></div></div>
      <div class="field not-s3"><label for="r-url">${t("Address")}</label><input class="input big mono" id="r-url" placeholder="/mnt/backup/arca" autocomplete="off" />
        <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button type="button" class="btn secondary" id="test">${icon("plug")}${t("Test connection")}</button><span id="test-res"></span></div></div>
      <div class="s3-only hidden s3-fields">
        <div class="f-row wide-first"><div class="field"><label for="s3-endpoint">${t("Endpoint")}</label><input class="input big mono" id="s3-endpoint" placeholder="s3.example.com" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label for="s3-region">${t("Region")}</label><input class="input big mono" id="s3-region" placeholder="us-east-1" autocomplete="off" spellcheck="false" /></div></div>
        <div class="f-row keep2"><div class="field"><label for="s3-bucket">${t("Bucket")}</label><input class="input big mono" id="s3-bucket" placeholder="arca-backups" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label for="s3-prefix">${t("Prefix")} <span class="muted small" style="font-weight:400">${t("optional")}</span></label><div class="input-wrap"><input class="input big mono" id="s3-prefix" placeholder="vault" autocomplete="off" spellcheck="false" /><span class="suffix mono muted">/</span></div></div></div>
        <div class="muted small mono" id="s3-addr"></div>
        <div class="f-row"><div class="field"><label for="s3-key">${t("Access key ID")}</label><input class="input big mono" id="s3-key" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label for="s3-secret">${t("Secret access key")}</label><div class="input-wrap"><input class="input big mono" id="s3-secret" type="password" autocomplete="new-password" spellcheck="false" /><button type="button" class="btn ghost icon sm" id="s3-eye" aria-label="${t("Show")}">${icon("eye")}</button></div>
            <div class="err-text hidden small" id="s3-secret-err"></div></div></div>
        <div class="switch-row"><label class="tgl"><input type="checkbox" id="s3-path" /><span></span></label><div><label for="s3-path"><b style="font-weight:500">${t("Path-style addressing")}</b></label>
          <div class="muted small">${t("endpoint/bucket instead of bucket.endpoint. Needed for MinIO and most self-hosted S3; off for AWS, Backblaze, R2 and Wasabi.")}</div></div></div>
        <div class="test-row"><button type="button" class="btn secondary" id="s3-test" disabled>${icon("plug")}${t("Test connection")}</button><span class="muted small" id="s3-test-hint">${t("Writes, reads and deletes one small test object")}</span></div>
        <div id="s3-res"></div>
      </div>
      <div class="dav-only hidden dav-fields">
        <div class="field"><label for="dav-addr">${t("Address")}</label><input class="input big mono" id="dav-addr" placeholder="https://cloud.example.com/remote.php/dav/files/me/arca" autocomplete="off" spellcheck="false" />
          <div class="muted small" style="margin-top:4px">${t("Nextcloud: https://<host>/remote.php/dav/files/<user>/<folder>. The folder above the last one must exist.")}</div></div>
        <div class="notice warn hidden" id="dav-http">${icon("triangle-alert")}<div>${t("Plain http: the login is sent unencrypted and anyone on the network can read it. The backups themselves stay encrypted. Use https if the server has it.")}</div></div>
        <div class="f-row"><div class="field"><label for="dav-user">${t("Login")}</label><input class="input big mono" id="dav-user" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label for="dav-pass">${t("Password")}</label><div class="input-wrap"><input class="input big mono" id="dav-pass" type="password" autocomplete="new-password" spellcheck="false" /><button type="button" class="btn ghost icon sm" id="dav-eye" aria-label="${t("Show")}">${icon("eye")}</button></div>
            <div class="err-text hidden small" id="dav-pass-err"></div></div></div>
        <details class="dav-cert" id="dav-cert"><summary class="small">${t("Server's own certificate (self-signed or a private CA)")}</summary><div class="dav-cert-body">
          <div class="field"><label for="dav-fp">${t("SHA-256 fingerprint")}</label><input class="input big mono" id="dav-fp" placeholder="AB:CD:…" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label for="dav-ca">${t("or the CA certificate (PEM)")}</label><textarea class="input mono small" id="dav-ca" rows="3" placeholder="-----BEGIN CERTIFICATE-----" spellcheck="false"></textarea></div>
          <div class="muted small">${t("Pin one of them. Arca never turns certificate checks off.")}</div></div></details>
        <div class="test-row"><button type="button" class="btn secondary" id="dav-test" disabled>${icon("plug")}${t("Test connection")}</button><span class="muted small" id="dav-test-hint"></span></div>
        <div id="dav-res"></div>
      </div>
      <div class="field" id="pass-new"><label>${t("Password")}</label>
        <div class="card" style="background:var(--surface-2);padding:14px 16px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;justify-content:space-between;align-items:center"><span class="muted small">${t("Generated passphrase")}</span>
            <span style="display:flex;gap:6px"><button type="button" class="btn ghost sm" id="regen">${icon("refresh-cw")}${t("New")}</button><button type="button" class="btn secondary sm" id="copy-pass">${icon("copy")}${t("Copy")}</button></span></div>
          <div class="mono" id="pass" style="font-size:16px;word-break:break-all"></div>
          <span class="small" style="color:var(--ok)">${t("Strong · 125 random bits")}</span></div></div>
      <div class="field hidden" id="pass-old"><label for="r-pass">${t("Password of the existing repository")}</label><input class="input big mono" id="r-pass" type="password" autocomplete="off" /></div>
      <div class="notice warn" id="warn">${icon("triangle-alert")}<div>${t("Arca cannot recover a lost password. Without it the data in this repository cannot be read by anyone.")}</div></div>
      <label class="check" id="saved-row"><input type="checkbox" id="saved" /> ${t("I saved the password somewhere away from this server")}</label>
      <div class="err-text hidden" id="err"></div>`,
    // The request runs with the dialog open: a refusal (a wrong password, a name in use) shows in it, next to its field,
    // and nothing typed is lost.
    actions: [{ label: t("Create repository"), kind: "primary", icon: "plus", onClick: (m, done, btn) => submit(m, done, btn) }],
    dirty: () => typed,
    onMount: (m) => {
      mEl = m;
      m.addEventListener("input", () => (typed = true));
      m.classList.add("tall");
      const $ = (s) => m.querySelector(s);
      const go = $(".m-foot .btn.primary");
      const state = { type: "local", mode: "create", provider: "", region: "" };
      const s3Body = () => ({
        type: "s3",
        endpoint: $("#s3-endpoint").value.trim(),
        region: $("#s3-region").value.trim(),
        bucket: $("#s3-bucket").value.trim(),
        prefix: $("#s3-prefix").value.trim(),
        pathStyle: $("#s3-path").checked,
        accessKeyId: $("#s3-key").value.trim(),
        secretAccessKey: $("#s3-secret").value.trim(),
      });
      m.s3Body = s3Body;
      const davBody = () => ({
        type: "webdav",
        address: $("#dav-addr").value.trim(),
        username: $("#dav-user").value.trim(),
        password: $("#dav-pass").value,
        fingerprint: $("#dav-fp").value.trim(),
        ca: $("#dav-ca").value.trim(),
      });
      m.davBody = davBody;
      const davReady = () => { const b = davBody(); return !!(b.address && b.username && b.password); };
      let davTested = null; // the WebDAV settings of the last successful test (JSON)
      // The settings a shown test result is for: once they change the result no longer says anything, and goes.
      const shownFor = { dav: null, s3: null };
      const changedNote = () => h`<div class="notice warn">${icon("triangle-alert")}<div>${t("Settings changed since the test: test the connection again.")}</div></div>`.s;
      const s3Ready = () => { const b = s3Body(); return !!(b.endpoint && b.bucket && b.accessKeyId && b.secretAccessKey); };
      const sync = () => {
        $("#pass").textContent = pass;
        const create = state.mode === "create";
        const s3 = state.type === "s3";
        m.querySelectorAll(".s3-only").forEach((x) => x.classList.toggle("hidden", !s3));
        const dav = state.type === "webdav";
        m.querySelectorAll(".dav-only").forEach((x) => x.classList.toggle("hidden", !dav));
        m.querySelectorAll(".not-s3").forEach((x) => x.classList.toggle("hidden", s3 || dav));
        const db = davBody();
        if (shownFor.dav !== null && shownFor.dav !== JSON.stringify(db)) ($("#dav-res").innerHTML = changedNote()), (shownFor.dav = null);
        if (shownFor.s3 !== null && shownFor.s3 !== JSON.stringify(s3Body())) ($("#s3-res").innerHTML = changedNote()), (shownFor.s3 = null);
        $("#dav-http").classList.toggle("hidden", !/^(webdav\+)?http:\/\//i.test(db.address));
        $("#dav-test").disabled = !davReady();
        $("#dav-test-hint").textContent = davReady() ? t("Writes, reads and deletes one small test file") : t("Fill in the address, login and password first");
        $("#pass-new").classList.toggle("hidden", !create);
        $("#pass-old").classList.toggle("hidden", create);
        $("#warn").classList.toggle("hidden", !create);
        $("#saved-row").classList.toggle("hidden", !create);
        $("#r-url").placeholder = state.type === "sftp" ? "sftp://user@storage.example/srv/arca" : "/mnt/backup/arca";
        const b = s3Body();
        $("#s3-addr").textContent = `${t("Address")}  ${s3Preview(b.endpoint, b.bucket, b.prefix)}`;
        $("#s3-test").disabled = !s3Ready();
        $("#s3-test-hint").textContent = s3Ready() ? t("Writes, reads and deletes one small test object") : t("Fill in Endpoint, Bucket and the keys first");
        go.innerHTML = h`${icon("plus")}${create ? t("Create repository") : t("Connect repository")}`.s;
        const target = s3 ? s3Ready() && (!create || s3Tested === JSON.stringify(b)) : dav ? davReady() && (!create || davTested === JSON.stringify(db)) : !!$("#r-url").value.trim();
        go.disabled = !$("#r-name").value.trim() || !target || (create ? !$("#saved").checked : $("#r-pass").value.length < 8);
        m.dataset.type = state.type;
        m.dataset.mode = state.mode;
      };
      const applyProvider = () => {
        const p = PROVIDERS.find((x) => x.id === $("#s3-provider").value) ?? { id: "", region: "", endpoint: "", pathStyle: false };
        state.provider = p.id;
        $("#s3-region").value = p.region;
        $("#s3-endpoint").value = p.endpoint.replace("{region}", p.region);
        $("#s3-endpoint").placeholder = p.id === "minio" ? "http://minio.lan:9000" : "s3.example.com";
        $("#s3-path").checked = p.pathStyle;
        state.region = p.region;
      };
      $("#s3-provider").onchange = () => (applyProvider(), sync());
      // Typing a region keeps a templated endpoint in step: s3.<region>.backblazeb2.com
      $("#s3-region").addEventListener("input", (e) => {
        const p = PROVIDERS.find((x) => x.id === state.provider);
        const ep = $("#s3-endpoint");
        if (p?.endpoint.includes("{region}") && ep.value === p.endpoint.replace("{region}", state.region)) ep.value = p.endpoint.replace("{region}", e.target.value.trim());
        state.region = e.target.value.trim();
      });
      $("#s3-eye").onclick = () => {
        const i = $("#s3-secret");
        i.type = i.type === "password" ? "text" : "password";
      };
      m.querySelectorAll("#type [data-t]").forEach((b) => (b.onclick = () => {
        state.type = b.dataset.t;
        m.querySelectorAll("#type button").forEach((x) => x.classList.toggle("on", x === b));
        sync();
      }));
      m.querySelectorAll("#mode [data-m]").forEach((b) => (b.onclick = () => {
        state.mode = b.dataset.m;
        m.querySelectorAll("#mode button").forEach((x) => x.classList.toggle("on", x === b));
        sync();
      }));
      $("#regen").onclick = () => ((pass = passphrase()), sync());
      $("#copy-pass").onclick = () => copyText(pass);
      m.addEventListener("input", sync);
      $("#test").onclick = async () => {
        $("#test-res").innerHTML = h`${icon("loader-circle", "spin")}`.s;
        try {
          const r = await api("/api/repos/test", { method: "POST", body: { url: $("#r-url").value.trim() } });
          $("#test-res").innerHTML = (r.reachable
            ? h`<span class="badge ${r.isRepo || r.empty ? "ok" : "warning"}"><span class="dot"></span>${r.isRepo ? t("Reachable · a repository is here") : r.empty ? t("Reachable · empty folder") : t("Reachable · folder is not empty")}</span>`
            : h`<span class="badge error"><span class="dot"></span>${r.error}</span>`).s;
          if (r.isRepo) $('#mode [data-m="connect"]').click();
        } catch (e) {
          $("#test-res").innerHTML = h`<span class="badge error"><span class="dot"></span>${e.message}</span>`.s;
        }
      };
      $("#s3-test").onclick = async () => {
        const body = s3Body();
        const box = $("#s3-res");
        m.querySelectorAll(".s3-fields .input").forEach((x) => x.classList.remove("error"));
        $("#s3-secret-err").classList.add("hidden");
        box.innerHTML = h`<div class="notice">${icon("loader-circle", "spin")}<div>${t("Testing the connection…")}</div></div>`.s;
        let r;
        try {
          r = await api("/api/repos/test", { method: "POST", body });
        } catch (e) {
          r = { reachable: false, error: e.message };
        }
        s3Tested = null;
        shownFor.s3 = JSON.stringify(body);
        if (r.reachable) {
          const create = state.mode === "create";
          const where = body.prefix ? `${body.prefix.split("/").filter(Boolean).join("/")}/` : t("the bucket root");
          const head = r.isRepo ? t("Connected · found an Arca repository") : r.empty ? t("Connected · bucket is empty under {where}", { where }) : t("Connected · {where} already has files", { where });
          const ok = r.isRepo ? !create : r.empty || !create;
          if (r.empty || r.isRepo) s3Tested = JSON.stringify(body);
          box.innerHTML = h`<div class="notice ${ok ? "ok" : "warn"}">${icon(ok ? "circle-check" : "triangle-alert")}<div><b style="font-weight:500">${head}</b>
            <div class="mono small muted" style="margin-top:4px">PUT ${r.ms.write}ms · GET ${r.ms.read}ms · DELETE ${r.ms.delete}ms${body.region ? ` · ${t("region")} ${body.region}` : ""}</div>
            ${r.protection ? h`<div class="small" style="margin-top:4px">${protectionLine(r.protection)}</div>` : ""}
            ${r.isRepo && create ? h`<div class="small" style="margin-top:4px">${t("Switch to Connect existing and enter its password.")}</div>` : ""}
            ${!r.isRepo && !r.empty ? h`<div class="small" style="margin-top:4px">${t("Prefix already has files: choose another prefix, or Connect existing.")}</div>` : ""}
            ${ok ? h`<div class="small" style="margin-top:4px">${t("Space is billed by the provider; Arca cannot see a quota. Set a soft limit later to get “almost full” alerts.")}</div>` : ""}</div></div>`.s;
          if (r.isRepo && create) $('#mode [data-m="connect"]').click();
        } else {
          const e = r.s3Error ?? {};
          const FIELD = { secretAccessKey: "#s3-secret", accessKeyId: "#s3-key", bucket: "#s3-bucket", region: "#s3-region", endpoint: "#s3-endpoint" };
          if (FIELD[e.field]) $(FIELD[e.field]).classList.add("error");
          if (e.field === "secretAccessKey") {
            $("#s3-secret-err").textContent = t("Does not match the key ID");
            $("#s3-secret-err").classList.remove("hidden");
          }
          const title = e.code ? `${/AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId/.test(e.code) ? t("Access denied") : t("Error")}: ${e.code}${e.http ? ` (HTTP ${e.http})` : ""}` : t("Cannot connect");
          box.innerHTML = h`<div class="notice danger">${icon("circle-x")}<div><b style="font-weight:500">${title}</b>
            <div class="mono small muted" style="margin-top:4px;word-break:break-all">${e.op ? `${{ write: "PUT", read: "GET", delete: "DELETE", list: "LIST" }[e.op] ?? e.op} ` : ""}${r.url ?? ""}</div>
            <div class="small" style="margin-top:4px">${e.hint ? s3Hint(e.field) : r.error}</div></div></div>`.s;
        }
        sync();
      };
      $("#dav-eye").onclick = () => {
        const i = $("#dav-pass");
        i.type = i.type === "password" ? "text" : "password";
      };
      $("#dav-test").onclick = async () => {
        const body = davBody();
        const box = $("#dav-res");
        m.querySelectorAll(".dav-fields .input").forEach((x) => x.classList.remove("error"));
        $("#dav-pass-err").classList.add("hidden");
        if (badFingerprint($("#dav-fp"), $("#dav-cert"), box)) return;
        box.innerHTML = h`<div class="notice">${icon("loader-circle", "spin")}<div>${t("Testing the connection…")}</div></div>`.s;
        let r;
        try {
          r = await api("/api/repos/test", { method: "POST", body });
        } catch (e) {
          r = { reachable: false, error: e.message };
        }
        davTested = null;
        shownFor.dav = JSON.stringify(body);
        box.innerHTML = davResult(r, state.mode === "create").s;
        if (r.reachable) {
          if (r.empty || r.isRepo) davTested = JSON.stringify(body);
          if (r.isRepo && state.mode === "create") $('#mode [data-m="connect"]').click();
        } else {
          const e = r.davError ?? {};
          const FIELD = { password: "#dav-pass", address: "#dav-addr", certificate: "#dav-fp" };
          if (FIELD[e.field]) $(FIELD[e.field]).classList.add("error");
          if (e.field === "password") {
            $("#dav-pass-err").textContent = t("The server refused this login");
            $("#dav-pass-err").classList.remove("hidden");
          }
          if (e.field === "certificate") $("#dav-cert").open = true;
          const pin = box.querySelector("[data-pin]");
          if (pin) pin.onclick = () => {
            $("#dav-fp").value = pin.dataset.pin;
            $("#dav-ca").value = "";
            $("#dav-test").click();
          };
        }
        sync();
      };
      $("#s3-provider").value = "";
      applyProvider();
      sync();
      $("#r-name").focus();
    },
  });
  return v ?? null;

  async function submit(m, done, btn) {
    const $ = (q) => m.querySelector(q);
    const create = m.dataset.mode === "create";
    const s3 = m.dataset.type === "s3";
    const dav = m.dataset.type === "webdav";
    const err = $("#err");
    for (const f of ["#r-name", "#r-pass"]) $(f)?.classList.remove("error");
    err.classList.add("hidden");
    btn.disabled = true;
    try {
      const base = { name: $("#r-name").value.trim(), password: create ? pass : $("#r-pass").value, create };
      let body = { ...base, url: $("#r-url").value.trim() };
      if (s3) body = { ...base, ...m.s3Body() };
      if (dav) {
        const { username, password, ...d } = m.davBody();
        body = { ...base, ...d, davUsername: username, davPassword: password };
      }
      done(await api("/api/repos", { method: "POST", body }));
    } catch (e) {
      const field = /already (exists|used)|name/i.test(e.message) ? "#r-name" : !create && /password|decrypt|key/i.test(e.message) ? "#r-pass" : null;
      if (field) {
        $(field).classList.add("error");
        $(field).focus();
      }
      err.innerHTML = h`${icon("triangle-alert")}<span>${e.message}</span>`.s;
      err.classList.remove("hidden");
      err.scrollIntoView({ block: "nearest" });
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  }
}

/** The result of a WebDAV connection test: what is there, or what failed and which field to fix; an untrusted certificate with a button to pin it. */
export function davResult(r, create) {
  if (r.reachable) {
    const head = r.isRepo ? t("Connected · found an Arca repository") : !create ? t("No Arca repository here") : r.empty ? t("Connected · the folder is empty") : t("Connected · the folder already has files");
    const ok = r.isRepo ? !create : r.empty && create;
    const u = r.usage;
    return h`<div class="notice ${ok ? "ok" : "warn"}">${icon(ok ? "circle-check" : "triangle-alert")}<div><b style="font-weight:500">${head}</b>
      <div class="mono small muted" style="margin-top:4px">PUT ${r.ms.write}ms · GET ${r.ms.read}ms · DELETE ${r.ms.delete}ms${u ? ` · ${t("{used} of {total}", { used: bytes(u.used), total: bytes(u.total) })}` : ""}</div>
      ${r.isRepo && create ? h`<div class="small" style="margin-top:4px">${t("Switch to Connect existing and enter its password.")}</div>` : ""}
      ${!r.isRepo && !create ? h`<div class="small" style="margin-top:4px">${t("Check the folder, or choose Create new to make a repository here.")}</div>` : !r.isRepo && !r.empty ? h`<div class="small" style="margin-top:4px">${t("Choose another folder, or Connect existing.")}</div>` : ""}
      ${r.insecure ? h`<div class="small" style="margin-top:4px">${t("Plain http: the login crosses the network unencrypted.")}</div>` : ""}
      ${r.inPlace ? h`<div class="small" style="margin-top:4px">${t("This server (or a proxy in front of it) refuses MOVE: files are written in place and their size is read back. A cut-off upload can leave a short file under its real name; check finds it.")}</div>` : ""}</div></div>`;
  }
  const e = r.davError ?? {};
  const c = r.certificate;
  // A pinned fingerprint the server no longer matches: not an unknown certificate but a changed one.
  const fpKey = (x) => String(x ?? "").replace(/:/g, "").toLowerCase();
  if (e.kind === "tls" && c && r.pinned && fpKey(r.pinned) !== fpKey(c.fingerprint))
    return h`<div class="notice danger">${icon("triangle-alert")}<div style="min-width:0"><b style="font-weight:500">${t("The certificate has changed")}</b>
      <div class="small" style="margin-top:4px">${t("Expected if you renewed the server's certificate. If you did not, stop: someone may be between this server and the storage.")}</div>
      <div class="card cert-card"><div class="small muted">${t("Pinned")}</div><div class="mono small" style="word-break:break-all">${r.pinned}</div>
        <div class="small muted">${t("The server sends now")}</div><div class="mono small" style="word-break:break-all">${c.fingerprint}</div>
        <div class="small"><span class="muted">${t("Issued to")}</span> ${c.subject || "—"} · <span class="muted">${t("by")}</span> ${c.selfSigned ? t("itself (self-signed)") : c.issuer || "—"} · <span class="muted">${t("valid until")}</span> ${c.validTo}</div>
        <div class="muted small">${t("Compare it with the fingerprint on the server (openssl x509 -noout -fingerprint -sha256 -in cert.pem) before pinning.")}</div>
        <div><button type="button" class="btn secondary sm wrap-btn" data-pin="${c.fingerprint}">${icon("lock")}${t("Replace the pinned fingerprint")}</button></div></div></div></div>`;
  const title = e.kind === "auth" ? t("Access denied") : e.kind === "full" ? t("No space on the server") : e.kind === "tls" ? t("Certificate not trusted") : e.kind === "network" ? t("Cannot connect") : e.http ? `${t("Error")}: HTTP ${e.http}` : t("Cannot connect");
  return h`<div class="notice danger">${icon("circle-x")}<div style="min-width:0"><b style="font-weight:500">${title}</b>
    <div class="mono small muted" style="margin-top:4px;word-break:break-all">${e.op ? `${{ write: "PUT", read: "GET", delete: "DELETE", list: "PROPFIND" }[e.op] ?? e.op} ` : ""}${r.url ?? ""}</div>
    <div class="small" style="margin-top:4px">${davHint(e) || r.error}</div>
    ${c ? h`<div class="card cert-card"><div class="small"><span class="muted">${t("Issued to")}</span> ${c.subject || "—"} · <span class="muted">${t("by")}</span> ${c.selfSigned ? t("itself (self-signed)") : c.issuer || "—"} · <span class="muted">${t("valid until")}</span> ${c.validTo}</div>
      <div class="mono small" style="word-break:break-all">${c.fingerprint}</div>
      <div class="muted small">${t("Compare it with the fingerprint on the server (openssl x509 -noout -fingerprint -sha256 -in cert.pem) before pinning.")}</div>
      <div><button type="button" class="btn secondary sm wrap-btn" data-pin="${c.fingerprint}">${icon("lock")}${t("Pin this fingerprint and test again")}</button></div></div>` : ""}</div></div>`;
}

/** Advice for a WebDAV error, by kind and field (the server's hint, in the reader's language). */
function davHint(e) {
  if (e.kind === "auth" && e.field === "password") return t("The server refused the login. On Nextcloud, use an app password (Settings → Security).");
  if (e.kind === "auth") return e.op === "delete" ? t("The login cannot delete files: prune could not free space.") : t("The login has no access to this folder.");
  if (e.kind === "full") return t("The server has no space left (507) for this login.");
  if (e.kind === "tls") return t("The certificate is not trusted. Pin its CA or its fingerprint: compare the fingerprint with the one on the server first.");
  if (e.kind === "network") return t("The server does not answer. Check the address, http:// or https://, and the port.");
  if (e.http === 404 || e.http === 409) return t("The folder above this one does not exist on the server. Create it first, or check the path.");
  if (e.http === 405) return t("This address does not take WebDAV. On Nextcloud it is https://<host>/remote.php/dav/files/<user>/<folder>.");
  return "";
}

/** Advice for the field the S3 error points at (the server's hint, in the reader's language). */
function s3Hint(field) {
  return {
    secretAccessKey: t("The secret key does not match the access key. Copy it again from the provider console."),
    accessKeyId: t("The key has no access to this bucket, or the provider does not know it. Check the key and its rights (it also needs to delete files for prune)."),
    bucket: t("There is no such bucket. Create it in the provider console."),
    region: t("The bucket is in another region: check Region."),
    endpoint: t("The endpoint does not answer. Check the address, http:// or https://, and the port."),
  }[field] ?? "";
}

export { raw };

/**
 * S3 deletion protection of a bucket, in one line: versioning and object lock (mode, default retention). "unknown"
 * when the key may not read the setting. With neither, the key Arca holds can delete every backup.
 */
export function protectionLine(p) {
  const v = { enabled: t("Versioning on"), suspended: t("Versioning suspended"), off: t("Versioning off"), unknown: t("Versioning: unknown") }[p.versioning] ?? t("Versioning: unknown");
  const l = p.lock === "off" ? t("Object lock off") : p.lock === "unknown" || !p.lock ? t("Object lock: unknown") : p.lock.mode
    ? t("Object lock: {mode}, {period}", { mode: p.lock.mode.toLowerCase(), period: p.lock.years ? tn("{n} year", "{n} years", p.lock.years) : tn("{n} day", "{n} days", p.lock.days ?? 0) })
    : t("Object lock on, no default retention");
  // Suspended: versions written before are kept, but new deletes are final, so new backups have no protection.
  const none = p.versioning === "off" && p.lock === "off";
  const suspended = p.versioning === "suspended" && p.lock === "off";
  const warn = none ? t("the key Arca holds can delete every backup") : suspended ? t("new backups are not protected: deleting them is final") : "";
  return h`<span style="display:inline-flex;gap:6px;align-items:flex-start;${warn ? "color:var(--warn)" : ""}" data-protection>${icon(warn ? "triangle-alert" : "shield")}<span>${v} · ${l}${warn ? h` — ${warn}` : ""}</span></span>`;
}
