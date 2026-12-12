/**
 * Copying snapshots from one repository to another without reading the sources again (a second copy, docs/copies.md).
 *
 * Blob ids are keyed with each repository's own key, so data blobs are decrypted, named with the target's key and
 * written there, and trees are rewritten with the new ids. The copy is an ordinary snapshot plus `origin`. Write order is
 * as in a backup (packs → index → snapshot): cut off at any point, the target has only whole snapshots.
 *
 * Nothing is kept between runs: what the last copied snapshot of a source holds is learned by walking its trees in
 * both repositories side by side, so an unchanged folder or file is neither read nor written again.
 */
import { withLock } from "./lock";
import { forget } from "./maintenance";
import { type Repository, type Snapshot, type SnapshotOrigin } from "./repo";
import { type RetentionPolicy, applyRetention, isEmptyPolicy } from "./retention";
import { type Tree, checkName, encodeTree } from "./tree";
import { formatBytes } from "../util";

export interface CopySelection {
  /** Only these sources (by the name in the snapshot); all when absent. */
  sources?: string[];
  /** Only the newest N of each source and host. */
  latest?: number;
  /** Only snapshots made at or after this time (ISO). */
  since?: string;
  /** Copied before and removed from the target since (originKey): not copied again. */
  skip?: ReadonlySet<string>;
  /** Retention of the copies in the target: what it would remove at once is not copied. */
  retention?: RetentionPolicy;
}

export interface CopyOptions extends CopySelection {
  signal?: AbortSignal;
  /** Called often with the same mutable object: copy it if it is kept. */
  onProgress?: (p: CopyProgress) => void;
  onLog?: (stage: string, text: string) => void;
  /** After every snapshot written to the target. */
  onCopied?: (key: string, id: string) => void;
}

export interface CopyProgress {
  stage: "copy";
  /** Snapshots finished (copied or failed) and to copy. */
  snapshotsDone: number;
  snapshotsTotal: number;
  source?: string;
  /** Plaintext bytes of the current snapshot that the target may not have yet. */
  bytesRead: number;
  bytesToRead: number;
  newBytes: number;
}

export interface CopyResult {
  copied: { id: string; from: string; source: string; host: string; time: string; newBytes: number }[];
  /** Snapshots left out because their data in the first repository is missing or damaged. */
  failed: { from: string; source: string; time: string; error: string }[];
  /** Snapshot files of the first repository that cannot be read: id → reason. */
  unreadable: Map<string, string>;
  /** In the selection, and already in the target. */
  already: number;
  /** Removed from the target by `retention`. */
  removed: string[];
  bytesRead: number;
  newBytes: number;
  newBlobs: number;
}

type Entry = { id: string; snapshot: Snapshot };

/** Where a snapshot was first made: itself, or the origin of a copy. */
export const originOf = (repoId: string, x: Entry): SnapshotOrigin => x.snapshot.origin ?? { repo: repoId, snapshot: x.id };
export const originKey = (o: SnapshotOrigin) => `${o.repo}:${o.snapshot}`;
const group = (s: Snapshot) => `${s.host}\0${s.source}`;

export interface CopyPlan {
  todo: Entry[];
  /** Selected snapshots the target has. */
  already: Entry[];
  /** Copies in the target that came from (or through) the first repository, of the selected sources. */
  copies: Entry[];
  /** When the newest of `copies` was made, as a snapshot. */
  newest: string | null;
}

/** What a copy would do, from the two lists of snapshots. A snapshot that came from the target does not go back. */
export function planCopy(from: { id: string; snapshots: Entry[] }, to: { id: string; snapshots: Entry[] }, o: CopySelection = {}): CopyPlan {
  const inScope = (s: Snapshot) => !o.sources || o.sources.includes(s.source);
  const origins = new Set([from.id, ...from.snapshots.map((x) => originOf(from.id, x).repo)]);
  origins.delete(to.id);
  const copies = to.snapshots.filter((x) => x.snapshot.origin && origins.has(x.snapshot.origin.repo) && inScope(x.snapshot));
  const have = new Set(to.snapshots.filter((x) => x.snapshot.origin).map((x) => originKey(x.snapshot.origin!)));
  let chosen = from.snapshots.filter((x) => inScope(x.snapshot) && originOf(from.id, x).repo !== to.id && (!o.since || Date.parse(x.snapshot.time) >= Date.parse(o.since)));
  if (o.latest !== undefined) {
    const left = new Map<string, number>();
    chosen = [...chosen].reverse().filter((x) => {
      const n = left.get(group(x.snapshot)) ?? o.latest!;
      left.set(group(x.snapshot), n - 1);
      return n > 0;
    }).reverse();
  }
  const key = (x: Entry) => originKey(originOf(from.id, x));
  const already = chosen.filter((x) => have.has(key(x)));
  let todo = chosen.filter((x) => !have.has(key(x)) && !o.skip?.has(key(x)));
  if (o.retention && !isEmptyPolicy(o.retention) && todo.length) {
    const keep = new Set(applyRetention([...copies, ...todo], o.retention).keep.map((k) => k.item));
    todo = todo.filter((x) => keep.has(x));
  }
  return { todo, already, copies, newest: copies.reduce<string | null>((a, x) => (!a || x.snapshot.time > a ? x.snapshot.time : a), null) };
}

/** The data of a snapshot cannot be read: the snapshot is left out, the others go on. */
class SnapshotDamaged extends Error {}

/** After this much new data its index is written, so that an interrupted first copy goes on from there. */
const CHECKPOINT_BYTES = 256 * 1024 * 1024;

/**
 * Copy. Both repositories are locked as for a backup (shared): neither waits for the other, so A→B and B→A at once are
 * safe. Give it Repository objects nobody else uses meanwhile: it reloads their indexes.
 */
export async function copySnapshots(from: Repository, to: Repository, o: CopyOptions = {}): Promise<CopyResult> {
  if (from.id === to.id) throw new Error("Both addresses are the same repository: a copy needs another one");
  return withLock(from, false, "copy (reading)", () => withLock(to, false, "copy (writing)", () => run(from, to, o)));
}

async function run(from: Repository, to: Repository, o: CopyOptions): Promise<CopyResult> {
  const log = o.onLog ?? (() => {});
  // Under the locks: an index read earlier may name packs a prune has removed since.
  await from.reloadIndex();
  await to.reloadIndex();
  const fromSnaps = await from.listSnapshots();
  const unreadable = new Map(from.unreadable);
  for (const [id, why] of unreadable) log("scan", `Skipping unreadable snapshot ${id.slice(0, 12)}: ${why}`);
  const toSnaps = await to.listSnapshots();
  const plan = planCopy({ id: from.id, snapshots: fromSnaps }, { id: to.id, snapshots: toSnaps }, o);
  const res: CopyResult = { copied: [], failed: [], unreadable, already: plan.already.length, removed: [], bytesRead: 0, newBytes: 0, newBlobs: 0 };
  const prog: CopyProgress = { stage: "copy", snapshotsDone: 0, snapshotsTotal: plan.todo.length, bytesRead: 0, bytesToRead: 0, newBytes: 0 };
  const progress = () => o.onProgress?.(prog);
  progress();
  log("scan", `${plan.todo.length} snapshot${plan.todo.length === 1 ? "" : "s"} to copy, ${plan.already.length} already there`);

  /** Blob id in `from` → id in `to`, only for blobs (and whole subtrees) that are in `to`. */
  const ids = new Map<string, string>();
  const bad = new Map<string, Error>();
  /** Copies in `to` by their origin, for the parent and for learning ids. */
  const copyOf = new Map(toSnaps.filter((x) => x.snapshot.origin).map((x) => [originKey(x.snapshot.origin!), x]));
  const learned = new Set<string>();
  let sinceCheckpoint = 0;

  const save = async (type: "data" | "tree", plain: Uint8Array) => {
    const { id, added } = await to.saveBlob(type, plain);
    if (added) {
      res.newBlobs++;
      res.newBytes += plain.length;
      prog.newBytes = res.newBytes;
      if ((sinceCheckpoint += plain.length) >= CHECKPOINT_BYTES) {
        sinceCheckpoint = 0;
        await to.checkpoint();
      }
    }
    return id;
  };

  try {
    for (const x of plan.todo) {
      o.signal?.throwIfAborted();
      const s = x.snapshot;
      prog.source = s.source;
      prog.bytesRead = prog.bytesToRead = 0;
      const before = res.newBytes;
      const blobsBefore = res.newBlobs;
      try {
        // The newest snapshot of this source that both have: most of this one is the same.
        if (!learned.has(group(s))) {
          learned.add(group(s));
          const pair = fromSnaps.filter((y) => group(y.snapshot) === group(s) && copyOf.has(originKey(originOf(from.id, y)))).at(-1);
          if (pair) await learn(from, to, pair.snapshot.tree, copyOf.get(originKey(originOf(from.id, pair)))!.snapshot.tree, ids, o.signal);
        }
        const tree = await copyTree(s.tree);
        const { parent, stats, ...rest } = s;
        const parentEntry = parent ? fromSnaps.find((y) => y.id === parent) : undefined;
        const parentCopy = parentEntry && copyOf.get(originKey(originOf(from.id, parentEntry)));
        const origin = originOf(from.id, x);
        const snapshot: Snapshot = {
          ...rest,
          tree,
          ...(parentCopy ? { parent: parentCopy.id } : {}),
          // What was new is about the repository the snapshot is in.
          ...(stats ? { stats: { ...stats, newBlobs: res.newBlobs - blobsBefore, newBytes: res.newBytes - before } } : {}),
          origin,
        };
        // A prune that took our locks for abandoned may have deleted what this snapshot uses.
        await to.flush();
        await to.assertLocked();
        const id = await to.saveSnapshot(snapshot);
        copyOf.set(originKey(origin), { id, snapshot });
        res.copied.push({ id, from: x.id, source: s.source, host: s.host, time: s.time, newBytes: res.newBytes - before });
        o.onCopied?.(originKey(origin), id);
        log("copy", `${s.source}: snapshot ${x.id.slice(0, 8)} of ${s.time} → ${id.slice(0, 8)}, +${formatBytes(res.newBytes - before)}`);
      } catch (e) {
        if (!(e instanceof SnapshotDamaged)) throw e;
        res.failed.push({ from: x.id, source: s.source, time: s.time, error: e.message });
        log("copy", `${s.source}: snapshot ${x.id.slice(0, 8)} of ${s.time} NOT copied: ${e.message}`);
      }
      prog.snapshotsDone++;
      progress();
    }
  } finally {
    // Uploaded, but no snapshot needs it yet (cancelled, or a damaged one): remembered for the next run.
    await to.assertLocked().then(() => to.checkpoint()).catch(() => {});
  }
  if (o.retention && !isEmptyPolicy(o.retention)) {
    o.signal?.throwIfAborted();
    const mine = new Set([...plan.copies.map((x) => x.id), ...res.copied.map((x) => x.id)]);
    await to.assertLocked();
    const list = new Map((await to.listSnapshots()).map((x) => [x.snapshot, x.id]));
    if (mine.size) res.removed = (await forget(to, o.retention, { filter: (s) => mine.has(list.get(s) ?? "") })).removed;
    if (res.removed.length) log("copy", `Retention removed ${res.removed.length} copied snapshot${res.removed.length === 1 ? "" : "s"}`);
  }
  return res;

  /** Copy a tree with everything below it; resolves with its id in `to`. */
  async function copyTree(root: string): Promise<string> {
    const known = ids.get(root);
    if (known) return known;
    // Top down, a level at a time: which folders are new here, and which file data.
    const levels: string[][] = [];
    const seen = new Set<string>();
    const need = new Set<string>();
    for (let level = [root]; level.length; ) {
      levels.push(level);
      for (const id of level) seen.add(id);
      const next = new Set<string>();
      for await (const t of trees(level)) {
        for (const n of t.tree.nodes) {
          if (n.type === "dir" && n.subtree && !ids.has(n.subtree) && !seen.has(n.subtree)) next.add(n.subtree);
          else if (n.type === "file")
            for (const c of n.content ?? [])
              if (!ids.has(c) && !need.has(c)) {
                need.add(c);
                prog.bytesToRead += from.lookup(c)?.raw ?? 0;
              }
        }
      }
      level = [...next];
    }
    // Known to be gone: do not read the rest first.
    for (const c of need) if (bad.has(c) || !from.lookup(c)) await damaged(root, c, bad.get(c) ?? new Error("it is not in the index"));
    progress();
    for await (const b of from.readBlobs(need)) {
      o.signal?.throwIfAborted();
      if (b.error) await damaged(root, b.id, b.error);
      const plain = b.plain!;
      ids.set(b.id, await save("data", plain));
      prog.bytesRead += plain.length;
      res.bytesRead += plain.length;
      progress();
    }
    // Bottom up: a folder is written after everything in it, so a known id means a whole subtree.
    for (const level of levels.reverse()) for await (const t of trees(level.filter((id) => !ids.has(id)))) await rewrite(t.id, t.tree);
    return ids.get(root)!;
  }

  async function rewrite(id: string, tree: Tree): Promise<void> {
    if (ids.has(id)) return;
    const nodes = [];
    for (const n of tree.nodes) {
      const m = { ...n };
      if (n.subtree) {
        // The same folder both here and deeper down: its turn would come later.
        if (!ids.has(n.subtree)) for await (const t of trees([n.subtree])) await rewrite(t.id, t.tree);
        m.subtree = ids.get(n.subtree)!;
      }
      if (n.content) m.content = n.content.map((c) => ids.get(c)!);
      nodes.push(m);
    }
    ids.set(id, await save("tree", encodeTree({ ...tree, nodes })));
  }

  async function* trees(list: string[]): AsyncGenerator<{ id: string; tree: Tree }> {
    for await (const b of from.readBlobs(list)) {
      o.signal?.throwIfAborted();
      let tree: Tree | undefined;
      let error = b.error;
      if (!error)
        try {
          tree = parseTree(b.plain!);
        } catch (e) {
          error = e as Error;
        }
      if (error) await damaged(null, b.id, error);
      yield { id: b.id, tree: tree! };
    }
  }

  async function damaged(root: string | null, blob: string, why: Error): Promise<never> {
    // Without the lock the data may have been pruned away under us: that is not damage.
    await from.assertLocked();
    bad.set(blob, why);
    const path = root ? await whereIs(from, root, blob).catch(() => null) : null;
    throw new SnapshotDamaged(`${path ? `${path}: ` : root ? "" : "a folder listing: "}${why.message.includes(blob) ? why.message.replace(blob, blob.slice(0, 12)) : `blob ${blob.slice(0, 12)}: ${why.message}`}`);
  }
}

function parseTree(plain: Uint8Array): Tree {
  const t: Tree = JSON.parse(new TextDecoder().decode(plain));
  for (const n of t.nodes) checkName(n.name);
  return t;
}

/** Path of the first file that uses a data blob. */
async function whereIs(repo: Repository, root: string, blob: string): Promise<string | null> {
  const seen = new Set<string>();
  const go = async (id: string, prefix: string): Promise<string | null> => {
    if (seen.has(id)) return null;
    seen.add(id);
    const t = parseTree(await repo.loadBlob(id));
    for (const n of t.nodes) {
      const p = prefix ? `${prefix}/${n.name}` : n.name;
      if (n.content?.includes(blob)) return p;
      const deeper = n.subtree ? await go(n.subtree, p) : null;
      if (deeper) return deeper;
    }
    return null;
  };
  return go(root, "");
}

const LEARN_BATCH = 500;

/** The trees that can be read. */
async function readTrees(repo: Repository, list: string[]): Promise<Map<string, Tree>> {
  const out = new Map<string, Tree>();
  for await (const x of repo.readBlobs(new Set(list)))
    if (x.plain)
      try {
        out.set(x.id, parseTree(x.plain));
      } catch {}
  return out;
}

/**
 * Fill `ids` from a snapshot and its copy: the trees have the same shape, so ids pair up without reading any data.
 * Only what `to` still has whole is taken. Damage on either side just means less is learned.
 */
async function learn(from: Repository, to: Repository, a: string, b: string, ids: Map<string, string>, signal?: AbortSignal) {
  const pairs: { a: string; b: string; kids: string[]; whole: boolean }[] = [];
  const seen = new Set<string>();
  for (let level = new Map([[a, b]]); level.size; ) {
    const next = new Map<string, string>();
    const entries = [...level];
    let left = new Map<string, Tree>();
    let right = new Map<string, Tree>();
    for (const [i, [la, lb]] of entries.entries()) {
      // A few hundred folders in memory at a time.
      if (i % LEARN_BATCH === 0) {
        const batch = entries.slice(i, i + LEARN_BATCH);
        left = await readTrees(from, batch.map((x) => x[0]));
        right = await readTrees(to, batch.map((x) => x[1]));
      }
      signal?.throwIfAborted();
      seen.add(la);
      const ta = left.get(la);
      const tb = right.get(lb);
      if (!ta || !tb || ta.nodes.length !== tb.nodes.length) continue;
      const p = { a: la, b: lb, kids: [] as string[], whole: true };
      for (const [i, n] of ta.nodes.entries()) {
        const m = tb.nodes[i]!;
        if (m.name !== n.name || m.type !== n.type || n.content?.length !== m.content?.length || !n.subtree !== !m.subtree) {
          p.whole = false;
          continue;
        }
        for (const [k, c] of (n.content ?? []).entries()) {
          if (to.has(m.content![k]!)) ids.set(c, m.content![k]!);
          else p.whole = false;
        }
        if (n.subtree) {
          p.kids.push(n.subtree);
          if (!seen.has(n.subtree) && !level.has(n.subtree)) next.set(n.subtree, m.subtree!);
        }
      }
      pairs.push(p);
    }
    level = next;
  }
  // Deepest first; a folder is known only if everything in it is there.
  for (const p of pairs.reverse()) if (p.whole && p.kids.every((k) => ids.has(k))) ids.set(p.a, p.b);
}
