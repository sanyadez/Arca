// New / edit source: a five-step wizard (Where → What → When → Keep → Review); an inbox for agents skips What and When.
// A database / command source dumps one command's output; any source but an inbox can run Before and After commands.
import { adminTag, api, ApiError, apiStream, badge, bytes, can, clientBadge, copyText, cronText, duration, esc, h, historyPush, historyReplace, ht, icon, leaveGuard, locale, modal, num, onApi, raw, rel, repoKind, stamp, t, tn, toast, toastError, zone, zoneTag } from "../lib.js";

const STEPS = [t("Where"), t("What"), t("When"), t("Keep"), t("Review")];
const SUBTITLE = [t("Where the folder lives"), t("What to back up"), t("When to back up"), t("What to keep"), t("Check and create")];
const PRESETS = {
  caches: { label: t("Caches"), icon: "database", patterns: [".cache/", "cache/"] },
  logs: { label: t("Logs"), icon: "file", patterns: ["*.log", "logs/"] },
  node: { label: t("Node modules"), icon: "folder", patterns: ["node_modules/"] },
  temp: { label: t("Temp files"), icon: "clock", patterns: ["*.tmp", "tmp/"] },
};
const RETENTION_PRESETS = {
  default: { last: 5, hourly: 24, daily: 7, weekly: 4, monthly: 12, yearly: 2 },
  everything: {},
  minimal: { last: 3, daily: 7 },
  inbox: { withinDays: 90, last: 20 },
};
const MIB = 1024 * 1024;
const DUMPS = {
  postgres: { label: "PostgreSQL", sub: t("One database or all of them"), icon: "database", image: /postgres|postgis|timescale/i, pw: "PGPASSWORD" },
  mysql: { label: "MySQL / MariaDB", sub: t("Without locking the tables"), icon: "database", image: /mysql|mariadb|percona/i, pw: "MYSQL_PWD" },
  sqlite: { label: "SQLite", sub: t("One file, opened read-only"), icon: "file", image: null, pw: "" },
  custom: { label: t("Custom command"), sub: t("Anything that prints to stdout"), icon: "terminal", image: null, pw: "" },
};
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
/** The server's rule for a source name. */
const SOURCE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** The closing line a complete dump ends with. */
const CLOSING = { pg_dump: "-- PostgreSQL database dump complete", pg_dumpall: "-- PostgreSQL database cluster dump complete", mysql: "-- Dump completed", sqlite: "COMMIT;" };
const shw = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const RET_KEYS = [
  ["last", t("Keep last"), t("The most recent snapshots, of any age")],
  ["hourly", t("Hourly"), t("Newest per hour")],
  ["daily", t("Daily"), t("Newest per day")],
  ["weekly", t("Weekly"), t("Newest per week")],
  ["monthly", t("Monthly"), t("Newest per month")],
  ["yearly", t("Yearly"), t("Newest per year")],
];
/** An inbox keeps uploads by age: "the last 90 days, and always the last 20". */
const INBOX_RET_KEYS = [
  ["withinDays", t("Days"), t("Every upload of the last N days")],
  ["last", t("Keep last"), t("The most recent uploads, of any age")],
  ["daily", t("Daily"), t("Newest per day")],
  ["weekly", t("Weekly"), t("Newest per week")],
  ["monthly", t("Monthly"), t("Newest per month")],
];
const DAYS = [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")];
/** Short retention rules for the review step: "5 last, 24 hourly". */
const RET_SHORT = {
  last: (n) => t("{n} last", { n }),
  hourly: (n) => t("{n} hourly", { n }),
  daily: (n) => t("{n} daily", { n }),
  weekly: (n) => t("{n} weekly", { n }),
  monthly: (n) => t("{n} monthly", { n }),
  yearly: (n) => t("{n} yearly", { n }),
  withinDays: (n) => t("all of the last {n} days", { n }),
};

/** Why a cron expression is refused, in the reader's language (the server sends reason, field and value). */
function cronProblem(r) {
  const field = { minute: t("Minute"), hour: t("Hour"), day: t("Day of month"), month: t("Month"), weekday: t("Day of week") }[r.field] ?? "";
  if (r.reason === "fields") return t("A cron expression has 5 fields: minute, hour, day of month, month, day of week");
  if (r.reason === "value" && r.min !== null && r.max !== null) return t("{field}: {value} is not a number from {min} to {max}", { field, value: r.value, min: r.min, max: r.max });
  if (r.reason === "step") return t("{field}: the step {value} must be a whole number above 0", { field, value: r.value });
  if (r.reason === "range") return t("{field}: the range {value} goes backwards", { field, value: r.value });
  return r.error;
}

export async function page(el, params, { session, navigate }) {
  const editing = params.name ? decodeURIComponent(params.name) : null;
  if (!can(session, "admin")) {
    el.innerHTML = h`<div class="page-head"><div><h1>${editing ? t("Edit source") : t("New source")}</h1></div></div>
      <div class="card pad"><div class="notice info">${icon("shield")}<div>${ht("Adding and changing sources needs a token with the admin scope. You are signed in as {name}.", { name: h`<b>${session.name}</b>` })} ${adminTag()}</div></div></div>`.s;
    return;
  }
  const overview = await api("/api/overview");
  const repos = overview.repos.map((r) => r.name);
  /** Repository options: the storage type as meta, and "Add a repository…" at the end for an admin. */
  const repoOptions = () =>
    h`${overview.repos.map((r) => h`<option value="${r.name}" data-icon="database" data-meta="${repoKind(r.url)}" ${r.name === st.repo ? raw("selected") : ""}>${r.name}</option>`)}${
      can(session, "admin") ? h`<option value="" data-action="#/repositories?new=1">${t("Add a repository…")}</option>` : ""}`;
  const clients = await api("/api/clients");
  const preset = new URLSearchParams(location.hash.split("?")[1] ?? "").get("client");
  const st = {
    step: 0,
    type: "local",
    name: "",
    nameTouched: false,
    path: "",
    host: "",
    user: "arca-src",
    port: "22",
    rpath: "",
    forced: true,
    client: clients.some((c) => c.name === preset) ? preset : clients[0]?.name ?? "",
    cpath: "",
    repo: repos[0] ?? "",
    exclude: [],
    skipCaches: true,
    oneFilesystem: false,
    schedMode: "daily",
    time: "03:30",
    day: "0",
    cron: "30 3 * * *",
    retPreset: "default",
    retention: { ...RETENTION_PRESETS.default },
    preview: null,
    previewFor: "",
    testing: false,
    maxMiB: "512",
    maxFiles: "10000",
    types: "",
    description: "",
    // database / command
    runOn: "local",
    cmd: { preset: "postgres", mode: "docker", container: "", db: "", user: "", file: "", command: "", from: null, fromText: "", fileName: "", fileNameTouched: false, timeoutVal: "1", timeoutUnit: "h", minVal: "1", minUnit: "KiB" },
    dbTyped: false,
    contTyped: false,
    password: "",
    showPw: false,
    passwordSet: false,
    clearPassword: false,
    cont: null,
    contFor: "",
    defaultsFor: "",
    conn: null,
    connFor: "",
    connecting: false,
    line: null,
    lineFor: "",
    showLine: false,
    allowed: null,
    allowedFor: "",
    test: null,
    testFor: "",
    testAt: 0,
    testRunning: false,
    skipFor: "", // the test key the user chose to go on without a passing test for
    hooks: { before: { command: "", timeoutVal: "1", timeoutUnit: "min", onFail: "stop" }, after: { command: "", timeoutVal: "1", timeoutUnit: "min", when: "always" } },
    hooksOpen: false,
    hookCheck: null,
    hookCheckFor: "",
  };
  let key = null;
  let testAbort = null;

  if (editing) {
    const d = await api(`/api/sources/${encodeURIComponent(editing)}`);
    Object.assign(st, { name: d.name, nameTouched: true, repo: d.repo, exclude: [...d.exclude], skipCaches: d.skipCaches, oneFilesystem: d.oneFilesystem, retention: d.retention ?? {}, retPreset: d.retention ? "custom" : "everything", step: 4 });
    const m = /^ssh:\/\/(?:([^@/]+)@)?([^/:]+)(?::(\d+))?(\/.*)$/.exec(d.path);
    const c = /^client:\/\/([^/]+)(\/.*)$/.exec(d.path);
    if (d.hooks) {
      for (const k of ["before", "after"]) {
        const x = d.hooks[k];
        if (!x) continue;
        const sec = x.timeoutSec ?? 600;
        Object.assign(st.hooks[k], { command: x.command, ...(sec % 60 === 0 ? { timeoutVal: String(sec / 60), timeoutUnit: "min" } : { timeoutVal: String(sec), timeoutUnit: "s" }) });
        if (k === "before") st.hooks.before.onFail = x.onFail ?? "stop";
        else st.hooks.after.when = x.when ?? "always";
      }
      st.hooksOpen = true;
    }
    if (d.command) {
      const x = d.command;
      const sm = /^ssh:\/\/(?:([^@/]+)@)?([^/:]+)(?::(\d+))?\/?$/.exec(d.path);
      const cm = /^client:\/\/([^/]+)\/?$/.exec(d.path);
      Object.assign(st, { type: "command", runOn: sm ? "ssh" : cm ? "client" : "local", passwordSet: !!x.passwordSet, skipFor: "saved" });
      if (sm) Object.assign(st, { user: sm[1] ?? "", host: sm[2], port: sm[3] ?? "22", forced: true });
      if (cm) st.client = cm[1];
      const tsec = x.timeoutSec ?? 3600;
      const mb = x.minBytes ?? 1024;
      Object.assign(st.cmd, {
        preset: x.preset,
        mode: x.container === "@host" ? "host" : "docker",
        container: x.container && x.container !== "@host" ? x.container : "",
        db: x.db ?? "",
        user: x.user ?? "",
        file: x.file ?? "",
        command: x.command ?? "",
        fileName: x.fileName ?? "",
        fileNameTouched: !!x.fileName,
        ...(tsec % 3600 === 0 ? { timeoutVal: String(tsec / 3600), timeoutUnit: "h" } : { timeoutVal: String(Math.max(1, Math.round(tsec / 60))), timeoutUnit: "min" }),
        ...(mb % MIB === 0 && mb ? { minVal: String(mb / MIB), minUnit: "MiB" } : { minVal: String(Math.round(mb / 1024)), minUnit: "KiB" }),
      });
      st.contTyped = !!st.cmd.container;
      st.dbTyped = !!st.cmd.db && st.cmd.db !== "all";
    } else if (d.path.startsWith("inbox://"))
      Object.assign(st, {
        type: "inbox",
        step: 4,
        retPreset: d.retention ? "custom" : "everything",
        maxMiB: String(Math.round(((d.inbox?.maxBytes ?? 512 * MIB) / MIB) * 100) / 100),
        maxFiles: String(d.inbox?.maxFiles ?? 10000),
        types: (d.inbox?.allowedExt ?? []).map((x) => `.${x}`).join(" "),
        description: d.description ?? "",
      });
    else if (m) Object.assign(st, { type: "ssh", user: m[1] ?? "", host: m[2], port: m[3] ?? "22", rpath: m[4], forced: !!d.ssh?.forced });
    else if (c) Object.assign(st, { type: "client", client: c[1], cpath: c[2] });
    else st.path = d.path;
    setSchedule(d.schedule);
  } else if (preset && st.client === preset) st.type = "client";
  if (!repos.length) {
    el.innerHTML = h`<div class="crumbs"><a href="#/sources">${t("Sources")}</a>${icon("chevron-right")}<span class="cur">${t("New source")}</span></div>
      <div class="page-head"><div><h1>${t("New source")}</h1></div></div>
      <div class="card pad"><div class="notice info">${icon("info")}<div>${ht("A source needs a repository to back up into. {a}Create a repository{aEnd} first.", { a: raw('<a href="#/repositories?new=1">'), aEnd: raw("</a>") })}</div></div></div>`.s;
    return;
  }

  function setSchedule(expr) {
    st.cron = expr ?? "";
    const [mi, ho, dom, mon, dow] = (expr ?? "").split(/\s+/);
    if (!expr) st.schedMode = "manual";
    else if (expr === "0 * * * *") st.schedMode = "hourly";
    else if (expr === "0 */6 * * *") st.schedMode = "6h";
    else if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === "*" && mon === "*" && dow === "*") Object.assign(st, { schedMode: "daily", time: `${ho.padStart(2, "0")}:${mi.padStart(2, "0")}` });
    else if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === "*" && mon === "*" && /^[0-6]$/.test(dow)) Object.assign(st, { schedMode: "weekly", time: `${ho.padStart(2, "0")}:${mi.padStart(2, "0")}`, day: dow });
    else st.schedMode = "custom";
  }

  function schedule() {
    const [hh, mm] = st.time.split(":").map(Number);
    switch (st.schedMode) {
      case "manual": return "";
      case "hourly": return "0 * * * *";
      case "6h": return "0 */6 * * *";
      case "daily": return `${mm} ${hh} * * *`;
      case "weekly": return `${mm} ${hh} * * ${st.day}`;
      default: return st.cron.trim();
    }
  }

  const isInbox = () => st.type === "inbox";
  /** Steps of this kind of source, as indexes into STEPS. */
  const flow = () => (isInbox() ? [0, 3, 4] : [0, 1, 2, 3, 4]);
  const pos = () => flow().indexOf(st.step);
  const last = () => flow().at(-1);
  const allowedExt = () => [...new Set(st.types.split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/^\./, "")).filter(Boolean))];

  const isCmd = () => st.type === "command";
  const sshHost = () => `${st.user ? `${st.user}@` : ""}${st.host.trim()}${st.port && st.port !== "22" ? `:${st.port}` : ""}`;
  const sourcePath = () =>
    st.type === "command" ? (st.runOn === "local" ? "command://local" : st.runOn === "ssh" ? `ssh://${sshHost()}` : `client://${st.client}/`)
    : st.type === "inbox" ? `inbox://${st.name}`
    : st.type === "local" ? st.path.trim()
    : st.type === "client" ? `client://${st.client}${st.cpath.trim()}`
    : `ssh://${st.user ? `${st.user}@` : ""}${st.host.trim()}${st.port && st.port !== "22" ? `:${st.port}` : ""}${st.rpath.trim()}`;
  const rootPath = () => (st.type === "local" ? st.path.trim() : st.type === "client" ? st.cpath.trim() : st.rpath.trim());
  const where = () => (isCmd() ? (st.runOn === "local" || (st.runOn === "ssh" ? !!st.host.trim() : !!st.client)) : isInbox() ? /^[a-z0-9][a-z0-9_-]{0,62}$/.test(st.name) && Number(st.maxMiB) > 0 && Number.isInteger(Number(st.maxFiles)) && Number(st.maxFiles) > 0 : st.type === "local" ? st.path.trim() : st.type === "client" ? st.client && st.cpath.trim().startsWith("/") : st.host.trim() && st.rpath.trim().startsWith("/"));
  const overSsh = () => st.type === "ssh" || (isCmd() && st.runOn === "ssh");
  const sshBody = () => (overSsh() ? { forced: isCmd() || st.forced, identity: editing ? undefined : key?.identity, sshOptions: ["StrictHostKeyChecking=accept-new"] } : undefined);
  /** Where commands of this source run, for the screen: "this server", the host, the client. */
  const placeName = () => (isCmd() ? (st.runOn === "local" ? overview.server.host : st.runOn === "ssh" ? st.host.trim() || "…" : st.client) : st.type === "ssh" ? st.host.trim() || "…" : st.type === "client" ? st.client : overview.server.host);
  const hookWhere = () => (isCmd() ? st.runOn : st.type === "ssh" ? (st.forced ? "ssh" : "raw") : st.type);

  // ── the command of a database / command source ──

  const timeoutSec = () => Math.round(Number(st.cmd.timeoutVal) * (st.cmd.timeoutUnit === "h" ? 3600 : st.cmd.timeoutUnit === "min" ? 60 : 1));
  const minBytes = () => Math.round(Number(st.cmd.minVal) * (st.cmd.minUnit === "MiB" ? MIB : 1024));
  const container = () => (st.cmd.mode === "host" ? "@host" : st.cmd.container.trim());
  const mysqlTool = () => (st.cont?.containers?.find((c) => c.name === st.cmd.container)?.image ?? "").match(/mysql/i) && !/mariadb/i.test(st.cont?.containers?.find((c) => c.name === st.cmd.container)?.image ?? "") ? "mysqldump" : "mariadb-dump";
  /** The command as the server stores it. */
  function spec() {
    const c = st.cmd;
    const base = { fileName: fileName(), timeoutSec: timeoutSec(), minBytes: minBytes() };
    if (c.preset === "postgres" || c.preset === "mysql") return { preset: c.preset, container: container(), db: c.db.trim(), user: c.user.trim(), ...base };
    if (c.preset === "sqlite") return { preset: "sqlite", file: c.file.trim(), ...base };
    return { preset: "custom", command: c.command.trim(), ...base };
  }
  function fileName() {
    if (st.cmd.fileNameTouched && st.cmd.fileName.trim()) return st.cmd.fileName.trim();
    const base = st.cmd.preset === "postgres" || st.cmd.preset === "mysql" ? (st.cmd.db && st.cmd.db !== "all" ? st.cmd.db.trim() : st.name || "dump") : st.name || "dump";
    return `${base}${st.cmd.preset === "custom" ? ".out" : ".sql"}`;
  }
  /** Why the fields cannot make a command yet, or "". */
  function specError() {
    const c = st.cmd;
    if (c.preset === "postgres" || c.preset === "mysql") {
      if (c.mode === "docker" && !CONTAINER_RE.test(c.container.trim())) return c.container.trim() ? t("Invalid container name") : t("Choose a container");
      if (c.db !== "all" && !NAME_RE.test(c.db.trim())) return c.db.trim() ? t("Use letters, digits, _ . and -. For other names use Edit command.") : t("Set Database");
      if (!NAME_RE.test(c.user.trim())) return c.user.trim() ? t("Use letters, digits, _ . and -. For other names use Edit command.") : t("Set User");
    } else if (c.preset === "sqlite") {
      if (!c.file.trim().startsWith("/") || /(^|\/)\.\.?(\/|$)/.test(c.file.trim())) return t("The full path of the database file, from /");
    } else if (!c.command.trim()) return t("Type the command");
    else if (/[\r\n]/.test(c.command)) return t("The command must be one line");
    if (!(timeoutSec() > 0) || !Number.isFinite(minBytes()) || minBytes() < 0) return t("Check the limits");
    if (!fileName() || fileName().includes("/")) return t("Invalid file name");
    return "";
  }
  /** The command line, for the screen (the server builds the same one). */
  function commandLine() {
    const c = st.cmd;
    if (c.preset === "custom") return c.command.trim();
    const PH = "\u0000";
    const v = (x, ph) => (x.trim() ? x.trim() : PH + ph);
    const join = (a) => a.map((x) => (x.startsWith(PH) ? x.slice(1) : shw(x))).join(" ");
    const pw = !!(st.password || (st.passwordSet && !st.clearPassword));
    const docker = c.mode === "docker" ? ["docker", "exec", ...(pw ? ["-e", DUMPS[c.preset].pw] : []), v(c.container, "<container>")] : [];
    if (c.preset === "postgres") return join([...docker, ...(c.db === "all" ? ["pg_dumpall", "-U", v(c.user, "<user>")] : ["pg_dump", "-U", v(c.user, "<user>"), "-d", v(c.db, "<database>"), "--no-owner"])]);
    if (c.preset === "mysql") return join([...docker, mysqlTool(), "--single-transaction", "--quick", "--routines", "--skip-dump-date", "-u", v(c.user, "<user>"), ...(c.db === "all" ? ["--all-databases"] : [v(c.db, "<database>")])]);
    return join(["sqlite3", "-readonly", v(c.file, "<file>"), ".dump"]);
  }
  /** Field errors show once something is typed. */
  const showErr = () => !!(st.cmd.container || st.cmd.db || st.cmd.user || st.cmd.file || st.cmd.command.trim());
  const closingLine = () => (st.cmd.preset === "postgres" ? (st.cmd.db === "all" ? CLOSING.pg_dumpall : CLOSING.pg_dump) : CLOSING[st.cmd.preset] ?? "");
  /** What arca-src or the client must allow: a dump pattern or the exact command. */
  const dumpTargetText = () => (st.cmd.preset === "sqlite" ? `sqlite:${st.cmd.file.trim()}` : st.cmd.preset === "custom" ? st.cmd.command.trim() : `${st.cmd.preset}:${container()}`);
  const hookList = () => ["before", "after"].map((k) => st.hooks[k].command.trim()).filter(Boolean);
  const hookBody = () => {
    const out = {};
    for (const k of ["before", "after"]) {
      const x = st.hooks[k];
      if (!x.command.trim()) continue;
      const sec = Math.round(Number(x.timeoutVal) * (x.timeoutUnit === "min" ? 60 : 1));
      out[k] = { command: x.command.trim(), timeoutSec: sec > 0 ? sec : undefined, ...(k === "before" ? { onFail: x.onFail } : { when: x.when }) };
    }
    return Object.keys(out).length ? out : undefined;
  };
  /** A test result counts only for the command, place, password and limits it ran with. */
  const testKey = () => JSON.stringify([sourcePath(), spec(), st.password, st.clearPassword]);
  const testOk = () => st.test && st.testFor === testKey() && st.test.ok && !st.test.result?.error;
  const testFailed = () => st.test && st.testFor === testKey() && !testOk();
  /** What arca-src or the client must allow: a new Database, User or limits do not change it. */
  const lineKey = () => JSON.stringify([sourcePath(), isCmd() ? dumpTargetText() : null, hookList()]);
  /** The saved command needs no test until something in it changes; any change or failed test asks again. */
  const skipped = () => st.skipFor === testKey();
  const unchangedEdit = () => editing && st.editKey === testKey();
  /** The client answered that its config does not allow this dump or command: testing it cannot work. */
  const clientDenied = () => isCmd() && st.runOn === "client" && st.allowedFor === lineKey() && !!st.allowed?.ok && st.allowed.results.some((r) => !r.allowed);
  /** Hooks over SSH run through arca-src: an old one would fail every run. */
  const hooksOld = () => !isCmd() && hookList().length > 0 && hookWhere() === "ssh" && st.preview?.arcaSrc?.state === "old" && st.previewFor === sourcePath();

  function autoName() {
    if (st.nameTouched || isInbox()) return;
    if (isCmd()) {
      const c = st.cmd;
      const base = c.preset === "sqlite" ? (c.file.trim().split("/").pop() ?? "").replace(/\.(db|sqlite3?)$/i, "") : c.preset === "custom" ? "" : c.mode === "docker" && c.container.trim() ? c.container.trim() : c.db !== "all" ? c.db.trim() : "";
      st.name = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
      return;
    }
    const seg = rootPath().replace(/\/+$/, "").split("/").pop() ?? "";
    // On a client the machine is part of the name: two machines often have the same folders.
    const base = st.type === "client" && rootPath() ? `${st.client}-${seg}` : seg;
    st.name = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
  }

  // ── rendering ──

  /** Excludes: the patterns, the field to add one and the presets (drawn again on its own when a typed pattern is added). */
  function excludesCard() {
    return h`<div class="card pad stack" id="excl-card">
        <div style="display:flex;justify-content:space-between"><h3 style="margin:0">${t("Excludes")}</h3><span class="mono small muted">${tn("{n} pattern", "{n} patterns", st.exclude.length)}</span></div>
        <div class="chips-row">${st.exclude.map((x) => h`<span class="tag">${x}<button type="button" class="x" data-unex="${x}" aria-label="${t("Remove {pattern}", { pattern: x })}">${icon("x")}</button></span>`)}</div>
        <div style="display:flex;gap:8px"><input class="input mono" id="f-pattern" placeholder="${t("cache/ or *.tmp")}" value="${st.patternDraft ?? ""}" /><button class="btn secondary" id="add-pattern">${icon("plus")}${t("Add pattern")}</button></div>
        <p class="muted small" style="margin:0">${ht("Patterns are relative to the source folder. {dir} matches folders anywhere, {path} only that one, {star} matches any name.", { dir: h`<span class="mono">name/</span>`, path: h`<span class="mono">/path/</span>`, star: h`<span class="mono">*</span>` })}</p>
        <div style="border-top:1px solid var(--border);padding-top:14px"><b>${t("Presets")}</b><div class="muted small">${t("Add the usual patterns for common clutter.")}</div>
          <div class="grid" style="grid-template-columns:1fr 1fr;gap:8px;margin-top:10px">${Object.entries(PRESETS).map(([k, v]) => {
            const on = v.patterns.every((x) => st.exclude.includes(x));
            return h`<button type="button" class="btn secondary preset ${on ? "on" : ""}" data-preset="${k}">${icon(on ? "check" : v.icon)}${v.label}</button>`;
          })}</div></div>
        <div class="stack" style="border-top:1px solid var(--border);padding-top:14px;gap:12px">
          <label class="switch" style="align-items:flex-start"><input type="checkbox" id="f-caches" ${st.skipCaches ? raw("checked") : ""}><span>${t("Skip caches")}<span class="muted small" style="display:block">${ht("Folders their program marked as a cache with a {file} file. They can be made again.", { file: h`<span class="mono">CACHEDIR.TAG</span>` })}</span></span></label>
          ${st.type === "ssh" ? "" : h`<label class="switch" style="align-items:flex-start"><input type="checkbox" id="f-onefs" ${st.oneFilesystem ? raw("checked") : ""}><span>${t("Stay on one file system")}<span class="muted small" style="display:block">${ht("Other disks, NAS shares and {proc} mounted inside the folder stay out. Btrfs subvolumes count as other file systems.", { proc: h`<span class="mono">/proc</span>` })}</span></span></label>`}
        </div>
      </div>`;
  }

  /** A typed pattern goes into Excludes: on Add, Enter, leaving the field, Next or any redraw. */
  function commitPattern() {
    const v = (st.patternDraft ?? "").trim();
    st.patternDraft = "";
    if (!v || st.exclude.includes(v)) return false;
    st.exclude.push(v);
    return true;
  }

  function bindExcludes() {
    const $ = (s) => el.querySelector(s);
    el.querySelectorAll("[data-unex]").forEach((b) => (b.onclick = () => ((st.exclude = st.exclude.filter((x) => x !== b.dataset.unex)), draw())));
    const addPattern = () => {
      st.patternDraft = $("#f-pattern").value;
      draw();
      $("#f-pattern")?.focus();
    };
    $("#add-pattern")?.addEventListener("click", addPattern);
    $("#f-pattern")?.addEventListener("keydown", (e) => e.key === "Enter" && addPattern());
    $("#f-pattern")?.addEventListener("input", (e) => (st.patternDraft = e.target.value));
    // Leaving the field adds it too; only this card is drawn again, so the click that moved focus
    // (a tree checkbox, Next) still lands where it was aimed.
    $("#f-pattern")?.addEventListener("change", () => {
      const card = $("#excl-card");
      if (!commitPattern() || !card) return;
      card.outerHTML = String(excludesCard());
      bindExcludes();
    });
    $("#f-caches")?.addEventListener("change", (e) => (st.skipCaches = e.target.checked));
    $("#f-onefs")?.addEventListener("change", (e) => (st.oneFilesystem = e.target.checked));
    el.querySelectorAll("[data-preset]").forEach((b) => (b.onclick = () => {
      const pats = PRESETS[b.dataset.preset].patterns;
      const on = pats.every((x) => st.exclude.includes(x));
      st.exclude = on ? st.exclude.filter((x) => !pats.includes(x)) : [...new Set([...st.exclude, ...pats])];
      draw();
    }));
  }

  function draw() {
    commitPattern(); // a pattern typed but not added is kept on any step change or tree click
    st.timeBad = false; // the time field is drawn again with the last good time
    el.innerHTML = h`<div class="wiz-root" data-wiz="${wizId}">
      <div class="crumbs"><a href="#/sources">${t("Sources")}</a>${icon("chevron-right")}${editing ? h`<a href="#/sources/${encodeURIComponent(editing)}">${editing}</a>${icon("chevron-right")}<span class="cur">${t("Edit")}</span>` : h`<span class="cur">${t("New source")}</span>`}</div>
      <div class="page-head"><div><h1>${editing ? t("Edit {name}", { name: editing }) : t("New source")}</h1><div class="sub">${t("Step {n} of {total}", { n: pos() + 1, total: flow().length })} · ${isInbox() && st.step === 0 ? t("Where the files come from") : isCmd() && st.step === 0 ? t("Where the data comes from") : isCmd() && st.step === 1 ? t("What to dump") : editing && st.step === 4 ? t("Check and save") : SUBTITLE[st.step]}</div></div>
        <div class="actions">${editing ? h`<button class="btn ghost" id="remove" style="color:var(--danger)">${icon("trash-2")}${t("Remove source")}</button>` : ""}<a class="btn ghost" href="#/sources${editing ? `/${encodeURIComponent(editing)}` : ""}">${icon("x")}${t("Cancel")}</a></div></div>
      <div class="stepper">${flow().map((i, n) => h`<button type="button" class="stp ${i < st.step ? "done" : i === st.step ? "cur" : ""}" data-go="${i}" ${i > st.step && !canGo(i) ? "disabled" : ""}><span class="c">${i < st.step ? icon("check") : n + 1}</span><span>${STEPS[i]}</span></button>${n < flow().length - 1 ? raw(`<span class="stp-line ${i < st.step ? "done" : ""}"></span>`) : ""}`)}${isInbox() ? h`<span class="muted small stp-note">${t("An inbox skips What and When: agents choose the files, and uploads start the backup.")}</span>` : ""}</div>
      <div id="body">${[stepWhere, stepWhat, stepWhen, stepKeep, stepReview][st.step]()}</div>
      <div class="wiz-foot"><div class="grow">${footSummary()}</div>
        ${isCmd() && st.step === 1 && !testOk() && !skipped() && !st.testRunning && !clientDenied() ? h`<button class="btn ghost" id="skip-test">${testFailed() ? t("Continue without a working test") : t("Skip the test")}</button>` : ""}
        ${st.step > 0 ? h`<button class="btn secondary" id="back">${icon("chevron-left")}${t("Back")}</button>` : ""}
        ${st.step < last() ? h`<button class="btn primary" id="next" ${canGo(flow()[pos() + 1]) ? "" : "disabled"}>${t("Next")}${icon("arrow-right")}</button>` : h`<button class="btn primary" id="save" ${canGo(last()) ? "" : "disabled"}>${icon(editing ? "check" : "plus")}${editing ? t("Save changes") : t("Create source")}</button>`}</div></div>`.s;
    bind();
    afterDraw();
  }

  // ── database / command and hooks: events by delegation, so that typing never redraws the form ──

  const wizId = Math.random().toString(36).slice(2);
  const mine = (e) => e.target.closest?.(`.wiz-root[data-wiz="${wizId}"]`);

  /** Redraw only what depends on the fields: the command line, the right column, the hooks' allow part, the footer. */
  function partial() {
    refreshChrome();
    const $ = (q) => el.querySelector(q);
    const line = $("#cmd-line");
    if (line) line.firstChild.textContent = commandLine();
    const err = $("#spec-err");
    if (err) err.innerHTML = specError() && showErr() ? h`<span class="hint" style="color:var(--danger)">${specError()}</span>`.s : "";
    const fn = $("#f-filename");
    if (fn && document.activeElement !== fn) fn.value = fileName();
    const right = $("#cmd-right");
    if (right) right.innerHTML = h`${allowCard()}${testCard()}`.s;
    const ha = $("#hooks-allow");
    if (ha) {
      const tmp = document.createElement("div");
      tmp.innerHTML = hooksSection().s;
      ha.innerHTML = tmp.querySelector("#hooks-allow")?.innerHTML ?? "";
    }
    const ch = $("#cmd-hint");
    if (ch) ch.innerHTML = h`${cmdHint()}`.s;
    const cw = $("#cmd-warns");
    if (cw) cw.innerHTML = h`${cmdWarns()}`.s;
    const cpw = $("#client-pw");
    if (cpw && !cpw.querySelector("details[open]")) cpw.innerHTML = clientPassword().s;
    const skip = $("#skip-test");
    if (skip) skip.style.display = testOk() || skipped() || st.testRunning || clientDenied() ? "none" : "";
    afterDraw();
  }

  /** Fetches the current step needs: containers, the authorized_keys line, the check of what is allowed. */
  function afterDraw() {
    if (isCmd() && st.step === 1 && (st.cmd.preset === "postgres" || st.cmd.preset === "mysql") && st.cmd.mode === "docker" && st.contFor !== sourcePath() && st.contFor !== "…") loadContainers();
    const wantLine = (isCmd() && st.runOn === "ssh" && st.step === 1 && !specError()) || (st.type === "ssh" && st.forced && (st.step === 0 || (st.step === 1 && hookList().length)) && st.host.trim() && st.rpath.trim().startsWith("/"));
    if (wantLine && st.lineFor !== lineKey()) {
      clearTimeout(lineTimer);
      lineTimer = setTimeout(loadLine, 350);
    }
    const wantClient = (isCmd() && st.runOn === "client" && st.step === 1 && !specError()) || (st.type === "client" && st.step === 1 && hookList().length);
    if (wantClient && st.clientAllowFor !== lineKey()) {
      clearTimeout(lineTimer);
      lineTimer = setTimeout(loadClientAllow, 350);
    }
  }

  /** The allow lists for client.json: this source's dumps and commands with those of the client's other sources. */
  async function loadClientAllow() {
    const k = lineKey();
    if (st.clientAllowFor === k) return;
    try {
      const r = await api("/api/commands/client-allow", { method: "POST", body: { path: sourcePath(), source: editing ?? undefined, ...(isCmd() ? { command: spec() } : {}), hooks: hookBody() } });
      if (lineKey() !== k) return;
      Object.assign(st, { clientAllow: r, clientAllowFor: k });
      partialOrDraw();
      // Ask the client right away: it says whether its config already allows this (nothing runs).
      if (isCmd() && st.allowedFor !== k && !testOk()) checkAllowed(false);
    } catch {
      // nothing to show until it loads
    }
  }
  /** The client.json lists, or null while they load. */
  const clientSnippet = () => (st.clientAllowFor === lineKey() ? st.clientAllow.snippet : null);
  let lineTimer;

  async function loadLine() {
    const k = lineKey();
    if (st.lineFor === k) return;
    await loadKey();
    try {
      const r = await api("/api/commands/authorized-line", { method: "POST", body: { path: sourcePath(), source: editing ?? undefined, ...(isCmd() ? { command: spec() } : {}), hooks: hookBody() } });
      if (lineKey() !== k) return;
      Object.assign(st, { line: r, lineFor: k });
      // On the Where step only the line's box changes: a whole redraw would take the focus from the field being typed in.
      if (st.step === 0 && el.querySelector("#ssh-allow")) refreshSshAllow();
      else partialOrDraw();
    } catch (e) {
      if (lineKey() !== k) return;
      Object.assign(st, { lineError: e.message, lineErrorFor: k });
      if (st.step === 0) refreshSshAllow();
    }
  }
  const partialOrDraw = () => (st.step === 0 ? draw() : partial());

  async function loadContainers() {
    const k = sourcePath();
    st.contFor = "…";
    const r = await api("/api/commands/containers", { method: "POST", body: { path: k, ssh: sshBody(), source: editing ?? undefined } }).catch((e) => ({ ok: false, error: e.message }));
    Object.assign(st, { cont: r, contFor: k });
    if (st.step === 1 && isCmd()) draw();
  }

  async function loadDefaults(container) {
    if (!container || st.cmd.mode !== "docker") return;
    const r = await api("/api/commands/defaults", { method: "POST", body: { path: sourcePath(), ssh: sshBody(), source: editing ?? undefined, container } }).catch(() => null);
    if (!r?.ok || st.cmd.container !== container) return;
    if (r.db && !st.dbTyped && st.cmd.db !== "all") st.cmd.db = r.db;
    if (r.user && (!st.cmd.user || st.cmd.user === st.lastDefaultUser)) st.cmd.user = r.user;
    st.lastDefaultUser = r.user;
    st.defaultsFor = container;
    autoName();
    draw();
  }

  async function connect() {
    st.connecting = true;
    draw();
    const k = sourcePath();
    if (st.runOn === "ssh") await loadKey();
    const r = await api("/api/commands/connect", { method: "POST", body: { path: k, ssh: sshBody(), source: editing ?? undefined } }).catch((e) => ({ ok: false, error: e.message }));
    Object.assign(st, { conn: r, connFor: k, connecting: false });
    draw();
  }

  async function checkAllowed(hooksOnly) {
    const k = hooksOnly ? JSON.stringify([sourcePath(), hookList()]) : lineKey();
    if (hooksOnly) Object.assign(st, { hookCheck: "running", hookCheckFor: k });
    else Object.assign(st, { allowed: "running", allowedFor: k });
    partial();
    const body = { path: sourcePath(), ssh: sshBody(), source: editing ?? undefined, run: hookList(), ...(hooksOnly ? { hooks: true } : { dump: spec() }) };
    const r = await api("/api/commands/check", { method: "POST", body }).catch((e) => ({ ok: false, error: e.message }));
    if (hooksOnly) st.hookCheck = r;
    else st.allowed = r;
    partial();
  }

  async function runCmdTest() {
    if (specError()) return;
    const k = testKey();
    testAbort = new AbortController();
    st.testRunning = true;
    partial();
    st.testProgress = { bytes: 0, seconds: 0 };
    try {
      // A stream of progress lines, then the result: Cancel closes it, and the server stops the command.
      const last = await apiStream("/api/commands/test?stream=1", {
        body: { path: sourcePath(), ssh: sshBody(), source: editing ?? undefined, command: spec(), password: st.password || undefined },
        signal: testAbort.signal,
        onLine: (l) => {
          if (!l.progress) return;
          st.testProgress = l.progress;
          const p = el.querySelector("#test-progress");
          if (p) p.textContent = testProgressText();
        },
      });
      if (last?.cancelled) throw new DOMException("Cancelled", "AbortError");
      if (!last?.done) throw new Error(last?.error ?? t("The test stopped without a result"));
      const r = last.done;
      Object.assign(st, { test: r, testFor: k, testAt: Date.now() });
      st.skipFor = ""; // a passing test needs no skip; a failing one asks again
      // A dump that worked is allowed there: fold the allow card.
      if (r.ok && !r.result?.error && st.runOn !== "local") Object.assign(st, { allowed: { ok: true, results: [{ what: dumpTargetText(), allowed: true, ...(st.runOn === "client" ? { password: !!r.password } : {}) }] }, allowedFor: lineKey() });
    } catch (e) {
      if (e.name !== "AbortError") Object.assign(st, { test: { ok: false, error: e.message }, testFor: k, testAt: Date.now() });
    }
    st.testRunning = false;
    testAbort = null;
    partial();
  }

  async function onClick(e) {
    if (!mine(e)) return;
    const b = e.target.closest("button,[data-copy],[data-copy-line]");
    if (!b) return;
    const id = b.id;
    const d = b.dataset;
    if (d.copy !== undefined) return copyText(d.copy);
    if (d.copyLine !== undefined) return copyText(commandLine());
    if (d.runOn) {
      st.runOn = d.runOn;
      if (st.runOn === "client") st.password = ""; // a client keeps its own (dumpPasswords in client.json)
      if (st.runOn === "ssh") {
        if (!st.user || st.user === "arca-src") st.user = "arca-src";
        loadKey();
      }
      Object.assign(st, { cont: null, contFor: "" });
      return draw();
    }
    if (d.presetKind) {
      if (st.cmd.preset === d.presetKind) return;
      st.cmd.preset = d.presetKind;
      st.cmd.from = null;
      autoName();
      return draw();
    }
    if (d.mode) {
      st.cmd.mode = d.mode;
      autoName();
      return draw();
    }
    if (d.hookOpt) {
      const [k, v] = d.hookOpt.split(":");
      if (k === "before") st.hooks.before.onFail = v;
      else st.hooks.after.when = v;
      return draw();
    }
    if (d.hookClear) {
      st.hooks[d.hookClear].command = "";
      return draw();
    }
    switch (id) {
      case "connect":
      case "connect-again":
        return connect();
      case "run-test":
        return runCmdTest();
      case "cancel-test":
        return testAbort?.abort();
      case "skip-test":
        return skipTest();
      case "edit-command":
        Object.assign(st.cmd, { from: st.cmd.preset, fromText: commandLine(), command: commandLine(), preset: "custom" });
        return draw();
      case "back-preset": {
        if (st.cmd.command.trim() !== st.cmd.fromText) {
          const ok = await modal({ title: t("Back to {preset}?", { preset: DUMPS[st.cmd.from].label }), body: h`<p style="margin:0">${t("Your changes to the command are lost: the fields build it again.")}</p>`, actions: [{ label: t("Back to {preset}", { preset: DUMPS[st.cmd.from].label }), kind: "primary", value: true }] });
          if (!ok) return;
        }
        Object.assign(st.cmd, { preset: st.cmd.from, from: null });
        return draw();
      }
      case "show-line":
        st.showLine = true;
        return partial();
      case "check-allow":
        return checkAllowed(false);
      case "check-hooks":
        return checkAllowed(true);
      case "hooks-toggle":
        st.hooksOpen = !st.hooksOpen;
        return draw();
      case "pw-eye":
        st.showPw = !st.showPw;
        return draw();
      case "pw-clear":
        st.clearPassword = true;
        return draw();
      case "db-all":
        st.cmd.db = "all";
        st.dbTyped = false;
        st.defaultsFor ||= "-";
        return draw();
      case "pick-container":
        st.contTyped = false;
        return draw();
    }
  }

  async function skipTest() {
    if (testFailed()) {
      const r = st.test.result?.error ?? st.test.error;
      const ok = await modal({
        title: t("Continue without a working test?"),
        body: h`<p style="margin:0">${t("The last test failed: {error}. Backups of this source will fail the same way until the command works.", { error: r })}</p>`,
        actions: [{ label: t("Continue anyway"), kind: "secondary", value: true }],
        cancel: t("Fix the command"),
      });
      if (!ok) return;
    }
    st.skipFor = testKey();
    go(2);
  }

  function onInput(e) {
    if (!mine(e)) return;
    const x = e.target;
    const v = x.value;
    const c = st.cmd;
    const hook = /^f-hook-(before|after)(-t)?$/.exec(x.id);
    if (hook) {
      if (hook[2]) st.hooks[hook[1]].timeoutVal = v.trim();
      else st.hooks[hook[1]].command = v;
      return partial();
    }
    switch (x.id) {
      case "f-container":
        c.container = v.trim();
        break;
      case "f-db":
        c.db = v.trim();
        st.dbTyped = true;
        break;
      case "f-dbuser":
        c.user = v.trim();
        break;
      case "f-dbpass":
        st.password = v;
        break;
      case "f-dbfile":
        c.file = v.trim();
        break;
      case "f-command":
        c.command = v;
        break;
      case "f-filename":
        c.fileName = v;
        c.fileNameTouched = !!v.trim();
        break;
      case "f-timeout":
        c.timeoutVal = v.trim();
        break;
      case "f-minsize":
        c.minVal = v.trim();
        break;
      default:
        return;
    }
    autoName();
    partial();
  }

  function onChange(e) {
    if (!mine(e)) return;
    const x = e.target;
    const c = st.cmd;
    const hook = /^f-hook-(before|after)-u$/.exec(x.id);
    if (hook) return ((st.hooks[hook[1]].timeoutUnit = x.value), partial());
    if (x.id === "f-backup-after") return void (st.backupAfter = x.checked);
    switch (x.id) {
      case "f-known-host":
        pickHost(x.value);
        return draw();
      case "f-container-sel":
        if (x.value === "__type") Object.assign(st, { contTyped: true });
        else {
          c.container = x.value;
          autoName();
          loadDefaults(x.value);
        }
        return draw();
      case "f-db-sel":
        if (x.value === "__type") Object.assign(st, { dbTyped: true }), (c.db = c.db === "all" ? "" : c.db);
        else c.db = x.value;
        return draw();
      case "f-container":
        loadDefaults(c.container);
        return;
      case "f-timeout-unit":
        c.timeoutUnit = x.value;
        return partial();
      case "f-minsize-unit":
        c.minUnit = x.value;
        return partial();
    }
  }
  el.addEventListener("click", onClick);
  el.addEventListener("input", onInput);
  el.addEventListener("change", onChange);
  // Unsaved work: what would be saved differs from what the form started with (typed, chosen, or changed with a
  // button: − / +, presets, a removed pattern). Opening Edit and changing nothing is not unsaved.
  let finished = false;
  const formKey = () => {
    const c = st.cmd;
    return JSON.stringify([
      st.type, st.name, st.path, st.host, st.user, st.port, st.rpath, st.forced, st.client, st.cpath, st.repo, st.exclude, st.skipCaches, st.oneFilesystem, (st.patternDraft ?? "").trim(),
      schedule(), st.retention, st.maxMiB, st.maxFiles, st.types, st.description, st.runOn, st.password, st.clearPassword, st.hooks,
      [c.preset, c.mode, c.container, c.db, c.user, c.file, c.command, c.fileName, c.timeoutVal, c.timeoutUnit, c.minVal, c.minUnit],
    ]);
  };
  const initialForm = formKey();
  leaveGuard.dirty = () => !finished && formKey() !== initialForm;
  // Back in the browser goes to the previous step, not out of the wizard: each step is its own history entry. Any
  // other move (a link, a page before the wizard) leaves the step alone: the router asks before leaving.
  const wizHash = location.hash;
  const onPop = (e) => {
    if (finished || location.hash !== wizHash || typeof e.state?.arcaStep !== "number" || e.state.arcaStep === st.step) return;
    st.step = e.state.arcaStep;
    draw();
    window.scrollTo(0, 0);
  };
  window.addEventListener("popstate", onPop);
  // a schedule checked while the server was out of reach is checked again
  const offOnline = onApi("online", () => {
    if (st.cronCheck?.offline) loadNextRuns();
  });
  historyReplace({ ...(history.state ?? {}), arcaStep: st.step }, location.href);

  function canGo(i) {
    if (i >= 1 && !(st.name && where() && st.repo)) return false;
    if (i >= 1 && nameError()) return false;
    if (isCmd() && i >= 1 && st.runOn === "ssh" && st.conn?.arcaSrc?.state === "old" && st.connFor === sourcePath()) return false;
    if (isCmd() && i >= 2 && (specError() || !(testOk() || skipped()))) return false;
    if (i >= 2 && (hooksOld() || clientDenied())) return false;
    if (i >= 3 && st.schedMode === "custom" && (!st.cron.trim() || cronError() !== null)) return false;
    if (i >= 3 && st.timeBad && (st.schedMode === "daily" || st.schedMode === "weekly")) return false;
    return true;
  }

  /** A new source's name the server would refuse; null when it is fine. */
  function nameError() {
    if (editing || !st.name || SOURCE_NAME_RE.test(st.name)) return null;
    return t("Name: lowercase letters, digits, - and _, starting with a letter or digit, up to 63 characters");
  }

  /** A custom cron the server refused, or "" while it is being checked; null when it is valid. */
  function cronError() {
    if (st.schedMode !== "custom") return null;
    if (st.cronCheck?.expr !== st.cron.trim()) return st.cronCheck?.pending ? "" : null;
    return st.cronCheck.pending ? "" : st.cronCheck.error;
  }

  /** The folder could not be read when it was last tried. */
  const unreadable = () => !isCmd() && !isInbox() && st.preview && !st.preview.ok && st.previewFor === sourcePath();

  function footSummary() {
    if (st.step === 0 && nameError()) return h`<span style="color:var(--danger)">${nameError()}</span>`;
    if (isCmd() && st.step === 0) {
      if (!where()) return h`<span class="muted">${t("Choose where the command runs")}</span>`;
      if (st.runOn === "ssh" && st.conn?.arcaSrc?.state === "old" && st.connFor === sourcePath()) return h`<span class="mono small">${st.host}</span> · <span class="muted">${t("Database / command needs a newer arca-src there")}</span>`;
      return st.runOn === "ssh"
        ? h`${ht("Runs on {host} as {user}, saved to {repo}", { host: h`<span class="mono small">${st.host}</span>`, user: st.user || "root", repo: st.repo })}`
        : h`${ht("Runs on {host}, saved to {repo}", { host: h`<span class="mono small">${placeName()}</span>`, repo: st.repo })}`;
    }
    if (isCmd() && st.step === 1) {
      const err = specError();
      if (err) return h`<span class="mono small">${fileName()}</span> · <span class="muted">${err}</span>`;
      if (st.testRunning) return h`<span class="mono small">${fileName()}</span> · <span class="muted">${t("Testing…")}</span>`;
      if (testOk()) return h`<span class="mono small">${fileName()}</span> · ${t("{size} per dump", { size: bytes(st.test.result.bytes) })} · ${icon("circle-check")} ${t("tested {ago}", { ago: rel(new Date(st.testAt).toISOString()) })}`;
      if (testFailed()) return h`<span class="mono small">${fileName()}</span> · <span style="color:var(--danger)">${t("The test failed")}</span>`;
      if (clientDenied()) return h`<span class="mono small">${fileName()}</span> · <span class="muted">${st.cmd.preset === "custom" ? t("{host} does not allow this command yet", { host: placeName() }) : t("{host} does not allow this dump yet", { host: placeName() })}</span>`;
      if (skipped()) return h`<span class="mono small">${fileName()}</span> · <span class="muted">${t("Not tested")}</span>`;
      return h`<span class="mono small">${fileName()}</span> · <span class="muted">${t("Test the command to continue")}</span>`;
    }
    if (isInbox() && st.step === 0) return h`${t("Inbox {name} in {repo} · agents upload on demand, no schedule", { name: st.name || "…", repo: st.repo })}`;
    if (st.step === 0) return where() ? h`<span class="mono small">${sourcePath()}</span>` : h`<span class="muted">${t("Choose where the folder lives")}</span>`;
    if (st.step === 1 && hooksOld()) return h`<span style="color:var(--danger)">${t("Before and after need a newer arca-src")}</span>`;
    if (st.step === 1) {
      const p = st.preview;
      if (!p?.ok) return h`<span class="muted">${tn("{n} exclude pattern", "{n} exclude patterns", st.exclude.length)}</span>`;
      const ex = excludedSize();
      return h`${ht("{size} in {files}", { size: h`<span class="mono">~${bytes(p.size - ex)}</span>`, files: tn("{n} file", "{n} files", p.files) })}${ex ? h` · <span class="muted">${t("{size} excluded", { size: bytes(ex) })}</span>` : ""}`;
    }
    if (st.step === 2 && st.timeBad && (st.schedMode === "daily" || st.schedMode === "weekly")) return h`<span style="color:var(--danger)">${t("Set a time as HH:MM to continue")}</span>`;
    if (st.step === 2 && cronError()) return h`<span style="color:var(--danger)">${t("This cron is not valid")}</span>`;
    if (st.step === 2 && st.cronCheck?.offline && cronError() === "") return h`<span class="muted">${t("Could not check the schedule")}</span>`;
    if (st.step === 2 && cronError() === "") return h`<span class="muted">${t("Checking the schedule…")}</span>`;
    if (st.step === 2) return h`${t("{schedule} to {repo}", { schedule: cronText(schedule()), repo: st.repo })}`;
    if (st.step === 3) return h`${t("{rules} · this source only", { rules: Object.keys(st.retention).length ? t("Retention") : t("Keep everything") })}`;
    // A new source can start its first backup as soon as it is saved.
    if (!editing && !isInbox())
      return h`<label class="check foot-check"><input type="checkbox" id="f-backup-after" ${st.backupAfter !== false ? raw("checked") : ""} /><span><b style="font-weight:500">${t("Back up now after saving")}</b><span class="muted small" style="display:block">${t("The first backup reads everything; the next ones only read what changed.")}</span></span></label>`;
    return h`<span class="muted">${t("Nothing is saved until you press the button.")}</span>`;
  }

  function inboxFields() {
    return h`<div class="card pad stack"><h3 style="margin:0">${t("Inbox")}</h3>
      <div class="grid inbox-f">
        <div class="field"><label for="f-name">${t("Name")}</label><input class="input big mono" id="f-name" value="${st.name}" ${editing ? raw("disabled") : ""} placeholder="agent-reports" spellcheck="false" aria-describedby="name-err" /><span class="err-text" id="name-err" role="alert" hidden></span><span class="hint">${editing ? t("The name of a source cannot change.") : t("Agents name the inbox in inbox_put. Letters, digits and dashes.")}</span></div>
        <div class="field"><label for="f-repo">${t("Repository")}</label><select class="input big" id="f-repo">${repoOptions()}</select><span class="hint">${repoUse(st.repo)}</span></div>
      </div>
      <div class="grid inbox-f2">
        <div class="field"><label for="f-maxmib">${t("Limit per upload")}</label><div class="input-wrap"><input class="input big mono" id="f-maxmib" value="${st.maxMiB}" inputmode="decimal" /><span class="suffix mono muted">MiB</span></div></div>
        <div class="field"><label for="f-maxfiles">${t("Files per upload")}</label><input class="input big mono" id="f-maxfiles" value="${st.maxFiles}" inputmode="numeric" /></div>
        <div class="field"><label for="f-types">${t("Allowed file types")}</label><input class="input big mono" id="f-types" value="${st.types}" placeholder="${t("Any")}" spellcheck="false" /><span class="hint">${t("Or a list of extensions, e.g. .md .pdf .sql.gz")}</span></div>
      </div>
      <div class="field"><label for="f-desc">${t("Description")} <span class="muted">${t("(optional)")}</span></label><input class="input big" id="f-desc" value="${st.description}" placeholder="${t("Files that agents upload through MCP")}" /></div>
      ${editing ? "" : h`<div class="notice info">${icon("info")}<div>${t("After you create the inbox, Arca offers to make an upload token for it. An existing agent token can get the inbox scope in Access.")}</div></div>`}
    </div>`;
  }

  /** The client gets the repository's password with each job: it can read every snapshot in that repository. */
  function sharedRepoWarning() {
    const onClient = isCmd() ? st.runOn === "client" : st.type === "client";
    if (!onClient || !st.client || !st.repo) return "";
    const others = (overview.sources ?? []).filter((x) => x.name !== editing && x.repo === st.repo && !String(x.path).startsWith(`client://${st.client}/`));
    if (!others.length) return "";
    return h`<div class="notice warn" id="shared-repo">${icon("triangle-alert")}<div>${t("{repo} also holds the snapshots of {sources}. The client gets this repository's password with each job, so whoever controls {client} can read all of them. For a machine you do not fully trust, use a repository of its own.", { repo: st.repo, sources: tn("{n} other source", "{n} other sources", others.length), client: st.client })}</div></div>`;
  }

  function repoUse(name) {
    const u = overview.repos.find((r) => r.name === name)?.stats?.usage;
    return u ? t("{used} of {total} used", { used: bytes(u.used), total: bytes(u.total) }) : t("Where the encrypted snapshots go.");
  }

  function stepWhere() {
    const card = (ty, ic, title, sub) => h`<button type="button" class="card choice ${st.type === ty ? "on" : ""}" data-type="${ty}"><span class="choice-ic">${icon(ic)}</span><span style="flex:1;text-align:left"><b>${title}</b><span class="muted">${sub}</span></span><span class="radio"></span></button>`;
    return h`
      <div class="grid type-cards" style="margin-bottom:20px">
        ${card("local", "server", t("This server"), t("A folder on {host}, the machine Arca runs on.", { host: overview.server.host }))}
        ${card("ssh", "folder-sync", t("Another machine over SSH"), t("A folder on a different machine, read over SSH."))}
        ${card("client", "laptop", t("A client on the machine"), t("The machine runs Arca and sends its own folders. It works behind NAT."))}
        ${card("inbox", "inbox", t("Inbox for agents"), t("Agents upload through MCP"))}
        ${card("command", "database", t("Database / command"), t("Dump a database or save a command's output"))}
      </div>
      ${isInbox() ? inboxFields() : isCmd() ? cmdWhere() : h`<div class="grid" style="grid-template-columns:${st.type === "ssh" ? "minmax(0,1fr) minmax(0,1.3fr)" : "1fr"}">
        <div class="card pad stack">
          <h3 style="margin:0">${t("Connection")}</h3>
          ${st.type === "local"
            ? h`<div class="field"><label for="f-path">${t("Path")}</label><input class="input big mono" id="f-path" value="${st.path}" placeholder="/srv/data" spellcheck="false" /></div>`
            : st.type === "client" ? clientFields()
            : h`${hostFields(t("Host"), h`<div class="field"><label for="f-host">${t("Host")}</label><input class="input big mono" id="f-host" value="${st.host}" placeholder="git.example.lan" spellcheck="false" /></div>
              <div style="display:grid;grid-template-columns:1fr 110px;gap:12px"><div class="field"><label for="f-user">${t("User")}</label><input class="input big mono" id="f-user" value="${st.user}" spellcheck="false" /></div>
                <div class="field"><label for="f-port">${t("Port")}</label><input class="input big mono" id="f-port" value="${st.port}" inputmode="numeric" /></div></div>`)}
              <div class="field"><label for="f-rpath">${t("Path")}</label><input class="input big mono" id="f-rpath" value="${st.rpath}" placeholder="/var/lib/gitea" spellcheck="false" /><span class="hint mono">${where() ? sourcePath() : ""}</span></div>`}
          <div class="field"><label for="f-name">${t("Name")}</label><input class="input big" id="f-name" value="${st.name}" ${editing ? raw("disabled") : ""} placeholder="my-folder" aria-describedby="name-err" /><span class="err-text" id="name-err" role="alert" hidden></span><span class="hint">${editing ? t("The name of a source cannot change.") : t("Filled from the path; you can change it")}</span></div>
          <div class="field"><label for="f-repo">${t("Repository")}</label><select class="input big" id="f-repo">${repoOptions()}</select><span class="hint">${t("Where the encrypted snapshots go.")}</span></div>
          ${sharedRepoWarning()}
          ${st.type !== "ssh" ? h`<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${testButton()}</div>` : ""}
        </div>
        ${st.type === "ssh" ? h`<div class="card pad stack">
          <h3 style="margin:0">${st.host ? t("Allow Arca on {host}", { host: st.host }) : t("Allow Arca on the machine")}</h3>
          <label class="check"><input type="checkbox" id="f-forced" ${st.forced ? raw("checked") : ""} /> ${t("Use the read-only forced command (recommended)")}</label>
          <div class="stack" id="ssh-allow" style="gap:12px">${sshAllowBox()}</div>
          ${st.forced
            ? h`<p class="muted small" style="margin:0">${t("On the machine, install arca-src first: this downloads it from this server and checks it.")}</p>
              ${key?.arcaSrc ? h`<div class="code wrap" style="padding-right:130px">${key.arcaSrc.install}<button class="btn secondary sm copy" data-copy="${key.arcaSrc.install}">${icon("copy")}${t("Copy")}</button></div>` : ""}
              <p class="muted small" style="margin:0"><a href="https://github.com/sanyadez/Arca/blob/main/docs/ssh-sources.md" target="_blank" rel="noopener">${t("Step-by-step guide")}</a></p>`
            : h`<div class="notice warn">${icon("triangle-alert")}<div>${st.user ? t("Without the forced command, this key can run anything on the machine as {user}.", { user: st.user }) : t("Without the forced command, this key can run anything on the machine as that user.")}</div></div>`}
          <div style="border-top:1px solid var(--border);padding-top:14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">${testButton()}</div>
        </div>` : ""}
      </div>`}`;
  }

  function cmdWhere() {
    const p = st.connFor === sourcePath() ? st.conn : null;
    const old = st.runOn === "ssh" && p?.arcaSrc?.state === "old";
    const runOn = [["local", "archive", t("This server")], ["ssh", "server", t("SSH host")], ["client", "laptop", t("Client")]];
    return h`<div class="grid" style="grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);align-items:start">
      <div class="card pad stack">
        <h3 style="margin:0">${t("Where the command runs")}</h3>
        <div class="field"><label>${t("Run on")}</label><div class="seg wide" id="run-on">${runOn.map(([v, ic, l]) => h`<button type="button" data-run-on="${v}" class="${st.runOn === v ? "on" : ""}" ${editing && st.runOn !== v ? raw("disabled") : ""}>${icon(ic)}${l}</button>`)}</div></div>
        ${st.runOn === "local" ? h`<p class="muted small" style="margin:0">${t("The command runs on {host} as the user of the Arca server.", { host: overview.server.host })}</p>`
          : st.runOn === "client" ? clientFields(false)
          : hostFields(t("SSH host"), h`<div class="field"><label for="f-host">${t("SSH host")}</label><input class="input big mono" id="f-host" value="${st.host}" placeholder="git.example.lan" spellcheck="false" ${editing ? raw("disabled") : ""} /><span class="hint">${knownHost()}</span></div>
            <div style="display:grid;grid-template-columns:1fr 110px;gap:12px"><div class="field"><label for="f-user">${t("User")}</label><input class="input big mono" id="f-user" value="${st.user}" spellcheck="false" ${editing ? raw("disabled") : ""} /></div>
              <div class="field"><label for="f-port">${t("Port")}</label><input class="input big mono" id="f-port" value="${st.port}" inputmode="numeric" ${editing ? raw("disabled") : ""} /></div></div>`)}
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" class="btn secondary" id="connect" ${where() ? "" : "disabled"}>${icon(st.connecting ? "loader-circle" : "plug", st.connecting ? "spin" : "")}${t("Test connection")}</button>
          ${st.connecting ? h`<span class="muted small">${t("Connecting…")}</span>` : p ? (p.ok ? h`<span class="badge ${old ? "warning" : "ok"}"><span class="dot"></span>${old ? t("Connected · arca-src is too old") : p.arcaSrc ? t("Connected · arca-src {v}", { v: p.arcaSrc.version }) : t("Connected")}</span>` : h`<span class="badge error" title="${p.error}"><span class="dot"></span>${String(p.error).slice(0, 120)}</span>`) : ""}</div>
        ${st.runOn === "ssh" ? h`<div class="notice info">${icon("info")}<div>${t("This key can only do what {host} allows. The next step gives you the line to add there.", { host: st.host.trim() || t("the host") })}</div></div>
          ${!old && key?.arcaSrc ? h`<details class="small"><summary class="muted">${t("arca-src is not on the host yet?")}</summary><p class="muted" style="margin:8px 0">${t("Run this there: it downloads arca-src from this server and checks it.")}</p><div class="code wrap" style="padding-right:130px">${key.arcaSrc.install}<button class="btn secondary sm copy" data-copy="${key.arcaSrc.install}">${icon("copy")}${t("Copy")}</button></div></details>` : ""}` : ""}
      </div>
      <div class="card pad stack"><h3 style="margin:0">${t("Source")}</h3>
        <div class="field"><label for="f-name">${t("Name")}</label><input class="input big" id="f-name" value="${st.name}" ${editing ? raw("disabled") : ""} placeholder="gitea-db" aria-describedby="name-err" /><span class="err-text" id="name-err" role="alert" hidden></span><span class="hint">${editing ? t("The name of a source cannot change.") : t("Letters, digits and dashes. It cannot change later.")}</span></div>
        <div class="field"><label for="f-repo">${t("Repository")}</label><select class="input big" id="f-repo">${repoOptions()}</select><span class="hint">${repoUse(st.repo)}</span></div>
        ${sharedRepoWarning()}
      </div>
    </div>
    ${old ? h`<div class="notice warn big-notice" style="margin-top:20px">${icon("triangle-alert")}<div class="stack" style="gap:10px;min-width:0;flex:1">
        <div><b style="font-size:var(--text-lg)">${t("Connected, but arca-src there is too old for dumps")}</b><div>${t("Folder backups from this host keep working. To save dumps, update arca-src: run this on {host}, then test again.", { host: st.host })}</div></div>
        <div class="code wrap" style="padding-right:130px;background:var(--surface)">${p.arcaSrc.install}<button class="btn secondary sm copy" data-copy="${p.arcaSrc.install}">${icon("copy")}${t("Copy")}</button></div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" class="btn secondary" id="connect-again">${icon("plug")}${t("Test again")}</button><span class="small">${t("The line in authorized_keys stays as it is.")}</span></div>
      </div></div>` : ""}`;
  }

  /** SSH hosts other sources already use: user, host and port, with the sources on each. */
  function knownHosts() {
    const m = new Map();
    for (const x of overview.sources ?? []) {
      if (typeof x.path !== "string" || !x.path.startsWith("ssh://") || x.name === editing) continue;
      let u;
      try {
        u = new URL(x.path);
      } catch {
        continue;
      }
      const e = { host: u.hostname, user: decodeURIComponent(u.username), port: u.port || "22" };
      const k = `${e.user}@${e.host}:${e.port}`;
      if (!m.has(k)) m.set(k, { ...e, key: k, sources: [] });
      m.get(k).sources.push(x.name);
    }
    return [...m.values()];
  }
  const hostLabel = (k) => `${k.user ? `${k.user}@` : ""}${k.host}${k.port !== "22" ? `:${k.port}` : ""}`;

  /**
   * A list of the hosts the server already knows, with "New host…" at the end for typing one in as before. Without
   * known hosts, and when editing (the host cannot change), only the fields.
   */
  function hostFields(label, manual) {
    const known = editing ? [] : knownHosts();
    if (!known.length) return manual;
    if (st.hostPick === undefined) pickHost(st.host.trim() ? known.find((k) => k.host === st.host.trim() && (!st.user || k.user === st.user))?.key ?? "__new" : known[0].key, known);
    const pick = known.find((k) => k.key === st.hostPick);
    return h`<div class="field"><label for="f-known-host">${label}</label><select class="input big mono" id="f-known-host">
        ${known.map((k) => h`<option value="${k.key}" data-icon="server" data-meta="${k.sources.join(", ")}" ${st.hostPick === k.key ? raw("selected") : ""}>${hostLabel(k)}</option>`)}
        <option value="__new" data-icon="plus" ${pick ? "" : raw("selected")}>${t("New host…")}</option></select>
      <span class="hint">${pick ? t("Already used by {sources}: the same key and arca-src line.", { sources: pick.sources.join(", ") }) : t("Type the address of another machine below.")}</span></div>
      ${pick ? "" : manual}`;
  }
  function pickHost(key, known = knownHosts()) {
    st.hostPick = key;
    const k = known.find((x) => x.key === key);
    if (k) Object.assign(st, { host: k.host, user: k.user, port: k.port });
    else if (known.some((x) => x.host === st.host.trim())) Object.assign(st, { host: "", port: "22", user: isCmd() ? "arca-src" : st.user });
  }

  /** "Already connected for the source gitea." when another source uses this host. */
  function knownHost() {
    const host = st.host.trim();
    if (!host) return t("The machine with the database.");
    const other = (overview.sources ?? []).find((x) => x.name !== editing && typeof x.path === "string" && new RegExp(`^ssh://(?:[^@/]+@)?${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?::\\d+)?(/|$)`).test(x.path));
    return other ? t("Already connected for the source {name}.", { name: other.name }) : t("The machine with the database.");
  }

  /** "It allows": folders and commands in mono, patterns in words, the source on the right. */
  /**
   * The authorized_keys line for a folder over SSH. Copy takes only the full line from the server (with what this host
   * already allows other sources); until it is there the button is off and says why.
   */
  function sshAllowBox() {
    const file = h`<span class="mono">~${st.user || "user"}/.ssh/authorized_keys</span>`;
    if (!st.forced)
      return h`<p class="muted" style="margin:0">${ht("Add this line to {file} on the machine.", { file })}</p>
        <div class="code" style="padding-right:130px">${key ? key.publicKey : t("Loading the server key…")}<button class="btn secondary sm copy" ${key ? h`data-copy="${key.publicKey}"` : raw("disabled")}>${icon("copy")}${t("Copy")}</button></div>`;
    const ready = !!st.host.trim() && st.rpath.trim().startsWith("/");
    const l = ready && st.line && st.lineFor === lineKey() ? st.line : null;
    const err = ready && !l && st.lineErrorFor === lineKey() ? st.lineError : null;
    const others = l ? [...new Set(l.allows.filter((a) => a.source && a.source !== (editing || "new")).map((a) => a.source))] : [];
    const text = l ? l.line : !ready ? t("Enter the host and an absolute path first: the line names the folders it allows.") : err ? t("Could not build the line: {error}", { error: err }) : t("Loading…");
    return h`<p class="muted" style="margin:0">${others.length
        ? ht("{file} on the machine already has an arca-src line for this key ({sources}). Replace that line with this one: sshd uses only the first line of a key, and this one keeps what they need.", { file, sources: others.join(", ") })
        : ht("Add this line to {file} on the machine. It only lets Arca read the folders you choose.", { file })}</p>
      <div class="code" style="padding-right:130px">${text}<button class="btn secondary sm copy" ${l ? h`data-copy="${l.line}"` : h`disabled title="${t("Copy is available once the full line is ready")}"`}>${icon("copy")}${t("Copy")}</button></div>
      ${!l && ready && !err ? h`<span class="hint">${t("Copy is available once the full line is ready")}</span>` : ""}
      ${l && l.allows.length > 1 ? allowList(l) : ""}`;
  }
  const refreshSshAllow = () => {
    const box = el.querySelector("#ssh-allow");
    if (box) box.innerHTML = sshAllowBox().s;
  };

  function allowList(l) {
    const what = (a) =>
      a.kind === "dir" ? h`${icon("folder")}<span class="mono">${a.value}</span>`
      : a.kind === "run" ? h`${icon("terminal")}<span class="mono">${a.value}</span>`
      : a.value.startsWith("sqlite:") ? h`${icon("file")}<span>${t("Dumps of {file}", { file: a.value.slice(7) })}</span>`
      : h`${icon("database")}<span>${t("{kind} dumps of {target}", { kind: a.value.startsWith("postgres:") ? "PostgreSQL" : "MySQL / MariaDB", target: a.value.split(":")[1] === "@host" ? t("the host") : a.value.split(":")[1] })}</span>`;
    return h`<div><b class="small">${t("It allows")}</b><div class="allow-list">${l.allows.map((a) => h`<div class="allow-row">${what(a)}<span style="flex:1"></span>${a.new ? h`<span class="tag new-tag">${t("new")}</span>` : h`<span class="muted small">${a.source}</span>`}</div>`)}</div></div>`;
  }

  function clientFields(withPath = true) {
    if (!clients.length) return h`<div class="notice info">${icon("info")}<div>${ht("No machines run a client yet. {link}.", { link: h`<a href="#/clients?new=1">${t("Add a client")}</a>` })}</div></div>`;
    const c = clients.find((x) => x.name === st.client);
    return h`<div class="field"><label for="f-client">${t("Client")}</label><select class="input big" id="f-client" ${editing ? raw("disabled") : ""}>${[...clients, ...(c ? [] : [{ name: st.client }])].map((x) => h`<option value="${x.name}" data-icon="laptop" ${x.host ? h`data-meta="${x.host}"` : ""} ${x.name === st.client ? raw("selected") : ""}>${x.name}</option>`)}</select>
        <span class="hint" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${c ? clientBadge(c) : clientBadge({ known: false })}${c?.host ? h`<span class="mono small">${c.host}</span>` : ""}<a href="#/clients">${t("All clients")}</a></span></div>
      ${withPath ? h`<div class="field"><label for="f-cpath">${t("Path on the machine")}</label><input class="input big mono" id="f-cpath" value="${st.cpath}" placeholder="/home/me" spellcheck="false" /><span class="hint">${t("Give each client its own repository, so that a compromised machine sees only its own snapshots.")}</span></div>` : ""}`;
  }

  function testButton() {
    const p = st.preview && st.previewFor === sourcePath() ? st.preview : null;
    return h`<button type="button" class="btn secondary" id="test" ${where() ? "" : "disabled"}>${icon("refresh-cw", st.testing ? "spin" : "")}${t("Test connection")}</button>
      ${st.testing ? h`<span class="muted small">${t("Reading the folder…")}</span>` : p ? (p.ok ? h`<span class="badge ok"><span class="dot"></span>${t("Connected · {files}, {size} · {seconds}s", { files: tn("{n} file", "{n} files", p.files), size: bytes(p.size), seconds: p.seconds })}</span>` : h`<span class="badge error" title="${p.error}"><span class="dot"></span>${p.error.slice(0, 120)}</span>`) : ""}`;
  }

  async function runTest() {
    st.testing = true;
    draw();
    try {
      st.preview = await api("/api/sources/preview", { method: "POST", body: { path: sourcePath(), ssh: sshBody() } });
    } catch (e) {
      st.preview = { ok: false, error: e.message };
    }
    st.previewFor = sourcePath();
    st.testing = false;
    draw();
  }

  function excludedSize() {
    const p = st.preview;
    if (!p?.ok) return 0;
    return p.dirs.filter((d) => isDirExcluded(d.path) && !isDirExcluded(parentOf(d.path))).reduce((a, d) => a + d.size, 0);
  }
  const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const dirPattern = (p) => `/${p}/`;
  const isDirExcluded = (p) => !!p && (st.exclude.includes(dirPattern(p)) || st.exclude.includes(`${p.split("/").pop()}/`) || isDirExcluded(parentOf(p)));

  function cmdWhat() {
    const c = st.cmd;
    const card = (k) => h`<button type="button" class="card choice ${c.preset === k ? "on" : ""}" data-preset-kind="${k}"><span class="choice-ic">${icon(DUMPS[k].icon)}</span><span style="flex:1;text-align:left"><b>${DUMPS[k].label}</b><span class="muted">${DUMPS[k].sub}</span></span><span class="radio"></span></button>`;
    return h`<div class="card pad" style="margin-bottom:20px"><h3 style="margin:0 0 14px">${t("What to dump")}</h3><div class="grid preset-cards">${Object.keys(DUMPS).map(card)}</div></div>
      <div class="grid what-grid">
        <div class="stack" style="gap:20px;min-width:0">${dumpFields()}${hooksSection()}</div>
        <div class="stack" style="gap:20px;min-width:0" id="cmd-right">${allowCard()}${testCard()}</div>
      </div>`;
  }

  function dumpFields() {
    const c = st.cmd;
    const d = DUMPS[c.preset];
    const where = placeName();
    const err = specError();
    const fieldErr = () => (showErr() && err ? h`<span class="hint" style="color:var(--danger)">${err}</span>` : "");
    let body;
    if (c.preset === "postgres" || c.preset === "mysql") {
      const conts = st.contFor === sourcePath() ? st.cont : null;
      const list = conts?.ok ? conts.containers : [];
      const fits = list.filter((x) => d.image.test(x.image));
      const others = list.filter((x) => !d.image.test(x.image));
      const contField = c.mode === "host" ? ""
        : !conts?.ok || st.contTyped || !list.length
          ? h`<div class="field"><label for="f-container">${t("Container")}</label><input class="input big mono" id="f-container" value="${c.container}" placeholder="gitea-db" spellcheck="false" />${conts && !conts.ok ? h`<div class="notice warn" style="margin-top:8px">${icon("triangle-alert")}<div><b>${t("Cannot list containers on {host}", { host: placeName() })}</b><div class="mono small" style="overflow-wrap:anywhere">${conts.error ?? ""}</div><div class="small">${t("Type the container name instead.")}</div></div></div>` : list.length ? h`<span class="hint"><button type="button" class="link-btn" id="pick-container">${t("Pick from the list")}</button></span>` : ""}</div>`
          : h`<div class="field"><label for="f-container-sel">${t("Container")}</label><select class="input big" id="f-container-sel" data-search="${t("Search containers…")}">
              <option value="" ${!c.container ? raw("selected") : ""}>${t("Choose…")}</option>
              ${fits.length ? h`<optgroup label="${d.label}">${fits.map((x) => h`<option value="${x.name}" data-icon="box" data-meta="${x.image}" ${x.name === c.container ? raw("selected") : ""}>${x.name}</option>`)}</optgroup>` : ""}
              ${others.length ? h`<optgroup label="${t("Other containers")}">${others.map((x) => h`<option value="${x.name}" data-icon="box" data-meta="${x.image}" ${x.name === c.container ? raw("selected") : ""}>${x.name}</option>`)}</optgroup>` : ""}
              <option value="__type">${t("Type a name…")}</option></select></div>`;
      const dbField = st.dbTyped || c.db === "" && !st.defaultsFor
        ? h`<div class="field"><label for="f-db">${t("Database")}</label><input class="input big mono" id="f-db" value="${c.db === "all" ? "" : c.db}" placeholder="gitea" spellcheck="false" /><span class="hint"><button type="button" class="link-btn" id="db-all">${t("All databases")}</button></span></div>`
        : h`<div class="field"><label for="f-db-sel">${t("Database")}</label><select class="input big mono" id="f-db-sel">
            ${c.db && c.db !== "all" ? h`<option value="${c.db}" selected>${c.db}</option>` : ""}
            <option value="all" ${c.db === "all" ? raw("selected") : ""}>${t("All databases")}</option>
            <option value="__type">${t("Type a name…")}</option></select></div>`;
      body = h`<div class="seg wide" id="dump-mode">${[["docker", "box", t("In a Docker container")], ["host", "server", t("Installed on the host")]].map(([v, ic, l]) => h`<button type="button" data-mode="${v}" class="${c.mode === v ? "on" : ""}">${icon(ic)}${l}</button>`)}</div>
        <div class="grid dump-row" style="grid-template-columns:${c.mode === "host" ? "1fr 1fr" : "minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr)"}">
          ${contField}${dbField}
          <div class="field"><label for="f-dbuser">${t("User")}</label><input class="input big mono" id="f-dbuser" value="${c.user}" placeholder="${c.preset === "postgres" ? "postgres" : "root"}" spellcheck="false" /></div>
        </div>
        <span id="spec-err">${fieldErr()}</span>
        ${c.mode === "docker" && st.defaultsFor ? h`<span class="hint muted small">${t("Database and User are filled from the container.")}</span>` : ""}
        ${st.runOn === "client" ? h`<div id="client-pw">${clientPassword()}</div>` : h`<div class="field"><label for="f-dbpass">${t("Password")} <span class="muted">${t("optional")}</span></label>
          <div class="input-wrap"><input class="input big" id="f-dbpass" type="${st.showPw ? "text" : "password"}" value="${st.password}" autocomplete="new-password" placeholder="${st.passwordSet && !st.clearPassword ? t("Saved. Type to replace it") : c.mode === "docker" ? t("Usually not needed inside the container") : t("Not needed for a local socket")}" /><button type="button" class="suffix icon-btn" id="pw-eye" aria-label="${st.showPw ? t("Hide") : t("Show")}">${icon(st.showPw ? "eye-off" : "eye")}</button></div>
          <span class="hint">${t("Arca passes it as {var}, never in the command, and does not show it again.", { var: d.pw })}${st.passwordSet && !st.clearPassword && !st.password ? h` <button type="button" class="link-btn" id="pw-clear">${t("Remove the saved password")}</button>` : ""}</span></div>`}`;
    } else if (c.preset === "sqlite") {
      body = h`<div class="field"><label for="f-dbfile">${t("Database file")}</label><input class="input big mono" id="f-dbfile" value="${c.file}" placeholder="/srv/app/data.db" spellcheck="false" /><span id="spec-err">${fieldErr()}</span><span class="hint">${t("Opened read-only: sqlite3 must be installed where the command runs.")}</span></div>`;
    } else {
      body = h`<div class="field"><label for="f-command">${t("Command")}</label><input class="input big mono" id="f-command" value="${c.command}" placeholder="mongodump --archive" spellcheck="false" />
          <span class="hint" id="cmd-hint">${cmdHint()}</span></div>
        <div id="cmd-warns" style="display:contents">${cmdWarns()}</div>
        ${c.from ? h`<div><button type="button" class="btn ghost sm" id="back-preset">${icon("chevron-left")}${t("Back to {preset}", { preset: DUMPS[c.from].label })}</button></div>` : ""}`;
    }
    return h`<div class="card pad stack">
      <h3 style="margin:0">${c.preset === "custom" ? t("Command on {host}", { host: where }) : t("{preset} on {host}", { preset: d.label, host: where })}</h3>
      ${body}
      ${c.preset !== "custom" ? h`<div class="field"><div style="display:flex;align-items:center;gap:8px"><label style="margin:0">${t("Command")}</label><span class="muted small grow">${t("built from the fields above")}</span><button type="button" class="btn ghost sm" id="edit-command">${icon("pencil")}${t("Edit command")}</button></div>
        <div class="code wrap" style="padding-right:56px" id="cmd-line">${commandLine()}<button class="btn ghost sm icon copy" data-copy-line aria-label="${t("Copy")}">${icon("copy")}</button></div>
        <span class="hint">${t("Plain SQL: Arca compresses it and stores only changes.")}</span></div>` : ""}
      <div class="grid limits-row">
        <div class="field"><label for="f-filename">${t("File name")}</label><input class="input big mono" id="f-filename" value="${fileName()}" spellcheck="false" /><span class="hint">${t("Keep it the same every day.")}</span></div>
        <div class="field"><label for="f-timeout">${t("Timeout")}</label><div class="unit-field"><input class="input big mono" id="f-timeout" value="${c.timeoutVal}" inputmode="numeric" /><select class="input big" id="f-timeout-unit" aria-label="${t("Unit")}">${[["min", t("min")], ["h", t("h")]].map(([v, l]) => h`<option value="${v}" ${c.timeoutUnit === v ? raw("selected") : ""}>${l}</option>`)}</select></div></div>
        <div class="field"><label for="f-minsize">${t("Fail if smaller than")}</label><div class="unit-field"><input class="input big mono" id="f-minsize" value="${c.minVal}" inputmode="decimal" /><select class="input big" id="f-minsize-unit" aria-label="${t("Unit")}">${["KiB", "MiB"].map((v) => h`<option value="${v}" ${c.minUnit === v ? raw("selected") : ""}>${v}</option>`)}</select></div></div>
      </div>
    </div>`;
  }

  /** Under the custom command: its error or the hint, then the warnings. Updated while typing, without a redraw. */
  const cmdHint = () => (specError() && st.cmd.command.trim() ? h`<span style="color:var(--danger)">${specError()}</span>` : t("One line. What it prints to stdout is saved; stderr is shown when it fails."));
  const cmdWarns = () => customWarnings(st.cmd.command).map((w) => h`<div class="notice warn soft">${icon("triangle-alert")}<div>${w}</div></div>`);

  function customWarnings(cmd) {
    const w = [];
    if (/\b(gzip|zstd|xz|bzip2|lz4)\b|\s-Fc\b|--format[= ]c/.test(cmd)) w.push(t("Compressed output defeats deduplication: every dump is stored in full. Arca compresses the chunks itself."));
    if (cmd.includes("|")) w.push(t("With a pipe, a failure of the first command can be lost. Arca runs the command with pipefail where bash exists."));
    return w;
  }

  /**
   * A database password on a client stays on that machine: a file of its own, named in client.json. The server
   * never gets it, so the wizard only says how, and whether the client has one for this dump target (one per host or
   * container, whatever the database).
   */
  function clientPassword() {
    const target = dumpTargetText();
    const fresh = st.allowedFor === lineKey() && st.allowed?.ok ? st.allowed.results.find((r) => r.what === target) : null;
    const file = `/etc/arca/${st.name.trim() || "db"}.pass`;
    const make = `sudo sh -c 'umask 077; cat > ${file}'`;
    const line = `"dumpPasswords": { "${target}": "${file}" }`;
    const entry = `"${target}": "${file}"`;
    const restart = "sudo systemctl restart arca-client";
    const copyCode = (x) => h`<div class="code wrap" style="padding-right:56px">${x}<button type="button" class="btn ghost sm icon copy" data-copy="${x}" aria-label="${t("Copy")}">${icon("copy")}</button></div>`;
    return h`<div class="field"><label>${t("Password")} <span class="muted">${t("optional")}</span></label>
      ${fresh?.password ? h`<span class="hint">${icon("circle-check", "ok-ic")} ${t("{host} has a password file for {target}: one for every database there. Arca passes it as {var}; the server never sees it.", { host: placeName(), target, var: st.cmd.preset === "postgres" ? "PGPASSWORD" : "MYSQL_PWD" })}</span>`
        : h`<span class="hint">${t("Usually not needed: the client logs in as its own local user. If the database asks for one, keep it on {host}, not here.", { host: placeName() })}</span>`}
      <details class="small" ${fresh && !fresh.password && st.test?.result?.advice?.includes("password") ? raw("open") : ""}><summary class="muted">${fresh?.password ? t("Change it") : t("Set a password on the client")}</summary>
        <div class="stack" style="gap:8px;margin-top:8px">
          <div>${ht("1. On {host}, save it in a file only root can read. Type the password, press Enter, then Ctrl-D:", { host: h`<b>${placeName()}</b>` })}</div>
          ${copyCode(make)}
          <div>${ht("2. Add this key to {file}:", { file: h`<span class="mono">/etc/arca/client.json</span>` })}</div>
          ${copyCode(line)}
          <div>${ht("If {key} is already there, add only this line inside it (a comma between entries):", { key: h`<span class="mono">dumpPasswords</span>` })}</div>
          ${copyCode(entry)}
          <div>${t("3. Restart the client, then test again:")}</div>
          ${copyCode(restart)}
          <span class="hint">${t("The password stays out of the command, the process list, the server and its logs. Arca refuses a file that others can read.")}</span>
        </div></details></div>`;
  }

  /** "1. Allow it": the authorized_keys line (SSH) or the allow lists in client.json (client). */
  function allowCard() {
    if (st.runOn === "local") return "";
    const host = placeName();
    const target = dumpTargetText();
    const allowed = st.allowedFor === lineKey() && st.allowed?.ok && st.allowed.results.length && st.allowed.results.every((r) => r.allowed);
    const denied = st.allowedFor === lineKey() && st.allowed?.ok ? st.allowed.results.filter((r) => !r.allowed) : [];
    const what = st.cmd.preset === "custom" ? t("{host} allows this command", { host }) : st.cmd.preset !== "sqlite" && container() === "@host" ? t("Dumps on the host are allowed") : t("Dumps of {target} are allowed", { target: st.cmd.preset === "sqlite" ? st.cmd.file : container() });
    if (allowed && !st.showLine)
      return h`<div class="card pad" style="display:flex;align-items:center;gap:10px">${icon("circle-check", "ok-ic")}<span style="flex:1">${what}</span><button type="button" class="btn ghost sm" id="show-line">${icon("chevron-down")}${t("Show line")}</button></div>`;
    if (st.runOn === "client") {
      const snippet = clientSnippet();
      const restart = "sudo systemctl restart arca-client";
      return h`<div class="card pad stack"><div><h3 style="margin:0">${t("1. Allow it on {host}", { host })}</h3>${denied.length ? "" : h`<div class="muted small">${t("A client runs only the dumps and commands its own config allows.")}</div>`}</div>
        ${denied.length ? h`<div class="notice warn soft">${icon("shield")}<div><b>${st.cmd.preset === "custom" ? t("This client does not allow this command yet") : t("This client does not allow this dump yet")}</b><div class="small">${t("Only the machine itself can allow it. Arca cannot turn this on from here.")}</div></div></div>` : ""}
        <div class="small">${ht("Set these lists in {file} on {host}:", { file: h`<span class="mono">/etc/arca/client.json</span>`, host })}</div>
        ${clientCode(snippet)}
        <span class="hint">${st.cmd.preset === "custom" ? t("The command must match character for character.") : t("Covers any database and user of this container, so changing Database or User does not change the file.")}</span>
        <div class="small">${t("Then restart the client:")}</div>
        <div class="code" style="padding-right:56px">${restart}<button class="btn ghost sm icon copy" data-copy="${restart}" aria-label="${t("Copy")}">${icon("copy")}</button></div>
        ${checkRow(denied)}</div>`;
    }
    const l = st.lineFor === lineKey() ? st.line : null;
    return h`<div class="card pad stack"><div><h3 style="margin:0">${t("1. Allow it on {host}", { host })}</h3><div class="muted small">${t("Over SSH Arca can only do what authorized_keys there allows.")}</div></div>
      <div class="small"><b>${t("Replace the arca-src line with this one")}</b></div>
      <div class="code" style="padding-right:56px">${l ? l.line : t("Loading…")}${l ? h`<button class="btn ghost sm icon copy" data-copy="${l.line}" aria-label="${t("Copy")}">${icon("copy")}</button>` : ""}</div>
      ${l ? h`<span class="hint">${ht("In {file} on {host}. sshd uses the first line of a key, so replace the old one.", { file: h`<span class="mono">~${st.user || "root"}/.ssh/authorized_keys</span>`, host })}</span>${allowList(l)}` : ""}
      ${l && st.cmd.preset !== "custom" && st.cmd.preset !== "sqlite" ? h`<span class="hint">${t("Covers any database and user of this container, so changing Database or User does not change the line.")}</span>` : ""}
      ${l ? dockerNote(l) : ""}
      ${checkRow(denied)}</div>`;
  }

  /** The client.json lists in a code block; they replace the keys there, so they carry the other sources' entries. */
  function clientCode(snippet) {
    if (!snippet) return h`<div class="code wrap">${t("Loading…")}</div>`;
    const others = (st.clientAllow?.allows ?? []).filter((a) => a.source !== (editing || "new")).map((a) => a.source);
    return h`<div class="code wrap" style="padding-right:56px">${snippet}<button class="btn ghost sm icon copy" data-copy="${snippet}" aria-label="${t("Copy")}">${icon("copy")}</button></div>
      ${others.length ? h`<span class="hint">${t("The lists include what the other sources of this client need: {sources}.", { sources: [...new Set(others)].join(", ") })}</span>` : ""}`;
  }

  function dockerNote(l) {
    if (!l.docker.needed) return "";
    if (!l.docker.first) return h`<span class="hint">${t("arca-src already has Docker access there.")}</span>`;
    const cmd = `sudo usermod -aG docker ${st.user || "arca-src"}`;
    return h`<div class="notice warn soft">${icon("shield")}<div><b>${t("The docker group gives {user} root-level access to this host", { user: st.user || "arca-src" })}</b><div class="small">${t("The line in authorized_keys is what keeps its SSH key to these commands.")}</div></div></div>
      <div class="code" style="padding-right:56px">${cmd}<button class="btn ghost sm icon copy" data-copy="${cmd}" aria-label="${t("Copy")}">${icon("copy")}</button></div>`;
  }

  /** Check: asks arca-src or the client whether it allows the commands; runs nothing. */
  function checkRow(denied) {
    const fresh = st.allowedFor === lineKey() ? st.allowed : null;
    return h`<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" class="btn secondary sm" id="check-allow">${icon(fresh === "running" ? "loader-circle" : "shield-check", fresh === "running" ? "spin" : "")}${t("Check")}</button>
      ${fresh === "running" ? h`<span class="muted small">${t("Asking {host}…", { host: placeName() })}</span>`
        : !fresh ? h`<span class="muted small">${t("Not checked yet · does not run the commands")}</span>`
        : !fresh.ok ? h`<span class="small" style="color:var(--danger)">${fresh.error}</span>`
        : denied.length ? h`<span class="small" style="color:var(--danger)">${t("Does not allow {what}", { what: denied.map((d) => d.what).join(", ") })}</span>`
        : h`<span class="small" style="color:var(--ok)">${icon("circle-check")} ${t("Allowed")}</span>`}</div>`;
  }

  /** "0:12 · 3.4 MiB received" while a test runs. */
  function testProgressText() {
    const p = st.testProgress ?? { bytes: 0, seconds: 0 };
    const sec = Math.floor(p.seconds);
    const time = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    return p.bytes ? t("{time} · {size} received", { time, size: bytes(p.bytes) }) : t("{time} · no output yet", { time });
  }

  function testCard() {
    const r = st.testFor === testKey() ? st.test : null;
    const res = r?.result;
    const n = st.runOn === "local" ? "" : "2. ";
    let out;
    if (st.testRunning) out = h`<div class="test-box">${icon("loader-circle", "spin")}<div><b>${t("Running the command…")}</b><div class="mono small" id="test-progress" aria-live="off">${testProgressText()}</div><div class="muted small">${t("The whole dump runs once; nothing is saved. Cancel stops it where it runs.")}</div></div></div>`;
    else if (!r) out = h`<div class="test-box">${icon("circle-help")}<div><b>${t("Not tested yet")}</b><div class="muted small">${t("You will see the exit code, the size of the dump and its first lines here.")}</div></div></div>`;
    else if (!r.ok) out = h`<div class="notice danger">${icon("circle-x")}<div>${r.error}</div></div>`;
    else {
      const ok = !res.error;
      out = h`${ok ? h`<div class="notice ok">${icon("circle-check")}<div>${res.kind ? t("The command works and prints a {kind} dump", { kind: res.kind }) : t("The command works")}</div></div>`
          : h`<div class="notice danger">${icon("circle-x")}<div><b>${t("Failed: {error}", { error: res.error })}</b>${res.advice ? h`<div>${res.advice}</div>` : ""}</div></div>`}
        <div class="test-stats"><div><span class="muted small">${t("Exit code")}</span><b class="mono">${res.exitCode ?? "—"}</b></div><div><span class="muted small">${t("Output")}</span><b class="mono">${bytes(res.bytes)}</b></div><div><span class="muted small">${t("Took")}</span><b class="mono">${res.durationMs < 10000 ? t("{s}s", { s: (res.durationMs / 1000).toFixed(1) }) : duration(res.durationMs / 1000)}</b></div></div>
        ${res.bytes ? h`<div><b class="small">${t("Output")}</b> <span class="muted small">${res.binary ? t("binary · first 64 bytes") : t("first 8 lines of {n}", { n: num(res.lines) })}</span><pre class="code pre">${res.head}</pre></div>` : ""}
        <div><b class="small">${t("Errors (stderr)")}</b> ${res.stderr ? h`<pre class="code pre">${res.stderr}</pre>` : h`<span class="muted small">${t("none")}</span>`}</div>
        ${res.complete === true ? h`<div class="small">${icon("circle-check", "ok-ic")} ${t("Complete, ends with:")} <span class="mono">${closingLine()}</span></div>` : ""}`;
    }
    return h`<div class="card pad stack"><h3 style="margin:0">${n}${r ? t("Test") : t("Test it")}</h3>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">${st.testRunning ? h`<button type="button" class="btn secondary" id="cancel-test">${icon("x")}${t("Cancel")}</button>` : h`<button type="button" class="btn secondary" id="run-test" ${specError() || clientDenied() ? "disabled" : ""}>${icon("play")}${r ? t("Test again") : t("Test command")}</button>`}<span class="muted small" style="flex:1;min-width:160px">${clientDenied() ? t("Allow it on the client first") : t("Runs the whole command once. Nothing is saved.")}</span></div>
      ${st.test && st.testFor !== testKey() && !st.testRunning ? h`<div class="muted small">${icon("info")} ${t("Command changed, test again")}</div>` : ""}
      ${out}</div>`;
  }

  /** Before and after: for every type but an inbox. Empty, the section stays folded. */
  function hooksSection() {
    const hw = hookWhere();
    const set = hookList().length;
    const head = h`<button type="button" class="hooks-head" id="hooks-toggle" aria-expanded="${st.hooksOpen ? "true" : "false"}">${icon(st.hooksOpen ? "chevron-down" : "chevron-right")}<span><b>${t("Before and after")}</b><span class="muted small">${st.hooksOpen ? (hw === "ssh" ? t("Both commands run on {host} as {user}", { host: placeName(), user: st.user || "root" }) : hw === "client" ? t("Both commands run on {host}", { host: placeName() }) : t("Both commands run on {host}", { host: overview.server.host })) : set ? hookList().join(" · ") : t("Nothing set. Run a command around the backup, for example stop and start a container.")}</span></span></button>`;
    if (!st.hooksOpen) return h`<div class="card hooks">${head}</div>`;
    if (hw === "raw") return h`<div class="card hooks">${head}<div class="pad"><div class="notice info">${icon("info")}<div>${t("Before and after commands over SSH need the forced command arca-src: turn it on in Where.")}</div></div></div></div>`;
    const one = (k) => {
      const x = st.hooks[k];
      const seg = k === "before" ? [["stop", t("Stop the backup")], ["continue", t("Continue with a warning")]] : [["always", t("Always")], ["success", t("Only after success")]];
      const val = k === "before" ? x.onFail : x.when;
      return h`<div class="stack hook-col"><div style="display:flex;align-items:center;gap:8px">${icon(k === "before" ? "log-in" : "log-out")}<b class="grow">${k === "before" ? t("Before backup") : t("After backup")}</b>${x.command ? h`<button type="button" class="btn ghost sm" data-hook-clear="${k}">${icon("x")}${t("Clear")}</button>` : ""}</div>
        <div class="grid hook-row"><div class="field"><label for="f-hook-${k}">${t("Command")}</label><input class="input big mono" id="f-hook-${k}" value="${x.command}" placeholder="${k === "before" ? "docker stop app" : "docker start app"}" spellcheck="false" /></div>
          <div class="field"><label for="f-hook-${k}-t">${t("Timeout")}</label><div class="unit-field"><input class="input big mono" id="f-hook-${k}-t" value="${x.timeoutVal}" inputmode="numeric" /><select class="input big" id="f-hook-${k}-u" aria-label="${t("Unit")}">${[["s", t("s")], ["min", t("min")]].map(([v, l]) => h`<option value="${v}" ${x.timeoutUnit === v ? raw("selected") : ""}>${l}</option>`)}</select></div></div></div>
        <div class="field"><label>${k === "before" ? t("If it fails") : t("Run it")}</label><div class="seg wide">${seg.map(([v, l]) => h`<button type="button" data-hook-opt="${k}:${v}" class="${val === v ? "on" : ""}">${l}</button>`)}</div>
          <span class="hint">${k === "before" ? (x.onFail === "stop" ? t("No snapshot is made and the run ends with Error. The After command still runs.") : t("The backup goes on and the run ends with Warning.")) : x.when === "always" ? t("Also runs after a failed or cancelled backup. If it fails, the service may stay stopped: the run ends with Warning and you get an alert.") : t("Runs only when the backup worked.")}</span></div></div>`;
    };
    let allow = "";
    if (set && hw === "ssh") {
      const l = st.lineFor === lineKey() ? st.line : null;
      const old = !isCmd() && st.preview?.arcaSrc?.state === "old" && st.previewFor === sourcePath();
      allow = old
        ? h`<div class="notice warn">${icon("triangle-alert")}<div class="stack" style="gap:8px;min-width:0;flex:1"><b>${t("arca-src on {host} is too old for commands", { host: placeName() })}</b><div class="code wrap" style="padding-right:56px;background:var(--surface)">${key?.arcaSrc?.install ?? ""}<button class="btn ghost sm icon copy" data-copy="${key?.arcaSrc?.install ?? ""}" aria-label="${t("Copy")}">${icon("copy")}</button></div><div><button type="button" class="btn secondary sm" id="test">${icon("plug")}${t("Test again")}</button></div></div></div>`
        : isCmd() ? h`<div class="pad-x">${hookCheckRow()}<span class="hint">${t("The line in step 1 allows these commands too.")}</span></div>`
        : h`<div class="grid hooks-allow">${l?.docker?.first ? h`<div class="stack"><b>${t("1. Give arca-src access to Docker")}</b>${dockerNote(l)}</div>` : ""}
            <div class="stack"><b>${l?.docker?.first ? t("2. Allow both commands on {host}", { host: placeName() }) : t("Allow the commands on {host}", { host: placeName() })}</b>
              <div class="code" style="padding-right:56px">${l ? l.line : t("Loading…")}${l ? h`<button class="btn ghost sm icon copy" data-copy="${l.line}" aria-label="${t("Copy")}">${icon("copy")}</button>` : ""}</div>
              <span class="hint">${ht("Replace the arca-src line in {file}.", { file: h`<span class="mono">~${st.user || "root"}/.ssh/authorized_keys</span>` })}</span>${hookCheckRow()}</div></div>`;
    } else if (set && hw === "client") {
      allow = h`<div class="stack"><b>${t("Allow the commands on {host}", { host: placeName() })}</b>${clientCode(clientSnippet())}<span class="hint">${ht("Set these lists in {file} on the machine, then restart arca client.", { file: h`<span class="mono">/etc/arca/client.json</span>` })}</span>${hookCheckRow()}</div>`;
    }
    return h`<div class="card hooks">${head}
      <div class="grid hooks-body ${isCmd() ? "narrow" : ""}">${one("before")}${one("after")}</div>
      <div id="hooks-allow">${allow ? h`<div class="hooks-allow-wrap">${allow}</div>` : ""}</div>
      <div class="hooks-vars"><b class="small">${t("Variables for your commands")}</b>
        <span><span class="mono">ARCA_SOURCE</span> <span class="muted small">${t("source name")}</span></span>
        <span><span class="mono">ARCA_STATUS</span> <span class="muted small">${t("ok, warning, error · After only")}</span></span>
        <span><span class="mono">ARCA_SNAPSHOT</span> <span class="muted small">${t("id or empty · After only")}</span></span></div>
    </div>`;
  }

  function hookCheckRow() {
    const key2 = JSON.stringify([sourcePath(), hookList()]);
    const r = st.hookCheckFor === key2 ? st.hookCheck : null;
    const denied = r?.ok ? r.results.filter((x) => !x.allowed) : [];
    return h`<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" class="btn secondary sm" id="check-hooks">${icon(r === "running" ? "loader-circle" : "shield-check", r === "running" ? "spin" : "")}${t("Check")}</button>
      ${r === "running" ? h`<span class="muted small">${t("Asking {host}…", { host: placeName() })}</span>`
        : !r ? h`<span class="muted small">${t("Not checked yet · does not run the commands")}</span>`
        : !r.ok ? h`<span class="small" style="color:var(--danger)">${r.error}</span>`
        : denied.length ? h`<span class="small" style="color:var(--danger)">${t("Does not allow {what}", { what: denied.map((d) => d.what).join(", ") })}</span>`
        : h`<span class="small" style="color:var(--ok)">${icon("circle-check")} ${tn("{host} allows the command", "{host} allows both commands", r.results.length, { host: placeName() })}</span>`}</div>`;
  }

  function stepWhat() {
    if (isCmd()) return cmdWhat();
    const p = st.preview && st.previewFor === sourcePath() ? st.preview : null;
    const top = p?.ok ? p.dirs.filter((d) => !d.path.includes("/")) : [];
    return h`<div class="grid" style="grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);align-items:start">
      <div class="card">
        <div class="card-head" style="font-weight:400"><div><b style="font-weight:600;display:block">${t("Folders to back up")}</b><span class="path" style="max-width:100%">${sourcePath()}</span></div></div>
        ${!p ? h`<div class="empty-ok">${icon("info")}<span>${t("Read the folder to pick what to include.")} <button class="btn secondary sm" id="test">${icon("refresh-cw")}${t("Read folder")}</button></span></div>`
          : !p.ok ? h`<div class="notice danger" style="margin:16px 24px">${icon("triangle-alert")}<div>${p.error}</div></div>`
          : h`<div class="table-wrap"><table class="t"><thead><tr><th>${t("Folder")}</th><th>${t("State")}</th><th class="right">${t("Files")}</th><th class="right">${t("Size")}</th></tr></thead>
            <tbody>${rootRow(p, top)}${top.map((d) => dirRow(d, p, 0))}</tbody></table></div>
            <div class="list-row" style="border-top:1px solid var(--border)">${icon("info")}<span class="muted small">${t("Unchecking a folder adds it to Excludes. Files directly in the root are always included.")}</span></div>`}
      </div>
      ${excludesCard()}      </div></div>
      <div style="margin-top:20px">${hooksSection()}</div>`;
  }

  /** The source folder itself: checked when nothing under it is excluded, a dash when some is. */
  function rootRow(p, top) {
    const someEx = top.some((d) => isDirExcluded(d.path) || p.dirs.some((k) => parentOf(k.path) === d.path && st.exclude.includes(dirPattern(k.path))));
    const allEx = top.length > 0 && top.every((d) => isDirExcluded(d.path));
    return h`<tr class="tree-root"><td><label class="check" style="font-family:var(--font-mono);font-size:var(--text-sm)">
        <input type="checkbox" id="dir-root" ${!allEx ? raw("checked") : ""} ${someEx && !allEx ? raw('data-indet="1"') : ""} aria-label="${t("All folders")}" />${icon("folder")} ${sourcePath().replace(/^[a-z]+:\/\/[^/]*/, "") || "/"}</label></td>
      <td class="small">${allEx ? h`<span class="muted">${t("Only files in the root")}</span>` : someEx ? t("Partly included") : t("Included")}</td>
      <td class="num">${num(p.files)}</td><td class="num">${bytes(p.size)}</td></tr>`;
  }

  function dirRow(d, p, depth) {
    const ex = isDirExcluded(d.path);
    const parentEx = isDirExcluded(parentOf(d.path));
    const kids = depth === 0 ? p.dirs.filter((x) => parentOf(x.path) === d.path) : [];
    const someKidEx = kids.some((k) => st.exclude.includes(dirPattern(k.path)));
    // Folders with an excluded subfolder open by themselves; the rest open with their chevron.
    const open = kids.length && (st.openDirs?.has(d.path) ?? false) || someKidEx;
    return h`<tr><td style="padding-left:${24 + (depth + 1) * 24}px"><span class="tree-line">
        ${kids.length ? h`<button type="button" class="btn ghost icon sm tw" data-open-dir="${d.path}" aria-expanded="${open ? "true" : "false"}" aria-label="${open ? t("Collapse {name}", { name: d.path }) : t("Expand {name}", { name: d.path })}">${icon(open ? "chevron-down" : "chevron-right")}</button>` : h`<span class="tw"></span>`}
        <label class="check" style="font-family:var(--font-mono);font-size:var(--text-sm)">
        <input type="checkbox" data-dir="${d.path}" ${!ex ? raw("checked") : ""} ${parentEx ? raw("disabled") : ""} ${!ex && someKidEx ? raw('data-indet="1"') : ""} />${icon("folder")} ${d.path.split("/").pop()}${kids.length && !open ? h` <span class="muted small">${tn("{n} folder", "{n} folders", kids.length)}</span>` : ""}</label></span></td>
      <td class="small">${ex ? h`<span class="muted">${t("Excluded")}</span> <span class="mono small muted">${st.exclude.includes(dirPattern(d.path)) ? dirPattern(d.path) : ""}</span>` : someKidEx ? t("Partly included") : t("Included")}</td>
      <td class="num">${num(d.files)}</td><td class="num">${bytes(d.size)}</td></tr>
      ${open ? kids.map((k) => dirRow(k, p, 1)) : ""}`;
  }

  function stepWhen() {
    const timeAt = st.time;
    const modes = [
      ["hourly", t("Every hour"), t("On the hour, 24 runs a day"), "0 * * * *"],
      ["6h", t("Every 6 hours"), t("At 00:00, 06:00, 12:00 and 18:00"), "0 */6 * * *"],
      ["daily", t("Every day at…"), t("Once a day, at the time you pick"), null],
      ["weekly", t("Every week on…"), t("One day a week, at the time you pick"), null],
      ["manual", t("Manual only"), t("Only when you press Back up now, or through the API and MCP"), null],
      ["custom", t("Custom cron"), t("Write your own 5-field expression"), null],
    ];
    const on = (v) => st.schedMode === v;
    const extra = (v) =>
      v === "daily" && on(v) ? h`<input class="input mono sched-time" id="f-time" type="time" value="${timeAt}" aria-label="${t("Time")}" />`
      : v === "weekly" && on(v) ? h`<span class="sched-inline"><select class="input" id="f-day" aria-label="${t("Day")}">${[1, 2, 3, 4, 5, 6, 0].map((i) => h`<option value="${i}" ${String(i) === st.day ? raw("selected") : ""}>${DAYS[i]}</option>`)}</select><input class="input mono sched-time" id="f-time" type="time" value="${timeAt}" aria-label="${t("Time")}" /></span>`
      : null;
    const cronOf = (v, fixed) => fixed ?? (v === "daily" ? `${Number(timeAt.split(":")[1])} ${Number(timeAt.split(":")[0])} * * *` : v === "weekly" ? `${Number(timeAt.split(":")[1])} ${Number(timeAt.split(":")[0])} * * ${st.day}` : "");
    const r = overview.repos.find((x) => x.name === st.repo);
    return h`<div class="grid when-grid" style="grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);align-items:start">
      <div class="card pad stack"><div><h3 style="margin:0">${t("Schedule")}</h3><div class="muted small">${t("How often Arca backs up this source. You can change it later.")}</div></div>
        <div class="sched-cards" role="radiogroup" aria-label="${t("Schedule")}">${modes.map(([v, l, sub, fixed]) => h`<label class="sched-card ${on(v) ? "on" : ""}">
          <input type="radio" name="sched" data-sched="${v}" ${on(v) ? raw("checked") : ""} />
          <span class="grow"><b>${l}</b><span class="muted small">${sub}</span></span>
          ${extra(v) ? h`<span class="sched-ctl">${extra(v)}</span>` : (cronOf(v, fixed) ? h`<span class="mono small muted hide-phone">${cronOf(v, fixed)}</span>` : "")}</label>`)}</div>
        ${st.schedMode !== "manual" ? h`<div class="field" style="border-top:1px solid var(--border);padding-top:16px"><label for="f-cron" style="display:flex;justify-content:space-between;gap:8px"><span>${t("Cron expression")}</span><span class="mono small muted hide-phone">${t("minute hour day month weekday")}</span></label>
          <input class="input mono" id="f-cron" value="${st.schedMode === "custom" ? st.cron : schedule()}" placeholder="30 3 * * *" spellcheck="false" />
          <span class="hint" id="cron-said"></span>
          <span class="hint">${t("Times are the server's time ({zone}). Editing the expression switches the schedule to Custom cron.", { zone: overview.server.timeZone ?? t("local") })}</span></div>` : ""}
      </div>
      <div class="stack" style="gap:16px">
        <div class="card"><div class="card-head"><span>${t("Next 5 runs")}</span>${zoneTag()}</div><div id="next-runs">${st.schedMode === "manual" ? h`<div class="muted small" style="padding:16px 24px">${t("Only when you press Back up now, or through the API and MCP.")}</div>` : h`<div class="muted" style="padding:16px 24px">…</div>`}</div></div>
        ${r ? repoInfoCard(r) : ""}
      </div>
    </div>`;
  }

  /** The repository this source backs up to: what is in it and when it prunes. */
  function repoInfoCard(r) {
    const prune = r.schedules?.prune;
    return h`<div class="card pad"><div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">${t("Repository")}</h3><button type="button" class="btn ghost sm" data-go="0">${icon("pencil")}${t("Change")}</button></div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:10px">${icon("database")}<b>${r.name}</b><span class="tag">${repoKind(r.url)}</span></div>
      <div class="path" style="max-width:100%;margin:4px 0 12px">${r.url}</div>
      <dl class="kv">
        <dt>${t("Last check")}</dt><dd>${r.lastCheck ? h`${badge(r.lastCheck.status)} <span class="mono small">${rel(r.lastCheck.finished)}</span>` : h`<span class="muted">${t("never")}</span>`}</dd>
        <dt>${t("Prune")}</dt><dd class="small">${prune ? h`${cronText(prune)}${r.schedules.nextPrune ? h` · <span class="mono">${t("next {when}", { when: rel(r.schedules.nextPrune) })}</span>` : ""}` : t("Manual only")}</dd>
        <dt>${t("Snapshots")}</dt><dd class="mono">${r.stats ? num(r.stats.snapshots) : "—"}</dd>
      </dl>
      ${prune ? h`<p class="muted small" style="margin:12px 0 0">${t("A backup still running when the prune starts makes the prune wait.")}</p>` : ""}</div>`;
  }

  async function loadNextRuns() {
    const box = el.querySelector("#next-runs");
    const expr = schedule();
    if (!box || !expr) return;
    if (st.timeBad && (st.schedMode === "daily" || st.schedMode === "weekly"))
      return (box.innerHTML = h`<div class="err-text">${icon("triangle-alert")}<span>${t("Use HH:MM, e.g. 03:30")}</span></div>`.s);
    const r = await api(`/api/cron?expr=${encodeURIComponent(expr)}`).catch((e) => ({ valid: false, error: e.message, offline: e instanceof ApiError && !e.status }));
    if (r.offline) {
      // no answer is not a wrong cron: Next waits, and the check runs again once the connection is back
      if (st.schedMode === "custom" && expr === st.cron.trim()) st.cronCheck = { expr, pending: true, offline: true };
      refreshChrome();
      if (el.contains(box)) box.innerHTML = h`<div class="err-text" style="padding:16px 24px">${icon("unplug")}<span>${t("Could not check the schedule: no connection. It is checked again when the connection is back.")}</span></div>`.s;
      return;
    }
    if (!r.valid) r.error = cronProblem(r);
    if (st.schedMode === "custom" && expr === st.cron.trim()) {
      st.cronCheck = { expr, pending: false, error: r.valid ? null : r.error || t("not a valid schedule") };
      refreshChrome();
    }
    if (!el.contains(box)) return;
    const said = el.querySelector("#cron-said");
    if (said) said.innerHTML = r.valid ? h`<span style="color:var(--ok)">${icon("circle-check")}</span> ${cronText(expr)}`.s : "";
    box.innerHTML = r.valid
      ? h`${r.next.slice(0, 5).map((x) => h`<div class="list-row next-run"><span class="mono small grow">${new Date(x).toLocaleDateString(locale, { timeZone: zone, weekday: "short" })} ${stamp(Date.parse(x))}</span><span class="mono small muted">${rel(x)}</span></div>`)}`.s
      : h`<div class="err-text" style="padding:16px 24px">${icon("triangle-alert")}<span>${r.error}</span></div>`.s;
  }

  function stepKeep() {
    const daily = st.schedMode === "daily" || st.schedMode === "weekly";
    return h`<div class="grid" style="grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);align-items:start">
      <div class="card pad stack"><div><h3 style="margin:0">${t("Retention rules")}</h3><div class="muted small">${t("A snapshot stays if at least one rule keeps it.")}</div></div>
        <div class="seg wide" id="ret-preset">${[[isInbox() ? "inbox" : "default", t("Default")], ["everything", t("Keep everything")], ["minimal", t("Minimal")]].map(([v, l]) => h`<button type="button" data-rp="${v}" class="${st.retPreset === v ? "on" : ""}">${l}</button>`)}</div>
        ${(isInbox() ? INBOX_RET_KEYS : RET_KEYS).map(([k, l, sub]) => h`<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;border-top:1px solid var(--border);padding-top:12px">
          <div><div style="font-weight:500">${l}</div><div class="muted small">${sub}</div>${k === "hourly" && daily && st.retention.hourly ? h`<div class="small" style="color:var(--warn);margin-top:4px">${icon("triangle-alert")} ${st.schedMode === "weekly" ? tn("Rules count only periods that have a backup: with a weekly schedule this keeps the last {n} backup", "Rules count only periods that have a backup: with a weekly schedule this keeps the last {n} backups", st.retention.hourly) : tn("Rules count only periods that have a backup: with a daily schedule this keeps the last {n} backup", "Rules count only periods that have a backup: with a daily schedule this keeps the last {n} backups", st.retention.hourly)}</div>` : ""}</div>
          <div class="counter"><button type="button" class="btn secondary icon" data-dec="${k}" aria-label="${t("Less")}">−</button><span class="mono">${st.retention[k] ?? 0}</span><button type="button" class="btn secondary icon" data-inc="${k}" aria-label="${t("More")}">+</button></div></div>`)}
      </div>
      <div class="stack" style="gap:16px">
        <div class="card pad"><h3>${t("What stays after a year")}</h3><div id="ret-preview" class="muted">…</div></div>
        <div class="notice info">${icon("info")}<div>${t("Retention runs after each backup. Unused data is removed by the repository's prune.")}</div></div>
      </div></div>`;
  }

  async function loadRetention() {
    const box = el.querySelector("#ret-preview");
    if (!box) return;
    const expr = schedule();
    if (!Object.keys(st.retention).length) return (box.innerHTML = h`<span>${t("Every snapshot is kept until you forget it.")}</span>`.s);
    if (isInbox()) return (box.innerHTML = h`<span>${t("Uploads come when agents send them, so there is no forecast. Retention runs after each upload.")}</span>`.s);
    if (!expr) return (box.innerHTML = h`<span>${t("No schedule, so no forecast: retention applies to whatever backups you run.")}</span>`.s);
    const r = await api("/api/retention/preview", { method: "POST", body: { schedule: expr, retention: st.retention } }).catch(() => null);
    if (!r || !el.contains(box)) return;
    box.innerHTML = h`<div style="color:var(--text);font-size:var(--text-lg)">${ht("About {kept} snapshots kept out of {runs} runs in a year", { kept: h`<b class="mono">${num(r.kept)}</b>`, runs: num(r.runs) })}</div>
      ${keepTimeline(r.points ?? [])}
      ${keepPeriods(r.points ?? [])}
      <p class="muted small" style="margin:10px 0 0">${t("Forecast for {schedule}. Each rule counts only periods that have a backup.", { schedule: cronText(expr).toLowerCase() })}</p>`.s;
  }

  // The timeline stretches recent weeks so each snapshot there stays visible: last 7 days, then 5 weeks, then the rest.
  const SEG = [[0, 7, 0.4], [7, 35, 0.25], [35, 400, 0.35]];
  function ageX(age) {
    let x = 1;
    for (const [from, to, w] of SEG) {
      if (age <= to) return x - ((age - from) / (to - from)) * w;
      x -= w;
    }
    return 0;
  }
  const ago = (days) => {
    const d = new Date(Date.now() - days * 86400_000);
    return d.toLocaleDateString(locale, { timeZone: zone, month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
  };

  function keepTimeline(points) {
    if (!points.length) return "";
    const W = 640, H = 64, y = 30;
    const px = (age) => 8 + ageX(Math.min(age, 400)) * (W - 16);
    let svg = `<svg class="chart keep-tl" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t("Snapshots kept over the last year"))}">`;
    svg += `<line class="grid-l" x1="8" x2="${W - 8}" y1="${y + 8}" y2="${y + 8}"/>`;
    for (const [label, age] of [[t("Older"), 400], [t("Last 5 weeks"), 35], [t("Last 7 days"), 7]]) svg += `<text class="lg muted" x="${px(age)}" y="12">${esc(label)}</text>`;
    for (const age of [35, 7]) svg += `<line class="grid-l" x1="${px(age)}" x2="${px(age)}" y1="18" y2="${y + 12}"/>`;
    for (const p of points) {
      const only = p.reasons.length === 1 && p.reasons[0] === "yearly";
      svg += `<circle cx="${px(p.age).toFixed(1)}" cy="${y}" r="3.5" ${only ? 'fill="var(--surface)" stroke="var(--accent)" stroke-width="1.5"' : 'fill="var(--accent)"'}><title>${esc(ago(p.age))}: ${esc(p.reasons.join(", "))}</title></circle>`;
    }
    for (const [age, anchor] of [[Math.min(points.at(-1).age, 400), "start"], [35, "middle"], [7, "middle"], [0, "end"]]) svg += `<text x="${px(age)}" y="${H - 4}" text-anchor="${anchor}">${esc(age === 0 ? t("now") : ago(age))}</text>`;
    return raw(`<div style="margin-top:14px">${svg}</svg></div>`);
  }

  /** Periods of the year and the rules that keep the snapshots in them, youngest first. */
  function keepPeriods(points) {
    if (!points.length) return "";
    const names = { last: t("Keep last"), hourly: t("Hourly"), daily: t("Daily"), weekly: t("Weekly"), monthly: t("Monthly"), yearly: t("Yearly"), within: t("Within") };
    // A snapshot belongs to the finest rule that keeps it: recent ones to Keep last, old ones to Monthly or Yearly.
    const ORDER = ["last", "within", "hourly", "daily", "weekly", "monthly", "yearly"];
    const rows = [];
    for (const p of points) {
      const key = ORDER.find((k) => p.reasons.includes(k)) ?? p.reasons[0];
      const last = rows.at(-1);
      if (last?.key === key) Object.assign(last, { to: p.age, n: last.n + 1 });
      else rows.push({ key, reasons: [key], from: p.age, to: p.age, n: 1 });
    }
    const span = (r) => (r.from < 1 ? t("{date} – now", { date: ago(r.to) }) : ago(r.to) === ago(r.from) ? ago(r.from) : `${ago(r.to)} – ${ago(r.from)}`);
    return h`<div class="table-wrap" style="margin-top:12px"><table class="t"><thead><tr><th>${t("Period")}</th><th>${t("Kept by")}</th><th class="right">${t("Snapshots")}</th></tr></thead>
      <tbody>${rows.map((r) => h`<tr><td class="mono small nowrap">${span(r)}</td><td>${r.reasons.map((k) => names[k] ?? k).join(", ")}</td><td class="num">${num(r.n)}</td></tr>`)}</tbody></table></div>`;
  }

  function stepReview() {
    const ret = Object.entries(st.retention).filter(([, v]) => v).map(([k, v]) => (RET_SHORT[k] ? RET_SHORT[k](v) : `${v} ${k}`)).join(", ");
    const card = (title, step, rows) => h`<div class="card pad"><div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">${title}</h3><button type="button" class="btn ghost sm" data-go="${step}">${icon("pencil")}${t("Edit")}</button></div>
      <dl class="kv" style="margin-top:12px;grid-template-columns:140px 1fr">${rows.map(([k, v]) => h`<dt>${k}</dt><dd style="text-align:left">${v}</dd>`)}</dl></div>`;
    if (isInbox())
      return h`<div class="grid" style="grid-template-columns:1fr 1fr">
        ${card(t("Where"), 0, [[t("Name"), h`<b>${st.name}</b>`], [t("Type"), t("Inbox for agents")], [t("Repository"), st.repo], [t("Per upload"), t("{size}, {files}", { size: `${st.maxMiB} MiB`, files: tn("{n} file", "{n} files", Number(st.maxFiles), { n: num(Number(st.maxFiles)) }) })], [t("File types"), allowedExt().length ? h`<span class="mono">${allowedExt().map((x) => `.${x}`).join(" ")}</span>` : t("Any")]])}
        ${card(t("Keep"), 3, [[t("Rules"), ret || t("Keep everything")], [t("Runs"), t("On upload, no schedule")]])}
      </div>`;
    const hooksRows = [
      ...(st.hooks.before.command.trim() ? [[t("Before"), h`<span class="mono small">${st.hooks.before.command}</span> <span class="muted small">· ${st.hooks.before.onFail === "stop" ? t("stops the backup if it fails") : t("a warning if it fails")}</span>`]] : []),
      ...(st.hooks.after.command.trim() ? [[t("After"), h`<span class="mono small">${st.hooks.after.command}</span> <span class="muted small">· ${st.hooks.after.when === "always" ? t("always") : t("only after success")}</span>`]] : []),
    ];
    const hooksCard = hooksRows.length ? card(t("Before and after"), 1, hooksRows) : "";
    if (isCmd()) {
      const tr = st.testFor === testKey() ? st.test : null;
      const testState = testOk() ? h`<span style="color:var(--ok)">${icon("circle-check")} ${t("Passed {ago}: {size}", { ago: rel(new Date(st.testAt).toISOString()), size: bytes(tr.result.bytes) })}</span>`
        : tr ? h`<span style="color:var(--danger)">${t("Last test failed {ago}: {error}", { ago: rel(new Date(st.testAt).toISOString()), error: tr.result?.error ?? tr.error })}</span>`
        : unchangedEdit() ? null : editing ? h`<span class="muted">${t("Not tested after this edit")}</span>` : h`<span class="muted">${t("Not tested")}</span>`;
      return h`<div class="grid" style="grid-template-columns:1fr 1fr">
        ${card(t("Where"), 0, [[t("Name"), h`<b>${st.name}</b>`], [t("Type"), t("Database / command")], [t("Runs on"), h`<span class="mono small">${st.runOn === "ssh" ? sshHost() : placeName()}</span>`], [t("Repository"), st.repo]])}
        ${card(t("What"), 1, [
          [t("Dump"), st.cmd.preset === "custom" ? t("Custom command") : DUMPS[st.cmd.preset].label],
          [t("Command"), h`<span class="mono small">${commandLine()}</span>`],
          [t("File"), h`<span class="mono small">${fileName()}</span>`],
          ...(st.cmd.preset === "postgres" || st.cmd.preset === "mysql" ? [[t("Password"), st.runOn === "client" ? t("Kept on the client, if needed") : st.password ? t("New, saved on create") : st.passwordSet && !st.clearPassword ? t("Saved") : t("None")]] : []),
          [t("Limits"), t("{time} · fails below {size}", { time: `${st.cmd.timeoutVal} ${st.cmd.timeoutUnit}`, size: `${st.cmd.minVal} ${st.cmd.minUnit}` })],
          ...(testState ? [[t("Test"), testState]] : []),
        ])}
        ${hooksCard}
        ${card(t("When"), 2, [[t("Runs"), cronText(schedule())], ...(schedule() ? [["Cron", h`<span class="mono">${schedule()}</span>`]] : [])])}
        ${card(t("Keep"), 3, [[t("Rules"), ret || t("Keep everything")]])}
      </div>`;
    }
    const p = st.preview?.ok && st.previewFor === sourcePath() ? st.preview : null;
    const top = p ? p.dirs.filter((d) => !d.path.includes("/")) : [];
    const kept = top.filter((d) => !isDirExcluded(d.path));
    return h`${unreadable() ? h`<div class="notice danger" id="rv-unreadable" style="margin-bottom:16px">${icon("triangle-alert")}<div class="grow">${t("Arca could not read this folder: {error}", { error: st.preview.error })}<div class="muted small">${t("Backups of it will fail until it can be read. Check the path on What.")}</div></div><button type="button" class="btn secondary sm" data-go="1">${icon("arrow-left")}${t("Back to What")}</button></div>` : ""}
    <div class="grid" style="grid-template-columns:1fr 1fr">
      ${card(t("Where"), 0, [[t("Name"), h`<b>${st.name}</b>`], [t("Path"), h`<span class="mono small">${sourcePath()}</span>`], ...(st.type === "ssh" ? [[t("Forced command"), st.forced ? h`<span class="tag">${t("On")}</span> <span class="muted small">${t("This key can only run Arca.")}</span>` : t("Off")]] : [])])}
      ${card(t("What"), 1, [
        ...(p ? [[t("Folders"), h`${t("{n} of {total}", { n: kept.length, total: top.length })}${kept.length && kept.length < top.length ? h`: <span class="mono small">${kept.map((d) => d.path).join(", ")}</span>` : ""}`], [t("Size"), h`<span class="mono">~${bytes(p.size - excludedSize())}</span>`]] : []),
        [t("Excludes"), st.exclude.length ? h`<span class="chips-row">${st.exclude.map((x) => h`<span class="tag">${x}</span>`)}</span>` : t("Nothing excluded")],
        ...(st.skipCaches || (st.oneFilesystem && st.type !== "ssh") ? [[t("Also skipped"), [st.skipCaches ? t("caches") : "", st.oneFilesystem && st.type !== "ssh" ? t("other file systems") : ""].filter(Boolean).join(", ")]] : []),
      ])}
      ${hooksCard}
      ${card(t("When"), 2, [[t("Runs"), cronText(schedule())], ...(schedule() ? [["Cron", h`<span class="mono">${schedule()}</span>`], [t("Next run"), h`<span class="mono" id="rv-next">…</span>`]] : [])])}
      ${card(t("Keep"), 3, [[t("Rules"), ret || t("Keep everything")]])}
    </div>
    ${repoReviewCard()}`;
  }

  /** Review: the repository the snapshots go to. */
  function repoReviewCard() {
    const r = overview.repos.find((x) => x.name === st.repo);
    if (!r) return "";
    return h`<div class="card pad" style="margin-top:16px"><div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">${t("Repository")}</h3><button type="button" class="btn ghost sm" data-go="0">${icon("pencil")}${t("Edit")}</button></div>
      <div class="rv-repo"><div><div class="muted small">${t("Name")}</div><div class="mono">${r.name}</div></div>
        <div style="min-width:0"><div class="muted small">${t("Address")}</div><div class="mono small" style="overflow-wrap:anywhere">${r.url}</div></div>
        <div><div class="muted small">${t("Stored")}</div><div class="mono small">${r.stats ? bytes(r.stats.stored) : "—"}${r.stats?.dedup ? ` · ${t("dedup {x}×", { x: r.stats.dedup })}` : ""}</div></div>
        <div><div class="muted small">${t("Last check")}</div><div>${r.lastCheck ? h`${badge(r.lastCheck.status)} <span class="mono small">${rel(r.lastCheck.finished)}</span>` : h`<span class="muted small">${t("never")}</span>`}</div></div></div></div>`;
  }

  async function loadReviewNext() {
    const box = el.querySelector("#rv-next");
    if (!box) return;
    const r = await api(`/api/cron?expr=${encodeURIComponent(schedule())}`).catch(() => null);
    if (el.contains(box)) box.textContent = r?.valid && r.next[0] ? `${stamp(Date.parse(r.next[0]))} · ${rel(r.next[0])}` : "—";
  }

  // ── events ──

  function bind() {
    const $ = (s) => el.querySelector(s);
    el.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => go(Number(b.dataset.go))));
    $("#back")?.addEventListener("click", () => go(flow()[pos() - 1]));
    $("#next")?.addEventListener("click", () => go(flow()[pos() + 1]));
    $("#save")?.addEventListener("click", saveSource);
    $("#remove")?.addEventListener("click", removeSource);
    el.querySelectorAll("[data-type]").forEach((b) => (b.onclick = () => {
      const was = st.type;
      st.type = b.dataset.type;
      if (!editing && (was === "inbox") !== isInbox()) {
        const p = isInbox() ? "inbox" : "default";
        Object.assign(st, { retPreset: p, retention: { ...RETENTION_PRESETS[p] } });
        if (isInbox() && !st.nameTouched) st.name = "";
      }
      autoName();
      draw();
      if (overSsh()) loadKey();
    }));
    const input = (id, fn) => $(id)?.addEventListener("input", (e) => {
      fn(e.target.value);
      autoName();
      const n = $("#f-name");
      if (n && !st.nameTouched) n.value = st.name;
      refreshChrome();
      if (st.type === "ssh" && st.step === 0) {
        refreshSshAllow();
        afterDraw(); // asks for the line of what is typed now
      }
    });
    input("#f-path", (v) => (st.path = v));
    input("#f-host", (v) => (st.host = v));
    input("#f-user", (v) => (st.user = v));
    input("#f-port", (v) => (st.port = v));
    input("#f-rpath", (v) => (st.rpath = v));
    input("#f-cpath", (v) => (st.cpath = v));
    input("#f-maxmib", (v) => (st.maxMiB = v.trim()));
    input("#f-maxfiles", (v) => (st.maxFiles = v.replace(/[\s_]/g, "")));
    input("#f-types", (v) => (st.types = v));
    input("#f-desc", (v) => (st.description = v));
    $("#f-client")?.addEventListener("change", (e) => {
      st.client = e.target.value;
      autoName();
      draw();
    });
    $("#f-name")?.addEventListener("input", (e) => {
      st.name = e.target.value.trim();
      st.nameTouched = true;
      refreshChrome();
    });
    $("#f-repo")?.addEventListener("change", (e) => {
      st.repo = e.target.value;
      draw();
    });
    $("#f-forced")?.addEventListener("change", (e) => {
      st.forced = e.target.checked;
      draw();
    });
    $("#test")?.addEventListener("click", runTest);
    // What
    el.querySelectorAll("[data-open-dir]").forEach((b) => (b.onclick = () => {
      st.openDirs ??= new Set();
      st.openDirs.has(b.dataset.openDir) ? st.openDirs.delete(b.dataset.openDir) : st.openDirs.add(b.dataset.openDir);
      draw();
      el.querySelector(`[data-open-dir="${CSS.escape(b.dataset.openDir)}"]`)?.focus();
    }));
    const root = $("#dir-root");
    if (root) {
      if (root.dataset.indet) root.indeterminate = true;
      // On: every folder back in. Off: every top folder out, files in the root stay.
      root.onchange = () => {
        const p = st.preview;
        const dirPats = new Set(p.dirs.map((d) => dirPattern(d.path)));
        st.exclude = st.exclude.filter((x) => !dirPats.has(x));
        if (!root.checked) st.exclude.push(...p.dirs.filter((d) => !d.path.includes("/")).map((d) => dirPattern(d.path)));
        draw();
        $("#dir-root")?.focus();
      };
    }
    el.querySelectorAll("input[data-dir]").forEach((c) => {
      if (c.dataset.indet) c.indeterminate = true;
      c.onchange = () => {
        const pat = dirPattern(c.dataset.dir);
        st.exclude = c.checked ? st.exclude.filter((x) => x !== pat) : [...new Set([...st.exclude, pat])];
        draw();
        el.querySelector(`input[data-dir="${CSS.escape(c.dataset.dir)}"]`)?.focus();
      };
    });
    bindExcludes();
    // When
    el.querySelectorAll("[data-sched]").forEach((b) => (b.onchange = () => {
      if (b.dataset.sched === "custom") st.cron = schedule() || st.cron;
      st.schedMode = b.dataset.sched;
      draw();
      el.querySelector(`[data-sched="${st.schedMode}"]`)?.focus();
    }));
    $("#f-time")?.addEventListener("change", (e) => {
      // The field's own check shows the error; a wrong or empty time keeps Next and Save off.
      const m = /^([01]?\d|2[0-3]):?([0-5]\d)$/.exec(e.target.value.trim());
      st.timeBad = !m;
      if (m) st.time = `${m[1].padStart(2, "0")}:${m[2]}`;
      if (m && $("#f-cron")) $("#f-cron").value = schedule();
      loadNextRuns();
      refreshChrome();
    });
    $("#f-day")?.addEventListener("change", (e) => {
      st.day = e.target.value;
      if ($("#f-cron")) $("#f-cron").value = schedule();
      loadNextRuns();
      refreshChrome();
    });
    $("#f-cron")?.addEventListener("input", (e) => {
      st.cron = e.target.value;
      // Writing the expression is choosing Custom cron; the field keeps its focus.
      if (st.schedMode !== "custom") {
        st.schedMode = "custom";
        el.querySelectorAll(".sched-card").forEach((c) => c.classList.toggle("on", c.querySelector("[data-sched]").dataset.sched === "custom"));
        el.querySelector('[data-sched="custom"]').checked = true;
        el.querySelectorAll(".sched-card .sched-time, .sched-card .sched-inline").forEach((x) => x.remove());
      }
      st.cronCheck = { expr: st.cron.trim(), pending: true };
      clearTimeout(cronTimer);
      cronTimer = setTimeout(loadNextRuns, 300);
      refreshChrome();
    });
    // Keep
    el.querySelectorAll("[data-rp]").forEach((b) => (b.onclick = () => ((st.retPreset = b.dataset.rp), (st.retention = { ...RETENTION_PRESETS[b.dataset.rp] }), draw())));
    const bump = (k, d) => {
      const v = Math.max(0, (st.retention[k] ?? 0) + d);
      if (v) st.retention[k] = v;
      else delete st.retention[k];
      st.retPreset = "custom";
      draw();
    };
    el.querySelectorAll("[data-inc]").forEach((b) => (b.onclick = () => bump(b.dataset.inc, 1)));
    el.querySelectorAll("[data-dec]").forEach((b) => (b.onclick = () => bump(b.dataset.dec, -1)));
    if (st.step === 2) loadNextRuns();
    if (st.step === 3) loadRetention();
    if (st.step === 4) loadReviewNext();
  }
  let cronTimer;

  /** Update the footer and the stepper without redrawing the form (keeps focus while typing). */
  function refreshChrome() {
    const nameIn = el.querySelector("#f-name");
    const nameErr = el.querySelector("#name-err");
    if (nameIn && nameErr) {
      const err = nameError();
      nameIn.classList.toggle("error", !!err);
      err ? nameIn.setAttribute("aria-invalid", "true") : nameIn.removeAttribute("aria-invalid");
      nameErr.hidden = !err;
      nameErr.textContent = err ?? "";
    }
    const foot = el.querySelector(".wiz-foot .grow");
    if (foot) foot.innerHTML = footSummary().s;
    const next = el.querySelector("#next");
    if (next) next.disabled = !canGo(flow()[pos() + 1]);
    const save = el.querySelector("#save");
    if (save) save.disabled = !canGo(last());
    el.querySelectorAll(".stepper [data-go]").forEach((b) => {
      const i = Number(b.dataset.go);
      b.disabled = i > st.step && !canGo(i);
    });
    const test = el.querySelector("#test");
    if (test) test.disabled = !where();
    const conn = el.querySelector("#connect");
    if (conn) conn.disabled = !where();
  }

  async function go(i) {
    if (!flow().includes(i) || (i > st.step && !canGo(i))) return;
    // forward: an entry of its own (Back returns); back with the stepper: this entry now holds that step
    if (i > st.step) historyPush({ arcaStep: i });
    else historyReplace({ ...(history.state ?? {}), arcaStep: i }, location.href);
    st.step = i;
    draw();
    window.scrollTo(0, 0);
    if (i === 1 && !isCmd() && !(st.preview && st.previewFor === sourcePath())) runTest();
  }

  async function loadKey() {
    if (key) return;
    try {
      key = await api("/api/ssh/key");
      if (st.step === 0) draw();
    } catch (e) {
      toastError(e);
    }
  }

  let saving = false;
  /** Create / Save: off while the request runs, so a second click cannot send it twice. */
  async function saveSource() {
    if (saving) return;
    saving = true; // also while the question below is open
    const btn = el.querySelector("#save");
    const label = btn?.innerHTML;
    if (unreadable()) {
      const ok = await modal({
        title: editing ? t("Save {name} anyway?", { name: st.name }) : t("Create {name} anyway?", { name: st.name }),
        body: h`<p style="margin:0">${t("Arca could not read {path}: {error}", { path: sourcePath(), error: st.preview.error })}</p><p class="muted" style="margin:8px 0 0">${t("Backups of it will fail until it can be read.")}</p>`,
        actions: [{ label: editing ? t("Save anyway") : t("Create anyway"), kind: "primary", value: true }],
      });
      if (!ok) return void (saving = false);
    }
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = h`${icon("loader-circle", "spin")}${editing ? t("Saving…") : t("Creating…")}`.s;
    }
    try {
      await (isInbox() ? saveInbox() : saveFolder());
    } finally {
      saving = false;
      if (btn && !finished && el.contains(btn)) {
        btn.innerHTML = label;
        btn.disabled = !canGo(last());
      }
    }
  }

  async function saveFolder() {
    const body = {
      name: st.name,
      path: sourcePath(),
      repo: st.repo,
      schedule: schedule() || undefined,
      exclude: isCmd() ? undefined : st.exclude,
      ...(isCmd() ? {} : { skipCaches: st.skipCaches, oneFilesystem: st.type !== "ssh" && st.oneFilesystem }),
      retention: st.retention,
      // a new SSH source uses the server's source key; an edited one keeps its own (the server keeps it)
      ssh: overSsh() ? { forced: isCmd() || st.forced, identity: editing ? undefined : key?.identity, sshOptions: ["StrictHostKeyChecking=accept-new"] } : undefined,
      hooks: hookBody(),
      ...(isCmd() ? { command: spec(), password: st.password || undefined, clearPassword: st.clearPassword || undefined } : {}),
    };
    if (overSsh() && !editing && !key) await loadKey(), (body.ssh.identity = key?.identity);
    try {
      if (editing) await api(`/api/sources/${encodeURIComponent(editing)}`, { method: "PUT", body });
      else await api("/api/sources", { method: "POST", body });
      finished = true;
      toast(editing ? t("Saved {name}", { name: st.name }) : t("Source {name} created", { name: st.name }), "ok");
      if (!editing && st.backupAfter !== false) {
        const r = await api(`/api/sources/${encodeURIComponent(st.name)}/backup`, { method: "POST" }).catch((e) => (toastError(e), null));
        if (r?.runId) return navigate(`runs/${r.runId}`);
      }
      navigate(`sources/${encodeURIComponent(st.name)}`);
    } catch (e) {
      toastError(e);
    }
  }

  async function saveInbox() {
    const body = {
      name: st.name,
      type: "inbox",
      repo: st.repo,
      retention: st.retention,
      description: st.description.trim() || undefined,
      inbox: { maxBytes: Math.round(Number(st.maxMiB) * MIB), maxFiles: Number(st.maxFiles), allowedExt: allowedExt() },
    };
    try {
      if (editing) await api(`/api/sources/${encodeURIComponent(editing)}`, { method: "PUT", body });
      else await api("/api/sources", { method: "POST", body });
    } catch (e) {
      return toastError(e);
    }
    finished = true;
    toast(editing ? t("Saved {name}", { name: st.name }) : t("Inbox {name} created", { name: st.name }), "ok");
    navigate(`sources/${encodeURIComponent(st.name)}`);
    if (!editing) {
      const { uploadToken } = await import("./inbox.js");
      await uploadToken(st.name);
    }
  }

  async function removeSource() {
    let mEl;
    const ok = await modal({
      title: t("Remove {name}?", { name: editing }),
      body: h`<p style="margin:0">${ht("Arca stops backing up this folder. {b}Its snapshots stay{bEnd} in {repo} until you forget them, and you can still browse and restore them.", { b: raw("<b>"), bEnd: raw("</b>"), repo: st.repo })}</p>
        <div class="field"><label for="confirm-name">${ht("Type {name} to confirm", { name: h`<b class="mono">${editing}</b>` })}</label><input class="input mono" id="confirm-name" autocomplete="off" /></div>`,
      actions: [{ label: t("Remove source"), kind: "danger", value: true }],
      onMount: (m) => {
        mEl = m;
        const btn = m.querySelector(".m-foot .btn.danger");
        btn.disabled = true;
        m.querySelector("#confirm-name").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== editing));
      },
    });
    if (!ok) return;
    try {
      await api(`/api/sources/${encodeURIComponent(editing)}`, { method: "DELETE" });
      finished = true;
      toast(t("{name} removed; its snapshots stay", { name: editing }), "ok");
      navigate("sources");
    } catch (e) {
      toastError(e);
    }
  }

  if (st.skipFor === "saved") st.skipFor = st.editKey = testKey();
  draw();
  if (overSsh()) loadKey();
  if (editing && new URLSearchParams(location.hash.split("?")[1] ?? "").get("remove")) removeSource();
  return () => {
    window.removeEventListener("popstate", onPop);
    offOnline();
  };
}
