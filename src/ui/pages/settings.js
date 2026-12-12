// Settings: what this server is and how it is set up; the web UI's own preferences; the config file.
import { api, ApiError, bindLang, can, h, ht, icon, langField, leaveGuard, locale, modal, raw, rel, shortAt, t, tn, toast, toastError, zone } from "../lib.js";

export async function page(el, _params, { session }) {
  const s = session.server;
  const isAdmin = can(session, "admin");
  // Admin: the server's settings from the config, edited here and saved together.
  // No answer (offline): the page is not drawn read-only as if for a non-admin; it waits and loads when the
  // connection is back.
  let saved = isAdmin
    ? await api("/api/settings").catch((e) => {
        if (e instanceof ApiError && !e.status) throw e;
        return null;
      })
    : null;
  let form = saved && formOf(saved);
  const theme = localStorage.getItem("arca-theme") || "system";
  const [version, build] = s.version.split(" ");

  el.innerHTML = h`
    <div class="page-head"><div><h1 class="top-h1">${t("Settings")}</h1><div class="sub">${t("Server, web interface and configuration for {host}", { host: s.host })}</div></div></div>
    <div class="side-grid">
      <div class="stack" style="gap:24px">
        <div class="card">
          <div class="card-head"><span style="display:flex;gap:8px;align-items:center">${icon("server")}${t("Server")}</span></div>
          ${saved ? h`
          ${row(h`${t("Name")}<span class="tag edited" data-edited="name" hidden>${t("Edited")}</span>`, t("How this server is labelled in the interface and in notifications"), h`<input class="input" id="set-name" maxlength="64" value="${form.name}" placeholder="${saved.hostName}">`)}
          ${row(h`${t("Time zone")}<span class="tag edited" data-edited="timeZone" hidden>${t("Edited")}</span>`, t("Schedules run in this time zone"), zoneSelect(form.timeZone, saved))}
          ${row(h`${t("Missed runs")}<span class="tag edited" data-edited="catchUp" hidden>${t("Edited")}</span>`, t("Backups and checks missed while the server was off or asleep, or cut off when it went down, run once when it is back"), h`<label class="switch"><input type="checkbox" id="set-catchup" ${form.catchUp ? raw("checked") : ""}>${t("Catch up")}</label>`)}
          ${row(h`${t("Listen address")}<span class="tag edited" data-edited="listen" hidden>${t("Edited")}</span>`, t("Applies after a server restart"), h`<input class="input mono" id="set-listen" value="${form.listen}" spellcheck="false" aria-describedby="listen-err"><div class="err-text" id="listen-err" role="alert" hidden></div>
            ${listenText(saved.listenActive) !== listenText(saved.listen) ? h`<div class="hint warn-text">${t("Saved; the server still listens on {addr} until it restarts.", { addr: listenText(saved.listenActive) })}</div>` : ""}`)}`
          : h`
          ${row(t("Name"), t("How this server is labelled in the interface and in notifications"), h`<span class="mono">${s.host}</span>`)}
          ${row(t("Time zone"), t("Schedules run in this time zone"), h`<span class="mono">${s.timeZone ?? "—"}</span>`)}
          ${row(t("Listen address"), t("Applies after a server restart"), h`<span class="mono">${s.listen ? `${s.listen.host}:${s.listen.port}` : "—"}</span>`)}`}
          ${row("HTTPS", t("Arca serves plain HTTP; put it behind a reverse proxy for HTTPS"), h`<span class="badge ${location.protocol === "https:" ? "ok" : "never"}"><span class="dot"></span>${location.protocol === "https:" ? t("This page came over HTTPS") : t("Not over HTTPS")}</span>`)}
          ${row(t("Restore folder"), t("Restores from the web UI and MCP land below it"), h`<span class="mono">${s.restoreRoot}</span>`)}
        </div>
        ${saved ? heartbeatCard(saved.heartbeat, form) : ""}
        <div class="card">
          <div class="card-head"><span style="display:flex;gap:8px;align-items:center">${icon("monitor")}${t("Web UI")}</span></div>
          ${row(t("Theme"), t("Applies to this browser"), h`<div class="seg wide" id="theme">${[["light", "sun", t("Light")], ["dark", "moon", t("Dark")], ["system", "monitor", t("System")]].map(([v, i, l]) => h`<button type="button" data-t="${v}" class="${theme === v ? "on" : ""}">${icon(i)}${l}</button>`)}</div>`)}
          ${row(t("Language"), t("Applies to this browser; the page reloads"), langField("lang-set"))}
          ${row(h`${t("Session length")}${saved ? h`<span class="tag edited" data-edited="sessionDays" hidden>${t("Edited")}</span>` : ""}`, t("With “Keep me signed in”; otherwise a sign-in ends after 12 hours of inactivity"), saved
            ? h`<select class="input" id="set-days" aria-label="${t("Session length")}">${[...new Set([1, 7, 30, 90, 365, form.sessionDays])].sort((a, b) => a - b).map((d) => h`<option value="${d}" ${d === form.sessionDays ? raw("selected") : ""}>${tn("{n} day", "{n} days", d)}</option>`)}</select>`
            : h`<span class="muted">${t("Set by an admin")}</span>`)}
          ${row(t("All sessions"), t("Ends every web session of your token, including this one. API tokens keep working."), h`<button class="btn secondary" id="out-all">${icon("log-out")}${t("Sign out everywhere")}</button>`)}
        </div>
      </div>
      <div class="stack" style="gap:24px">
        <div class="card">
          <div class="card-head"><span style="display:flex;gap:8px;align-items:center">${icon("bell")}${t("Notifications")}</span>${isAdmin ? h`<a class="btn secondary sm" href="#/settings/notifications?add=1">${icon("plus")}${t("Add channel")}</a>` : ""}</div>
          <div id="notify-sum"><div style="padding:16px 24px" class="muted">${t("Webhook and Telegram alerts when a backup, a check or a client breaks.")}</div></div>
          <a class="set-ch-more" href="#/settings/notifications"><span>${t("Manage notifications")}</span>${icon("chevron-right")}<span class="grow"></span><span id="notify-bad"></span></a>
        </div>
        <div class="card pad">
          <h3 style="display:flex;gap:8px;align-items:center">${icon("file")}${t("Config")}</h3>
          <div class="code">${s.configFile ?? t("started without a config file")}</div>
          <p class="muted small" style="margin:12px 0 0">${t("Changes made in the web UI are written to this file at once, after the whole config has been checked. Edited it by hand? Reload it from disk.")}</p>
          ${isAdmin && s.configFile ? h`<div class="cfg-actions"><a class="btn secondary" href="/api/config/file" download>${icon("download")}${t("Download config")}</a><button class="btn secondary" id="cfg-reload">${icon("refresh-cw")}${t("Reload from disk")}</button></div>` : ""}
        </div>
        <div class="card">
          <div class="card-head"><span style="display:flex;gap:8px;align-items:center">${icon("info")}${t("About")}</span><a class="btn secondary sm" href="https://github.com/sanyadez/Arca/releases" target="_blank" rel="noopener">${icon("refresh-cw")}${t("Check for updates")}</a></div>
          <dl class="kv" style="padding:16px 24px">
            <dt>${t("Version")}</dt><dd class="mono">Arca ${version}</dd>
            <dt>${t("Build")}</dt><dd class="mono">${(build ?? "").replace(/[()]/g, "")}</dd>
            <dt>${t("License")}</dt><dd>MIT</dd>
            <dt>${t("Source code")}</dt><dd><a href="https://github.com/sanyadez/Arca" target="_blank" rel="noopener">GitHub ${icon("external-link")}</a></dd>
            <dt>${t("Signed in as")}</dt><dd>${session.name} <span class="muted">(${session.scopes.join(", ")})</span></dd>
          </dl>
        </div>
      </div>
    </div>
    ${saved ? h`<div class="save-bar" id="save-bar" hidden><span class="dot"></span><span class="grow" id="save-what"></span><button class="btn secondary" id="discard">${t("Discard")}</button><button class="btn primary" id="save">${icon("check")}${t("Save changes")}</button></div>` : ""}`.s;

  const FIELD = { name: t("Name"), timeZone: t("Time zone"), listen: t("Listen address"), sessionDays: t("Session length"), catchUp: t("Missed runs"), hbUrl: t("Heartbeat address"), hbEvery: t("Heartbeat interval"), hbHealthy: t("Heartbeat condition"), hbOff: t("Heartbeat off") };
  const read = () => ({
    name: el.querySelector("#set-name").value.trim(),
    timeZone: el.querySelector("#set-tz").value,
    listen: el.querySelector("#set-listen").value.trim(),
    sessionDays: Number(el.querySelector("#set-days").value),
    catchUp: el.querySelector("#set-catchup").checked,
    hbUrl: el.querySelector("#hb-url").value.trim(),
    hbEvery: Number(el.querySelector("#hb-every").value),
    hbHealthy: el.querySelector("#hb-healthy").checked,
    hbOff: !!el.querySelector("#hb-off")?.checked,
  });
  const changed = () => {
    const now = read();
    // Without an address there is nothing to set up; turned off, the rest does not matter.
    const skip = now.hbOff ? ["hbUrl", "hbEvery", "hbHealthy"] : !now.hbUrl && !saved.heartbeat ? ["hbEvery", "hbHealthy"] : [];
    return Object.keys(FIELD).filter((k) => !skip.includes(k) && now[k] !== form[k]);
  };
  const refresh = () => {
    const ch = changed();
    el.querySelectorAll("[data-edited]").forEach((x) => (x.hidden = !ch.includes(x.dataset.edited)));
    el.querySelector("#save-bar").hidden = !ch.length;
    el.querySelector("#save-what").textContent = ch.length ? tn("{n} unsaved change: {list}", "{n} unsaved changes: {list}", ch.length, { list: ch.map((k) => FIELD[k]).join(", ") }) : "";
  };
  if (saved) {
    leaveGuard.dirty = () => changed().length > 0;
    for (const id of ["#set-name", "#set-listen", "#hb-url"]) el.querySelector(id).addEventListener("input", refresh);
    for (const id of ["#set-tz", "#set-days", "#set-catchup", "#hb-every", "#hb-healthy", "#hb-off"]) el.querySelector(id)?.addEventListener("change", refresh);
    const hbErr = (msg) => {
      const box = el.querySelector("#hb-err");
      box.hidden = !msg;
      box.innerHTML = msg ? h`${icon("triangle-alert")}<span>${msg}</span>`.s : "";
      el.querySelector("#hb-url").classList.toggle("error", !!msg);
      if (msg) el.querySelector("#hb-url").focus();
    };
    const hbUrlOk = (u) => /^https?:\/\/\S+$/.test(u) && URL.canParse(u);
    el.querySelector("#hb-url").addEventListener("input", () => hbErr(null));
    el.querySelector("#hb-test").onclick = async (e) => {
      const btn = e.currentTarget; // null after an await
      const url = read().hbUrl;
      if (url ? !hbUrlOk(url) : !saved.heartbeat) return hbErr(t("An http:// or https:// address"));
      btn.disabled = true;
      try {
        const r = await api("/api/settings/heartbeat-test", { method: "POST", body: url ? { url } : {} });
        el.querySelector("#hb-state").innerHTML = beatLine(r, null).s;
      } catch (err) {
        toastError(err);
      } finally {
        btn.disabled = false;
      }
    };
    el.querySelector("#discard").onclick = () => page(el, _params, { session });
    const listenErr = (msg) => {
      const box = el.querySelector("#listen-err");
      box.hidden = !msg;
      box.innerHTML = msg ? h`${icon("triangle-alert")}<span>${msg}</span>`.s : "";
      el.querySelector("#set-listen").classList.toggle("error", !!msg);
      if (msg) el.querySelector("#set-listen").focus();
    };
    el.querySelector("#set-listen").addEventListener("input", () => listenErr(null));
    el.querySelector("#save").onclick = async (e) => {
      const btn = e.currentTarget; // null after an await
      const now = read();
      listenErr(null);
      const m = /^(.+):(\d+)$/.exec(now.listen);
      if (!m) return listenErr(t("Listen address: host:port, for example 0.0.0.0:7350"));
      const listen = { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) };
      if (now.hbUrl && !now.hbOff && !hbUrlOk(now.hbUrl)) return hbErr(t("An http:// or https:// address"));
      const ch = changed();
      const heartbeat = now.hbOff ? null : { ...(now.hbUrl ? { url: now.hbUrl } : {}), everyMinutes: now.hbEvery, onlyWhenHealthy: now.hbHealthy };
      btn.disabled = true;
      try {
        // A new address: the server checks it can listen there, then the person confirms where the UI will be.
        if (now.listen !== form.listen && !(await confirmListen(listen, saved, listenErr))) return;
        saved = await api("/api/settings", { method: "PUT", body: { name: now.name, timeZone: now.timeZone === saved.timeZoneNow && !saved.timeZone ? null : now.timeZone, sessionDays: now.sessionDays, listen, catchUp: now.catchUp, ...(ch.some((k) => k.startsWith("hb")) ? { heartbeat } : {}) } });
        // The name and the time zone show everywhere: reload so every page uses them.
        if (now.name !== form.name || now.timeZone !== form.timeZone) return (leaveGuard.dirty = null), location.reload();
        toast(t("Settings saved"), "ok");
        page(el, _params, { session });
      } catch (err) {
        if (/^Listen address/.test(err?.message ?? "")) listenErr(err.message);
        else toastError(err);
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    };
  }
  el.querySelector("#cfg-reload")?.addEventListener("click", async () => {
    const ok = await modal({ title: t("Reload the config from disk?"), body: h`<p style="margin:0">${t("Arca reads the file again and applies it if it is valid as a whole. Changes on this page that are not saved are dropped.")}</p>`, actions: [{ label: t("Reload from disk"), kind: "primary", value: true }] });
    if (!ok) return;
    try {
      const r = await api("/api/config/reload", { method: "POST" });
      leaveGuard.dirty = null; // the reload below drops the form on purpose (the dialog said so)
      toast(t("Config reloaded: {sources} and {repos}", { sources: tn("{n} source", "{n} sources", r.sources), repos: tn("{n} repository", "{n} repositories", r.repos) }), "ok");
      if (r.listenWarning)
        await modal({
          title: t("The listen address in the file will not work"),
          body: h`<div class="notice warn">${icon("triangle-alert")}<div>${t("{error}. The server keeps listening on {addr} for now, but after a restart it will not start. Correct listen in {file} and reload it again.", { error: r.listenWarning, addr: listenText(r.listenActive), file: r.configFile ?? "config.json" })}</div></div>`,
          actions: [],
          cancel: t("Close"),
        });
      location.reload();
    } catch (err) {
      toastError(err);
    }
  });

  el.querySelectorAll("#theme [data-t]").forEach((b) => (b.onclick = () => {
    document.querySelector(`.seg [data-theme-set="${b.dataset.t}"]`)?.click();
    el.querySelectorAll("#theme button").forEach((x) => x.classList.toggle("on", x === b));
  }));
  bindLang(el, "lang-set");
  if (isAdmin)
    api("/api/notifications")
      .then((n) => {
        if (!n.channels.length) return;
        const bad = n.channels.filter((c) => c.enabled && c.failing);
        el.querySelector("#notify-sum").innerHTML = n.channels.map(channelLine).map((x) => x.s).join("");
        if (bad.length) el.querySelector("#notify-bad").textContent = tn("{n} failing", "{n} failing", bad.length);
      })
      .catch(() => {});
  el.querySelector("#out-all").onclick = async () => {
    const ok = await modal({ title: t("Sign out everywhere?"), body: h`<p style="margin:0">${ht("Every web session signed in with the token {name} ends, including this one.", { name: h`<b>${session.name}</b>` })}</p>`, actions: [{ label: t("Sign out everywhere"), kind: "danger", value: true }] });
    if (!ok) return;
    try {
      await api("/api/sessions", { method: "DELETE" });
      location.reload();
    } catch (e) {
      toastError(e);
    }
  };
  void toast;
}

/** A channel in the Settings card: type, name, when it last got something, and how that went. */
function channelLine(c) {
  const day = (iso) => new Date(iso).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short" });
  const type = c.type === "telegram" ? "Telegram" : "Webhook";
  const [when, badge] = !c.enabled
    ? [c.pausedSince ? t("since {date}", { date: day(c.pausedSince) }) : "", h`<span class="badge never">${icon("circle-help")}${t("Paused")}</span>`]
    : c.failing
      ? [rel(c.failing.last.at), h`<span class="badge error"><span class="dot"></span>${t("Failed")}${c.failing.last.status ? ` · ${c.failing.last.status}` : ""}</span>`]
      : c.last
        ? [rel(c.last.at), h`<span class="badge ok"><span class="dot"></span>${t("Delivered")}</span>`]
        : [c.created ? t("added {when}", { when: rel(c.created) }) : "", h`<span class="badge never">${icon("circle-help")}${t("Never sent")}</span>`];
  return h`<a class="set-ch" href="#/settings/notifications">${icon(c.type === "telegram" ? "send" : "webhook")}<div class="grow"><div class="nm">${c.name}</div><div class="small muted">${[type, when].filter(Boolean).join(" · ")}</div></div>${badge}</a>`;
}

const listenText = (l) => (l ? `${l.host.includes(":") ? `[${l.host}]` : l.host}:${l.port}` : "");
const formOf = (st) => ({ name: st.name ?? "", timeZone: st.timeZone ?? st.timeZoneNow, listen: listenText(st.listen), sessionDays: st.sessionDays, catchUp: st.catchUp, hbUrl: "", hbEvery: st.heartbeat?.everyMinutes ?? 5, hbHealthy: !!st.heartbeat?.onlyWhenHealthy, hbOff: false });

/** Heartbeat: someone else notices when this server is dead. The saved address holds a secret: only its host is shown. */
function heartbeatCard(hb, form) {
  return h`<div class="card">
    <div class="card-head"><span style="display:flex;gap:8px;align-items:center">${icon("activity")}${t("Heartbeat")}</span>${hb ? "" : h`<span class="badge never">${t("Off")}</span>`}</div>
    <div class="set-row muted small" style="display:block">${t("A dead server cannot send an alert. Arca calls this address while its scheduler works; when the calls stop, the service behind it (Healthchecks.io, an Uptime Kuma push monitor) tells you.")}</div>
    ${row(h`${t("Address")}<span class="tag edited" data-edited="hbUrl" hidden>${t("Edited")}</span>`, t("Called with GET. Kept like a password: never shown again"), h`<input class="input mono" id="hb-url" spellcheck="false" autocomplete="off" aria-label="${t("Heartbeat address")}" aria-describedby="hb-err" placeholder="${hb ? (hb.address ?? t("the file with the address cannot be read")) : "https://hc-ping.com/…"}"><div class="err-text" id="hb-err" role="alert" hidden></div>
      ${hb ? h`<div class="hint">${t("Saved. Type to replace.")}</div><label class="check small" style="margin-top:8px"><input type="checkbox" id="hb-off"> ${t("Turn off (remove the saved address)")}</label>` : ""}`)}
    ${row(h`${t("Interval")}<span class="tag edited" data-edited="hbEvery" hidden>${t("Edited")}</span>`, t("Set the same period in the service, with some grace"), h`<select class="input" id="hb-every" aria-label="${t("Heartbeat interval")}">${[...new Set([1, 5, 10, 15, 30, 60, form.hbEvery])].sort((a, b) => a - b).map((n) => h`<option value="${n}" ${n === form.hbEvery ? raw("selected") : ""}>${n === 60 ? t("Every hour") : n === 1 ? t("Every minute") : tn("Every {n} minutes", "Every {n} minutes", n)}</option>`)}</select>`)}
    ${row(h`${t("Condition")}<span class="tag edited" data-edited="hbHealthy" hidden>${t("Edited")}</span>`, t("The service then also tells you when a backup keeps failing"), h`<label class="switch"><input type="checkbox" id="hb-healthy" ${form.hbHealthy ? raw("checked") : ""}>${t("Only while no source is failing")}</label>`)}
    <div class="set-row"><div id="hb-state" class="small" role="status">${hb ? beatLine(hb.last, hb) : ""}</div><div><button type="button" class="btn secondary" id="hb-test">${icon("send")}${t("Send test")}</button></div></div>
  </div>`;
}

/** How the last call went. `hb`: the saved heartbeat, null for a test. */
function beatLine(last, hb) {
  const warn = (x) => h`<span class="warn-text">${x}</span>`;
  if (hb?.heldSince) return warn(h`${t("Not called since {time}: a source is failing.", { time: shortAt(hb.heldSince) })} <a href="#/sources">${t("Sources")}</a>`);
  if (!last) return h`<span class="muted">${t("Not called yet: the first call is within a minute.")}</span>`;
  if (last.ok) return h`<span class="badge ok"><span class="dot"></span>${t("Delivered")}</span> <span class="muted">${shortAt(last.at)} · ${t("{n} ms", { n: last.ms })}</span>`;
  return h`<span class="badge error"><span class="dot"></span>${t("Failed|stage")}</span> <span class="muted">${shortAt(last.at)}</span><div style="margin-top:4px;overflow-wrap:anywhere">${last.error}</div>${hb ? h`<div class="muted">${hb.lastOk ? t("Last success: {time}", { time: shortAt(hb.lastOk) }) : t("It has never worked yet.")}</div>` : ""}`;
}

/** Every IANA zone, its UTC offset now as the meta; the process's zone is the default. */
function zoneSelect(value, st) {
  const offset = (z) => {
    try {
      return new Intl.DateTimeFormat("en", { timeZone: z, timeZoneName: "longOffset" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value.replace("GMT", "UTC") || "UTC";
    } catch {
      return "";
    }
  };
  const zones = [...new Set([...(Intl.supportedValuesOf?.("timeZone") ?? []), value, st.timeZoneNow, "UTC"])].sort();
  return h`<select class="input" id="set-tz" aria-label="${t("Time zone")}" data-search="${t("Search {n} time zones…", { n: zones.length })}">${zones.map((z) => h`<option value="${z}" data-meta="${offset(z)}" ${z === value ? raw("selected") : ""}>${z}</option>`)}</select>`;
}

function row(label, hint, control) {
  return h`<div class="set-row">
    <div><div style="font-weight:500">${label}</div><div class="muted small">${hint}</div></div><div>${control}</div></div>`;
}

/** Ask the server whether it can listen there; if so, confirm with where the web UI will be. False: stop. */
async function confirmListen(listen, saved, showError) {
  const c = await api("/api/settings/listen-check", { method: "POST", body: listen });
  if (!c.ok) {
    showError(t("Listen address: {error}", { error: c.error }));
    return false;
  }
  const wild = listen.host === "0.0.0.0" || listen.host === "::";
  const url = wild ? `${location.protocol}//${location.hostname}:${listen.port}` : c.url;
  return !!(await modal({
    title: t("Change the listen address?"),
    body: h`<p style="margin:0 0 12px">${ht("After the next restart of the server, open the web UI at {url}. Until then it stays where it is.", { url: h`<span class="mono">${url}</span>` })}</p>
      ${c.loopback ? h`<div class="notice warn">${icon("triangle-alert")}<div>${ht("Only this machine will reach the web UI, MCP and clients then. To undo it, set listen in {file} on the server and restart it.", { file: h`<span class="mono">${saved.configFile ?? "config.json"}</span>` })}</div></div>` : ""}`,
    actions: [{ label: t("Save the new address"), kind: "primary", value: true }],
  }));
}
