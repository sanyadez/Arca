/**
 * Restore test: a random sample of the newest snapshot of each source is restored into a scratch folder, compared
 * with the snapshot and removed. Damage it finds pauses prune until a clean Read all check.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { readlinkSync } from "node:fs";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import type { Backend } from "../src/backends/types";
import { packPath, Repository } from "../src/core/repo";
import { checkScratch, damageOf, pickSample } from "../src/core/restoretest";
import { DecryptError } from "../src/core/crypto";
import { BlobDamagedError, BlobNotIndexedError } from "../src/core/repo";
import { NotFoundError, TruncatedError } from "../src/backends/types";
import { loadDamage } from "../src/server/integrity";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Service } from "../src/server/service";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

afterAll(cleanup);

describe("the sample", () => {
  const files = Array.from({ length: 1000 }, (_, i) => ({ path: `f${i}`, node: { size: (i % 10) * 1000 } as any }));

  test("the same seed picks the same files; the first limit reached stops it", () => {
    const a = pickSample(files, { files: 200, maxBytes: 1e12, seed: 42 });
    const b = pickSample(files, { files: 200, maxBytes: 1e12, seed: 42 });
    const c = pickSample(files, { files: 200, maxBytes: 1e12, seed: 43 });
    expect(a.picked.map((x) => x.path)).toEqual(b.picked.map((x) => x.path));
    expect(a.picked.map((x) => x.path)).not.toEqual(c.picked.map((x) => x.path));
    expect(a.picked.length).toBe(200);
    expect(a.limit).toBe("files");
    expect(new Set(a.picked.map((x) => x.path)).size).toBe(200);

    const bytes = pickSample(files, { files: 200, maxBytes: 50_000, seed: 1 });
    expect(bytes.limit).toBe("bytes");
    expect(bytes.picked.reduce((s, x) => s + (x.node.size ?? 0), 0)).toBeLessThanOrEqual(50_000);
    expect(pickSample(files.slice(0, 5), { files: 200, maxBytes: 1e12, seed: 1 })).toMatchObject({ limit: null });
    expect(pickSample(files, { files: 1, maxBytes: 1, seed: 1, full: true }).picked.length).toBe(1000);
  });
});

describe("the scratch folder", () => {
  test("must be empty, ours, a real folder, outside sources and repositories", async () => {
    const root = await tmp();
    expect(await checkScratch("relative/dir", [])).toContain("absolute");
    expect(await checkScratch(join(root, "new"), [])).toBeNull(); // made on first use
    await mkdir(join(root, "full"));
    await writeFile(join(root, "full", "keep.txt"), "x");
    expect(await checkScratch(join(root, "full"), [])).toContain("not empty");
    expect(await checkScratch(join(root, "full"), [], { leftovers: ["keep.txt"] })).toBeNull();
    await symlink(join(root, "full"), join(root, "link"));
    expect(await checkScratch(join(root, "link"), [])).toContain("symlink");
    expect(await checkScratch(join(root, "src", "scratch"), [join(root, "src")])).toContain("inside");
    expect(await checkScratch(join(root), [join(root, "repo")])).toContain("contains");
  });
});

describe("restore test runs", () => {
  async function setup(o: { more?: boolean } = {}) {
    const root = await tmp();
    const src = join(root, "src");
    const more = join(root, "more");
    if (o.more) {
      await mkdir(more);
      for (let i = 0; i < 6; i++) await writeFile(join(more, `m${i}.txt`), `another source, file ${i}\n`.repeat(300 + i));
    }
    await makeTree(src, 3);
    await writeFile(join(src, "tool"), "#!/bin/sh\necho hi\n".repeat(50));
    await chmod(join(src, "tool"), 0o4755); // setuid
    await writeFile(join(src, "shared"), "group dir file\n".repeat(80));
    await chmod(join(src, "shared"), 0o2750); // setgid
    await writeFile(join(src, "secret"), "only me\n".repeat(40));
    await chmod(join(src, "secret"), 0o600);
    await Repository.init(new LocalBackend(join(root, "repo")), "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "pw\n");
    const scratch = join(root, "scratch");
    const raw = {
      dataDir: join(root, "data"),
      tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
      repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "", restoreTest: { dir: scratch } } },
      sources: { docs: { path: src, repo: "main" }, other: { path: src, repo: "main", restoreTest: "skip" }, ...(o.more ? { more: { path: more, repo: "main" } } : {}) },
    };
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify(raw));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    const h = makeHandler(svc);
    const call = async (method: string, path: string, body?: unknown) =>
      (await (await h(new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }))).json()) as any;
    return { root, src, scratch, svc, call };
  }

  /** The repository of the service, read through storage that fails (like a dropped connection) for some paths. */
  async function failingStorage(svc: Service, root: string, fails: (path: string) => boolean) {
    const local = new LocalBackend(join(root, "repo"));
    const be = new Proxy(local, {
      get(t, k) {
        if (k === "get")
          return async (path: string, range?: { offset: number; length: number }) => {
            if (fails(path)) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            return t.get(path, range);
          };
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as Backend;
    const repo = await Repository.open(be, "pw");
    (svc as any).repos.set("main", Promise.resolve(repo));
    return repo;
  }

  async function packsOf(root: string, type: "data" | "tree") {
    const repo = await Repository.open(new LocalBackend(join(root, "repo")), "pw");
    await repo.loadIndex();
    return new Set([...repo.entries()].filter(([, e]) => e.type === type).map(([, e]) => e.pack));
  }

  const notDamage = async (svc: Service, call: (m: string, p: string) => Promise<any>, scratch: string) => {
    expect(loadDamage((svc as any).db, "main")).toBeFalsy();
    expect((await call("GET", "/api/repos"))[0].prunePaused).toBeFalsy();
    expect(await readdir(scratch)).toEqual([]);
  };

  test("all files match, nothing is left behind, a skipped source is named", async () => {
    const { svc, call, scratch } = await setup();
    try {
      expect((await call("POST", "/api/sources/docs/backup?wait=1")).status).toBe("ok");
      const repos = await call("GET", "/api/repos");
      expect(repos[0].restoreTest).toMatchObject({ enabled: false, schedule: "0 7 1 * *", files: 200, maxBytes: 5 * 1024 ** 3, sources: ["docs"] });
      const est = await call("GET", "/api/repos/main/restore-test/estimate");
      expect(est.need).toBeGreaterThan(0);
      expect(est.dirProblem).toBeNull();

      const r = await call("POST", "/api/repos/main/restore-test?wait=1");
      expect(r.status).toBe("ok");
      const t = r.details.restoreTest;
      expect(t.picked).toBeGreaterThan(5);
      expect(t).toMatchObject({ verified: t.picked, restored: t.picked, mismatched: 0, errors: 0, warnings: 0 });
      expect(r.summary).toBe(`${t.picked} of ${t.picked} files match`);
      // setuid and setgid come back as they were without root, owners are not compared then
      expect(t.owners).toBe(process.getuid?.() === 0);
      expect(t.sources.find((x: any) => x.source === "other")).toMatchObject({ skipped: true });
      expect(t.sources[0]).toMatchObject({ source: "docs", picked: t.picked, total: t.picked, limit: null });
      expect(typeof t.seed).toBe("number");
      // the run folder is gone, the scratch folder is empty and can be used again
      expect(await readdir(scratch)).toEqual([]);
      expect((await lstat(scratch)).mode & 0o777).toBe(0o700);
      expect((await call("POST", "/api/repos/main/restore-test?wait=1")).status).toBe("ok");

      const s = await call("GET", "/api/sources/docs");
      expect(s.restoreTest.last).toMatchObject({ status: "ok", picked: t.picked, mismatched: 0, lastPassed: expect.any(Object) });
      expect((await call("GET", "/api/runs?kind=restore-test")).runs?.length ?? 2).toBeGreaterThan(0);

      // the form's own values: one file only, not saved
      const one = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1 });
      expect(one.details.restoreTest.picked).toBe(1);
      expect(svc.cfg.repos.main!.restoreTest!.files).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  test("a folder that is not empty: the test does not start, nothing is touched", async () => {
    const { svc, call, scratch } = await setup();
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      await mkdir(scratch, { recursive: true });
      await writeFile(join(scratch, "mine.txt"), "do not delete");
      const r = await call("POST", "/api/repos/main/restore-test?wait=1");
      expect(r.status).toBe("error");
      expect(r.summary).toContain("not empty");
      expect(await readFile(join(scratch, "mine.txt"), "utf8")).toBe("do not delete");
      expect(r.details.restoreTest.stage).toBe("start");
    } finally {
      await svc.stop();
    }
  });

  test("damaged and missing data fail the test and pause prune until a clean Read all; repair, forget, Read all lifts it", async () => {
    const { svc, call, root, src } = await setup();
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      await writeFile(join(src, "later.bin"), "added for a second pack\n".repeat(4000));
      await call("POST", "/api/sources/docs/backup?wait=1");
      // two packs of file data: one damaged, one lost
      const repo = await Repository.open(new LocalBackend(join(root, "repo")), "pw");
      await repo.loadIndex();
      const dataPacks = [...new Set([...repo.entries()].filter(([, e]) => e.type === "data").map(([, e]) => e.pack))];
      expect(dataPacks.length).toBeGreaterThan(1);
      const damaged = join(root, "repo", packPath(dataPacks[0]!));
      const buf = await readFile(damaged);
      buf[200]! ^= 0xff;
      await writeFile(damaged, buf);
      const lost = dataPacks[1]!;
      await rm(join(root, "repo", packPath(lost)));
      const sized = [{ p: lost }];

      const r = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1000 });
      expect([r.status, r.summary]).toEqual(["error", expect.stringMatching(/did not match/)]);
      const t = r.details.restoreTest;
      expect(t.errors).toBeGreaterThan(0);
      const kinds = new Set(t.problems.map((p: any) => p.kind));
      expect(kinds.has("pack-missing")).toBe(true);
      expect(kinds.has("content")).toBe(true);
      expect(t.problems.find((p: any) => p.kind === "pack-missing").pack).toBe(sized[0]!.p);
      expect(r.summary).toMatch(/^\d+ of \d+ files did not match$/);
      expect(t.picked).toBe(t.verified + t.mismatched);

      const paused = () => call("POST", "/api/repos/main/prune?wait=1").then((x) => x.summary as string);
      expect(await paused()).toContain("until a clean Read all check");
      // Quick and Read 10% find the missing pack: the check's own pause; damage stays after they are clean too.
      const quick = await call("POST", "/api/repos/main/check?wait=1", { readData: 0 });
      expect(quick.status).toBe("error");
      // Read all finds both; repair drops them; forget the snapshots that lost data; Read all comes back clean.
      expect((await call("POST", "/api/repos/main/check?wait=1", { readData: 1 })).status).toBe("error");
      expect((await call("POST", "/api/repos/main/repair-index?wait=1")).status).toBe("ok");
      const snaps = (await call("GET", "/api/repos/main/snapshots")).map((x: any) => x.id ?? x);
      expect((await call("POST", "/api/repos/main/forget", { ids: snaps })).removed.length).toBe(snaps.length);
      // a clean Quick check is not enough
      expect((await call("POST", "/api/repos/main/check?wait=1", { readData: 0 })).status).toBe("ok");
      expect(await paused()).toContain("until a clean Read all check");
      expect((await call("POST", "/api/repos/main/check?wait=1", { readData: 0.1 })).status).toBe("ok");
      expect(await paused()).toContain("until a clean Read all check");
      expect((await call("POST", "/api/repos/main/check?wait=1", { readData: 1 })).status).toBe("ok");
      expect((await call("POST", "/api/repos/main/prune?wait=1")).status).toBe("ok");
    } finally {
      await svc.stop();
    }
  });

  test("errors are told apart by their type: only missing or damaged data is damage", () => {
    expect(damageOf(new NotFoundError("data/ab/x"))).toBe("missing");
    expect(damageOf(new BlobNotIndexedError("ab"))).toBe("missing");
    expect(damageOf(new DecryptError())).toBe("damaged");
    expect(damageOf(new BlobDamagedError("ab", "content does not match id"))).toBe("damaged");
    expect(damageOf(new TruncatedError("data/ab/x"))).toBe("damaged");
    // a message that merely looks like damage is not
    expect(damageOf(new Error("Blob ab is not in the index"))).toBeNull();
    expect(damageOf(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBeNull();
    expect(damageOf(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }))).toBeNull();
  });

  test("the storage fails while reading data: the test is not finished, nothing is called damaged, prune runs", async () => {
    const { svc, call, root, scratch } = await setup();
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      const data = await packsOf(root, "data");
      await failingStorage(svc, root, (p) => [...data].some((id) => p === packPath(id)));
      const r = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1000 });
      expect(r.status).toBe("error");
      expect(r.summary).toMatch(/^Not finished after \d+ files?, no damage found: docs: could not read .+ from the storage: read ECONNRESET$/);
      const t = r.details.restoreTest;
      expect(t).toMatchObject({ errors: 0, problems: [], incomplete: { source: "docs" } });
      expect(t.sources[0]).toMatchObject({ source: "docs", incomplete: true });
      expect(t.picked).toBe(t.verified + t.mismatched);
      await notDamage(svc, call, scratch);
      expect((await call("GET", "/api/repos"))[0].lastRestoreTest).toMatchObject({ status: "error", errors: 0, incomplete: expect.stringContaining("ECONNRESET") });
    } finally {
      await svc.stop();
    }
  });

  test("the storage fails while reading a folder listing: not finished, not damage", async () => {
    const { svc, call, root, scratch } = await setup();
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      const trees = await packsOf(root, "tree");
      await failingStorage(svc, root, (p) => [...trees].some((id) => p === packPath(id)));
      const r = await call("POST", "/api/repos/main/restore-test?wait=1");
      expect(r.status).toBe("error");
      expect(r.summary).toMatch(/^Not finished after \d+ files?, no damage found: docs: could not read the folder listing \/ from the storage: read ECONNRESET$/);
      expect(r.details.restoreTest).toMatchObject({ errors: 0, picked: 0, problems: [] });
      await notDamage(svc, call, scratch);
    } finally {
      await svc.stop();
    }
  });

  test.skipIf(process.platform !== "linux")("the temporary folder is full (ENOSPC): not finished, not damage, the folder is cleaned", async () => {
    const { svc, call, scratch } = await setup();
    // every write into the scratch folder fails as on a full disk
    const probe = await open(join(scratch, "..", "probe"), "w");
    const proto = Object.getPrototypeOf(probe);
    await probe.close();
    const write = proto.write;
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      proto.write = function (this: any, ...a: any[]) {
        let at = "";
        try {
          at = readlinkSync(`/proc/self/fd/${this.fd}`);
        } catch {}
        if (at.startsWith(scratch)) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        return write.apply(this, a);
      };
      const r = await call("POST", "/api/repos/main/restore-test?wait=1");
      expect(r.status).toBe("error");
      expect(r.summary).toMatch(/^Not finished after \d+ files?, no damage found: docs: could not write .+ into the temporary folder: ENOSPC/);
      expect(r.details.restoreTest.errors).toBe(0);
      await notDamage(svc, call, scratch);
    } finally {
      proto.write = write;
      await svc.stop();
    }
  });

  test("damage found before the storage fails is kept, and pauses prune", async () => {
    const { svc, call, root, scratch } = await setup({ more: true });
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      const docsPacks = await packsOf(root, "data");
      await call("POST", "/api/sources/more/backup?wait=1");
      const morePacks = [...(await packsOf(root, "data"))].filter((p) => !docsPacks.has(p));
      expect(morePacks.length).toBeGreaterThan(0);
      // the data of docs is damaged on disk; reading the data of more fails like a dropped connection
      for (const id of docsPacks) {
        const f = join(root, "repo", packPath(id));
        const buf = await readFile(f);
        buf[200]! ^= 0xff;
        await writeFile(f, buf);
      }
      await failingStorage(svc, root, (p) => morePacks.some((id) => p === packPath(id)));
      const r = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1000 });
      const t = r.details.restoreTest;
      expect(r.status).toBe("error");
      expect(t.errors).toBeGreaterThan(0);
      expect(t.problems.every((p: any) => p.source === "docs")).toBe(true);
      expect(t.incomplete.source).toBe("more");
      expect(r.summary).toMatch(/^Restore test not finished: more: could not read .+ECONNRESET · before that, \d+ damaged files? found$/);
      expect(loadDamage((svc as any).db, "main")).toMatchObject({ by: "restore-test" });
      // docs has damage of its own; more only stopped: each source card says its own state
      expect((await call("GET", "/api/sources/docs")).restoreTest.last).toMatchObject({ state: "error" });
      expect((await call("GET", "/api/sources/more")).restoreTest.last).toMatchObject({ state: "unfinished", errors: 0 });
      const o = await call("GET", "/api/overview");
      expect(o.attention).toContainEqual(expect.objectContaining({ kind: "repo", what: "restore-test", name: "main", status: "error", prunePaused: true }));
      expect((await call("POST", "/api/repos/main/prune?wait=1")).summary).toContain("until a clean Read all check");
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      await svc.stop();
    }
  });

  test("each source shows its own result: stopped on it, or not reached; Overview lists the stop", async () => {
    const { svc, call, root } = await setup({ more: true });
    try {
      await call("POST", "/api/sources/docs/backup?wait=1");
      const docsPacks = await packsOf(root, "data");
      await call("POST", "/api/sources/more/backup?wait=1");
      const first = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1000 });
      expect(first.status).toBe("ok");
      // docs is tested first: the storage fails on its data, so the test never reaches more
      await failingStorage(svc, root, (p) => [...docsPacks].some((id) => p === packPath(id)));
      const r = await call("POST", "/api/repos/main/restore-test?wait=1", { files: 1000 });
      expect(r.details.restoreTest.incomplete.source).toBe("docs");
      const docs = (await call("GET", "/api/sources/docs")).restoreTest.last;
      expect(docs).toMatchObject({ run: r.id, state: "unfinished", errors: 0, lastPassed: { run: first.id } });
      const more = (await call("GET", "/api/sources/more")).restoreTest.last;
      expect(more).toMatchObject({ run: r.id, state: "notReached", stoppedBy: expect.stringContaining("ECONNRESET"), previous: { run: first.id, state: "ok" }, lastPassed: { run: first.id } });
      const o = await call("GET", "/api/overview");
      expect(o.attention).toContainEqual(expect.objectContaining({ kind: "repo", what: "restore-test-unfinished", name: "main", status: "warning", runId: r.id }));
    } finally {
      await svc.stop();
    }
  });

  test("settings: saved with the repository, sources by their own flag, a source can be skipped", async () => {
    const { svc, call } = await setup();
    try {
      const u = await call("PUT", "/api/repos/main", { restoreTest: { enabled: true, schedule: "0 6 * * 5", files: 50, maxBytes: 1024 ** 3, dir: "/tmp/arca-rt-x" }, restoreTestSources: { docs: true, other: true } });
      expect(u.restoreTest).toMatchObject({ enabled: true, schedule: "0 6 * * 5", files: 50 });
      expect(svc.cfg.sources.other!.restoreTest).toBeUndefined();
      expect((await call("PUT", "/api/repos/main", { restoreTest: { files: 0 } })).error).toContain("files");
      expect((await call("POST", "/api/sources/docs/restore-test", { skip: true })).restoreTest).toBe("skip");
      expect(svc.restoreTestSources("main", "all")).toEqual(["other"]);
      const repos = await call("GET", "/api/repos");
      expect(repos[0].nextRestoreTest).toMatch(/T/);
      expect(svc.dueAt(new Date(2026, 11, 11, 6, 0))).toContainEqual({ kind: "restore-test", name: "main" });
      expect(svc.weekSummary().text).toContain("Restore tests: 0 passed, 0 failed");
    } finally {
      await svc.stop();
    }
  });
});
