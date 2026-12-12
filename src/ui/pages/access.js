// Access: tokens and their scopes, creating one (shown once), connecting an MCP agent, who can do what.
import { adminTag, api, can, copyText, h, ht, icon, locale, menu, modal, raw, rel, t, tn, toast, toastError, when, zone, expiryOptions } from "../lib.js";

const MATRIX = [
  [t("Look through sources and snapshots"), ["read"]],
  [t("Look through runs and their details"), ["read"]],
  [t("Start a backup"), ["backup"]],
  [t("Start a check"), ["backup"]],
  [t("Restore into a new folder"), ["restore"]],
  [t("Get restored files back over MCP"), ["restore"]],
  [t("Upload files into its inboxes"), ["inbox"]],
  [t("Prune a repository"), []],
  [t("Forget a snapshot"), []],
  [t("Change sources, repositories and tokens"), []],
];

const COLS = ["read", "backup", "restore", "inbox", "admin"];

export async function page(el, _params, { session }) {
  const isAdmin = can(session, "admin");
  const mcpUrl = `${location.origin}/mcp`;
  let inboxes = [];

  async function load() {
    let tokens = null;
    if (isAdmin) {
      tokens = await api("/api/tokens").catch((e) => {
        if (!e.status) throw e; // offline: the page waits under its title
        toastError(e);
        return [];
      });
      inboxes = ((await api("/api/sources").catch(() => [])) ?? []).filter((s) => s.path.startsWith("inbox://")).map((s) => s.name);
    }
    draw(tokens);
  }
  const scopeTags = (tk) =>
    tk.scopes.map((s) =>
      s === "admin" ? h`<span class="admin-tag" style="color:var(--text)">${icon("shield")}admin</span> ` : s === "inbox" ? h`<span class="tag info" title="${tk.inbox.join(", ")}">${icon("inbox")}inbox: ${tk.inbox.join(", ")}</span> ` : h`<span class="tag" style="color:var(--text)">${s}</span> `,
    );

  function draw(tokens) {
    const never = tokens ? tokens.filter((tk) => !tk.lastUsed).length : 0;
    el.innerHTML = h`
      <div class="page-head">
        <div><h1 class="top-h1">${t("Access")}</h1><div class="sub">${t("Tokens for the API, the web UI and MCP agents")}</div></div>
        <div class="actions"><button class="btn primary" id="new" ${isAdmin ? "" : "disabled"}>${icon("plus")}${t("New token")}</button>${isAdmin ? "" : adminTag()}</div>
      </div>
      <div class="card">
        <div class="card-head"><div>${t("Tokens")}${tokens ? h`<div class="muted small" style="font-weight:400">${never ? tn("{tokens}, {n} never used", "{tokens}, {n} never used", never, { tokens: tn("{n} Bearer token", "{n} Bearer tokens", tokens.length) }) : tn("{n} Bearer token", "{n} Bearer tokens", tokens.length)}</div>` : ""}</div></div>
        ${tokens
          ? h`<div class="show-phone tk-cards">${tokens.map((tk) => h`<div class="tk-card">
              <div class="tk-top"><b>${tk.name}</b>${tk.name === session.name ? h`<span class="muted small">${t("you")}</span>` : ""}<span class="grow"></span><button class="btn ghost icon" data-menu="${tk.name}" aria-label="${t("Actions for {name}", { name: tk.name })}">${icon("ellipsis")}</button></div>
              <div>${scopeTags(tk)}</div>
              <dl class="kv"><dt>${t("Used by")}</dt><dd class="mono small">${tk.usedBy.length ? tk.usedBy.join(" · ") : t("No client yet")}</dd>
                <dt>${t("Last used")}</dt><dd class="mono small">${tk.lastUsed ? when(tk.lastUsed) : t("Never")}</dd>
                <dt>${t("Expires")}</dt><dd class="mono small">${tk.expires ? (Date.parse(tk.expires) < Date.now() ? h`<span style="color:var(--danger)">${t("expired")}</span>` : rel(tk.expires)) : t("Never")}</dd></dl></div>`)}</div>
            <div class="table-wrap hide-phone"><table class="t"><thead><tr><th>${t("Name")}</th><th>${t("Scopes")}</th><th class="hide-phone">${t("Used by")}</th><th>${t("Last used")}</th><th class="hide-phone">${t("Created")}</th><th class="hide-phone">${t("Expires")}</th><th></th></tr></thead>
            <tbody>${tokens.map((tk) => h`<tr>
              <td class="name">${tk.name}${tk.name === session.name ? h` <span class="tag">${t("you")}</span>` : ""}</td>
              <td>${scopeTags(tk)}</td>
              <td class="hide-phone">${tk.usedBy.length ? tk.usedBy.join(" · ") : h`<span class="muted">—</span>`}</td>
              <td class="mono nowrap">${tk.lastUsed ? when(tk.lastUsed) : h`<span class="muted">${t("never")}</span>`}</td>
              <td class="mono nowrap hide-phone">${tk.created ? new Date(tk.created).toLocaleDateString(locale, { timeZone: zone, day: "numeric", month: "short", year: "numeric" }) : h`<span class="muted">—</span>`}</td>
              <td class="mono nowrap hide-phone">${tk.expires ? (Date.parse(tk.expires) < Date.now() ? h`<span style="color:var(--danger)">${t("expired")}</span>` : rel(tk.expires)) : t("Never")}</td>
              <td style="width:44px"><button class="btn ghost icon sm" data-menu="${tk.name}" aria-label="${t("Actions")}">${icon("ellipsis")}</button></td></tr>`)}</tbody></table></div>`
          : h`<div class="empty-ok">${icon("shield")}${ht("Only tokens with the admin scope can see and manage tokens. You are signed in as {name} ({scopes}).", { name: h`<b>${session.name}</b>`, scopes: session.scopes.join(", ") })}</div>`}
      </div>
      <div class="two-col" style="grid-template-columns:1fr 1fr;align-items:start">
        <div class="card pad" style="margin-top:24px">
          <h3>${t("Connect an AI agent (MCP)")}</h3>
          <p class="muted" style="margin:-6px 0 16px">${t("Agents connect over HTTP with a Bearer token. Give each agent only the scopes it needs.")}</p>
          <div class="field"><label>${t("Server URL")}</label><div class="code" style="padding-right:130px">${mcpUrl}<button class="btn secondary sm copy" data-copy="${mcpUrl}">${icon("copy")}${t("Copy")}</button></div></div>
          <div class="field hide-phone" style="margin-top:16px"><label>${t("Config for Claude Code")}</label><span class="hint">${t("Add to .mcp.json and set ARCA_TOKEN in your environment.")}</span>
            <div class="code" style="margin-top:6px">${mcpJson(mcpUrl)}<button class="btn secondary sm copy" data-copy="${mcpJson(mcpUrl)}">${icon("copy")}${t("Copy")}</button></div></div>
        </div>
        <div class="card hide-phone" style="margin-top:24px">
          <div class="card-head"><div>${t("Who can do what")}<div class="muted small" style="font-weight:400">${t("Actions allowed by each scope")}</div></div></div>
          <div class="table-wrap"><table class="t"><thead><tr><th>${t("Action")}</th>${COLS.map((s) => h`<th style="text-align:center">${s}</th>`)}</tr></thead>
            <tbody>${MATRIX.map(([label, scopes]) => h`<tr><td>${label}</td>${COLS.map((s) => h`<td style="text-align:center">${s === "admin" || scopes.includes(s) ? h`<span style="color:var(--accent)">${icon("check")}</span>` : h`<span class="muted">—</span>`}</td>`)}</tr>`)}</tbody></table></div>
          <div class="notice info" style="margin:16px 24px 20px">${icon("info")}<div>${t("Scopes add up, and admin includes all the others. A token with read and backup can start backups but cannot restore or prune.")} ${t("inbox allows only uploads into the inboxes chosen for the token: no reading, no deleting.")}</div></div>
        </div>
      </div>`.s;
    el.querySelector("#new").onclick = newToken;
    el.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    el.querySelectorAll("[data-menu]").forEach((b) => {
      const tk = tokens?.find((x) => x.name === b.dataset.menu);
      b.onclick = () =>
        menu(b, [
          ...(tk && !tk.scopes.includes("client") && !tk.scopes.includes("admin") && inboxes.length ? [{ label: t("Inboxes…"), icon: "inbox", onClick: () => editInboxes(tk) }] : []),
          { label: t("Revoke…"), icon: "x", danger: true, onClick: () => revoke(b.dataset.menu) },
        ]);
    });
  }

  const inboxChecks = (on = []) =>
    h`<div style="display:flex;gap:16px;flex-wrap:wrap">${inboxes.map((n) => h`<label class="check"><input type="checkbox" data-inbox="${n}" ${on.includes(n) ? raw("checked") : ""} /> <span class="mono">${n}</span></label>`)}</div>`;

  async function editInboxes(tk) {
    let mEl;
    const ok = await modal({
      title: t("Inboxes of {name}", { name: tk.name }),
      body: h`<p class="muted" style="margin:0">${t("The token can upload into the checked inboxes, and nothing more there. Uncheck all to take the inbox scope away.")}</p>${inboxChecks(tk.inbox)}`,
      actions: [{ label: t("Save"), kind: "primary", value: true }],
      onMount: (m) => (mEl = m),
    });
    if (!ok) return;
    try {
      await api(`/api/tokens/${encodeURIComponent(tk.name)}/inbox`, { method: "PUT", body: { inbox: [...mEl.querySelectorAll("[data-inbox]:checked")].map((c) => c.dataset.inbox) } });
      toast(t("Saved {name}", { name: tk.name }), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  async function revoke(name) {
    const self = name === session.name;
    let mEl;
    const ok = await modal({
      title: t("Revoke {name}?", { name }),
      body: h`<p style="margin:0">${t("Everything using this token stops working at once: scripts, agents and web sessions signed in with it.")}${self ? h` <b>${t("That includes this session.")}</b>` : ""}</p>
        <div class="field"><label for="confirm-name">${ht("Type {name} to confirm", { name: h`<b class="mono">${name}</b>` })}</label><input class="input mono" id="confirm-name" autocomplete="off" /></div>`,
      actions: [{ label: t("Revoke token"), kind: "danger", value: true }],
      onMount: (m) => {
        mEl = m;
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-name").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== name));
      },
    });
    if (!ok) return;
    try {
      await api(`/api/tokens/${encodeURIComponent(name)}`, { method: "DELETE" });
      toast(t("Token {name} revoked", { name }), "ok");
      load();
    } catch (e) {
      toastError(e);
    }
  }

  /** What a token with these scopes may do, in one sentence. */
  function rightsText(on, inboxes) {
    const name = on.join(" + ");
    if (on.includes("admin")) return t("admin: everything, including prune, forget, settings and tokens.");
    const can = [on.includes("read") && t("look through sources, snapshots and runs"), on.includes("backup") && t("start backups and checks"), on.includes("restore") && t("restore into a new folder")].filter(Boolean);
    const cannot = [!on.includes("backup") && t("back up"), !on.includes("restore") && t("restore"), t("prune or forget")].filter(Boolean);
    if (!can.length) return inboxes ? t("Only uploads into the checked inboxes.") : t("Choose at least one scope.");
    return t("{scopes}: the agent can {can}, but cannot {cannot}.", { scopes: name, can: can.join(", "), cannot: cannot.join(", ") });
  }

  async function newToken() {
    let mEl;
    const v = await modal({
      title: t("New token"),
      body: h`<p class="muted" style="margin:-6px 0 0">${t("For the API, the web UI or an MCP agent. You see the token once.")}</p><div class="name-exp"><div class="field"><label for="t-name">${t("Name")}</label><input class="input big" id="t-name" placeholder="claude-code" autocomplete="off" /><span class="hint">${t("Who or what uses it: lowercase letters, digits, - and _.")}</span></div>
        <div class="field"><label for="t-exp">${t("Expires")}</label><select class="input" id="t-exp">${expiryOptions(0)}</select></div></div>
        <div class="field"><label>${t("Scopes")}</label><div style="display:flex;gap:16px;flex-wrap:wrap">${["read", "backup", "restore", "admin"].map((s) => h`<label class="check"><input type="checkbox" data-scope="${s}" ${s === "read" ? raw("checked") : ""} /> ${s}</label>`)}</div></div>
        <div class="notice info" id="t-rights" aria-live="polite"></div>
        ${inboxes.length ? h`<div class="field"><label>${t("Can upload into")} <span class="muted">${t("(inbox scope, optional)")}</span></label>${inboxChecks()}</div>` : ""}`,
      actions: [{ label: t("Create token"), kind: "primary", icon: "plus", value: "go" }],
      onMount: (m) => {
        mEl = m;
        const go = m.querySelector(".m-foot .btn.primary");
        const sync = () => {
          go.disabled = !m.querySelector("#t-name").value.trim() || !m.querySelector("[data-scope]:checked,[data-inbox]:checked");
          const on = [...m.querySelectorAll("[data-scope]:checked")].map((c) => c.dataset.scope);
          m.querySelector("#t-rights").innerHTML = h`${icon("info")}<div>${rightsText(on, m.querySelectorAll("[data-inbox]:checked").length)}</div>`.s;
        };
        m.addEventListener("input", sync);
        m.addEventListener("change", sync);
        sync();
        m.querySelector("#t-name").focus();
      },
    });
    if (v !== "go") return;
    let tk;
    try {
      tk = await api("/api/tokens", {
        method: "POST",
        body: (() => {
          const inbox = [...mEl.querySelectorAll("[data-inbox]:checked")].map((c) => c.dataset.inbox);
          const scopes = [...mEl.querySelectorAll("[data-scope]:checked")].map((c) => c.dataset.scope);
          return { name: mEl.querySelector("#t-name").value.trim(), scopes: inbox.length ? [...scopes, "inbox"] : scopes, inbox, expiresDays: Number(mEl.querySelector("#t-exp").value) };
        })(),
      });
    } catch (e) {
      return toastError(e);
    }
    const cmd = `claude mcp add --transport http arca ${mcpUrl} --header "Authorization: Bearer ${tk.token}"`;
    await modal({
      title: h`<span style="display:flex;gap:10px;align-items:center"><span class="avatar" style="background:var(--ok-soft);color:var(--ok)">${icon("check")}</span>${t("Token created — copy it now")}</span>`,
      body: h`<div class="field"><label>${t("Token")}</label><div class="code" style="white-space:normal;word-break:break-all;padding-right:130px;font-size:var(--text-sm)">${tk.token}<button class="btn primary sm copy" data-copy="${tk.token}">${icon("copy")}${t("Copy")}</button></div></div>
        <div class="notice warn">${icon("triangle-alert")}<div>${t("You won't see it again. Arca stores only its hash.")}</div></div>
        <dl class="kv" style="grid-template-columns:repeat(3,1fr);border-top:1px solid var(--border);border-bottom:1px solid var(--border);padding:12px 0">
          <div><dt>${t("Name")}</dt><dd style="text-align:left">${tk.name}</dd></div><div><dt>${t("Scopes")}</dt><dd style="text-align:left">${tk.scopes.join(" · ")}</dd></div><div><dt>${t("Expires")}</dt><dd class="mono" style="text-align:left">${tk.expires ? rel(tk.expires) : t("never")}</dd></div></dl>
        <div class="field"><label>${t("Add to Claude Code")}</label><span class="hint">${t("This command includes the full token, so keep it private.")}</span>
          <div class="code" style="margin-top:6px;padding-right:130px">${cmd}<button class="btn secondary sm copy" data-copy="${cmd}">${icon("copy")}${t("Copy")}</button></div></div>`,
      actions: [{ label: t("Done"), kind: "secondary", value: true }],
      onMount: (m) => {
        m.querySelector(".m-foot [data-v='__cancel']").remove();
        m.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
      },
    });
    load();
  }

  await load();
}

function mcpJson(url) {
  return JSON.stringify({ mcpServers: { arca: { type: "http", url, headers: { Authorization: "Bearer ${ARCA_TOKEN}" } } } }, null, 2);
}
