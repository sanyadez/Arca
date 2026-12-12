/**
 * Snapshot source: where the files come from — a local directory, SSH (src/sources/ssh.ts), later a client on the machine.
 * Backup works in two passes: first `list()` returns the whole state (no content), then `read()` streams the content
 * of only the changed files. So a remote source needs just two requests per snapshot.
 */
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export type EntryType = "file" | "dir" | "symlink";

export interface SourceEntry {
  /** Path relative to the source root, "/" separator. */
  path: string;
  type: EntryType;
  mode: number; // 0o7777
  uid: number;
  gid: number;
  mtime: number; // ms
  size: number;
  ino: number;
  target?: string;
}

export interface ListResult {
  /** Every directory comes before its contents. */
  entries: SourceEntry[];
  errors: { path: string; error: string }[];
  /** Folders kept empty, their contents left out on purpose (ListOptions). */
  skipped?: { path: string; why: "cache" | "filesystem" }[];
}

/** What a folder source leaves out by itself, besides the exclude patterns. */
export interface ListOptions {
  /** Contents of folders marked as a cache (CACHEDIR.TAG with the right signature); the tag itself is kept. */
  skipCaches?: boolean;
  /** Contents of other file systems mounted below the folder (a NAS, /proc); the mount point is kept. */
  oneFilesystem?: boolean;
}

export const CACHE_TAG = "CACHEDIR.TAG";
/** https://bford.info/cachedir/: a file only named so does not make a folder a cache. */
export const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

/** Whether what the reader returns starts with the signature. */
async function hasSignature(r: ByteReader): Promise<boolean> {
  const buf = new Uint8Array(CACHE_SIGNATURE.length);
  let n = 0;
  while (n < buf.length) {
    const k = await r.read(buf, n, buf.length - n);
    if (!k) break;
    n += k;
  }
  return n === buf.length && new TextDecoder().decode(buf) === CACHE_SIGNATURE;
}

/** Drop the contents of cache folders from a listing already made (a remote source). The root counts as no cache. */
export async function dropCaches(l: ListResult, read: (paths: string[]) => AsyncGenerator<ReadItem>): Promise<ListResult> {
  const tags = l.entries.filter((e) => e.type === "file" && e.path.endsWith(`/${CACHE_TAG}`) && e.size >= CACHE_SIGNATURE.length && e.size < 1 << 20).map((e) => e.path);
  const caches = new Set<string>();
  for await (const f of read(tags)) if (f.reader && (await hasSignature(f.reader))) caches.add(f.path.slice(0, -CACHE_TAG.length - 1));
  if (!caches.size) return l;
  const inside = (path: string) => {
    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) if (caches.has(path.slice(0, i))) return path.slice(0, i);
    return null;
  };
  const entries = l.entries.filter((e) => {
    const c = inside(e.path);
    return c === null || e.path === `${c}/${CACHE_TAG}`;
  });
  const skipped = [...caches].filter((c) => inside(c) === null).map((path) => ({ path, why: "cache" as const }));
  return { ...l, entries, skipped: [...(l.skipped ?? []), ...skipped] };
}

export interface FolderSummary {
  files: number;
  size: number;
  /** Folders up to `depth` levels with what they hold, for choosing what to back up. */
  dirs: { path: string; size: number; files: number }[];
  errors: { path: string; error: string }[];
}

export function summarizeListing(l: ListResult, depth = 2): FolderSummary {
  const dirs = new Map<string, { size: number; files: number }>();
  let size = 0;
  let files = 0;
  for (const e of l.entries) {
    if (e.type === "dir" && e.path.split("/").length <= depth) dirs.set(e.path, dirs.get(e.path) ?? { size: 0, files: 0 });
    if (e.type !== "file") continue;
    files++;
    size += e.size;
    const parts = e.path.split("/");
    for (let i = 1; i <= Math.min(depth, parts.length - 1); i++) {
      const d = parts.slice(0, i).join("/");
      const v = dirs.get(d) ?? { size: 0, files: 0 };
      v.size += e.size;
      v.files++;
      dirs.set(d, v);
    }
  }
  return { files, size, dirs: [...dirs].map(([path, v]) => ({ path, ...v })).sort((a, c) => a.path.localeCompare(c.path)), errors: l.errors.slice(0, 20) };
}

/** Sequential read: like FileHandle.read but without a position. 0 means EOF. */
export interface ByteReader {
  read(buf: Uint8Array, offset: number, length: number): Promise<number>;
}

export interface ReadItem {
  path: string;
  reader?: ByteReader;
  error?: string;
}

export interface Source {
  /** Description for snapshots and logs, without secrets (absolute path or ssh://…). */
  readonly label: string;
  /** Host the snapshot is taken from (for grouping snapshots); undefined means this one. */
  readonly host?: string;
  /** skipDir: do not descend into a directory (exclusion); a remote source may ignore it. */
  list(skipDir?: (rel: string) => boolean): Promise<ListResult>;
  /**
   * File contents in the order of `paths`. A reader is valid only until the next iteration step.
   * A file that could not be read yields an item with error.
   */
  read(paths: string[]): AsyncGenerator<ReadItem>;
  close(): Promise<void>;
}

export class LocalSource implements Source {
  readonly root: string;
  readonly label: string;
  readonly host = undefined;
  constructor(
    root: string,
    private opts: ListOptions = {},
  ) {
    this.root = resolve(root);
    this.label = this.root;
  }

  async list(skipDir?: (rel: string) => boolean): Promise<ListResult> {
    const st = await lstat(this.root).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`Not a directory: ${this.root}`);
    const res: ListResult = { entries: [], errors: [] };
    const skipped: NonNullable<ListResult["skipped"]> = (res.skipped = []);
    const walk = async (rel: string) => {
      let names: string[];
      try {
        names = (await readdir(rel ? join(this.root, rel) : this.root)).sort();
      } catch (e: any) {
        res.errors.push({ path: rel, error: e?.message ?? String(e) });
        return false;
      }
      // The folder somebody chose to back up is not skipped as a whole, even if it is marked.
      if (rel && this.opts.skipCaches && names.includes(CACHE_TAG) && (await this.isCacheTag(`${rel}/${CACHE_TAG}`))) {
        skipped.push({ path: rel, why: "cache" });
        names = [CACHE_TAG];
      }
      for (const name of names) {
        const r = rel ? `${rel}/${name}` : name;
        const a = join(this.root, r);
        try {
          const s = await lstat(a);
          const base = { path: r, mode: s.mode & 0o7777, uid: s.uid, gid: s.gid, mtime: Math.floor(s.mtimeMs), size: s.size, ino: s.ino };
          if (s.isDirectory()) {
            if (skipDir?.(r)) continue;
            const at = res.entries.push({ ...base, type: "dir", size: 0 }) - 1;
            if (this.opts.oneFilesystem && s.dev !== st.dev) {
              skipped.push({ path: r, why: "filesystem" });
              continue;
            }
            // Unreadable directory: drop its own entry too, the error is already recorded.
            if (!(await walk(r))) res.entries.splice(at, res.entries.length - at);
          } else if (s.isFile()) res.entries.push({ ...base, type: "file" });
          else if (s.isSymbolicLink()) res.entries.push({ ...base, type: "symlink", target: await readlink(a) });
          // Sockets, FIFOs and devices are skipped.
        } catch (e: any) {
          res.errors.push({ path: r, error: e?.message ?? String(e) });
        }
      }
      return true;
    };
    await walk("");
    return res;
  }

  private async isCacheTag(rel: string): Promise<boolean> {
    const path = join(this.root, rel);
    try {
      if (!(await lstat(path)).isFile()) return false; // a link or a pipe is no tag
      const fh = await open(path, "r");
      try {
        return await hasSignature({ read: async (b, o, l) => (await fh.read(b, o, l, null)).bytesRead });
      } finally {
        await fh.close();
      }
    } catch {
      return false; // it cannot be read: back the folder up, the error is reported then
    }
  }

  async *read(paths: string[]): AsyncGenerator<ReadItem> {
    for (const path of paths) {
      let fh;
      try {
        fh = await open(join(this.root, path), "r");
      } catch (e: any) {
        yield { path, error: e?.message ?? String(e) };
        continue;
      }
      try {
        yield { path, reader: { read: async (b, o, l) => (await fh.read(b, o, l, null)).bytesRead } };
      } finally {
        await fh.close();
      }
    }
  }

  async close() {}
}
