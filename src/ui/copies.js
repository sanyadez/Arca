// The second copy of a repository: the line on its card, the settings dialog, a copy run.
import { api, badge, bytes, cronText, h, ht, icon, modal, num, raw, rel, shortAt, t, tn, toast, toastError, when, zoneNote } from "./lib.js";
import { DAYS, dayOf, parseSchedule, toCron } from "./restoretest.js";

const RULES = [["last", () => t("Last")], ["daily", () => t("Daily")], ["weekly", () => t("Weekly")], ["monthly", () => t("Monthly")], ["yearly", () => t("Yearly")]];

const behindText = (n) => (n ? tn("{n} snapshot behind", "{n} snapshots behind", n) : t("up to date"));

/** "Copy" on a repository card: where to, when the last one was, how far behind. In the target: whose copies it holds. */
export function copyRow(r, { isAdmin }) {
  const c = r.copy;
  const label = h`${icon("copy")}<b class="rl">${t("Copy|noun")}</b>`;
  const from = r.copiesFrom?.length ? h`<div class="rrow">${icon("download")}<b class="rl">${t("Holds copies")}</b><span class="small">${ht("from {repos}", { repos: h`<span class="mono">${r.copiesFrom.join(", ")}</span>` })}</span></div>` : "";
  if (!c) return h`<div class="rrow">${label}<span class="mono small">${t("Off")}</span>${isAdmin ? h`<button type="button" class="linkish" data-copy-settings="${r.name}">${t("Set up")}</button>` : ""}</div>${from}`;
  return h`<div class="rrow" data-copy-row="${r.name}">${label}<span class="small">${ht("to {repo}", { repo: h`<span class="mono">${c.to}</span>` })}</span>${copyStatus(c)}</div>${from}`;
}

/** Running, failed, or how long ago and how many snapshots are waiting. */
function copyStatus(c) {
  if (c.running) return h`<span class="muted small">·</span> ${badge(c.running.status)}`;
  const ago = c.lastGood ? h`<span class="muted small">· ${when(c.lastGood)}</span>` : h`<span class="muted small">· ${t("never ran")}</span>`;
  const behind = c.state ? h`<span class="small ${c.state.behind ? "warn-text" : "muted"}">· ${behindText(c.state.behind)}</span>` : "";
  return h`${ago}${behind}${c.last && c.last.status !== "ok" ? h` <a href="#/runs/${c.last.id}">${badge(c.last.status)}</a>` : ""}`;
}

export function copyPhoneRow(r) {
  const c = r.copy;
  const from = r.copiesFrom?.length ? h`<div class="show-phone ph-lastcheck"><span class="muted">${t("Holds copies")}</span><span style="flex:1"></span><span class="small">${ht("from {repos}", { repos: h`<span class="mono">${r.copiesFrom.join(", ")}</span>` })}</span></div>` : "";
  return h`${c ? h`<div class="show-phone ph-lastcheck"><span class="muted">${ht("Copy to {repo}", { repo: h`<span class="mono">${c.to}</span>` })}</span><span style="flex:1"></span>${c.running ? badge(c.running.status) : c.last?.status === "error" ? h`<a href="#/runs/${c.last.id}">${badge("error")}</a>` : ""}<span class="small ${c.state?.behind ? "warn-text" : "muted"}">${[c.lastGood ? rel(c.lastGood) : t("never ran"), c.state ? behindText(c.state.behind) : ""].filter(Boolean).join(" · ")}</span></div>` : ""}${from}`;
}

export async function startCopy(name) {
  try {
    const r = await api(`/api/repos/${encodeURIComponent(name)}/copy`, { method: "POST" });
    toast(t("Copy started"), "ok");
    return r;
  } catch (e) {
    toastError(e);
    return null;
  }
}

export async function copySettings(repo, sources, repos) {
  const c = repo.copy ?? {};
  const targets = repos.filter((x) => x.name !== repo.name);
  const sched = parseSchedule(c.schedule ?? "0 6 * * *") ?? { every: "custom", day: 1, time: "06:00" };
  // A chosen source that is gone from the server may still have snapshots here: it stays in the list.
  const names = [...new Set([...sources.map((x) => x.name), ...(c.sources ?? [])])];
  const st = {
    on: !!repo.copy,
    to: c.to ?? targets[0]?.name ?? "",
    when: c.schedule ? "schedule" : "after",
    every: sched.every,
    day: sched.day,
    time: sched.time,
    timeBad: false,
    cron: c.schedule ?? "0 6 * * *",
    pick: c.sources ? "selected" : "all",
    src: Object.fromEntries(names.map((n) => [n, !c.sources || c.sources.includes(n)])),
    onlyNew: !!c.since,
    keep: c.retention ? "rules" : "all",
    rules: { ...(c.retention ?? { last: 3, daily: 7, weekly: 4, monthly: 6 }) },
    preview: null,
  };
  let m = null;
  let timer = null;
  let seq = 0;
  const chosen = () => names.filter((n) => st.src[n]);
  const schedule = () => (st.every === "custom" ? st.cron.trim() : toCron(st));
  const rules = () => Object.fromEntries(Object.entries(st.rules).filter(([, v]) => v > 0));
  const values = () => ({
    to: st.to,
    ...(st.when === "schedule" ? { schedule: schedule() } : {}),
    ...(st.pick === "selected" ? { sources: chosen() } : {}),
    new: st.onlyNew,
    ...(st.keep === "rules" ? { retention: rules() } : {}),
  });
  const problem = () =>
    !st.on ? ""
    : st.pick === "selected" && !chosen().length ? t("Pick at least one source")
    : st.when === "schedule" && st.every !== "custom" && st.timeBad ? t("Set a time as HH:MM")
    : st.keep === "rules" && !Object.keys(rules()).length ? t("Set at least one rule, or keep everything")
    : "";

  const opt = (name, value, on, title, sub, extra = "") =>
    h`<label class="rt-opt ${on ? "on" : ""}"><input type="radio" name="${name}" value="${value}" ${on ? raw("checked") : ""} /><div class="grow"><b>${title}</b><div class="muted small">${sub}</div>${on ? extra : ""}</div></label>`;
  const placeNote = () =>
    !st.preview?.samePlace ? ""
    : h`<div class="notice warn" style="margin-top:8px">${icon("triangle-alert")}<div>${st.preview.samePlace === "disk" ? t("Both repositories are on the same disk: if it dies, both are gone. Choose another disk, machine or cloud.") : t("Both repositories are on the same host: if it dies, both may be gone. Another machine or a cloud protects better.")}</div></div>`;
  const previewText = () => {
    const p = st.preview;
    if (!p) return t("Counting…");
    if (p.error) return h`<span class="warn-text">${p.error}</span>`;
    return p.snapshots ? tn("Now to copy: {n} snapshot, up to {size} before deduplication", "Now to copy: {n} snapshots, up to {size} before deduplication", p.snapshots, { n: num(p.snapshots), size: bytes(p.bytes) }) : t("Now to copy: nothing, all selected snapshots are there");
  };
  const schedFields = () => h`<div class="rt-sched" style="margin-top:10px">
      <select class="input big" id="cp-every" aria-label="${t("How often")}">${[["daily", t("Daily|schedule")], ["weekly", t("Weekly|schedule")], ["monthly", t("Monthly|schedule")], ["custom", t("Custom (cron)")]].map(([v, l]) => h`<option value="${v}" ${st.every === v ? raw("selected") : ""}>${l}</option>`)}</select>
      ${st.every === "monthly" ? h`<select class="input big" id="cp-day" aria-label="${t("Day")}">${Array.from({ length: 28 }, (_, i) => i + 1).map((d) => h`<option value="${d}" ${st.day === d ? raw("selected") : ""}>${dayOf(d)}</option>`)}</select>` : ""}
      ${st.every === "weekly" ? h`<select class="input big" id="cp-day" aria-label="${t("Day")}">${DAYS().map((d, i) => h`<option value="${i}" ${st.day === i ? raw("selected") : ""}>${d}</option>`)}</select>` : ""}
      ${st.every === "custom" ? h`<input class="input big mono" id="cp-cron" value="${st.cron}" aria-label="${t("Cron expression")}" />` : h`<input class="input big mono" id="cp-time" type="time" value="${st.time}" aria-label="${t("Time")}" />`}
    </div>${zoneNote() ? h`<div class="muted small" style="margin-top:6px">${zoneNote()}</div>` : ""}`;
  const ruleFields = () => h`<div class="cp-rules">${RULES.map(([k, l]) => h`<label><span class="muted small">${l()}</span><input class="input mono" type="number" min="0" max="9999" step="1" data-rule="${k}" value="${st.rules[k] ?? 0}" /></label>`)}</div>`;

  const body = () =>
    !targets.length
      ? h`<div class="notice info">${icon("info")}<div>${t("A copy needs a second repository, on another disk, machine or cloud. Add it first, then come back here.")}</div></div>`
      : h`<div class="rt-form">
    <div class="rt-toggle"><div><b>${t("Copy snapshots to another repository")}</b><div class="muted small">${t("Read from this repository, not from the sources. Encrypted there with its own key.")}</div></div>
      <label class="switch"><input type="checkbox" id="cp-on" aria-label="${t("Copy snapshots to another repository")}" ${st.on ? raw("checked") : ""} /></label></div>
    ${!st.on ? (repo.copy ? h`<div class="notice info">${icon("info")}<div>${t("New snapshots will not be copied any more. The copies in {repo} stay.", { repo: c.to })}</div></div>` : "") : h`
    <div class="field"><label for="cp-to">${t("Copy to")}</label><select class="input big" id="cp-to">${targets.map((x) => h`<option value="${x.name}" ${x.name === st.to ? raw("selected") : ""}>${x.name}</option>`)}</select>
      <div class="mono small muted" style="margin-top:6px;overflow-wrap:anywhere">${targets.find((x) => x.name === st.to)?.url ?? ""}</div>
      <div id="cp-place">${placeNote()}</div></div>
    <div class="field"><label>${t("When")}</label><div class="rt-opts">
      ${opt("cp-when", "after", st.when === "after", t("After every backup"), t("The copy is minutes behind. Several backups in a row share one copy."))}
      ${opt("cp-when", "schedule", st.when === "schedule", t("On a schedule"), t("For example at night, when the connection is free."), schedFields())}</div></div>
    <div class="field"><label>${t("Sources")}</label>
      <div class="seg wide rt-seg"><button type="button" class="${st.pick === "all" ? "on" : ""}" data-pick="all">${t("All sources")}</button><button type="button" class="${st.pick === "selected" ? "on" : ""}" data-pick="selected" ${names.length ? "" : "disabled"}>${t("Selected · {n} of {total}", { n: chosen().length, total: names.length })}</button></div>
      ${st.pick === "selected" ? h`<div class="rt-sources">${names.map((n) => h`<label class="check"><input type="checkbox" data-src="${n}" ${st.src[n] ? raw("checked") : ""} /> <span>${n}</span></label>`)}</div>` : ""}</div>
    <div class="field"><label>${t("Which snapshots")}</label><div class="rt-opts">
      ${opt("cp-new", "", !st.onlyNew, t("All snapshots"), t("The history so far as well. The first copy can take long."))}
      ${opt("cp-new", "1", st.onlyNew, t("Only new ones"), c.since && c.to === st.to ? t("Made since {time}", { time: shortAt(c.since) }) : t("Made from now on"))}</div>
      <div class="muted small" id="cp-preview" style="margin-top:8px">${previewText()}</div></div>
    <div class="field"><label>${t("How long to keep the copies")}</label><div class="rt-opts">
      ${opt("cp-keep", "all", st.keep === "all", t("Keep everything"), t("Copies are never deleted by themselves: {repo} only grows.", { repo: st.to }))}
      ${opt("cp-keep", "rules", st.keep === "rules", t("Own rules"), t("How many to keep of each source. Space is freed by the prune of {repo}.", { repo: st.to }), ruleFields())}</div></div>
    <div class="notice info">${icon("info")}<div>${t("Retention and Forget in {from} delete nothing in {repo}: that is what a second copy is for.", { from: repo.name, repo: st.to })}</div></div>`}
    <div class="small err-text" id="cp-err" hidden></div>
  </div>`;

  const gate = () => {
    const p = problem();
    const err = m.querySelector("#cp-err");
    if (err) (err.hidden = !p), (err.textContent = p);
    const save = m.querySelector(".m-foot .btn.primary");
    if (save) save.disabled = !!p;
  };
  const redraw = () => {
    const b = m.querySelector(".m-body");
    const top = b.scrollTop;
    st.timeBad = false; // the field is drawn again with the last good time
    b.innerHTML = body().s;
    b.scrollTop = top;
    wire();
  };
  const preview = () => {
    clearTimeout(timer);
    if (!st.on || problem()) return;
    timer = setTimeout(async () => {
      const n = ++seq;
      // Counting does not depend on the schedule: one still being typed must not fail it.
      const { schedule: _s, ...v } = values();
      const p = await api(`/api/repos/${encodeURIComponent(repo.name)}/copy/preview`, { method: "POST", body: v }).catch((e) => ({ error: e.message }));
      if (n !== seq || !m?.isConnected) return;
      st.preview = p;
      const a = m.querySelector("#cp-preview");
      if (a) a.innerHTML = h`${previewText()}`.s;
      const b = m.querySelector("#cp-place");
      if (b) b.innerHTML = h`${placeNote()}`.s;
    }, 250);
  };
  const wire = () => {
    const q = (s) => m.querySelector(s);
    const all = (s, ev, fn) => m.querySelectorAll(s).forEach((x) => x.addEventListener(ev, () => fn(x)));
    q("#cp-on")?.addEventListener("change", (e) => ((st.on = e.target.checked), redraw(), preview()));
    q("#cp-to")?.addEventListener("change", (e) => ((st.to = e.target.value), (st.preview = null), redraw(), preview()));
    all('input[name="cp-when"]', "change", (x) => ((st.when = x.value), redraw()));
    all('input[name="cp-new"]', "change", (x) => ((st.onlyNew = !!x.value), redraw(), preview()));
    all('input[name="cp-keep"]', "change", (x) => ((st.keep = x.value), redraw(), preview()));
    all("[data-pick]", "click", (x) => ((st.pick = x.dataset.pick), redraw(), preview()));
    all("[data-src]", "change", (x) => ((st.src[x.dataset.src] = x.checked), redraw(), preview()));
    all("[data-rule]", "input", (x) => ((st.rules[x.dataset.rule] = Math.max(0, Math.floor(Number(x.value) || 0))), gate(), preview()));
    q("#cp-every")?.addEventListener("change", (e) => ((st.every = e.target.value), (st.day = 1), redraw()));
    q("#cp-day")?.addEventListener("change", (e) => (st.day = Number(e.target.value)));
    q("#cp-cron")?.addEventListener("input", (e) => (st.cron = e.target.value));
    q("#cp-time")?.addEventListener("change", (e) => {
      st.timeBad = !/^\d\d:\d\d$/.test(e.target.value);
      if (!st.timeBad) st.time = e.target.value;
      gate();
    });
    if (targets.length) gate();
  };
  const save = async (_m, done, btn) => {
    btn.disabled = true;
    try {
      await api(`/api/repos/${encodeURIComponent(repo.name)}`, { method: "PUT", body: { copy: st.on ? values() : null } });
      toast(!st.on ? t("The copy of {name} is off", { name: repo.name }) : st.when === "after" ? t("{name} is copied to {to} after every backup", { name: repo.name, to: st.to }) : t("{name} is copied to {to}: {when}", { name: repo.name, to: st.to, when: cronText(schedule()) }), "ok");
      done(true);
    } catch (e) {
      btn.disabled = false;
      toastError(e);
    }
  };
  return modal({
    title: h`<div><div>${t("Copy to another repository")}</div><div class="muted small" style="font-weight:400;margin-top:2px">${repo.name} · ${repo.url}</div></div>`,
    body: body(),
    actions: targets.length ? [{ label: t("Save"), kind: "primary", icon: "check", onClick: save }] : [],
    cancel: targets.length ? t("Cancel") : t("Close"),
    onMount: (el) => {
      m = el;
      m.classList.add("bs", "rt-modal");
      wire();
      preview();
    },
  });
}

/** Percent and text of a copy in progress. */
export function copyProgress(p) {
  if (!p || p.stage !== "copy") return { pct: null, line: "" };
  const part = p.bytesToRead ? Math.min(1, p.bytesRead / p.bytesToRead) : 0;
  const pct = p.snapshotsTotal ? Math.min(100, Math.floor(((p.snapshotsDone + part) / p.snapshotsTotal) * 100)) : null;
  return {
    pct,
    line: p.snapshotsTotal ? t("{done} of {total} snapshots", { done: num(p.snapshotsDone), total: num(p.snapshotsTotal) }) : "",
    files: p.newBytes ? t("{size} copied", { size: bytes(p.newBytes) }) : "",
  };
}

/** The main card of a copy run, under its notice: the progress, or which snapshots were copied and which not. */
export function copyMain(run, p, live) {
  if (live) {
    const x = copyProgress(p);
    return h`<div class="run-top"><div class="pct">${x.pct === null ? "…" : `${x.pct}%`}</div><div class="of"><span>${x.line}</span><span class="muted">${[p?.source, x.files].filter(Boolean).join(" · ")}</span></div></div>
      <div class="bar ${x.pct === null ? "indeterminate" : ""}"><span style="width:${x.pct ?? 0}%"></span></div>`;
  }
  const d = run.details ?? {};
  const line = (mark, cls, title, sub) => h`<div class="after-row"><span class="stage-ic ${cls}">${icon(mark)}</span><div style="min-width:0"><div>${title}</div><div class="muted small" style="overflow-wrap:anywhere">${sub}</div></div></div>`;
  return h`${(d.failed ?? []).map((x) => line("x", "bad", h`${x.source} · <a class="mono small" href="#/snapshots/${encodeURIComponent(run.repo)}/${x.from}">${x.from.slice(0, 8)}</a> · ${shortAt(x.time)}`, x.error))}
    ${[...(d.copied ?? [])].reverse().slice(0, 50).map((x) => line("check", "ok", h`${x.source} · <a class="mono small" href="#/snapshots/${encodeURIComponent(d.to)}/${x.id}">${x.id.slice(0, 8)}</a> · ${shortAt(x.time)}`, t("{size} new", { size: bytes(x.newBytes, { plus: true }) })))}
    ${d.copied?.length > 50 ? h`<div class="muted small">${t("and {n} more|snapshots", { n: num(d.copied.length - 50) })}</div>` : ""}`;
}

/** "copy from main" next to a snapshot that came from another repository. */
export const copyTag = (s) => (s.origin ? h`<span class="tag" title="${t("Copied from {repo}, snapshot {id}", { repo: s.origin.repo ?? t("another repository"), id: s.origin.snapshot.slice(0, 8) })}">${s.origin.repo ? t("copy from {repo}", { repo: s.origin.repo }) : t("copy|tag")}</span>` : "");
