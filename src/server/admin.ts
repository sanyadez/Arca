/**
 * Changes made from the web UI: sources, repositories and tokens in the config, plus the helpers the
 * forms need (storage test, prune preview, SSH key and connection test, folder preview, schedule
 * and retention preview, recovery kit). Everything here requires the admin scope.
 */
import { checkListen } from "./listen";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { hostname, networkInterfaces } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { openBackend } from "../backends";
import { S3Backend, s3Url } from "../backends/s3";
import { WebdavError, normFingerprint, parseWebdavUrl, peerCertificate, webdavUrl } from "../backends/webdav";
import { Repository } from "../core/repo";
import { prune } from "../core/maintenance";
import { withLock } from "../core/lock";
import { applyRetention, isEmptyPolicy, type RetentionPolicy } from "../core/retention";
import { summarizeListing } from "../core/source";
import { isClientSource, openSource, parseClientUrl } from "../sources";
import { SshRunner } from "../sources/command";
import { parseSshUrl } from "../sources/ssh";
import { hashToken } from "./auth";
import type { Config, RestoreTestConf, SourceConf, TokenConf } from "./config";
import { Cron, CronError } from "./cron";
import { HttpError, type Service } from "./service";
import { VERSION } from "../version";
import {
  CHANNEL_TYPES,
  type ChannelDraft,
  DEFAULT_EVENTS,
  DEFAULT_FULL_PERCENT,
  DEFAULT_OFFLINE_HOURS,
  DEFAULT_WEEKLY,
  failingRun,
  parseHeaders,
  EVENTS,
  type NotificationConf,
  REPEAT_MS,
  tokenHint,
} from "./notify";
import { CHANNEL_NAME, checkCopy, checkRestoreTest, validateConfig, type CopyConf, type HeartbeatConf } from "./config";
import { DEFAULT_HEARTBEAT_MINUTES } from "./heartbeat";

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SCOPES = ["read", "backup", "restore", "admin", "client", "inbox"] as const;

export function store(svc: Service) {
  if (!svc.configStore) throw new HttpError(409, "This server was started without a config file, so it cannot change it");
  return svc.configStore;
}

function checkName(kind: string, name: unknown): string {
  if (typeof name !== "string" || !NAME.test(name)) throw new HttpError(400, `${kind} name: lowercase letters, digits, - and _, up to 63 characters`);
  return name;
}

/** Turn a config error into a 400 with the message the form can show. */
export async function save(svc: Service, change: (raw: any) => void | Promise<void>): Promise<Config> {
  try {
    const cfg = await store(svc).update(change);
    svc.applyConfig(cfg);
    return cfg;
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, String(e?.message ?? e).replace(/^Config: /, ""));
  }
}

// ── sources ──

function sourceFromBody(b: any, name?: string): SourceConf {
  if (b.type === "inbox" && name) b = { ...b, path: `inbox://${name}` };
  if (typeof b.path !== "string" || !b.path.trim()) throw new HttpError(400, "path is required");
  if (typeof b.repo !== "string" || !b.repo) throw new HttpError(400, "repo is required");
  const s: SourceConf = { path: b.path.trim(), repo: b.repo };
  if (b.command && /^client:\/\/[^/]+$/.test(s.path)) s.path += "/";
  if (b.schedule) s.schedule = String(b.schedule).trim();
  if (Array.isArray(b.exclude) && b.exclude.length) s.exclude = b.exclude.map(String).map((x: string) => x.trim()).filter(Boolean);
  for (const k of ["skipCaches", "oneFilesystem"] as const) if (typeof b[k] === "boolean" && !b.command && b.type !== "inbox") s[k] = b[k];
  if (Array.isArray(b.tags) && b.tags.length) s.tags = b.tags.map(String);
  if (b.retention && typeof b.retention === "object") {
    const r: RetentionPolicy = {};
    for (const k of ["last", "hourly", "daily", "weekly", "monthly", "yearly", "withinDays"] as const) {
      const v = Number(b.retention[k]);
      if (Number.isInteger(v) && v > 0) r[k] = v;
    }
    if (!isEmptyPolicy(r)) s.retention = r;
  }
  if (s.path.startsWith("inbox://")) {
    delete s.schedule;
    const l = b.inbox ?? {};
    const inbox: NonNullable<SourceConf["inbox"]> = {};
    for (const k of ["maxBytes", "maxFiles"] as const) {
      const v = Number(l[k]);
      if (l[k] !== undefined && l[k] !== null && l[k] !== "") {
        if (!Number.isInteger(v) || v <= 0) throw new HttpError(400, `${k} must be a positive whole number`);
        inbox[k] = v;
      }
    }
    if (Array.isArray(l.allowedExt) && l.allowedExt.length)
      inbox.allowedExt = [...new Set<string>(l.allowedExt.map((x: unknown) => String(x).trim().toLowerCase().replace(/^\./, "")).filter(Boolean))];
    if (Object.keys(inbox).length) s.inbox = inbox;
    if (typeof b.description === "string" && b.description.trim()) s.description = b.description.trim().slice(0, 200);
  }
  if (b.command) {
    const c = b.command;
    const cmd: NonNullable<SourceConf["command"]> = { preset: c.preset };
    for (const k of ["container", "db", "user", "file", "command", "fileName"] as const) if (typeof c[k] === "string" && c[k].trim()) cmd[k] = c[k].trim();
    for (const k of ["timeoutSec", "minBytes"] as const) if (c[k] !== undefined && c[k] !== null && c[k] !== "") cmd[k] = Number(c[k]);
    s.command = cmd;
    delete s.exclude;
  }
  if (b.hooks && typeof b.hooks === "object" && !s.path.startsWith("inbox://")) {
    const hooks: NonNullable<SourceConf["hooks"]> = {};
    const bf = b.hooks.before, af = b.hooks.after;
    const sec = (v: unknown) => (v !== undefined && v !== null && v !== "" ? Number(v) : undefined);
    if (typeof bf?.command === "string" && bf.command.trim())
      hooks.before = { command: bf.command.trim(), ...(sec(bf.timeoutSec) ? { timeoutSec: sec(bf.timeoutSec) } : {}), ...(bf.onFail === "continue" ? { onFail: "continue" as const } : {}) };
    if (typeof af?.command === "string" && af.command.trim())
      hooks.after = { command: af.command.trim(), ...(sec(af.timeoutSec) ? { timeoutSec: sec(af.timeoutSec) } : {}), ...(af.when === "success" ? { when: "success" as const } : {}) };
    if (hooks.before || hooks.after) s.hooks = hooks;
  }
  if (s.path.startsWith("ssh://") && b.ssh) {
    s.ssh = {};
    if (b.ssh.forced) s.ssh.forced = true;
    if (b.ssh.identity) s.ssh.identity = String(b.ssh.identity);
    if (Array.isArray(b.ssh.sshOptions) && b.ssh.sshOptions.length) s.ssh.sshOptions = b.ssh.sshOptions.map(String);
  }
  return s;
}

export async function createSource(svc: Service, b: any) {
  const name = checkName("Source", b.name);
  if (svc.cfg.sources[name]) throw new HttpError(409, `A source named ${name} already exists`);
  const s = sourceFromBody(b, name);
  if (!s.command && !s.path.startsWith("inbox://")) s.skipCaches ??= true;
  if (s.command && typeof b.password === "string" && b.password) s.command.passwordFile = await dumpPassword(svc, name, b.password);
  try {
    await save(svc, (raw) => {
      raw.sources ??= {};
      raw.sources[name] = s;
    });
  } catch (e) {
    if (s.command?.passwordFile) await rm(s.command.passwordFile, { force: true });
    throw e;
  }
  return { name, ...publicSource(s) };
}

export async function updateSource(svc: Service, name: string, b: any) {
  if (!svc.cfg.sources[name]) throw new HttpError(404, `Unknown source: ${name}`);
  const s = sourceFromBody(b, name);
  const oldPw = svc.cfg.sources[name]!.command?.passwordFile;
  // The API never returns the password: an edit without a new one keeps the old, clearPassword drops it.
  if (s.command && typeof b.password === "string" && b.password) s.command.passwordFile = await dumpPassword(svc, name, b.password);
  else if (s.command && oldPw && !b.clearPassword) s.command.passwordFile = oldPw;
  await save(svc, (raw) => {
    // The UI does not see key paths: an edit without one keeps the key the source had.
    const old = raw.sources[name]?.ssh;
    if (s.ssh && !s.ssh.identity && old?.identity) s.ssh.identity = old.identity;
    // Set elsewhere (the repository's restore test), not by the source form.
    // An edit that does not name them (a script, an older tab) leaves these as they were.
    if (!s.command && !s.path.startsWith("inbox://")) for (const k of ["skipCaches", "oneFilesystem"] as const) if (s[k] === undefined && raw.sources[name]?.[k] !== undefined) s[k] = raw.sources[name][k];
    if (s.path.startsWith("ssh://") && b.oneFilesystem === undefined) delete s.oneFilesystem;
    if (raw.sources[name]?.restoreTest && s.restoreTest === undefined) s.restoreTest = raw.sources[name].restoreTest;
    raw.sources[name] = s;
  });
  if (oldPw && oldPw !== s.command?.passwordFile) await rm(oldPw, { force: true });
  return { name, ...publicSource(s) };
}

/** The database password of a command source: a 600 file next to the config. */
function dumpPassword(svc: Service, name: string, password: string) {
  if (/[\r\n]/.test(password)) throw new HttpError(400, "The password must be one line");
  return store(svc).writeSecret(`${name}.dump-${randomBytes(4).toString("hex")}.secret`, password);
}

function publicSource(s: SourceConf) {
  if (!s.command?.passwordFile) return s;
  const { passwordFile, ...c } = s.command;
  return { ...s, command: { ...c, passwordSet: true } };
}

/** Add one exclude pattern (the "Add exclude" button next to a file that could not be read). */
export async function addExclude(svc: Service, name: string, pattern: unknown) {
  if (!svc.cfg.sources[name]) throw new HttpError(404, `Unknown source: ${name}`);
  if (typeof pattern !== "string" || !pattern.trim()) throw new HttpError(400, "pattern is required");
  const p = pattern.trim();
  await save(svc, (raw) => {
    const s = raw.sources[name];
    s.exclude = [...new Set([...(s.exclude ?? []), p])];
  });
  return { name, exclude: svc.cfg.sources[name]!.exclude };
}

/** Leave a source out of its repository's restore test, or take it back in. */
export async function setSourceRestoreTest(svc: Service, name: string, skip: unknown) {
  if (!svc.cfg.sources[name]) throw new HttpError(404, `Unknown source: ${name}`);
  if (typeof skip !== "boolean") throw new HttpError(400, "skip is true or false");
  await save(svc, (raw) => {
    if (skip) raw.sources[name].restoreTest = "skip";
    else delete raw.sources[name].restoreTest;
  });
  return { name, restoreTest: skip ? "skip" : "inherit" };
}

/** Restore test settings from a form: only known fields, checked. */
export function restoreTestFromBody(t: any): RestoreTestConf {
  if (typeof t !== "object" || t === null) throw new HttpError(400, "restoreTest must be an object");
  const out: RestoreTestConf = {};
  if (t.enabled !== undefined) out.enabled = !!t.enabled;
  if (typeof t.schedule === "string" && t.schedule.trim()) out.schedule = t.schedule.trim();
  if (t.mode !== undefined) out.mode = t.mode;
  if (t.files !== undefined) out.files = Number(t.files);
  if (t.maxBytes !== undefined) out.maxBytes = Number(t.maxBytes);
  if (t.sources !== undefined) out.sources = t.sources;
  if (typeof t.dir === "string" && t.dir.trim()) out.dir = t.dir.trim();
  try {
    checkRestoreTest(out);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  return out;
}

export async function deleteSource(svc: Service, name: string) {
  if (!svc.cfg.sources[name]) throw new HttpError(404, `Unknown source: ${name}`);
  const pw = svc.cfg.sources[name]!.command?.passwordFile;
  await save(svc, (raw) => {
    delete raw.sources[name];
  });
  if (pw) await rm(pw, { force: true });
  return { removed: name, note: "Its snapshots stay in the repository until they are forgotten." };
}

// ── repositories ──

/** S3 settings from a request body: { endpoint, bucket, prefix?, region?, pathStyle?, accessKeyId, secretAccessKey }. */
export function s3FromBody(b: any) {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const endpoint = str(b.endpoint);
  const bucket = str(b.bucket);
  if (!endpoint || !bucket) throw new HttpError(400, "endpoint and bucket are required");
  if (!str(b.accessKeyId) || !str(b.secretAccessKey)) throw new HttpError(400, "accessKeyId and secretAccessKey are required");
  const prefix = str(b.prefix).split("/").filter(Boolean).join("/");
  let url: string;
  try {
    url = s3Url({ endpoint, bucket, prefix });
  } catch {
    throw new HttpError(400, `Invalid endpoint: ${endpoint}`);
  }
  const region = str(b.region) || undefined;
  const pathStyle = !!b.pathStyle;
  const keys = { accessKeyId: str(b.accessKeyId), secretAccessKey: str(b.secretAccessKey) };
  return { url, region, pathStyle, keys, backend: () => openBackend(url, { s3: { region, pathStyle, ...keys } }) };
}

/** Which field is most likely wrong for an S3 error code, and what to do. */
function s3Advice(code: string, op: string): { field: string | null; hint: string } {
  if (/SignatureDoesNotMatch/.test(code)) return { field: "secretAccessKey", hint: "The secret key does not match the access key. Copy it again from the provider console." };
  if (/InvalidAccessKeyId/.test(code)) return { field: "accessKeyId", hint: "The provider does not know this access key ID." };
  if (/NoSuchBucket/.test(code)) return { field: "bucket", hint: "There is no such bucket. Create it in the provider console." };
  if (/PermanentRedirect|AuthorizationHeaderMalformed|IllegalLocationConstraint/.test(code)) return { field: "region", hint: "The bucket is in another region: check Region." };
  if (/AccessDenied/.test(code) && op === "delete") return { field: "accessKeyId", hint: "The key cannot delete files: prune could not free space. Give it delete rights." };
  if (/AccessDenied/.test(code)) return { field: "accessKeyId", hint: "The key has no access to this bucket (or the bucket does not exist)." };
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|certificate|TLS|SSL|fetch failed|Unable to connect/i.test(code)) return { field: "endpoint", hint: "The endpoint does not answer. Check the address, http:// or https://, and the port." };
  return { field: null, hint: "" };
}

/** S3: write, read and delete a test object, then look for a repository under the prefix. */
async function testS3(b: any) {
  let s3;
  try {
    s3 = s3FromBody(b);
  } catch (e: any) {
    return { reachable: false, error: e.message };
  }
  const backend = s3.backend();
  const ms = { write: 0, read: 0, delete: 0 };
  const name = `.arca-test-${randomBytes(4).toString("hex")}`;
  let op = "write";
  const t = async (k: keyof typeof ms, fn: () => Promise<unknown>) => {
    op = k;
    const t0 = performance.now();
    await fn();
    ms[k] = Math.round(performance.now() - t0);
  };
  try {
    const payload = new TextEncoder().encode("arca connection test");
    await t("write", () => backend.put(name, payload));
    await t("read", async () => {
      const got = await backend.get(name);
      if (got.length !== payload.length) throw new Error("the object read back differs from the one written");
    });
    await t("delete", () => backend.delete(name));
    op = "list";
    const isRepo = await backend.exists("config");
    const files = isRepo ? [] : [...(await backend.list("data")), ...(await backend.list("snapshots")), ...(await backend.list("keys"))];
    const protection = backend instanceof S3Backend ? await backend.protection().catch(() => null) : null;
    return { reachable: true, url: s3.url, isRepo, empty: !isRepo && files.length === 0, usage: null, ms, protection };
  } catch (e: any) {
    const code = String(e?.code ?? e?.cause?.code ?? e?.name ?? "Error");
    const http = e?.http ?? null;
    const { field, hint } = s3Advice(`${code} ${e?.message ?? ""}`, op);
    await backend.delete(name).catch(() => {});
    return { reachable: false, url: s3.url, error: e?.message ?? String(e), s3Error: { code, http, op, field, hint }, ms };
  } finally {
    await backend.close().catch(() => {});
  }
}

/**
 * WebDAV settings from a request body: { address (https://… or webdav://…), username, password, ca? (PEM),
 * fingerprint? }. The login is never part of the address.
 */
export function webdavFromBody(b: any) {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const address = str(b.address);
  if (!address) throw new HttpError(400, "address is required");
  let url: string;
  try {
    url = /^webdav/.test(address) ? webdavUrl(parseWebdavUrl(address).base) : webdavUrl(/^https?:\/\//.test(address) ? address : `https://${address}`);
  } catch (e: any) {
    throw new HttpError(400, e.message.startsWith("Put the WebDAV login") ? e.message : `Invalid address: ${address}`);
  }
  if (!str(b.username) || typeof b.password !== "string" || !b.password) throw new HttpError(400, "username and password are required");
  const ca = str(b.ca) || undefined;
  if (ca && !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(ca)) throw new HttpError(400, "The CA must be a PEM certificate (-----BEGIN CERTIFICATE-----)");
  let fingerprint: string | undefined;
  try {
    fingerprint = str(b.fingerprint) ? normFingerprint(str(b.fingerprint)) : undefined;
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  if (ca && fingerprint) throw new HttpError(400, "Pin either a CA or a fingerprint, not both");
  const keys = { username: str(b.username), password: b.password as string };
  const insecure = url.startsWith("webdav+http://");
  return { url, keys, ca, fingerprint, insecure, backend: () => openBackend(url, { webdav: { ...keys, ca, fingerprint } }) };
}

/** Which field is most likely wrong for a WebDAV error, and what to do. */
function webdavAdvice(e: any, op: string): { field: string | null; hint: string } {
  const kind = e instanceof WebdavError ? e.kind : "";
  if (kind === "auth" && e.http === 401) return { field: "password", hint: "The server refused the login. On Nextcloud, use an app password (Settings → Security)." };
  if (kind === "auth") return { field: "address", hint: op === "delete" ? "The login cannot delete files: prune could not free space." : "The login has no access to this folder." };
  if (kind === "full") return { field: null, hint: "The server has no space left (507) for this login." };
  if (kind === "tls") return { field: "certificate", hint: "The certificate is not trusted. Pin its CA or its fingerprint: compare the fingerprint with the one on the server first." };
  if (kind === "network") return { field: "address", hint: "The server does not answer. Check the address, http:// or https://, and the port." };
  if (e?.http === 404 || e?.http === 409) return { field: "address", hint: "The folder above this one does not exist on the server. Create it first, or check the path." };
  if (e?.http === 405) return { field: "address", hint: "This address does not take WebDAV. On Nextcloud it is https://<host>/remote.php/dav/files/<user>/<folder>." };
  return { field: null, hint: "" };
}

/**
 * What a WebDAV failure means for the form: the kind, the field to fix and advice; for an untrusted certificate the
 * one the server sends (to compare and pin), and the pinned fingerprint when there is one: then it has changed.
 */
export async function davFailure(e: any, url: string, op: string, pinned?: string) {
  const { field, hint } = webdavAdvice(e, op);
  const certificate = e instanceof WebdavError && e.kind === "tls" ? await peerCertificate(parseWebdavUrl(url).base).catch(() => null) : null;
  return { davError: { kind: e?.kind ?? "http", http: e?.http ?? null, op, field, hint }, certificate, pinned: pinned ?? null };
}

/** WebDAV: write, read and delete a test file, then look for a repository there. */
async function testWebdav(b: any) {
  let w;
  try {
    w = webdavFromBody(b);
  } catch (e: any) {
    return { reachable: false, error: e.message };
  }
  const backend = w.backend();
  const ms = { write: 0, read: 0, delete: 0 };
  const name = `.arca-test-${randomBytes(4).toString("hex")}`;
  let op = "write";
  const t = async (k: keyof typeof ms, fn: () => Promise<unknown>) => {
    op = k;
    const t0 = performance.now();
    await fn();
    ms[k] = Math.round(performance.now() - t0);
  };
  try {
    const payload = new TextEncoder().encode("arca connection test");
    await t("write", () => backend.put(name, payload));
    await t("read", async () => {
      const got = await backend.get(name);
      if (got.length !== payload.length) throw new Error("the file read back differs from the one written");
    });
    await t("delete", () => backend.delete(name));
    op = "list";
    const isRepo = await backend.exists("config");
    const files = isRepo ? [] : [...(await backend.list("data")), ...(await backend.list("snapshots")), ...(await backend.list("keys"))];
    const usage = await backend.usage?.().catch(() => null);
    return { reachable: true, url: w.url, isRepo, empty: !isRepo && files.length === 0, usage: usage ?? null, insecure: w.insecure, inPlace: (backend as { writesInPlace?: boolean }).writesInPlace === true, ms };
  } catch (e: any) {
    await backend.delete(name).catch(() => {});
    return { reachable: false, url: w.url, insecure: w.insecure, error: e?.message ?? String(e), ...(await davFailure(e, w.url, op, w.fingerprint)), ms };
  } finally {
    await backend.close().catch(() => {});
  }
}

/** Is the address reachable, and is there a repository, an empty folder or something else? */
export async function testStorage(url: string, body: any = {}) {
  if (body?.type === "s3") return testS3(body);
  if (body?.type === "webdav") return testWebdav(body);
  if (typeof url !== "string" || !url.trim()) throw new HttpError(400, "url is required");
  let backend;
  try {
    backend = openBackend(url.trim());
  } catch (e: any) {
    return { reachable: false, error: e.message };
  }
  try {
    const isRepo = await backend.exists("config");
    const files = isRepo ? [] : [...(await backend.list("data")), ...(await backend.list("snapshots"))];
    const usage = await backend.usage?.().catch(() => null);
    return { reachable: true, isRepo, empty: !isRepo && files.length === 0, usage: usage ?? null };
  } catch (e: any) {
    return { reachable: false, error: e?.message ?? String(e) };
  } finally {
    await backend.close().catch(() => {});
  }
}

/**
 * Add a repository: create it (`create: true`, the folder must be empty) or connect an existing one.
 * The password is stored in a file next to the config, never in the config itself.
 */
export async function createRepo(svc: Service, b: any) {
  const name = checkName("Repository", b.name);
  if (svc.cfg.repos[name]) throw new HttpError(409, `A repository named ${name} already exists`);
  const s3 = b.type === "s3" ? s3FromBody(b) : null;
  // The WebDAV login comes as davUsername / davPassword: "password" is the repository's.
  const dav = b.type === "webdav" ? webdavFromBody({ ...b, username: b.davUsername, password: b.davPassword }) : null;
  if (!s3 && !dav && (typeof b.url !== "string" || !b.url.trim())) throw new HttpError(400, "url is required");
  if (typeof b.password !== "string" || b.password.length < 8) throw new HttpError(400, "The password must have at least 8 characters");
  const url = s3 ? s3.url : dav ? dav.url : b.url.trim();
  const backend = s3 ? s3.backend() : dav ? dav.backend() : openBackend(url);
  try {
    if (b.create) {
      if (await backend.exists("config")) throw new HttpError(409, "There is already a repository at this address: connect it instead");
      await Repository.init(backend, b.password);
    } else {
      try {
        await Repository.open(backend, b.password);
      } catch (e: any) {
        throw new HttpError(400, e.message);
      }
    }
  } finally {
    await backend.close().catch(() => {});
  }
  const file = `${name}.pass`;
  const passwordFile = await store(svc).writeSecret(file, b.password).catch((e: any) => {
    if (e?.code === "EEXIST") throw new HttpError(409, `${file} already exists next to the config; remove it or pick another name`);
    throw e;
  });
  const keysFile = s3 ? await store(svc).writeSecret(`${name}.s3.json`, JSON.stringify(s3.keys)) : undefined;
  const dav_ = dav ? await davFiles(svc, name, dav) : undefined;
  await save(svc, (raw) => {
    raw.repos ??= {};
    raw.repos[name] = { url, passwordFile, ...(s3 ? { s3: { ...(s3.region ? { region: s3.region } : {}), pathStyle: s3.pathStyle, keysFile }, checkReadData: 0.02 } : {}), ...(dav_ ? { webdav: dav_ } : {}) };
  });
  return { name, url, created: !!b.create };
}

/** The WebDAV login (and the pinned CA) in files of their own next to the config; new names each time. */
export async function davFiles(svc: Service, name: string, d: ReturnType<typeof webdavFromBody>) {
  const stamp = Date.now().toString(36);
  const keysFile = await store(svc).writeSecret(`${name}.webdav-${stamp}.json`, JSON.stringify(d.keys));
  const caFile = d.ca ? await store(svc).writeSecret(`${name}.webdav-ca-${stamp}.pem`, d.ca) : undefined;
  return { keysFile, ...(caFile ? { caFile } : {}), ...(d.fingerprint ? { fingerprint: d.fingerprint } : {}) };
}

export async function updateRepo(svc: Service, name: string, b: any) {
  if (!svc.cfg.repos[name]) throw new HttpError(404, `Unknown repository: ${name}`);
  // When the restore test was turned on: "overdue" counts from then until the first test.
  if (b.restoreTest?.enabled && !svc.cfg.repos[name]!.restoreTest?.enabled) svc.db.setValue(`restore-test:on:${name}`, new Date().toISOString());
  await save(svc, (raw) => {
    const r = raw.repos[name];
    for (const k of ["prune", "check"] as const) if (typeof b[k] === "string") r[k] = b[k].trim();
    if (b.checkReadData !== undefined) r.checkReadData = Math.min(1, Math.max(0, Number(b.checkReadData)));
    if (b.copy === null) delete r.copy;
    else if (b.copy !== undefined) r.copy = copyFromBody(svc, name, b.copy);
    if (b.restoreTest !== undefined) r.restoreTest = restoreTestFromBody(b.restoreTest);
    // The sources of the test: the same "skip" flag each source has.
    if (b.restoreTestSources && typeof b.restoreTestSources === "object")
      for (const [src, on] of Object.entries(b.restoreTestSources)) {
        const x = raw.sources?.[src];
        if (!x || x.repo !== name) continue;
        if (on) delete x.restoreTest;
        else x.restoreTest = "skip";
      }
    if (b.softLimit !== undefined) {
      if (b.softLimit === null || b.softLimit === 0) delete r.softLimit;
      else if (Number(b.softLimit) > 0) r.softLimit = Math.round(Number(b.softLimit));
      else throw new HttpError(400, "softLimit must be a positive number of bytes, or null");
    }
  });
  if (b.copy !== undefined) await svc.computeCopyState(name).catch(() => {});
  if (b.softLimit !== undefined) await svc.computeRepoStats(name).catch(() => {});
  return { name, ...svc.cfg.repos[name] };
}

/** `new: true`: only snapshots made from now on; kept as it was while the target stays the same. */
function copyFromBody(svc: Service, name: string, c: any): CopyConf {
  const old = svc.cfg.repos[name]!.copy;
  if (!c || typeof c !== "object") throw new HttpError(400, "copy: an object or null");
  const schedule = typeof c.schedule === "string" ? c.schedule.trim() : "";
  const retention = c.retention && typeof c.retention === "object" ? Object.fromEntries(Object.entries(c.retention).filter(([, v]) => v !== 0 && v !== null)) : {};
  const out: CopyConf = {
    to: String(c.to ?? ""),
    ...(schedule ? { schedule } : {}),
    ...(Array.isArray(c.sources) ? { sources: c.sources.map(String) } : {}),
    ...(c.new ? { since: old?.to === c.to && old?.since ? old.since : new Date().toISOString() } : {}),
    ...(Object.keys(retention).length ? { retention } : {}),
  };
  try {
    checkCopy(out, name, Object.keys(svc.cfg.repos));
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  return out;
}

export async function copyPreview(svc: Service, name: string, b: any) {
  if (!svc.cfg.repos[name]) throw new HttpError(404, `Unknown repository: ${name}`);
  return svc.copyPreview(name, copyFromBody(svc, name, b));
}

export async function removeRepo(svc: Service, name: string) {
  if (!svc.cfg.repos[name]) throw new HttpError(404, `Unknown repository: ${name}`);
  const users = Object.entries(svc.cfg.sources).filter(([, s]) => s.repo === name).map(([n]) => n);
  if (users.length) throw new HttpError(409, `Sources still use ${name}: ${users.join(", ")}`);
  const copied = Object.entries(svc.cfg.repos).filter(([, r]) => r.copy?.to === name).map(([n]) => n);
  if (copied.length) throw new HttpError(409, `${copied.join(", ")} is copied to ${name}: turn the copy off first`);
  await save(svc, (raw) => {
    delete raw.repos[name];
  });
  return { removed: name, note: "Only the server forgot it: the data in the storage is untouched." };
}

/** What a prune would do, without changing anything. */
export async function prunePreview(svc: Service, name: string) {
  const repo = await svc.repo(name);
  await repo.reloadIndex();
  const r = await withLock(repo, false, "prune preview", () => prune(repo, { dryRun: true }));
  return { ...r, snapshots: (await repo.listSnapshots()).length };
}

// ── tokens ──

export function listTokens(svc: Service) {
  return svc.cfg.tokens.map((t) => {
    const use = svc.db.getValue<{ last: string; via: string[] }>(`token-use:${t.sha256}`);
    return { name: t.name, scopes: t.scopes, inbox: t.inbox ?? [], created: t.created ?? null, expires: t.expires ?? null, lastUsed: use?.last ?? null, usedBy: use?.via ?? [] };
  });
}

export async function createToken(svc: Service, b: any) {
  const name = checkName("Token", b.name);
  if (svc.cfg.tokens.some((t) => t.name === name)) throw new HttpError(409, `A token named ${name} already exists`);
  const scopes = Array.isArray(b.scopes) ? [...new Set(b.scopes.map(String))] : [];
  if (!scopes.length || scopes.some((s) => !(SCOPES as readonly string[]).includes(s as string))) throw new HttpError(400, `scopes: some of ${SCOPES.join(", ")}`);
  if (scopes.includes("client") && scopes.length > 1) throw new HttpError(400, "The client scope cannot be combined with others");
  const inbox = Array.isArray(b.inbox) ? [...new Set<string>(b.inbox.map(String))] : [];
  if (scopes.includes("inbox")) {
    if (!inbox.length) throw new HttpError(400, "An inbox token needs at least one inbox to upload into");
    const bad = inbox.find((n) => !svc.cfg.sources[n]?.path.startsWith("inbox://"));
    if (bad) throw new HttpError(400, `${bad} is not an inbox source`);
  } else if (inbox.length) throw new HttpError(400, "Inboxes are only for tokens with the inbox scope");
  const days = Number(b.expiresDays ?? 0);
  const secret = `arca_${randomBytes(24).toString("base64url")}`;
  const entry: TokenConf = {
    name,
    sha256: hashToken(secret),
    scopes: scopes as TokenConf["scopes"],
    ...(inbox.length ? { inbox } : {}),
    created: new Date().toISOString(),
    ...(days > 0 ? { expires: new Date(Date.now() + days * 86400_000).toISOString() } : {}),
  };
  await save(svc, (raw) => {
    raw.tokens ??= [];
    raw.tokens.push(entry);
  });
  return { token: secret, name, scopes: entry.scopes, inbox: entry.inbox ?? [], expires: entry.expires ?? null };
}

/** Which inboxes a token may upload into; an empty list takes the inbox scope away. */
export async function setTokenInbox(svc: Service, name: string, list: unknown) {
  const t = svc.cfg.tokens.find((x) => x.name === name);
  if (!t) throw new HttpError(404, `Unknown token: ${name}`);
  if (t.scopes.includes("client")) throw new HttpError(400, "A client token cannot upload into inboxes");
  if (!Array.isArray(list)) throw new HttpError(400, "inbox is a list of inbox sources");
  const inbox = [...new Set(list.map(String))];
  const bad = inbox.find((n) => !svc.cfg.sources[n]?.path.startsWith("inbox://"));
  if (bad) throw new HttpError(400, `${bad} is not an inbox source`);
  if (!inbox.length && t.scopes.every((x) => x === "inbox")) throw new HttpError(400, "This token can only upload: revoke it instead");
  await save(svc, (raw) => {
    const e = raw.tokens.find((x: any) => x.name === name);
    const others = e.scopes.filter((x: string) => x !== "inbox");
    e.scopes = inbox.length ? [...others, "inbox"] : others;
    if (inbox.length) e.inbox = inbox;
    else delete e.inbox;
  });
  const n = svc.cfg.tokens.find((x) => x.name === name)!;
  return { name, scopes: n.scopes, inbox: n.inbox ?? [] };
}

export async function revokeToken(svc: Service, name: string) {
  const t = svc.cfg.tokens.find((x) => x.name === name);
  if (!t) throw new HttpError(404, `Unknown token: ${name}`);
  const admins = svc.cfg.tokens.filter((x) => x.scopes.includes("admin") && x.name !== name && (!x.expires || Date.parse(x.expires) > Date.now()));
  if (t.scopes.includes("admin") && admins.length === 0) throw new HttpError(409, "This is the last admin token: create another admin token first");
  await save(svc, (raw) => {
    raw.tokens = raw.tokens.filter((x: any) => x.name !== name);
  });
  svc.db.deleteSessionsOf(t.sha256);
  return { revoked: name };
}

/** Remember when and how a token was last used (at most once a minute per token). */
export function noteTokenUse(svc: Service, t: TokenConf, via: "web" | "API" | "MCP" | "client") {
  const k = `token-use:${t.sha256}`;
  const cur = svc.db.getValue<{ last: string; via: string[] }>(k);
  const now = Date.now();
  if (cur && now - Date.parse(cur.last) < 60_000 && cur.via.includes(via)) return;
  svc.db.setValue(k, { last: new Date(now).toISOString(), via: [...new Set([...(cur?.via ?? []), via])].sort() });
}

// ── clients ──

const sourcesOfClient = (svc: Service, name: string) =>
  Object.entries(svc.cfg.sources)
    .filter(([, s]) => isClientSource(s.path) && parseClientUrl(s.path).client === name)
    .map(([n]) => n);

export function listClients(svc: Service) {
  return svc.clients.names().map((name) => ({ ...svc.clients.state(name), sources: sourcesOfClient(svc, name) }));
}

/** A client is a token with the client scope; the secret is returned only here. */
export async function createClient(svc: Service, b: any) {
  checkName("Client", b.name);
  const { token, name } = await createToken(svc, { name: b.name, scopes: ["client"] });
  return { name, token };
}

export async function removeClient(svc: Service, name: string) {
  if (!svc.clients.names().includes(name)) throw new HttpError(404, `Unknown client: ${name}`);
  const used = sourcesOfClient(svc, name);
  if (used.length) throw new HttpError(409, `Sources use this client: ${used.join(", ")}. Remove them first.`);
  await revokeToken(svc, name);
  svc.clients.forget(name);
  return { removed: name };
}

// ── SSH helper ──

function sourceKeyPath(svc: Service) {
  return join(store(svc).dir, "source_ed25519");
}

/** The key the server uses for SSH sources: created on first request. */
export async function sshKey(svc: Service) {
  const path = sourceKeyPath(svc);
  if (!existsSync(path)) {
    const p = Bun.spawn(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "arca-src", "-f", path], { stdout: "ignore", stderr: "pipe" });
    if ((await p.exited) !== 0) throw new HttpError(500, `ssh-keygen failed: ${await new Response(p.stderr).text()}`);
  }
  const pub = (await readFile(`${path}.pub`, "utf8")).trim();
  const fp = Bun.spawnSync(["ssh-keygen", "-l", "-f", `${path}.pub`]).stdout.toString().trim().split(/\s+/)[1] ?? "";
  return { identity: path, publicKey: pub, fingerprint: fp, serverAddresses: lanAddresses() };
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && !i.internal && i.family === "IPv4")
    .map((i) => i!.address);
}

/** Try a source: list it and report how many entries came back (or the error). */
export async function previewSource(svc: Service, b: any, depth = 2) {
  if (typeof b.path !== "string" || !b.path.trim()) throw new HttpError(400, "path is required");
  const ssh = b.path.startsWith("ssh://") ? { forced: !!b.ssh?.forced, identity: b.ssh?.identity, sshOptions: b.ssh?.sshOptions ?? ["StrictHostKeyChecking=accept-new"] } : {};
  const t0 = performance.now();
  const seconds = () => Math.round((performance.now() - t0) / 100) / 10;
  if (isClientSource(b.path.trim())) {
    try {
      const { client, path } = parseClientUrl(b.path.trim());
      const summary = await svc.clients.listFolder(client, path);
      return { ok: true, seconds: seconds(), ...summary };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  }
  if ("forced" in ssh && ssh.forced && !ssh.identity) ssh.identity = (await sshKey(svc)).identity;
  const src = openSource(b.path.trim(), ssh);
  try {
    const summary = summarizeListing(await src.list(), depth);
    // Folders work with any arca-src; hooks and dumps need one that knows them (ARCA_SRC_MIN).
    let arcaSrc: { state: string; version?: string } | undefined;
    if (ssh.forced) {
      const u = parseSshUrl(b.path.trim());
      const v = await new SshRunner({ user: u.user, host: u.host, port: u.port, identity: ssh.identity, sshOptions: ssh.sshOptions }).version();
      arcaSrc = v.state === "ok" ? { state: "ok", version: v.version } : { state: v.state };
    }
    return { ok: true, seconds: seconds(), ...summary, ...(arcaSrc ? { arcaSrc } : {}) };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  } finally {
    await src.close().catch(() => {});
  }
}

// ── schedule and retention previews ──

export function cronPreview(expr: string) {
  try {
    const c = new Cron(expr);
    const next: string[] = [];
    let d: Date | null = new Date();
    for (let i = 0; i < 5 && d; i++) {
      d = c.next(d);
      if (d) next.push(d.toISOString());
    }
    return { valid: true, next };
  } catch (e: any) {
    // reason, field and value: the web UI says it in the reader's language
    return { valid: false, error: e.message, next: [], ...(e instanceof CronError ? { reason: e.reason, field: e.field ?? null, value: e.value, min: e.min ?? null, max: e.max ?? null } : {}) };
  }
}

/** How many snapshots a policy keeps after a year of backups on the given schedule. */
export function retentionPreview(schedule: string, policy: RetentionPolicy) {
  if (!schedule || isEmptyPolicy(policy)) return { kept: null };
  let c: Cron;
  try {
    c = new Cron(schedule);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  const end = Date.now() + 365 * 86400_000;
  const times: string[] = [];
  let d: Date | null = new Date();
  while ((d = c.next(d)) && d.getTime() <= end && times.length < 20000) times.push(d.toISOString());
  const items = times.map((t) => ({ snapshot: { v: 1, time: t, host: "h", source: "s", root: "", tree: "", tags: [], owner: "" } }));
  const r = applyRetention(items, policy, new Date(end));
  const byRule: Record<string, number> = {};
  for (const k of r.keep) for (const reason of k.reasons) byRule[reason] = (byRule[reason] ?? 0) + 1;
  const kept = r.keep.map((k) => k.item.snapshot.time).sort();
  // Each kept snapshot as its age a year from now, and the rules that keep it: the page draws a timeline from these.
  const points = r.keep
    .map((k) => ({ age: Math.max(0, (end - Date.parse(k.item.snapshot.time)) / 86400_000), reasons: [...k.reasons] }))
    .sort((a, b) => a.age - b.age);
  return { runs: times.length, kept: kept.length, byRule, oldest: kept[0] ?? null, points };
}

// ── recovery kit ──

// ── server settings (Settings page) ──

export async function serverSettings(svc: Service) {
  return {
    name: svc.cfg.name ?? null,
    hostName: hostname(),
    timeZone: svc.cfg.timeZone ?? null,
    timeZoneNow: Intl.DateTimeFormat().resolvedOptions().timeZone,
    listen: svc.cfg.listen,
    listenActive: svc.listenActive,
    sessionDays: svc.cfg.sessionDays ?? 30,
    catchUp: svc.cfg.catchUp !== false,
    heartbeat: await svc.heartbeat.view(),
    configFile: svc.configStore?.path ?? null,
  };
}

/** Name, time zone and session length apply at once; a new listen address after a restart. */
export async function setServerSettings(svc: Service, b: any) {
  if (!b || typeof b !== "object") throw new HttpError(400, "Expected a JSON object");
  if ("listen" in b) {
    const host = String(b.listen?.host ?? "").trim();
    const port = Number(b.listen?.port);
    // Unchanged is fine as it is; a new address must work here, or the restart leaves the server without its web UI.
    if (host !== svc.cfg.listen.host || port !== svc.cfg.listen.port) {
      const c = await checkListen(host, port, svc.listenActive);
      if (!c.ok) throw new HttpError(400, `Listen address: ${c.error}`);
    }
  }
  const hb = "heartbeat" in b ? await heartbeatFromBody(svc, b.heartbeat) : undefined;
  const oldFile = svc.cfg.heartbeat?.urlFile;
  const change = (raw: any) => {
    if ("catchUp" in b) {
      if (b.catchUp === false) raw.catchUp = false;
      else delete raw.catchUp;
    }
    if (hb === null) delete raw.heartbeat;
    else if (hb) raw.heartbeat = hb.conf;
    if ("name" in b) {
      const v = typeof b.name === "string" ? b.name.trim() : "";
      if (v) raw.name = v;
      else delete raw.name;
    }
    if ("timeZone" in b) {
      if (b.timeZone) raw.timeZone = b.timeZone;
      else delete raw.timeZone;
    }
    if ("sessionDays" in b) {
      // The default is not written, so the file keeps only what was chosen.
      if (Number(b.sessionDays) === 30) delete raw.sessionDays;
      else raw.sessionDays = Number(b.sessionDays);
    }
    if ("listen" in b) raw.listen = { host: String(b.listen?.host ?? "").trim(), port: Number(b.listen?.port) };
  };
  try {
    await save(svc, change);
  } catch (e) {
    if (hb?.created) await dropHeartbeatFile(hb.created);
    throw e;
  }
  if (hb === null || hb?.created) {
    await dropHeartbeatFile(oldFile);
    svc.heartbeat.forget(); // the last result was about another address
  }
  return serverSettings(svc);
}

/** The heartbeat from the form: null turns it off; without `url` the saved address stays. */
async function heartbeatFromBody(svc: Service, h: any): Promise<{ conf: HeartbeatConf; created?: string } | null> {
  if (h === null) return null;
  if (typeof h !== "object") throw new HttpError(400, "heartbeat: an object or null");
  const url = typeof h.url === "string" ? h.url.trim() : "";
  const old = svc.cfg.heartbeat;
  if (url) checkHeartbeatUrl(url);
  else if (!old) throw new HttpError(400, "Heartbeat address: http:// or https:// address");
  const every = h.everyMinutes === undefined ? (old?.everyMinutes ?? DEFAULT_HEARTBEAT_MINUTES) : Number(h.everyMinutes);
  if (!Number.isInteger(every) || every < 1 || every > 1440) throw new HttpError(400, "heartbeat.everyMinutes: a whole number of minutes from 1 to 1440");
  const healthy = h.onlyWhenHealthy === undefined ? !!old?.onlyWhenHealthy : h.onlyWhenHealthy === true;
  const created = url ? await store(svc).writeSecret(`heartbeat-${randomBytes(6).toString("hex")}.secret`, url) : undefined;
  return {
    conf: { urlFile: created ?? old!.urlFile, ...(every === DEFAULT_HEARTBEAT_MINUTES ? {} : { everyMinutes: every }), ...(healthy ? { onlyWhenHealthy: true } : {}) },
    created,
  };
}

function checkHeartbeatUrl(url: string) {
  if (!/^https?:\/\/\S+$/.test(url) || !URL.canParse(url)) throw new HttpError(400, "Heartbeat address: http:// or https:// address");
}

/** Only files this server wrote; one named by hand in the config stays. */
async function dropHeartbeatFile(file: string | undefined) {
  if (file && /\/heartbeat-[0-9a-f]{12}\.secret$/.test(file)) await rm(file, { force: true }).catch(() => {});
}

/** Call the address once now: the one from the form, or the saved one. */
export async function testHeartbeat(svc: Service, b: any) {
  const url = typeof b?.url === "string" ? b.url.trim() : "";
  if (url) checkHeartbeatUrl(url);
  else if (!svc.cfg.heartbeat) throw new HttpError(400, "Heartbeat address: http:// or https:// address");
  return svc.heartbeat.test(url || undefined);
}

/** The config file as it is on disk, to keep a copy. Secrets are in their own files, not in it. */
export async function configFile(svc: Service) {
  const st = store(svc);
  return new Response(await readFile(st.path), {
    headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${basename(st.path)}"`, "Cache-Control": "no-store" },
  });
}

/** Read the config file again after a hand edit: applied only when it is valid as a whole. */
export async function reloadConfig(svc: Service) {
  const st = store(svc);
  let cfg;
  try {
    cfg = validateConfig(await st.readRaw(), st.dir);
  } catch (e: any) {
    throw new HttpError(400, String(e?.message ?? e).replace(/^Config: /, ""));
  }
  svc.applyConfig(cfg);
  // Applied anyway (the rest of the file is valid): the address only matters at the next start, so say it now.
  const l = cfg.listen;
  const c = l.host === svc.listenActive.host && l.port === svc.listenActive.port ? null : await checkListen(l.host, l.port, svc.listenActive);
  return {
    ...(await serverSettings(svc)),
    sources: Object.keys(cfg.sources).length,
    repos: Object.keys(cfg.repos).length,
    ...(c && !c.ok ? { listenWarning: c.error } : {}),
  };
}

export async function recoveryInfo(svc: Service) {
  const repos = [];
  for (const [name, r] of Object.entries(svc.cfg.repos)) {
    let id: string | null = null;
    try {
      id = (await svc.repo(name)).id;
    } catch {
      // unreachable now; the address is what matters for the kit
    }
    const url = kitUrl(r);
    repos.push({ name, url, id: id?.slice(0, 8) ?? null, ...(r.s3 ? { s3: true } : {}), ...(r.webdav ? { webdav: { ca: !!r.webdav.caFile } } : {}) });
  }
  const state = svc.db.getValue<{ saved: Record<string, boolean>; testedAt: string | null }>("recovery-state") ?? { saved: {}, testedAt: null };
  return { version: VERSION, repos, state, restoreBinary: await restoreBinary() };
}

/** The address as the recovery kit prints it: what arca-restore needs besides the keys and password. */
export function kitUrl(r: { url: string; s3?: { region?: string; pathStyle?: boolean }; webdav?: { fingerprint?: string } }) {
  // For S3 the address carries region and addressing, so arca-restore needs only the keys besides it.
  const q = new URLSearchParams();
  if (r.s3?.region) q.set("region", r.s3.region);
  if (r.s3?.pathStyle) q.set("path-style", "1");
  // For WebDAV the pinned fingerprint travels in the address; a pinned CA file has to be copied.
  if (r.webdav?.fingerprint) q.set("fingerprint", r.webdav.fingerprint.replace(/:/g, "").toLowerCase());
  return (r.s3 || r.webdav) && q.size ? `${r.url}?${q}` : r.url;
}

export function setRecoveryState(svc: Service, b: any) {
  const cur = svc.db.getValue<{ saved: Record<string, boolean>; testedAt: string | null }>("recovery-state") ?? { saved: {}, testedAt: null };
  if (b.saved && typeof b.saved === "object") for (const [k, v] of Object.entries(b.saved)) cur.saved[k] = !!v;
  if (b.tested) cur.testedAt = new Date().toISOString();
  svc.db.setValue("recovery-state", cur);
  return cur;
}

let restoreBinCache: { path: string; size: number; sha256: string; mtime: number } | null = null;

/** arca-restore next to the running binary (release installs), with its checksum. */
export async function restoreBinary() {
  const path = resolve(dirname(process.execPath), "arca-restore");
  const st = await stat(path).catch(() => null);
  if (!st?.isFile() || process.execPath.endsWith("/bun")) return null;
  if (restoreBinCache?.path === path && restoreBinCache.mtime === st.mtimeMs) return restoreBinCache;
  const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
  restoreBinCache = { path, size: st.size, sha256, mtime: st.mtimeMs };
  return restoreBinCache;
}

// ── notifications ──

async function readSecretFile(file: string | undefined) {
  return file ? (await readFile(file, "utf8").catch(() => "")).trim() : "";
}

/** Names of the saved extra headers; their values (tokens) never leave the server. */
function headerNames(text: string) {
  try {
    return Object.keys(parseHeaders(text));
  } catch {
    return [];
  }
}

async function notificationView(svc: Service, n: NotificationConf) {
  const deliveries = svc.notifier.deliveries(n.name);
  const token = n.type === "telegram" ? await readSecretFile(n.botTokenFile) : "";
  return {
    name: n.name,
    type: n.type,
    enabled: n.enabled !== false,
    pausedSince: n.enabled === false ? (n.pausedSince ?? null) : null,
    created: n.created ?? null,
    events: n.events,
    url: n.url ?? null,
    format: n.format ?? "json",
    signed: !!n.secretFile,
    headers: n.headersFile ? headerNames(await readSecretFile(n.headersFile)) : [],
    chatId: n.chatId ?? null,
    chatTitle: n.chatTitle ?? null,
    botToken: token ? tokenHint(token) : null,
    botName: n.botName ?? null,
    clientOfflineHours: n.clientOfflineHours ?? DEFAULT_OFFLINE_HOURS,
    repoFullPercent: n.repoFullPercent ?? DEFAULT_FULL_PERCENT,
    weeklyAt: n.weeklyAt ?? DEFAULT_WEEKLY,
    last: deliveries[0] ?? null,
    lastSentAt: deliveries.find((d) => d.ok && d.event !== "test")?.at ?? null,
    failing: failingRun(deliveries),
  };
}

export async function listNotifications(svc: Service) {
  return {
    events: EVENTS,
    repeatHours: REPEAT_MS / 3_600_000,
    channels: await Promise.all(svc.cfg.notifications.map((n) => notificationView(svc, n))),
    // Repositories that test restores on a schedule: a channel without "restore-test-failed" misses their failures.
    restoreTestRepos: Object.entries(svc.cfg.repos).filter(([, r]) => r.restoreTest?.enabled).map(([name]) => name),
    recent: svc.notifier.recent(Date.now() - 7 * 86_400_000).slice(0, 50),
  };
}

/** Older deliveries, a page at a time (Show older). */
export function notificationDeliveries(svc: Service, u: URL) {
  const before = u.searchParams.get("before") || new Date().toISOString();
  const limit = Math.min(Math.max(Number(u.searchParams.get("limit")) || 20, 1), 100);
  return { deliveries: svc.notifier.older(before, limit) };
}

function findChannel(svc: Service, name: string) {
  const n = svc.cfg.notifications.find((x) => x.name === name);
  if (!n) throw new HttpError(404, `Unknown notification channel: ${name}`);
  return n;
}

/** A channel from a form, on top of the saved one (fields left out keep their values). Secrets come back separately. */
function channelFromBody(b: any, existing?: NotificationConf): { n: NotificationConf; secret?: string | null; headers?: string | null; botToken?: string } {
  const name = typeof b.name === "string" ? b.name.trim() : existing?.name;
  if (!name || !CHANNEL_NAME.test(name)) throw new HttpError(400, "Name: 1–64 characters, without /");
  const type = existing?.type ?? b.type;
  if (!(CHANNEL_TYPES as readonly string[]).includes(type)) throw new HttpError(400, "type: webhook or telegram");
  const n: NotificationConf = { ...(existing ?? { created: new Date().toISOString() }), name, type, events: Array.isArray(b.events) ? b.events.map(String) : (existing?.events ?? DEFAULT_EVENTS) };
  if (b.enabled === false && existing?.enabled !== false) Object.assign(n, { enabled: false, pausedSince: new Date().toISOString() });
  else if (b.enabled === true) delete n.enabled, delete n.pausedSince;
  for (const k of ["clientOfflineHours", "repoFullPercent"] as const)
    if (b[k] !== undefined) {
      if (b[k] === null || b[k] === "") delete n[k];
      else n[k] = Number(b[k]);
    }
  if (b.weeklyAt !== undefined) {
    if (!b.weeklyAt || b.weeklyAt === DEFAULT_WEEKLY) delete n.weeklyAt;
    else n.weeklyAt = String(b.weeklyAt);
  }
  if (type === "webhook") {
    if (typeof b.url === "string" && b.url.trim()) n.url = b.url.trim();
    if (b.format === "json" || b.format === "text") n.format = b.format;
    if (n.format === "json") delete n.format;
    const secret = typeof b.secret === "string" && b.secret.trim() ? b.secret.trim() : b.secret === null || b.secret === "" ? null : undefined;
    let headers: string | null | undefined;
    if (b.headers === null) headers = null;
    else if (typeof b.headers === "string") {
      const text = b.headers.trim();
      try {
        headers = text ? Object.entries(parseHeaders(text)).map(([k, v]) => `${k}: ${v}`).join("\n") : null;
      } catch (e: any) {
        throw new HttpError(400, e.message);
      }
    }
    return { n, secret, headers };
  }
  if (b.chatId !== undefined) n.chatId = String(b.chatId).trim();
  if (b.chatTitle !== undefined) {
    if (b.chatTitle) n.chatTitle = String(b.chatTitle).slice(0, 128);
    else delete n.chatTitle;
  }
  return { n, botToken: typeof b.botToken === "string" && b.botToken.trim() ? b.botToken.trim() : undefined };
}

/** Secrets of a channel are files next to the config; a new value gets a new file and the old one goes. */
async function notifySecret(svc: Service, kind: string, value: string): Promise<string> {
  return store(svc).writeSecret(`notify-${kind}-${randomBytes(6).toString("hex")}.secret`, value);
}

async function dropSecret(file: string | undefined) {
  if (file && /\/notify-[^/]+\.secret$/.test(file)) await rm(file, { force: true }).catch(() => {});
}

export async function saveNotification(svc: Service, name: string | null, b: any) {
  const existing = name ? findChannel(svc, name) : undefined;
  const { n, secret, headers, botToken } = channelFromBody(b, existing);
  if (svc.cfg.notifications.some((x) => x !== existing && x.name.toLowerCase() === n.name.toLowerCase())) throw new HttpError(409, `A channel named ${n.name} already exists`);
  const created: string[] = [];
  const dropped: (string | undefined)[] = [];
  try {
    if (secret) {
      created.push((n.secretFile = await notifySecret(svc, "hmac", secret)));
      dropped.push(existing?.secretFile);
    } else if (secret === null) {
      dropped.push(n.secretFile);
      delete n.secretFile;
    }
    if (headers) {
      created.push((n.headersFile = await notifySecret(svc, "headers", headers)));
      dropped.push(existing?.headersFile);
    } else if (headers === null) {
      dropped.push(n.headersFile);
      delete n.headersFile;
    }
    if (botToken) {
      created.push((n.botTokenFile = await notifySecret(svc, "telegram", botToken)));
      dropped.push(existing?.botTokenFile);
      const bot = await svc.notifier.telegramBot(botToken);
      if (bot) n.botName = bot;
      else delete n.botName;
    }
    await save(svc, (raw) => {
      const list: any[] = (raw.notifications ??= []);
      const i = existing ? list.findIndex((x) => x.name === existing.name) : -1;
      if (i >= 0) list[i] = n;
      else list.push(n);
    });
  } catch (e) {
    for (const f of created) await dropSecret(f);
    throw e;
  }
  for (const f of dropped) await dropSecret(f);
  if (existing && existing.name !== n.name) svc.notifier.renameChannel(existing.name, n.name);
  return notificationView(svc, findChannel(svc, n.name));
}

export async function deleteNotification(svc: Service, name: string) {
  const n = findChannel(svc, name);
  await save(svc, (raw) => {
    raw.notifications = (raw.notifications ?? []).filter((x: any) => x.name !== name);
  });
  await dropSecret(n.secretFile);
  await dropSecret(n.headersFile);
  await dropSecret(n.botTokenFile);
  svc.notifier.forgetChannel(name);
  return { removed: name };
}

/** Test a saved channel as it is. */
export async function testNotification(svc: Service, name: string) {
  return svc.notifier.test(findChannel(svc, name), true);
}

/** Test what the form holds, before saving: `existing` names the channel whose secrets to reuse. */
export async function testNotificationDraft(svc: Service, b: any) {
  const existing = typeof b.existing === "string" ? findChannel(svc, b.existing) : undefined;
  const { n, secret, headers, botToken } = channelFromBody({ name: "test", ...b }, existing);
  const draft: ChannelDraft = { ...n, ...(secret ? { secret } : {}), ...(headers ? { headers } : {}), ...(botToken ? { botToken } : {}) };
  if (secret === null) delete draft.secretFile;
  if (headers === null) delete draft.headersFile;
  if (draft.type === "webhook" && !/^https?:\/\/\S+$/.test(draft.url ?? "")) throw new HttpError(400, "URL: http:// or https:// address");
  if (draft.type === "telegram" && !draft.chatId) throw new HttpError(400, "Choose a chat");
  return svc.notifier.test(draft, !!existing && existing.name === n.name);
}

/** Chats that wrote to the bot (Detect). */
export async function telegramChats(svc: Service, b: any) {
  const existing = typeof b.existing === "string" ? findChannel(svc, b.existing) : undefined;
  const token = typeof b.botToken === "string" && b.botToken.trim() ? b.botToken.trim() : await readSecretFile(existing?.botTokenFile);
  if (!token) throw new HttpError(400, "Paste the bot token first");
  try {
    const [bot, chats] = await Promise.all([svc.notifier.telegramBot(token), svc.notifier.telegramChats(token)]);
    return { bot, chats };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
}

/** Settings: can the server listen on this address after a restart? Nothing is saved. */
export async function listenCheck(svc: Service, b: any) {
  return checkListen(String(b?.host ?? ""), Number(b?.port), svc.listenActive);
}
