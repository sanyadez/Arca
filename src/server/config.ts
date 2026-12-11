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
import { Cron } from "./cron";
import { isClientSource, isRemoteSource, openSource, parseClientUrl, type SshExtra } from "../sources";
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
  /** Space you allow this repository, in bytes, where the storage cannot tell (S3): feeds "almost full". */
  softLimit?: number;
}

export interface SourceConf {
  /** Local directory, ssh://user@host[:port]/path or client://<client>/path (a machine running `arca client`). */
  path: string;
  /** For ssh://: key, forced arca-src command on the source, extra -o options. */
  ssh?: Pick<SshExtra, "identity" | "forced" | "sshOptions">;
  repo: string;
  schedule?: string;
  exclude?: string[];
  tags?: string[];
  retention?: RetentionPolicy;
  owner?: string;
}

export interface TokenConf {
  name: string;
  sha256: string;
  /** Whose snapshots the token sees; for now all tokens belong to owner "default". */
  owner?: string;
  /**
   * What is allowed: read — browse; backup — run backup and check; restore — restore; admin — everything.
   * client — a machine running `arca client` (the token name is the client name); it allows only the
   * client API and cannot be combined with other scopes.
   */
  scopes: ("read" | "backup" | "restore" | "admin" | "client")[];
  /** ISO times; a token past `expires` is refused. */
  created?: string;
  expires?: string;
}

export interface Config {
  listen: { host: string; port: number };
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
  for (const t of cfg.tokens) {
    if (!t.name || !/^[0-9a-f]{64}$/.test(t.sha256 ?? "")) err(`token ${t.name ?? "?"}: name and sha256 (64 hex) are required`);
    if (!Array.isArray(t.scopes) || t.scopes.length === 0) err(`token ${t.name}: scopes are required`);
    if (t.scopes.some((s: string) => !["read", "backup", "restore", "admin", "client"].includes(s))) err(`token ${t.name}: unknown scope`);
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
    if (r.softLimit !== undefined && !(Number(r.softLimit) > 0)) err(`repository ${name}: softLimit must be a positive number of bytes`);
    cfg.repos[name] = {
      ...r,
      passwordFile: r.passwordFile ? abs(r.passwordFile) : undefined,
      ...(r.s3 ? { s3: { ...r.s3, ...(r.s3.keysFile ? { keysFile: abs(r.s3.keysFile) } : {}) } } : {}),
    };
  }
  for (const [name, s] of Object.entries<any>(raw.sources ?? {})) {
    if (!NAME.test(name)) err(`invalid source name "${name}"`);
    if (typeof s?.path !== "string") err(`source ${name}: path is required`);
    if (!cfg.repos[s.repo]) err(`source ${name}: unknown repository "${s.repo}"`);
    if (s.schedule) new Cron(s.schedule);
    const path = isRemoteSource(s.path) ? s.path : abs(s.path);
    if (isClientSource(path)) parseClientUrl(path);
    else openSource(path, s.ssh); // validate the address
    cfg.sources[name] = { ...s, path, ssh: s.ssh?.identity ? { ...s.ssh, identity: abs(s.ssh.identity) } : s.ssh };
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

export async function loadConfig(path: string): Promise<Config> {
  const p = resolve(path);
  return validateConfig(JSON.parse(await readFile(p, "utf8")), dirname(p));
}

/** Open the storage of a repository: S3 keys come from its keys file (or the AWS_* environment). */
export async function repoBackend(r: RepoConf): Promise<Backend> {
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
