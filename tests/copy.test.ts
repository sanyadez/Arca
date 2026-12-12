/** A second copy: snapshots copied between repositories with different keys. */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFile, chmod, link, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { backup } from "../src/core/backup";
import { copySnapshots, planCopy } from "../src/core/copy";
import { Lock, withLock } from "../src/core/lock";
import { check, forget, prune } from "../src/core/maintenance";
import { packPath, Repository } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { findNode, loadTree } from "../src/core/tree";
import { cleanup, FAST_KDF, makeTree, newRepo, prng, SMALL_CHUNKER, tmp } from "./helpers";

afterAll(cleanup);

/** Counts what is read and written; can fail after some writes. */
class Spy extends LocalBackend {
  gets: string[] = [];
  puts: string[] = [];
  failPutAfter = Infinity;
  override async get(name: string, range?: { offset: number; length: number }) {
    this.gets.push(name);
    return super.get(name, range);
  }
  override async put(name: string, data: Uint8Array) {
    if (!name.startsWith("locks/") && this.failPutAfter-- <= 0) throw new Error("storage went away");
    this.puts.push(name);
    return super.put(name, data);
  }
  count = (kind: "gets" | "puts", dir: string) => this[kind].filter((n) => n.startsWith(dir)).length;
  reset() {
    this.gets = [];
    this.puts = [];
  }
}

async function spyRepo(dir?: string) {
  if (!dir) {
    const b = new Spy(await tmp("arca-test-copy-"));
    return { backend: b, repo: await Repository.init(b, "other-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER }) };
  }
  const b = new Spy(dir);
  return { backend: b, repo: await Repository.open(b, "other-pass") };
}

/** Every file, link and directory below `dir`, with contents, mode and mtime. */
async function listing(dir: string) {
  const out: Record<string, string> = {};
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const p = join(e.parentPath, e.name);
    const rel = p.slice(dir.length + 1);
    if (e.isFile()) {
      const s = await stat(p);
      out[rel] = `${s.mode & 0o7777} ${Math.round(s.mtimeMs)} ${Bun.hash(await readFile(p))}`;
    } else out[rel] = e.isSymbolicLink() ? "link" : "dir";
  }
  return out;
}

async function source() {
  const src = join(await tmp("arca-test-copysrc-"), "src");
  await makeTree(src);
  await chmod(join(src, "hello.txt"), 0o640);
  return src;
}
const clean = async (r: Repository) => {
  const c = await check(r, { readData: 1 });
  return [c.errors, c.warnings];
};

describe("copy", () => {
  test("restores the same; the next run copies only what is new and reads nothing it knows", async () => {
    const src = await source();
    const a = await newRepo();
    const s1 = await backup(a.repo, { root: src, source: "docs", tags: ["t"], note: "hi" });
    await appendFile(join(src, "docs/deep/er/notes.md"), "more\n");
    const s2 = await backup(a.repo, { root: src, source: "docs" });
    const b = await spyRepo();
    const r = await copySnapshots(a.repo, b.repo);
    expect([r.copied.map((x) => x.from), r.already, r.failed]).toEqual([[s1.id, s2.id], 0, []]);
    expect(await clean(b.repo)).toEqual([[], []]);

    const snaps = await b.repo.listSnapshots();
    const [c1, c2] = snaps as [(typeof snaps)[0], (typeof snaps)[0]];
    expect(c1.snapshot).toMatchObject({ time: s1.snapshot.time, host: s1.snapshot.host, source: "docs", root: src, tags: ["t"], note: "hi", origin: { repo: a.repo.id, snapshot: s1.id } });
    expect(c1.snapshot.stats).toMatchObject({ files: s1.snapshot.stats!.files, bytes: s1.snapshot.stats!.bytes });
    expect(c2.snapshot.parent).toBe(c1.id);
    expect(c2.snapshot.stats!.newBytes).toBeLessThan(c1.snapshot.stats!.newBytes / 10);
    // Other keys, other names: nothing tells the two storages hold the same data.
    expect(c1.snapshot.tree).not.toBe(s1.snapshot.tree);

    const [ta, tb] = [join(await tmp(), "a"), join(await tmp(), "b")];
    await restore(a.repo, s2.snapshot.tree, ta);
    await restore(b.repo, c2.snapshot.tree, tb);
    expect(await listing(tb)).toEqual(await listing(ta));
    expect(Object.keys(await listing(tb)).length).toBeGreaterThan(8);

    // Again, as a new process would: nothing to do, no pack touched.
    const again = await spyRepo(b.backend.root);
    const fromSpy = new Spy(a.dir);
    const from = await Repository.open(fromSpy, "test-pass");
    fromSpy.reset();
    again.backend.reset();
    expect(await copySnapshots(from, again.repo)).toMatchObject({ copied: [], already: 2, newBytes: 0 });
    expect([fromSpy.count("gets", "data/"), again.backend.puts.filter((n) => !n.startsWith("locks/"))]).toEqual([0, []]);

    // A small change in one folder: only its data, and the folders above it.
    await writeFile(join(src, "docs/new.txt"), "new file\n");
    const s3 = await backup(a.repo, { root: src, source: "docs" });
    const r3 = await copySnapshots(from, again.repo);
    expect(r3.copied.map((x) => x.from)).toEqual([s3.id]);
    expect([r3.bytesRead, r3.newBlobs]).toEqual([9, 3]); // the file, docs/ and the root
  });

  test("a storage without ranged reads, deep and repeated folders, a file of many chunks", async () => {
    const src = join(await tmp("arca-test-copysrc-"), "src");
    const big = prng(7)(1_500_000);
    // The same folder at two depths, so its id turns up on two levels.
    for (const d of ["same", "x/y/z/same", "x/same"]) {
      await mkdir(join(src, d, "in"), { recursive: true });
      // One file (a tree holds the inode), and the folder's own time.
      if (d === "same") await writeFile(join(src, d, "in/f"), "same");
      else await link(join(src, "same/in/f"), join(src, d, "in/f"));
      await utimes(join(src, d, "in"), 1700000000, 1700000000);
    }
    await writeFile(join(src, "big"), big);
    const a = await newRepo();
    const s = await backup(a.repo, { root: src, source: "big" });
    const sub = async (p: string) => (await findNode(a.repo, s.snapshot.tree, p)).subtree;
    expect(await sub("x/y/z/same")).toBe(await sub("same"));
    const fb = new Spy(a.dir);
    Object.defineProperty(fb, "ranged", { value: false });
    const b = await spyRepo();
    const r = await copySnapshots(await Repository.open(fb, "test-pass"), b.repo);
    expect(r.failed).toEqual([]);
    expect(fb.count("gets", "data/")).toBeLessThan(6); // whole packs, not one request per blob
    const out = join(await tmp(), "o");
    await restore(b.repo, (await b.repo.findSnapshot("latest")).snapshot.tree, out);
    const ref = join(await tmp(), "r");
    await restore(a.repo, s.snapshot.tree, ref);
    expect(await listing(out)).toEqual(await listing(ref));
    expect(await clean(b.repo)).toEqual([[], []]);
  });

  test("cut off at any write: no broken snapshot, and the next run finishes the job", async () => {
    const src = await source();
    const a = await newRepo();
    await backup(a.repo, { root: src, source: "docs" });
    await writeFile(join(src, "second"), prng(3)(50_000));
    await backup(a.repo, { root: src, source: "docs" });
    for (let n = 0; n < 8; n++) {
      const b = await spyRepo();
      b.backend.failPutAfter = n;
      let died = false;
      await copySnapshots(a.repo, b.repo).catch((e) => {
        died = true;
        expect(e.message).toBe("storage went away");
      });
      // A new process looks at what is there.
      const after = await spyRepo(b.backend.root);
      for (const x of await after.repo.listSnapshots()) await restore(after.repo, x.snapshot.tree, join(await tmp(), "x"));
      expect((await check(after.repo, { readData: 1 })).errors).toEqual([]);
      const r = await copySnapshots(a.repo, after.repo);
      expect(r.copied.length + r.already).toBe(2);
      expect((await after.repo.listSnapshots()).length).toBe(2);
      expect((await check(after.repo, { readData: 1 })).errors).toEqual([]);
      if (n === 0) expect(died).toBe(true);
    }
  });

  test("cancelled: stops, keeps whole packs already uploaded, releases both locks", async () => {
    const src = await source();
    const a = await newRepo();
    await backup(a.repo, { root: src, source: "docs" });
    const b = await spyRepo();
    const ac = new AbortController();
    const p = copySnapshots(a.repo, b.repo, { signal: ac.signal, onProgress: (x) => x.bytesRead > 100_000 && ac.abort() });
    expect(await p.catch((e) => e.name)).toBe("AbortError");
    expect(await b.repo.listSnapshots()).toEqual([]);
    for (const r of [a.repo, b.repo]) expect(await r.backend.list("locks")).toEqual([]);
  });

  test("a cancelled or failed backup does not block the next one on the same open repository", async () => {
    const src = await source();
    await writeFile(join(src, "zz"), prng(3)(1_000_000));
    const b = await spyRepo();
    const ac = new AbortController();
    const e = await backup(b.repo, { root: src, signal: ac.signal, onProgress: (p) => p.bytesRead > 400_000 && ac.abort() }).catch((e) => e);
    expect(e.name).toBe("AbortError");
    b.backend.failPutAfter = 0;
    await expect(backup(b.repo, { root: src })).rejects.toThrow("storage went away");
    b.backend.failPutAfter = Infinity;
    await backup(b.repo, { root: src });
    expect(await clean(b.repo)).toEqual([[], []]);
  });

  test("damaged data: that snapshot is left out with the file named, the others are copied", async () => {
    const src = await source();
    const a = await newRepo();
    const good = await backup(a.repo, { root: src, source: "docs" });
    await writeFile(join(src, "docs/broken.bin"), prng(11)(20_000));
    const bad = await backup(a.repo, { root: src, source: "docs" });
    const node = (await loadTree(a.repo, (await loadTree(a.repo, bad.snapshot.tree)).nodes.find((n) => n.name === "docs")!.subtree!)).nodes.find((n) => n.name === "broken.bin")!;
    const e = a.repo.lookup(node.content![0]!)!;
    const pack = join(a.dir, packPath(e.pack));
    const bytes = await readFile(pack);
    bytes[e.off + 20]! ^= 0xff;
    await chmod(pack, 0o600);
    await writeFile(pack, bytes);
    await rm(join(src, "docs/broken.bin"));
    const later = await backup(a.repo, { root: src, source: "docs" });

    const b = await spyRepo();
    const r = await copySnapshots(a.repo, b.repo);
    expect(r.copied.map((x) => x.from)).toEqual([good.id, later.id]);
    expect(r.failed).toMatchObject([{ from: bad.id, source: "docs" }]);
    expect(r.failed[0]!.error).toContain("docs/broken.bin: ");
    expect(await clean(b.repo)).toEqual([[], []]);

    // A whole pack gone, a damaged snapshot file: the same.
    await rename(pack, `${pack}.tmp-away`);
    const c = await spyRepo();
    const r2 = await copySnapshots(await Repository.open(new LocalBackend(a.dir), "test-pass"), c.repo);
    expect(r2.failed.map((x) => x.from)).toContain(bad.id);
    expect(r2.failed[0]!.error).toContain("is missing");
    await writeFile(join(a.dir, "snapshots", good.id), "").catch(async () => {
      await chmod(join(a.dir, "snapshots", good.id), 0o600);
      await writeFile(join(a.dir, "snapshots", good.id), "");
    });
    const d = await spyRepo();
    const r3 = await copySnapshots(await Repository.open(new LocalBackend(a.dir), "test-pass"), d.repo);
    expect([...r3.unreadable.keys()]).toEqual([good.id]);
    expect(await d.repo.listSnapshots().then((l) => l.length)).toBe(r3.copied.length);
  });

  test("data the target lost is written again, not taken for known", async () => {
    const src = await source();
    const a = await newRepo();
    await backup(a.repo, { root: src, source: "docs" });
    const b = await spyRepo();
    await copySnapshots(a.repo, b.repo);
    // Its index no longer lists one data blob (as after repair-index).
    const [lost] = [...b.repo.entries()].find(([, e]) => e.type === "data")!;
    const { replaced } = await b.repo.writeFullIndex((id) => id !== lost);
    for (const ix of replaced) await b.backend.delete(`index/${ix}`);
    await writeFile(join(src, "n"), "n");
    await backup(a.repo, { root: src, source: "docs" });
    await copySnapshots(a.repo, b.repo);
    expect(b.repo.has(lost)).toBe(true);
    expect((await check(b.repo, { readData: 1 })).errors).toEqual([]);
  });

  test("A ⇄ B at the same time: no deadlock, a copy does not go back; a chain keeps the first origin", async () => {
    const [sa, sb] = [await source(), await source()];
    const a = await newRepo();
    const b = await spyRepo();
    const one = await backup(a.repo, { root: sa, source: "one" });
    await backup(b.repo, { root: sb, source: "two" });
    // Each direction has its own Repository objects, as two processes would.
    const open = async (dir: string, pw: string) => Repository.open(new LocalBackend(dir), pw);
    const [A1, A2, B1, B2] = [await open(a.dir, "test-pass"), await open(a.dir, "test-pass"), await open(b.backend.root, "other-pass"), await open(b.backend.root, "other-pass")];
    const [ab, ba] = await Promise.all([copySnapshots(A1, B1), copySnapshots(B2, A2)]);
    expect([ab.copied.map((x) => x.source), ba.copied.map((x) => x.source)]).toEqual([["one"], ["two"]]);
    for (let i = 0; i < 2; i++) expect([(await copySnapshots(A1, B1)).copied, (await copySnapshots(B2, A2)).copied]).toEqual([[], []]);
    for (const r of [A1, B1]) {
      expect((await r.listSnapshots()).map((x) => x.snapshot.source).sort()).toEqual(["one", "two"]);
      expect((await check(r, { readData: 1 })).errors).toEqual([]);
    }

    const c = await spyRepo();
    await copySnapshots(B1, c.repo);
    expect((await c.repo.listSnapshots()).find((x) => x.snapshot.source === "one")!.snapshot.origin).toEqual({ repo: a.repo.id, snapshot: one.id });
    expect((await copySnapshots(A1, c.repo)).copied).toEqual([]); // came through B already
    expect((await copySnapshots(c.repo, A1)).copied).toEqual([]);
    await expect(copySnapshots(A1, A2)).rejects.toThrow("same repository");
  });

  test("a prune on either side keeps the copy out, and the copy a prune", async () => {
    const a = await newRepo();
    const b = await spyRepo();
    await backup(a.repo, { root: await source(), source: "docs" });
    for (const r of [a.repo, b.repo]) {
      const l = await Lock.acquire(r, true, "prune");
      await expect(copySnapshots(a.repo, b.repo)).rejects.toThrow("busy: prune");
      await l.release();
    }
    let tried: string | undefined;
    const p = copySnapshots(a.repo, b.repo, { onCopied: () => {}, onProgress: () => {} });
    const other = await Repository.open(new LocalBackend(a.dir), "test-pass");
    while (!(await a.repo.backend.list("locks")).length) await Bun.sleep(1);
    await withLock(other, true, "prune", async () => {}).catch((e) => (tried = e.message));
    await p;
    expect(tried).toContain("copy (reading)");
  });

  test("what to copy: sources, the latest, since; forget in A leaves B alone; B has its own retention", async () => {
    const src = await source();
    const a = await newRepo();
    const made: string[] = [];
    const day = 86400_000;
    const t0 = Date.parse("2026-06-01T12:00:00Z");
    const first = await backup(a.repo, { root: src, source: "docs" });
    await a.repo.deleteSnapshot(first.id);
    for (let i = 0; i < 6; i++) made.push(await a.repo.saveSnapshot({ ...first.snapshot, time: new Date(t0 + i * day).toISOString() }));
    await backup(a.repo, { root: src, source: "other" });

    const b = await spyRepo();
    expect((await copySnapshots(a.repo, b.repo, { sources: ["docs"], latest: 2 })).copied.map((x) => x.from)).toEqual(made.slice(4));
    const s = await spyRepo();
    expect((await copySnapshots(a.repo, s.repo, { sources: ["docs"], since: new Date(t0 + 3 * day).toISOString() })).copied.map((x) => x.from)).toEqual(made.slice(3));

    // Its own snapshot of the same source in B is not the copy's business.
    const own = await backup(b.repo, { root: src, source: "docs", host: first.snapshot.host });
    const r = await copySnapshots(a.repo, b.repo, { sources: ["docs"], retention: { last: 3 } });
    // Older ones would go at once: not copied at all.
    expect(r.copied.map((x) => x.from)).toEqual([made[3]!]);
    expect(r.removed).toEqual([]);
    const r2 = await copySnapshots(a.repo, b.repo, { sources: ["docs"], retention: { last: 1 } });
    expect([r2.copied, r2.removed.length]).toEqual([[], 2]);
    expect((await b.repo.listSnapshots()).map((x) => x.id)).toContain(own.id);

    await forget(a.repo, { last: 1 });
    await withLock(a.repo, true, "prune", () => prune(a.repo));
    const before = (await b.repo.listSnapshots()).length;
    await copySnapshots(a.repo, b.repo, { sources: ["docs"] });
    expect((await b.repo.listSnapshots()).length).toBe(before);

    // Removed from B on purpose: the caller can keep it from coming back.
    const snaps = { id: a.repo.id, snapshots: await a.repo.listSnapshots() };
    const key = `${a.repo.id}:${snaps.snapshots[0]!.id}`;
    expect(planCopy(snaps, { id: "x", snapshots: [] }, {}).todo.length - planCopy(snaps, { id: "x", snapshots: [] }, { skip: new Set([key]) }).todo.length).toBe(1);
  });

  test("the command line", async () => {
    const src = await source();
    const a = await newRepo();
    await backup(a.repo, { root: src, source: "docs" });
    const b = await spyRepo();
    const cli = (args: string[], env: Record<string, string> = {}) => {
      const p = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], { env: { ...process.env, ARCA_PASSWORD: "test-pass", ARCA_TO_PASSWORD: "other-pass", ...env }, stdin: "ignore" });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const r = cli(["copy", "--repo", a.dir, "--to", b.backend.root, "--source", "docs", "--source", "nope"]);
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("Copied 1 snapshot,")]);
    expect(r.err).toContain("no snapshots of a source named nope");
    const j = cli(["copy", "--repo", a.dir, "--to", b.backend.root, "--json"]);
    expect(JSON.parse(j.out)).toMatchObject({ copied: [], already: 1, failed: [] });
    expect(cli(["copy", "--repo", a.dir]).err).toContain("--to");
    expect(cli(["copy", "--repo", a.dir, "--to", b.backend.root, "--latest", "0"]).code).toBe(2);
    expect(cli(["copy", "--repo", a.dir, "--to", b.backend.root], { ARCA_TO_PASSWORD: "" }).err).toContain("ARCA_TO_PASSWORD");
  });
});
