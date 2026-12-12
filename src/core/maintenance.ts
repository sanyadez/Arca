/** Maintenance: forget (snapshot retention), prune (garbage collection), check (integrity check), repair of the index. */
import { NotFoundError } from "../backends/types";
import { sha256Hex } from "./crypto";
import { type IndexEntry, type Repository, packPath } from "./repo";
import { type RetentionPolicy, applyRetention } from "./retention";
import { loadTree } from "./tree";

// ── forget ──

export interface ForgetResult {
  kept: { id: string; reasons: string[] }[];
  removed: string[];
}

export async function forget(
  repo: Repository,
  policy: RetentionPolicy,
  o: { dryRun?: boolean; filter?: (s: import("./repo").Snapshot) => boolean } = {},
): Promise<ForgetResult> {
  const all = (await repo.listSnapshots()).filter((x) => !o.filter || o.filter(x.snapshot));
  const d = applyRetention(all, policy);
  if (!o.dryRun) for (const r of d.remove) await repo.deleteSnapshot(r.id);
  return { kept: d.keep.map((k) => ({ id: k.item.id, reasons: k.reasons })), removed: d.remove.map((r) => r.id) };
}

// ── reachability ──

/** All blobs referenced by snapshots. Throws if a tree is missing: prune would be unsafe then. */
export async function reachableBlobs(repo: Repository): Promise<Set<string>> {
  const used = new Set<string>();
  const walk = async (treeId: string) => {
    if (used.has(treeId)) return;
    used.add(treeId);
    const t = await loadTree(repo, treeId);
    for (const n of t.nodes) {
      if (n.type === "dir" && n.subtree) await walk(n.subtree);
      else if (n.type === "file") for (const id of n.content ?? []) used.add(id);
    }
  };
  for (const { snapshot } of await repo.listSnapshots()) await walk(snapshot.tree);
  // The data of an unreadable snapshot cannot be told apart from garbage: refuse rather than guess.
  if (repo.unreadable.size)
    throw new Error(
      `Unreadable snapshot files: ${[...repo.unreadable.keys()].map((id) => id.slice(0, 12)).join(", ")}. Run check, then forget them by id before prune`,
    );
  return used;
}

// ── prune ──

export interface PruneResult {
  packsDeleted: number;
  packsRepacked: number;
  bytesFreed: number;
  orphanPacks: number;
  dryRun: boolean;
}

/**
 * A pack with no needed blobs is deleted; a pack where needed blobs take less than
 * `repackBelow` (a fraction) of all its blobs is repacked. The new full index is written BEFORE old indexes and packs are deleted,
 * so a failure midway leaves only extra files, not lost data.
 * Call under an exclusive lock.
 */
export async function prune(repo: Repository, o: { dryRun?: boolean; repackBelow?: number } = {}): Promise<PruneResult> {
  const repackBelow = o.repackBelow ?? 0.8;
  // Read again under the lock: an index loaded before it may miss what another process wrote since.
  await repo.reloadIndex();
  const used = await reachableBlobs(repo);
  // Every blob a snapshot uses must be in the index. One that is not means the view is incomplete (an index file left
  // out of a listing, entries dropped by a repair) or the data is already lost: either way, deleting is unsafe.
  const unindexed = [...used].filter((id) => !repo.lookup(id));
  if (unindexed.length)
    throw new Error(
      `${unindexed.length} blob(s) used by snapshots are not in the index (e.g. ${unindexed[0]!.slice(0, 12)}): not pruning. Run check: back up again to restore lost data, or forget the snapshots it names`,
    );

  const packSize = new Map((await repo.backend.list("data")).map((f) => [f.name.split("/").pop()!, f.size]));
  // The garbage fraction is computed from blobs, not file size: otherwise a small pack's header
  // would look like garbage and such a pack would be repacked on every run.
  const usedBytes = new Map<string, number>();
  const unusedBytes = new Map<string, number>();
  const blobsByPack = new Map<string, string[]>();
  for (const [id, e] of repo.entries()) {
    let l = blobsByPack.get(e.pack);
    if (!l) blobsByPack.set(e.pack, (l = []));
    l.push(id);
    const m = used.has(id) ? usedBytes : unusedBytes;
    m.set(e.pack, (m.get(e.pack) ?? 0) + e.len);
  }

  const toDelete = new Set<string>();
  const toRepack = new Set<string>();
  let bytesFreed = 0;
  for (const [pack, size] of packSize) {
    const u = usedBytes.get(pack) ?? 0;
    const waste = unusedBytes.get(pack) ?? 0;
    if (u === 0) {
      toDelete.add(pack);
      bytesFreed += size;
    } else if (u / (u + waste) < repackBelow) {
      toRepack.add(pack);
      toDelete.add(pack);
      bytesFreed += waste;
    }
  }
  const orphanPacks = [...packSize.keys()].filter((p) => !blobsByPack.has(p)).length;
  const result: PruneResult = {
    packsDeleted: toDelete.size - toRepack.size,
    packsRepacked: toRepack.size,
    bytesFreed,
    orphanPacks,
    dryRun: !!o.dryRun,
  };
  if (o.dryRun || (toDelete.size === 0 && repo.indexFileIds().length <= 1)) return result;

  await repo.assertLocked();
  // Repack the needed blobs from half-empty packs.
  for (const pack of toRepack) {
    const need = (blobsByPack.get(pack) ?? []).filter((id) => used.has(id) && repo.lookup(id)?.pack === pack);
    repo.forgetBlobs(need);
    const needSet = new Set(need);
    for await (const b of repo.packBlobs(pack)) if (needSet.has(b.id)) {
      await repo.saveBlob(b.type, b.plain, b.id);
      needSet.delete(b.id);
    }
    // A needed blob the pack did not yield would be lost with the pack: stop before anything is deleted.
    if (needSet.size) throw new Error(`Pack ${pack.slice(0, 12)} lacks ${needSet.size} blob(s) the index places there: not pruning. Run check --read-data`);
  }
  await repo.flush();

  await repo.assertLocked();
  const { replaced } = await repo.writeFullIndex((id, e) => used.has(id) && !toDelete.has(e.pack));
  // Nothing is deleted without the lock: a backup that started since may use these packs.
  await repo.assertLocked();
  for (const ix of replaced) await repo.backend.delete(`index/${ix}`);
  for (const pack of toDelete) await repo.backend.delete(packPath(pack));
  return result;
}

// ── check ──

export type ProblemKind =
  | "snapshot-unreadable"
  | "pack-missing"
  | "pack-damaged"
  | "pack-header-mismatch"
  | "blob-not-in-index"
  | "blob-auth-failed"
  | "tree-unreadable"
  | "pack-unreferenced";

/** A snapshot that a problem reaches: how many of its files lose data, and one of them as an example. */
export interface Affected {
  snapshot: string;
  source: string;
  time: string;
  files: number;
  example: string;
}

export interface CheckProblem {
  kind: ProblemKind;
  severity: "error" | "warning";
  /** One line for logs and the CLI. */
  text: string;
  pack?: string;
  blob?: string;
  tree?: string;
  snapshot?: string;
  /** snapshot-unreadable: why (damageReason), and the file's size. */
  reason?: string;
  size?: number;
  /** pack-missing: how many blobs the index puts in it. */
  blobs?: number;
  affected: Affected[];
}

export interface CheckResult {
  /** The problems as text lines, errors and warnings apart (the CLI prints these). */
  errors: string[];
  warnings: string[];
  problems: CheckProblem[];
  snapshots: number;
  packs: number;
  packsRead: number;
  bytesRead: number;
  blobs: number;
  /** Readable snapshots with files that lose data: id → number of such files. */
  damaged: Record<string, number>;
  /** Blobs that are in a pack but fail to decrypt: repairIndex drops them (blobs of missing packs it finds itself). */
  badBlobs: string[];
}

/**
 * Check the repository: every pack the index names exists, every snapshot opens, every tree loads and every file's
 * blobs are in the index; with readData (a share of packs, 0..1) those packs are downloaded and every blob in them is
 * verified. Each problem lists the snapshots it reaches, with the number of files that lose data.
 */
export async function check(repo: Repository, o: { readData?: number } = {}): Promise<CheckResult> {
  const r: CheckResult = { errors: [], warnings: [], problems: [], snapshots: 0, packs: 0, packsRead: 0, bytesRead: 0, blobs: 0, damaged: {}, badBlobs: [] };
  await repo.loadIndex();
  const packSize = new Map((await repo.backend.list("data")).map((f) => [f.name.split("/").pop()!, f.size]));
  r.packs = packSize.size;
  const byPack = new Map<string, [string, IndexEntry][]>();
  for (const [id, e] of repo.entries()) {
    r.blobs++;
    let l = byPack.get(e.pack);
    if (!l) byPack.set(e.pack, (l = []));
    l.push([id, e]);
  }
  const inPack = new Map([...byPack].map(([p, l]) => [p, l.length]));
  const problems = new Map<string, CheckProblem>();
  const add = (key: string, p: Omit<CheckProblem, "affected">) => {
    if (!problems.has(key)) problems.set(key, { ...p, affected: [] });
    return key;
  };
  for (const [p, n] of inPack)
    if (!packSize.has(p)) add(`pack:${p}`, { kind: "pack-missing", severity: "error", pack: p, blobs: n, text: `Pack ${p} is in the index but missing from the storage` });
  for (const [p, size] of packSize)
    if (!inPack.has(p)) add(`extra:${p}`, { kind: "pack-unreferenced", severity: "warning", pack: p, size, text: `Pack ${p} is not referenced by the index (prune will remove it)` });

  // Data: download some of the packs and verify every blob. Blobs that fail point to the problem that explains them.
  const bad = new Map<string, string>();
  const share = o.readData ?? 0;
  if (share > 0) {
    const packs = [...inPack.keys()].filter((p) => packSize.has(p));
    const n = share >= 1 ? packs.length : Math.max(1, Math.ceil(packs.length * share));
    for (let i = packs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [packs[i], packs[j]] = [packs[j]!, packs[i]!];
    }
    for (const p of packs.slice(0, n)) {
      await verifyPackBlobs(repo, p, byPack.get(p)!, r, add, bad);
      r.packsRead++;
    }
  }
  r.badBlobs = [...bad.keys()];

  const unindexed = new Set<string>();
  /** The problem that makes a blob unloadable, if any. */
  const blobProblem = (id: string): string | undefined => {
    const e = repo.lookup(id);
    if (!e) {
      // One problem for all of them: after repairIndex there may be many, and they all mean "back up again".
      const key = add("unindexed", { kind: "blob-not-in-index", severity: "error", blobs: 0, text: "Blobs used by snapshots are not in the index" });
      if (!unindexed.has(id)) {
        unindexed.add(id);
        problems.get(key)!.blobs!++;
      }
      return key;
    }
    if (!packSize.has(e.pack)) return `pack:${e.pack}`;
    return bad.get(id);
  };

  // Structure: walk every tree once; per tree, which problems it holds and in how many files.
  type Hits = Map<string, { files: number; example: string }>;
  const memo = new Map<string, Promise<Hits>>();
  const analyze = (treeId: string): Promise<Hits> => {
    let h = memo.get(treeId);
    if (!h) memo.set(treeId, (h = analyzeTree(treeId)));
    return h;
  };
  const analyzeTree = async (treeId: string): Promise<Hits> => {
    const hits: Hits = new Map();
    let t;
    try {
      t = await loadTree(repo, treeId);
    } catch (e: any) {
      const key = blobProblem(treeId) ?? add(`tree:${treeId}`, { kind: "tree-unreadable", severity: "error", tree: treeId, reason: e.message, text: `Tree ${treeId.slice(0, 12)} cannot be read: ${e.message}` });
      hits.set(key, { files: 1, example: "" });
      return hits;
    }
    const put = (key: string, files: number, example: string) => {
      const x = hits.get(key);
      if (x) x.files += files;
      else hits.set(key, { files, example });
    };
    for (const n of t.nodes) {
      if (n.type === "dir" && n.subtree) for (const [k, v] of await analyze(n.subtree)) put(k, v.files, v.example ? `${n.name}/${v.example}` : `${n.name}/`);
      else if (n.type === "file") for (const k of new Set((n.content ?? []).map(blobProblem).filter((x): x is string => !!x))) put(k, 1, n.name);
    }
    return hits;
  };
  for (const { id, snapshot } of await repo.listSnapshots()) {
    r.snapshots++;
    const hits = await analyze(snapshot.tree);
    let files = 0;
    for (const [k, v] of hits) {
      problems.get(k)!.affected.push({ snapshot: id, source: snapshot.source, time: snapshot.time, files: v.files, example: v.example });
      files += v.files;
    }
    if (files) r.damaged[id] = files;
  }
  for (const [id, why] of repo.unreadable)
    add(`snap:${id}`, {
      kind: "snapshot-unreadable",
      severity: "error",
      snapshot: id,
      reason: why,
      size: repo.unreadableSize.get(id),
      text: `Snapshot file snapshots/${id} cannot be read: ${why}. Remove it with forget by id (arca forget --id ${id.slice(0, 12)})`,
    });
  r.snapshots += repo.unreadable.size;

  r.problems = [...problems.values()];
  const ux = problems.get("unindexed");
  if (ux) ux.text = `${ux.blobs} blob${ux.blobs === 1 ? " is" : "s are"} used by snapshots but not in the index (back up the affected sources to upload them again)`;
  for (const p of r.problems) {
    for (const a of p.affected.slice(0, 3)) {
      if (p.kind === "snapshot-unreadable") break;
      p.text += `${p.affected.indexOf(a) ? "," : "; affects"} snapshot ${a.snapshot.slice(0, 8)} (${a.files} file${a.files === 1 ? "" : "s"}${a.example ? `, e.g. ${a.example}` : ""})`;
    }
    if (p.affected.length > 3) p.text += ` and ${p.affected.length - 3} more snapshots`;
    (p.severity === "error" ? r.errors : r.warnings).push(p.text);
  }
  return r;
}

/** Download one pack and try every blob in it; record what fails. */
async function verifyPackBlobs(
  repo: Repository,
  p: string,
  indexed: [string, IndexEntry][],
  r: CheckResult,
  add: (key: string, p: Omit<CheckProblem, "affected">) => string,
  bad: Map<string, string>,
) {
  let data: Uint8Array;
  try {
    data = await repo.backend.get(packPath(p));
  } catch (e: any) {
    if (!(e instanceof NotFoundError)) throw e; // a storage error fails the check rather than calling data damaged
    return;
  }
  r.bytesRead += data.length;
  const hashOk = sha256Hex(data) === p;
  let rows;
  try {
    rows = repo.readPackHeader(p, data);
  } catch (e: any) {
    const key = add(`dmg:${p}`, { kind: "pack-damaged", severity: "error", pack: p, size: data.length, reason: e.message, text: `Pack ${p} is damaged: its header cannot be read` });
    for (const [id] of indexed) bad.set(id, key);
    return;
  }
  const byId = new Map(rows.map((x) => [x[0], x]));
  for (const [id, e] of indexed) {
    const row = byId.get(id);
    if (row && (row[2] !== e.off || row[3] !== e.len)) {
      bad.set(id, add(`hdr:${p}`, { kind: "pack-header-mismatch", severity: "error", pack: p, text: `Pack ${p}: the index disagrees with the pack header` }));
      continue;
    }
    try {
      repo.openBlob(id, data.subarray(e.off, e.off + e.len));
    } catch {
      bad.set(
        id,
        hashOk
          ? add(`auth:${id}`, { kind: "blob-auth-failed", severity: "error", blob: id, pack: p, text: `Blob ${id.slice(0, 12)} in pack ${p.slice(0, 12)} fails authentication` })
          : add(`dmg:${p}`, { kind: "pack-damaged", severity: "error", pack: p, size: data.length, text: `Pack ${p} is damaged: sha256 does not match the name` }),
      );
    }
  }
}

// ── repair index ──

export interface RepairResult {
  /** Index entries dropped: blobs whose pack is gone, and blobs that failed to decrypt. */
  dropped: number;
  missingPacks: string[];
  damagedBlobs: number;
  dryRun: boolean;
}

/**
 * Drop index entries for data that is gone (pack missing) or damaged (badBlobs from check), so that the next backup
 * uploads those blobs again instead of trusting dedup. Blobs are named by their contents, so a re-uploaded blob heals
 * every older snapshot that uses it. Call under an exclusive lock.
 */
export async function repairIndex(repo: Repository, o: { badBlobs?: string[]; dryRun?: boolean } = {}): Promise<RepairResult> {
  await repo.reloadIndex();
  const present = new Set((await repo.backend.list("data")).map((f) => f.name.split("/").pop()!));
  // A listing can come back short without an error: a pack is missing only if asking for it says so.
  const gone = new Map<string, boolean>();
  const isGone = async (pack: string) => {
    if (!gone.has(pack)) gone.set(pack, !(await repo.backend.exists(packPath(pack))));
    return gone.get(pack)!;
  };
  const badSet = new Set(o.badBlobs ?? []);
  const drop = new Set<string>();
  const missing = new Set<string>();
  let damaged = 0;
  for (const [id, e] of repo.entries()) {
    if (!present.has(e.pack) && (await isGone(e.pack))) {
      drop.add(id);
      missing.add(e.pack);
    } else if (badSet.has(id)) {
      drop.add(id);
      damaged++;
    }
  }
  const res: RepairResult = { dropped: drop.size, missingPacks: [...missing], damagedBlobs: damaged, dryRun: !!o.dryRun };
  if (o.dryRun || !drop.size) return res;
  await repo.assertLocked();
  const { replaced } = await repo.writeFullIndex((id) => !drop.has(id));
  await repo.assertLocked();
  for (const ix of replaced) await repo.backend.delete(`index/${ix}`);
  return res;
}
