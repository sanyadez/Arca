// Repository upkeep: a new address for the same storage, its passwords, and locks left by a process that died.
import { api, badFingerprint, copyText, exact, h, ht, icon, modal, raw, rel, t, tn, toast, toastError } from "./lib.js";
import { davResult, passphrase, protectionLine } from "./pages/repositories.js";

const short = (id) => (id ?? "").slice(0, 12);

/** Edit connection: S3 endpoint and keys, WebDAV address and login, SFTP host and port, or a folder. Saved only after a test proves it is the same repository. */
export async function editConnection(repo) {
  let c;
  try {
    c = await api(`/api/repos/${encodeURIComponent(repo.name)}/connection`);
  } catch (e) {
    return toastError(e);
  }
  let tested = null; // the body of the last test that found the same repository
  let initial = ""; // the form as it opened: closing with changes asks first
  let unsure = null; // {body, id}: the password opens it, but nothing tells whether it is the same repository
  let m;
  const body = () => {
    const v = (id) => m.querySelector(id)?.value.trim() ?? "";
    if (c.type === "s3") return { type: "s3", endpoint: v("#ec-endpoint"), region: v("#ec-region"), bucket: v("#ec-bucket"), prefix: v("#ec-prefix"), pathStyle: m.querySelector("#ec-path").checked, accessKeyId: v("#ec-key"), secretAccessKey: v("#ec-secret") };
    if (c.type === "webdav") {
      const keepCa = c.caSet && !m.querySelector("#ec-ca-drop")?.checked;
      return { type: "webdav", address: v("#ec-addr-dav"), username: v("#ec-user"), password: m.querySelector("#ec-pass").value, fingerprint: v("#ec-fp"), ca: v("#ec-ca"), keepCa };
    }
    if (c.type === "sftp") {
      const port = v("#ec-port");
      const path = v("#ec-sftp-path");
      return { url: `sftp://${v("#ec-user") ? `${encodeURIComponent(v("#ec-user"))}@` : ""}${v("#ec-host")}${port && port !== "22" ? `:${port}` : ""}${path.startsWith("/") ? "" : "/"}${path}` };
    }
    return { url: v("#ec-path") };
  };
  const fields =
    c.type === "s3"
      ? h`<div class="f-row wide-first"><div class="field"><label for="ec-endpoint">${t("Endpoint")}</label><input class="input big mono" id="ec-endpoint" value="${c.endpoint}" spellcheck="false" autocomplete="off" /></div>
          <div class="field"><label for="ec-region">${t("Region")}</label><input class="input big mono" id="ec-region" value="${c.region}" spellcheck="false" autocomplete="off" /></div></div>
        <div class="f-row"><div class="field"><label for="ec-bucket">${t("Bucket")}</label><input class="input big mono" id="ec-bucket" value="${c.bucket}" spellcheck="false" autocomplete="off" /></div>
          <div class="field"><label for="ec-prefix">${t("Prefix")}</label><input class="input big mono" id="ec-prefix" value="${c.prefix}" spellcheck="false" autocomplete="off" /></div></div>
        <div class="f-row"><div class="field"><label for="ec-key">${t("Access key ID")}</label><input class="input big mono" id="ec-key" value="${c.accessKeyId}" spellcheck="false" autocomplete="off" /></div>
          <div class="field"><label for="ec-secret">${t("Secret access key")}</label><input class="input big mono" id="ec-secret" type="password" autocomplete="new-password" spellcheck="false" placeholder="${c.secretSet ? t("saved for this host · leave empty to keep") : ""}" /></div></div>
        <div class="switch-row"><label class="tgl"><input type="checkbox" id="ec-path" ${c.pathStyle ? raw("checked") : ""} /><span></span></label><div><label for="ec-path"><b style="font-weight:500">${t("Path-style addressing")}</b></label>
          <div class="muted small">${t("endpoint/bucket instead of bucket.endpoint. Needed for MinIO and most self-hosted S3; off for AWS, Backblaze, R2 and Wasabi.")}</div></div></div>`
      : c.type === "webdav"
      ? h`<div class="field"><label for="ec-addr-dav">${t("Address")}</label><input class="input big mono" id="ec-addr-dav" value="${c.address}" spellcheck="false" autocomplete="off" /></div>
        <div class="notice warn hidden" id="ec-http">${icon("triangle-alert")}<div>${t("Plain http: the login is sent unencrypted and anyone on the network can read it. The backups themselves stay encrypted. Use https if the server has it.")}</div></div>
        <div class="f-row"><div class="field"><label for="ec-user">${t("Login")}</label><input class="input big mono" id="ec-user" value="${c.username}" spellcheck="false" autocomplete="off" /></div>
          <div class="field"><label for="ec-pass">${t("Password")}</label><input class="input big mono" id="ec-pass" type="password" autocomplete="new-password" spellcheck="false" placeholder="${c.passwordSet ? t("saved for this host · leave empty to keep") : ""}" /></div></div>
        <details class="dav-cert" ${c.fingerprint || c.caSet ? raw("open") : ""}><summary class="small">${t("Server's own certificate (self-signed or a private CA)")}</summary><div class="dav-cert-body">
          <div class="field"><label for="ec-fp">${t("SHA-256 fingerprint")}</label><input class="input big mono" id="ec-fp" value="${c.fingerprint}" placeholder="AB:CD:…" spellcheck="false" autocomplete="off" /></div>
          <div class="field"><label for="ec-ca">${t("or the CA certificate (PEM)")}</label><textarea class="input mono small" id="ec-ca" rows="3" placeholder="${c.caSet ? t("saved · leave empty to keep") : "-----BEGIN CERTIFICATE-----"}" spellcheck="false"></textarea></div>
          ${c.caSet ? h`<label class="check small"><input type="checkbox" id="ec-ca-drop" /> ${t("Forget the saved CA (the server now has a public certificate)")}</label>` : ""}
          <div class="muted small">${t("Pin one of them. Arca never turns certificate checks off.")}</div></div></details>`
      : c.type === "sftp"
        ? h`<div class="f-row ec-sftp"><div class="field"><label for="ec-user">${t("User")}</label><input class="input big mono" id="ec-user" value="${c.user}" spellcheck="false" autocomplete="off" /></div>
            <div class="field"><label for="ec-host">${t("Host")}</label><input class="input big mono" id="ec-host" value="${c.host}" spellcheck="false" autocomplete="off" /></div>
            <div class="field"><label for="ec-port">${t("Port")}</label><input class="input big mono" id="ec-port" inputmode="numeric" value="${c.port ?? 22}" autocomplete="off" /></div></div>
          <div class="field"><label for="ec-sftp-path">${t("Path")}</label><input class="input big mono" id="ec-sftp-path" value="${c.path}" spellcheck="false" autocomplete="off" /></div>`
        : h`<div class="field"><label for="ec-path">${t("Folder")}</label><input class="input big mono" id="ec-path" value="${c.path}" spellcheck="false" autocomplete="off" /></div>`;
  return modal({
    title: t("Edit connection · {name}", { name: repo.name }),
    body: h`<p class="muted" style="margin:-6px 0 0">${t("For when the storage moved or its keys changed. Snapshots, sources and schedules stay as they are: Arca saves the new address only after it finds this same repository there and the password opens it.")}</p>
      ${fields}
      <div class="muted small mono" id="ec-addr"></div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" class="btn secondary" id="ec-test">${icon("plug")}${t("Test connection")}</button><span class="muted small">${t("Reads the repository's id and opens it with its password; writes nothing")}</span></div>
      <div id="ec-res" aria-live="polite"></div>`,
    actions: [{ label: t("Save"), kind: "primary", icon: "check", onClick: save }],
    dirty: () => !!m && JSON.stringify(body()) !== initial,
    onMount: (el) => {
      m = el;
      initial = JSON.stringify(body());
      m.classList.add("tall");
      const go = m.querySelector(".m-foot .btn.primary");
      const sync = () => {
        const b = JSON.stringify(body());
        go.disabled = !(tested === b || (unsure?.body === b && m.querySelector("#ec-confirm")?.checked));
        m.querySelector("#ec-addr").textContent = c.type === "sftp" ? `${t("Address")}  ${body().url}` : "";
        if (c.type === "webdav") m.querySelector("#ec-http").classList.toggle("hidden", !/^(webdav\+)?http:\/\//i.test(body().address));
      };
      m.addEventListener("input", () => {
        const now = JSON.stringify(body());
        if (tested !== now && unsure?.body !== now) m.querySelector("#ec-res").innerHTML = "";
        sync();
      });
      m.querySelector("#ec-test").onclick = async (e) => {
        const btn = e.currentTarget;
        const b = body();
        const box = m.querySelector("#ec-res");
        m.querySelector("#ec-fp")?.classList.remove("error");
        if (badFingerprint(m.querySelector("#ec-fp"), m.querySelector(".dav-cert"), box)) return;
        btn.disabled = true;
        box.innerHTML = h`<div class="notice">${icon("loader-circle", "spin")}<div>${t("Testing the connection…")}</div></div>`.s;
        try {
          const r = await api(`/api/repos/${encodeURIComponent(repo.name)}/connection/test`, { method: "POST", body: b });
          tested = r.same ? JSON.stringify(b) : null;
          unsure = r.unconfirmed ? { body: JSON.stringify(b), id: r.id } : null;
          box.innerHTML = (r.unconfirmed
            ? h`<div class="notice warn">${icon("triangle-alert")}<div style="min-width:0"><b style="font-weight:500">${t("Cannot confirm it is the same repository")}</b>
                <div class="small">${t("The password opens repository {id}, but this server has no record of the id of {name} and the old address does not answer. Another repository made with the same password would look the same.", { id: short(r.id), name: repo.name })}</div>
                <div class="mono small muted" style="word-break:break-all">${r.url}</div>
                <label class="check" style="margin-top:8px"><input type="checkbox" id="ec-confirm" /> ${t("I know this is the storage of {name} (id {id})", { name: repo.name, id: short(r.id) })}</label></div></div>`
            : r.same
            ? h`<div class="notice ok">${icon("circle-check")}<div><b style="font-weight:500">${t("The same repository")}</b><div class="small">${t("id {id} · the password opens it", { id: short(r.id) })}</div><div class="mono small muted" style="word-break:break-all">${r.url}</div>${r.protection ? h`<div class="small" style="margin-top:4px">${protectionLine(r.protection)}</div>` : ""}</div></div>`
            : r.davError
            ? davResult(r, false)
            : h`<div class="notice danger">${icon("circle-x")}<div><b style="font-weight:500">${r.reachable ? t("Not this repository") : t("Cannot connect")}</b><div class="small" style="overflow-wrap:anywhere">${r.error}</div>${r.url ? h`<div class="mono small muted" style="word-break:break-all">${r.url}</div>` : ""}</div></div>`).s;
          // WebDAV: point at the field to fix, as Add repository does; a certificate opens its section
          if (r.davError) {
            const FIELD = { password: "#ec-pass", address: "#ec-addr-dav", certificate: "#ec-fp" };
            m.querySelector(FIELD[r.davError.field])?.classList.add("error");
            if (r.davError.field === "certificate") m.querySelector(".dav-cert").open = true;
            const pin = box.querySelector("[data-pin]");
            if (pin)
              pin.onclick = () => {
                m.querySelector("#ec-fp").value = pin.dataset.pin;
                m.querySelector("#ec-ca").value = "";
                m.querySelector("#ec-fp").classList.remove("error");
                m.querySelector("#ec-test").click();
              };
          }
        } catch (err) {
          tested = null;
          unsure = null;
          box.innerHTML = h`<div class="notice danger">${icon("circle-x")}<div style="overflow-wrap:anywhere">${err.message}</div></div>`.s;
        }
        btn.disabled = false;
        sync();
      };
      sync();
    },
  });

  async function save(_m, done, btn) {
    btn.disabled = true;
    try {
      const b = body();
      const r = await api(`/api/repos/${encodeURIComponent(repo.name)}/connection`, { method: "PUT", body: unsure?.body === JSON.stringify(b) ? { ...b, confirmId: unsure.id } : b });
      toast(r.kitChanged ? t("{name} now connects to {url}. Print the recovery sheet again: the address in it changed.", { name: repo.name, url: r.url }) : t("{name} now connects to {url}", { name: repo.name, url: r.url }), "ok");
      done(true);
    } catch (e) {
      btn.disabled = false;
      toastError(e);
    }
  }
}

/** Passwords: the key files of the repository. Add one (shown once), remove one (never the last or the server's own). */
export async function passwordsDialog(repo) {
  let keys = [];
  let m;
  let pass = passphrase();
  const load = async () => {
    try {
      keys = (await api(`/api/repos/${encodeURIComponent(repo.name)}/keys`)).keys;
    } catch (e) {
      toastError(e);
    }
    draw();
  };
  const name = (k) => k.label ?? t("Password {id}", { id: k.id.slice(0, 6) });
  const list = () =>
    h`<div class="pw-list">${keys.map((k) => {
      const why = k.current ? t("This server opens the repository with this password") : keys.length <= 1 ? t("The only password: add another one first") : "";
      return h`<div class="pw-row">${icon("key-round")}<div class="grow"><div><b style="font-weight:500">${name(k)}</b>${k.current ? h` <span class="tag">${t("this server")}</span>` : ""}</div>
        <div class="muted small">${ht("added {when}", { when: h`<time title="${exact(k.created)}">${rel(k.created)}</time>` })}${k.host ? ` · ${k.host}` : ""} · <span class="mono">${short(k.id)}</span></div></div>
        <button type="button" class="btn ghost icon" data-rm="${k.id}" aria-label="${t("Remove {name}", { name: name(k) })}" title="${why}" ${why ? raw("disabled") : ""}>${icon("trash-2")}</button></div>`;
    })}</div>`;
  const draw = () => {
    if (!m) return;
    m.querySelector("#pw-list").innerHTML = (keys.length ? list() : h`<div class="muted">${t("Loading…")}</div>`).s;
    m.querySelector("#pw-count").textContent = keys.length ? tn("{n} password opens {repo}", "{n} passwords open {repo}", keys.length, { repo: repo.name }) : "";
    m.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => remove(keys.find((k) => k.id === b.dataset.rm))));
  };
  const remove = async (k) => {
    const ok = await modal({
      title: t("Remove {name}?", { name: name(k) }),
      body: h`<p style="margin:0">${t("The password stops opening this storage of {repo}. The data and the other passwords are not touched.", { repo: repo.name })}</p>
        <div class="notice warn" style="margin-top:12px">${icon("triangle-alert")}<div>${t("It only changes this storage. An older copy of the repository, or of its keys folder, still opens with this password: the master key stays the same. If the password was stolen, back up to a new repository, which gets a new key.")}</div></div>`,
      actions: [{ label: t("Remove password"), kind: "danger", icon: "trash-2", value: true }],
    });
    if (!ok) return;
    try {
      keys = (await api(`/api/repos/${encodeURIComponent(repo.name)}/keys/${k.id}`, { method: "DELETE" })).keys;
      toast(t("{name} removed", { name: name(k) }), "ok");
    } catch (e) {
      toastError(e);
    }
    draw();
  };
  const add = async (btn) => {
    const label = m.querySelector("#pw-label").value.trim();
    if (!m.querySelector("#pw-saved").checked) return;
    btn.disabled = true;
    try {
      keys = (await api(`/api/repos/${encodeURIComponent(repo.name)}/keys`, { method: "POST", body: { password: pass, ...(label ? { label } : {}) } })).keys;
      toast(t("Password added to {repo}", { repo: repo.name }), "ok");
      pass = passphrase();
      m.querySelector("#pw-pass").textContent = pass;
      m.querySelector("#pw-label").value = "";
      m.querySelector("#pw-saved").checked = false;
    } catch (e) {
      toastError(e);
    }
    btn.disabled = !m.querySelector("#pw-saved").checked;
    draw();
  };
  const v = modal({
    title: t("Passwords · {name}", { name: repo.name }),
    body: h`<p class="muted" style="margin:-6px 0 0" id="pw-count"></p>
      <div id="pw-list"><div class="muted">${t("Loading…")}</div></div>
      <div class="pw-add"><b class="pw-h" style="font-weight:500">${t("Add a password")}</b>
        <div class="muted small">${t("Another way into the same repository, for example one kept offline or by someone else. The server does not keep it.")}</div>
        <div class="field"><label for="pw-label">${t("Name")} <span class="muted small" style="font-weight:400">${t("optional")}</span></label><input class="input big" id="pw-label" placeholder="offsite-key" autocomplete="off" maxlength="64" /></div>
        <div class="card" style="background:var(--surface-2);padding:12px 14px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;justify-content:space-between;align-items:center"><span class="muted small">${t("Generated passphrase")}</span>
            <span style="display:flex;gap:6px"><button type="button" class="btn ghost sm" id="pw-new">${icon("refresh-cw")}${t("New")}</button><button type="button" class="btn secondary sm" id="pw-copy">${icon("copy")}${t("Copy")}</button></span></div>
          <div class="mono" id="pw-pass" style="font-size:16px;word-break:break-all">${pass}</div></div>
        <label class="check"><input type="checkbox" id="pw-saved" /> ${t("I saved this password somewhere away from this server")}</label>
        <div><button type="button" class="btn secondary" id="pw-add" disabled>${icon("plus")}${t("Add password")}</button></div></div>`,
    actions: [],
    cancel: t("Close"),
    onMount: (el) => {
      m = el;
      m.classList.add("tall");
      m.querySelector("#pw-new").onclick = () => ((pass = passphrase()), (m.querySelector("#pw-pass").textContent = pass));
      m.querySelector("#pw-copy").onclick = () => copyText(pass);
      m.querySelector("#pw-saved").onchange = (e) => (m.querySelector("#pw-add").disabled = !e.target.checked);
      m.querySelector("#pw-add").onclick = (e) => add(e.currentTarget);
      void load();
    },
  });
  return v;
}

/** Unlock: the locks in the repository with who holds each and since when; removing one asks first. */
export async function unlockDialog(repo) {
  let locks = null;
  let m;
  const load = async () => {
    try {
      locks = (await api(`/api/repos/${encodeURIComponent(repo.name)}/locks`)).locks;
    } catch (e) {
      locks = [];
      toastError(e);
    }
    draw();
  };
  const who = (l) => (l.host ? t("{what} on {host}, pid {pid}", { what: l.what, host: l.host, pid: l.pid }) : l.what);
  const draw = () => {
    if (!m) return;
    const box = m.querySelector("#ul-list");
    if (locks === null) return void (box.innerHTML = h`<div class="muted">${t("Loading…")}</div>`.s);
    box.innerHTML = (locks.length
      ? h`<div class="pw-list">${locks.map((l) => h`<div class="pw-row">${icon(l.exclusive ? "lock" : "lock-open")}<div class="grow"><div><b style="font-weight:500">${who(l)}</b>
          ${l.exclusive ? h` <span class="tag">${t("exclusive")}</span>` : ""}${l.ours ? h` <span class="tag">${t("this server")}</span>` : ""}${l.stale ? h` <span class="badge warning"><span class="dot"></span>${t("stale")}</span>` : ""}</div>
          <div class="muted small">${l.time ? h`${ht("since {when}", { when: h`<time title="${exact(l.time)}">${rel(l.time)}</time>` })} · ${exact(l.time)}` : t("cannot be read")} · <span class="mono">${l.id.slice(0, 8)}</span></div></div>
          <button type="button" class="btn secondary sm" data-ul="${l.id}">${icon("lock-open")}${t("Remove")}</button></div>`)}</div>`
      : h`<div class="empty-ok">${icon("circle-check")}${t("No locks: nothing holds {repo} now.", { repo: repo.name })}</div>`).s;
    box.querySelectorAll("[data-ul]").forEach((b) => (b.onclick = () => remove(locks.find((l) => l.id === b.dataset.ul))));
  };
  const remove = async (l) => {
    const ok = await modal({
      title: t("Remove this lock?"),
      body: h`<div class="notice warn">${icon("triangle-alert")}<div>${t("Only when that process is no longer running. Removing the lock of a live prune lets a backup write while packs are being deleted, which can lose data.")}</div></div>
        <dl class="kv"><dt>${t("Held by")}</dt><dd>${who(l)}</dd><dt>${t("Since")}</dt><dd>${l.time ? exact(l.time) : "—"}</dd><dt>${t("Kind")}</dt><dd>${l.exclusive ? t("exclusive (prune)") : t("shared (backup, check, restore)")}</dd></dl>
        ${l.stale ? h`<p class="muted small" style="margin:0">${t("Its process has stopped: it is not running on this server, or the lock has not changed for over 30 minutes.")}</p>` : h`<p class="small" style="margin:0"><b>${t("Its process may still be running: check it on {host} first.", { host: l.host || "?" })}</b></p>`}`,
      actions: [{ label: t("Remove lock"), kind: "danger", icon: "lock-open", value: true }],
    });
    if (!ok) return;
    try {
      await api(`/api/repos/${encodeURIComponent(repo.name)}/locks/${l.id}`, { method: "DELETE" });
      toast(t("Lock of {what} removed", { what: l.what }), "ok");
    } catch (e) {
      toastError(e);
    }
    await load();
  };
  return modal({
    title: t("Locks · {name}", { name: repo.name }),
    body: h`<p class="muted" style="margin:-6px 0 0">${t("Backups, checks and restores share a lock; prune takes it alone. A lock is refreshed every 5 minutes and ignored after 30, so one left by a crash clears by itself; remove it here to go on sooner.")}</p>
      <div id="ul-list" aria-live="polite"><div class="muted">${t("Loading…")}</div></div>`,
    actions: [],
    cancel: t("Close"),
    onMount: (el) => {
      m = el;
      void load();
    },
  });
}
