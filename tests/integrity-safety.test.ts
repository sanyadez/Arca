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
