// Repositories: storage state, check and prune (with a dry-run preview), history, adding a repository.
import { adminTag, api, badge, bytes, can, copyText, cronText, duration, h, ht, icon, menu, modal, num, raw, rel, runDuration, shortAt, t, tn, toast, toastError, when } from "../lib.js";
import { checkMode, forgetUnreadable, PROBLEM, reasonText, short, who } from "../integrity.js";

export async function page(el, _params, { session, navigate }) {
  const isAdmin = can(session, "admin");
  let data = null;
  let history = [];
  let stopped = false;
  let timer = null;
  let focus = new URLSearchParams(location.hash.split("?")[1] ?? "").get("check"); // scroll to this check result once

  async function load() {
    try {
      const [o, runs] = await Promise.all([api("/api/overview"), api("/api/runs?kind=check,prune&limit=8")]);
      data = o;
      history = runs.runs;
      if (!stopped) draw();
    } catch (e) {
      if (e.status) toastError(e);
    } finally {
      if (!stopped) timer = setTimeout(load, 10000);
    }
  }

  function draw() {
    const repos = data.repos;
    const attention = repos.filter((r) => repoStatus(r) !== "ok").length;
    el.innerHTML = h`
      <div class="page-head">
        <div><h1>${t("Repositories")}</h1><div class="sub">${attention
          ? tn("Encrypted storage for {host}: {repos}, {n} needs attention", "Encrypted storage for {host}: {repos}, {n} need attention", attention, { host: data.server.host, repos: tn("{n} repository", "{n} repositories", repos.length) })
          : t("Encrypted storage for {host}: {repos}", { host: data.server.host, repos: tn("{n} repository", "{n} repositories", repos.length) })}</div></div>
        <div class="actions"><button class="btn primary" id="add" ${isAdmin ? "" : "disabled"}>${icon("plus")}${t("Add repository")}</button>${isAdmin ? "" : adminTag()}</div>
      </div>
      ${repos.length ? h`<div class="grid repo-grid">${repos.map((r) => repoCard(r))}</div>${repos.filter((r) => r.integrity && (r.integrity.errors || r.integrity.warnings)).map(checkResult)}` : h`<div class="card pad"><div class="notice info">${icon("info")}<div>${t("No repository yet. A repository is where encrypted backups live: a local disk or an SFTP server.")}</div></div></div>`}
      <div class="card" style="margin-top:24px">
        <div class="card-head"><div>${t("Maintenance history")}<div class="muted small" style="font-weight:400">${t("Latest check and prune runs")}</div></div><a class="btn ghost" href="#/runs?kind=check">${icon("activity")}${t("View all runs")}</a></div>
        ${history.length ? h`<div class="table-wrap"><table class="t"><thead><tr><th>${t("Status")}</th><th>${t("Operation")}</th><th>${t("Repository")}</th><th class="hide-phone">${t("Summary")}</th><th>${t("When · trigger")}</th><th class="right">${t("Duration")}</th></tr></thead>
          <tbody>${history.map((r) => h`<tr class="click" data-run="${r.id}"><td>${badge(r.status)}</td><td>${r.kind === "check" ? t("Check") : t("Prune")}</td><td class="mono">${r.repo}</td>
            <td class="hide-phone muted">${r.summary ?? ""}</td><td class="mono small nowrap">${when(r.started)} · ${r.trigger === "schedule" ? t("schedule") : r.trigger.split(":")[0]}</td><td class="num">${duration(runDuration(r))}</td></tr>`)}</tbody></table></div>`
          : h`<div class="empty-ok">${icon("info")}${t("No checks or prunes yet.")}</div>`}
      </div>
      <div class="card pad" style="margin-top:24px;display:grid;grid-template-columns:1fr 1fr;gap:32px">
        <div><h3 style="display:flex;gap:8px;align-items:center">${icon("key-round")}${t("Encryption")}</h3><div class="mono">AES-256-GCM</div>
          <div class="notice warn" style="margin-top:14px">${icon("triangle-alert")}<div>${t("A lost password cannot be recovered. Keep the recovery kit.")}<div style="margin-top:6px"><a href="#/recovery">${t("Open recovery kit")} ${icon("arrow-right")}</a></div></div></div></div>
        <div><b>${t("Passwords by repository")}</b><div style="margin-top:10px">${repos.map((r) => h`<div class="list-row" style="padding:0">${icon("key-round")}<span class="mono small">${r.name}</span><span class="muted small">${t("stored in a password file next to the config")}</span></div>`)}</div></div>
      </div>`.s;

    el.querySelector("#add").onclick = () => addRepo();
    el.querySelectorAll("tr[data-run]").forEach((r) => (r.onclick = () => navigate(`runs/${r.dataset.run}`)));
    el.querySelectorAll("[data-check]").forEach((b) => (b.onclick = () => checkMenu(b, b.dataset.check)));
    el.querySelectorAll("[data-prune]").forEach((b) => (b.onclick = () => pruneDialog(b.dataset.prune)));
    el.querySelectorAll("[data-more]").forEach((b) => (b.onclick = () => repoMenu(b, b.dataset.more)));
    el.querySelectorAll("[data-step]").forEach((b) => (b.onclick = () => step(b.dataset.repo, b.dataset.step, b)));
    if (focus) {
      el.querySelector(`[data-cr="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "start" });
      focus = null;
    }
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
    const sftp = r.url.startsWith("sftp://");
    const conf = data.repoConf?.[r.name];
    const sources = data.sources.filter((s) => s.repo === r.name).length;
    const iv = r.integrity;
    const paused = !!iv?.prunePaused;
    const full = pct >= 85 ? h`<span class="badge warning"><span class="dot"></span>${t("Warning: disk {pct}% full", { pct })}</span>` : "";
    return h`<div class="card pad" style="display:flex;flex-direction:column;gap:14px;${iv?.errors ? "border-color:var(--danger)" : ""}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><div style="display:flex;gap:8px;align-items:center"><b style="font-size:18px">${r.name}</b><span class="tag">${sftp ? "SFTP" : t("Local folder")}</span></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${iv?.errors ? h`${full}<span class="badge error"><span class="dot"></span>${problemCounts(iv)}</span>` : full || badge(status)}</div></div>
      <div class="path" style="max-width:100%;margin-top:-8px">${r.url}</div>
      ${u ? h`<div><div style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span class="muted">${t("Disk usage")}</span><span class="mono small">${t("{used} of {total} · {pct}%", { used: bytes(u.used), total: bytes(u.total), pct })}</span></div>
        <div class="bar ${pct >= 85 ? "warn" : "neutral"}" style="margin-top:8px"><span style="width:${pct}%"></span></div></div>` : ""}
      <div class="grid" style="grid-template-columns:repeat(3,1fr);gap:14px 16px">
        ${big(t("Stored"), st ? bytes(st.stored) : "—")}${big(t("Logical"), st ? bytes(st.protected) : "—")}${big(t("Dedup"), st?.dedup ? `${st.dedup}×` : "—")}
        ${big(t("Snapshots"), st ? num(st.snapshots) : "—")}${big(t("Sources"), num(sources))}${big(t("Packs"), st ? num(st.packs) : "—")}
      </div>
      <div style="border-top:1px solid var(--border);padding-top:14px;display:flex;flex-direction:column;gap:8px;font-size:var(--text-sm)">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${icon("shield")}<b style="min-width:52px;font-weight:500">${t("Check")}</b><span class="mono small">${cronText(r.schedules?.check)}</span>
          ${r.lastCheck ? h`<span class="muted small">· ${ht("last {when}", { when: when(r.lastCheck.finished) })}</span> ${badge(r.lastCheck.status)}` : h`<span class="muted small">· ${t("never ran")}</span>`}</div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${icon("scissors")}<b style="min-width:52px;font-weight:500">${t("Prune")}</b><span class="mono small">${cronText(r.schedules?.prune)}</span>
          ${paused ? h`<span class="warn-text" style="display:inline-flex;gap:4px;align-items:center">${icon("pause")}${t("paused until a clean check")}</span>` : ""}</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn secondary" data-check="${r.name}" ${can(session, "backup") ? "" : "disabled"}>${icon("shield-check")}${t("Check now")}${icon("chevron-down")}</button>
        <button class="btn secondary ${paused ? "paused" : ""}" data-prune="${r.name}" ${isAdmin && !paused ? "" : "disabled"} title="${paused ? t("Prune is paused until a clean check") : ""}">${icon("scissors")}${t("Prune now")}</button>${isAdmin ? "" : adminTag()}
        <span style="flex:1"></span><button class="btn secondary icon" data-more="${r.name}" aria-label="${t("More")}">${icon("ellipsis")}</button>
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

  const big = (l, v) => h`<div><div class="muted small">${l}</div><div class="mono" style="font-size:22px;margin-top:2px">${v}</div></div>`;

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
    ]);
  }

  function repoMenu(anchor, name) {
    const r = data.repos.find((x) => x.name === name);
    menu(anchor, [
      { label: t("Copy address"), icon: "copy", onClick: () => copyText(r.url) },
      { label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?repo=${encodeURIComponent(name)}`) },
      ...(isAdmin ? ["-", { label: t("Forget this repository…"), icon: "x", danger: true, onClick: () => removeRepo(name) }] : []),
    ]);
  }

  async function removeRepo(name) {
    const ok = await modal({
      title: t("Forget {name}?", { name }),
      body: h`<p style="margin:0">${ht("The server stops using this repository. {b}, and it can be connected again with its password.", { b: h`<b>${t("The data in the storage is not deleted")}</b>` })}</p>`,
      actions: [{ label: t("Forget repository"), kind: "danger", value: true }],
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

/** Create or connect a repository. Resolves with the API result or null. */
export async function repoDialog() {
  let mEl;
  let pass = passphrase();
  const v = await modal({
    title: t("Add repository"),
    body: h`<div class="muted" style="margin-top:-8px">${t("Where encrypted backups live")}</div>
      <div class="field"><label>${t("Type")}</label><div class="seg wide" id="type"><button type="button" data-t="local" class="on">${icon("folder")}${t("Local folder")}</button><button type="button" data-t="sftp">${icon("server")}SFTP</button></div></div>
      <div class="field"><label>${t("Mode")}</label><div class="seg wide" id="mode"><button type="button" data-m="create" class="on">${t("Create new")}</button><button type="button" data-m="connect">${t("Connect existing")}</button></div></div>
      <div class="field"><label for="r-name">${t("Name")}</label><input class="input big" id="r-name" placeholder="nas" autocomplete="off" /></div>
      <div class="field"><label for="r-url">${t("Address")}</label><input class="input big mono" id="r-url" placeholder="/mnt/backup/arca" autocomplete="off" />
        <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button type="button" class="btn secondary" id="test">${icon("refresh-cw")}${t("Test connection")}</button><span id="test-res"></span></div></div>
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
    actions: [{ label: t("Create repository"), kind: "primary", icon: "plus", value: "go" }],
    onMount: (m) => {
      mEl = m;
      const $ = (s) => m.querySelector(s);
      const go = $(".m-foot .btn.primary");
      const state = { type: "local", mode: "create" };
      const sync = () => {
        $("#pass").textContent = pass;
        const create = state.mode === "create";
        $("#pass-new").classList.toggle("hidden", !create);
        $("#pass-old").classList.toggle("hidden", create);
        $("#warn").classList.toggle("hidden", !create);
        $("#saved-row").classList.toggle("hidden", !create);
        $("#r-url").placeholder = state.type === "sftp" ? "sftp://user@storage.example/srv/arca" : "/mnt/backup/arca";
        go.innerHTML = h`${icon("plus")}${create ? t("Create repository") : t("Connect repository")}`.s;
        go.disabled = !$("#r-name").value.trim() || !$("#r-url").value.trim() || (create ? !$("#saved").checked : $("#r-pass").value.length < 8);
        m.dataset.type = state.type;
        m.dataset.mode = state.mode;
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
      sync();
      $("#r-name").focus();
    },
  });
  if (v !== "go") return null;
  const $ = (s) => mEl.querySelector(s);
  const create = mEl.dataset.mode === "create";
  try {
    return await api("/api/repos", { method: "POST", body: { name: $("#r-name").value.trim(), url: $("#r-url").value.trim(), password: create ? pass : $("#r-pass").value, create } });
  } catch (e) {
    toastError(e);
    return null;
  }
}

export { raw };
