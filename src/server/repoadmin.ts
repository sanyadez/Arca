/**
 * Repository upkeep from the web UI: a new address or keys for the same storage, the passwords (key files) of a
 * repository, and locks left by a process that died.
 */
import { readFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { openBackend, isS3Url } from "../backends";
import { S3Backend, parseS3Url } from "../backends/s3";
import { NotFoundError } from "../backends/types";
import { listLocks, removeLock } from "../core/lock";
import { Repository } from "../core/repo";
import { davFailure, davFiles, kitUrl, s3FromBody, save, store, webdavFromBody } from "./admin";
import { isWebdavUrl, parseWebdavUrl } from "../backends/webdav";
import { repoBackend, repoPassword, type RepoConf } from "./config";
import { HttpError, type Service } from "./service";

const conf = (svc: Service, name: string): RepoConf => {
  const r = svc.cfg.repos[name];
  if (!r) throw new HttpError(404, `Unknown repository: ${name}`);
  return r;
};

async function s3Keys(r: RepoConf): Promise<{ accessKeyId?: string; secretAccessKey?: string }> {
  return r.s3?.keysFile ? JSON.parse(await readFile(r.s3.keysFile, "utf8")) : {};
}

async function davLogin(r: RepoConf): Promise<{ username?: string; password?: string }> {
  return r.webdav?.keysFile ? JSON.parse(await readFile(r.webdav.keysFile, "utf8")) : {};
}

/** The address of a repository as the form edits it; the secret key never leaves the server. */
export async function repoConnection(svc: Service, name: string) {
  const r = conf(svc, name);
  if (isS3Url(r.url)) {
    const l = parseS3Url(r.url);
    const k = await s3Keys(r).catch(() => ({}) as { accessKeyId?: string });
    return { type: "s3", url: r.url, endpoint: l.endpoint, bucket: l.bucket, prefix: l.prefix, region: r.s3?.region ?? "", pathStyle: !!r.s3?.pathStyle, accessKeyId: k.accessKeyId ?? "", secretSet: !!(k as any).secretAccessKey };
  }
  if (isWebdavUrl(r.url)) {
    const k = await davLogin(r).catch(() => ({}) as { username?: string; password?: string });
    return { type: "webdav", url: r.url, address: parseWebdavUrl(r.url).base, username: k.username ?? "", passwordSet: !!k.password, fingerprint: r.webdav?.fingerprint ?? "", caSet: !!r.webdav?.caFile };
  }
  if (r.url.startsWith("sftp://")) {
    const u = new URL(r.url);
    return { type: "sftp", url: r.url, user: decodeURIComponent(u.username), host: u.hostname, port: u.port ? Number(u.port) : null, path: decodeURIComponent(u.pathname) };
  }
  return { type: "local", url: r.url, path: r.url };
}

/** host:port of an address; a saved secret goes only to the host it was saved for. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
};

/** The new address from a form: S3 fields (a blank secret keeps the saved one on the same host) or a URL. */
async function target(svc: Service, name: string, b: any) {
  const r = conf(svc, name);
  if (b?.type === "s3") {
    const old = await s3Keys(r).catch(() => ({}) as { accessKeyId?: string; secretAccessKey?: string });
    const keys = { accessKeyId: String(b.accessKeyId ?? "").trim() || old.accessKeyId, secretAccessKey: String(b.secretAccessKey ?? "").trim() || old.secretAccessKey };
    if (keys.accessKeyId !== old.accessKeyId && !String(b.secretAccessKey ?? "").trim()) throw new HttpError(400, "A new access key needs its secret key too");
    const s3 = s3FromBody({ ...b, ...keys });
    const kept = !String(b.secretAccessKey ?? "").trim() && !!old.secretAccessKey;
    if (kept && (!isS3Url(r.url) || hostOf(parseS3Url(s3.url).endpoint) !== hostOf(parseS3Url(r.url).endpoint)))
      throw new HttpError(400, "The address is on another host: enter the secret key again (the saved one is not sent there)");
    return { url: s3.url, s3, dav: null, backend: s3.backend() };
  }
  if (b?.type === "webdav") {
    // A blank password keeps the saved one (same login); no new CA keeps the pinned one unless a fingerprint replaces it.
    const old = await davLogin(r).catch(() => ({}) as { username?: string; password?: string });
    const username = String(b.username ?? "").trim() || old.username;
    const password = typeof b.password === "string" && b.password ? b.password : username === old.username ? old.password : undefined;
    if (!password) throw new HttpError(400, "A new login needs its password too");
    const keepCa = !b.ca && b.keepCa !== false && !b.fingerprint && r.webdav?.caFile ? await readFile(r.webdav.caFile, "utf8").catch(() => undefined) : undefined;
    const dav = webdavFromBody({ ...b, username, password, ca: b.ca || keepCa });
    const kept = !(typeof b.password === "string" && b.password);
    if (kept && (!isWebdavUrl(r.url) || hostOf(parseWebdavUrl(dav.url).base) !== hostOf(parseWebdavUrl(r.url).base)))
      throw new HttpError(400, "The address is on another host: enter the password again (the saved one is not sent there)");
    // Same host, weaker protection: the saved password is not sent in clear text or to a server no longer verified.
    if (kept && dav.insecure && !r.url.startsWith("webdav+http://"))
      throw new HttpError(400, "The address is now plain http: enter the password again (the saved one is not sent unencrypted)");
    if (kept && (r.webdav?.fingerprint || r.webdav?.caFile) && !dav.fingerprint && !dav.ca)
      throw new HttpError(400, "The pinned certificate is removed: enter the password again (the saved one is not sent to a server Arca cannot verify)");
    return { url: dav.url, s3: null, dav, backend: dav.backend() };
  }
  const url = typeof b?.url === "string" ? b.url.trim() : "";
  if (!url) throw new HttpError(400, "url is required");
  if (isS3Url(url)) throw new HttpError(400, "An S3 address takes its keys: send type s3 with the fields");
  if (isWebdavUrl(url)) throw new HttpError(400, "A WebDAV address takes its login: send type webdav with the fields");
  try {
    return { url, s3: null, dav: null, backend: openBackend(url) };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
}

/**
 * Is the new address the same repository? Its `config` id must be the one this server knows, and the password must
 * open it. A copy of the repository (a mirrored bucket) has the same id and counts as the same.
 */
/** The id this server knows for a repository: recorded when it was opened, or read now at the old address. */
async function knownId(svc: Service, name: string, r: RepoConf): Promise<string | null> {
  const kept = svc.db.getValue<string>(`repo-id:${name}`);
  if (kept) return kept;
  let be;
  try {
    be = await repoBackend(r);
    const id = (JSON.parse(new TextDecoder().decode(await be.get("config"))) as { id?: string }).id ?? null;
    if (id) svc.db.setValue(`repo-id:${name}`, id);
    return id;
  } catch {
    return null; // the old storage is gone: nothing to compare with
  } finally {
    await be?.close().catch(() => {});
  }
}

export async function testConnection(svc: Service, name: string, b: any) {
  const r = conf(svc, name);
  const known = await knownId(svc, name, r);
  const t = await target(svc, name, b);
  try {
    let id: string;
    try {
      id = (JSON.parse(new TextDecoder().decode(await t.backend.get("config"))) as { id: string }).id;
    } catch (e: any) {
      if (e instanceof NotFoundError) return { reachable: true, url: t.url, same: false, id: null, expected: known, error: "There is no Arca repository at this address" };
      // WebDAV: the same detail as in Add repository (a certificate to compare and pin, the field to fix)
      const dav = t.dav ? await davFailure(e, t.url, "read", t.dav.fingerprint) : {};
      return { reachable: false, url: t.url, same: false, id: null, expected: known, error: e?.message ?? String(e), ...dav };
    }
    if (known && id !== known)
      return { reachable: true, url: t.url, same: false, id, expected: known, error: `This is another repository (id ${id.slice(0, 12)}, expected ${known.slice(0, 12)})` };
    try {
      const repo = await Repository.open(t.backend, await repoPassword(name, r));
      await repo.close().catch(() => {});
    } catch (e: any) {
      return { reachable: true, url: t.url, same: false, id, expected: known, error: `The password of ${name} does not open it: ${e.message}` };
    }
    // Without a known id only the password matched, and another repository made with the same password would too
    if (!known)
      return { reachable: true, url: t.url, same: false, unconfirmed: true, id, expected: null, error: `Cannot confirm it is the same repository: this server has no record of the id of ${name} and its old address does not answer. The password opens repository ${id.slice(0, 12)}.` };
    const protection = t.backend instanceof S3Backend ? await t.backend.protection().catch(() => null) : undefined;
    return { reachable: true, url: t.url, same: true, id, expected: known, error: null, ...(protection !== undefined ? { protection } : {}) };
  } finally {
    await t.backend.close().catch(() => {});
  }
}

/**
 * Does a printed recovery kit still describe this repository? Its address (with a pinned fingerprint, S3 region and
 * addressing) and whether a CA file must be kept with it; a newly given CA is a different file to keep.
 */
export function kitDiffers(before: Parameters<typeof kitUrl>[0] & { webdav?: { caFile?: string } }, after: typeof before, newCa: boolean) {
  return kitUrl(before) !== kitUrl(after) || !!before.webdav?.caFile !== !!after.webdav?.caFile || (!!after.webdav?.caFile && newCa);
}

/** Save a new address (and keys) for the same repository. Snapshots, schedules and sources stay as they are. */
export async function updateConnection(svc: Service, name: string, b: any) {
  const r = conf(svc, name);
  const busy = svc.busy(name);
  if (busy.length) throw new HttpError(409, `${name} is in use (${busy.map((x: any) => `${x.kind} #${x.id}`).join(", ")}): wait until it finishes`);
  const test = await testConnection(svc, name, b);
  // An unconfirmed repository is taken only when the person confirmed that very id
  const confirmed = (test as any).unconfirmed && typeof b?.confirmId === "string" && b.confirmId === test.id;
  if (!test.same && !confirmed) throw new HttpError(409, test.error ?? "Not the same repository");
  const t = await target(svc, name, b);
  await t.backend.close().catch(() => {});
  const oldFiles = [r.s3?.keysFile, r.webdav?.keysFile, r.webdav?.caFile].filter(Boolean) as string[];
  const before = structuredClone(r);
  // New keys go to new files, so a failed save leaves the old ones in place.
  const keysFile = t.s3 ? await store(svc).writeSecret(`${name}.s3-${Date.now().toString(36)}.json`, JSON.stringify(t.s3.keys)) : undefined;
  const dav = t.dav ? await davFiles(svc, name, t.dav) : undefined;
  const newFiles = [keysFile, dav?.keysFile, dav?.caFile].filter(Boolean) as string[];
  try {
    await save(svc, (raw) => {
      const x = raw.repos[name];
      x.url = t.url;
      if (t.s3) x.s3 = { ...(t.s3.region ? { region: t.s3.region } : {}), pathStyle: t.s3.pathStyle, keysFile };
      else delete x.s3;
      if (dav) x.webdav = dav;
      else delete x.webdav;
    });
  } catch (e) {
    for (const f of newFiles) await rm(f, { force: true });
    throw e;
  }
  for (const f of oldFiles) if (!newFiles.includes(f)) await rm(f, { force: true }).catch(() => {});
  svc.db.setValue(`repo-id:${name}`, test.id);
  await svc.computeRepoStats(name).catch(() => {});
  // The address (with a pinned fingerprint) and a pinned CA are in the recovery kit: a sheet printed before shows the
  // old ones, so it is no longer "saved".
  const kitChanged = kitDiffers(before, conf(svc, name), typeof b?.ca === "string" && !!b.ca.trim());
  const kit = svc.db.getValue<{ saved: Record<string, boolean>; testedAt: string | null }>("recovery-state");
  if (kit?.saved[name] && kitChanged) {
    kit.saved[name] = false;
    svc.db.setValue("recovery-state", kit);
  }
  return { name, url: t.url, id: test.id, kitChanged };
}

// ── passwords ──

export async function listKeys(svc: Service, name: string) {
  const repo = await svc.repo(name);
  return { keys: await repo.listKeys() };
}

export async function addKey(svc: Service, name: string, b: any) {
  if (typeof b?.password !== "string" || b.password.length < 8) throw new HttpError(400, "The password must have at least 8 characters");
  const label = typeof b.label === "string" ? b.label.trim().slice(0, 64) : "";
  if (label && !/^[\w .@-]+$/.test(label)) throw new HttpError(400, "Name: letters, digits, space, . @ _ -");
  const repo = await svc.repo(name);
  const id = await repo.addKey(b.password, svc.kdf, label || undefined);
  return { id, keys: await repo.listKeys() };
}

export async function removeKey(svc: Service, name: string, id: string) {
  const repo = await svc.repo(name);
  try {
    await repo.removeKey(id);
  } catch (e: any) {
    if (e instanceof NotFoundError) throw new HttpError(404, `No such password: ${id.slice(0, 12)}`);
    throw new HttpError(409, e.message);
  }
  return { removed: id, keys: await repo.listKeys() };
}

// ── locks ──

const ours = (l: { host: string; pid: number }) => l.host === hostname() && l.pid === process.pid;

export async function locks(svc: Service, name: string) {
  const repo = await svc.repo(name);
  return { locks: (await listLocks(repo)).map((l) => ({ ...l, ours: ours(l) })), staleAfterMin: 30 };
}

/** Remove a lock. Not one this server holds for a job that is running: that job would lose its protection. */
export async function unlock(svc: Service, name: string, id: string) {
  const repo = await svc.repo(name);
  const l = (await listLocks(repo)).find((x) => x.id === id);
  if (!l) throw new HttpError(404, "No such lock (it may have been released meanwhile)");
  if (ours(l) && svc.busy(name).length) throw new HttpError(409, `This server holds the lock for a running ${l.what}: cancel the run instead`);
  await removeLock(repo, id);
  return { removed: id, lock: l };
}
