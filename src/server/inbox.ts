/**
 * Files that cross the server boundary for agents.
 *
 * In: inbox sources (`inbox://<name>`). An agent uploads files through MCP and each upload becomes one
 * snapshot of the source. Small uploads come inline (inbox_put); big ones go to one-time PUT links
 * (inbox_upload_url) and are committed with inbox_commit. Files are staged in <dataDir>/inbox/<id>,
 * backed up from there and removed; a rejected or interrupted upload stores nothing.
 *
 * Out: restored files for tokens with the restore scope (restore_get). Small files come back inline;
 * folders and big files as a one-time link to a .tar.zst that works once and for 15 minutes.
 * Every upload and every delivery is a run in the history, with the name of the token.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LocalSource } from "../core/source";
import { findNode, splitPath } from "../core/tree";
import { formatBytes } from "../util";
import { INBOX_DEFAULTS, type TokenConf } from "./config";
import type { Service } from "./service";
import { HttpError } from "./service";
import { isInboxSource } from "../sources";
import { DownloadStopped, nodeSize, snapshotTar, zstdStream } from "./tarout";

/** Most an inline reply or upload carries (decoded bytes). */
export const INLINE_MAX = 8 * 1024 * 1024;
export const LINK_TTL_MS = 15 * 60_000;
const NOTE_MAX = 500;
const LABEL_MAX = 100;

export type RejectCode = "too_large" | "too_many_files" | "type_not_allowed" | "no_access" | "repo_full" | "invalid";

const HINTS: Record<RejectCode, string> = {
  too_large: "Split the upload, or raise the limit of this inbox.",
  too_many_files: "Split the upload, or raise the limit of this inbox.",
  type_not_allowed: "Upload only the allowed file types, or allow this type for the inbox.",
  no_access: "Give the token access to this inbox (Access, inbox scope).",
  repo_full: "Prune, keep fewer uploads, or give the repository more space.",
  invalid: "Use relative paths without . or .. segments, each file once.",
};

export interface UploadMeta {
  agent: string;
  session?: string;
  note?: string;
  files: number;
  bytes: number;
}

interface FileDecl {
  path: string;
  size: number;
}

interface Pending {
  id: string;
  source: string;
  tokenSha: string;
  meta: UploadMeta;
  dir: string;
  started: string;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
  files: (FileDecl & { key: string; received: number; done: boolean; writing: boolean })[];
}

interface Download {
  repo: string;
  snapId: string;
  tree: string;
  path: string;
  rootName: string;
  filename: string;
  runId: number;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
  /** One file as it is (the blobs of its content), not a .tar.zst. */
  raw?: string[];
}

const key = () => randomBytes(24).toString("base64url");

/** A staged upload seen as the inbox, not as a temporary directory. */
class StagedSource extends LocalSource {
  constructor(dir: string, label: string) {
    super(dir);
    (this as { label: string }).label = label;
  }
}

/** Check one path an agent sent: relative, no . or .., no empty segments; "a\\b" is a name, not a folder. */
export function cleanPath(p: unknown): string | null {
  if (typeof p !== "string") return null;
  const s = p.replace(/^\.\/+/, "");
  if (!s || s.length > 1024 || s.startsWith("/") || s.includes("\0")) return null;
  const parts = s.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return null;
  return parts.join("/");
}

const extOf = (p: string) => {
  const base = p.slice(p.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
};

const label = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

export class Inbox {
  private pending = new Map<string, Pending>();
  private downloads = new Map<string, Download>();

  constructor(private svc: Service) {}

  private get root() {
    return join(this.svc.cfg.dataDir, "inbox");
  }

  /** Staged files of a previous process are leftovers: nothing refers to them. */
  async cleanup() {
    await rm(this.root, { recursive: true, force: true }).catch(() => {});
  }

  canUpload(who: TokenConf, source: string) {
    return who.scopes.includes("admin") || (who.scopes.includes("inbox") && !!who.inbox?.includes(source));
  }

  /** Inbox sources this token may upload into. */
  sourcesFor(who: TokenConf) {
    return Object.entries(this.svc.cfg.sources)
      .filter(([n, s]) => isInboxSource(s.path) && this.canUpload(who, n))
      .map(([name, s]) => ({ name, description: s.description ?? null, limits: this.limits(name) }));
  }

  limits(source: string) {
    const l = this.svc.cfg.sources[source]?.inbox ?? {};
    return { maxBytes: l.maxBytes ?? INBOX_DEFAULTS.maxBytes, maxFiles: l.maxFiles ?? INBOX_DEFAULTS.maxFiles, allowedExt: l.allowedExt ?? null };
  }

  private inboxSource(name: unknown) {
    const s = typeof name === "string" ? this.svc.cfg.sources[name] : undefined;
    if (!s || !isInboxSource(s.path)) throw new HttpError(404, `Unknown inbox: ${name} (inbox_list shows yours)`);
    return { name: name as string, s };
  }

  /** Record a refused upload (it shows on the inbox page) and throw it to the caller. */
  private reject(source: string, meta: UploadMeta, code: RejectCode, reason: string, paths: string[] = []): never {
    const s = this.svc.cfg.sources[source]!;
    const id = this.svc.db.start("upload", s.repo, source, `mcp:${meta.agent}`);
    this.svc.db.finish(id, "error", reason, { details: { rejected: { code, hint: HINTS[code] }, ...meta, paths: paths.slice(0, 20) } });
    this.svc.log(`upload ${source} by ${meta.agent} rejected (${code}): ${reason}`);
    const e = new HttpError(code === "no_access" ? 403 : code === "repo_full" ? 507 : code === "invalid" ? 400 : 413, `Rejected (${code}): ${reason}. ${HINTS[code]} Nothing was stored.`);
    Object.assign(e, { code, reason, hint: HINTS[code], runId: id });
    throw e;
  }

  /** Every limit, in the order an agent can fix them. Returns the clean paths. */
  private validate(who: TokenConf, source: string, files: unknown, meta: UploadMeta): string[] {
    const s = this.svc.cfg.sources[source]!;
    if (!this.canUpload(who, source)) this.reject(source, meta, "no_access", `Token ${who.name} cannot upload to ${source}`);
    if (!Array.isArray(files) || files.length === 0) this.reject(source, meta, "invalid", "No files in the upload");
    const paths: string[] = [];
    for (const f of files as any[]) {
      const p = cleanPath(f?.path);
      if (!p) this.reject(source, meta, "invalid", `Invalid file path: ${JSON.stringify(f?.path ?? null).slice(0, 200)}`);
      paths.push(p);
    }
    const seen = new Set<string>();
    for (const p of paths) {
      // "a" and "a/b" cannot both be files.
      if (seen.has(p) || paths.some((q) => q.startsWith(`${p}/`))) this.reject(source, meta, "invalid", `The path ${p} is used twice`, paths);
      seen.add(p);
    }
    const l = this.limits(source);
    if (paths.length > l.maxFiles) this.reject(source, meta, "too_many_files", `${paths.length} files is over the limit of ${l.maxFiles}`, paths);
    if (meta.bytes > l.maxBytes) this.reject(source, meta, "too_large", `${formatBytes(meta.bytes)} is over the ${formatBytes(l.maxBytes)} limit`, paths);
    if (l.allowedExt) {
      const bad = paths.find((p) => !l.allowedExt!.includes(extOf(p)));
      if (bad) this.reject(source, meta, "type_not_allowed", `${bad}: ${extOf(bad) ? `.${extOf(bad)}` : "files without an extension"} not allowed here (allowed: ${l.allowedExt.map((x) => `.${x}`).join(", ")})`, paths);
    }
    const usage = this.svc.repoStats(s.repo)?.usage;
    if (usage && usage.total > 0 && usage.used + meta.bytes > usage.total)
      this.reject(source, meta, "repo_full", `Repository ${s.repo} has ${formatBytes(Math.max(0, usage.total - usage.used))} left`, paths);
    return paths;
  }

  private meta(who: TokenConf, a: any, files: number, bytes: number): UploadMeta {
    return { agent: who.name, session: label(a.session, LABEL_MAX), note: label(a.note, NOTE_MAX), files, bytes };
  }

  private async stageDir() {
    const id = randomBytes(9).toString("base64url");
    const dir = join(this.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return { id, dir };
  }

  /** Back up a staged upload; the staging directory goes away whatever happens. */
  private commitStaged(source: string, dir: string, meta: UploadMeta) {
    const r = this.svc.runUpload(source, new StagedSource(dir, `inbox://${source}`), meta);
    void r.done.finally(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
    return r;
  }

  /** inbox_put: files inline (base64 or UTF-8 text). */
  async put(who: TokenConf, a: any) {
    const { name } = this.inboxSource(a.source);
    const files: any[] = Array.isArray(a.files) ? a.files : [];
    const bodies = files.map((f) => {
      const c = typeof f?.content === "string" ? f.content : "";
      return (f?.encoding ?? "base64") === "base64" ? Buffer.from(c, "base64") : Buffer.from(c, "utf8");
    });
    const bytes = bodies.reduce((n, b) => n + b.length, 0);
    const meta = this.meta(who, a, files.length, bytes);
    const paths = this.validate(who, name, a.files, meta);
    if (bytes > INLINE_MAX)
      throw new HttpError(413, `${formatBytes(bytes)} is too much for one call (at most ${formatBytes(INLINE_MAX)} inline): use inbox_upload_url for big files`);
    const { dir } = await this.stageDir();
    try {
      for (let i = 0; i < paths.length; i++) {
        const f = join(dir, paths[i]!);
        await mkdir(dirname(f), { recursive: true });
        await writeFile(f, bodies[i]!);
      }
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
    return this.commitStaged(name, dir, meta);
  }

  /** inbox_upload_url: one PUT link per file; nothing is visible until inbox_commit. */
  async uploadUrl(who: TokenConf, a: any, origin: string) {
    const { name } = this.inboxSource(a.source);
    const decl: any[] = Array.isArray(a.files) ? a.files : [];
    const sizes = decl.map((f) => Number(f?.size));
    const meta = this.meta(who, a, decl.length, sizes.reduce((n, x) => n + (Number.isFinite(x) && x > 0 ? x : 0), 0));
    if (sizes.some((x) => !Number.isInteger(x) || x < 0)) this.reject(name, meta, "invalid", "Every file needs its size in bytes");
    const paths = this.validate(who, name, a.files, meta);
    const { id, dir } = await this.stageDir();
    const p: Pending = {
      id,
      source: name,
      tokenSha: who.sha256,
      meta,
      dir,
      started: new Date().toISOString(),
      expires: Date.now() + LINK_TTL_MS,
      timer: setTimeout(() => void this.expireUpload(id), LINK_TTL_MS),
      files: paths.map((path, i) => ({ path, size: sizes[i]!, key: key(), received: 0, done: false, writing: false })),
    };
    p.timer.unref?.();
    this.pending.set(id, p);
    return {
      uploadId: id,
      expires: new Date(p.expires).toISOString(),
      files: p.files.map((f) => ({ path: f.path, size: f.size, method: "PUT", url: `${origin}/api/inbox/uploads/${id}/${f.key}` })),
      next: "PUT each file's bytes to its url (for example: curl -T <file> <url>), then call inbox_commit with uploadId. Each link takes one file, within 15 minutes.",
    };
  }

  /** PUT /api/inbox/uploads/<id>/<key>: the link is the credential. */
  async receive(id: string, fileKey: string, req: Request): Promise<Response> {
    const p = this.pending.get(id);
    const f = p?.files.find((x) => x.key === fileKey);
    if (!p || !f || Date.now() > p.expires) return Response.json({ error: "This upload link is used up or has expired" }, { status: 410 });
    if (f.done || f.writing) return Response.json({ error: `${f.path} was already uploaded with this link` }, { status: 409 });
    f.writing = true;
    const out = join(p.dir, f.path);
    await mkdir(dirname(out), { recursive: true });
    const fh = await open(out, "w");
    let n = 0;
    let fail: [number, string] | null = null;
    try {
      if (req.body)
        for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
          n += chunk.length;
          f.received = n;
          if (n > f.size) {
            fail = [413, `${f.path}: more than the declared ${f.size} bytes`];
            break;
          }
          await fh.write(chunk);
        }
      if (!fail && n !== f.size) fail = [400, `${f.path}: got ${n} of the declared ${f.size} bytes`];
    } catch (e: any) {
      fail = [400, `${f.path}: ${e?.message ?? e}`];
    } finally {
      await fh.close();
      f.writing = false;
    }
    if (fail) {
      f.received = 0;
      await rm(out, { force: true });
      return Response.json({ error: `${fail[1]}. Send the file again with the same link.` }, { status: fail[0] });
    }
    f.done = true;
    return Response.json({ ok: true, path: f.path, bytes: n });
  }

  /** inbox_commit: every file is in, make the snapshot. */
  commit(who: TokenConf, uploadId: unknown) {
    const p = typeof uploadId === "string" ? this.pending.get(uploadId) : undefined;
    if (!p || p.tokenSha !== who.sha256) throw new HttpError(404, `Unknown upload: ${uploadId} (it may have expired)`);
    const missing = p.files.filter((f) => !f.done);
    if (missing.length)
      throw new HttpError(409, `${missing.length} of ${p.files.length} files are not uploaded yet: ${missing.slice(0, 10).map((f) => f.path).join(", ")}`);
    clearTimeout(p.timer);
    this.pending.delete(p.id);
    return this.commitStaged(p.source, p.dir, p.meta);
  }

  private async expireUpload(id: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    const s = this.svc.cfg.sources[p.source];
    const done = p.files.filter((f) => f.done).length;
    if (s) {
      const runId = this.svc.db.start("upload", s.repo, p.source, `mcp:${p.meta.agent}`);
      const sent = p.files.reduce((n, f) => n + f.received, 0);
      this.svc.db.finish(runId, "interrupted", `${done} of ${p.files.length} files sent, then the upload expired without inbox_commit`, {
        details: { ...p.meta, received: sent, paths: p.files.slice(0, 20).map((f) => f.path) },
      });
    }
    await rm(p.dir, { recursive: true, force: true }).catch(() => {});
  }

  /** Uploads in progress (for the inbox page). */
  uploading(source: string) {
    return [...this.pending.values()]
      .filter((p) => p.source === source)
      .map((p) => ({
        id: p.id,
        agent: p.meta.agent,
        session: p.meta.session ?? null,
        note: p.meta.note ?? null,
        files: p.files.length,
        filesDone: p.files.filter((f) => f.done).length,
        received: p.files.reduce((n, f) => n + f.received, 0),
        total: p.meta.bytes,
        started: p.started,
        expires: new Date(p.expires).toISOString(),
      }));
  }

  // ── out: restored files ──

  /**
   * restore_get: a file inline, or a one-time .tar.zst link for folders, big files, or when asked.
   * Only the caller's own snapshots unless the token is admin.
   */
  async get(who: TokenConf, a: any, origin: string, trigger: string) {
    if (typeof a.repo !== "string") throw new HttpError(400, "repo is required");
    const repo = await this.svc.repo(a.repo);
    const owner = who.scopes.includes("admin") ? undefined : (who.owner ?? "default");
    const snap = await repo.findSnapshot(String(a.snapshot ?? "latest"), owner ? (s) => s.owner === owner : undefined).catch((e) => {
      throw new HttpError(404, e.message);
    });
    const path = splitPath(String(a.path ?? "")).join("/");
    const node = await findNode(repo, snap.snapshot.tree, path).catch((e) => {
      throw new HttpError(404, e.message);
    });
    const what = path || `snapshot ${snap.id.slice(0, 8)}`;
    if (node.type === "file" && (node.size ?? 0) <= INLINE_MAX && !a.link) {
      const parts: Uint8Array[] = [];
      for (const id of node.content ?? []) parts.push(await repo.loadBlob(id));
      const data = Buffer.concat(parts);
      const text = a.encoding === "base64" ? null : utf8(data);
      const runId = this.svc.db.start("download", a.repo, snap.snapshot.source, trigger);
      this.svc.db.finish(runId, "ok", `Sent ${what} (${formatBytes(data.length)}) in the reply`, {
        snapshot: snap.id,
        details: { path, bytes: data.length, delivery: "inline" },
      });
      return {
        snapshot: snap.id.slice(0, 16),
        path,
        size: data.length,
        mode: node.mode.toString(8),
        mtime: new Date(node.mtime).toISOString(),
        encoding: text !== null ? "utf-8" : "base64",
        content: text ?? data.toString("base64"),
      };
    }
    if (node.type === "symlink") return { snapshot: snap.id.slice(0, 16), path, type: "symlink", target: node.target };
    const size = await nodeSize(repo, node);
    const base = (path ? path.split("/").at(-1)! : `${snap.snapshot.source}-${snap.id.slice(0, 8)}`).replace(/[^\w.-]+/g, "_");
    const raw = a.raw && node.type === "file" ? (node.content ?? []) : undefined;
    const link = this.createDownload(a.repo, snap.id, snap.snapshot.source, snap.snapshot.tree, path, base, trigger, origin, raw);
    if (raw) return { snapshot: snap.id.slice(0, 16), path, type: node.type, files: 1, bytes: size.bytes, ...link, how: `One download within 15 minutes: curl -fo ${link.filename} '<url>'` };
    return {
      snapshot: snap.id.slice(0, 16),
      path,
      type: node.type,
      files: size.files,
      bytes: size.bytes,
      ...link,
      how: `One download within 15 minutes: curl -fo ${link.filename} '<url>' && tar --zstd -xf ${link.filename}`,
    };
  }

  /** A one-time link to a .tar.zst of a path in a snapshot. */
  createDownload(repoName: string, snapId: string, source: string, tree: string, path: string, base: string, trigger: string, origin: string, raw?: string[]) {
    const k = key();
    const runId = this.svc.db.start("download", repoName, source, trigger);
    this.svc.db.markRunning(runId);
    const d: Download = {
      repo: repoName,
      snapId,
      tree,
      path,
      rootName: base,
      filename: raw ? base : `${base}.tar.zst`,
      raw,
      runId,
      expires: Date.now() + LINK_TTL_MS,
      timer: setTimeout(() => {
        if (this.downloads.delete(k)) this.svc.db.finish(runId, "interrupted", `Link for ${path || "the snapshot"} expired unused`, { snapshot: snapId, details: { path, delivery: "link" } });
      }, LINK_TTL_MS),
    };
    d.timer.unref?.();
    this.downloads.set(k, d);
    return { url: `${origin}/api/downloads/${k}`, filename: d.filename, expires: new Date(d.expires).toISOString() };
  }

  /** GET /api/downloads/<key>: works once. */
  async send(k: string): Promise<Response> {
    const d = this.downloads.get(k);
    if (!d || Date.now() > d.expires) return Response.json({ error: "This download link was used or has expired" }, { status: 410 });
    this.downloads.delete(k);
    clearTimeout(d.timer);
    const repo = await this.svc.repo(d.repo);
    const what = d.path || "the snapshot";
    let ended = false;
    const done = (err?: unknown) => {
      if (ended) return;
      ended = true;
      if (err instanceof DownloadStopped)
        this.svc.db.finish(d.runId, "interrupted", `Download of ${what} ${err.message}`, { snapshot: d.snapId, details: { path: d.path, delivery: "link", bytes: err.bytes } });
      else if (err) this.svc.db.finish(d.runId, "error", `Download of ${what} failed: ${(err as any)?.message ?? err}`, { snapshot: d.snapId, details: { path: d.path, delivery: "link" } });
      else this.svc.db.finish(d.runId, "ok", `Downloaded ${what} as ${d.filename}`, { snapshot: d.snapId, details: { path: d.path, delivery: "link" } });
    };
    if (d.raw) {
      const ids = d.raw;
      let i = 0;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          try {
            if (i >= ids.length) {
              c.close();
              done();
              return;
            }
            const b = await repo.loadBlob(ids[i++]!);
            sent += b.length;
            c.enqueue(b);
          } catch (e) {
            done(e);
            c.error(e);
          }
        },
        cancel() {
          done(new DownloadStopped(sent));
        },
      });
      return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${d.filename}"`, "Cache-Control": "no-store" } });
    }
    const body = zstdStream(snapshotTar(repo, d.tree, d.path, d.rootName), done);
    return new Response(body, {
      headers: { "Content-Type": "application/zstd", "Content-Disposition": `attachment; filename="${d.filename}"`, "Cache-Control": "no-store" },
    });
  }

  /** On shutdown: unfinished uploads are recorded as interrupted (their links die with the process). */
  close() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      const s = this.svc.cfg.sources[p.source];
      if (!s) continue;
      const runId = this.svc.db.start("upload", s.repo, p.source, `mcp:${p.meta.agent}`);
      this.svc.db.finish(runId, "interrupted", `${p.files.filter((f) => f.done).length} of ${p.files.length} files sent, then the server stopped`, {
        details: { ...p.meta, received: p.files.reduce((n, f) => n + f.received, 0), paths: p.files.slice(0, 20).map((f) => f.path) },
      });
    }
    this.pending.clear();
    for (const d of this.downloads.values()) clearTimeout(d.timer);
  }
}

/** Text if the bytes are valid UTF-8 without NUL, else null. */
function utf8(b: Uint8Array): string | null {
  if (b.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return null;
  }
}
