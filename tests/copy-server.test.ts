/** Copies on the server: settings, after every backup or by a schedule, A ⇄ B, prune next to a copy, what the pages get. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { check } from "../src/core/maintenance";
import { Repository } from "../src/core/repo";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { samePlace } from "../src/server/copies";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Service } from "../src/server/service";
import { cleanup, FAST_KDF, makeTree, prng, SMALL_CHUNKER, tmp } from "./helpers";

const opened: Service[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.stop().catch(() => {});
});
afterAll(cleanup);

async function setup() {
  const dir = await tmp("arca-test-copysrv-");
  await makeTree(join(dir, "src"));
  await makeTree(join(dir, "src2"), 2);
  const repos: Record<string, any> = {};
  for (const n of ["a", "b", "c"]) {
    await writeFile(join(dir, `${n}.pw`), `pw-${n}\n`);
    await (await Repository.init(new LocalBackend(join(dir, n)), `pw-${n}`, { kdf: FAST_KDF, chunker: SMALL_CHUNKER })).close();
    repos[n] = { url: join(dir, n), passwordFile: `${n}.pw`, check: "", prune: "" };
  }
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ dataDir: "data", tokens: [{ name: "admin", sha256: hashToken("t"), scopes: ["admin"] }], repos, sources: { docs: { path: join(dir, "src"), repo: "a" }, pics: { path: join(dir, "src2"), repo: "a" }, other: { path: join(dir, "src2"), repo: "b" } } }));
  const svc = new Service(await loadConfig(path), () => {}, new RunsDb(join(dir, "runs.sqlite")), new ConfigStore(path));
  opened.push(svc);
  const handler = makeHandler(svc);
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await handler(new Request(`http://x${p}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: (await r.json()) as any };
  };
  /** Until nothing runs or waits. */
  const idle = async () => {
    for (let quiet = 0; quiet < 3; ) {
      quiet = svc.activeRuns().length || (svc as any).statsPending.size ? 0 : quiet + 1;
      await Bun.sleep(10);
    }
  };
  const snaps = async (repo: string) => (await call("GET", `/api/snapshots?repo=${repo}`)).body as any[];
  const view = async (repo = "a") => (await call("GET", "/api/overview")).body.repos.find((r: any) => r.name === repo);
  return { dir, svc, call, idle, snaps, view, path };
}

describe("copy on the server", () => {
  test("settings are checked; the target cannot be removed; off removes them", async () => {
    const { call, path, dir } = await setup();
    const put = (copy: unknown) => call("PUT", "/api/repos/a", { copy });
    for (const bad of [{ to: "a" }, { to: "nope" }, { to: "b", schedule: "x" }, { to: "b", sources: [] }, { to: "b", retention: { last: 1.5 } }, "b"]) expect((await put(bad)).status).toBe(400);
    expect((await call("POST", "/api/repos/a/copy")).status).toBe(409);
    expect((await put({ to: "b", new: true, sources: ["docs"], retention: { last: 2, daily: 0 } })).status).toBe(200);
    const saved = JSON.parse(await readFile(path, "utf8")).repos.a.copy;
    expect(saved).toEqual({ to: "b", sources: ["docs"], since: expect.any(String), retention: { last: 2 } });
    await Bun.sleep(5);
    await put({ to: "b", new: true });
    expect(JSON.parse(await readFile(path, "utf8")).repos.a.copy.since).toBe(saved.since); // from when it was turned on
    const rm1 = await call("DELETE", "/api/repos/c");
    expect(rm1.status).toBe(200);
    await call("DELETE", "/api/sources/other");
    expect((await call("DELETE", "/api/repos/b")).body.error).toContain("turn the copy off first");
    await put(null);
    expect(JSON.parse(await readFile(path, "utf8")).repos.a.copy).toBeUndefined();
    expect(samePlace(join(dir, "a"), join(dir, "b"))).toBe("disk");
    expect([samePlace("sftp://u@h/x", "webdav://h/y"), samePlace("sftp://u@h/x", "s3://k/b"), samePlace("/tmp", "sftp://h/x")]).toEqual(["host", null, null]);
  });

  test("after every backup; the card counts; a copy is marked; forget in A leaves B; removed from B stays removed", async () => {
    const { svc, call, idle, snaps, view } = await setup();
    await svc.runBackup("docs", "api:admin").done;
    expect((await call("POST", "/api/repos/a/copy/preview", { to: "b" })).body).toMatchObject({ snapshots: 1, already: 0, samePlace: "disk" });
    await call("PUT", "/api/repos/a", { copy: { to: "b" } });
    expect((await view()).copy).toMatchObject({ to: "b", state: { behind: 1, copies: 0 }, last: null });
    expect((await view("b")).copiesFrom).toEqual(["a"]);

    // Both sources at once: one copy or two, never one per snapshot waiting in line.
    const b1 = svc.runBackup("docs", "api:admin");
    const b2 = svc.runBackup("pics", "api:admin");
    await Promise.all([b1.done, b2.done]);
    await idle();
    const runs = (await call("GET", "/api/runs?kind=copy")).body.runs;
    expect(runs.length).toBeLessThanOrEqual(2);
    expect(runs.at(-1)).toMatchObject({ repo: "a", status: "ok", trigger: `after:${b1.runId}`, summary: expect.stringContaining("to b: ") });
    const c = (await view()).copy;
    expect(c).toMatchObject({ state: { behind: 0, copies: 3 }, lastGood: expect.any(String) });
    const inB = await snaps("b");
    expect(inB.map((x) => x.origin.repo)).toEqual(["a", "a", "a"]);
    const info = (await call("GET", `/api/repos/b/snapshots/${inB[0].id}`)).body;
    expect(info.origin).toEqual(inB[0].origin);

    const inA = await snaps("a");
    await call("POST", "/api/repos/a/forget", { ids: [inA[0].id] });
    await svc.forgetSnapshots("a", [inA[0].id]).catch(() => {});
    await svc.forgetSnapshots("b", [inB[2].id]); // the copy of the oldest, on purpose
    expect((await svc.runCopy("a", "api:admin").done).summary).toBe("to b: nothing new");
    await idle();
    expect((await snaps("b")).map((x) => x.id)).toEqual([inB[0].id, inB[1].id]);
    expect((await view()).copy.state).toMatchObject({ behind: 0, copies: 2 });
  });

  test("retention of the copies; a chosen source; by a schedule, also a missed one", async () => {
    const { svc, call, idle, snaps } = await setup();
    await call("PUT", "/api/repos/a", { copy: { to: "b", schedule: "0 6 * * *", sources: ["docs"], retention: { last: 2 } } });
    await svc.runBackup("other", "api:admin").done;
    for (let i = 0; i < 3; i++) await svc.runBackup(i ? "docs" : "pics", "api:admin").done;
    await svc.runBackup("docs", "api:admin").done;
    await idle();
    expect((await call("GET", "/api/runs?kind=copy")).body.total).toBe(0);
    const at = new Date(2026, 5, 10, 6, 0);
    expect(svc.dueAt(at)).toEqual([{ kind: "copy", name: "a" }]);
    const day = 86400_000;
    svc.scheduler.start(new Date(at.getTime() - day));
    for (const m of [60_000, day + 60_000, day + 120_000, day + 180_000]) svc.scheduler.tick(new Date(at.getTime() - day + m));
    await idle();
    const run = (await call("GET", "/api/runs?kind=copy&trigger=schedule")).body.runs;
    expect(run).toMatchObject([{ trigger: expect.stringContaining("schedule:missed "), status: "ok" }]);
    await svc.runBackup("docs", "api:admin").done;
    expect((await svc.runCopy("a", "api:admin").done).summary).toContain("retention removed 1");
    expect((await snaps("b")).map((x) => x.source).sort()).toEqual(["docs", "docs", "other"]); // B's own is not touched
  });

  test("A ⇄ B and on to C, backups and prunes in between: everything finishes, nothing goes round in circles", async () => {
    const { svc, call, idle, snaps, dir } = await setup();
    await call("PUT", "/api/repos/a", { copy: { to: "b" } });
    await call("PUT", "/api/repos/b", { copy: { to: "a" } });
    const all = [svc.runBackup("docs", "x"), svc.runBackup("other", "x"), svc.runPrune("a", "x"), svc.runPrune("b", "x"), svc.runCopy("a", "x"), svc.runCopy("b", "x"), svc.runPrune("a", "x"), svc.runBackup("pics", "x"), svc.runPrune("b", "x")];
    expect((await Promise.all(all.map((x) => x.done))).map((r) => [r.kind, r.status, r.status === "ok" ? "" : r.summary]).filter((x) => x[1] !== "ok")).toEqual([]);
    await idle();
    for (const r of ["a", "b"]) expect([r, (await snaps(r)).map((x) => x.source).sort()]).toEqual([r, ["docs", "other", "pics"]]);
    await call("PUT", "/api/repos/b", { copy: { to: "c" } });
    await svc.runBackup("docs", "x").done;
    await idle();
    expect((await snaps("c")).filter((x) => x.origin.repo === "a").length).toBe(3);
    for (const n of ["a", "b", "c"]) {
      const repo = await Repository.open(new LocalBackend(join(dir, n)), `pw-${n}`);
      expect((await check(repo, { readData: 1 })).errors).toEqual([]);
    }
  }, 30_000);

  test("a prune waits for a copy that reads, backups do not; cancel stops the copy", async () => {
    const { svc, call, idle, dir } = await setup();
    await writeFile(join(dir, "src/big"), prng(5)(3_000_000));
    await svc.runBackup("docs", "x").done;
    await call("PUT", "/api/repos/a", { copy: { to: "b", schedule: "0 6 * * *" } });
    // The target takes its time.
    const put = LocalBackend.prototype.put;
    let slow: (() => void) | undefined;
    const gate = new Promise<void>((r) => (slow = r));
    LocalBackend.prototype.put = async function (this: LocalBackend, p: string, d: Uint8Array) {
      if (this.root === join(dir, "b") && p.startsWith("data/")) await gate;
      return put.call(this, p, d);
    };
    try {
      const copy = svc.runCopy("a", "x");
      while (!(await readdir(join(dir, "a/locks")).catch(() => [])).length) await Bun.sleep(5);
      const prune = svc.runPrune("a", "x");
      const backup = svc.runBackup("pics", "x");
      expect((await backup.done).status).toBe("ok");
      expect(svc.activeRuns().map((r) => [r.kind, r.status])).toEqual([["copy", "running"], ["prune", "queued"]]);
      expect(svc.activeRuns()[0]).toMatchObject({ to: "b" });
      expect(svc.busy("b").length).toBe(1);
      expect((await call("POST", `/api/runs/${copy.runId}/cancel`)).body).toEqual({ cancelled: true });
      slow!();
      expect((await copy.done).status).toBe("interrupted");
      expect((await prune.done).status).toBe("ok");
    } finally {
      LocalBackend.prototype.put = put;
      slow!();
    }
    const again = await svc.runCopy("a", "x").done;
    expect([again.status, again.summary]).toEqual(["ok", expect.stringContaining("2 snapshots")]);
    await idle();
  }, 30_000);

  test("damage in A: an error that says what, and an alert; a damaged copy in B is made anew", async () => {
    const { svc, call, idle, dir, view, snaps } = await setup();
    const sent: any[] = [];
    const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => (sent.push(await r.json()), new Response("ok")) });
    try {
      await call("POST", "/api/notifications", { name: "n", type: "webhook", url: `http://127.0.0.1:${hook.port}/`, events: ["run-failed"] });
      await call("PUT", "/api/repos/a", { copy: { to: "b" } });
      await svc.runBackup("docs", "x").done;
      await idle();
      const [first] = await snaps("b");
      const file = join(dir, "b/snapshots", first.id);
      await chmod(file, 0o600);
      await writeFile(file, "garbage");
      (await svc.repo("b") as any).snapCache.clear();
      expect((await svc.runCopy("a", "x").done).summary).toContain("1 snapshot, ");
      expect((await snaps("b")).length).toBe(1);

      await writeFile(join(dir, "src/fresh"), prng(9)(9_000));
      const before = new Set(await readdir(join(dir, "a/data"), { recursive: true }));
      svc.cfg.repos.a!.copy!.schedule = "0 6 * * *"; // not by itself now
      await svc.runBackup("docs", "x").done;
      for (const f of await readdir(join(dir, "a/data"), { recursive: true })) if (!before.has(f) && f.length > 10) await rm(join(dir, "a/data", f));
      const r = await svc.runCopy("a", "x").done;
      expect([r.status, r.summary]).toEqual(["error", expect.stringContaining("1 snapshot not copied (docs: ")]);
      await svc.notifier.idle();
      expect(sent).toMatchObject([{ event: "run-failed", title: "Copy of repository a failed" }]);
      const o = (await call("GET", "/api/overview")).body;
      expect(o.attention.find((x: any) => x.what === "copy")).toMatchObject({ name: "a", status: "error" });
      expect((await view()).copy.last.status).toBe("error");
      expect((await call("GET", "/api/problems")).body.repos).toMatchObject([{ repo: "a", kind: "copy" }]);
    } finally {
      await hook.stop(true);
    }
  });
});
