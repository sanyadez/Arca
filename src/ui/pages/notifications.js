// Settings → Notifications: channels (webhook, Telegram), which events each gets, recent deliveries; add, edit, test,
// pause and delete a channel.
import { shortAt, api, can, clock, copyText, exact, h, historyReplace, icon, locale, menu, modal, raw, rel, t, tn, toast, toastError, zone } from "../lib.js";

const WEEKLY = ["0 9 * * 1", "0 18 * * 5", "0 9 * * 6", "0 20 * * 0"];
const FULL = [70, 80, 85, 90, 95];

/** Day and time of a "m h * * d" expression, in this browser's language: "Mon 09:00". */
function weeklyLabel(expr) {
  const [m, hr, , , d] = expr.split(" ");
  const day = new Date(2026, 0, 4 + Number(d)).toLocaleDateString(locale, { weekday: "short" }); // 2026-01-04 is a Sunday
  return `${day} ${String(hr).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function weeklyLong(expr) {
  const [m, hr, , , d] = expr.split(" ");
  const day = new Date(2026, 0, 4 + Number(d)).toLocaleDateString(locale, { weekday: "long" });
  return t("{day} at {time}", { day, time: `${String(hr).padStart(2, "0")}:${String(m).padStart(2, "0")}` });
}

const EVENTS = [
  { id: "run-failed", label: t("Run failed"), desc: () => t("A backup, prune or restore ends with Error. Warnings go to the weekly summary.") },
  { id: "check-failed", label: t("Check failed"), desc: () => t("A repository check finds damaged or missing data.") },
  { id: "restore-test-failed", label: t("Restore test failed"), desc: () => t("A restore test finds files that do not restore as backed up, or cannot start. Once more when it passes again.") },
  { id: "client-offline", label: t("Client offline"), desc: (c) => t("A client has not called in for {n} h.", { n: c?.clientOfflineHours ?? 24 }) },
  { id: "repo-full", label: t("Repository almost full"), desc: (c) => t("The disk of a repository is above {n} %.", { n: c?.repoFullPercent ?? 85 }) },
  { id: "weekly-summary", label: t("Weekly summary"), desc: (c) => t("{when}: runs, warnings, what to check.", { when: weeklyLong(c?.weeklyAt ?? WEEKLY[0]) }) },
];
const evLabel = (id) => EVENTS.find((e) => e.id === id)?.label ?? id;
const typeLabel = (type) => (type === "telegram" ? "Telegram" : "Webhook");
const typeIcon = (type) => (type === "telegram" ? "send" : "webhook");

/** "Run failed: music" — what a delivery was about. */
function deliveryTitle(d) {
  if (d.event === "test") return t("Test message");
  const what = d.event === "recovered" ? t("Works again") : evLabel(d.event);
  return d.subject?.name ? `${what}: ${d.subject.name}` : what;
}
const failCode = (d) => (d.status ? String(d.status) : t("error"));

function target(c) {
  if (c.type === "webhook") return c.url ?? "";
  const kind = c.chatId?.startsWith("-") ? t("group") : t("chat");
  return `${c.botName ?? t("bot")} → ${kind} ${c.chatId ?? "?"}`;
}

function eventsSummary(c) {
  const n = c.events.length;
  if (n === EVENTS.length) return t("all events");
  if (n === EVENTS.length - 1) return t("all but {event}", { event: evLabel(EVENTS.find((e) => !c.events.includes(e.id)).id) });
  if (!n) return t("none");
  return c.events.map(evLabel).join(", ");
}

function lastDelivery(c) {
  if (!c.enabled)
    return { badge: h`<span class="badge never">${icon("circle-help")}${t("Paused")}</span>`, line: h`<span class="mono small muted">${[c.pausedSince && t("paused {date}", { date: day(c.pausedSince) }), c.lastSentAt ? t("last sent {date}", { date: day(c.lastSentAt) }) : t("never sent")].filter(Boolean).join(" · ")}</span>` };
  if (c.failing) {
    const d = c.failing.last;
    return { badge: h`<span class="badge error"><span class="dot"></span>${t("Failed")}</span>`, line: h`<span class="mono small" style="color:var(--danger)">${d.error ?? ""} · ${rel(d.at)}</span>` };
  }
  if (c.last) return { badge: h`<span class="badge ok"><span class="dot"></span>${t("Delivered")}</span>`, line: h`<span class="mono small muted">${rel(c.last.at)} · ${deliveryTitle(c.last)}</span>` };
  return { badge: h`<span class="badge never">${icon("circle-help")}${t("Never sent")}</span>`, line: h`<span class="mono small muted">${c.created ? t("added {when}", { when: rel(c.created) }) : ""}</span>` };
}

const day = (iso) => new Date(iso).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short" });

/** The red explanation under a channel whose deliveries fail. */
function failingNote(c) {
  const f = c.failing;
  const d = f.last;
  const who = c.type === "telegram" ? "Telegram" : hostOf(c.url);
  const lost = f.undelivered;
  const head = !lost.length
    ? t("{who} rejected the test message at {time}.", { who, time: clock(d.at) })
    : lost.length === 1
      ? t("{who} rejected {alert} at {time}.", { who, alert: deliveryTitle(lost[0]), time: clock(f.since) })
      : t("{who} rejected {n} alerts since {time}: {list}.", { who, n: lost.length, time: shortAt(f.since), list: lost.map(deliveryTitle).join(", ") });
  const tail = lost.length
    ? " " + (f.lastOk ? tn("The alert was not delivered; the last good delivery was {when}.", "The alerts were not delivered; the last good delivery was {when}.", lost.length, { when: shortAt(f.lastOk) }) : tn("The alert was not delivered; nothing has got through yet.", "The alerts were not delivered; nothing has got through yet.", lost.length))
    : "";
  const what = [d.request && `${d.request} →`, d.status ?? d.error, d.response && `“${d.response.slice(0, 80)}”`].filter(Boolean).join(" ");
  const req = [what, d.attempts > 1 && t("retried {n}×, last at {time}", { n: d.attempts - 1, time: clock(d.at) })].filter(Boolean).join(" · ");
  return { text: head + tail, short: head, req };
}
const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url ?? "";
  }
};

export async function page(el, _params, { session }) {
  const isAdmin = can(session, "admin");
  const host = session.server.host;
  let data = null;

  async function load() {
    if (!isAdmin) return draw();
    try {
      data = await api("/api/notifications");
    } catch (e) {
      if (!e.status) throw e; // offline: the page waits under its title
      toastError(e);
      data = { channels: [], recent: [], repeatHours: 24 };
    }
    draw();
  }

  function draw() {
    const crumbs = h`<div class="crumbs"><a href="#/settings">${t("Settings")}</a>${icon("chevron-right")}<span class="cur">${t("Notifications")}</span></div>`;
    if (!isAdmin) {
      el.innerHTML = h`${crumbs}<div class="page-head"><div><h1 class="top-h1">${t("Notifications")}</h1></div></div>
        <div class="card"><div class="empty-ok">${icon("shield")}${t("Only tokens with the admin scope can see and change notification channels.")}</div></div>`.s;
      return;
    }
    const chans = data.channels;
    const failing = chans.filter((c) => c.enabled && c.failing).length;
    const counts = [tn("{n} channel", "{n} channels", chans.length), failing && tn("{n} failing", "{n} failing", failing)].filter(Boolean).join(", ");
    el.innerHTML = h`${crumbs}
      <div class="page-head">
        <div><h1 class="top-h1">${t("Notifications")}</h1><div class="sub">${t("Where {host} sends alerts when a backup, a check or a client breaks", { host })}${chans.length ? ` · ${counts}` : ""}</div></div>
        <div class="actions hide-phone"><button class="btn primary" data-add>${icon("plus")}${t("Add channel")}</button></div>
      </div>
      ${chans.length ? channelsCard(chans) : emptyCard()}
      ${chans.length ? h`<div class="notify-lower hide-phone">${matrixCard(chans)}${recentCard()}</div>` : ""}
      <div class="show-phone">
        <button class="btn primary big" style="width:100%;margin-top:16px" data-add>${icon("plus")}${t("Add channel")}</button>
        ${chans.length ? h`<div class="card m-links">
          <button class="m-link" data-sheet="events">${icon("list-checks")}<div class="grow"><div>${t("Events")}</div><div class="small muted">${t("Which channel gets what")}</div></div>${icon("chevron-right")}</button>
          <button class="m-link" data-sheet="deliveries">${icon("history")}<div class="grow"><div>${t("Recent deliveries")}</div><div class="small muted">${recentSummary()}</div></div>${icon("chevron-right")}</button>
        </div>` : ""}
        <p class="muted small" style="margin:12px 0 0">${repeatText()} ${t("Recovery is sent once.")}</p>
      </div>`.s;
    el.querySelectorAll("[data-add]").forEach((b) => (b.onclick = () => edit(null)));
    el.querySelectorAll("[data-menu]").forEach((b) => (b.onclick = () => openMenu(b, chans.find((c) => c.name === b.dataset.menu))));
    el.querySelectorAll("[data-test]").forEach((b) => (b.onclick = () => sendTest(b, chans.find((c) => c.name === b.dataset.test))));
    el.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => edit(chans.find((c) => c.name === b.dataset.edit))));
    el.querySelectorAll("[data-card]").forEach((card) => card.addEventListener("click", (e) => {
      if (!e.target.closest(".tgl, .btn")) edit(chans.find((c) => c.name === card.dataset.card));
    }));
    el.querySelectorAll("[data-toggle]").forEach((b) => (b.onchange = () => setEnabled(chans.find((c) => c.name === b.dataset.toggle), b.checked)));
    el.querySelectorAll("[data-older]").forEach((b) => (b.onclick = () => older(b)));
    el.querySelectorAll("[data-sheet]").forEach((b) => (b.onclick = () => sheet(b.dataset.sheet, chans)));
  }

  // The deliveries list: the last 7 days come with the page, older ones a page at a time.
  let shown = 8;
  let extra = [];
  let more = true;
  const deliveriesList = () => [...data.recent, ...extra];
  const recentSummary = () => {
    const bad = data.recent.filter((d) => !d.ok).length;
    return bad ? tn("{n} failed in the last 7 days", "{n} failed in the last 7 days", bad) : data.recent.length ? t("All delivered in the last 7 days") : t("Nothing sent in the last 7 days");
  };
  async function older(btn) {
    const all = deliveriesList();
    if (shown < all.length) shown += 20;
    else {
      btn.disabled = true;
      try {
        const r = await api(`/api/notifications/deliveries?before=${encodeURIComponent(all.at(-1)?.at ?? new Date().toISOString())}&limit=20`);
        extra.push(...r.deliveries);
        more = r.deliveries.length === 20;
        shown += r.deliveries.length;
      } catch (e) {
        toastError(e);
      }
    }
    draw();
  }

  /** Phone: the events matrix and the deliveries as their own screens. */
  function sheet(kind, chans) {
    if (kind === "events")
      return modal({
        title: t("Events"),
        body: h`<div class="m-events">${EVENTS.map((e) => {
          const who = chans.filter((c) => c.events.includes(e.id));
          return h`<div class="m-ev"><div style="font-weight:500">${e.label}</div><div class="small muted">${e.desc(who[0])}</div>
            <div class="small" style="margin-top:4px">${who.length ? who.map((c, i) => h`${i ? ", " : ""}<span class="${c.enabled ? "" : "muted"}">${c.name}${c.enabled ? "" : ` (${t("paused")})`}</span>`) : h`<span class="muted">${t("No channel")}</span>`}</div></div>`;
        })}</div>`,
        actions: [],
        cancel: t("Close"),
        onMount: (m) => m.classList.add("tall"),
      });
    modal({ title: t("Recent deliveries"), body: h`<div class="m-dl">${deliveryRows(data.recent)}</div>`, actions: [], cancel: t("Close"), onMount: (m) => m.classList.add("tall") });
  }

  const repeatText = () => (data.repeatHours === 24 ? t("Repeats of the same problem are sent once a day.") : t("Repeats of the same problem are sent once per {n} h.", { n: data.repeatHours }));

  function emptyCard() {
    return h`<div class="card"><div class="empty-ok" style="flex-direction:column;gap:8px;padding:40px 24px;text-align:center">${icon("bell")}
      <b>${t("No channels yet")}</b><span class="muted">${t("Add a webhook (n8n, Home Assistant, ntfy…) or a Telegram chat to hear about failed backups without opening Arca.")}</span></div></div>`;
  }

  function channelsCard(chans) {
    return h`<div class="card">
      <div class="card-head"><div>${t("Channels")}<div class="muted small" style="font-weight:400">${t("Each channel gets only the events ticked for it")}</div></div><span class="muted small hide-phone" style="font-weight:400">${repeatText()}</span></div>
      <div class="ch-head hide-phone"><span>${t("Channel")}</span><span>${t("Events")}</span><span>${t("Last delivery")}</span><span>${t("On")}</span><span></span></div>
      ${chans.map((c) => channelRow(c))}
    </div>`;
  }

  /** Restore tests run, but no channel that is on gets "Restore test failed": nobody hears of a failure. */
  const rtGap = () => (data.restoreTestRepos ?? []).length > 0 && !data.channels.some((c) => c.enabled && c.events.includes("restore-test-failed"));
  const rtNote = (c) =>
    h`<div class="notice warn rt-gap" data-rt-gap="${c.name}" style="margin:8px 0 0">${icon("triangle-alert")}<div class="grow">${t("Restore tests are on in {repos}, but no channel gets “Restore test failed”: a failed test is seen only in Arca.", { repos: data.restoreTestRepos.join(", ") })}</div><button class="btn secondary sm" data-edit="${c.name}">${icon("pencil")}${t("Add the event")}</button></div>`;

  function channelRow(c) {
    const ld = lastDelivery(c);
    const bad = c.enabled && c.failing;
    const note = bad ? failingNote(c) : null;
    const sw = h`<label class="tgl" title="${c.enabled ? t("Pause") : t("Resume")}"><input type="checkbox" data-toggle="${c.name}" ${c.enabled ? raw("checked") : ""} aria-label="${t("On")}" /><span></span></label>`;
    return h`<div class="ch-row ${bad ? "bad" : ""} ${c.enabled ? "" : "off"}">
      <div class="ch-cells hide-phone">
        <div class="ch-name"><span class="type-tile">${icon(typeIcon(c.type))}</span><div style="min-width:0"><div class="l1"><span class="nm">${c.name}</span><span class="tag">${typeLabel(c.type)}</span></div><div class="mono small muted ellipsis">${target(c)}</div></div></div>
        <div><div>${t("{n} of {total}", { n: c.events.length, total: EVENTS.length })}</div><div class="small muted ellipsis">${eventsSummary(c)}</div></div>
        <div class="ch-last">${ld.badge}${ld.line}</div>
        <div>${sw}</div>
        <div><button class="btn ghost icon sm" data-menu="${c.name}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></div>
      </div>
      ${note ? h`<div class="ch-note hide-phone"><div class="grow"><div style="font-weight:500">${note.text}</div><div class="mono small muted">${note.req}</div></div><button class="btn secondary sm" data-test="${c.name}">${icon("send")}${t("Send test")}</button></div>` : ""}
      ${c.enabled && rtGap() ? h`<div class="hide-phone">${rtNote(c)}</div>` : ""}
      <div class="ch-phone show-phone" data-card="${c.name}">
        <div class="row1"><span class="type-tile">${icon(typeIcon(c.type))}</span><div class="grow" style="min-width:0"><div class="nm">${c.name}</div><div class="small muted">${typeLabel(c.type)} · ${t("{n} of {total} events", { n: c.events.length, total: EVENTS.length })}</div></div>${sw}<button class="btn ghost icon t44" data-menu="${c.name}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></div>
        <div class="ch-last row2">${ld.badge}${ld.line}</div>
        ${note ? h`<div style="margin-top:8px">${note.text}</div>` : ""}
        ${c.enabled && rtGap() ? rtNote(c) : ""}
        <div class="row3"><button class="btn secondary" data-test="${c.name}">${icon("send")}${t("Send test")}</button><button class="btn secondary" data-edit="${c.name}">${icon("pencil")}${t("Edit")}</button></div>
      </div>
    </div>`;
  }

  function matrixCard(chans) {
    return h`<div class="card">
      <div class="card-head"><div>${t("Events")}<div class="muted small" style="font-weight:400">${t("Which channel gets what. Edit a channel to change its ticks.")}</div></div></div>
      <div class="table-wrap"><table class="t ev-matrix"><thead><tr><th>${t("Event")}</th>${chans.map((c) => h`<th class="${c.enabled ? "" : "muted"}" title="${c.name}">${c.name.length > 12 ? c.name.slice(0, 11) + "…" : c.name}</th>`)}</tr></thead>
      <tbody>${EVENTS.map((e) => h`<tr><td><div class="name">${e.label}</div><div class="sub">${e.desc(chans.find((c) => c.events.includes(e.id)))}</div></td>${chans.map((c) => h`<td class="cb-cell"><span class="cbox ${c.events.includes(e.id) ? "on" : ""} ${c.enabled ? "" : "dim"}" role="img" aria-label="${c.events.includes(e.id) ? t("yes") : t("no")}">${c.events.includes(e.id) ? icon("check") : ""}</span></td>`)}</tr>`)}</tbody></table></div>
    </div>`;
  }

  function deliveryRows(list) {
    if (!list.length) return h`<div class="empty-ok" style="padding:20px 24px">${t("Nothing was sent in the last 7 days.")}</div>`;
    return list.map((d) => h`<div class="dl-row" title="${exact(d.at)}${d.error ? ` · ${d.error}` : ""}"><span class="mono small muted dl-at">${shortAt(d.at)}</span><div class="grow" style="min-width:0"><div class="ellipsis">${deliveryTitle(d)}</div><div class="small muted ellipsis">${d.channel}${d.attempts > 1 ? ` · ${t("retry {n}", { n: d.attempts - 1 })}` : ""}</div></div>
      ${d.ok ? h`<span class="dl-st ok">${icon("circle-check")}OK</span>` : h`<span class="dl-st err">${icon("circle-x")}${failCode(d)}</span>`}</div>`);
  }

  function recentCard() {
    const all = deliveriesList();
    return h`<div class="card">
      <div class="card-head"><div>${t("Recent deliveries")}<div class="muted small" style="font-weight:400">${t("Last 7 days · kept for 30 days")}</div></div></div>
      ${deliveryRows(all.slice(0, shown))}
      ${all.length && (shown < all.length || more) ? h`<div class="dl-more"><button class="btn ghost sm" data-older>${icon("history")}${t("Show older")}</button></div>` : ""}
    </div>`;
  }

  // ── actions ──

  function openMenu(b, c) {
    menu(b, [
      { label: t("Edit…"), icon: "pencil", onClick: () => edit(c) },
      { label: t("Send test"), icon: "send", onClick: () => sendTest(null, c) },
      c.enabled ? { label: t("Pause"), icon: "pause", onClick: () => setEnabled(c, false) } : { label: t("Resume"), icon: "play", onClick: () => setEnabled(c, true) },
      c.type === "telegram" ? { label: t("Copy chat id"), icon: "copy", onClick: () => copyText(c.chatId ?? "") } : { label: t("Copy URL"), icon: "copy", onClick: () => copyText(c.url ?? "") },
      "-",
      { label: t("Delete…"), icon: "trash-2", danger: true, onClick: () => remove(c) },
    ]);
  }

  async function sendTest(btn, c) {
    if (btn) btn.disabled = true;
    try {
      const d = await api(`/api/notifications/${encodeURIComponent(c.name)}/test`, { method: "POST" });
      if (d.ok) toast(t("Test message delivered to {name}", { name: c.name }), "ok");
      else toast(t("Test to {name} failed: {error}", { name: c.name, error: d.error ?? "" }), "error");
    } catch (e) {
      toastError(e);
    }
    await load();
  }

  async function setEnabled(c, on) {
    try {
      await api(`/api/notifications/${encodeURIComponent(c.name)}`, { method: "PUT", body: { enabled: on } });
      toast(on ? t("{name} resumed", { name: c.name }) : t("{name} paused: nothing is sent until you resume it", { name: c.name }), "ok");
    } catch (e) {
      toastError(e);
    }
    await load();
  }

  async function remove(c) {
    const others = data.channels.filter((x) => x.name !== c.name && x.enabled);
    const parts = others.map((o) => ({ o, ev: c.events.filter((e) => o.events.includes(e)) })).filter((x) => x.ev.length);
    const lost = c.events.filter((e) => !others.some((o) => o.events.includes(e)));
    const list = (ids) => ids.map(evLabel).join(", ");
    const paused = (e) => data.channels.filter((x) => x.name !== c.name && !x.enabled && x.events.includes(e)).map((x) => x.name);
    const lines = [
      ...parts.map(({ o, ev }) => t("{name} still gets {events}.", { name: o.name, events: list(ev) })),
      ...lost.map((e) => (paused(e).length ? t("{event} will go nowhere: {names} is paused.", { event: evLabel(e), names: paused(e).join(", ") }) : t("{event} will go nowhere.", { event: evLabel(e) }))),
    ];
    const v = await modal({
      title: h`${t("Delete channel {name}?", { name: c.name })}<div class="m-sub">${typeLabel(c.type)} · ${target(c)}</div>`,
      body: h`<p style="margin:0">${tn("Arca stops sending to this address at once. Its {n} event and delivery history are removed; the secret is erased from the config.", "Arca stops sending to this address at once. Its {n} events and delivery history are removed; the secret is erased from the config.", c.events.length)}</p>
        ${lines.length ? h`<div class="notice info">${icon("info")}<div>${lines.join(" ")}</div></div>` : ""}
        <p class="muted" style="margin:0">${t("To stop alerts for a while, pause the channel instead: its settings stay.")}</p>`,
      actions: [
        ...(c.enabled ? [{ label: t("Pause instead"), icon: "pause", kind: "secondary", left: true, value: "pause" }] : []),
        { label: t("Delete channel"), icon: "trash-2", kind: "danger", value: "delete" },
      ],
    });
    if (v === "pause") return setEnabled(c, false);
    if (v !== "delete") return;
    try {
      await api(`/api/notifications/${encodeURIComponent(c.name)}`, { method: "DELETE" });
      toast(t("Channel {name} deleted", { name: c.name }), "ok");
    } catch (e) {
      toastError(e);
    }
    await load();
  }

  /** Add (c = null) or edit a channel. */
  async function edit(c) {
    let type = c?.type ?? "webhook";
    let chats = [];
    const body = () => {
      const ev = c?.events ?? ["run-failed", "check-failed", "restore-test-failed", "client-offline", "repo-full"];
      const full = c?.repoFullPercent ?? 85;
      const weekly = c?.weeklyAt ?? WEEKLY[0];
      return h`
        ${c ? "" : h`<div class="field"><label>${t("Type")}</label><div class="seg wide" id="n-type">${["webhook", "telegram"].map((ty) => h`<button type="button" data-ty="${ty}" class="${type === ty ? "on" : ""}">${icon(typeIcon(ty))}${typeLabel(ty)}</button>`)}</div></div>`}
        <div class="field"><label for="n-name">${t("Name")}</label><input class="input big" id="n-name" value="${c?.name ?? ""}" placeholder="${type === "telegram" ? t("Server room group") : "n8n — homelab alerts"}" autocomplete="off" maxlength="64" /></div>
        <div id="n-type-fields"></div>
        <div class="field"><label>${t("Events")}</label><div class="ev-list">${EVENTS.map((e) => h`<div class="ev-item"><label class="check"><input type="checkbox" data-ev="${e.id}" ${ev.includes(e.id) ? raw("checked") : ""} /> <span>${e.label}</span></label>
          ${e.id === "repo-full" ? h`<div class="ev-opt"><span class="show-phone">${t("Alert when above")}</span><select class="input sm-select mono" id="n-full" aria-label="${t("Alert when above")}">${FULL.map((p) => h`<option value="${p}" ${p === full ? raw("selected") : ""}>${p} %</option>`)}</select></div>` : ""}
          ${e.id === "weekly-summary" ? h`<div class="ev-opt"><span class="show-phone">${t("Send on")}</span><select class="input sm-select mono" id="n-weekly" aria-label="${t("Send on")}">${[...new Set([...WEEKLY, weekly])].map((w) => h`<option value="${w}" ${w === weekly ? raw("selected") : ""}>${weeklyLabel(w)}</option>`)}</select></div>` : ""}</div>`)}</div></div>
        <button type="button" class="btn secondary big show-phone" data-mtest>${icon("send")}${t("Send test")}</button>
        <div id="n-result"></div>
        ${c ? h`<div class="show-phone m-zone"><button type="button" class="btn secondary big" data-mpause>${icon(c.enabled ? "pause" : "play")}${c.enabled ? t("Pause channel") : t("Resume channel")}</button><hr /><button type="button" class="btn ghost big danger-text" data-mdelete>${icon("trash-2")}${t("Delete channel…")}</button></div>` : ""}`;
    };
    const typeFields = () => {
      if (type === "webhook")
        return h`<div class="field"><label for="n-url">URL</label><input class="input big mono" id="n-url" value="${c?.url ?? ""}" placeholder="https://n8n.example.lan/webhook/arca" autocomplete="off" spellcheck="false" />
            <span class="hint">${t("Arca sends POST with JSON or plain text. Plain http is fine for addresses inside your network.")}</span></div>
          <div class="field"><label for="n-secret">${t("Secret")} <span class="muted" style="font-weight:400">${t("optional")}</span></label>
            <div class="input-wrap secret-wrap"><input class="input big mono" id="n-secret" type="password" autocomplete="new-password" spellcheck="false" placeholder="${c?.signed ? t("saved — type to replace") : ""}" />
              <button type="button" class="btn ghost icon sm" data-eye="n-secret" aria-label="${t("Show")}">${icon("eye")}</button><button type="button" class="btn ghost sm" id="n-gen">${icon("refresh-cw")}${t("Generate")}</button></div>
            <span class="hint">${t("Signs every request: header X-Arca-Signature: sha256=HMAC(secret, body). Paste the same value in the receiver.")}</span>
            ${c?.signed ? h`<label class="check small"><input type="checkbox" id="n-unsign" /> ${t("Stop signing (remove the saved secret)")}</label>` : ""}</div>
          <div class="field"><label for="n-headers">${t("Headers")} <span class="muted" style="font-weight:400">${t("optional")}</span></label>
            <textarea class="input mono" id="n-headers" rows="2" spellcheck="false" autocomplete="off" placeholder="${c?.headers?.length ? t("saved: {names} — type to replace", { names: c.headers.join(", ") }) : "Authorization: Bearer …"}"></textarea>
            <span class="hint">${t("Added to every request, one Name: value per line: e.g. the receiver's token. Kept like the secret and never shown again.")}</span>
            ${c?.headers?.length ? h`<label class="check small"><input type="checkbox" id="n-unheaders" /> ${t("Remove the saved headers")}</label>` : ""}</div>
          <div class="field"><label for="n-format">${t("Payload")}</label><select class="input" id="n-format">
            <option value="json" ${c?.format !== "text" ? raw("selected") : ""}>${t("Arca JSON")} — application/json</option>
            <option value="text" ${c?.format === "text" ? raw("selected") : ""}>${t("Plain text (ntfy)")} — text/plain</option></select></div>`;
      return h`<div class="field"><label for="n-token">${t("Bot token")}</label><div class="input-wrap"><input class="input big mono" id="n-token" type="password" autocomplete="off" spellcheck="false" placeholder="${c?.botToken ? c.botToken : "7312948810:AAH…"}" /><button type="button" class="btn ghost icon sm" data-eye="n-token" aria-label="${t("Show")}">${icon("eye")}</button></div>
          <span class="hint">${c?.botToken ? t("Saved. Leave empty to keep it, or paste a new one.") : t("Create a bot with @BotFather in Telegram and paste the token it gives you. Arca keeps it in a file next to the config.")}</span></div>
        <div class="field"><label for="n-chat">${t("Chat")}</label><div style="display:flex;gap:8px"><div class="input-wrap grow"><input class="input big mono" id="n-chat" value="${c?.chatId ?? ""}" placeholder="-1002318447120" autocomplete="off" /></div>
          <button type="button" class="btn secondary" id="n-detect" style="height:40px">${icon("refresh-cw")}${t("Detect")}</button></div>
          <span class="hint" id="n-chat-hint">${c?.chatTitle ? h`<b>${c.chatTitle}</b> · ` : ""}${t("Add the bot to a chat and send /start there, then press Detect. Chats that wrote to the bot show up here.")}</span>
          <div id="n-chats" class="chat-list"></div></div>`;
    };
    const form = (m) => {
      const v = (id) => m.querySelector(id)?.value.trim() ?? "";
      const b = { name: v("#n-name"), type, events: [...m.querySelectorAll("[data-ev]:checked")].map((x) => x.dataset.ev), repoFullPercent: Number(v("#n-full")), weeklyAt: v("#n-weekly") };
      if (type === "webhook") {
        b.url = v("#n-url");
        b.format = v("#n-format");
        if (v("#n-secret")) b.secret = v("#n-secret");
        else if (m.querySelector("#n-unsign")?.checked) b.secret = null;
        if (v("#n-headers")) b.headers = v("#n-headers");
        else if (m.querySelector("#n-unheaders")?.checked) b.headers = null;
      } else {
        if (v("#n-token")) b.botToken = v("#n-token");
        b.chatId = v("#n-chat");
        const known = chats.find((x) => x.id === b.chatId);
        if (known) b.chatTitle = known.title;
      }
      return b;
    };
    const result = (m, d) => {
      const box = m.querySelector("#n-result");
      if (!d) return (box.innerHTML = "");
      if (d.pending) return (box.innerHTML = h`<div class="notice info">${icon("loader-circle", "spin")}<div><b>${t("Sending test…")}</b></div></div>`.s);
      const secs = (d.ms / 1000).toFixed(1);
      box.innerHTML = d.ok
        ? h`<div class="notice ok">${icon("check")}<div><b>${t("Test message delivered · {s}s", { s: secs })}</b><div>${d.info ? t("{info}. Check that it arrived.", { info: d.info }) : t("Check that it arrived.")}</div></div></div>`.s
        : h`<div class="notice danger">${icon("x")}<div style="min-width:0"><b>${t("Test failed: {error}", { error: d.error ?? "" })}</b>
            ${d.request ? h`<div class="mono small muted" style="word-break:break-all">${d.request} · ${d.ms}ms</div>` : ""}
            ${d.response ? h`<div class="mono small muted" style="word-break:break-all">${t("Response: {text}", { text: d.response })}</div>` : ""}
            <div>${testAdvice(d, type)}</div></div></div>`.s;
    };
    const wire = (m) => {
      m.querySelector("#n-type-fields").innerHTML = typeFields().s;
      m.querySelectorAll("[data-eye]").forEach((b) => (b.onclick = () => {
        const i = m.querySelector(`#${b.dataset.eye}`);
        i.type = i.type === "password" ? "text" : "password";
        b.innerHTML = icon(i.type === "password" ? "eye" : "eye-off").s;
      }));
      const gen = m.querySelector("#n-gen");
      if (gen)
        gen.onclick = () => {
          const i = m.querySelector("#n-secret");
          i.value = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, "0")).join("");
          i.type = "text";
          copyText(i.value);
        };
      const det = m.querySelector("#n-detect");
      if (det)
        det.onclick = async () => {
          det.disabled = true;
          try {
            const r = await api("/api/notifications/telegram-chats", { method: "POST", body: { botToken: m.querySelector("#n-token").value.trim(), existing: c?.name } });
            chats = r.chats;
            const list = m.querySelector("#n-chats");
            list.innerHTML = chats.length
              ? chats.map((x) => h`<button type="button" class="chat-opt" data-chat="${x.id}">${icon(x.type === "private" ? "user" : "layout-grid")}<span class="grow">${x.title}</span><span class="mono small muted">${x.id}</span></button>`.s).join("")
              : h`<div class="hint">${t("No chats yet: send /start to {bot} in the chat, then press Detect again.", { bot: r.bot ?? t("the bot") })}</div>`.s;
            list.querySelectorAll("[data-chat]").forEach((b) => (b.onclick = () => {
              m.querySelector("#n-chat").value = b.dataset.chat;
              m.querySelector("#n-chat-hint").innerHTML = h`<b>${chats.find((x) => x.id === b.dataset.chat).title}</b>`.s;
              list.innerHTML = "";
            }));
          } catch (e) {
            toastError(e);
          }
          det.disabled = false;
        };
    };
    const testBtn = { label: t("Send test"), icon: "send", left: true, onClick: async (m, _done, b) => {
      b.disabled = true;
      result(m, { pending: true });
      try {
        const d = await api("/api/notifications/test", { method: "POST", body: { ...form(m), existing: c?.name } });
        result(m, d);
        b.innerHTML = h`${icon("send")}${t("Send again")}`.s;
      } catch (e) {
        result(m, { ok: false, error: e.message, ms: 0 });
      }
      b.disabled = false;
    } };
    const saveBtn = { label: c ? t("Save changes") : t("Add channel"), icon: c ? "check" : "plus", kind: "primary", onClick: async (m, done, b) => {
      b.disabled = true;
      try {
        const r = await api(c ? `/api/notifications/${encodeURIComponent(c.name)}` : "/api/notifications", { method: c ? "PUT" : "POST", body: form(m) });
        toast(c ? t("Channel {name} saved", { name: r.name }) : t("Channel {name} added", { name: r.name }), "ok");
        done(true);
      } catch (e) {
        toastError(e);
        b.disabled = false;
      }
    } };
    const saved = await modal({
      title: h`${c ? t("Edit channel") : t("Add channel")}<div class="m-sub">${c ? `${c.name} · ${typeLabel(c.type)}` : t("Where {host} sends alerts", { host })}</div>`,
      body: body(),
      actions: [testBtn, saveBtn],
      onMount: (m) => {
        m.classList.add("tall");
        wire(m);
        // Phone: Send test, Pause and Delete live in the form; the footer keeps Cancel and Save.
        m.querySelector("[data-mtest]").onclick = () => m.querySelector(".m-foot .m-left").click();
        const leave = (then) => () => {
          m.querySelector('.m-foot [data-v="__cancel"]').click();
          then();
        };
        const mp = m.querySelector("[data-mpause]");
        if (mp) mp.onclick = leave(() => setEnabled(c, !c.enabled));
        const md = m.querySelector("[data-mdelete]");
        if (md) md.onclick = leave(() => remove(c));
        m.querySelectorAll("#n-type [data-ty]").forEach((b) => (b.onclick = () => {
          type = b.dataset.ty;
          m.querySelectorAll("#n-type [data-ty]").forEach((x) => x.classList.toggle("on", x === b));
          m.querySelector("#n-name").placeholder = type === "telegram" ? t("Server room group") : "n8n — homelab alerts";
          result(m, null);
          wire(m);
        }));
        const syncWeekly = () => (m.querySelector("#n-weekly").disabled = !m.querySelector('[data-ev="weekly-summary"]').checked);
        const syncFull = () => (m.querySelector("#n-full").disabled = !m.querySelector('[data-ev="repo-full"]').checked);
        m.querySelector('[data-ev="weekly-summary"]').addEventListener("change", syncWeekly);
        m.querySelector('[data-ev="repo-full"]').addEventListener("change", syncFull);
        syncWeekly();
        syncFull();
        m.querySelector("#n-name").focus();
      },
    });
    if (saved) await load();
  }

  await load();
  // From the Settings card's Add channel.
  if (isAdmin && new URLSearchParams(location.hash.split("?")[1] ?? "").get("add")) {
    historyReplace(null, "#/settings/notifications");
    edit(null);
  }
}

/** What to do about a failed test, in words. */
function testAdvice(d, type) {
  if (type === "telegram") {
    if (d.status === 401 || d.status === 404) return t("Telegram does not know this bot token: copy it from @BotFather again.");
    if (d.status === 403) return t("The bot cannot write to this chat: open the chat with the bot, press Restart (or add it back to the group), then send the test again.");
    if (d.status === 400) return t("Check the chat id: press Detect after sending /start to the bot in that chat.");
    return t("Arca could not reach Telegram from the server. Check its internet access.");
  }
  if (d.status === 401 || d.status === 403) return t("The receiver refused the request. If it checks the signature, paste the same secret there and send the test again.");
  if (d.status === 404) return t("Nothing listens at this address: check the URL (in n8n, the production URL works only while the workflow is active).");
  if (d.status) return t("The receiver answered with an error; its log should say why.");
  return t("Arca could not reach the address from the server. Check the host name, the port and the firewall.");
}
