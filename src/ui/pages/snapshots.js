// Snapshots of all repositories: filters, per-day chart, grouping by day, file search, bulk forget.
import { zoneTag, adminTag, api, badge, bytes, can, clock, copyText, duration, esc, h, ht, icon, locale, menu, modal, num, raw, select, shortAt, stamp, t, tn, toast, toastError, zone, dayKey, dayName, lastDays, dayKeyLabel } from "../lib.js";
import { copyTag } from "../copies.js";
import { checkMode, damageWhy, forgetUnreadable, marksTitle, reasonText, short } from "../integrity.js";

const DAY_PAGE = 7; // days shown at first; "Load older days" adds more
const DAY_ROWS = 8; // rows of a day shown before "N more"

export async function page(el, _params, { session, navigate }) {
  const qs = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const f = { source: qs.get("source") ?? "", repo: qs.get("repo") ?? "", host: "", tag: "", range: "", status: qs.get("status") ?? "" };
  const openDays = new Set(); // days whose rows past the first DAY_ROWS are shown
  let all = [];
  let marks = {}; // repo → what its last check found (unreadable snapshot files, snapshots with damaged files)
  let days = DAY_PAGE;
  let phoneMore = false; // the five filter lists, folded on a phone
  let active = []; // backups running now: shown in the Today row, their snapshot comes when they end
  const selected = new Map(); // key repo/id → row
  let searchCtl = null;

  el.innerHTML = h`
    <div class="page-head">
      <div><h1 class="top-h1">${t("Snapshots")}</h1><div class="sub" id="sub">&nbsp;</div></div>
      <div class="actions"><a class="btn primary" href="#/sources">${icon("play")}${t("Back up now…")}</a></div>
    </div>
    <div class="toolbar" id="toolbar"></div>
    <div id="banners"></div>
    <div id="results"></div>
    <div class="card pad hide-phone" id="chart" style="margin-bottom:16px"></div>
    <div class="card" id="list"></div>
    <div id="more"></div>
    <div id="bulk"></div>`.s;

  async function fetchAll() {
    let runs;
    [all, marks, runs] = await Promise.all([api("/api/snapshots"), api("/api/integrity").catch(() => ({})), api("/api/runs?limit=1").catch(() => ({}))]);
    active = (runs?.active ?? []).filter((r) => (r.kind === "backup" || r.kind === "upload") && r.status === "running");
    marks = Object.fromEntries(Object.entries(marks ?? {}).filter(([, m]) => m));
  }

  try {
    await fetchAll();
  } catch (e) {
    el.querySelector("#list").innerHTML = h`<div class="notice danger">${icon("triangle-alert")}<div>${e.message}</div></div>`.s;
    return;
  }

  const damageOf = (s) => marks[s.repo]?.damaged?.[s.id] ?? null;
  const unreadable = () => Object.entries(marks).flatMap(([repo, m]) => m.unreadable.map((u) => ({ ...u, repo })));
  const problemCount = () => unreadable().length + all.filter(damageOf).length;

  function statusOk(s) {
    if (!f.status) return true;
    const dmg = !!damageOf(s);
    if (f.status === "problems") return dmg;
    if (f.status === "errors") return (s.stats?.errors ?? 0) > 0;
    return !dmg && !(s.stats?.errors ?? 0);
  }

  function filtered() {
    const since = f.range ? Date.now() - Number(f.range) * 86400_000 : 0;
    return all.filter((s) => (!f.source || s.source === f.source) && (!f.repo || s.repo === f.repo) && (!f.host || s.host === f.host) && (!f.tag || s.tags.includes(f.tag)) && (!since || Date.parse(s.time) >= since) && statusOk(s));
  }

  /** Unreadable snapshot files shown above the days: they have no source, host or tags to filter by. */
  function unreadableShown() {
    if (f.source || f.host || f.tag || f.status === "ok" || f.status === "errors") return [];
    return unreadable().filter((u) => !f.repo || u.repo === f.repo);
  }

  function toolbar() {
    const vals = (s, k) => (Array.isArray(s[k]) ? s[k] : [s[k]]);
    const uniq = (k) => [...new Set(all.flatMap((s) => vals(s, k)))].sort();
    const snaps = (n) => tn("{n} snapshot", "{n} snapshots", n);
    // each value with how many snapshots it has, as in the list of the design
    const opts = (k, allLabel, short = t("All")) => [["", allLabel, snaps(all.length), short], ...uniq(k).map((v) => [v, v, snaps(all.filter((s) => vals(s, k).includes(v)).length)])];
    const n = (k) => uniq(k).length;
    el.querySelector("#toolbar").innerHTML = h`<div id="ph-chip-row"></div><div class="dd-row ${phoneMore ? "" : "ph-folded"}">
      ${select("f-source", t("Source"), opts("source", t("All sources")), f.source, { search: t("Search {n} sources…"), group: t("Sources"), groupCount: tn("{n} source", "{n} sources", n("source")) })}
      ${select("f-repo", t("Repository"), opts("repo", t("All repositories")), f.repo, { search: t("Search {n} repositories…"), group: t("Repositories"), groupCount: tn("{n} repository", "{n} repositories", n("repo")) })}
      ${select("f-host", t("Host"), opts("host", t("All hosts")), f.host, { search: t("Search {n} hosts…"), group: t("Hosts"), groupCount: tn("{n} host", "{n} hosts", n("host")) })}
      ${select("f-tag", t("Tag"), opts("tags", t("Any tag"), t("Any")), f.tag, { search: t("Search {n} tags…"), group: t("Tags"), groupCount: tn("{n} tag", "{n} tags", n("tags")) })}
      ${select("f-range", t("Date range"), [["", t("All time")], ["1", t("Last 24 hours")], ["7", t("Last 7 days")], ["30", t("Last 30 days")], ["90", t("Last 90 days")]], f.range)}
      ${select("f-status", t("Status"), [["", t("All")], ["problems", problemCount() ? t("Problems ({n})", { n: problemCount() }) : t("Problems")], ["errors", t("Read errors")], ["ok", t("OK")]], f.status)}</div>
      <label class="search">${icon("search")}<input class="input" id="find" type="search" placeholder="${t("Find a file in snapshots…")}" /></label>`.s;
    phoneChips();
    for (const k of ["source", "repo", "host", "tag", "range", "status"])
      el.querySelector(`#f-${k}`).onchange = (e) => {
        f[k] = e.target.value;
        days = DAY_PAGE;
        phoneChips(); // the lists stay: redrawing them would take the focus from the one just used
        draw();
        const q = el.querySelector("#find").value.trim();
        if (q.length >= 2) search(q); // the results follow the filters
      };
    let timer;
    el.querySelector("#find").addEventListener("input", (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => search(e.target.value.trim()), 350);
    });
  }

  /** On a phone: chips for the usual cuts (all, problems, a repository); the five lists fold under Filters. */
  function phoneChips() {
    const box = el.querySelector("#ph-chip-row");
    const pc = problemCount();
    const repos = [...new Set(all.map((s) => s.repo))].sort();
    const more = ["source", "host", "tag", "range"].filter((k) => f[k]).length + (f.status && f.status !== "problems" ? 1 : 0);
    box.innerHTML = h`<div class="chip-group ph-chips show-phone">
      <button class="chip" id="ph-more" aria-expanded="${phoneMore ? "true" : "false"}">${icon("sliders-horizontal")}${t("Filters")}${more ? h` <span class="count">${more}</span>` : ""}</button>
      <button class="chip ${!f.status && !f.repo ? "on" : ""}" data-pc="all">${t("All")}</button>
      ${pc ? h`<button class="chip ${f.status === "problems" ? "on" : ""}" data-pc="problems">${t("Problems")} <span class="count">${pc}</span></button>` : ""}
      ${repos.length > 1 ? repos.map((r) => h`<button class="chip ${f.repo === r ? "on" : ""}" data-pc-repo="${r}">${r}</button>`) : ""}</div>`.s;
    box.querySelectorAll("[data-pc]").forEach((b) => (b.onclick = () => {
      if (b.dataset.pc === "all") Object.assign(f, { status: "", repo: "" });
      else f.status = f.status === "problems" ? "" : "problems";
      days = DAY_PAGE;
      toolbar();
      draw();
    }));
    box.querySelectorAll("[data-pc-repo]").forEach((b) => (b.onclick = () => {
      f.repo = f.repo === b.dataset.pcRepo ? "" : b.dataset.pcRepo;
      days = DAY_PAGE;
      toolbar();
      draw();
    }));
    box.querySelector("#ph-more").onclick = () => {
      phoneMore = !phoneMore;
      el.querySelector("#toolbar .dd-row").classList.toggle("ph-folded", !phoneMore);
      phoneChips();
    };
  }

  async function search(q) {
    const box = el.querySelector("#results");
    searchCtl?.abort();
    if (q.length < 2) return (box.innerHTML = "");
    searchCtl = new AbortController();
    box.innerHTML = h`<div class="card" style="margin-bottom:16px"><div class="empty-ok">${icon("loader-circle", "spin")}${t("Searching for “{q}”…", { q })}</div></div>`.s;
    const p = new URLSearchParams({ q });
    if (f.source) p.set("source", f.source);
    if (f.repo) p.set("repo", f.repo);
    // the same snapshots the list shows: host, tag and date range apply too
    if (f.host) p.set("host", f.host);
    if (f.tag) p.set("tag", f.tag);
    if (f.range) p.set("since", String(Date.now() - Number(f.range) * 86400_000));
    try {
      const r = await api(`/api/search?${p}`, { signal: searchCtl.signal });
      box.innerHTML = h`<div class="card hits" style="margin-bottom:16px">
        <div class="card-head"><span>${t("Files matching “{q}”", { q })}</span><span class="muted small" style="font-weight:400">${t("{count} found · newest first", { count: `${num(r.hits.length)}${r.truncated ? "+" : ""}` })}</span></div>
        ${f.status ? h`<div class="list-row muted small">${icon("info")}<span>${t("The Status filter does not apply to this search.")}</span></div>` : ""}
        ${r.hits.length ? r.hits.map((x) => h`<a class="list-row" href="#/snapshots/${x.repo}/${x.snapshot}?path=${encodeURIComponent(parentOf(x.path))}">
            ${icon(x.type === "dir" ? "folder" : "file")}<span class="grow mono small">${x.path}</span>
            <span class="muted small hide-phone">${x.source} · ${x.snapshot.slice(0, 8)} · ${stamp(Date.parse(x.time))}${x.alsoIn ? ` · ${t("also in {n} older", { n: x.alsoIn })}` : ""}</span>
            <span class="mono small">${x.size !== undefined ? bytes(x.size) : ""}</span></a>`)
          : h`<div class="empty-ok">${icon("info")}${t("No file or folder name contains “{q}”.", { q })}</div>`}</div>`.s;
    } catch (e) {
      if (e.name !== "AbortError") box.innerHTML = h`<div class="notice danger" style="margin-bottom:16px">${icon("triangle-alert")}<div>${e.message}</div></div>`.s;
    }
  }

  function drawBanners() {
    const box = el.querySelector("#banners");
    const list = Object.entries(marks).filter(([repo, m]) => m.errors && (!f.repo || repo === f.repo));
    box.innerHTML = list.length
      ? h`<div class="nb-stack">${list.map(([repo, m]) => {
          const n = m.unreadable.length + Object.keys(m.damaged).length;
          const found = t("Found by the check {when} ({mode}).", { when: shortAt(m.at), mode: checkMode(m.readData) });
          const paused = m.unreadable.length
            ? t("Prune of {repo} is paused until a clean check: the data an unreadable snapshot points to cannot be told apart from garbage.", { repo })
            : t("Prune of {repo} is paused until a clean check: it could drop data that is still needed.", { repo });
          return h`<div class="nb danger ib">${icon("circle-x")}<div class="grow"><div class="nb-t">${marksTitle(repo, m)}</div><div class="small">${found} ${paused}</div></div>
            <div class="ib-actions">${n ? h`<button class="btn secondary sm" data-show-problems>${icon("filter")}${tn("Show {n} problem", "Show {n} problems", n)}</button>` : ""}
              <a class="btn secondary sm" href="#/repositories?check=${encodeURIComponent(repo)}">${icon("shield")}${t("Open check result")}</a></div></div>`;
        })}</div>`.s
      : "";
    box.querySelectorAll("[data-show-problems]").forEach((b) => (b.onclick = () => {
      f.status = "problems";
      days = DAY_PAGE;
      toolbar();
      draw();
    }));
  }

  function unreadableRows(list) {
    if (!list.length) return "";
    const repos = [...new Set(list.map((u) => u.repo))].join(", ");
    return h`<tr class="day-row bad-group"><td colspan="12">${icon("circle-x")} <b>${t("Cannot be read")}</b> <span class="muted">${tn("{n} snapshot", "{n} snapshots", list.length)} · ${repos} · ${t("hidden from browse and restore")}</span></td></tr>
      ${list.map((u) => {
        const r = reasonText(u);
        const k = `${u.repo}/${u.id}`;
        return h`<tr class="ln danger" data-u="${k}"><td class="cb"></td><td><span class="badge error"><span class="dot"></span>${t("Unreadable")}</span></td><td class="mono">${short(u.id)}</td><td class="muted">—</td>
          <td class="muted">${t("unknown")}</td><td class="muted hide-phone">—</td><td class="muted hide-phone">—</td><td class="num muted hide-phone">—</td><td class="num">${u.size !== null ? bytes(u.size) : "—"}</td><td class="num muted">—</td><td class="num muted hide-phone">—</td>
          <td style="width:44px"><button class="btn ghost icon sm" data-umenu="${k}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td></tr>
        <tr class="ln danger sub-row"><td class="cb"></td><td></td><td colspan="10"><div class="why"><span class="danger-text">${icon("file-x")}</span><b>${r.title}</b><span class="mono small muted">${r.mono ?? ""}</span></div>
          <div class="muted small">${t("Source, time and files are stored inside this file, so Arca cannot show them. Other snapshots are not affected.")} ${t("Forget it, then follow the other steps of the check result.")}</div></td></tr>`;
      })}`;
  }

  function damageLine(s, d) {
    const rest = (s.stats?.files ?? 0) - d.files;
    return h`<span class="why"><span class="warn-text">${icon("triangle-alert")}</span><b>${tn("{n} file has missing data", "{n} files have missing data", d.files)}</b>
      <span class="mono small muted">${damageWhy(d, s.repo)}${rest > 0 ? ` · ${tn("the other {n} file restores", "the other {n} files restore", rest, { n: num(rest) })}` : ""}</span></span>`;
  }

  function phoneUnreadable(u) {
    const k = `${u.repo}/${u.id}`;
    return h`<div class="card m-card stripe-card danger" style="margin-top:8px"><div class="top"><span><span class="badge error"><span class="dot"></span>${t("Unreadable")}</span> <span class="mono small">${short(u.id)}</span></span>
        <button class="btn ghost icon t44" data-umenu="${k}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></div>
      <div class="ttl">${u.repo} · ${u.size !== null ? bytes(u.size) : "—"} · ${t("source unknown")}</div>
      <div class="small muted">${reasonText(u).detail} ${t("Forget it, then follow the check result.")}</div></div>`;
  }

  function phoneDamaged(s) {
    const d = damageOf(s);
    return h`<div class="card m-card stripe-card warn" style="margin-top:8px" data-go="${key(s)}"><div class="top"><span><span class="badge warning"><span class="dot"></span>${t("Damaged")}</span> <span class="mono small">${short(s.id)}</span></span>
        <button class="btn ghost icon t44" data-menu="${key(s)}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></div>
      <div class="ttl">${s.source} · ${shortAt(s.time)}</div>
      <div class="small muted">${tn("{n} file has missing data", "{n} files have missing data", d.files)} (${damageWhy(d, s.repo)}). ${t("Other files restore.")}</div></div>`;
  }

  function draw() {
    const rows = filtered();
    const bad = unreadableShown();
    const repos = new Set(all.map((s) => s.repo));
    const count = rows.length !== all.length ? t("{shown} of {total}", { shown: num(rows.length), total: num(all.length) }) : num(rows.length);
    const nBad = unreadable().length;
    el.querySelector("#sub").textContent = tn("{count} in {n} repository", "{count} in {n} repositories", repos.size, { count }) + (nBad ? ` · ${tn("{n} cannot be read", "{n} cannot be read", nBad)}` : "");
    drawBanners();
    const groups = [];
    for (const s of rows) {
      const k = dayKey(s.time);
      if (groups.at(-1)?.key !== k) groups.push({ key: k, at: s.time, rows: [] });
      groups.at(-1).rows.push(s);
    }
    const shown = groups.slice(0, days);
    drawChart(rows, new Set(shown.map((g) => g.key)));
    const nShown = shown.reduce((a, g) => a + g.rows.length, 0);
    const phoneDays = f.status === "problems"
      ? (rows.length ? h`<div class="m-day">${t("Damaged files")}</div>${rows.map(phoneDamaged)}` : "")
      : shown.map((g) => h`<div class="m-day">${dayName(g.at)} · ${tn("{n} snapshot", "{n} snapshots", g.rows.length)}</div>${g.rows.map((s) => (damageOf(s) ? phoneDamaged(s) : phoneCard(s)))}`);
    el.querySelector("#list").innerHTML = (rows.length || bad.length
      ? h`<div class="show-phone" style="padding:4px 12px 12px">${bad.length ? h`<div class="m-day">${t("Cannot be read")}</div>${bad.map(phoneUnreadable)}` : ""}${phoneDays}</div>
        <div class="table-wrap hide-phone"><table class="t">
        <thead><tr><th class="cb"><input type="checkbox" class="cbx" id="sel-all" aria-label="${t("Select all shown")}" /></th><th>${t("Status")}</th><th>ID</th><th>${t("Time")}${zoneTag()}</th><th>${t("Source")}</th><th class="hide-phone">${t("Host")}</th><th class="hide-phone">${t("Tags")}</th><th class="right hide-phone">${t("Files")}</th><th class="right">${t("Size")}</th><th class="right">${t("Added")}</th><th class="right hide-phone">${t("Duration")}</th><th></th></tr></thead>
        <tbody>${unreadableRows(bad)}${shown.map((g) => h`<tr class="day-row"><td colspan="12"><b>${dayName(g.at)}</b> <span class="muted">${new Date(g.at).toLocaleDateString(locale, [t("Today"), t("Yesterday")].includes(dayName(g.at)) ? { timeZone: zone, weekday: "short", month: "short", day: "numeric" } : { timeZone: zone, weekday: "long" })} · ${tn("{n} snapshot, {size} added", "{n} snapshots, {size} added", g.rows.length, { size: bytes(g.rows.reduce((a, s) => a + (s.stats?.newBytes ?? 0), 0), { plus: true }) })}</span>${dayName(g.at) === t("Today") ? runningNote() : ""}</td></tr>
          ${dayRows(g).map(row)}${foldRow(g)}`)}</tbody></table></div>`
      : h`<div class="empty-ok">${icon("info")}${all.length ? t("No snapshot matches these filters.") : t("No snapshots yet: they appear after the first backup.")}</div>`).s;
    el.querySelector("#more").innerHTML = rows.length
      ? h`<div style="display:flex;justify-content:space-between;align-items:center;margin-top:16px"><span class="mono small muted">${t("{shown} of {total}", { shown: num(nShown), total: num(rows.length) })}</span>
        ${shown.length < groups.length ? h`<button class="btn secondary" id="older">${icon("chevron-down")}${t("Load older days")}</button>` : ""}</div>`.s
      : "";
    el.querySelector("#older")?.addEventListener("click", () => ((days += DAY_PAGE), draw()));
    el.querySelectorAll("tr[data-k]").forEach((r) => (r.onclick = (e) => {
      if (e.target.closest("button,input")) return;
      const s = byKey(r.dataset.k);
      navigate(`snapshots/${s.repo}/${s.id}`);
    }));
    const boxes = [...el.querySelectorAll("input[data-sel]")];
    const allBox = el.querySelector("#sel-all");
    const syncAll = () => {
      if (!allBox) return;
      const on = boxes.filter((c) => c.checked).length;
      allBox.checked = on > 0 && on === boxes.length;
      allBox.indeterminate = on > 0 && on < boxes.length;
    };
    boxes.forEach((c) => (c.onchange = () => {
      const s = byKey(c.dataset.sel);
      c.checked ? selected.set(c.dataset.sel, s) : selected.delete(c.dataset.sel);
      c.closest("tr").classList.toggle("picked", c.checked);
      syncAll();
      drawBulk();
    }));
    syncAll();
    allBox?.addEventListener("change", () => {
      for (const c of boxes) {
        c.checked = allBox.checked;
        allBox.checked ? selected.set(c.dataset.sel, byKey(c.dataset.sel)) : selected.delete(c.dataset.sel);
        c.closest("tr").classList.toggle("picked", allBox.checked);
      }
      drawBulk();
    });
    el.querySelectorAll("[data-fold]").forEach((b) => (b.onclick = () => {
      openDays.has(b.dataset.fold) ? openDays.delete(b.dataset.fold) : openDays.add(b.dataset.fold);
      draw();
    }));
    el.querySelectorAll("[data-go]").forEach((c) => (c.onclick = (e) => {
      if (e.target.closest("button")) return;
      const s = byKey(c.dataset.go);
      navigate(`snapshots/${s.repo}/${s.id}`);
    }));
    el.querySelectorAll("[data-menu]").forEach((b) => (b.onclick = (e) => {
      e.preventDefault();
      const s = byKey(b.dataset.menu);
      menu(b, [
        { label: t("Browse files"), icon: "folder-search", onClick: () => navigate(`snapshots/${s.repo}/${s.id}`) },
        { label: t("Restore…"), icon: "history", onClick: () => navigate(`snapshots/${s.repo}/${s.id}?restore=all`) },
        ...(damageOf(s) ? [{ label: t("Open check result"), icon: "shield", onClick: () => navigate(`repositories?check=${encodeURIComponent(s.repo)}`) }] : []),
        ...(can(session, "admin") ? ["-", { label: t("Forget…"), icon: "trash-2", danger: true, onClick: () => forget([s]) }] : []),
      ]);
    }));
    el.querySelectorAll("[data-umenu]").forEach((b) => (b.onclick = () => {
      const u = unreadable().find((x) => `${x.repo}/${x.id}` === b.dataset.umenu);
      menu(b, [
        { label: t("Copy id"), icon: "copy", onClick: () => copyText(u.id) },
        { label: t("Open check result"), icon: "shield", onClick: () => navigate(`repositories?check=${encodeURIComponent(u.repo)}`) },
        ...(can(session, "admin") ? ["-", { label: t("Forget…"), icon: "trash-2", danger: true, onClick: () => forgetBad(u) }] : []),
      ]);
    }));
    drawBulk();
  }

  // A busy day shows its first rows; the rest fold into "N more" with the sources in them.
  const dayRows = (g) => (openDays.has(g.key) || g.rows.length <= DAY_ROWS + 2 ? g.rows : g.rows.slice(0, DAY_ROWS));
  function foldRow(g) {
    if (g.rows.length <= DAY_ROWS + 2) return "";
    const rest = g.rows.slice(DAY_ROWS);
    const names = [...new Set(rest.map((s) => s.source))];
    const open = openDays.has(g.key);
    return h`<tr class="fold-row"><td colspan="12"><button type="button" class="btn ghost sm" data-fold="${g.key}" aria-expanded="${open ? "true" : "false"}">${icon(open ? "chevron-up" : "chevron-down")}${open ? t("Show fewer") : t("{n} more", { n: num(rest.length) })}</button>
      ${open ? "" : h`<span class="muted small">${names.slice(0, 4).join(", ")}${names.length > 4 ? ` +${names.length - 4}` : ""}</span>`}</td></tr>`;
  }

  const key = (s) => `${s.repo}/${s.id}`;
  const byKey = (k) => all.find((s) => key(s) === k);

  function row(s) {
    const errs = s.stats?.errors ?? 0;
    const k = key(s);
    const d = damageOf(s);
    return h`<tr class="click ${selected.has(k) ? "picked" : ""} ${d ? "ln warn" : ""}" data-k="${k}">
      <td class="cb"><input type="checkbox" class="cbx" data-sel="${k}" ${selected.has(k) ? raw("checked") : ""} aria-label="${t("Select {id}", { id: s.id.slice(0, 8) })}" /></td>
      <td>${d ? h`<span class="badge warning"><span class="dot"></span>${t("Damaged")}</span>` : errs ? h`<span class="badge warning"><span class="dot"></span>${tn("{n} error", "{n} errors", errs)}</span>` : h`<span class="badge ok"><span class="dot"></span>${t("OK")}</span>`}</td>
      <td class="mono">${s.id.slice(0, 8)}</td>
      <td class="mono" title="${new Date(s.time).toLocaleString(locale, { timeZone: zone })}">${clock(s.time)}</td>
      <td class="name">${s.source}</td>
      <td class="mono muted hide-phone">${s.host}</td>
      <td class="hide-phone">${copyTag(s)} ${s.tags.map((tag) => h`<span class="tag">${tag}</span> `)}</td>
      <td class="num hide-phone">${num(s.stats?.files)}</td>
      <td class="num">${bytes(s.stats?.bytes ?? null)}</td>
      <td class="num">${bytes(s.stats?.newBytes ?? null, { plus: true })}</td>
      <td class="num hide-phone">${duration(s.stats?.seconds)}</td>
      <td style="width:44px"><button class="btn ghost icon sm" data-menu="${k}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td></tr>
      ${d ? h`<tr class="click ln warn sub-row" data-k="${k}"><td class="cb"></td><td></td><td colspan="10">${damageLine(s, d)}</td></tr>` : ""}`;
  }

  async function forgetBad(u) {
    if (!(await forgetUnreadable(u))) return;
    await fetchAll();
    toolbar();
    draw();
  }

  function phoneCard(s) {
    const errs = s.stats?.errors ?? 0;
    return h`<a class="card m-card" href="#/snapshots/${s.repo}/${s.id}" style="margin-top:8px">
      <div class="top"><span class="ttl mono">${clock(s.time)} · ${s.source} ${copyTag(s)}</span><span class="meta">${s.id.slice(0, 8)} ${icon("chevron-right")}</span></div>
      <div class="grid3"><div><div class="l">${t("Size")}</div><div class="v">${bytes(s.stats?.bytes ?? null)}</div></div><div><div class="l">${t("Added")}</div><div class="v">${bytes(s.stats?.newBytes ?? null, { plus: true })}</div></div>
        <div><div class="l">${t("Errors")}</div><div class="v">${errs ? h`<span style="color:var(--warn)">${icon("triangle-alert")}</span> ${errs}` : "0"}</div></div></div></a>`;
  }

  function runningNote() {
    return active.map((r) => {
      const p = r.progress;
      const pct = p?.bytesToRead ? Math.min(99, Math.floor((p.bytesRead / p.bytesToRead) * 100)) : null;
      return h`<span class="day-run">${badge("running")} <b>${r.source}</b> <span class="mono small muted">${pct === null ? "…" : `${pct}%`}${p?.bytesToRead ? `, ${bytes(p.bytesRead)} / ${bytes(p.bytesToRead)}` : ""}</span> <span class="muted small hide-phone">${t("Snapshot appears when the run ends")}</span></span>`;
    });
  }

  function drawChart(rows, listed = new Set()) {
    const N = 35;
    const keys = lastDays(N);
    const index = new Map(keys.map((k, i) => [k, i]));
    const buckets = Array.from({ length: N }, () => ({ ok: 0, err: 0 }));
    for (const s of rows) {
      const i = index.get(dayKey(s.time));
      if (i !== undefined) buckets[i][s.stats?.errors ? "err" : "ok"]++;
    }
    const max = Math.max(1, ...buckets.map((b) => b.ok + b.err));
    const W = 1100, H = 150, B = 120, bw = W / N;
    let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t("Snapshots per day"))}">`;
    buckets.forEach((b, i) => {
      const x = i * bw + 3;
      const tot = b.ok + b.err;
      svg += `<rect x="${x}" y="${B - 1}" width="${bw - 6}" height="2" fill="var(--border)"/>`;
      if (!tot) return;
      const hOk = (b.ok / max) * (B - 24), hErr = (b.err / max) * (B - 24);
      svg += `<rect class="barr${listed.has(keys[i]) ? "" : " old"}" x="${x}" y="${B - hOk}" width="${bw - 6}" height="${hOk}" rx="2"><title>${esc(tn("{n} snapshot", "{n} snapshots", tot))}</title></rect>`;
      if (b.err) svg += `<rect class="barr err" x="${x}" y="${B - hOk - hErr}" width="${bw - 6}" height="${hErr}" rx="2"/>`;
      svg += `<text x="${x + (bw - 6) / 2}" y="${B - hOk - hErr - 6}" text-anchor="middle" style="fill:var(--text)">${tot}</text>`;
    });
    for (let i = 0; i < N; i += 7) {
      svg += `<text x="${i * bw + 3}" y="${H - 6}">${dayKeyLabel(keys[i])}</text>`;
    }
    el.querySelector("#chart").innerHTML = h`<div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap"><div><h3 style="margin:0">${t("Snapshots per day, last 5 weeks")}</h3>
      <div class="muted small" style="margin-top:4px">${t("Older days thin out under each source's retention.")}</div></div>
      <div class="legend"><span><i style="background:var(--accent)"></i>${t("In the list below")}</span><span><i style="background:color-mix(in srgb, var(--accent) 35%, var(--surface))"></i>${t("Older")}</span><span><i style="background:var(--warn)"></i>${t("With read errors")}</span></div></div>${raw(svg + "</svg>")}`.s;
    el.querySelectorAll("#chart .legend i").forEach((i) => Object.assign(i.style, { width: "8px", height: "8px", borderRadius: "2px", display: "inline-block" }));
  }

  function drawBulk() {
    const box = el.querySelector("#bulk");
    if (!selected.size) return (box.innerHTML = "");
    const list = [...selected.values()];
    const isAdmin = can(session, "admin");
    box.innerHTML = h`<div class="bulkbar"><b>${tn("{n} selected", "{n} selected", list.length)}</b>
      <span class="mono small muted">${list.length === 1 ? `${list[0].id.slice(0, 8)} ${list[0].source}, ${bytes(list[0].stats?.bytes ?? null)}` : bytes(list.reduce((a, s) => a + (s.stats?.bytes ?? 0), 0))}</span>
      <span class="grow"></span><span class="muted small hide-phone">${t("Forget frees space at the next prune")}</span>
      <button class="btn ghost" id="clear">${icon("x")}${t("Clear")}</button>
      ${list.length === 2 ? h`<button class="btn secondary" id="compare" ${list[0].repo === list[1].repo && list[0].source === list[1].source ? "" : h`disabled title="${t("Pick two snapshots of one source")}"`}>${icon("arrow-left-right")}${t("Compare")}</button>` : ""}
      <button class="btn danger" id="forget" ${isAdmin ? "" : "disabled"}>${icon("trash-2")}${t("Forget…")}</button>${isAdmin ? "" : adminTag()}</div>`.s;
    box.querySelector("#clear").onclick = () => {
      selected.clear();
      draw();
    };
    box.querySelector("#forget").onclick = () => forget(list);
    box.querySelector("#compare")?.addEventListener("click", () => {
      // The newer one is browsed, marked against the older one.
      const [older, newer] = [...list].sort((a, b) => a.time.localeCompare(b.time));
      navigate(`snapshots/${newer.repo}/${newer.id}?against=${older.id}`);
    });
  }

  async function forget(list) {
    const ok = await modal({
      title: tn("Forget {n} snapshot?", "Forget {n} snapshots?", list.length),
      body: h`<div class="notice warn">${icon("triangle-alert")}<div>${t("Forgotten snapshots cannot be restored. Their data is freed at the next prune of the repository; files still used by other snapshots stay.")}</div></div>
        <div class="what-list">${list.map((s) => h`<div><span>${s.id.slice(0, 8)} · ${s.source} · ${stamp(Date.parse(s.time))}</span><span>${s.repo}</span></div>`)}</div>
        <div class="field"><label for="confirm-word">${ht("Type {word} to confirm", { word: h`<b class="mono">forget</b>` })}</label><div class="input-wrap"><input class="input mono" id="confirm-word" autocomplete="off" /><span class="word-ok" hidden>${icon("check")}</span></div></div>`,
      actions: [{ label: tn("Forget {n} snapshot", "Forget {n} snapshots", list.length), kind: "danger", icon: "trash-2", value: true }],
      onMount: (m) => {
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-word").addEventListener("input", (e) => {
          const ok = e.target.value.trim() === "forget";
          btn.disabled = !ok;
          m.querySelector(".word-ok").hidden = !ok;
        });
        m.querySelector("#confirm-word").focus();
      },
    });
    if (!ok) return;
    const byRepo = new Map();
    for (const s of list) byRepo.set(s.repo, [...(byRepo.get(s.repo) ?? []), s.id]);
    try {
      let n = 0;
      for (const [repo, ids] of byRepo) n += (await api(`/api/repos/${encodeURIComponent(repo)}/forget`, { method: "POST", body: { ids } })).removed.length;
      toast(tn("{n} snapshot forgotten", "{n} snapshots forgotten", n), "ok");
      for (const s of list) selected.delete(key(s));
      await fetchAll();
      toolbar();
      draw();
    } catch (e) {
      toastError(e);
    }
  }

  toolbar();
  draw();
}

function parentOf(p) {
  const i = p.lastIndexOf("/");
  return i > 0 ? p.slice(0, i) : "";
}
