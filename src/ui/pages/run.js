// One run: live progress with stages, counters and log (SSE), or the result with per-file errors.
import { zoneTag, api, badge, bytes, can, clock, cronText, dayTime, copyText, duration, h, ht, icon, ownWords, num, raw, runDuration, t, tn, toast, toastError, trigger } from "../lib.js";
import { copyMain, startCopy } from "../copies.js";
import { restoreTestBanner, restoreTestMain, restoreTestProblems, restoreTestProves, startRestoreTest } from "../restoretest.js";

const KIND_LABEL = { backup: t("Backup"), prune: t("Prune"), check: t("Check"), restore: t("Restore"), forget: t("Forget"), "restore-test": t("Restore test"), repair: t("Index repair"), upload: t("Upload"), download: t("Download"), copy: t("Copy|noun") };

export async function page(el, { id }, { session, navigate }) {
  const run = await api(`/api/runs/${id}`);
  const sources = await api("/api/sources").catch(() => []);
  const src = run.source ? sources.find((s) => s.name === run.source) : null;
  // For "What happened after": when the repository prunes the space retention freed.
  const repoInfo = run.kind === "backup" ? ((await api("/api/repos").catch(() => [])) ?? []).find((x) => x.name === run.repo) : null;
  let state = { run, status: run.status, progress: run.progress, log: run.log ?? [] };
  let es = null;
  let paused = false;
  let speed = null; // bytes/s, smoothed
  let lastSample = null;

  el.innerHTML = h`
    <div class="crumbs"><a href="#/runs">${t("Runs")}</a>${icon("chevron-right")}<span class="cur mono">#${run.id}</span></div>
    <div class="page-head">
      <div><h1 id="h1"></h1><div class="sub" id="sub"></div></div>
      <div class="actions" id="actions"></div>
    </div>
    <div id="banner"></div>
    <div class="side-grid">
      <div>
        <div id="stages"></div>
        <div class="card" id="main"></div>
        <div id="errors"></div>
        <div class="section-row" style="margin-top:28px"><h2 class="section" style="margin:0">${t("Log")} <span class="muted" id="log-state"></span></h2>
          <div class="actions" style="display:flex;gap:8px"><button class="btn ghost" id="pause">${icon("pause")}${t("Pause")}</button><button class="btn ghost" id="copy">${icon("copy")}${t("Copy log")}</button></div></div>
        <div class="log" id="log" style="margin-top:12px"></div>
      </div>
      <div class="stack" style="gap:16px;align-content:start"><div class="card pad" id="after" hidden></div><div class="card pad" id="details"></div></div>
    </div>`.s;

  const $ = (s) => el.querySelector(s);
  $("#pause").onclick = () => {
    paused = !paused;
    $("#pause").innerHTML = h`${icon(paused ? "play" : "pause")}${paused ? t("Follow") : t("Pause")}`.s;
    drawLog();
  };
  $("#copy").onclick = () => copyText(state.log.map((l) => `${clock(l.t)} ${l.stage.padEnd(7)} ${l.text}`).join("\n"));

  function live() {
    return state.status === "running" || state.status === "queued";
  }

  function drawHead() {
    const r = state.run;
    // A restore test that stopped (or did not start) without finding damage: yellow, the run itself stays Error.
    const stopped = r.kind === "restore-test" && state.status === "error" && r.details?.restoreTest && !r.details.restoreTest.errors;
    $("#h1").innerHTML = h`${KIND_LABEL[r.kind] ?? r.kind} · ${r.to ? `${r.repo} → ${r.to}` : (r.source ?? r.repo)} ${stopped ? h`<span class="badge warning"><span class="dot"></span>${t("Not finished")}</span>` : badge(state.status)}`.s;
    const at = h`${dayTime(r.started)}${zoneTag()}`;
    $("#sub").innerHTML = h`${r.status === "queued" && state.status === "queued" ? ownWords(r) ? ht("Queued {time}, {caught}", { time: at, caught: trigger(r.trigger, r.started) }) : ht("Queued {time} by {trigger}", { time: at, trigger: trigger(r.trigger) }) : ownWords(r) ? ht("Started {time}, {caught}", { time: at, caught: trigger(r.trigger, r.started) }) : ht("Started {time} by {trigger}", { time: at, trigger: trigger(r.trigger) })}${
      !live() && r.finished ? h` · ${t("took {duration}", { duration: duration(runDuration(r)) })}` : ""}`.s;
    const again = !live() && r.kind === "backup" && src && !src.path.startsWith("inbox://");
    $("#actions").innerHTML = live()
      ? can(session, "backup") ? h`<button class="btn secondary" id="cancel">${icon("x")}${t("Cancel run")}</button>`.s : ""
      : h`${r.snapshot && (r.kind === "backup" || r.kind === "upload") ? h`<a class="btn secondary" href="#/snapshots/${encodeURIComponent(r.repo)}/${r.snapshot}">${icon("camera")}${t("Open snapshot")}</a>` : ""}
        ${again ? h`<button class="btn primary" id="again" ${can(session, "backup") ? "" : "disabled"}>${icon("play")}${t("Back up again")}</button>` : ""}
        ${!live() && r.kind === "copy" ? h`<button class="btn primary" id="copy-again" ${can(session, "backup") ? "" : "disabled"}>${icon("play")}${t("Copy now")}</button>` : ""}`.s;
    $("#copy-again")?.addEventListener("click", async () => {
      const x = await startCopy(r.repo);
      if (x) navigate(`runs/${x.runId}`);
    });
    $("#again")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget; // null after an await
      btn.disabled = true;
      try {
        const n = await api(`/api/sources/${encodeURIComponent(r.source)}/backup`, { method: "POST" });
        navigate(`runs/${n.runId}`);
      } catch (err) {
        toastError(err);
        btn.disabled = false;
      }
    });
    $("#cancel")?.addEventListener("click", async () => {
      try {
        await api(`/api/runs/${r.id}/cancel`, { method: "POST" });
        toast(t("Cancelling…"));
      } catch (e) {
        toastError(e);
      }
    });
  }

  function drawMain() {
    const r = state.run;
    const p = state.progress;
    if ((r.kind === "backup" || r.kind === "upload") && (live() || p)) return drawBackupProgress(p);
    const st = r.details?.stats;
    if (r.kind === "restore-test" && !live() && r.details?.restoreTest) return restoreTestMain($("#main"), r, { session });
    $("#main").innerHTML = h`<div class="run-main">
      ${state.status === "queued" ? h`<div class="notice info">${icon("clock")}<div>${ht("Waiting for the previous job on {repo} to finish.", { repo: h`<b>${r.to ?? r.repo}</b>` })}</div></div>`
        : r.kind === "copy" && live() ? ""
        : live() ? h`<div class="notice info">${icon("loader-circle", "spin")}<div>${r.summary ?? t("In progress…")}</div></div>` : summaryNotice(r, state.status)}
      ${st ? statsGrid(st) : ""}
      ${r.kind === "copy" && state.status !== "queued" ? copyMain(r, p, live()) : ""}
    </div>`.s;
  }

  function statsGrid(st) {
    return h`<div class="counters" style="grid-template-columns:1fr"><div class="grp four">
      <div><div class="v">${num(st.files)}</div><div class="l">${t("files")}</div></div>
      <div><div class="v">${bytes(st.bytes)}</div><div class="l">${t("total size")}</div></div>
      <div><div class="v">${bytes(st.newBytes)}</div><div class="l">${t("new data")}</div></div>
      <div><div class="v">${num(st.errors)}</div><div class="l">${t("read errors")}</div></div></div></div>`;
  }

  function drawBackupProgress(p) {
    p = p ?? {};
    const stage = state.status === "queued" ? "queued" : p.stage ?? "scan";
    const finished = !live();
    const pct = finished ? 100 : stage === "read" ? (p.bytesToRead ? Math.min(100, Math.floor((p.bytesRead / p.bytesToRead) * 100)) : 100) : stage === "write" || stage === "done" ? 100 : null;
    const remaining = (p.bytesToRead ?? 0) - (p.bytesRead ?? 0);
    const eta = speed && stage === "read" && remaining > 0 ? remaining / speed : null;
    const order = ["scan", "read", "upload", "write"];
    const idx = finished ? 4 : stage === "scan" ? 0 : stage === "read" ? 1 : 3;
    const stageInfo = [
      [t("Scan files"), tn("{n} file", "{n} files", p.filesTotal ?? 0)],
      [t("Read changed"), t("{done} of {total}", { done: bytes(p.bytesRead ?? 0), total: bytes(p.bytesToRead ?? 0) })],
      [t("Upload new chunks"), bytes(p.newBytes ?? 0)],
      [t("Write snapshot"), finished && state.run.snapshot ? state.run.snapshot.slice(0, 8) : "—"],
    ];
    $("#main").innerHTML = h`<div class="run-main">
      <div class="run-top">
        <div class="pct">${pct === null ? "…" : `${pct}%`}</div>
        <div class="of"><span>${t("{done} of {total}", { done: bytes(p.bytesRead ?? 0), total: bytes(p.bytesToRead ?? 0) })}</span><span class="muted">${tn("{n} file", "{n} files", p.filesTotal ?? 0)}</span></div>
        <div class="stats">
          <div class="stat"><div class="label">${t("Speed")}</div><div class="v">${speed && !finished ? t("{size}/s", { size: bytes(speed) }) : "—"}</div></div>
          <div class="stat"><div class="label">${t("ETA")}</div><div class="v">${eta !== null ? duration(eta) : finished ? t("done") : "—"}</div></div>
        </div>
      </div>
      <div class="bar ${pct === null ? "indeterminate" : ""}"><span style="width:${pct ?? 0}%;${finished && state.status === "ok" ? "background:var(--ok)" : ""}"></span></div>
      <div class="stages">${order.map((s, i) => {
        // "upload" runs alongside "read": both are active during the read pass.
        const done = i < idx && !(s === "upload" && idx === 1);
        const active = !finished && (i === idx || (s === "upload" && idx === 1));
        return h`<div class="stage ${done ? "done" : active ? "active" : ""}">
          <div class="mark"><span class="c">${done ? icon("check") : active ? icon("loader-circle", "spin") : i + 1}</span>${i < 3 ? raw('<span class="line"></span>') : ""}</div>
          <div class="name">${stageInfo[i][0]}</div><div class="val">${stageInfo[i][1]}</div>
          <div class="st">${done ? t("Done") : active ? t("In progress") : stage === "queued" ? t("Queued") : t("Waiting")}</div></div>`;
      })}</div>
      <div class="counters">
        <div class="grp"><div class="head">${t("Files")}</div>
          <div><div class="v">${num(p.filesNew ?? 0)}</div><div class="l">${t("new")}</div></div>
          <div><div class="v">${num(p.filesChanged ?? 0)}</div><div class="l">${t("changed")}</div></div>
          <div><div class="v">${num(p.filesUnchanged ?? 0)}</div><div class="l">${t("unchanged")}</div></div></div>
        <div class="grp two"><div class="head">${t("Chunks")}</div>
          <div><div class="v">${num(p.chunksNew ?? 0)}</div><div class="l">${t("new")}</div></div>
          <div><div class="v">${num(p.chunksReused ?? 0)}</div><div class="l">${t("reused")}</div></div></div>
      </div>
      ${finished && state.run.summary ? h`<div style="margin-top:20px">${summaryNotice(state.run, state.status)}</div>` : ""}
    </div>`.s;
  }

  function drawErrors() {
    if (state.run.kind === "restore-test") return restoreTestProblems($("#errors"), state.run);
    const errs = state.run.details?.errors ?? [];
    $("#errors").innerHTML = errs.length
      ? h`<h2 class="section">${t("Files that could not be read")} <span class="muted">${errs.length}</span></h2>
        <div class="card"><div class="table-wrap"><table class="t"><thead><tr><th>${t("Path")}</th><th>${t("Error")}</th><th></th></tr></thead>
        <tbody>${errs.map((e) => h`<tr><td class="mono">${e.path || "/"}</td><td class="mono muted">${e.error}</td>
          <td class="right nowrap">${state.run.source && e.path && can(session, "admin") ? h`<button class="btn secondary sm" data-exclude="${e.path}">${icon("plus")}${t("Add exclude")}</button>` : ""}
            ${e.path ? h`<button class="btn ghost sm" data-copy-path="${e.path}">${icon("copy")}${t("Copy path")}</button>` : ""}</td></tr>`)}</tbody></table></div></div>
        <div class="notice info" style="margin-top:12px">${icon("info")}<div>${t("Files the source user cannot read are skipped, the rest of the snapshot is saved. Give read access to them or exclude them from the source.")}</div></div>`.s
      : "";
    $("#errors").querySelectorAll("[data-copy-path]").forEach((b) => (b.onclick = () => copyText(`/${b.dataset.copyPath}`.replace(/^\/\//, "/"))));
    $("#errors").querySelectorAll("[data-exclude]").forEach((b) => (b.onclick = async () => {
      const pattern = `/${b.dataset.exclude}`;
      try {
        await api(`/api/sources/${encodeURIComponent(state.run.source)}/exclude`, { method: "POST", body: { pattern } });
        toast(ht("Excluded {pattern} from {source}; the next backup skips it", { pattern: h`<span class="mono">${pattern}</span>`, source: state.run.source }), "ok");
        b.disabled = true;
        b.innerHTML = h`${icon("check")}${t("Excluded")}`.s;
      } catch (e) {
        toastError(e);
      }
    }));
  }

  function drawLog() {
    const box = $("#log");
    const lines = state.log;
    $("#pause").hidden = !live(); // a finished log does not move: nothing to pause
    $("#log-state").innerHTML = live() ? (paused ? t("Paused") : h`<span style="color:var(--info)">●</span> ${t("Following new lines")}`.s) : tn("{n} line", "{n} lines", lines.length);
    box.innerHTML = lines.length
      ? lines.map((l, i) => h`<div class="line ${i === lines.length - 1 && live() ? "last" : ""} ${/^(Cannot|Failed)/.test(l.text) ? "fail" : ""}"><span class="t">${clock(l.t)}:${new Date(l.t).getSeconds().toString().padStart(2, "0")}</span><span class="s">${l.stage}</span><span class="x">${l.text}</span></div>`.s).join("")
      : h`<span class="muted">${t("No log lines.")}</span>`.s;
    if (live() && !paused) box.scrollTop = box.scrollHeight;
  }

  /** After a backup: what retention removed, and when that space comes back. */
  function drawAfter() {
    const r = state.run;
    const box = $("#after");
    const forgotten = r.details?.forgotten;
    box.hidden = live() || r.kind !== "backup" || !r.snapshot || !src?.retention;
    if (box.hidden) return;
    const rules = Object.entries(src.retention).map(([k, v]) => `${k} ${v}`).join(", ");
    box.innerHTML = h`<b style="font-weight:600">${t("What happened after")}</b>
      <div class="after-row"><span class="stage-ic ok">${icon("check")}</span><div><div>${forgotten?.length ? tn("Retention removed {n} snapshot", "Retention removed {n} snapshots", forgotten.length) : t("Retention kept every snapshot")}</div><div class="muted small">${t("Policy: keep {rules}", { rules })}</div></div></div>
      ${forgotten?.length && repoInfo ? h`<div class="after-row"><span class="stage-ic">${icon("clock")}</span><div><div>${t("Their space is freed by the next prune")}</div><div class="muted small">${repoInfo.prune ? t("{repo} prunes: {when}", { repo: r.repo, when: cronText(repoInfo.prune) }) : t("{repo} has no prune schedule: run Prune from Repositories", { repo: r.repo })}</div></div></div>` : ""}`.s;
  }

  function drawDetails() {
    const r = state.run;
    const host = src ? (src.path.startsWith("ssh://") ? src.path.replace(/^ssh:\/\/(?:[^@/]+@)?([^/:]+).*$/, "$1") : src.path.startsWith("client://") ? src.path.replace(/^client:\/\/([^/]+).*$/, "$1") : src.path.startsWith("inbox://") ? null : t("this server")) : null;
    const rows = [
      r.source && [t("Source"), h`<a href="#/sources/${encodeURIComponent(r.source)}">${r.source}</a>`],
      src && [t("Path"), h`<span class="mono small" style="word-break:break-all">${src.path}</span>`],
      [t("Repository"), h`<a href="#/repositories">${r.repo}</a>`],
      r.to && [t("Copied to"), h`<a href="#/snapshots?repo=${encodeURIComponent(r.to)}">${r.to}</a>`],
      host && [t("Host"), h`<span class="mono small">${host}</span>`],
      [t("Run"), h`<span class="mono small">#${r.id}</span>`],
      r.snapshot && [t("Snapshot"), h`<a class="mono small" href="#/snapshots/${encodeURIComponent(r.repo)}/${r.snapshot}">${r.snapshot.slice(0, 8)}</a>`],
      src?.command && [t("Command"), h`<span class="mono small" style="word-break:break-all">${src.command.text}</span>`],
      src && [t("Retention"), src.retention ? h`<span class="tag">${t("On")}</span>` : h`<span class="muted">${t("Off")}</span>`],
    ].filter(Boolean);
    $("#details").innerHTML = h`<b style="font-weight:600">${t("Details")}</b>
      <dl class="kv" style="margin-top:14px">${rows.map(([k, v]) => h`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
      ${r.kind === "restore-test" ? restoreTestProves(r) : ""}`.s;
  }

  /** Before → Backup → After, each with its time, exit code and the end of its output. */
  function drawStages() {
    const stages = state.run.details?.stages ?? [];
    const box = $("#stages");
    // Without a Before or After the list would repeat the summary; a failed dump gets its own card.
    const hooked = stages.some((x) => x.stage !== "backup");
    const dump = state.run.status === "error" ? state.run.details?.command : null;
    if (live() || (!hooked && !dump)) return (box.innerHTML = "");
    const dumpCard = dump ? h`<div class="card pad stack" style="margin-bottom:20px"><b style="font-weight:600">${t("Dump")}</b>
      <div class="notice danger">${icon("circle-x")}<div><b>${t("Failed: {error}", { error: dump.error ?? state.run.summary ?? "" })}</b>${dump.advice ? h`<div>${dump.advice}</div>` : ""}</div></div>
      <div class="test-stats"><div><span class="muted small">${t("Exit code")}</span><b class="mono">${dump.exitCode ?? "—"}</b></div><div><span class="muted small">${t("Output")}</span><b class="mono">${bytes(dump.bytes ?? 0)}</b></div><div><span class="muted small">${t("Took")}</span><b class="mono">${(dump.durationMs ?? 0) < 10000 ? t("{s}s", { s: ((dump.durationMs ?? 0) / 1000).toFixed(1) }) : duration(dump.durationMs / 1000)}</b></div></div>
      ${dump.stderr ? h`<div><b class="small">${t("Errors (stderr)")}</b><pre class="code pre" style="white-space:pre-wrap;overflow-wrap:anywhere">${dump.stderr}</pre></div>` : ""}
      <div class="small muted">${icon("info")} ${t("No snapshot was made. The previous one is kept.")}</div></div>` : "";
    if (!hooked) return (box.innerHTML = dumpCard.s);
    const label = { before: t("Before"), backup: t("Backup"), after: t("After") };
    const where = src?.path?.startsWith("ssh://") ? src.path.replace(/^ssh:\/\/(?:[^@/]+@)?([^/:]+).*$/, "$1") : null;
    box.innerHTML = h`<div class="card stages-card" style="margin-bottom:20px"><div class="card-head" style="font-weight:400"><div><b style="font-weight:600;display:block">${t("Stages")}</b><span class="muted small">${where ? t("In the order they ran on {host}", { host: where }) : t("In the order they ran")}</span></div></div>
      ${stages.map((x) => {
        const ok = x.status === "ok";
        const bad = x.status === "error";
        return h`<div class="stage-row">
          <span class="stage-ic ${ok ? "ok" : bad ? "bad" : "warn"}">${icon(ok ? "check" : bad ? "x" : "triangle-alert")}</span>
          <div class="stage-body">
            <div class="stage-top"><b>${label[x.stage] ?? x.stage}${x.retry ? h` <span class="muted small">${t("run again")}</span>` : ""}</b>${badge(ok ? "ok" : bad ? (x.stage === "backup" ? "error" : "failed") : x.status)}
              <span class="grow"></span><span class="mono small muted">${clock(x.startedAt)}:${new Date(x.startedAt).getSeconds().toString().padStart(2, "0")}</span><span class="mono small" style="min-width:44px;text-align:right">${duration(Math.max(1, Math.round(x.durationMs / 1000)))}</span></div>
            ${x.command ? h`<div class="stage-cmd"><span class="mono small"><span class="muted">$</span> ${x.command}</span><span class="small ${x.exitCode ? "bad-text" : "muted"}">${x.timedOut ? t("timed out") : x.exitCode === null || x.exitCode === undefined ? "" : t("exit code {n}", { n: x.exitCode })}</span></div>` : ""}
            ${x.stage === "backup" ? h`<div class="small">${x.error ?? x.summary ?? (state.run.details?.afterFailed ? String(state.run.summary ?? "").split(" · ").slice(1).join(" · ") : state.run.summary) ?? ""}</div>` : x.output ? h`<pre class="code pre">${x.output}</pre>` : x.error ? h`<div class="small bad-text">${x.error}</div>` : ""}
          </div></div>`;
      })}</div>${dumpCard}`.s;
  }

  /** After failed, the snapshot is saved: the service may still be down. Steps, and Run After command again. */
  let retry = null;
  function drawBanner() {
    const d = state.run.details ?? {};
    const box = $("#banner");
    if (state.run.kind === "restore-test") {
      box.innerHTML = live() ? "" : restoreTestBanner(state.run, { session }).s;
      box.querySelector("[data-rt-again]")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget; // null after an await
        btn.disabled = true;
        const r = await startRestoreTest(state.run.repo);
        if (r) location.hash = `#/runs/${r.runId}`;
        else btn.disabled = false;
      });
      return;
    }
    if (!d.afterFailed || live()) return (box.innerHTML = "");
    const stages = d.stages ?? [];
    const after = stages.filter((x) => x.stage === "after").at(-1);
    const before = stages.find((x) => x.stage === "before");
    if (d.afterRecovered && after?.status === "ok")
      return (box.innerHTML = h`<div class="notice ok" style="margin-bottom:20px">${icon("circle-check")}<div>${t("The After command worked when run again at {time}. The run stays a warning in the history.", { time: clock(d.afterRecovered) })}</div></div>`.s);
    const out = `${after?.output ?? ""}\n${after?.error ?? ""}`;
    const port = /(?:port|:)(\d{2,5})\b[^\n]*(?:already allocated|already in use)|(?:already allocated|already in use)[^\n]*?:(\d{2,5})\b/i.exec(out);
    const steps = [
      ...(port ? [[t("Free port {port}. See what holds it:", { port: port[1] ?? port[2] }), `docker ps --filter publish=${port[1] ?? port[2]}`]] : []),
      [d.hasBefore ? t("Start {source} again:", { source: state.run.source }) : t("Run the After command:"), after?.command ?? ""],
    ];
    const sinceMin = before ? Math.round((Date.now() - Date.parse(before.startedAt)) / 1000) : 0;
    const client = src?.path?.startsWith("client://");
    box.innerHTML = h`<div class="notice warn big-notice after-banner" style="margin-bottom:20px">${icon("triangle-alert")}<div class="stack" style="gap:12px;min-width:0;flex:1">
      <div><b style="font-size:var(--text-lg)">${d.hasBefore ? t("After command failed: {source} may still be stopped", { source: state.run.source }) : t("After command failed: {source}", { source: state.run.source })}</b>
        <div>${state.run.snapshot
          ? before ? t("Stopped since {time}, {ago}. The backup itself is saved.", { time: clock(before.startedAt), ago: duration(sinceMin) }) : t("The backup itself is saved.")
          : h`<b>${t("The backup failed too: no snapshot was made.")}</b> ${d.hasBefore ? t("Start {source} first, then back up again.", { source: state.run.source }) : t("Fix the cause, then back up again.")}`}</div></div>
      ${steps.map(([l, cmd], i) => h`<div class="after-step"><span>${steps.length > 1 ? `${i + 1}. ` : ""}${l}</span><div class="code wrap" style="padding-right:56px;background:var(--surface)">${cmd}<button class="btn ghost sm icon copy" data-copy="${cmd}" aria-label="${t("Copy")}">${icon("copy")}</button></div>
        ${i === steps.length - 1 && can(session, "admin") && !client ? h`<button class="btn primary" id="after-again" ${retry === "running" ? "disabled" : ""}>${icon(retry === "running" ? "loader-circle" : "rotate-cw", retry === "running" ? "spin" : "")}${t("Run After command again")}</button>` : ""}</div>`)}
      ${retry === "running" ? h`<div class="small muted">${t("Running the After command…")}</div>`
        : retry?.error && !retry.stage ? h`<div class="small">${t("Arca could not reach the machine: {error}. Run the command there by hand.", { error: retry.error })}</div>`
        : retry?.status === "error" ? h`<div class="small"><b>${t("It failed again:")}</b><pre class="code pre" style="background:var(--surface)">${retry.output || retry.error}</pre></div>` : ""}
      ${client ? h`<div class="small muted">${t("The After command of a client source runs on the client: run it there.")}</div>` : ""}
    </div></div>`.s;
    box.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    $("#after-again")?.addEventListener("click", async () => {
      retry = "running";
      drawBanner();
      try {
        retry = await api(`/api/runs/${state.run.id}/after`, { method: "POST" });
      } catch (e) {
        retry = { error: e.message };
      }
      const full = await api(`/api/runs/${id}`).catch(() => null);
      if (full) state.run = full;
      drawAll();
    });
  }

  function drawAll() {
    drawBanner();
    drawStages();
    drawHead();
    drawMain();
    drawErrors();
    drawLog();
    drawAfter();
    drawDetails();
  }

  function sampleSpeed(p) {
    if (!p || p.stage !== "read") return;
    const now = performance.now();
    if (lastSample && now > lastSample.t) {
      const v = ((p.bytesRead - lastSample.b) * 1000) / (now - lastSample.t);
      if (v >= 0) speed = speed === null ? v : speed * 0.7 + v * 0.3;
    }
    lastSample = { t: now, b: p.bytesRead };
  }

  drawAll();
  if (live()) {
    es = new EventSource(`/api/runs/${id}/events`);
    es.addEventListener("init", (e) => {
      const d = JSON.parse(e.data);
      state = { run: d.run, status: d.status, progress: d.progress, log: d.log };
      drawAll();
    });
    es.addEventListener("state", (e) => {
      state.status = JSON.parse(e.data).status;
      drawHead();
      drawMain();
    });
    es.addEventListener("progress", (e) => {
      state.progress = JSON.parse(e.data).progress;
      sampleSpeed(state.progress);
      drawMain();
    });
    es.addEventListener("log", (e) => {
      state.log.push(JSON.parse(e.data).line);
      if (state.log.length > 1000) state.log.shift();
      drawLog();
    });
    es.addEventListener("done", async () => {
      es.close();
      const full = await api(`/api/runs/${id}`).catch(() => null);
      if (full) state = { run: full, status: full.status, progress: state.progress, log: full.log ?? state.log };
      else state.status = "ok";
      drawAll();
    });
  }
  return () => es?.close();
}

/** A finished run in words: a headline by kind and status, the server's summary under it. */
function summaryNotice(r, status) {
  const head =
    status === "error" ? (r.kind === "check" ? t("The check found problems") : t("The run failed"))
    : status === "warning" ? t("Finished with warnings")
    : status === "cancelled" ? t("Cancelled")
    : r.kind === "backup" || r.kind === "upload" ? (r.snapshot ? t("Snapshot {id} saved", { id: String(r.snapshot).slice(0, 8) }) : t("Backup finished"))
    : r.kind === "check" ? t("The repository is fine")
    : r.kind === "prune" ? t("Prune finished")
    : r.kind === "copy" ? t("The copy is up to date")
    : t("Finished");
  const cls = status === "error" ? "danger" : status === "warning" ? "warn" : status === "ok" ? "ok" : "info";
  return h`<div class="notice ${cls}">${icon(status === "ok" ? "circle-check" : status === "error" ? "circle-x" : "info")}<div style="min-width:0"><b style="font-weight:500">${head}</b>${r.summary ? h`<div class="small" style="overflow-wrap:anywhere">${r.summary}</div>` : ""}</div></div>`;
}
