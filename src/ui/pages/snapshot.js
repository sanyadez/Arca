// Snapshot browser: folder tree, files with new/changed marks against the parent snapshot, restore.
import { zoneTag, api, bytes, can, clock, dayTime, copyText, duration, h, ht, icon, modal, modeString, num, raw, stamp, t, tn, toast, toastError, trigger } from "../lib.js";
import { copyTag } from "../copies.js";

const PAGE = 200;

export async function page(el, { repo, id }, { session, navigate }) {
  const qs = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const snap = await api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(id)}`);
  // ?against=<id>: Compare in Snapshots, with a snapshot chosen there instead of the previous one.
  const against = qs.get("against");
  let compare = !!snap.parent || !!against;
  let path = qs.get("path") ?? "";
  let listing = null;
  const selected = new Map(); // path → item
  const expanded = new Set([""]);
  const treeCache = new Map(); // path → items (dirs only) of that folder
  const st = snap.stats ?? {};
  if (snap.made && st.files === 1) return dumpPage();

  el.innerHTML = h`
    <div class="crumbs"><a href="#/snapshots">${t("Snapshots")}</a>${icon("chevron-right")}<a href="#/sources/${encodeURIComponent(snap.source)}">${snap.source}</a>${icon("chevron-right")}<span class="cur mono">${snap.id.slice(0, 8)}</span></div>
    <div class="page-head">
      <div><h1>${ht("Snapshot {id}", { id: h`<span class="mono" style="font-weight:600">${snap.id.slice(0, 8)}</span>` })}</h1>
        <div class="meta-line"><span>${dayTime(snap.time)}${zoneTag()}</span>·<span>${ht("host {host}", { host: h`<span class="mono">${snap.host}</span>` })}</span>·<span>${tn("{n} file", "{n} files", st.files)}</span>·<span class="mono">${bytes(st.bytes ?? null)}</span>·<span>${ht("{size} new", { size: h`<span class="mono">${bytes(st.newBytes ?? null, { plus: true })}</span>` })}</span>·<span class="mono">${duration(st.seconds)}</span>${snap.tags.length ? h`·<span>${ht("tags {tags}", { tags: h`${snap.tags.map((tag) => h`<span class="tag">${tag}</span> `)}` })}</span>` : ""}${snap.origin ? h`·<span>${copyTag(snap)}</span>` : ""}</div></div>
      <div class="actions">
        ${snap.parent || against ? h`<label class="switch"><input type="checkbox" id="cmp" ${compare ? raw("checked") : ""} />${against ? t("Compare with {id}", { id: against.slice(0, 8) }) : t("Compare with previous")}</label>` : ""}
        <button class="btn secondary" id="restore-all" ${can(session, "restore") ? "" : "disabled"}>${icon("history")}${t("Restore whole snapshot…")}</button>
      </div>
    </div>
    <div class="browser">
      <div class="card tree-pane">
        <label class="search">${icon("search")}<input class="input" id="find" type="search" placeholder="${t("Find in this snapshot…")}" /></label>
        <div id="tree"></div>
      </div>
      <div class="card" id="folder"></div>
    </div>
    <div id="bulk"></div>`.s;

  el.querySelector("#cmp")?.addEventListener("change", (e) => {
    compare = e.target.checked;
    treeCache.clear();
    openFolder(path);
  });
  el.querySelector("#restore-all").onclick = () => restoreDialog([]);
  let ft;
  el.querySelector("#find").addEventListener("input", (e) => {
    clearTimeout(ft);
    ft = setTimeout(() => find(e.target.value.trim()), 350);
  });

  async function fetchFolder(p, offset = 0) {
    const q = new URLSearchParams({ path: p, limit: String(PAGE), offset: String(offset) });
    if (compare) q.set("compare", "1");
    if (compare && against) q.set("against", against);
    return api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(snap.id)}/browse?${q}`);
  }

  async function openFolder(p) {
    path = p;
    // expand all ancestors so the tree shows where we are
    let acc = "";
    for (const seg of p.split("/").filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      expanded.add(acc);
    }
    el.querySelector("#folder").innerHTML = h`<div class="empty-ok">${icon("loader-circle", "spin")}${t("Loading…")}</div>`.s;
    try {
      listing = await fetchFolder(p);
      treeCache.set(p, listing.items.filter((i) => i.type === "dir"));
      drawFolder();
      await drawTree();
    } catch (e) {
      el.querySelector("#folder").innerHTML = h`<div class="notice danger">${icon("triangle-alert")}<div>${e.message}</div></div>`.s;
    }
  }

  // A snapshot of another source or folder has nothing in common path by path.
  const otherRoot = (c) => c && (c.source !== snap.source || c.root !== snap.root);
  const full = (name) => (path ? `${path}/${name}` : name);
  const root = () => snap.root.replace(/^ssh:\/\/[^/]+/, "");
  const shownPath = (p) => (root() + (p ? `/${p}` : "")).replace(/\/+/g, "/");

  function drawFolder() {
    const l = listing;
    el.querySelector("#folder").innerHTML = h`
      <div class="card-head" style="font-weight:400;flex-wrap:wrap"><span><span class="mono" style="font-weight:600">${shownPath(path)}</span> <span class="muted small">· ${tn("{n} item", "{n} items", l.total)}</span></span>
        ${l.comparedWith ? h`<span class="muted small">${ht("Compared with {id} {time}", { id: h`<span class="mono" style="color:var(--text)">${l.comparedWith.id.slice(0, 8)}</span>`, time: stamp(Date.parse(l.comparedWith.time)) })}</span>` : ""}</div>
      ${otherRoot(l.comparedWith) ? h`<div class="notice warn" style="margin:0 16px 12px">${icon("triangle-alert")}<div>${l.comparedWith.source !== snap.source
        ? t("{id} is a snapshot of another source, {source}: every file here shows as new and its files as removed.", { id: l.comparedWith.id.slice(0, 8), source: l.comparedWith.source })
        : t("{id} was taken of another folder, {root}: every file here shows as new and its files as removed.", { id: l.comparedWith.id.slice(0, 8), root: l.comparedWith.root.replace(/^ssh:\/\/[^/]+/, "") })}</div></div>` : ""}
      ${path ? h`<button class="list-row btn ghost" id="up" style="width:100%;justify-content:flex-start;border-radius:0">${icon("chevron-left")}<span class="mono small">..</span></button>` : ""}
      <div class="table-wrap"><table class="t">
        <thead><tr><th class="cb"><input type="checkbox" class="cbx" id="all" aria-label="${t("Select all")}" /></th><th>${t("Name")}</th>${compare ? h`<th class="hide-phone">${t("Change")}</th>` : ""}<th class="right hide-phone">${t("Size")}</th><th class="hide-phone">${t("Modified")}</th><th class="hide-phone">${t("Permissions")}</th><th class="hide-phone">${t("Owner")}</th></tr></thead>
        <tbody>${l.items.map((it) => {
          const p = full(it.name);
          const sel = selected.has(p);
          return h`<tr class="${it.type === "dir" ? "click" : ""} ${sel ? "picked" : ""}" data-p="${p}" data-dir="${it.type === "dir" ? "1" : ""}">
            <td class="cb"><input type="checkbox" class="cbx" data-sel="${p}" ${sel ? raw("checked") : ""} aria-label="${t("Select {name}", { name: it.name })}" /></td>
            <td class="mono" style="font-size:var(--text-sm)">${icon(it.type === "dir" ? "folder" : it.type === "symlink" ? "link" : "file")} ${it.name}${it.type === "dir" ? "/" : ""}${it.target ? h` <span class="muted">→ ${it.target}</span>` : ""}${it.damaged ? h` <span class="tag damaged" title="${t("The last check found part of this file's data missing or damaged")}">${t("damaged")}</span>` : ""}
              <div class="sub show-phone">${it.change === "new" ? h`<span class="tag new">${t("new")}</span> ` : it.change === "changed" ? h`<span class="tag changed">${t("changed")}</span> ` : ""}${it.type === "dir" ? "" : `${bytes(it.size ?? 0)} · `}${stamp(it.mtime)}</div></td>
            ${compare ? h`<td class="hide-phone nowrap">${it.change === "new" ? h`<span class="tag new">${t("new")}</span>` : it.change === "changed" ? h`<span class="tag changed">${t("changed")}</span>` : ""}${it.type === "dir" && it.added ? h` <span class="mono small muted">${bytes(it.added, { plus: true })}</span>` : ""}</td>` : ""}
            <td class="num hide-phone">${it.type === "dir" ? "—" : bytes(it.size ?? 0)}</td>
            <td class="mono nowrap hide-phone">${stamp(it.mtime)}</td>
            <td class="mono muted hide-phone">${modeString(it.mode, it.type)}</td>
            <td class="mono muted hide-phone">${it.uid}:${it.gid}</td></tr>`;
        })}${(l.removed ?? []).map((it) => h`<tr class="removed" title="${t("Only in {id}: it cannot be restored from this snapshot", { id: l.comparedWith.id.slice(0, 8) })}">
            <td class="cb"></td>
            <td class="mono" style="font-size:var(--text-sm)">${icon(it.type === "dir" ? "folder" : it.type === "symlink" ? "link" : "file")} <span class="rm-name">${it.name}${it.type === "dir" ? "/" : ""}</span>
              <div class="sub show-phone"><span class="tag removed">${t("removed")}</span> ${it.type === "dir" ? "" : `${bytes(it.size ?? 0)} · `}${stamp(it.mtime)}</div></td>
            ${compare ? h`<td class="hide-phone nowrap"><span class="tag removed">${t("removed")}</span></td>` : ""}
            <td class="num hide-phone">${it.type === "dir" ? "—" : bytes(it.size ?? 0)}</td>
            <td class="mono nowrap hide-phone">${stamp(it.mtime)}</td>
            <td class="hide-phone"></td><td class="hide-phone"></td></tr>`)}</tbody></table></div>
      <div class="pager"><span>${t("{shown} of {total} in this folder", { shown: num(l.items.length), total: num(l.total) })}${l.removed?.length ? h` · ${tn("{n} removed", "{n} removed", l.removed.length)}` : ""}</span>
        <div class="btns">${l.items.length < l.total ? h`<button class="btn secondary" id="load-more">${icon("chevron-down")}${t("Load more")}</button>` : ""}</div></div>`.s;
    const f = el.querySelector("#folder");
    f.querySelector("#up")?.addEventListener("click", () => openFolder(path.split("/").slice(0, -1).join("/")));
    f.querySelectorAll("tr[data-dir='1']").forEach((r) => (r.onclick = (e) => {
      if (!e.target.closest("input,.cb")) openFolder(r.dataset.p);
    }));
    f.querySelectorAll("input[data-sel]").forEach((c) => (c.onchange = () => {
      const it = listing.items.find((i) => full(i.name) === c.dataset.sel);
      c.checked ? selected.set(c.dataset.sel, it) : selected.delete(c.dataset.sel);
      c.closest("tr").classList.toggle("picked", c.checked);
      drawBulk();
    }));
    const allBox = f.querySelector("#all");
    const inFolder = listing.items.filter((i) => selected.has(full(i.name))).length;
    allBox.checked = inFolder > 0 && inFolder === listing.items.length;
    allBox.indeterminate = inFolder > 0 && inFolder < listing.items.length;
    allBox.onchange = () => {
      for (const it of listing.items) allBox.checked ? selected.set(full(it.name), it) : selected.delete(full(it.name));
      drawFolder();
      drawBulk();
    };
    f.querySelector("#load-more")?.addEventListener("click", async () => {
      const more = await fetchFolder(path, listing.items.length);
      listing.items.push(...more.items);
      drawFolder();
    });
  }

  async function drawTree() {
    const box = el.querySelector("#tree");
    const lines = [];
    const walk = async (p, depth) => {
      let kids = treeCache.get(p);
      if (!kids) {
        kids = (await fetchFolder(p)).items.filter((i) => i.type === "dir");
        treeCache.set(p, kids);
      }
      for (const k of kids) {
        const kp = p ? `${p}/${k.name}` : k.name;
        const open = expanded.has(kp);
        lines.push(h`<div class="tnode ${kp === path ? "cur" : ""}" data-tp="${kp}" style="padding-left:${8 + depth * 16}px">
          <span class="tw" data-tog="${kp}">${icon(open ? "chevron-down" : "chevron-right")}</span>${icon("folder")}<span class="nm">${k.name}</span>${compare && k.added ? h`<span class="ad">${bytes(k.added, { plus: true })}</span>` : ""}</div>`);
        if (open) await walk(kp, depth + 1);
      }
    };
    lines.push(h`<div class="tnode ${path === "" ? "cur" : ""}" data-tp=""><span class="tw">${icon("chevron-down")}</span>${icon("folder")}<span class="nm">${shownPath("")}</span></div>`);
    await walk("", 1);
    box.innerHTML = lines.map((l) => l.s).join("");
    box.querySelectorAll("[data-tog]").forEach((t) => (t.onclick = async (e) => {
      e.stopPropagation();
      const p = t.dataset.tog;
      expanded.has(p) ? expanded.delete(p) : expanded.add(p);
      await drawTree();
    }));
    box.querySelectorAll("[data-tp]").forEach((n) => (n.onclick = () => openFolder(n.dataset.tp)));
  }

  async function find(q) {
    if (q.length < 2) return drawTree();
    const box = el.querySelector("#tree");
    box.innerHTML = h`<div class="empty-ok">${icon("loader-circle", "spin")}${t("Searching…")}</div>`.s;
    try {
      const r = await api(`/api/search?${new URLSearchParams({ q, repo, snapshot: snap.id })}`);
      box.innerHTML = r.hits.length
        ? r.hits.map((x) => h`<div class="tnode" data-hit="${x.path}" title="${x.path}">${icon(x.type === "dir" ? "folder" : "file")}<span class="nm">${x.path}</span></div>`.s).join("")
        : h`<div class="empty-ok">${t("No match.")}</div>`.s;
      box.querySelectorAll("[data-hit]").forEach((n) => (n.onclick = () => {
        const p = n.dataset.hit;
        const hit = r.hits.find((x) => x.path === p);
        openFolder(hit.type === "dir" ? p : p.split("/").slice(0, -1).join("/"));
      }));
    } catch (e) {
      box.innerHTML = h`<div class="notice danger">${icon("triangle-alert")}<div>${e.message}</div></div>`.s;
    }
  }

  function drawBulk() {
    const box = el.querySelector("#bulk");
    if (!selected.size) return (box.innerHTML = "");
    const items = [...selected.values()];
    const size = items.reduce((a, i) => a + (i.type === "dir" ? 0 : (i.size ?? 0)), 0);
    box.innerHTML = h`<div class="bulkbar"><b>${tn("{n} item", "{n} items", items.length)}</b><span class="mono small muted">${bytes(size)}${items.some((i) => i.type === "dir") ? ` ${t("+ folders")}` : ""}</span>
      <span class="grow"></span><button class="btn ghost" id="clear">${icon("x")}${t("Clear")}</button>
      <button class="btn primary" id="restore-sel" ${can(session, "restore") ? "" : "disabled"}>${icon("history")}${t("Restore selected…")}</button></div>`.s;
    box.querySelector("#clear").onclick = () => {
      selected.clear();
      drawFolder();
      drawBulk();
    };
    box.querySelector("#restore-sel").onclick = () => restoreDialog([...selected.keys()]);
  }

  async function restoreDialog(paths) {
    const items = paths.map((p) => [p, selected.get(p)]);
    const total = items.reduce((a, [, i]) => a + (i?.type === "dir" ? 0 : (i?.size ?? 0)), 0);
    const defName = `${snap.source}-${snap.id.slice(0, 8)}`.replace(/[^\w.-]+/g, "-");
    const rootDir = snap.restoreRoot.replace(/\/+$/, "");
    let mEl = null;
    const label = paths.length ? tn("Restore {n} item", "Restore {n} items", paths.length) : t("Restore snapshot");
    const v = await modal({
      title: ht("Restore from {id}", { id: h`<span class="mono">${snap.id.slice(0, 8)}</span>` }),
      body: h`<div class="muted" style="margin-top:-8px">${t("{source} on {host}, {time}", { source: snap.source, host: snap.host, time: stamp(Date.parse(snap.time)) })}</div>
        <div><div style="display:flex;justify-content:space-between"><b>${t("What")}</b><span class="mono small muted">${paths.length ? (items.some(([, i]) => i?.type === "dir") ? (total ? t("{items}, {size} + folders", { items: tn("{n} item", "{n} items", paths.length), size: bytes(total) }) : tn("{n} item", "{n} items", paths.length)) : tn("{n} item, {size}", "{n} items, {size}", paths.length, { size: bytes(total) })) : tn("{n} file, {size}", "{n} files, {size}", st.files, { size: bytes(st.bytes ?? null) })}</span></div>
          <div class="what-list" style="margin-top:8px">${paths.length ? items.map(([p, i]) => h`<div><span>${shownPath(p)}${i?.type === "dir" ? "/" : ""}</span><span>${i?.type === "dir" ? t("folder") : bytes(i?.size ?? 0)}</span></div>`) : h`<div><span>${t("{path} — the whole snapshot", { path: shownPath("") })}</span></div>`}</div></div>
        <div class="field"><b>${t("Restore to")}</b>
          <label for="target" style="display:flex;justify-content:space-between;font-weight:500">${t("Target folder")} <span class="muted small" style="font-weight:400">${t("on this server · generated, editable")}</span></label>
          <div class="prefix-input">${icon("folder")}<span class="pre">${rootDir}/</span><input id="target" value="${defName}" spellcheck="false" /></div>
          <span class="hint">${t("Arca never overwrites: the folder must be new or empty.")}</span></div>
        <label class="check"><input type="checkbox" id="owners" checked /> ${t("Keep permissions and owners")}</label>
        <label class="check"><input type="checkbox" id="verify" checked /> ${t("Verify after restore")}</label>
        <div class="notice info">${icon("info")}<div>${ht("Need it on another machine? Copy the folder from this server, or use {cmd} there.", { cmd: h`<span class="mono">arca-restore</span>` })}</div></div>`,
      actions: [{ label, kind: "primary", icon: "history", value: "go" }],
      onMount: (m) => {
        mEl = m;
        m.querySelector("#target").addEventListener("input", (e) => (m.dataset.target = e.target.value));
        m.dataset.target = defName;
        m.querySelector("#owners").onchange = (e) => (m.dataset.owners = e.target.checked ? "1" : "0");
        m.querySelector("#verify").onchange = (e) => (m.dataset.verify = e.target.checked ? "1" : "0");
      },
    });
    const m = mEl;
    if (v !== "go") return;
    try {
      const r = await api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(snap.id)}/restore`, {
        method: "POST",
        body: { paths: paths.length ? paths : undefined, target: (m.dataset.target ?? defName).trim(), owners: m.dataset.owners !== "0", verify: m.dataset.verify !== "0" },
      });
      toast(ht("Restore started · {link}", { link: h`<a href="#/runs/${r.runId}">${t("open run #{id}", { id: r.runId })}</a>` }), "ok");
      navigate(`runs/${r.runId}`);
    } catch (e) {
      toastError(e);
    }
  }

  /** A snapshot of a database / command source: one file, how it was made and how to load it back. */
  /** Two dumps compared: what changed in size, lines and time to make. */
  function compareCard(other, res) {
    if (!other) return h`<div class="notice danger">${icon("triangle-alert")}<div>${t("Snapshot {id} to compare with is not in {repo}.", { id: against.slice(0, 8), repo })}</div></div>`;
    const os = other.stats ?? {};
    const lines = res?.lines ?? null;
    const oLines = other.made?.run?.command?.lines ?? null;
    // the change between the numbers as shown: 8s and 1s are 7s apart, whatever the fractions behind them
    const secs = (x) => (typeof x === "number" ? Math.round(x) : x);
    const diff = (a, b, fmt) => (a === null || b === null || a === undefined || b === undefined ? "—" : fmt(a - b));
    const row = (label, mine, theirs, change) => h`<tr><td>${label}</td><td class="mono right">${theirs}</td><td class="mono right">${mine}</td><td class="mono right">${change}</td></tr>`;
    // What each one dumped: the command line kept in the snapshot (command://<where>/<command>), never a password.
    const what = (s) => (s.root?.startsWith("command://") ? s.root.replace(/^command:\/\/[^/]*\//, "") : null);
    const mineWhat = what(snap), theirWhat = what(other);
    const same = mineWhat === theirWhat;
    const whatCell = (w) => h`<td class="mono small right" style="white-space:normal;overflow-wrap:anywhere">${w ?? "—"}</td>`;
    const warn = theirWhat === null
      ? t("{id} is not a dump but a snapshot of the folder {root}: the numbers below compare different things.", { id: other.id.slice(0, 8), root: other.root.replace(/^ssh:\/\/[^/]+/, "") })
      : !same
        ? t("{id} was made by another command: the numbers below compare different dumps, not one database over time.", { id: other.id.slice(0, 8) })
        : "";
    return h`<div class="card" id="dump-compare"><div class="card-head" style="font-weight:400"><div><b style="font-weight:600;display:block">${t("Compared with {id}", { id: other.id.slice(0, 8) })}</b><span class="muted small">${dayTime(other.time)}${zoneTag()}</span></div></div>
      ${warn ? h`<div class="notice warn" id="compare-differs" style="margin:12px 16px">${icon("triangle-alert")}<div>${warn}</div></div>` : ""}
      <div class="table-wrap"><table class="t"><thead><tr><th></th><th class="right">${other.id.slice(0, 8)}</th><th class="right">${snap.id.slice(0, 8)}</th><th class="right">${t("Change")}</th></tr></thead><tbody>
        <tr id="compare-what"><td>${t("What")}</td>${whatCell(theirWhat)}${whatCell(mineWhat)}<td class="right">${same ? h`<span class="muted">${t("same")}</span>` : h`<span style="color:var(--warn)">${t("different")}</span>`}</td></tr>
        ${row(t("Size"), bytes(st.bytes ?? null), bytes(os.bytes ?? null), diff(st.bytes, os.bytes, (d) => bytes(d, { plus: true })))}
        ${row(t("Lines"), lines === null ? "—" : num(lines), oLines === null ? "—" : num(oLines), diff(lines, oLines, (d) => `${d > 0 ? "+" : ""}${num(d)}`))}
        ${row(t("Took"), duration(st.seconds), duration(os.seconds), diff(secs(st.seconds), secs(os.seconds), (d) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${duration(Math.abs(d))}`))}
      </tbody></table></div></div>`;
  }

  async function dumpPage() {
    const [list, history] = await Promise.all([
      api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(snap.id)}/browse?path=&limit=5`),
      api(`/api/snapshots?repo=${encodeURIComponent(repo)}&source=${encodeURIComponent(snap.source)}`).catch(() => []),
    ]);
    // Compare in Snapshots with two dumps: size, lines and time side by side.
    const other = against ? await api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(against)}`).catch(() => null) : null;
    const file = list.items.find((i) => i.type === "file") ?? list.items[0];
    const res = snap.made.run?.command ?? null;
    const c = snap.made.command;
    const host = (snap.made.path ?? "").startsWith("ssh://") ? snap.made.path.replace(/^ssh:\/\/(?:([^@/]+)@)?([^/:]+).*$/, "$2") : snap.host;
    const hostUser = (snap.made.path ?? "").match(/^ssh:\/\/([^@/]+)@/)?.[1];
    const prevBytes = snap.parentInfo?.bytes ?? null;
    const name = file?.name ?? "dump";
    const sorted = history.filter((x) => x.stats).sort((a, b) => b.time.localeCompare(a.time));
    const idx = sorted.findIndex((x) => x.id === snap.id);
    const last5 = sorted.slice(Math.max(0, idx), Math.max(0, idx) + 5);
    const loads = loadBack(c, name, res);
    el.innerHTML = h`
      <div class="crumbs"><a href="#/snapshots">${t("Snapshots")}</a>${icon("chevron-right")}<a href="#/sources/${encodeURIComponent(snap.source)}">${snap.source}</a>${icon("chevron-right")}<span class="cur mono">${snap.id.slice(0, 8)}</span></div>
      <div class="page-head">
        <div><h1>${ht("Snapshot {id}", { id: h`<span class="mono" style="font-weight:600">${snap.id.slice(0, 8)}</span>` })} <span class="tag">${icon("database")}${c?.preset === "custom" ? t("Command") : t("Database")}</span></h1>
          <div class="meta-line"><span>${dayTime(snap.time)}${zoneTag()}</span>·<span>${t("from {host}", { host })}</span>·<span>${t("kept in {repo}", { repo })}</span>${snap.origin ? h`·<span>${copyTag(snap)}</span>` : ""}</div></div>
        <div class="actions">
          <button class="btn secondary" id="restore-file" ${can(session, "restore") ? "" : "disabled"}>${icon("history")}${t("Restore…")}</button>
          <button class="btn primary" id="download" ${can(session, "restore") ? "" : "disabled"}>${icon("download")}${t("Download|action")}</button>
        </div>
      </div>
      <div class="side-grid dump-grid">
        <div class="stack" style="gap:20px;min-width:0">
          ${against ? compareCard(other, res) : ""}
          <div class="card pad stack">
            <div style="display:flex;gap:14px;align-items:center"><span class="choice-ic">${icon("file-code")}</span><div style="min-width:0"><b class="mono" style="font-size:var(--text-lg)">${name}</b><div class="muted small">${res?.lines ? t("The only file in this snapshot · {n} lines", { n: num(res.lines) }) : t("The only file in this snapshot")}</div></div></div>
            <div class="dump-stats">
              <div><span class="muted small">${t("Size")}</span><b class="mono">${bytes(st.bytes ?? file?.size ?? 0)}</b><span class="muted small">${res?.kind ? t("of plain SQL") : res?.binary ? t("binary") : ""}</span></div>
              <div><span class="muted small">${t("Since previous")}</span><b class="mono">${prevBytes === null ? "—" : bytes((st.bytes ?? 0) - prevBytes, { plus: true })}</b><span class="muted small">${prevBytes === null ? t("first dump") : t("{size} before", { size: bytes(prevBytes) })}</span></div>
              <div><span class="muted small">${t("Added to {repo}", { repo })}</span><b class="mono">${bytes(st.newBytes ?? 0)}</b><span class="muted small">${t("new data")}</span></div>
              <div><span class="muted small">${t("Exit code")}</span><b class="mono">${res?.exitCode ?? "—"}</b><span class="muted small">${res ? (res.stderr ? t("something on stderr") : t("nothing on stderr")) : ""}</span></div>
            </div>
            ${res?.complete ? h`<div class="small" style="border-top:1px solid var(--border);padding-top:12px">${icon("circle-check", "ok-ic")} ${t("Complete, ends with:")} <span class="mono">${closing(c)}</span></div>` : ""}
            ${res?.stderr ? h`<div><b class="small">${t("Errors (stderr)")}</b><pre class="code pre">${res.stderr}</pre></div>` : ""}
          </div>
          ${res?.head ? h`<div class="card"><div class="card-head" style="font-weight:400"><div><b style="font-weight:600;display:block">${t("Preview")}</b><span class="muted small">${res.binary ? t("Binary output · first 64 bytes") : t("First lines of {n}", { n: num(res.lines) })}</span></div><button class="btn ghost sm" data-copy="${res.head}">${icon("copy")}${t("Copy")}</button></div>
            <pre class="dump-preview">${res.binary ? res.head : res.head.split("\n").map((l, i) => h`<span class="ln">${i + 1}</span>${l}\n`)}</pre></div>` : ""}
        </div>
        <div class="stack" style="gap:20px;min-width:0">
          ${loads ? h`<div class="card pad stack"><div><h3 style="margin:0">${t("Load it back")}</h3><div class="muted small">${host !== snap.host || (snap.made.path ?? "").startsWith("ssh://") ? t("Download {file}, copy it to {host}, then run this there.", { file: name, host }) : t("Download {file}, then run this where the database is.", { file: name })}</div></div>
            <div class="notice warn">${icon("triangle-alert")}<div>${t("Load it into an empty database. The dump does not delete anything first, so in a database with data it fails halfway or mixes old and new rows.")}</div></div>
            ${loads.map(([label, cmds]) => h`<div class="stack" style="gap:8px"><b class="small">${label}</b>${cmds.map((cmd) => h`<div class="code wrap" style="padding-right:56px">${cmd}<button class="btn ghost sm icon copy" data-copy="${cmd}" aria-label="${t("Copy")}">${icon("copy")}</button></div>`)}</div>`)}</div>` : ""}
          ${last5.length > 1 ? h`<div class="card pad"><h3 style="margin:0">${t("Size of the last {n} dumps", { n: last5.length })}</h3><div class="muted small">${t("A sudden drop often means the dump lost something.")}</div>
            <div class="dump-sizes">${last5.map((x, i) => {
              const prev = last5[i + 1]?.stats?.bytes;
              const d = prev === undefined ? null : x.stats.bytes - prev;
              return h`<a class="dump-size ${x.id === snap.id ? "cur" : ""}" href="#/snapshots/${encodeURIComponent(repo)}/${x.id}"><span>${dayTime(x.time)}</span><span class="mono right">${bytes(x.stats.bytes)}</span><span class="mono muted right ${d !== null && prev && d < -prev * 0.2 ? "bad-text" : ""}">${d === null ? "" : bytes(d, { plus: true })}</span></a>`;
            })}</div></div>` : ""}
          <div class="card pad stack"><h3 style="margin:0">${t("How it was made")}</h3>
            ${c ? h`<div><span class="muted small">${t("Command")}</span><div class="code wrap" style="padding-right:56px;margin-top:6px">${c.text}<button class="btn ghost sm icon copy" data-copy="${c.text}" aria-label="${t("Copy")}">${icon("copy")}</button></div></div>` : ""}
            <dl class="kv" style="grid-template-columns:110px 1fr">
              <dt>${t("Host")}</dt><dd style="text-align:left">${hostUser ? t("{host}, as {user}", { host, user: hostUser }) : host}</dd>
              ${res ? h`<dt>${t("Took")}</dt><dd style="text-align:left">${duration(Math.max(1, Math.round(res.durationMs / 1000)))}</dd>` : ""}
              ${snap.made.run ? h`<dt>${t("Started by")}</dt><dd style="text-align:left">${trigger(snap.made.run.trigger, snap.made.run.started)}, <a href="#/runs/${snap.made.run.id}">${t("run #{id}", { id: snap.made.run.id })}</a></dd>` : ""}
            </dl></div>
        </div>
      </div>`.s;
    el.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    el.querySelector("#restore-file").onclick = () => {
      if (file) selected.set(file.name, file);
      restoreDialog(file ? [file.name] : []);
    };
    el.querySelector("#download").onclick = async () => {
      try {
        const r = await api(`/api/repos/${encodeURIComponent(repo)}/snapshots/${encodeURIComponent(snap.id)}/download`, { method: "POST", body: { path: name, raw: true } });
        const a = document.createElement("a");
        a.href = r.url;
        a.download = r.filename;
        document.body.append(a);
        a.click();
        a.remove();
      } catch (e) {
        toastError(e);
      }
    };
  }

  await openFolder(path);
  if (qs.get("restore") === "all") restoreDialog([]);
}

const closing = (c) => (c?.preset === "postgres" ? (c.db === "all" ? "-- PostgreSQL database cluster dump complete" : "-- PostgreSQL database dump complete") : c?.preset === "mysql" ? "-- Dump completed" : c?.preset === "sqlite" ? "COMMIT;" : "");

/** "Load it back" commands by preset: always ON_ERROR_STOP for psql, else it goes on after an error. */
function loadBack(c, file, res) {
  if (!c || c.preset === "custom") return null;
  const q = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const f = q(file);
  const dock = (i) => (c.container && c.container !== "@host" ? `docker exec ${i ? "-i " : ""}${c.container} ` : "");
  if (c.preset === "sqlite") return [[t("Into a new database file"), [`sqlite3 new.db < ${f}`]]];
  if (c.preset === "postgres") {
    if (c.db === "all") return [[t("Into a new, empty cluster"), [`${dock(true)}psql -v ON_ERROR_STOP=1 -U ${c.user} -d postgres < ${f}`]]];
    return [
      [t("Into an empty database {db}", { db: c.db }), [`${dock(true)}psql -v ON_ERROR_STOP=1 -U ${c.user} -d ${c.db} < ${f}`]],
      [t("Or look at it next to the live one"), [`${dock(false)}createdb -U ${c.user} ${c.db}_check`, `${dock(true)}psql -v ON_ERROR_STOP=1 -U ${c.user} -d ${c.db}_check < ${f}`]],
    ];
  }
  const cli = /MariaDB dump/.test(res?.head ?? "") || !/MySQL dump/.test(res?.head ?? "") ? "mariadb" : "mysql";
  if (c.db === "all") return [[t("Into a new, empty server"), [`${dock(true)}${cli} -u ${c.user} < ${f}`]]];
  return [
    [t("Into an empty database {db}", { db: c.db }), [`${dock(true)}${cli} -u ${c.user} ${c.db} < ${f}`]],
    [t("Or look at it next to the live one"), [`${dock(false)}${cli} -u ${c.user} -e 'CREATE DATABASE ${c.db}_check'`, `${dock(true)}${cli} -u ${c.user} ${c.db}_check < ${f}`]],
  ];
}

export { clock };
