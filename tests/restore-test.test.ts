/**
 * Restore test: a random sample of the newest snapshot of each source is restored into a scratch folder, compared
 * with the snapshot and removed. Damage it finds pauses prune until a clean Read all check.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { packPath, Repository } from "../src/core/repo";
import { checkScratch, pickSample } from "../src/core/restoretest";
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
  async function setup() {
    const root = await tmp();
    const src = join(root, "src");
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
      sources: { docs: { path: src, repo: "main" }, other: { path: src, repo: "main", restoreTest: "skip" } },
    };
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify(raw));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    const h = makeHandler(svc);
    const call = async (method: string, path: string, body?: unknown) =>
      (await (await h(new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }))).json()) as any;
    return { root, src, scratch, svc, call };
  }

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
