import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { backup } from "../src/core/backup";
import { check, repairIndex } from "../src/core/maintenance";
import { Repository, packPath } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { cleanup, makeTree, newRepo, tmp } from "./helpers";

afterAll(cleanup);

const reopen = (dir: string) => Repository.open(new LocalBackend(dir), "test-pass");

/** Two sources in one repository; each backup writes its own packs. Returns the data packs of source a. */
async function twoSources() {
  const { repo, dir } = await newRepo();
  const a = await tmp();
  const b = await tmp();
  await makeTree(a, 1);
  await writeFile(join(b, "only-b.txt"), `nothing in common with a ${Math.random()}\n`.repeat(200));
  const ra = await backup(repo, { root: a, source: "a" });
  const before = new Set((await repo.backend.list("data")).map((f) => f.name));
  const rb = await backup(repo, { root: b, source: "b" });
  await repo.loadIndex();
  const packsOfA = new Set<string>();
  for (const [, e] of repo.entries()) if (e.type === "data" && before.has(packPath(e.pack))) packsOfA.add(e.pack);
  return { dir, a, b, ra, rb, packsOfA: [...packsOfA] };
}

describe("check: structured problems", () => {
  test("a missing pack: which snapshots and files it takes, repair-index, a new backup heals the old snapshot", async () => {
    const { dir, a, ra, rb, packsOfA } = await twoSources();
    const lost = packsOfA[0]!;
    await rm(join(dir, packPath(lost)));

    const repo = await reopen(dir);
    const c = await check(repo);
    const p = c.problems.find((x) => x.kind === "pack-missing")!;
    expect(p).toMatchObject({ severity: "error", pack: lost });
    expect(p.blobs).toBeGreaterThan(0);
    expect(p.affected.map((x) => x.snapshot)).toEqual([ra.id]); // source b does not use it
    expect(p.affected[0]!.files).toBeGreaterThan(0);
    expect(p.affected[0]!.source).toBe("a");
    expect(p.affected[0]!.example).not.toBe("");
    expect(c.damaged[ra.id]).toBe(p.affected[0]!.files);
    expect(c.damaged[rb.id]).toBeUndefined();
    expect(c.errors[0]).toContain(`affects snapshot ${ra.id.slice(0, 8)}`);

    // Dry run changes nothing.
    const dry = await repairIndex(repo, { dryRun: true });
    expect(dry).toMatchObject({ dropped: p.blobs, missingPacks: [lost], dryRun: true });
    expect((await check(await reopen(dir))).problems.some((x) => x.kind === "pack-missing")).toBe(true);

    const fixed = await repairIndex(repo);
    expect(fixed).toMatchObject({ dropped: p.blobs, missingPacks: [lost], dryRun: false });
    const after = await check(await reopen(dir));
    expect(after.problems.map((x) => x.kind)).toEqual(["blob-not-in-index"]);
    expect(after.problems[0]!.affected.map((x) => x.snapshot)).toEqual([ra.id]);

    // The next backup reads the files again (dedup no longer trusts the lost blobs) and the old snapshot is whole again.
    await backup(await reopen(dir), { root: a, source: "a" });
    const healed = await reopen(dir);
    expect((await check(healed, { readData: 1 })).errors).toEqual([]);
    const out = await tmp();
    const r = await restore(healed, ra.snapshot.tree, join(out, "x"), { verify: true });
    expect(r.errors).toEqual([]);
  });

  test("a damaged pack: read-data finds the blobs, repair-index drops them, a backup uploads them again", async () => {
    const { dir, a, ra, packsOfA } = await twoSources();
    const path = join(dir, packPath(packsOfA[0]!));
    const buf = await readFile(path);
    buf[100]! ^= 0xff;
    await writeFile(path, buf);

    const repo = await reopen(dir);
    expect((await check(repo)).errors).toEqual([]); // structure alone cannot see it
    const c = await check(repo, { readData: 1 });
    const p = c.problems.find((x) => x.kind === "pack-damaged")!;
    expect(p.pack).toBe(packsOfA[0]);
    expect(p.affected.map((x) => x.snapshot)).toEqual([ra.id]);
    expect(c.badBlobs.length).toBeGreaterThan(0);
    expect(c.bytesRead).toBeGreaterThan(0);

    const fixed = await repairIndex(repo, { badBlobs: c.badBlobs });
    expect(fixed).toMatchObject({ dropped: c.badBlobs.length, damagedBlobs: c.badBlobs.length, missingPacks: [] });
    await backup(await reopen(dir), { root: a, source: "a" });
    expect((await check(await reopen(dir), { readData: 1 })).errors).toEqual([]);
  });

  test("an empty snapshot file is a problem of its own, with its size and reason", async () => {
    const { dir, rb } = await twoSources();
    await writeFile(join(dir, "snapshots", rb.id), "");
    const c = await check(await reopen(dir));
    expect(c.problems).toEqual([
      expect.objectContaining({ kind: "snapshot-unreadable", snapshot: rb.id, reason: "the file is empty", size: 0, affected: [] }),
    ]);
    expect(c.snapshots).toBe(2);
  });

  test("a clean repository has no problems; an extra pack is only a warning", async () => {
    const { dir } = await twoSources();
    await mkdir(join(dir, "data", "ff"), { recursive: true });
    await writeFile(join(dir, "data", "ff", "ff".repeat(32)), "garbage");
    const c = await check(await reopen(dir), { readData: 1 });
    expect(c.errors).toEqual([]);
    expect(c.problems).toEqual([expect.objectContaining({ kind: "pack-unreferenced", severity: "warning", size: 7 })]);
  });
});
