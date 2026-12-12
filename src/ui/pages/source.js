// One source: size history, recent snapshots, the last run, schedule, retention, excludes, repository, connection.
import { inboxPage } from "./inbox.js";
import { api, badge, bytes, can, clientBadge, dayTime, copyText, cronText, duration, startedBy, esc, h, ht, icon, locale, menu, num, raw, rel, t, tn, toast, toastError, when, clock, stamp, zone, dayKey, dayName, dayKeyLabel, zoneTag, loadFailed } from "../lib.js";
import { listOpenIn } from "../dropdown.js";
import { sourceRestoreTestCard, startRestoreTest } from "../restoretest.js";

export async function page(el, { name }, { session, navigate }) {
  name = decodeURIComponent(name);
  let timer = null;
  let stopped = false;
  let tableView = false;
  let d = null;
  let inboxStop = null;
  let tab = "snapshots"; // phone: Snapshots, Runs or Settings
  let runs = null; // phone Runs tab, loaded when first opened

  async function load() {
    try {
      d = await api(`/api/sources/${encodeURIComponent(name)}`);
      if (d.path.startsWith("inbox://")) {
        // An inbox has its own page: uploads instead of a schedule and backups.
        if (!inboxStop && !stopped) {
          const fns = [];
          inboxStop = () => fns.forEach((f) => f());
          await inboxPage(el, d, { session, navigate, onStop: (f) => fns.push(f) });
        }
        return;
      }
      if (!stopped && !listOpenIn(el)) draw();
    } catch (e) {
      if (e.status === 404) {
        el.innerHTML = h`<div class="notice danger">${icon("triangle-alert")}<div>${t("There is no source “{name}”.", { name })}</div></div>`.s;
        return;
      }
      loadFailed(e, el);
    } finally {
      if (!stopped && d && !inboxStop) timer = setTimeout(load, d.status === "running" || d.status === "queued" ? 3000 : 15000);
    }
  }

  // arca-src on an SSH host: asked once per visit (one SSH connection), shown under Connection.
  let srcVer = null;
  function fillArcaSrc() {
    const box = el.querySelector("#arca-src-box");
    if (!box || !can(session, "admin")) return;
    if (srcVer === null) {
      srcVer = "loading";
      api(`/api/sources/${encodeURIComponent(d.name)}/arca-src`)
        .then((v) => (srcVer = v))
        .catch(() => (srcVer = { state: "error" }))
        .finally(() => fillArcaSrc());
      return;
    }
    if (srcVer === "loading" || !srcVer.outdated) {
      box.innerHTML = srcVer?.state === "ok" ? h`<div class="muted small" style="margin-top:8px">arca-src ${srcVer.version}</div>`.s : "";
      return;
    }
    box.innerHTML = h`<div class="notice warn" style="margin-top:12px">${icon("triangle-alert")}<div class="stack" style="gap:8px;min-width:0">
      <b style="font-weight:500">${srcVer.version ? t("arca-src {v} on {host}: update it to {current}", { v: srcVer.version, host: srcVer.host, current: srcVer.current }) : t("arca-src on {host} is too old: update it to {current}", { host: srcVer.host, current: srcVer.current })}</b>
      <span class="small">${t("Backups keep working. The new version also stops a dump in a container when its backup is cancelled or the connection drops. Run this on {host}:", { host: srcVer.host })}</span>
      <div class="code wrap" style="padding-right:56px;background:var(--surface)">${srcVer.install}<button type="button" class="btn ghost sm icon copy" data-copy="${srcVer.install}" aria-label="${t("Copy")}">${icon("copy")}</button></div></div></div>`.s;
    box.querySelector("[data-copy]").onclick = (e) => copyText(e.currentTarget.dataset.copy);
  }

  function draw() {
    const snaps = d.snapshots; // newest first
    el.innerHTML = h`
      <div class="crumbs"><a href="#/sources">${t("Sources")}</a>${icon("chevron-right")}<span class="cur">${d.name}</span></div>
      <div class="page-head">
        <div><h1>${d.name} ${badge(d.status)}</h1>
          <div class="sub" style="display:flex;align-items:center;gap:6px"><span class="mono small">${d.path}</span><button class="btn ghost icon sm" id="copy-path" aria-label="${t("Copy path")}">${icon("copy")}</button></div></div>
        <div class="actions">
          <button class="btn primary ph-wide" id="backup" ${can(session, "backup") && d.status !== "running" && d.status !== "queued" ? "" : "disabled"}>${icon("play")}${t("Back up now")}</button>
          <a class="btn secondary" href="#/sources/${encodeURIComponent(d.name)}/edit">${icon("pencil")}${t("Edit")}</a>
          <button class="btn secondary icon" id="more" aria-label="${t("More")}">${icon("ellipsis")}</button>
        </div>
      </div>
      <div class="show-phone ph-meta muted small">${icon("database")}<span>${d.repo}</span>${icon("clock")}<span>${d.schedule ? h`${cronText(d.schedule)}${d.next ? h` · ${t("next {when}", { when: rel(d.next) })}` : ""}` : t("no schedule")}</span></div>
      ${lastRunNotice(d.lastRun)}
      ${d.status === "running" && d.runId ? h`<div class="notice info" style="margin-bottom:16px">${icon("loader-circle", "spin")}<div>${ht("A backup is running now. {link}.", { link: h`<a href="#/runs/${d.runId}">${t("Watch it live")}</a>` })}</div></div>` : ""}
      <div class="show-phone" style="margin-bottom:12px"><div class="seg wide" id="ptabs">${[["snapshots", t("Snapshots")], ["runs", t("Runs")], ["settings", t("Settings")]].map(([k, l]) => h`<button type="button" data-ptab="${k}" class="${tab === k ? "on" : ""}">${l}</button>`)}</div></div>
      <div class="side-grid">
        <div class="stack ${tab === "settings" ? "hide-phone" : ""}" style="gap:24px">
          <div class="card pad hide-phone">${chartCard(snaps)}</div>
          <div class="card ${onTab("snapshots")}">
            <div class="card-head"><span>${t("Recent snapshots")}</span><a class="btn ghost" href="#/snapshots?source=${encodeURIComponent(d.name)}">${icon("camera")}${tn("All {n} snapshot", "All {n} snapshots", snaps.length)}</a></div>
            ${snaps.length ? h`<div class="hide-phone">${snapTable(snaps.slice(0, 8))}</div><div class="show-phone" style="padding:4px 12px 12px">${snaps.slice(0, 5).map((s) => h`<a class="card m-card" href="#/snapshots/${d.repo}/${s.id}" style="margin-top:8px">
              <div class="top"><span class="ttl mono">${dayLabel(s.time)} ${clock(s.time)}</span><span class="meta">${s.id.slice(0, 8)} ${icon("chevron-right")}</span></div>
              <div class="grid3"><div><div class="l">${t("Size")}</div><div class="v">${bytes(s.stats?.bytes ?? null)}</div></div><div><div class="l">${t("Added")}</div><div class="v">${bytes(s.stats?.newBytes ?? null, { plus: true })}</div></div><div><div class="l">${t("Errors")}</div><div class="v">${s.stats?.errors ?? 0}</div></div></div></a>`)}</div>` : h`<div class="empty-ok">${icon("info")}${t("No snapshots yet.")}</div>`}
          </div>
          ${d.lastRun ? h`<div class="hide-phone">${lastRunCard(d.lastRun)}</div>` : ""}
          <div class="show-phone ${onTab("runs")}">${runsCard()}</div>
          <div class="${onTab("runs")}">${sourceRestoreTestCard(d, { session })}</div>
        </div>
        <div class="stack ${onTab("settings")}" style="gap:16px">
          <div class="card pad side-card"><h3>${t("Schedule")}</h3><dl class="kv">
            <dt>${t("Runs")}</dt><dd>${cronText(d.schedule)}</dd>
            ${d.schedule ? h`<dt>Cron</dt><dd class="mono">${d.schedule}</dd><dt>${t("Next run")}</dt><dd class="mono">${when(d.next)}${zoneTag()}</dd>` : ""}
          </dl></div>
          <div class="card pad side-card"><h3>${t("Retention")}</h3>${retention(d)}</div>
          ${d.command ? h`<div class="card pad side-card"><h3>${t("Command")}</h3><div class="code wrap" style="padding-right:56px">${d.command.text}<button class="btn ghost sm icon copy" id="copy-cmd" aria-label="${t("Copy")}">${icon("copy")}</button></div>
            <dl class="kv" style="margin-top:12px"><dt>${t("File")}</dt><dd class="mono small">${d.command.fileName ?? `${d.name}${d.command.preset === "custom" ? ".out" : ".sql"}`}</dd>
            <dt>${t("Timeout")}</dt><dd class="mono small">${duration(d.command.timeoutSec ?? 3600)}</dd>
            <dt>${t("Fails below")}</dt><dd class="mono small">${bytes(d.command.minBytes ?? 1024)}</dd>
            ${d.command.preset === "postgres" || d.command.preset === "mysql" ? h`<dt>${t("Password")}</dt><dd class="small">${d.command.passwordSet ? t("Saved") : t("None")}</dd>` : ""}</dl></div>`
          : h`<div class="card pad side-card"><h3>${t("Excludes")}</h3>${d.exclude.length ? h`<div class="chips-row">${d.exclude.map((x) => h`<span class="tag">${x}</span>`)}</div>` : h`<span class="muted">${t("Nothing is excluded.")}</span>`}${d.skipCaches || d.oneFilesystem ? h`<div class="muted small" style="margin-top:10px">${t("Also skipped")}: ${[d.skipCaches ? t("caches") : "", d.oneFilesystem ? t("other file systems") : ""].filter(Boolean).join(", ")}</div>` : ""}</div>`}
          ${d.hooks ? h`<div class="card pad side-card"><h3>${t("Before and after")}</h3><dl class="kv">
            ${d.hooks.before ? h`<dt>${t("Before")}</dt><dd class="mono small" style="word-break:break-all;text-align:left">${d.hooks.before.command}</dd>` : ""}
            ${d.hooks.after ? h`<dt>${t("After")}</dt><dd class="mono small" style="word-break:break-all;text-align:left">${d.hooks.after.command}</dd>` : ""}</dl></div>` : ""}
          <div class="card pad side-card"><h3>${t("Repository")}</h3>
            <div style="display:flex;align-items:center;gap:6px">${icon("database")}<a href="#/repositories">${d.repoInfo.name}</a></div>
            <div class="path" style="max-width:100%;margin:4px 0 12px">${d.repoInfo.url}</div>
            <dl class="kv">
              <dt>${t("Stored")}</dt><dd class="mono">${d.repoInfo.stats ? bytes(d.repoInfo.stats.stored) : "—"}</dd>
              <dt>${t("Dedup")}</dt><dd class="mono">${d.repoInfo.stats?.dedup ? `${d.repoInfo.stats.dedup}×` : "—"}</dd>
              <dt>${t("Last check")}</dt><dd>${d.repoInfo.lastCheck ? h`<span class="mono small">${when(d.repoInfo.lastCheck.finished)}</span> ${badge(d.repoInfo.lastCheck.status)}` : h`<span class="muted">${t("never")}</span>`}</dd>
            </dl></div>
          ${d.client ? clientCard(d.client) : ""}
          ${d.ssh ? h`<div class="card pad side-card"><h3>${t("Connection")}</h3><dl class="kv">
            <dt>${t("Transport")}</dt><dd>SSH</dd>
            <dt>${t("Forced command")}</dt><dd>${d.ssh.forced ? h`<span class="badge ok"><span class="dot"></span>${t("On")}</span>` : h`<span class="muted">${t("Off")}</span>`}</dd>
            <dt>${t("Key")}</dt><dd class="small">${d.ssh.fingerprint ? h`<span class="fp"><span class="mono ellipsis" title="${d.ssh.fingerprint}">${d.ssh.fingerprint}</span><button type="button" class="btn ghost icon sm" data-copy-fp="${d.ssh.fingerprint}" aria-label="${t("Copy")}">${icon("copy")}</button></span>` : ""}<div class="muted">${d.ssh.identity ? t("own key file") : t("the server user's key")}</div></dd>
            <dt>${t("Last connected")}</dt><dd class="mono">${d.ssh.lastConnected ? when(d.ssh.lastConnected) : "—"}</dd>
          </dl>${d.ssh.forced ? h`<div id="arca-src-box"></div>` : ""}${d.ssh.forced ? "" : h`<p class="muted small" style="margin:12px 0 0">${ht("Without a forced command the key can run anything on the source. {link}.", { link: h`<a href="https://github.com/sanyadez/Arca/blob/main/docs/ssh-sources.md" target="_blank" rel="noopener">${t("How to limit it")}</a>` })}</p>`}</div>` : ""}
        </div>
      </div>`.s;

    el.querySelectorAll("[data-ptab]").forEach((b) => (b.onclick = () => {
      tab = b.dataset.ptab;
      if (tab === "runs" && !runs) loadRuns();
      draw();
    }));
    fillArcaSrc();
    el.querySelector("#copy-path").onclick = () => copyText(d.path);
    el.querySelector("#copy-cmd")?.addEventListener("click", () => copyText(d.command.text));
    el.querySelector("#backup").onclick = backupNow;
    el.querySelector("#more").onclick = (e) =>
      menu(e.currentTarget, [
        { label: t("Runs of this source"), icon: "activity", onClick: () => navigate(`runs?source=${encodeURIComponent(d.name)}`) },
        { label: t("Snapshots"), icon: "camera", onClick: () => navigate(`snapshots?source=${encodeURIComponent(d.name)}`) },
      ]);
    el.querySelectorAll("[data-copy-fp]").forEach((b) => (b.onclick = () => copyText(b.dataset.copyFp)));
    el.querySelectorAll("[data-rt-skip]").forEach((b) => (b.onclick = async () => {
      const skip = b.dataset.rtSkip === "1";
      if (skip === !!d.restoreTest?.skip) return;
      try {
        await api(`/api/sources/${encodeURIComponent(d.name)}/restore-test`, { method: "POST", body: { skip } });
        toast(skip ? t("{name} is left out of restore tests", { name: d.name }) : t("{name} is tested as in {repo}", { name: d.name, repo: d.repo }), "ok");
        load();
      } catch (e) {
        toastError(e);
      }
    }));
    el.querySelector("[data-rt-now]")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      await startRestoreTest(d.repo, { sources: [d.name] });
      load();
    });
    el.querySelector("#tbl-toggle")?.addEventListener("click", () => ((tableView = !tableView), draw()));
    el.querySelectorAll("tr[data-snap]").forEach((r) => (r.onclick = (e) => {
      if (!e.target.closest("button")) navigate(`snapshots/${d.repo}/${r.dataset.snap}`);
    }));
    el.querySelectorAll("[data-snap-menu]").forEach((b) => (b.onclick = () =>
      menu(b, [
        { label: t("Browse files"), icon: "folder-search", onClick: () => navigate(`snapshots/${d.repo}/${b.dataset.snapMenu}`) },
        { label: t("Restore…"), icon: "history", onClick: () => navigate(`snapshots/${d.repo}/${b.dataset.snapMenu}?restore=all`) },
      ])));
  }

  const onTab = (k) => (tab === k ? "" : "hide-phone");

  async function loadRuns() {
    try {
      runs = (await api(`/api/runs?source=${encodeURIComponent(name)}&limit=10`)).runs;
    } catch (e) {
      runs = [];
      loadFailed(e, el);
    }
    if (!stopped && tab === "runs") draw();
  }

  /** Phone: the last runs of this source, newest first. */
  function runsCard() {
    if (tab !== "runs") return "";
    if (!runs) return h`<div class="card pad"><span class="sk" style="width:60%"></span></div>`;
    if (!runs.length) return h`<div class="card pad"><div class="empty-ok">${icon("info")}${t("No runs yet.")}</div></div>`;
    return h`<div>${runs.map((r) => h`<a class="card m-card" href="#/runs/${r.id}" style="margin-bottom:8px">
        <div class="top">${badge(r.status)}<span class="meta">${when(r.started)}${r.finished ? h` · ${duration((Date.parse(r.finished) - Date.parse(r.started)) / 1000)}` : ""}</span></div>
        <div class="top"><span class="ttl">${RUN_KIND[r.kind] ?? r.kind} <span class="mono small muted">#${r.id}</span></span>${icon("chevron-right")}</div>
        ${r.summary ? h`<div class="meta ellipsis-2">${r.summary}</div>` : ""}</a>`)}
      <a class="btn secondary" style="width:100%" href="#/runs?source=${encodeURIComponent(name)}">${icon("activity")}${t("All runs of this source")}</a></div>`;
  }

  /** Phone: a last run that needs a look, above the tabs. */
  function lastRunNotice(r) {
    if (!r || (r.status !== "warning" && r.status !== "error")) return "";
    const title = r.status === "error" ? t("Last run {when} failed", { when: rel(r.finished ?? r.started) }) : t("Last run {when} finished with warnings", { when: rel(r.finished ?? r.started) });
    return h`<a class="notice ${r.status === "error" ? "danger" : "warn"} show-phone ph-lastrun" href="#/runs/${r.id}">${icon("triangle-alert")}<div class="grow"><b>${title}</b>${r.summary ? h`<div class="ellipsis-2">${r.summary}</div>` : ""}</div>${icon("chevron-right")}</a>`;
  }

  function clientCard(c) {
    return h`<div class="card pad side-card"><h3>${t("Connection")}</h3><dl class="kv">
      <dt>${t("Transport")}</dt><dd>${t("Client")}</dd>
      <dt>${t("Machine")}</dt><dd><a href="#/clients">${c.name}</a>${c.host ? h` <span class="mono small muted">${c.host}</span>` : ""}</dd>
      <dt>${t("State")}</dt><dd>${clientBadge(c)}</dd>
      <dt>${t("Last seen")}</dt><dd class="mono">${c.lastSeen ? when(c.lastSeen) : "—"}</dd>
      ${c.version ? h`<dt>${t("Version")}</dt><dd class="mono small">${c.version}</dd>` : ""}
    </dl>${!c.known
      ? h`<p class="muted small" style="margin:12px 0 0">${ht("Backups of this source fail: this client has no token. {link}.", { link: h`<a href="#/clients">${t("Add it again")}</a>` })}</p>`
      : c.online ? "" : h`<p class="muted small" style="margin:12px 0 0">${t("A backup that starts while the machine is offline fails at once. The next scheduled one tries again.")}</p>`}</div>`;
  }

  function chartCard(snaps) {
    const since = Date.now() - 30 * 86400_000;
    const recent = snaps.filter((s) => Date.parse(s.time) >= since).reverse(); // oldest first
    const now = snaps[0]?.stats?.bytes ?? 0;
    const first = recent[0]?.stats?.bytes ?? now;
    const added = recent.reduce((a, s) => a + (s.stats?.newBytes ?? 0), 0);
    const p = { size: bytes(now), change: bytes(Math.abs(now - first)), date: recent.length ? new Date(recent[0].time).toLocaleDateString(locale, { timeZone: zone, month: "short", day: "numeric" }) : "" };
    const head = h`<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
      <div><h3 style="margin:0">${t("Snapshot size & new data, 30 days")}</h3>
      <div class="muted small" style="margin-top:4px">${recent.length > 1 && now !== first ? (now > first ? t("{size} now, up {change} since {date}", p) : t("{size} now, down {change} since {date}", p)) : t("{size} now", p)} · ${t("{size} of new data written", { size: bytes(added) })}</div></div>
      <button class="btn ghost" id="tbl-toggle">${icon(tableView ? "activity" : "layout-grid")}${tableView ? t("Chart") : t("Table")}</button></div>`;
    if (!recent.length) return h`${head}<div class="empty-ok" style="padding:24px 0 0">${icon("info")}${t("No snapshots in the last 30 days.")}</div>`;
    if (tableView)
      return h`${head}<div class="table-wrap" style="margin-top:12px;max-height:320px;overflow:auto"><table class="t"><thead><tr><th>${t("Time")}</th><th class="right">${t("Size")}</th><th class="right">${t("New data")}</th></tr></thead>
        <tbody>${[...recent].reverse().map((s) => h`<tr><td class="nowrap">${dayTime(s.time)}</td><td class="num">${bytes(s.stats?.bytes ?? 0)}</td><td class="num">${bytes(s.stats?.newBytes ?? 0, { plus: true })}</td></tr>`)}</tbody></table></div>`;
    return h`${head}${raw(sizeChart(recent))}`;
  }

  function retention(d) {
    const r = d.retention;
    if (!r) return h`<p class="muted" style="margin:0">${t("No retention: every snapshot is kept until you forget it.")}</p><dl class="kv" style="margin-top:12px"><dt>${t("Currently kept")}</dt><dd class="mono">${tn("{n} snapshot", "{n} snapshots", d.kept)}</dd></dl>`;
    const keys = [["last", t("last")], ["hourly", t("hourly")], ["daily", t("daily")], ["weekly", t("weekly")], ["monthly", t("monthly")], ["yearly", t("yearly")], ["withinDays", t("days, all")]];
    return h`<div class="ret-grid">${keys.filter(([k]) => r[k]).map(([k, l]) => h`<div><b>${r[k]}</b><span>${l}</span></div>`)}</div>
      <dl class="kv" style="margin-top:14px"><dt>${t("Currently kept")}</dt><dd class="mono">${tn("{n} snapshot", "{n} snapshots", d.kept)}</dd></dl>`;
  }

  function snapTable(rows) {
    return h`<div class="table-wrap"><table class="t"><thead><tr><th>ID</th><th>${t("Time")}</th><th class="right hide-phone">${t("Files")}</th><th class="right">${t("Size")}</th><th class="right">${t("Added")}</th><th class="right hide-phone">${t("Duration")}</th><th class="right hide-phone">${t("Errors")}</th><th></th></tr></thead>
      <tbody>${rows.map((s) => h`<tr class="click" data-snap="${s.id}">
        <td class="mono">${s.id.slice(0, 8)}</td><td class="mono nowrap" title="${new Date(s.time).toLocaleString(locale, { timeZone: zone })}">${dayLabel(s.time)} ${clock(s.time)}</td>
        <td class="num hide-phone">${num(s.stats?.files)}</td><td class="num">${bytes(s.stats?.bytes ?? null)}</td>
        <td class="num">${bytes(s.stats?.newBytes ?? null, { plus: true })}</td><td class="num hide-phone">${duration(s.stats?.seconds)}</td>
        <td class="num hide-phone">${s.stats?.errors ? h`<span style="color:var(--warn)">${icon("triangle-alert")}</span> ${s.stats.errors}` : h`<span class="muted">0</span>`}</td>
        <td style="width:44px"><button class="btn ghost icon sm" data-snap-menu="${s.id}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td></tr>`)}</tbody></table></div>`;
  }

  function lastRunCard(r) {
    const errs = r.errors ?? [];
    return h`<div class="card pad">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
        <div><h3 style="margin:0;display:flex;gap:8px;align-items:center">${t("Last run")} ${badge(r.status)}</h3>
          <div class="mono small muted" style="margin-top:4px">${dayTime(r.started)} · ${startedBy(r)}</div></div>
        <a class="btn ghost" href="#/runs/${r.id}">${icon("activity")}${t("View run")}</a></div>
      ${r.summary ? h`<div class="notice ${r.status === "error" ? "danger" : errs.length ? "warn" : r.status === "ok" ? "ok" : "info"}" style="margin-top:14px">${icon(r.status === "ok" ? "check" : "triangle-alert")}<div>
        ${errs.length ? h`<b>${tn("{n} file unreadable", "{n} files unreadable", errs.length)}</b><div>${errs.length === 1 ? t("The snapshot was saved without this file. Give the source user read access, or exclude it, then back up again.") : t("The snapshot was saved without these files. Give the source user read access, or exclude them, then back up again.")}</div>` : h`<span class="mono">${r.summary}</span>`}</div></div>` : ""}
      ${errs.length ? h`<div class="mono small" style="margin-top:12px;display:flex;flex-direction:column;gap:6px">${errs.slice(0, 10).map((e) => h`<div title="${e.error}">${e.path || "/"} <span class="muted">— ${e.error}</span></div>`)}${errs.length > 10 ? h`<a href="#/runs/${r.id}">${t("{n} more…", { n: num(errs.length - 10) })}</a>` : ""}</div>` : ""}
    </div>`;
  }

  async function backupNow() {
    try {
      const r = await api(`/api/sources/${encodeURIComponent(name)}/backup`, { method: "POST" });
      toast(ht("Backup queued · {link}", { link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
      clearTimeout(timer);
      load();
    } catch (e) {
      toastError(e);
    }
  }

  el.innerHTML = h`<div class="page-head"><div><span class="sk big" style="width:240px"></span></div></div>`.s;
  await load();
  return () => {
    stopped = true;
    clearTimeout(timer);
    inboxStop?.();
  };
}

const dayLabel = (iso) => dayName(iso);
const RUN_KIND = { backup: t("Backup"), restore: t("Restore"), "restore-test": t("Restore test"), download: t("Download") };

/** Round axis ticks: steps of 1, 2, 2.5 or 5 in the unit the largest value is shown in. */
function niceTicks(lo, hi, count) {
  const unit = 1024 ** Math.max(0, Math.floor(Math.log(Math.max(hi, 1)) / Math.log(1024)));
  const raw = Math.max((hi - lo) / unit / count, 1e-9);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag * unit;
  const from = Math.floor(lo / step) * step, to = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = from; v <= to + step / 2; v += step) ticks.push(v);
  return ticks;
}

/** SVG: total size (line, top) and new data per day (bars, bottom) over 30 days. */
function sizeChart(snaps) {
  const W = 760, H = 330, L = 64, R = 86, top = 40, mid = 190, bottom = 290;
  const t0 = Date.now() - 30 * 86400_000;
  const x = (t) => L + ((t - t0) / (30 * 86400_000)) * (W - L - R);
  const sizes = snaps.map((s) => s.stats?.bytes ?? 0);
  let lo = Math.min(...sizes), hi = Math.max(...sizes);
  const spread = hi - lo || hi * 0.1 || 1;
  const ticks = niceTicks(Math.max(0, lo - spread * 0.15), hi + spread * 0.15, 3);
  lo = ticks[0];
  hi = ticks[ticks.length - 1];
  const y1 = (v) => top + (1 - (v - lo) / (hi - lo)) * (mid - top - 24);
  const days = new Map();
  for (const s of snaps) {
    const k = dayKey(s.time);
    days.set(k, (days.get(k) ?? 0) + (s.stats?.newBytes ?? 0));
  }
  const newTicks = niceTicks(0, Math.max(1, ...days.values()), 2);
  const maxNew = newTicks[newTicks.length - 1];
  const y2 = (v) => bottom - (v / maxNew) * (bottom - mid - 28);
  const xy = snaps.map((s) => [x(Date.parse(s.time)), y1(s.stats?.bytes ?? 0)]);
  const last = snaps[snaps.length - 1];
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t("Snapshot size and new data per day"))}">`;
  for (const v of ticks) {
    const yy = y1(v);
    svg += `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text x="${L - 8}" y="${yy + 4}" text-anchor="end">${fmtShort(v)}</text>`;
  }
  if (xy.length > 1) svg += `<polyline class="line" points="${xy.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ")}"/>`;
  // Few snapshots: each one is a point, so one or two still read as data.
  if (xy.length <= 12) for (const [a, b] of xy.slice(0, -1)) svg += `<circle cx="${a.toFixed(1)}" cy="${b.toFixed(1)}" r="3" fill="var(--accent)"/>`;
  if (last) svg += `<circle cx="${x(Date.parse(last.time))}" cy="${y1(last.stats?.bytes ?? 0)}" r="4" fill="var(--accent)"/><text x="${x(Date.parse(last.time)) + 10}" y="${y1(last.stats?.bytes ?? 0) + 4}" style="fill:var(--text)">${fmtShort(last.stats?.bytes ?? 0)}</text>`;
  for (const v of newTicks) svg += `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${y2(v)}" y2="${y2(v)}"/><text x="${L - 8}" y="${y2(v) + 4}" text-anchor="end">${v ? fmtShort(v) : "0"}</text>`;
  svg += `<line x1="${L}" x2="${L + 16}" y1="${top - 16}" y2="${top - 16}" stroke="var(--accent)" stroke-width="2"/><text class="lg" x="${L + 22}" y="${top - 12}">${esc(t("Total size"))}${lo > 0 ? `<tspan class="muted" dx="8">${esc(t("axis starts at {size}", { size: fmtShort(lo) }))}</tspan>` : ""}</text>`;
  svg += `<rect x="${L}" y="${mid - 9}" width="9" height="9" rx="2" fill="var(--accent)"/><text class="lg" x="${L + 16}" y="${mid}">${esc(t("New data per day"))}</text>`;
  const bw = Math.max(4, (W - L - R) / 30 - 6);
  for (const [k, v] of days) {
    const cx = x(Date.parse(`${k}T12:00:00Z`));
    svg += `<rect class="barr" x="${cx - bw / 2}" y="${y2(v)}" width="${bw}" height="${Math.max(1, bottom - y2(v))}" rx="2"><title>${dayKeyLabel(k)}: +${fmtShort(v)}</title></rect>`;
  }
  for (let i = 0; i <= 4; i++) {
    const t = t0 + i * 7.5 * 86400_000;
    svg += `<text x="${x(t)}" y="${H - 8}" text-anchor="middle">${new Date(t).toLocaleDateString(locale, { timeZone: zone, month: "short", day: "numeric" })}</text>`;
  }
  return svg + "</svg>";
}

function fmtShort(n) {
  return bytes(n).replace(" ", " ");
}
