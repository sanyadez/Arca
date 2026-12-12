// Dropdown: the one list picker of the UI, in place of the browser's <select>.
//
// Pages keep writing plain <select> elements (and <input type="time">); upgradeAll() puts a button in front of
// each and hides the native control, which stays the model: its .value, its options and its "change" event work
// as before. The list opens as a panel in <body> (never clipped by a dialog or a card) or, on a phone, as a
// bottom sheet. Keyboard and ARIA follow the WAI-ARIA select-only combobox pattern.
//
// Extras, read from the markup:
//   <option data-meta="31 snapshots" data-icon="database">   meta on the right (under the label on a phone)
//   <option data-action="#/repositories">                    an action at the end of the list, not a value
//   <optgroup label="Sources" data-count="40 sources">       a labelled group
//   <select data-note="…" data-search="Search {n} sources…">  a note under the list, the search placeholder
//   a <select> inside label.sel or label.dd-filter            the filter-button look; its first option is "all"
import { h, icon, t } from "./lib.js";

const SEARCH_FROM = 8; // more options than this: a search row
const MAX_W = 360;
const phone = () => matchMedia("(max-width: 767px)").matches;
const norm = (s) => String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();
const TIME_RE = /^([01]?\d|2[0-3]):?([0-5]\d)$/;
const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
let uid = 0;
let current = null; // the open list, if any

/** Upgrade every <select> and time field under root (the document by default). */
export function upgradeAll(root = document) {
  for (const s of root.querySelectorAll("select:not([data-dd])")) upgradeSelect(s);
  for (const i of root.querySelectorAll("input[type=time]:not([data-dd])")) upgradeTime(i);
}

/** Keep upgrading whatever the pages draw from now on. */
export function watch(root = document.body) {
  upgradeAll(root);
  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && (n.matches("select,input[type=time]") || n.querySelector("select,input[type=time]"))) return upgradeAll(root);
  }).observe(root, { childList: true, subtree: true });
}

// ── select ──

function upgradeSelect(sel) {
  sel.dataset.dd = "1";
  const id = sel.id || `dd-${++uid}`;
  const wrap = sel.closest("label.sel, label.dd-filter");
  const filter = !!wrap;
  const labelText = filter ? wrap.querySelector(".muted")?.textContent.trim() ?? "" : labelOf(sel)?.textContent.trim() ?? sel.getAttribute("aria-label") ?? "";
  const trig = document.createElement("button");
  trig.type = "button";
  trig.id = `${id}-dd`;
  trig.className = "dd-trig";
  trig.setAttribute("role", "combobox");
  trig.setAttribute("aria-haspopup", "listbox");
  trig.setAttribute("aria-expanded", "false");
  trig.setAttribute("aria-controls", `${id}-list`);
  let box;
  if (filter) {
    box = document.createElement("span");
    box.className = `dd-filt ${wrap.className.includes("dd-filter") ? "in-card" : ""}`;
    box.append(trig);
    wrap.after(box);
    wrap.hidden = true;
    wrap.style.display = "none";
    trig.setAttribute("aria-label", labelText);
  } else {
    trig.classList.add("dd-field");
    if (sel.classList.contains("big") || sel.closest(".modal")) trig.classList.add("big");
    if (sel.classList.contains("mono")) trig.classList.add("mono");
    if (sel.classList.contains("sm-select")) trig.classList.add("sm");
    sel.after(trig);
    box = trig;
    const lab = labelOf(sel);
    if (lab) {
      lab.id ||= `${id}-label`;
      trig.setAttribute("aria-labelledby", `${lab.id} ${trig.id}`);
      lab.addEventListener("click", (e) => (e.preventDefault(), trig.focus()));
    } else if (sel.getAttribute("aria-label")) trig.setAttribute("aria-label", sel.getAttribute("aria-label"));
  }
  sel.style.display = "none";
  sel.tabIndex = -1;

  const items = () => readItems(sel);
  const first = () => sel.options[0]?.value ?? "";
  const render = () => {
    const o = sel.selectedOptions[0];
    const applied = filter && o && sel.value !== first();
    trig.disabled = sel.disabled;
    box.classList.toggle("disabled", sel.disabled);
    if (filter) {
      box.classList.toggle("applied", applied);
      trig.innerHTML = h`<span class="lbl">${labelText}</span><span class="val">${o?.dataset.short ?? o?.textContent ?? ""}</span>${applied ? "" : icon("chevron-down", "chev")}`.s;
      let x = box.querySelector(".dd-clear");
      if (applied && !x) {
        x = document.createElement("button");
        x.type = "button";
        x.className = "dd-clear";
        x.setAttribute("aria-label", t("Clear {name} filter", { name: labelText }));
        x.innerHTML = icon("x").s;
        x.onclick = () => (pick(sel, first()), trig.focus());
        box.append(x);
      } else if (!applied && x) x.remove();
    } else {
      const ic = o?.dataset.icon;
      trig.innerHTML = h`${ic ? icon(ic, "lead") : ""}<span class="val ${o ? "" : "ph"}">${o?.textContent ?? t("Select…")}</span>${o?.dataset.meta ? h`<span class="meta">${o.dataset.meta}</span>` : ""}${icon("chevron-down", "chev")}`.s;
    }
    trig.title = o?.textContent ?? "";
  };
  Object.defineProperty(sel, "value", {
    configurable: true,
    get: () => valueDesc.get.call(sel),
    set: (v) => (valueDesc.set.call(sel, v), render()),
  });
  new MutationObserver(render).observe(sel, { attributes: true, childList: true, subtree: true, characterData: true });
  render();

  const ctl = {
    trig,
    box,
    label: labelText,
    note: sel.dataset.note,
    placeholder: sel.dataset.search,
    items,
    selected: () => sel.value,
    pick: (v) => pick(sel, v),
    listId: `${id}-list`,
  };
  trig.addEventListener("click", () => (current?.ctl === ctl ? close() : open(ctl, { keyboard: false })));
  trig.addEventListener("keydown", (e) => {
    if (current?.ctl === ctl) return; // the open list handles its keys
    if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      open(ctl, { keyboard: true, last: e.key === "ArrowUp" });
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      open(ctl, { keyboard: true, typed: e.key });
    }
  });
}

function labelOf(el) {
  return (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest("label") || null;
}

function readItems(sel) {
  const out = [];
  for (const node of sel.children) {
    if (node.tagName === "OPTGROUP") {
      out.push({ group: node.label, count: node.dataset.count ?? String(node.children.length) });
      for (const o of node.children) out.push(optItem(o));
    } else if (node.tagName === "OPTION") out.push(optItem(node));
  }
  return out;
}
const optItem = (o) => ({ value: o.value, label: o.textContent, meta: o.dataset.meta ?? "", icon: o.dataset.icon, disabled: o.disabled, action: o.dataset.action });

function pick(sel, v) {
  if (valueDesc.get.call(sel) === v) return void (sel.value = v);
  sel.value = v;
  sel.dispatchEvent(new Event("input", { bubbles: true }));
  sel.dispatchEvent(new Event("change", { bubbles: true }));
}

// ── time: an editable combobox with a list in 30-minute steps ──

function upgradeTime(inp) {
  inp.dataset.dd = "1";
  const id = inp.id || `dd-${++uid}`;
  inp.id = id;
  inp.type = "text";
  inp.inputMode = "numeric";
  inp.autocomplete = "off";
  inp.spellcheck = false;
  inp.maxLength = 5;
  inp.placeholder ||= "03:30";
  inp.setAttribute("role", "combobox");
  inp.setAttribute("aria-autocomplete", "none");
  inp.setAttribute("aria-expanded", "false");
  inp.setAttribute("aria-controls", `${id}-list`);
  const box = document.createElement("span");
  box.className = "dd-time";
  inp.before(box);
  box.innerHTML = icon("clock", "lead").s;
  box.append(inp);
  const chev = document.createElement("button");
  chev.type = "button";
  chev.tabIndex = -1;
  chev.className = "dd-chev";
  chev.setAttribute("aria-label", t("Show times"));
  chev.innerHTML = icon("chevron-down").s;
  box.append(chev);
  const err = document.createElement("div");
  err.className = "dd-err";
  err.id = `${id}-err`;
  err.hidden = true;
  err.innerHTML = h`${icon("circle-alert")}<span>${t("Use HH:MM, e.g. 03:30")}</span>`.s;
  box.after(err);

  const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
  const parse = (s) => {
    const m = TIME_RE.exec(String(s).trim());
    return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
  };
  const setErr = (bad) => {
    box.classList.toggle("error", bad);
    err.hidden = !bad;
    if (bad) inp.setAttribute("aria-invalid", "true");
    else inp.removeAttribute("aria-invalid");
    if (bad) inp.setAttribute("aria-describedby", err.id);
    else inp.removeAttribute("aria-describedby");
  };
  const commit = (v) => {
    const ok = parse(v);
    if (!ok) return setErr(true), false;
    setErr(false);
    const changed = inp.value !== ok || inp.dataset.last !== ok;
    inp.value = ok;
    inp.dataset.last = ok;
    if (changed) inp.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  };
  inp.dataset.last = inp.value;
  const nearest = () => {
    const m = TIME_RE.exec(inp.value.trim());
    if (!m) return null;
    const mins = Number(m[1]) * 60 + Number(m[2]);
    return times[Math.min(47, Math.round(mins / 30))];
  };
  const ctl = {
    trig: inp,
    box,
    label: labelOf(inp)?.textContent.trim() ?? t("Time"),
    items: () => times.map((v) => ({ value: v, label: v })),
    selected: () => parse(inp.value),
    near: nearest,
    pick: (v) => commit(v),
    listId: `${id}-list`,
    editable: true,
  };
  chev.onclick = () => (current?.ctl === ctl ? close() : (inp.focus(), open(ctl, { keyboard: false })));
  inp.addEventListener("click", () => current?.ctl !== ctl && open(ctl, { keyboard: false }));
  inp.addEventListener("keydown", (e) => {
    if (current?.ctl === ctl) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") (e.preventDefault(), open(ctl, { keyboard: true }));
    else if (e.key === "Enter") (e.preventDefault(), commit(inp.value));
  });
  inp.addEventListener("blur", () => setTimeout(() => current?.ctl !== ctl && commit(inp.value), 120));
  // A change from anywhere (the browser's own on blur, a script) shows the field's own error too
  inp.addEventListener("change", () => setErr(!parse(inp.value)));
}

// ── the open list: a panel, or a bottom sheet on a phone ──

function open(ctl, { keyboard, last = false, typed = "" }) {
  close(false);
  const all = ctl.items();
  const options = all.filter((i) => !i.group);
  const real = options.filter((o) => !o.action && o.value !== ""); // "All …" is not one of the things counted
  const search = !ctl.editable && options.filter((o) => !o.action).length > SEARCH_FROM;
  const sheet = phone();
  const root = document.createElement("div");
  root.className = sheet ? "dd-sheet" : "dd-panel";
  if (keyboard) root.classList.add("kbd");
  const titleId = `${ctl.listId}-title`;
  const scrim = sheet ? document.createElement("div") : null;
  if (sheet) {
    scrim.className = "dd-scrim";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", titleId);
    root.innerHTML = h`<div class="grab"></div><div class="dd-head"><span id="${titleId}">${ctl.label}</span><button type="button" class="btn ghost icon dd-x" aria-label="${t("Close")}">${icon("x")}</button></div>`.s;
  }
  if (search) {
    const ph = (ctl.placeholder ?? t("Search {n} options…")).replace("{n}", String(real.length));
    root.insertAdjacentHTML("beforeend", h`<div class="dd-search">${icon("search")}<input type="text" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="${ctl.listId}" placeholder="${ph}" spellcheck="false" autocomplete="off" /></div><div class="dd-count" aria-live="polite"></div>`.s);
  }
  root.insertAdjacentHTML("beforeend", h`<div class="dd-list" role="listbox" id="${ctl.listId}" ${sheet ? "" : h`aria-label="${ctl.label}"`}></div>${ctl.note ? h`<div class="dd-note">${ctl.note}</div>` : ""}`.s);
  if (sheet) document.body.append(scrim);
  document.body.append(root);
  const list = root.querySelector(".dd-list");
  const input = root.querySelector(".dd-search input");
  // In a sheet without search the list takes the focus (not ×): Enter and Space then pick, as in the panel.
  if (sheet && !input) list.tabIndex = -1;
  const focusEl = input ?? (sheet ? list : ctl.trig);
  const st = { ctl, root, scrim, list, input, focusEl, sheet, shown: [], active: -1, buffer: "", bufferAt: 0, cleanup: [] };
  current = st;
  ctl.trig.setAttribute("aria-expanded", "true");
  ctl.box.classList.add("open");

  const draw = () => {
    const q = norm(input?.value ?? "");
    let html = "";
    st.shown = [];
    let group = null;
    for (const it of all) {
      if (it.group) {
        group = it;
        continue;
      }
      if (q && !norm(it.label).includes(q) && !norm(it.meta).includes(q)) continue;
      if (q && it.action) continue;
      if (group) {
        if (!q) html += h`<div class="dd-group" role="presentation"><span>${group.group}</span><span class="cnt">${group.count}</span></div>`.s;
        group = null;
      }
      const i = st.shown.length;
      st.shown.push(it);
      const sel = !it.action && it.value === ctl.selected();
      const near = !sel && ctl.near && it.value === ctl.near();
      if (it.action) html += `<div class="dd-sep" role="presentation"></div>`;
      html += h`<div class="dd-opt ${it.action ? "action" : ""} ${sel ? "is-sel" : ""}" role="option" id="${ctl.listId}-${i}" data-i="${i}" aria-selected="${sel ? "true" : "false"}" ${it.disabled ? h`aria-disabled="true"` : ""} title="${it.label}">
        ${it.action ? icon("plus", "lead") : it.icon ? icon(it.icon, "lead") : ""}<span class="lbl">${it.label}</span>${it.meta ? h`<span class="meta">${it.meta}</span>` : ""}<span class="chk">${sel ? icon("check") : ""}</span></div>`.s;
      if (near) st.near = i;
    }
    if (!st.shown.length) html = h`<div class="dd-empty">${t("Nothing matches “{q}”", { q: input?.value ?? "" })}<br><a href="#" class="dd-clear-q">${t("Clear search")}</a></div>`.s;
    list.innerHTML = html;
    const count = root.querySelector(".dd-count");
    if (count) {
      count.textContent = q && st.shown.length ? t("{shown} of {total}", { shown: st.shown.length, total: real.length }) : "";
      count.hidden = !count.textContent;
    }
    list.querySelector(".dd-clear-q")?.addEventListener("click", (e) => (e.preventDefault(), (input.value = ""), draw(), setActive(firstEnabled(0, 1)), input.focus()));
  };
  const enabled = (i) => st.shown[i] && !st.shown[i].disabled;
  const firstEnabled = (from, dir) => {
    for (let i = from; i >= 0 && i < st.shown.length; i += dir) if (enabled(i)) return i;
    return -1;
  };
  const setActive = (i, scroll = true) => {
    st.active = i;
    list.querySelectorAll(".dd-opt.active").forEach((x) => x.classList.remove("active"));
    const el = i >= 0 ? list.querySelector(`[data-i="${i}"]`) : null;
    el?.classList.add("active");
    if (el) focusEl.setAttribute("aria-activedescendant", el.id);
    else focusEl.removeAttribute("aria-activedescendant");
    if (el && scroll) el.scrollIntoView({ block: "nearest" });
  };
  const choose = (i, refocus = true) => {
    const it = st.shown[i];
    if (!it || it.disabled) return;
    close(refocus);
    if (it.action) location.hash = it.action;
    else ctl.pick(it.value);
  };
  st.choose = choose;
  draw();
  const selIdx = st.shown.findIndex((x) => !x.action && x.value === ctl.selected());
  const start = selIdx >= 0 ? selIdx : st.near ?? (last ? firstEnabled(st.shown.length - 1, -1) : firstEnabled(0, 1));
  if (!sheet) {
    place(st);
    root.style.width = `${root.offsetWidth}px`; // searching does not make the list jump narrower
  }
  setActive(start);
  if (ctl.editable && selIdx < 0 && st.near !== undefined) list.querySelector(`[data-i="${st.near}"]`)?.scrollIntoView({ block: "center" });

  // keyboard, on whatever holds the focus (the trigger, the search field or the sheet)
  const typeahead = (ch) => {
    const now = Date.now();
    st.buffer = now - st.bufferAt > 500 ? ch : st.buffer + ch;
    st.bufferAt = now;
    const b = norm(st.buffer);
    const same = [...b].every((c) => c === b[0]);
    const startAt = st.buffer.length === 1 || same ? st.active + 1 : Math.max(st.active, 0);
    const n = st.shown.length;
    for (let k = 0; k < n; k++) {
      const i = (startAt + k) % n;
      const lbl = norm(st.shown[i].label);
      if (enabled(i) && (lbl.startsWith(b) || (same && lbl.startsWith(b[0])))) return setActive(i);
    }
  };
  const onKey = (e) => {
    const n = st.shown.length;
    if ((e.key === "Enter" || e.key === " ") && e.target.closest?.(".dd-x")) return (e.preventDefault(), close());
    const move = (to) => (e.preventDefault(), to >= 0 && setActive(to));
    if (e.key === "ArrowDown") move(st.active < 0 ? firstEnabled(0, 1) : firstEnabled(st.active + 1, 1) >= 0 ? firstEnabled(st.active + 1, 1) : st.active);
    else if (e.key === "ArrowUp") move(st.active < 0 ? firstEnabled(n - 1, -1) : firstEnabled(st.active - 1, -1) >= 0 ? firstEnabled(st.active - 1, -1) : st.active);
    else if (e.key === "Home") move(firstEnabled(0, 1));
    else if (e.key === "End") move(firstEnabled(n - 1, -1));
    else if (e.key === "PageDown") move(firstEnabled(Math.min(n - 1, st.active + 8), -1));
    else if (e.key === "PageUp") move(firstEnabled(Math.max(0, st.active - 8), 1));
    else if (e.key === "Enter") {
      e.preventDefault();
      const typedText = ctl.editable && e.target === ctl.trig ? ctl.trig.value.trim() : "";
      if (typedText && typedText !== st.shown[st.active]?.value) {
        // what was typed wins: a valid time is taken, a wrong one shows the error and changes nothing
        close();
        ctl.pick(ctl.trig.value);
      } else choose(st.active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (input?.value) (input.value = ""), draw(), setActive(firstEnabled(0, 1));
      else close();
    } else if (e.key === "Tab") {
      if (sheet) {
        // focus stays inside the sheet
        const f = [...root.querySelectorAll("input,button")];
        const i = f.indexOf(document.activeElement);
        e.preventDefault();
        f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length]?.focus();
      } else {
        // From the search field (in the panel, at the end of the page) Tab would jump to the top: go on from the
        // trigger instead, as if the list had never been open.
        if (input) e.preventDefault();
        if (st.active >= 0 && !ctl.editable) choose(st.active, !!input);
        else close(!!input);
        if (input) focusNext(ctl.trig, e.shiftKey);
      }
    } else if (e.key === " " && !input && !ctl.editable) {
      e.preventDefault();
      choose(st.active);
    } else if (!input && !ctl.editable && e.key.length === 1 && /\S/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      typeahead(e.key);
    }
  };
  const keyHost = sheet ? root : input ?? ctl.trig;
  keyHost.addEventListener("keydown", onKey);
  st.cleanup.push(() => keyHost.removeEventListener("keydown", onKey));
  if (input) {
    input.addEventListener("input", () => (draw(), setActive(firstEnabled(0, 1))));
    if (typed) (input.value = typed), draw(), setActive(firstEnabled(0, 1));
  } else if (typed) typeahead(typed);
  if (focusEl !== ctl.trig) focusEl.focus({ preventScroll: true });

  list.addEventListener("pointermove", (e) => {
    const o = e.target.closest(".dd-opt");
    if (o && enabled(Number(o.dataset.i)) && Number(o.dataset.i) !== st.active) setActive(Number(o.dataset.i), false);
  });
  list.addEventListener("click", (e) => {
    const o = e.target.closest(".dd-opt");
    if (o) choose(Number(o.dataset.i));
  });
  // Escape with the focus somewhere else (a click that did not focus the trigger) still closes
  const esc = (e) => {
    if (e.key !== "Escape" || keyHost.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  document.addEventListener("keydown", esc, true);
  st.cleanup.push(() => document.removeEventListener("keydown", esc, true));
  // A click elsewhere only closes the list: it does not also press what is under it (a row, a dialog's backdrop).
  // The focus goes back to the trigger unless the click focused something else.
  const outside = (e) => {
    if (root.contains(e.target) || ctl.box.contains(e.target)) return;
    close(false);
    swallowClick();
    setTimeout(() => {
      if ((document.activeElement === document.body || !document.activeElement) && ctl.trig.isConnected) ctl.trig.focus({ preventScroll: true });
    });
  };
  setTimeout(() => document.addEventListener("pointerdown", outside, true));
  st.cleanup.push(() => document.removeEventListener("pointerdown", outside, true));

  if (sheet) {
    const html = document.documentElement;
    const was = html.style.overflow;
    html.style.overflow = "hidden"; // the page under the sheet stays put
    st.cleanup.push(() => (html.style.overflow = was));
    root.querySelector(".dd-x").onclick = () => close();
    scrim.onclick = () => close();
    // swipe down on the grabber or the title closes
    let y0 = null;
    const head = [root.querySelector(".grab"), root.querySelector(".dd-head")];
    for (const el of head) {
      el.addEventListener("touchstart", (e) => (y0 = e.touches[0].clientY), { passive: true });
      el.addEventListener("touchmove", (e) => {
        if (y0 !== null && e.touches[0].clientY - y0 > 60) (y0 = null), close();
      }, { passive: true });
    }
    // sit on top of the on-screen keyboard: follow the visual viewport
    const vv = window.visualViewport;
    const fit = () => {
      const h0 = vv ? vv.height : innerHeight;
      const bottom = vv ? Math.max(0, innerHeight - (vv.offsetTop + vv.height)) : 0;
      root.style.bottom = `${bottom}px`;
      root.style.maxHeight = `${Math.round(h0 * 0.85)}px`;
      root.classList.toggle("kb", bottom > 40);
    };
    fit();
    vv?.addEventListener("resize", fit);
    vv?.addEventListener("scroll", fit);
    st.cleanup.push(() => (vv?.removeEventListener("resize", fit), vv?.removeEventListener("scroll", fit)));
  } else {
    const re = () => place(st);
    addEventListener("resize", re);
    addEventListener("scroll", re, true);
    st.cleanup.push(() => (removeEventListener("resize", re), removeEventListener("scroll", re, true)));
  }
}

/** Under the trigger, left-aligned, inside the window; above it when there is more room there. */
function place(st) {
  const { root, ctl } = st;
  const r = ctl.box.getBoundingClientRect();
  root.style.minWidth = `${Math.round(r.width)}px`;
  root.style.maxWidth = `${Math.max(MAX_W, Math.round(r.width))}px`;
  const ph = root.offsetHeight;
  const pw = root.offsetWidth;
  const below = innerHeight - r.bottom - 8;
  const above = r.top - 8;
  const up = below < ph + 4 && above > below;
  root.style.top = `${Math.round(up ? Math.max(8, r.top - 4 - ph) : r.bottom + 4)}px`;
  root.style.left = `${Math.round(Math.max(8, Math.min(r.left, innerWidth - pw - 8)))}px`;
  if (!up && below < ph + 4) root.style.maxHeight = `${Math.max(120, below - 4)}px`;
}

/** Is a list open on a trigger inside el? Pages that refresh on a timer skip the redraw then, so the trigger under
 *  the list stays where it is (the next refresh draws). */
export const listOpenIn = (el) => !!current && el.contains(current.ctl.trig);

/** Eats the click that follows the pointerdown which closed a list. */
function swallowClick() {
  const stop = (e) => (e.preventDefault(), e.stopPropagation(), e.stopImmediatePropagation(), off());
  const up = () => setTimeout(off);
  const timer = setTimeout(() => off(), 5000);
  const off = () => {
    document.removeEventListener("click", stop, true);
    document.removeEventListener("pointerup", up, true);
    document.removeEventListener("pointercancel", up, true);
    clearTimeout(timer);
  };
  document.addEventListener("click", stop, true);
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", up, true);
}

/** Moves the focus to the next (or previous) focusable element after el, inside an open dialog if there is one. */
function focusNext(el, back) {
  const scope = el.closest(".scrim, [role=dialog]") ?? document;
  const all = [...scope.querySelectorAll("a[href],button,input,select,textarea,[tabindex]")].filter(
    (x) => !x.disabled && x.tabIndex >= 0 && x.offsetParent !== null && !x.closest(".dd-panel, .dd-sheet"),
  );
  const i = all.indexOf(el);
  const to = all[i + (back ? -1 : 1)];
  (to ?? el).focus({ preventScroll: false });
}

export function close(refocus = true) {
  const st = current;
  if (!st) return;
  current = null;
  st.cleanup.forEach((f) => f());
  st.root.remove();
  st.scrim?.remove();
  st.ctl.trig.setAttribute("aria-expanded", "false");
  st.ctl.trig.removeAttribute("aria-activedescendant");
  st.ctl.box.classList.remove("open");
  if (refocus && st.ctl.trig.isConnected) st.ctl.trig.focus({ preventScroll: true });
}
