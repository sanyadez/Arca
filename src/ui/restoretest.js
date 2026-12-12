// Restore test, shared by Repositories, a source's page and a run: the card row, the settings dialog, starting a test.
import { api, badge, bytes, can, copyText, cronText, h, ht, icon, modal, num, raw, rel, t, tn, toast, toastError, when, zoneNote } from "./lib.js";

const GiB = 1024 ** 3;
const FILES = [50, 100, 200, 500, 1000];
const SIZES = [1, 5, 10, 50, 100].map((n) => n * GiB);
export const DAYS = () => [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")];

export const dayOf = (n) => t("Day {n}", { n });

/** A cron expression of the restore test as the form's fields, or null for anything else. */
export function parseSchedule(expr) {
  const [mi, ho, dom, mon, dow] = String(expr ?? "").trim().split(/\s+/);
  const num = (x) => /^\d+$/.test(x ?? "");
  if (!num(mi) || !num(ho) || mon !== "*") return null;
  const time = `${String(ho).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
  if (num(dom) && dow === "*" && Number(dom) <= 28) return { every: "monthly", day: Number(dom), time };
  if (dom === "*" && /^[0-6]$/.test(dow)) return { every: "weekly", day: Number(dow), time };
  if (dom === "*" && dow === "*") return { every: "daily", day: 1, time };
  return null;
}
export function toCron({ every, day, time }) {
  const [hh, mm] = time.split(":").map(Number);
  return every === "monthly" ? `${mm} ${hh} ${day} * *` : every === "weekly" ? `${mm} ${hh} * * ${day}` : `${mm} ${hh} * * *`;
}

/** The "Restore test" line of a repository card. */
export function restoreTestRow(r, { isAdmin }) {
  const rt = r.restoreTest ?? {};
  const last = r.lastRestoreTest;
  const label = h`${icon("archive-restore")}<b class="rl">${t("Restore test")}</b>`;
  if (!rt.enabled && !last)
    return h`<div class="rrow">${label}<span class="mono small">${t("Off")}</span>${isAdmin ? h`<button type="button" class="linkish" data-rt-settings="${r.name}">${t("Set up")}</button>` : ""}</div>`;
  return h`<div class="rrow">${label}<span class="mono small">${rt.enabled ? cronText(rt.schedule) : t("Off")}</span>
    ${last ? h`<span class="muted small">· ${ht("last {when}", { when: when(last.finished ?? last.started) })}</span> ${rtUnfinished(last) ? h`<span class="badge warning"><span class="dot"></span>${t("Not finished")}</span>` : badge(last.status)}` : h`<span class="muted small">· ${t("never ran")}</span>`}
    ${r.restoreTestOverdue ? h`<span class="badge warning"><span class="dot"></span>${t("Overdue")}</span>` : ""}</div>`;
}

/** The last restore test stopped or did not start, and found no damage before that: not a sign of lost data. */
export const rtUnfinished = (last) => last?.status === "error" && !last.errors;

/** The strip under a card whose last restore test failed (red) or did not finish (yellow). */
export function restoreTestFailed(r) {
  const last = r.lastRestoreTest;
  if (last?.status !== "error") return "";
  const warn = rtUnfinished(last);
  const text = last.noSpace ? t("The last restore test did not start: not enough space")
    : warn && last.incomplete ? t("Stopped: {why}. No damage found. Test again when the storage works.", { why: last.incomplete })
    : warn ? t("The last restore test did not start: {why}", { why: last.summary ?? "" })
    : last.incomplete ? tn("{n} damaged file found before the restore test stopped", "{n} damaged files found before the restore test stopped", last.errors)
    : last.mismatched ? t("{n} of {total} files did not match their snapshot", { n: last.mismatched, total: last.picked }) : last.summary;
  return h`<a class="rt-fail ${warn ? "warn" : ""}" href="#/runs/${last.id}">${icon(warn ? "triangle-alert" : "circle-x")}<span class="grow">${text}</span><span class="nowrap">${t("View run")} ${icon("chevron-right")}</span></a>`;
}

/** Start a restore test (with the form's values, or the saved ones). */
export async function startRestoreTest(name, over) {
  try {
    const r = await api(`/api/repos/${encodeURIComponent(name)}/restore-test`, { method: "POST", body: over ?? {} });
    toast(ht("Restore test of {name} queued · {link}", { name, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
    return r;
  } catch (e) {
    toastError(e);
    return null;
  }
}

/** The settings dialog of a repository's restore test. sources: [{name}] of the repository. */
export async function restoreTestSettings(repo, sources, { isAdmin = true } = {}) {
  const rt = repo.restoreTest ?? {};
  const s3 = /^s3(\+https?)?:\/\//.test(repo.url);
  const sched = parseSchedule(rt.schedule) ?? { every: "custom", day: 1, time: "07:00" };
  const included = new Set(rt.sources ?? sources.map((x) => x.name));
  const st = {
    enabled: !!rt.enabled,
    every: sched.every,
    timeBad: false,
    day: sched.day,
    time: sched.time,
    cron: rt.schedule ?? "0 7 1 * *",
    mode: rt.mode ?? "sample",
    files: rt.files ?? 200,
    maxBytes: rt.maxBytes ?? 5 * GiB,
    dir: rt.dir ?? "",
    pick: sources.every((x) => included.has(x.name)) ? "all" : "selected",
    on: Object.fromEntries(sources.map((x) => [x.name, included.has(x.name)])),
    est: null,
  };
  // Channels that are on and get "Restore test failed": none means nobody hears of a failed test.
  const chans = isAdmin ? await api("/api/notifications").then((d) => d.channels, () => null) : null;
  const unheard = () => !!chans && !chans.some((c) => c.enabled && c.events.includes("restore-test-failed"));
  const chosen = () => sources.filter((x) => st.pick === "all" || st.on[x.name]).map((x) => x.name);
  const values = () => ({ mode: st.mode, files: st.files, maxBytes: st.maxBytes, ...(st.dir.trim() ? { dir: st.dir.trim() } : {}), sources: st.pick === "all" ? "all" : chosen() });
  const schedule = () => (st.every === "custom" ? st.cron.trim() : toCron(st));
  let m = null;
  let estTimer = null;
  let estSeq = 0;

  const scheduleNote = () => {
    let next = "";
    try {
      next = st.enabled ? cronText(schedule()) : t("The schedule is off");
    } catch {}
    return h`${zoneNote() ? `${zoneNote()} · ` : ""}${next}. ${t("It waits if a backup or check is running.")}`;
  };
  const fullNote = () => {
    const e = st.est;
    if (!e) return "";
    const whole = e.sources.reduce((a, x) => a + x.size, 0);
    const fits = e.free === null || e.free >= whole;
    return h`${tn("All files of {n} source, {size}.", "All files of {n} sources, {size}.", e.sources.length, { size: bytes(whole) })}${fits ? "" : h`<div class="warn-text rt-nofit">${icon("triangle-alert")}${t("Does not fit into the temporary folder: {free} free", { free: bytes(e.free) })}</div>`}`;
  };
  const fullFits = () => {
    const e = st.est;
    if (!e) return true;
    const whole = e.sources.reduce((a, x) => a + x.size, 0);
    return e.free === null || e.free >= whole;
  };
  // Before the estimate comes, or when it fails, the note says it without a number (never "…").
  const dlText = () =>
    st.est && !st.est.failed
      ? t("Each test downloads up to {size} from the storage. Providers may charge for downloads: check your plan.", { size: bytes(st.est.need) })
      : t("Each test downloads the sampled files from the storage, up to the size limit per source. Providers may charge for downloads: check your plan.");
  const spaceLine = () => {
    const e = st.est;
    if (!e) return h`<span class="muted small">${t("Checking the folder…")}</span>`;
    if (e.dirProblem) return h`<span class="err-text small">${icon("triangle-alert")}<span>${e.dirProblem}</span></span>`;
    const free = e.free === null ? t("free space unknown") : t("{free} free", { free: bytes(e.free) });
    return h`<span class="${e.enough ? "ok-text" : "err-text"} small" style="display:inline-flex;gap:6px;align-items:center">${icon(e.enough ? "circle-check" : "triangle-alert")}<span>${t("{free} · this test needs up to {need}", { free, need: bytes(e.need) })}</span></span>`;
  };
  const body = () => h`<div class="rt-form">
    <div class="rt-toggle"><div><b>${t("Test restores on a schedule")}</b><div class="muted small">${t("Restores files into a temporary folder and compares them.")}</div></div>
      <label class="switch"><input type="checkbox" id="rt-on" aria-label="${t("Test restores on a schedule")}" ${st.enabled ? raw("checked") : ""} ${isAdmin ? "" : raw("disabled")} /></label></div>
    ${st.enabled && unheard() ? h`<div class="notice warn" id="rt-unheard">${icon("triangle-alert")}<div>${ht("No channel gets “Restore test failed”: a failed test is seen only here. {link}", { link: h`<a href="#/settings/notifications">${chans.length ? t("Add the event to a channel") : t("Add a channel")}</a>` })}</div></div>` : ""}
    <div class="field"><label>${t("Schedule")}</label>
      <div class="rt-sched">
        <select class="input big" id="rt-every" aria-label="${t("How often")}">${[["monthly", t("Monthly|schedule")], ["weekly", t("Weekly|schedule")], ["daily", t("Daily|schedule")], ["custom", t("Custom (cron)")]].map(([v, l]) => h`<option value="${v}" ${st.every === v ? raw("selected") : ""}>${l}</option>`)}</select>
        ${st.every === "monthly" ? h`<select class="input big" id="rt-day" aria-label="${t("Day")}">${Array.from({ length: 28 }, (_, i) => i + 1).map((d) => h`<option value="${d}" ${st.day === d ? raw("selected") : ""}>${dayOf(d)}</option>`)}</select>` : ""}
        ${st.every === "weekly" ? h`<select class="input big" id="rt-day" aria-label="${t("Day")}">${DAYS().map((d, i) => h`<option value="${i}" ${st.day === i ? raw("selected") : ""}>${d}</option>`)}</select>` : ""}
        ${st.every === "custom" ? h`<input class="input big mono" id="rt-cron" value="${st.cron}" aria-label="${t("Cron expression")}" />` : h`<input class="input big mono" id="rt-time" type="time" value="${st.time}" aria-label="${t("Time")}" />`}
      </div>
      <div class="small err-text" id="rt-time-err" ${st.timeBad && st.every !== "custom" ? "" : raw("hidden")}>${t("Set a time as HH:MM")}</div>
      <div class="muted small" id="rt-sched-note" style="margin-top:6px">${scheduleNote()}</div></div>
    <div class="field"><label>${t("What to restore")}</label>
      <div class="rt-opts">
        <label class="rt-opt ${st.mode === "sample" ? "on" : ""}"><input type="radio" name="rt-mode" value="sample" ${st.mode === "sample" ? raw("checked") : ""} /><div class="grow"><b>${t("Random sample")}</b><div class="muted small">${t("New random files from the newest snapshot of each source, every time.")}</div>
          ${st.mode === "sample" ? h`<div class="rt-limits"><div class="field"><label for="rt-files">${t("Files per source")}</label><select class="input big mono" id="rt-files">${FILES.map((n) => h`<option value="${n}" ${st.files === n ? raw("selected") : ""}>${n}</option>`)}${FILES.includes(st.files) ? "" : h`<option value="${st.files}" selected>${st.files}</option>`}</select></div>
            <div class="field"><label for="rt-size">${t("Size limit per source")}</label><select class="input big mono" id="rt-size">${SIZES.map((n) => h`<option value="${n}" ${st.maxBytes === n ? raw("selected") : ""}>${bytes(n)}</option>`)}${SIZES.includes(st.maxBytes) ? "" : h`<option value="${st.maxBytes}" selected>${bytes(st.maxBytes)}</option>`}</select></div></div>` : ""}</div></label>
        <label class="rt-opt ${st.mode === "full" ? "on" : ""} ${fullFits() ? "" : "off"}"><input type="radio" name="rt-mode" value="full" ${st.mode === "full" ? raw("checked") : ""} ${fullFits() ? "" : raw("disabled")} /><div class="grow"><b>${t("Whole newest snapshot")}</b><div class="muted small" id="rt-full-note">${fullNote()}</div></div></label>
      </div></div>
    <div class="field"><label>${t("Sources")}</label>
      ${sources.length
        ? h`<div class="seg wide rt-seg"><button type="button" class="${st.pick === "all" ? "on" : ""}" data-pick="all">${t("All sources")}</button><button type="button" class="${st.pick === "selected" ? "on" : ""}" data-pick="selected">${t("Selected · {n} of {total}", { n: chosen().length, total: sources.length })}</button></div>
          ${st.pick === "selected" ? h`<div class="rt-sources">${sources.map((x) => h`<label class="check"><input type="checkbox" data-src="${x.name}" ${st.on[x.name] ? raw("checked") : ""} /> <span>${x.name}</span>${st.on[x.name] ? "" : h` <span class="tag">${t("Skip")}</span>`}</label>`)}</div>
            <div class="muted small">${t("Unticked = Skip, the same setting as on the page of the source.")}</div>
            ${chosen().length ? "" : h`<div class="small err-text">${t("Pick at least one source")}</div>`}` : ""}`
        : h`<div class="muted small">${t("No sources back up into this repository yet: the test has nothing to restore.")}</div>`}</div>
    <div class="field"><label for="rt-dir">${t("Temporary folder")}</label><input class="input big mono" id="rt-dir" value="${st.dir}" placeholder="${st.est?.dir ?? ""}" spellcheck="false" />
      <div id="rt-space" style="margin-top:6px">${spaceLine()}</div>
      <div class="muted small">${t("Arca makes a folder of its own inside it for each test (mode 700) and removes it afterwards, also when the test fails. The folder must be empty and outside sources and repositories.")}</div></div>
    ${s3 ? h`<div class="notice warn">${icon("cloud")}<div id="rt-dl">${dlText()}</div></div>` : ""}
    <div class="notice info">${icon("info")}<div>${t("Files are compared with what the snapshot recorded: content (chunk hashes), size, permissions and modified time. Not with the live folder: it has changed since. A database dump is checked as a file, it is not loaded into a database.")}</div></div>
  </div>`;

  const redraw = () => {
    if (!m) return;
    const b = m.querySelector(".m-body");
    const top = b.scrollTop;
    st.timeBad = false; // the field is drawn again with the last good time
    b.innerHTML = body().s;
    b.scrollTop = top;
    wire();
  };
  const estimate = () => {
    clearTimeout(estTimer);
    estTimer = setTimeout(async () => {
      const seq = ++estSeq;
      const v = values();
      const q = new URLSearchParams({ mode: "sample", files: String(v.files), maxBytes: String(v.maxBytes), sources: v.sources === "all" ? "all" : v.sources.join(","), ...(v.dir ? { dir: v.dir } : {}) });
      try {
        const e = await api(`/api/repos/${encodeURIComponent(repo.name)}/restore-test/estimate?${q}`);
        if (seq !== estSeq) return;
        st.est = e;
        if (st.mode === "sample") {
          const sp = m?.querySelector("#rt-space");
          if (sp) sp.innerHTML = spaceLine().s;
          const dl = m?.querySelector("#rt-dl");
          if (dl) dl.textContent = dlText();
          const fn = m?.querySelector("#rt-full-note");
          if (fn) fn.innerHTML = fullNote().s;
          const full = m?.querySelector('input[value="full"]');
          if (full) (full.disabled = !fullFits()), full.closest(".rt-opt").classList.toggle("off", !fullFits());
        } else redraw();
      } catch (e) {
        if (seq !== estSeq) return;
        st.est = { dirProblem: e.message, sources: [], need: 0, free: null, enough: false, failed: true };
        const sp = m?.querySelector("#rt-space");
        if (sp) sp.innerHTML = spaceLine().s;
        const dl = m?.querySelector("#rt-dl");
        if (dl) dl.textContent = dlText();
      }
    }, 250);
  };
  const wire = () => {
    const q = (s) => m.querySelector(s);
    q("#rt-on")?.addEventListener("change", (e) => {
      st.enabled = e.target.checked;
      redraw(); // the schedule note, and whether any channel hears of a failure
    });
    q("#rt-every")?.addEventListener("change", (e) => {
      st.every = e.target.value;
      st.day = st.every === "monthly" ? 1 : st.every === "weekly" ? 1 : st.day;
      redraw();
    });
    q("#rt-day")?.addEventListener("change", (e) => ((st.day = Number(e.target.value)), (q("#rt-sched-note").innerHTML = scheduleNote().s)));
    q("#rt-time")?.addEventListener("change", (e) => {
      // An empty or partial time is not saved as the old one without a word: Save waits for a valid time.
      st.timeBad = !/^\d\d:\d\d$/.test(e.target.value);
      if (!st.timeBad) st.time = e.target.value;
      q("#rt-time-err").hidden = !st.timeBad;
      q("#rt-sched-note").innerHTML = scheduleNote().s;
      gate();
    });
    q("#rt-cron")?.addEventListener("input", (e) => (st.cron = e.target.value));
    m.querySelectorAll('input[name="rt-mode"]').forEach((r) => r.addEventListener("change", (e) => ((st.mode = e.target.value), redraw())));
    q("#rt-files")?.addEventListener("change", (e) => ((st.files = Number(e.target.value)), estimate()));
    q("#rt-size")?.addEventListener("change", (e) => ((st.maxBytes = Number(e.target.value)), estimate()));
    m.querySelectorAll("[data-pick]").forEach((b) => (b.onclick = () => ((st.pick = b.dataset.pick), redraw(), estimate())));
    m.querySelectorAll("[data-src]").forEach((c) => c.addEventListener("change", () => ((st.on[c.dataset.src] = c.checked), redraw(), estimate())));
    q("#rt-dir")?.addEventListener("input", (e) => ((st.dir = e.target.value), estimate()));
    gate();
  };
  /** Save needs a valid time; Save and Test restore now need at least one source. */
  const gate = () => {
    const none = !sources.length || !chosen().length;
    const save = m.querySelector(".m-foot .btn.primary");
    const test = m.querySelector(".m-foot .m-left");
    if (save) save.disabled = none || (st.timeBad && st.every !== "custom");
    if (test) test.disabled = none;
  };

  const save = async (_m, done, btn) => {
    btn.disabled = true;
    try {
      const restoreTest = { enabled: st.enabled, schedule: schedule(), mode: st.mode, files: st.files, maxBytes: st.maxBytes, ...(st.dir.trim() ? { dir: st.dir.trim() } : {}) };
      const restoreTestSources = Object.fromEntries(sources.map((x) => [x.name, st.pick === "all" || !!st.on[x.name]]));
      await api(`/api/repos/${encodeURIComponent(repo.name)}`, { method: "PUT", body: { restoreTest, restoreTestSources } });
      toast(st.enabled ? t("Restore test of {name}: {when}", { name: repo.name, when: cronText(schedule()) }) : t("Restore test of {name} is off", { name: repo.name }), "ok");
      done(true);
    } catch (e) {
      btn.disabled = false;
      toastError(e);
    }
  };
  const testNow = async (_m, done, btn) => {
    btn.disabled = true;
    const r = await startRestoreTest(repo.name, values());
    if (r) done("started");
    else btn.disabled = false;
  };
  return modal({
    title: h`<div><div>${t("Restore test")}</div><div class="muted small" style="font-weight:400;margin-top:2px">${repo.name} · ${repo.url}</div></div>`,
    body: body(),
    actions: isAdmin
      ? [
          { label: t("Test restore now"), kind: "secondary", icon: "archive-restore", left: true, onClick: testNow },
          { label: t("Save"), kind: "primary", icon: "check", onClick: save },
        ]
      : [],
    cancel: isAdmin ? t("Cancel") : t("Close"),
    onMount: (el) => {
      m = el;
      m.classList.add("bs", "rt-modal");
      m.querySelector(".m-left")?.insertAdjacentHTML("afterend", h`<span class="muted small rt-hint">${t("Uses the settings above, does not save them")}</span>`.s);
      wire();
      estimate();
    },
  });
}

/** The "Last restore test" card of a source. */
export function sourceRestoreTestCard(d, { session }) {
  const rt = d.restoreTest;
  if (!rt) return "";
  const isAdmin = can(session, "admin");
  const last = rt.last;
  const repoOn = rt.repo.enabled;
  const seg = h`<div class="seg rt-seg" role="group" aria-label="${t("Restore test")}"><button type="button" class="${rt.skip ? "" : "on"}" data-rt-skip="0" ${isAdmin ? "" : raw("disabled")}>${t("As in {repo}", { repo: d.repo })}</button><button type="button" class="${rt.skip ? "on" : ""}" data-rt-skip="1" ${isAdmin ? "" : raw("disabled")}>${t("Skip")}</button></div>`;
  const notFinished = h`<span class="badge warning"><span class="dot"></span>${t("Not finished")}</span>`;
  /** One test of this source: its own result, whatever happened to the other sources of the run. */
  const result = (x) => {
    const removed = x.snapshot && !(d.snapshots ?? []).some((s) => s.id === x.snapshot);
    const snap = removed ? h`<span class="mono muted">${x.snapshot.slice(0, 8)}</span> <span class="muted small">${t("removed by retention")}</span>` : h`<a class="mono" href="#/snapshots/${d.repo}/${x.snapshot}">${x.snapshot.slice(0, 8)}</a>`;
    const head = x.state === "unfinished" ? h`${notFinished}<b>${tn("{n} file checked, all match", "{n} files checked, all match", x.verified)}</b>`
      : x.mismatched ? h`${badge(x.state)}<b>${t("{n} of {total} files did not match", { n: x.mismatched, total: x.picked })}</b>`
      : x.errors ? h`${badge("error")}<b>${t("A folder could not be read from the storage")}</b>`
      : h`${badge(x.state)}<b>${tn("{n} file matches", "{n} files match", x.picked)}</b>`;
    return h`<div class="rt-state">${head}</div>
      <dl class="kv rt-kv"><dt>${t("When")}</dt><dd>${when(x.time)}</dd><dt>${t("Snapshot")}</dt><dd>${snap}</dd>
        <dt>${t("Sample")}</dt><dd>${t("{n} of {total} files, {size}", { n: x.picked, total: x.total, size: bytes(x.bytes) })}${x.limit === "bytes" ? h` <span class="muted small">${t("(size limit reached)")}</span>` : ""}</dd>
        ${x.incomplete ? h`<dt>${t("Stopped")}</dt><dd class="small">${x.incomplete}</dd>` : ""}
        ${x.state !== "ok" && last.lastPassed ? h`<dt>${t("Last passed")}</dt><dd><a href="#/runs/${last.lastPassed.run}">${when(last.lastPassed.time)}</a></dd>` : ""}</dl>`;
  };
  let state;
  if (rt.skip) state = h`<div class="muted">${t("This source is left out of the restore test of {repo}.", { repo: d.repo })}</div>`;
  else if (rt.running || last?.state === "running") state = h`<div class="rt-state">${icon("loader-circle", "spin")}<b>${t("Running…")}</b></div>${last?.progress?.source ? h`<div class="muted small">${t("Restoring {source}: {files}, {size} read", { source: last.progress.source, files: tn("{n} file checked", "{n} files checked", last.progress.files ?? 0, { n: num(last.progress.files ?? 0) }), size: bytes(last.progress.bytesRead ?? 0) })}</div>` : ""}`;
  else if (!last) state = h`<div class="rt-state"><b>${t("Never tested")}</b></div><div class="muted small">${repoOn ? t("The next test of {repo} is {when}.", { repo: d.repo, when: rel(rt.repo.next) }) : t("The restore test of {repo} is off.", { repo: d.repo })}</div>`;
  else if (last.state === "notStarted") state = h`<div class="rt-state">${badge("error")}<b>${t("The test did not start")}</b></div><div class="muted small">${last.error ?? ""}</div>`;
  else if (last.state === "notReached")
    state = h`<div class="rt-state">${notFinished}<b>${t("Not tested in the last run: it stopped before this source")}</b></div>${last.stoppedBy ? h`<div class="muted small">${t("Stopped: {why}", { why: last.stoppedBy })}</div>` : ""}
      ${last.previous ? h`<div class="muted small" style="margin-top:4px">${t("The test before that:")}</div>${result(last.previous)}` : ""}`;
  else state = result(last);
  const overdue = !rt.skip && rt.overdue;
  return h`<div class="card pad rt-card" id="rt-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h3 style="margin:0;display:flex;gap:8px;align-items:center">${icon("archive-restore")}${t("Last restore test")}${overdue ? h` <span class="badge warning"><span class="dot"></span>${t("Overdue")}</span>` : ""}</h3>${seg}</div>
    <div class="stack" style="gap:8px;margin-top:12px">${state}</div>
    <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
      ${rt.skip ? "" : h`<button class="btn secondary" data-rt-now ${isAdmin && !rt.running ? "" : raw("disabled")}>${icon("archive-restore")}${t("Test restore now")}</button>`}
      ${last?.run ? h`<a class="btn ghost" href="#/runs/${last.run}">${icon("activity")}${t("View run")}</a>` : ""}${isAdmin ? "" : h`<span class="tag">admin</span>`}</div>
    ${d.command && !rt.skip ? h`<div class="muted small" style="margin-top:10px">${t("The dump is checked as a file: its content and size, it is not loaded into a database.")}</div>` : ""}
    <div class="muted small" style="margin-top:10px">${repoOn ? t("{repo} tests {when}: random files of the newest snapshot, compared with what the snapshot recorded.", { repo: d.repo, when: cronText(rt.repo.schedule).toLowerCase() }) : t("The restore test of {repo} is off: set it up on the Repositories page.", { repo: d.repo })}</div>
  </div>`;
}

// ── a restore test run ──

const PROBLEM_ADVICE = {
  "pack-missing": (src) => t("Repair the index, then back up {source}.", { source: src }),
  content: (src) => t("Damaged data: check with Read all, then back up {source}.", { source: src }),
  size: (src) => t("Damaged data: check with Read all, then back up {source}.", { source: src }),
  mode: () => t("The content is fine. A restore as root keeps permissions and owners."),
};

const PROBLEM_TEXT = {
  "pack-missing": () => t("Data missing from the storage"),
  content: () => t("Content differs"),
  size: () => t("Size differs"),
  mode: () => t("Permissions or time differ"),
};

/** Above the run: how much of the snapshots this sample covers, why it failed, the space it lacked. */
export function restoreTestBanner(run, { session } = {}) {
  const x = run.details?.restoreTest;
  if (!x) return h``;
  const again = can(session, "admin") ? h`<div style="margin-top:10px"><button class="btn secondary sm" data-rt-again>${icon("archive-restore")}${t("Test again")}</button></div>` : "";
  if (x.stage === "start")
    return h`<div class="notice warn soft" style="margin-bottom:20px">${icon("triangle-alert")}<div><b>${x.noSpace ? t("Not enough space for the restore test") : t("The restore test did not start")}</b>
      <div>${x.noSpace ? t("It needs {need} in {dir}, {free} is free. Nothing was restored. Free some space, choose another folder or lower the limits in the settings.", { need: bytes(x.need), dir: x.dir, free: bytes(x.free ?? 0) }) : run.summary} ${t("The backups are not affected.")}</div>${again}</div></div>`;
  const of = t("Checked {n} of {total} files of the newest snapshots.", { n: num(x.picked), total: num(x.total) });
  if (x.incomplete && !x.errors)
    return h`<div class="notice warn soft" style="margin-bottom:20px">${icon("triangle-alert")}<div><b>${t("The restore test did not finish")}</b>
      <div class="mono small" style="margin:4px 0">${x.incomplete.error}</div>
      <div>${t("This is a failure of the storage or the temporary folder, not damaged data: nothing is marked damaged and prune is not paused. Fix the cause and test again.")} ${of}</div>${again}</div></div>`;
  if (x.incomplete)
    return h`<div class="notice danger" style="margin-bottom:20px">${icon("circle-x")}<div><b>${tn("The restore test stopped early, after finding {n} damaged file", "The restore test stopped early, after finding {n} damaged files", x.errors)}</b>
      <div class="mono small" style="margin:4px 0">${x.incomplete.error}</div>
      <div>${t("The damaged files are real: prune is paused until a clean Read all check. The stop itself is a storage or temporary folder failure, not damage.")} ${of}</div></div></div>`;
  // Damage counts files and folders: an unreadable folder listing loses every file in it.
  const folders = (x.problems ?? []).filter((p) => p.severity === "error" && p.path.endsWith("/")).length;
  if (x.errors && !x.mismatched && folders)
    return h`<div class="notice danger" style="margin-bottom:20px">${icon("circle-x")}<div><b>${tn("{n} folder could not be read from the storage: the files in it would be lost", "{n} folders could not be read from the storage: the files in them would be lost", folders)}</b>
      <div>${of} ${t("The rest may be damaged too: Check · Read all reads every pack and finds it. Prune is paused until a clean Read all check.")}</div></div></div>`;
  if (x.errors)
    return h`<div class="notice danger" style="margin-bottom:20px">${icon("circle-x")}<div><b>${tn("{n} file did not restore as backed up", "{n} files did not restore as backed up", x.mismatched)}${folders ? h` · ${tn("{n} folder unreadable", "{n} folders unreadable", folders)}` : ""}</b>
      <div>${of} ${t("The rest may be damaged too: Check · Read all reads every pack and finds it. Prune is paused until a clean Read all check.")}</div></div></div>`;
  if (!x.picked)
    return h`<div class="notice info" style="margin-bottom:20px">${icon("info")}<div><b>${t("Nothing was tested: there are no snapshots yet")}</b><div>${t("Back up the sources first; the next test checks their snapshots.")}</div></div></div>`;
  if (x.warnings)
    return h`<div class="notice warn" style="margin-bottom:20px">${icon("triangle-alert")}<div><b>${t("The content matches; some permissions or times differ")}</b><div>${of}</div></div></div>`;
  return h`<div class="notice ok" style="margin-bottom:20px">${icon("circle-check")}<div><b>${t("The files restored exactly as backed up")}</b><div>${of} ${x.mode === "full" ? "" : t("A sample proves the storage and the password work; Check · Read all reads everything.")}</div></div></div>`;
}

/** The counters, the per-source table and, after a failure, the steps. */
export function restoreTestMain(box, run, { session }) {
  const x = run.details.restoreTest;
  const status = run.status;
  if (x.stage === "start") {
    box.innerHTML = h`<div class="run-main"><div class="notice danger">${icon("circle-x")}<div class="mono">${run.summary ?? ""}</div></div>
      <dl class="kv rt-kv"><dt>${t("Temporary folder")}</dt><dd class="mono">${x.dir}</dd><dt>${t("Needed")}</dt><dd class="mono">${bytes(x.need)}</dd><dt>${t("Free")}</dt><dd class="mono">${x.free === null ? "—" : bytes(x.free)}</dd></dl></div>`.s;
    return;
  }
  const rows = x.sources ?? [];
  const tested = rows.filter((s) => s.snapshot);
  const cell = (n, bad) => h`<td class="num ${bad && n ? "danger-text" : ""}">${num(n)}</td>`;
  const canRun = can(session, "admin");
  const canCheck = can(session, "backup");
  const steps = [
    [t("Check the repository with Read all: it reads every pack and lists what else is damaged."), "check", h`${icon("shield")}${t("Check · Read all")}`, canCheck],
    [t("Repair the index, so the next backup uploads the lost data again."), "repair", h`${icon("wrench")}${t("Open the check result")}`, true],
    [t("Back up the sources again while their files are still there."), "backup", h`${icon("play")}${t("Sources")}`, true],
    [t("Test again: a new sample must match."), "again", h`${icon("archive-restore")}${t("Test restore now")}`, canRun],
  ];
  box.innerHTML = h`<div class="run-main">
    ${(() => {
      const tone = status === "error" && !x.errors ? "warning" : status;
      return h`<div class="notice ${tone === "error" ? "danger" : tone === "warning" ? "warn" : "ok"}">${icon(tone === "ok" ? "circle-check" : tone === "warning" ? "triangle-alert" : "circle-x")}<div class="mono">${run.summary ?? ""}</div></div>`;
    })()}
    <div class="counters" style="grid-template-columns:1fr"><div class="grp" style="grid-template-columns:repeat(5,1fr)">
      <div><div class="v">${num(x.picked)}</div><div class="l">${t("picked")}</div></div>
      <div><div class="v">${num(x.restored)}</div><div class="l">${t("restored")}</div></div>
      <div><div class="v">${num(x.verified)}</div><div class="l">${t("verified")}</div></div>
      <div><div class="v ${x.mismatched ? "danger-text" : ""}">${num(x.mismatched)}</div><div class="l">${t("did not match")}</div></div>
      <div><div class="v">${bytes(x.bytesRead)}</div><div class="l">${t("read from storage")}</div></div></div></div>
    ${rows.length ? h`<div class="rt-list show-phone">${rows.map((s) => h`<div class="rt-li"><div class="rt-li-top"><b>${s.source}</b>${s.snapshot ? (s.incomplete ? h`<span class="badge warning"><span class="dot"></span>${t("Not finished")}</span>` : badge(s.mismatched ? "error" : "ok")) : ""}</div>
      ${s.snapshot
        ? h`<div class="small"><a class="mono" href="#/snapshots/${run.repo}/${s.snapshot}">${s.snapshot.slice(0, 8)}</a></div><div class="muted small">${s.mismatched ? t("{n} of {total} picked files did not match", { n: num(s.mismatched), total: num(s.picked) }) : tn("{n} picked file matches", "{n} picked files match", s.verified)} · ${bytes(s.bytes)}${s.incomplete ? h` · ${t("stopped here")}` : s.limit === "bytes" ? h` · ${t("size limit reached")}` : ""}</div>`
        : h`<div class="muted small">${s.skipped ? t("Skipped: this source is left out of restore tests") : s.notTested ? t("Not tested: the test stopped before this source") : t("No snapshot yet")}</div>`}</div>`)}</div>
      <div class="table-wrap hide-phone"><table class="t rt-table" style="margin-top:16px"><thead><tr><th>${t("Source")}</th><th>${t("Snapshot")}</th><th class="right">${t("Picked")}</th><th class="right">${t("Restored")}</th><th class="right">${t("Verified")}</th><th class="right">${t("Did not match")}</th><th class="right hide-phone">${t("Size")}</th></tr></thead>
      <tbody>${rows.map((s) => s.snapshot
        ? h`<tr><td>${s.source}${s.incomplete ? h`<div class="danger-text small">${t("stopped here")}</div>` : s.limit === "bytes" ? h`<div class="muted small">${t("size limit reached")}</div>` : ""}</td><td><a class="mono small" href="#/snapshots/${run.repo}/${s.snapshot}">${s.snapshot.slice(0, 8)}</a><div class="muted small">${tn("of {n} file", "of {n} files", s.total)}</div></td>${cell(s.picked)}${cell(s.restored)}${cell(s.verified)}${cell(s.mismatched, true)}<td class="num hide-phone">${bytes(s.bytes)}</td></tr>`
        : h`<tr class="muted"><td>${s.source}</td><td colspan="6" class="small">${s.skipped ? t("Skipped: this source is left out of restore tests") : s.notTested ? t("Not tested: the test stopped before this source") : t("No snapshot yet")}</td></tr>`)}
        ${tested.length > 1 ? h`<tr class="rt-total"><td><b>${t("Total")}</b></td><td></td>${cell(x.picked)}${cell(x.restored)}${cell(x.verified)}${cell(x.mismatched, true)}<td class="num hide-phone">${bytes(tested.reduce((a, s) => a + s.bytes, 0))}</td></tr>` : ""}</tbody></table></div>` : ""}
    ${x.errors ? h`<div class="cr-steps"><b class="small">${t("What to do, in this order")}</b>
      ${steps.map(([text, id, label, ok], i) => h`<div class="cr-step"><span class="n">${i + 1}</span><div class="grow">${text}</div><span class="act"><button class="btn secondary sm" data-rt-step="${id}" ${ok ? "" : raw("disabled")}>${label}</button></span></div>`)}</div>` : ""}
  </div>`.s;
  box.querySelectorAll("[data-rt-step]").forEach((b) => (b.onclick = async () => {
    const id = b.dataset.rtStep;
    if (id === "repair") return void (location.hash = `#/repositories?check=${encodeURIComponent(run.repo)}`);
    if (id === "backup") return void (location.hash = "#/sources");
    b.disabled = true;
    if (id === "again") return void (await startRestoreTest(run.repo));
    try {
      const r = await api(`/api/repos/${encodeURIComponent(run.repo)}/check`, { method: "POST", body: { readData: 1 } });
      toast(ht("Full check of {name} queued · {link}", { name: run.repo, link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
    } catch (e) {
      b.disabled = false;
      toastError(e);
    }
  }));
}

const PAGE = 100;
/** Files that did not match: errors first, then warnings; 100 at a time; the whole list copies as text. */
export function restoreTestProblems(box, run) {
  const x = run.details?.restoreTest;
  const all = x?.problems ?? [];
  if (!all.length) return void (box.innerHTML = "");
  let shown = PAGE;
  const line = (p) => [p.severity, p.kind, p.source, p.path, p.expected ?? "", p.actual ?? "", p.pack ?? ""].join("\t");
  const draw = () => {
    box.innerHTML = h`<div class="section-row" style="margin-top:28px"><h2 class="section" style="margin:0">${t("Files that did not match")} <span class="muted">${num(x.problemCount ?? all.length)}</span></h2>
      <button class="btn ghost" id="rt-copy">${icon("copy")}${t("Copy list")}</button></div>
      <div class="card rt-list show-phone" style="margin-top:12px">${all.slice(0, shown).map((p) => h`<div class="rt-li ${p.severity === "error" ? "bad" : ""}">
        <div class="pb-title"><span class="${p.severity === "error" ? "danger-text" : "warn-text"}">${icon(p.severity === "error" ? "circle-x" : "triangle-alert")}</span>${PROBLEM_TEXT[p.kind]?.() ?? p.kind}</div>
        <div class="mono small" style="overflow-wrap:anywhere">${p.path}</div>
        ${p.expected || p.actual ? h`<div class="muted small mono" style="overflow-wrap:anywhere">${p.kind === "size" ? t("{restored} restored, {expected} in the snapshot", { restored: bytes(Number(p.actual)), expected: bytes(Number(p.expected)) }) : [p.actual, p.expected].filter(Boolean).join(" · ")}</div>` : ""}
        <div class="muted small">${p.source}${p.pack ? h` · <span class="mono">pack ${p.pack.slice(0, 12)}</span>` : ""}</div>
        <div class="small">${icon("lightbulb")} ${PROBLEM_ADVICE[p.kind]?.(p.source) ?? ""}</div></div>`)}
        ${all.length > shown ? h`<div style="padding:12px;text-align:center"><button class="btn secondary" data-rt-more>${t("Show {n} more", { n: Math.min(PAGE, all.length - shown) })}</button></div>` : ""}</div>
      <div class="card hide-phone" style="margin-top:12px"><div class="table-wrap"><table class="t rt-problems"><thead><tr><th style="width:24%">${t("Problem")}</th><th>${t("Path")}</th><th class="hide-phone" style="width:22%">${t("Expected")}</th><th class="hide-phone" style="width:24%">${t("Restored")}</th></tr></thead>
      <tbody>${all.slice(0, shown).map((p) => h`<tr class="${p.severity === "error" ? "ln danger" : ""}"><td><div class="pb-title"><span class="${p.severity === "error" ? "danger-text" : "warn-text"}">${icon(p.severity === "error" ? "circle-x" : "triangle-alert")}</span>${PROBLEM_TEXT[p.kind]?.() ?? p.kind}</div>
        ${p.pack ? h`<div class="muted small mono">pack ${p.pack.slice(0, 12)}</div>` : ""}</td>
        <td class="mono small">${p.source}: ${p.path}</td><td class="mono small hide-phone">${p.expected ?? ""}</td><td class="mono small hide-phone">${p.actual ?? ""}</td></tr>`)}</tbody></table></div>
      ${all.length > shown ? h`<div style="padding:12px;text-align:center"><button class="btn secondary" id="rt-more">${t("Show {n} more", { n: Math.min(PAGE, all.length - shown) })}</button> <span class="muted small">${t("{n} of {total} shown", { n: shown, total: all.length })}</span></div>` : ""}</div>
      ${(x.problemCount ?? 0) > all.length ? h`<p class="muted small">${t("The run keeps the first {n} problems.", { n: all.length })}</p>` : ""}`.s;
    box.querySelector("#rt-copy").onclick = () => copyText(all.map(line).join("\n"));
    box.querySelectorAll("#rt-more, [data-rt-more]").forEach((b) => b.addEventListener("click", () => ((shown += PAGE), draw())));
  };
  draw();
}

/** The side card: what was compared and how the sample was drawn. */
export function restoreTestProves(run) {
  const x = run.details?.restoreTest;
  if (!x) return "";
  // What a passed test proves; next to damage or a stop it would read as a promise.
  const ok = run.status === "ok" || run.status === "warning";
  return h`<div style="margin-top:18px;border-top:1px solid var(--border);padding-top:14px">${ok ? h`<b style="font-weight:600">${t("What this test proves")}</b>
    <ul class="small rt-proves">
      <li>${t("The password opens the repository and the storage hands back its data.")}</li>
      <li>${t("Each picked file restores with the content (chunk hashes) and size its snapshot recorded.")}</li>
      <li>${x.owners ? t("Permissions, times and owners are as recorded.") : t("Permissions and times are as recorded. Owners are not compared: the server does not run as root.")}</li>
      <li>${x.mode === "full" ? t("All files of the newest snapshots were read.") : t("Only a sample was read: Check · Read all reads every pack.")}</li>
    </ul>` : h`<b style="font-weight:600">${t("Test settings")}</b>`}
    <dl class="kv" style="margin-top:10px">
      <dt>${t("What")}</dt><dd>${x.mode === "full" ? t("Whole newest snapshot") : t("{n} files, up to {size} per source", { n: x.files, size: bytes(x.maxBytes) })}</dd>
      <dt>${t("Temporary folder")}</dt><dd class="mono small" style="word-break:break-all">${x.dir}</dd>
      ${x.seed !== undefined ? h`<dt>${t("Sample seed")}</dt><dd class="mono small">${x.seed}</dd>` : ""}
    </dl></div>`;
}
