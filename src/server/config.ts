/**
 * Server config (JSON). Example: config.example.json.
 *
 * Repository passwords are never written into the config: use `passwordFile` (a file with mode 600) or the
 * environment variable ARCA_PASSWORD_<NAME> (uppercase, `-` → `_`). API tokens are stored only as sha256 hashes.
 */
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { RetentionPolicy } from "../core/retention";
import { isS3Url, openBackend, type Backend } from "../backends";
import { parseS3Url } from "../backends/s3";
import { isWebdavUrl, normFingerprint, parseWebdavUrl } from "../backends/webdav";
import { Cron } from "./cron";
import { commandPlace, isClientSource, isInboxSource, isRemoteSource, openSource, parseClientUrl, type SshExtra } from "../sources";
import { checkDumpSpec, checkFileName, checkHooks, type CommandConf, type Hooks } from "../sources/command";
import { CHANNEL_TYPES, DEFAULT_EVENTS, EVENTS, type NotificationConf } from "./notify";

export interface RepoConf {
  url: string;
  passwordFile?: string;
  /** Prune schedule; defaults to Sundays at 04:30. "" disables it. */
  prune?: string;
  /** Check schedule; defaults to daily at 05:00, reading the data of 5% of packs. */
  check?: string;
  checkReadData?: number;
  /** For s3:// addresses: region, path-style addressing and the file with the keys ({"accessKeyId", "secretAccessKey"}). */
  s3?: { region?: string; pathStyle?: boolean; keysFile?: string };
  /**
   * For webdav:// addresses: the file with the login ({"username", "password"}, mode 600) and, for a server with its
   * own certificate, the pinned CA (a PEM file) or the SHA-256 fingerprint of its self-signed certificate.
   */
  webdav?: { keysFile?: string; caFile?: string; fingerprint?: string };
  /** Space you allow this repository, in bytes, where the storage cannot tell (S3): feeds "almost full". */
  softLimit?: number;
  /** Restore test: restore a sample of the newest snapshot of each source on a schedule and compare (off by default). */
  restoreTest?: RestoreTestConf;
  copy?: CopyConf;
}

export interface RestoreTestConf {
  enabled?: boolean;
  /** Default: monthly, on the 1st at 07:00. */
  schedule?: string;
  /** "sample" (default): random files up to `files` / `maxBytes` per source; "full": the whole newest snapshot. */
  mode?: "sample" | "full";
  files?: number;
  maxBytes?: number;
  /** "all" (default) or source names. */
  sources?: "all" | string[];
  /** Scratch folder (default <dataDir>/restore-test). */
  dir?: string;
}

/** Copies of this repository's snapshots in another one (src/core/copy.ts). */
export interface CopyConf {
  /** Name of the repository to copy to. */
  to: string;
  /** Cron; without it every backup and upload is followed by a copy. */
  schedule?: string;
  /** Only these sources; all when absent. */
  sources?: string[];
  /** Only snapshots made since then (ISO); all when absent. */
  since?: string;
  /** Retention of the copies in the target. Without it they are kept until someone forgets them there. */
  retention?: RetentionPolicy;
}

export interface SourceConf {
  /** Local directory, ssh://user@host[:port]/path or client://<client>/path (a machine running `arca client`). */
  path: string;
  /** For ssh://: key, forced arca-src command on the source, extra -o options. */
  ssh?: Pick<SshExtra, "identity" | "forced" | "sshOptions">;
  repo: string;
  schedule?: string;
  exclude?: string[];
  /** Leave out the contents of folders marked with CACHEDIR.TAG. Absent: off (new sources of the web UI and the API get it on). */
  skipCaches?: boolean;
  /** Do not enter other file systems mounted below the folder. Not for ssh://. */
  oneFilesystem?: boolean;
  tags?: string[];
  retention?: RetentionPolicy;
  owner?: string;
  /** For inbox://<name>: limits of one upload. */
  inbox?: InboxLimits;
  /** Free text shown under the name (inbox sources). */
  description?: string;
  /** A command source (database dump or any command): its output is one file of the snapshot. */
  command?: CommandConf;
  /** Commands before and after the backup, on the machine of the source. */
  hooks?: Hooks;
  /** "skip": the repository's restore test leaves this source out. Default "inherit". */
  restoreTest?: "inherit" | "skip";
}

export interface InboxLimits {
  /** Bytes per upload (default 512 MiB). */
  maxBytes?: number;
  /** Files per upload (default 10 000). */
  maxFiles?: number;
  /** Allowed file extensions without the dot, lowercase; absent means any. */
  allowedExt?: string[];
}

export const INBOX_DEFAULTS = { maxBytes: 512 * 1024 * 1024, maxFiles: 10_000 };

export interface TokenConf {
  name: string;
  sha256: string;
  /** A token that is not admin and has an owner reads only that owner's sources, snapshots and runs (server/owner.ts). */
  owner?: string;
  /**
   * What is allowed: read — browse; backup — run backup and check; restore — restore; admin — everything.
   * client — a machine running `arca client` (the token name is the client name); it allows only the
   * client API and cannot be combined with other scopes. inbox — upload new snapshots into the inbox
   * sources listed in `inbox` (nothing else: no reading, no deleting).
   */
  scopes: ("read" | "backup" | "restore" | "admin" | "client" | "inbox")[];
  /** Inbox sources an inbox token may upload into. */
  inbox?: string[];
  /** ISO times; a token past `expires` is refused. */
  created?: string;
  expires?: string;
}

export interface HeartbeatConf {
  /** File with the address: it holds a secret, so it is not in the config. */
  urlFile: string;
  /** Minutes between calls (DEFAULT_HEARTBEAT_MINUTES when unset). */
  everyMinutes?: number;
  /** Do not call while the last backup of any source is an error. */
  onlyWhenHealthy?: boolean;
}

export interface Config {
  listen: { host: string; port: number };
  /** How this server is labelled in the web UI and notifications; the host name when unset. */
  name?: string;
  /** IANA time zone schedules run in; the process's own (TZ) when unset. */
  timeZone?: string;
  /** How long "Keep me signed in" lasts, in days (30 when unset). */
  sessionDays?: number;
  /** Run the backups and checks missed while the server was off or asleep (on unless false). */
  catchUp?: boolean;
  /** An address called while the scheduler works, so that something else notices when the server dies. */
  heartbeat?: HeartbeatConf;
  dataDir: string;
  /** Directory the API/MCP may restore into (only into its subdirectories). */
  restoreRoot: string;
  tokens: TokenConf[];
  repos: Record<string, RepoConf>;
  sources: Record<string, SourceConf>;
  /** Where to tell about failures (see src/server/notify.ts). Secrets live in files, like repository passwords. */
  notifications: NotificationConf[];
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** Channel names are labels people read: "n8n — homelab alerts". */
export const CHANNEL_NAME = /^(?=.*\S)[^\/\x00-\x1f\x7f]{1,64}$/;

export function validateConfig(raw: any, baseDir: string): Config {
  const err = (m: string) => {
    throw new Error(`Config: ${m}`);
  };
  if (!raw || typeof raw !== "object") err("expected a JSON object");
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));
  const dataDir = abs(raw.dataDir ?? "data");
  const cfg: Config = {
    listen: { host: raw.listen?.host ?? "127.0.0.1", port: Number(raw.listen?.port ?? 7350) },
    dataDir,
    restoreRoot: abs(raw.restoreRoot ?? resolve(dataDir, "restore")),
    tokens: raw.tokens ?? [],
    repos: {},
    sources: {},
    notifications: [],
  };
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !/^[^\x00-\x1f\x7f]{1,64}$/.test(raw.name.trim()) ) err("name: 1 to 64 characters");
    cfg.name = raw.name.trim();
  }
  if (raw.timeZone !== undefined) {
    if (typeof raw.timeZone !== "string" || !validTimeZone(raw.timeZone)) err(`timeZone: unknown time zone "${raw.timeZone}"`);
    cfg.timeZone = raw.timeZone;
  }
  if (raw.sessionDays !== undefined) {
    const d = raw.sessionDays;
    if (!Number.isInteger(d) || d < 1 || d > 365) err("sessionDays: a whole number of days from 1 to 365");
    cfg.sessionDays = d;
  }
  if (raw.catchUp !== undefined) {
    if (typeof raw.catchUp !== "boolean") err("catchUp: true or false");
    cfg.catchUp = raw.catchUp;
  }
  if (raw.heartbeat !== undefined) {
    const hb = raw.heartbeat;
    if (!hb || typeof hb !== "object") err("heartbeat: an object");
    if (typeof hb.urlFile !== "string" || !hb.urlFile) err("heartbeat.urlFile: the file with the address is required (the address holds a secret, so it is not in the config)");
    if (hb.everyMinutes !== undefined && !(Number.isInteger(hb.everyMinutes) && hb.everyMinutes >= 1 && hb.everyMinutes <= 1440)) err("heartbeat.everyMinutes: a whole number of minutes from 1 to 1440");
    if (hb.onlyWhenHealthy !== undefined && typeof hb.onlyWhenHealthy !== "boolean") err("heartbeat.onlyWhenHealthy: true or false");
    cfg.heartbeat = { ...hb, urlFile: abs(hb.urlFile) };
  }
  if (typeof cfg.listen.host !== "string" || !cfg.listen.host) err("listen.host is required");
  if (!Number.isInteger(cfg.listen.port) || cfg.listen.port < 1 || cfg.listen.port > 65535) err("listen.port: 1 to 65535");
  for (const t of cfg.tokens) {
    if (!t.name || !/^[0-9a-f]{64}$/.test(t.sha256 ?? "")) err(`token ${t.name ?? "?"}: name and sha256 (64 hex) are required`);
    if (!Array.isArray(t.scopes) || t.scopes.length === 0) err(`token ${t.name}: scopes are required`);
    if (t.scopes.some((s: string) => !["read", "backup", "restore", "admin", "client", "inbox"].includes(s))) err(`token ${t.name}: unknown scope`);
    if (t.scopes.includes("client") && t.scopes.length > 1) err(`token ${t.name}: the client scope cannot be combined with others`);
    if (cfg.tokens.filter((x) => x.name === t.name).length > 1) err(`token name "${t.name}" is used twice`);
  }
  for (const [name, r] of Object.entries<any>(raw.repos ?? {})) {
    if (!NAME.test(name)) err(`invalid repository name "${name}"`);
    if (typeof r?.url !== "string") err(`repository ${name}: url is required`);
    for (const k of ["prune", "check"] as const) if (r[k]) new Cron(r[k]);
    if (isS3Url(r.url)) {
      parseS3Url(r.url);
      if (r.s3 !== undefined && (typeof r.s3 !== "object" || r.s3 === null)) err(`repository ${name}: s3 must be an object`);
    } else if (r.s3) err(`repository ${name}: s3 settings are only for s3:// addresses`);
    if (isWebdavUrl(r.url)) {
      try {
        parseWebdavUrl(r.url);
        if (r.webdav?.fingerprint) normFingerprint(r.webdav.fingerprint);
      } catch (e: any) {
        err(`repository ${name}: ${e.message}`);
      }
      if (r.webdav !== undefined && (typeof r.webdav !== "object" || r.webdav === null)) err(`repository ${name}: webdav must be an object`);
    } else if (r.webdav) err(`repository ${name}: webdav settings are only for webdav:// addresses`);
    if (r.softLimit !== undefined && !(Number(r.softLimit) > 0)) err(`repository ${name}: softLimit must be a positive number of bytes`);
    if (r.restoreTest !== undefined) {
      try {
        checkRestoreTest(r.restoreTest);
      } catch (e: any) {
        err(`repository ${name}: ${e.message}`);
      }
    }
    cfg.repos[name] = {
      ...r,
      passwordFile: r.passwordFile ? abs(r.passwordFile) : undefined,
      ...(r.s3 ? { s3: { ...r.s3, ...(r.s3.keysFile ? { keysFile: abs(r.s3.keysFile) } : {}) } } : {}),
      ...(r.webdav ? { webdav: { ...r.webdav, ...(r.webdav.keysFile ? { keysFile: abs(r.webdav.keysFile) } : {}), ...(r.webdav.caFile ? { caFile: abs(r.webdav.caFile) } : {}) } } : {}),
    };
  }
  for (const [name, r] of Object.entries(cfg.repos)) {
    if (r.copy === undefined) continue;
    try {
      checkCopy(r.copy, name, Object.keys(cfg.repos));
    } catch (e: any) {
      err(`repository ${name}: ${e.message}`);
    }
  }
  for (const [name, s] of Object.entries<any>(raw.sources ?? {})) {
    if (!NAME.test(name)) err(`invalid source name "${name}"`);
    if (typeof s?.path !== "string") err(`source ${name}: path is required`);
    if (!cfg.repos[s.repo]) err(`source ${name}: unknown repository "${s.repo}"`);
    if (s.schedule) new Cron(s.schedule);
    if (s.restoreTest !== undefined && s.restoreTest !== "inherit" && s.restoreTest !== "skip") err(`source ${name}: restoreTest is "inherit" or "skip"`);
    for (const k of ["skipCaches", "oneFilesystem"] as const) if (s[k] !== undefined && typeof s[k] !== "boolean") err(`source ${name}: ${k} is true or false`);
    if (s.oneFilesystem && s.path.startsWith("ssh://")) err(`source ${name}: oneFilesystem is for folders of the server and of clients, not over SSH`);
    const path = isRemoteSource(s.path) ? s.path : abs(s.path);
    if (isInboxSource(path)) {
      if (path !== `inbox://${name}`) err(`source ${name}: an inbox source has the path inbox://${name}`);
      if (s.schedule) err(`source ${name}: an inbox source has no schedule (agents upload when they want)`);
      const l = s.inbox ?? {};
      for (const k of ["maxBytes", "maxFiles"] as const)
        if (l[k] !== undefined && !(Number.isInteger(l[k]) && l[k] > 0)) err(`source ${name}: inbox.${k} must be a positive integer`);
      if (l.allowedExt !== undefined && (!Array.isArray(l.allowedExt) || l.allowedExt.some((x: unknown) => typeof x !== "string" || !/^[a-z0-9][a-z0-9.+_-]*$/.test(x))))
        err(`source ${name}: inbox.allowedExt is a list of lowercase extensions without the dot`);
    } else if (s.inbox) err(`source ${name}: inbox limits are only for inbox:// sources`);
    else if (s.command) {
      try {
        const place = commandPlace(path);
        if (place.kind === "ssh" && !s.ssh?.forced) err(`source ${name}: a command on an SSH host goes through the forced command arca-src (ssh.forced: true)`);
        checkDumpSpec(s.command);
        if (s.command.fileName !== undefined) checkFileName(s.command.fileName);
        for (const k of ["timeoutSec", "minBytes"] as const)
          if (s.command[k] !== undefined && !(Number.isInteger(s.command[k]) && s.command[k]! >= (k === "minBytes" ? 0 : 1))) err(`source ${name}: command.${k} must be a whole number`);
        if (place.kind === "client" && !path.endsWith("/")) err(`source ${name}: a command on a client is client://${place.client}/`);
        if (s.command.passwordFile && place.kind === "client") err(`source ${name}: a client keeps the password on its side (not supported yet)`);
      } catch (e: any) {
        err(`source ${name}: ${e?.message ?? e}`);
      }
    } else if (isClientSource(path)) parseClientUrl(path);
    else openSource(path, s.ssh); // validate the address
    if (s.hooks) {
      if (isInboxSource(path)) err(`source ${name}: an inbox has no hooks`);
      try {
        checkHooks(s.hooks);
      } catch (e: any) {
        err(`source ${name}: ${e?.message ?? e}`);
      }
      if (path.startsWith("ssh://") && !s.ssh?.forced) err(`source ${name}: hooks on an SSH host go through the forced command arca-src (ssh.forced: true)`);
    }
    cfg.sources[name] = {
      ...s,
      path: s.command ? s.path : path,
      ssh: s.ssh?.identity ? { ...s.ssh, identity: abs(s.ssh.identity) } : s.ssh,
      ...(s.command?.passwordFile ? { command: { ...s.command, passwordFile: abs(s.command.passwordFile) } } : {}),
    };
  }
  for (const t of cfg.tokens) {
    if (t.inbox !== undefined && (!Array.isArray(t.inbox) || t.inbox.some((x) => typeof x !== "string"))) err(`token ${t.name}: inbox is a list of source names`);
    if (t.inbox?.length && !t.scopes.includes("inbox")) err(`token ${t.name}: an inbox list needs the inbox scope`);
  }
  for (const n of raw.notifications ?? []) {
    const what = `notification ${n?.name ?? "?"}`;
    if (typeof n?.name !== "string" || !CHANNEL_NAME.test(n.name)) err(`invalid notification name "${n?.name}": 1–64 characters, no / or control characters`);
    if (cfg.notifications.some((x) => x.name.toLowerCase() === n.name.toLowerCase())) err(`notification name "${n.name}" is used twice`);
    if (!CHANNEL_TYPES.includes(n.type)) err(`${what}: type must be one of ${CHANNEL_TYPES.join(", ")}`);
    const events = n.events ?? DEFAULT_EVENTS;
    if (!Array.isArray(events) || events.some((e: string) => !(EVENTS as readonly string[]).includes(e))) err(`${what}: events must be some of ${EVENTS.join(", ")}`);
    if (n.type === "webhook" && !/^https?:\/\/[^\s]+$/.test(n.url ?? "")) err(`${what}: url (http or https) is required`);
    if (n.format !== undefined && n.format !== "json" && n.format !== "text") err(`${what}: format is json or text`);
    if (n.type === "telegram" && (!n.botTokenFile || !String(n.chatId ?? "").trim())) err(`${what}: botTokenFile and chatId are required`);
    if (n.weeklyAt) new Cron(n.weeklyAt);
    for (const k of ["clientOfflineHours", "repoFullPercent"] as const)
      if (n[k] !== undefined && !(Number(n[k]) > 0 && Number(n[k]) <= (k === "repoFullPercent" ? 100 : 24 * 365))) err(`${what}: ${k} is out of range`);
    cfg.notifications.push({
      ...n,
      events,
      ...(n.chatId !== undefined ? { chatId: String(n.chatId).trim() } : {}),
      ...(n.secretFile ? { secretFile: abs(n.secretFile) } : {}),
      ...(n.headersFile ? { headersFile: abs(n.headersFile) } : {}),
      ...(n.botTokenFile ? { botTokenFile: abs(n.botTokenFile) } : {}),
    });
  }
  return cfg;
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz.length > 0;
  } catch {
    return false;
  }
}

export async function loadConfig(path: string): Promise<Config> {
  const p = resolve(path);
  return validateConfig(JSON.parse(await readFile(p, "utf8")), dirname(p));
}

/** Open the storage of a repository: S3 keys and the WebDAV login come from their files (or the environment). */
export async function repoBackend(r: RepoConf): Promise<Backend> {
  if (isWebdavUrl(r.url)) {
    const login = r.webdav?.keysFile ? (JSON.parse(await readFile(r.webdav.keysFile, "utf8")) as { username?: string; password?: string }) : {};
    const ca = r.webdav?.caFile ? await readFile(r.webdav.caFile, "utf8") : undefined;
    return openBackend(r.url, { webdav: { username: login.username, password: login.password, ca, fingerprint: r.webdav?.fingerprint } });
  }
  if (!isS3Url(r.url)) return openBackend(r.url);
  const keys = r.s3?.keysFile ? (JSON.parse(await readFile(r.s3.keysFile, "utf8")) as { accessKeyId?: string; secretAccessKey?: string }) : {};
  return openBackend(r.url, { s3: { region: r.s3?.region, pathStyle: r.s3?.pathStyle, accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey } });
}

export async function repoPassword(name: string, r: RepoConf): Promise<string> {
  const env = process.env[`ARCA_PASSWORD_${name.toUpperCase().replace(/-/g, "_")}`];
  if (env) return env;
  if (r.passwordFile) return (await readFile(r.passwordFile, "utf8")).replace(/\r?\n$/, "");
  throw new Error(`Repository ${name}: no password set (passwordFile or ARCA_PASSWORD_${name.toUpperCase().replace(/-/g, "_")})`);
}

/** Throws a readable error if copy settings are not valid. */
export function checkCopy(c: any, own: string, repos: string[]) {
  if (typeof c !== "object" || c === null) throw new Error("copy must be an object");
  if (typeof c.to !== "string" || !repos.includes(c.to)) throw new Error(`copy.to: unknown repository "${c.to}"`);
  if (c.to === own) throw new Error("copy.to: a repository is not copied to itself");
  if (c.schedule !== undefined) new Cron(c.schedule);
  if (c.sources !== undefined && !(Array.isArray(c.sources) && c.sources.length && c.sources.every((x: unknown) => typeof x === "string"))) throw new Error("copy.sources is a list of source names");
  if (c.since !== undefined && (typeof c.since !== "string" || Number.isNaN(Date.parse(c.since)))) throw new Error("copy.since is a time (ISO)");
  if (c.retention !== undefined) {
    const keys = ["last", "hourly", "daily", "weekly", "monthly", "yearly", "withinDays"];
    if (typeof c.retention !== "object" || c.retention === null || Object.entries(c.retention).some(([k, v]) => !keys.includes(k) || !Number.isInteger(v) || (v as number) < 0)) throw new Error(`copy.retention: whole numbers for ${keys.join(", ")}`);
  }
}

/** Throws a readable error if restore test settings are not valid. */
export function checkRestoreTest(t: any) {
  if (typeof t !== "object" || t === null) throw new Error("restoreTest must be an object");
  if (t.enabled !== undefined && typeof t.enabled !== "boolean") throw new Error("restoreTest.enabled is true or false");
  if (t.schedule !== undefined) new Cron(t.schedule);
  if (t.mode !== undefined && t.mode !== "sample" && t.mode !== "full") throw new Error('restoreTest.mode is "sample" or "full"');
  if (t.files !== undefined && !(Number.isInteger(t.files) && t.files >= 1 && t.files <= 1_000_000)) throw new Error("restoreTest.files is a whole number from 1");
  if (t.maxBytes !== undefined && !(Number.isInteger(t.maxBytes) && t.maxBytes >= 1024 * 1024)) throw new Error("restoreTest.maxBytes is at least 1 MiB");
  if (t.sources !== undefined && t.sources !== "all" && !(Array.isArray(t.sources) && t.sources.every((x: unknown) => typeof x === "string"))) throw new Error('restoreTest.sources is "all" or a list of source names');
  if (t.dir !== undefined && (typeof t.dir !== "string" || !t.dir.startsWith("/"))) throw new Error("restoreTest.dir must be an absolute path");
}
