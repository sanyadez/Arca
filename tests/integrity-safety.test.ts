// In doubt, stop without deleting: prune and repair-index facing short listings, unreadable locks, a stale index.
import { afterAll, expect, test } from "bun:test";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { backup } from "../src/core/backup";
import { check, forget, prune, repairIndex } from "../src/core/maintenance";
import { Lock } from "../src/core/lock";
import { restore } from "../src/core/restore";
import { Repository } from "../src/core/repo";
import { LocalBackend } from "../src/backends/local";
import { cleanup, prng, tmp, FAST_KDF, SMALL_CHUNKER } from "./helpers";

afterAll(cleanup);

class Flaky extends LocalBackend {
  hideList = new Set<string>();
  failGet: RegExp | null = null;
  override async list(dir: string) {
    return (await super.list(dir)).filter((f) => !this.hideList.has(f.name));
  }
  override async get(p: string, r?: any) {
    if (this.failGet?.test(p)) throw new Error("ECONNRESET (transient)");
    return super.get(p, r);
  }
}
async function setup() {
  const dir = await tmp("arca-rv-");
  const be = new Flaky(dir);
  const repo = await Repository.init(be, "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  return { be, repo, dir };
}
const rnd = prng(7);

test("repair-index does not drop a pack that is only missing from a short listing; prune then keeps it", async () => {
  const { be, repo } = await setup();
  const src = await tmp();
  await writeFile(join(src, "a.bin"), rnd(200_000));
  const b = await backup(repo, { root: src, source: "s" });
  const dataPacks = new Set([...repo.entries()].filter(([, e]) => e.type === "data").map(([, e]) => e.pack));
  for (const p of await be.list("data")) if (dataPacks.has(p.name.split("/").pop()!)) be.hideList.add(p.name);
  expect((await repairIndex(repo)).dropped).toBe(0);
  be.hideList.clear();
  await prune(repo);
  expect((await restore(repo, b.snapshot.tree, join(await tmp(), "out"))).errors).toEqual([]);
});

test("an index file missing from the listing: prune refuses instead of deleting used packs", async () => {
  const { be, repo } = await setup();
  const s1 = await tmp();
  const x = rnd(200_000);
  await writeFile(join(s1, "x.bin"), x);
  const a = await backup(repo, { root: s1, source: "A" });
  const ixA = (await be.list("index")).map((f) => f.name);
  const s2 = await tmp();
  await writeFile(join(s2, "x.bin"), x);
  await writeFile(join(s2, "y.txt"), "y");
  await backup(repo, { root: s2, source: "B" });
  await repo.deleteSnapshot(a.id);
  for (const n of ixA) be.hideList.add(n);
  await expect(prune(await Repository.open(be, "pw"))).rejects.toThrow("not in the index");
  be.hideList.clear();
  expect((await check(await Repository.open(be, "pw"))).errors).toEqual([]);
});

test("a lock that cannot be read counts as busy: no exclusive lock beside it", async () => {
  const { be, repo } = await setup();
  const shared = await Lock.acquire(repo, false, "backup");
  be.failGet = /^locks\//;
  await expect(Lock.acquire(repo, true, "prune")).rejects.toThrow("busy");
  be.failGet = null;
  await shared.release();
});

test("prune by a process whose index is older than another process's prune: reads the index again, deletes nothing used", async () => {
  const { repo, dir } = await setup();
  const src = await tmp();
  await writeFile(join(src, "keep.bin"), rnd(60_000));
  await writeFile(join(src, "drop.bin"), rnd(400_000));
  const s1 = await backup(repo, { root: src, source: "s" });
  await rm(join(src, "drop.bin"));
  await backup(repo, { root: src, source: "s" });
  const A = await Repository.open(new LocalBackend(dir), "pw");
  await repo.deleteSnapshot(s1.id);
  await prune(await Repository.open(new LocalBackend(dir), "pw"));
  await prune(A);
  expect((await check(await Repository.open(new LocalBackend(dir), "pw"), { readData: 1 })).errors).toEqual([]);
});

test("release waits for a refresh on its way: the lock does not come back", async () => {
  const { be, repo } = await setup();
  const slow = repo.putSealedAt.bind(repo);
  const lock = await Lock.acquire(repo, false, "backup");
  repo.putSealedAt = async (p: string, v: unknown) => {
    await Bun.sleep(50);
    return slow(p, v);
  };
  void (lock as any).refresh();
  await lock.release();
  await Bun.sleep(80);
  expect(await be.list("locks")).toEqual([]);
});

// ── locks: the writer's clock alone never makes a live lock abandoned; a holder whose lock is gone stops ──

const lockOf = (o: Partial<{ time: string; host: string; pid: number; exclusive: boolean; machine: string }>) => ({ time: new Date().toISOString(), exclusive: false, host: "laptop", pid: 1, what: "backup", ...o });

test("a live lock from a machine whose clock is 31 min behind is not taken for abandoned", async () => {
  const { be, repo } = await setup();
  await repo.putSealedAt(`locks/${"a".repeat(32)}`, lockOf({ time: new Date(Date.now() - 31 * 60_000).toISOString() }));
  await expect(Lock.acquire(repo, true, "prune")).rejects.toThrow("busy");
  expect((await be.list("locks")).length).toBe(1);
});

test("abandoned: a dead pid on this host, a day-old time, or unchanged for 30 min as this process sees it", async () => {
  const { hostname } = await import("node:os");
  const { lockClock, machineTag } = await import("../src/core/lock");
  const { be, repo } = await setup();
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  await repo.putSealedAt(`locks/${"b".repeat(32)}`, lockOf({ host: hostname(), pid: dead.pid, machine: machineTag()! }));
  await repo.putSealedAt(`locks/${"c".repeat(32)}`, lockOf({ time: new Date(Date.now() - 25 * 3600_000).toISOString() }));
  (await Lock.acquire(repo, true, "prune")).release();
  await Bun.sleep(20);
  expect(await be.list("locks")).toEqual([]);

  const real = lockClock.now;
  let t = real();
  lockClock.now = () => t;
  try {
    const name = `locks/${"d".repeat(32)}`;
    await repo.putSealedAt(name, lockOf({}));
    await expect(Lock.acquire(repo, true, "prune")).rejects.toThrow("busy"); // first seen
    t += 20 * 60_000;
    await repo.putSealedAt(name, lockOf({})); // refreshed: changed
    t += 20 * 60_000;
    await expect(Lock.acquire(repo, true, "prune")).rejects.toThrow("busy"); // changed since: alive
    t += 31 * 60_000;
    const l = await Lock.acquire(repo, true, "prune"); // unchanged for 31 min: abandoned
    await l.release();
  } finally {
    lockClock.now = real;
  }
});

test("a backup whose lock was removed meanwhile writes no snapshot", async () => {
  const { be, repo } = await setup();
  const src = await tmp();
  await writeFile(join(src, "a.txt"), "a");
  const { withLock } = await import("../src/core/lock");
  const e = await withLock(repo, false, "backup", async () => {
    for (const f of await be.list("locks")) await be.delete(f.name);
    return backup(repo, { root: src, source: "s" });
  }).catch((x) => x);
  expect(e?.name).toBe("LockLostError");
  expect(await be.list("snapshots")).toEqual([]);
});

test("a prune whose lock was removed meanwhile deletes nothing", async () => {
  const { be, repo } = await setup();
  const src = await tmp();
  await writeFile(join(src, "a.bin"), rnd(100_000));
  const s1 = await backup(repo, { root: src, source: "s" });
  await repo.deleteSnapshot(s1.id);
  const before = (await be.list("data")).length;
  const { withLock } = await import("../src/core/lock");
  const e = await withLock(repo, true, "prune", async () => {
    for (const f of await be.list("locks")) await be.delete(f.name);
    return prune(repo);
  }).catch((x) => x);
  expect(e?.name).toBe("LockLostError");
  expect((await be.list("data")).length).toBe(before);
});

test("a refresh does not write back a lock another process removed", async () => {
  const { be, repo } = await setup();
  const lock = await Lock.acquire(repo, false, "backup");
  for (const f of await be.list("locks")) await be.delete(f.name);
  await (lock as any).refresh();
  expect(await be.list("locks")).toEqual([]);
  await expect(lock.assertHeld()).rejects.toThrow("gone");
  await lock.release();
});

test("a second repair does not reuse damaged blobs from a check made before the first: a backup has uploaded them again", async () => {
  const { Service } = await import("../src/server/service");
  const { RunsDb } = await import("../src/server/db");
  const { validateConfig } = await import("../src/server/config");
  const { saveCheck } = await import("../src/server/integrity");
  const root = await tmp("arca-rv-repair-");
  const src = join(root, "src");
  await mkdir(src);
  await writeFile(join(src, "a.bin"), rnd(60_000));
  await Repository.init(new LocalBackend(join(root, "repo")), "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  await writeFile(join(root, "pass"), "pw\n");
  const cfg = validateConfig(
    { dataDir: join(root, "data"), tokens: [], repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } }, sources: { s: { path: src, repo: "main" } } },
    root,
  );
  const svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
  try {
    await svc.runBackup("s", "t").done;
    const repo = await svc.repo("main");
    await repo.loadIndex();
    const blob = [...repo.entries()].find(([, e]) => e.type === "data")![0];
    // a check that read the data called this blob damaged
    const c = await check(repo);
    saveCheck(svc.db, "main", 1, 1, { ...c, badBlobs: [blob] });
    expect((await svc.runRepair("main", "t").done).details.dropped).toBe(1);
    await svc.runBackup("s", "t").done; // uploads it again
    const second = await svc.runRepair("main", "t").done;
    expect(second.details.dropped).toBe(0);
    await repo.reloadIndex();
    expect(repo.has(blob)).toBe(true);
  } finally {
    await svc.stop();
  }
});

test("the same hostname is not the same machine: a dead pid frees a lock only when the machine tag matches", async () => {
  const { hostname } = await import("node:os");
  const { machineTag } = await import("../src/core/lock");
  expect(machineTag()).toMatch(/^[0-9a-f]{16}$/);
  const { be, repo } = await setup();
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  // another machine (or container) named the same, and a lock of beta.5 without a tag
  await repo.putSealedAt(`locks/${"e".repeat(32)}`, lockOf({ host: hostname(), pid: dead.pid, machine: "0123456789abcdef" }));
  await repo.putSealedAt(`locks/${"f".repeat(32)}`, lockOf({ host: hostname(), pid: dead.pid }));
  await expect(Lock.acquire(repo, true, "prune")).rejects.toThrow("busy");
  expect((await be.list("locks")).length).toBe(2);
  // a new lock carries the tag
  const fresh = await setup();
  const l = await Lock.acquire(fresh.repo, false, "backup");
  const [f] = await fresh.be.list("locks");
  expect(fresh.repo.openSealed<any>(await fresh.be.get(f!.name), "lock")).toMatchObject({ machine: machineTag(), pid: process.pid });
  await l.release();
});
