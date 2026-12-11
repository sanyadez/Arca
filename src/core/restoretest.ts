/**
 * Restore test: restore a random sample of files from a snapshot into a scratch directory, compare them with the
 * snapshot and remove them again. It proves that the data can be read back from the storage and decrypted, and that
 * the files come out as they went in; it does not compare with the live folder.
 *
 * The scratch directory is guarded: a test works only inside a directory of its own that it has just created
 * (mode 700), never follows symlinks there, and removes only that directory.
 */
import { createHash, randomInt } from "node:crypto";
import { lstat, mkdir, open, readdir, rm, stat, statfs, utimes, chmod, lchown } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { NotFoundError } from "../backends/types";
import type { Repository } from "./repo";
import { type TreeNode, loadTree } from "./tree";

export const RESTORE_TEST_DEFAULTS = { schedule: "0 7 1 * *", files: 200, maxBytes: 5 * 1024 ** 3 };

export type ProblemKind = "pack-missing" | "size" | "content" | "mode";

export interface RestoreTestProblem {
  severity: "error" | "warning";
  kind: ProblemKind;
  source: string;
  snapshot: string;
  path: string;
  expected?: string;
  actual?: string;
  pack?: string;
}

export interface SourceTestResult {
  source: string;
  snapshot: string;
  time: string;
  /** Files picked from the snapshot, and how many it has. */
  picked: number;
  total: number;
  /** Picked files that could be written out at all (picked minus unreadable ones). */
  restored: number;
  /** Restored files identical to the snapshot. */
  verified: number;
  /** Picked files that did not come out as in the snapshot (unreadable included). */
  mismatched: number;
  bytes: number;
  ms: number;
  /** The limit that stopped the sample, if one did. */
  limit: "files" | "bytes" | null;
}

/** A small seeded random generator (mulberry32): the same seed picks the same files again. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const newSeed = () => randomInt(1, 2 ** 31 - 1);

/** Every file of a snapshot with its path, and the folders that could not be read (their files are not counted). */
export async function snapshotFiles(repo: Repository, tree: string, signal?: AbortSignal, unreadable: { path: string; error: unknown; tree: string }[] = []): Promise<{ path: string; node: TreeNode }[]> {
  const out: { path: string; node: TreeNode }[] = [];
  const walk = async (id: string, prefix: string) => {
    signal?.throwIfAborted();
    let t;
    try {
      t = await loadTree(repo, id);
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      unreadable.push({ path: prefix || "/", error: e, tree: id });
      return;
    }
    for (const n of t.nodes) {
      const p = prefix ? `${prefix}/${n.name}` : n.name;
      if (n.type === "file") out.push({ path: p, node: n });
      else if (n.type === "dir" && n.subtree) await walk(n.subtree, p);
    }
  };
  await walk(tree, "");
  return out;
}

/**
 * The files to test: random ones until `files` are picked or the next would pass `maxBytes`, whichever comes first.
 * A file larger than what is left is passed over (a few times), so one huge file does not end the sample.
 */
export function pickSample<T extends { node: TreeNode }>(all: T[], o: { files: number; maxBytes: number; seed: number; full?: boolean }) {
  if (o.full) return { picked: all.slice(), limit: null as SourceTestResult["limit"] };
  const r = rng(o.seed);
  const idx = all.map((_, i) => i);
  const picked: T[] = [];
  let bytes = 0;
  let limit: SourceTestResult["limit"] = null;
  let passedOver = 0;
  for (let i = 0; i < idx.length; i++) {
    const j = i + Math.floor(r() * (idx.length - i));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
    const f = all[idx[i]!]!;
    const size = f.node.size ?? 0;
    if (picked.length >= o.files) {
      limit = "files";
      break;
    }
    if (bytes + size > o.maxBytes) {
      limit = "bytes";
      if (++passedOver > 50) break;
      continue;
    }
    picked.push(f);
    bytes += size;
  }
  return { picked, limit };
}

/** Restore the picked files of one snapshot into dir (flat, numbered) and compare each with the snapshot. */
export async function testSnapshot(
  repo: Repository,
  snap: { id: string; source: string; time: string; tree: string },
  dir: string,
  o: { files: number; maxBytes: number; seed: number; full?: boolean; owners: boolean; signal?: AbortSignal; onFile?: (bytes: number) => void },
): Promise<{ result: SourceTestResult; problems: RestoreTestProblem[] }> {
  const t0 = Date.now();
  const unreadable: { path: string; error: any; tree: string }[] = [];
  const all = await snapshotFiles(repo, snap.tree, o.signal, unreadable);
  const { picked, limit } = pickSample(all, o);
  const problems: RestoreTestProblem[] = [];
  const res: SourceTestResult = { source: snap.source, snapshot: snap.id, time: snap.time, picked: picked.length, total: all.length, restored: 0, verified: 0, mismatched: 0, bytes: 0, ms: 0, limit };
  const problem = (p: Omit<RestoreTestProblem, "source" | "snapshot">) => problems.push({ source: snap.source, snapshot: snap.id, ...p });
  // A folder listing that cannot be read: none of its files can be restored.
  for (const u of unreadable) {
    const missing = u.error instanceof NotFoundError || /is not in the index/.test(u.error?.message ?? "");
    const pack = repo.lookup(u.tree)?.pack;
    problem({ severity: "error", kind: missing ? "pack-missing" : "content", path: u.path.endsWith("/") ? u.path : `${u.path}/`, ...(pack ? { pack } : {}), actual: `folder listing unreadable: ${u.error?.message ?? u.error}` });
  }

  for (const [i, f] of picked.entries()) {
    o.signal?.throwIfAborted();
    const n = f.node;
    const abs = join(dir, String(i));
    let written = 0;
    let ok = true;
    let current = "";
    const fh = await open(abs, "wx", 0o600);
    try {
      for (const id of n.content ?? []) {
        o.signal?.throwIfAborted();
        current = id;
        const data = await repo.loadBlob(id);
        await fh.write(data);
        written += data.length;
        o.onFile?.(data.length);
      }
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      ok = false;
      const missing = e instanceof NotFoundError || /is not in the index/.test(e?.message ?? "");
      const pack = repo.lookup(current)?.pack;
      problem({ severity: "error", kind: missing ? "pack-missing" : "content", path: f.path, ...(pack ? { pack } : {}), actual: e?.message ?? String(e) });
    } finally {
      await fh.close();
    }
    res.bytes += written;
    if (!ok) {
      res.mismatched++;
      await rm(abs, { force: true });
      continue;
    }
    res.restored++;
    if (written !== (n.size ?? 0)) {
      problem({ severity: "error", kind: "size", path: f.path, expected: String(n.size ?? 0), actual: String(written) });
      res.mismatched++;
      await rm(abs, { force: true });
      continue;
    }
    // Content: chunking the restored file again must give exactly the snapshot's chunk ids (keyed SHA-256).
    const ids: string[] = [];
    const rf = await open(abs, "r");
    try {
      for await (const chunk of repo.chunker.chunksOfFile(rf)) ids.push(repo.blobId(chunk));
    } finally {
      await rf.close();
    }
    const want = n.content ?? [];
    if (ids.length !== want.length || ids.some((x, k) => x !== want[k])) {
      problem({ severity: "error", kind: "content", path: f.path, expected: sha(want), actual: sha(ids) });
      res.mismatched++;
      await rm(abs, { force: true });
      continue;
    }
    // Metadata as restore sets it: owners first (chown clears setuid/setgid), then mode, then times.
    if (o.owners) await lchown(abs, n.uid, n.gid).catch(() => {});
    await chmod(abs, n.mode).catch(() => {});
    await utimes(abs, n.mtime / 1000, n.mtime / 1000).catch(() => {});
    const st = await stat(abs);
    const meta: string[] = [];
    if ((st.mode & 0o7777) !== n.mode) meta.push(`mode ${oct(n.mode)} → ${oct(st.mode & 0o7777)}`);
    if (Math.abs(st.mtimeMs - n.mtime) >= 1) meta.push(`mtime ${new Date(n.mtime).toISOString()} → ${new Date(st.mtimeMs).toISOString()}`);
    if (o.owners && (st.uid !== n.uid || st.gid !== n.gid)) meta.push(`owner ${n.uid}:${n.gid} → ${st.uid}:${st.gid}`);
    if (meta.length) {
      problem({ severity: "warning", kind: "mode", path: f.path, expected: meta.map((m) => m.split(" → ")[0]).join(", "), actual: meta.map((m) => `${m.split(" ")[0]} ${m.split(" → ")[1]}`).join(", ") });
      res.mismatched++;
    } else res.verified++;
    await rm(abs, { force: true });
  }
  res.ms = Date.now() - t0;
  return { result: res, problems };
}

const sha = (ids: string[]) => createHash("sha256").update(ids.join(",")).digest("hex").slice(0, 16);
const oct = (m: number) => m.toString(8).padStart(4, "0");

// ── the scratch directory ──

/** Why `base` cannot hold restore tests, or null. `forbidden`: folders it must not lie in (sources, local repositories). */
export async function checkScratch(base: string, forbidden: string[], o: { leftovers?: string[] } = {}): Promise<string | null> {
  if (!isAbsolute(base)) return "The folder must be an absolute path";
  const abs = resolve(base);
  for (const f of forbidden) {
    const rel = relative(resolve(f), abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return `The folder is inside ${f}: restored files would end up in a backup or a repository`;
    const back = relative(abs, resolve(f));
    if (!back.startsWith("..") && !isAbsolute(back)) return `The folder contains ${f}`;
  }
  const s = await lstat(abs).catch(() => null);
  if (!s) return null; // created on first use
  if (s.isSymbolicLink()) return "The folder is a symlink: give the real path";
  if (!s.isDirectory()) return "Not a folder";
  if (process.getuid && s.uid !== process.getuid()) return `The folder belongs to another user (uid ${s.uid})`;
  const left = new Set(o.leftovers ?? []);
  const other = (await readdir(abs)).filter((x) => !left.has(x));
  if (other.length) return `The folder is not empty (${other.slice(0, 3).join(", ")}${other.length > 3 ? ", …" : ""}): give an empty one`;
  return null;
}

/** Free bytes where base is (or would be created). */
export async function freeBytes(base: string): Promise<number | null> {
  let p = resolve(base);
  for (;;) {
    const s = await statfs(p).catch(() => null);
    if (s) return s.bavail * s.bsize;
    const up = resolve(p, "..");
    if (up === p) return null;
    p = up;
  }
}

/** Creates base (700) if needed and a new run directory inside it (700). Fails if the run directory exists. */
export async function makeRunDir(base: string, name: string): Promise<string> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = join(resolve(base), name);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

/** Removes a run directory made by makeRunDir; does nothing if it is gone or is not a plain directory. */
export async function removeRunDir(dir: string) {
  const s = await lstat(dir).catch(() => null);
  if (!s || !s.isDirectory() || s.isSymbolicLink()) return;
  // rm does not follow symlinks inside: it removes the links themselves.
  await rm(dir, { recursive: true, force: true });
}
