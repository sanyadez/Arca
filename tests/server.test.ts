import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Cron } from "../src/server/cron";
import { validateConfig, type Config } from "../src/server/config";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

describe("cron", () => {
  const at = (s: string) => new Date(s); // local time
  test("fields, ranges, steps, names", () => {
    const c = new Cron("*/15 9-17 * * mon-fri");
    expect(c.matches(at("2026-10-29T09:30:00"))).toBe(true); // Thursday
    expect(c.matches(at("2026-10-29T09:31:00"))).toBe(false);
    expect(c.matches(at("2026-11-01T09:30:00"))).toBe(false); // Sunday
    expect(new Cron("@daily").matches(at("2026-10-29T00:00:00"))).toBe(true);
    expect(new Cron("0 0 * * 7").matches(at("2026-11-01T00:00:00"))).toBe(true);
  });
  test("day of month OR day of week when both are restricted", () => {
    const c = new Cron("0 12 1 * fri");
    expect(c.matches(at("2026-10-30T12:00:00"))).toBe(true); // Friday
    expect(c.matches(at("2026-11-01T12:00:00"))).toBe(true); // the 1st
    expect(c.matches(at("2026-11-02T12:00:00"))).toBe(false);
  });
  test("next and errors", () => {
    expect(new Cron("30 4 * * *").next(at("2026-10-29T05:00:00"))!.toString()).toBe(at("2026-10-30T04:30:00").toString());
    expect(() => new Cron("61 * * * *")).toThrow();
    expect(() => new Cron("* * *")).toThrow();
  });
});

describe("config", () => {
  test("validates references and names", () => {
    expect(() => validateConfig({ repos: {}, sources: { a: { path: "/x", repo: "nope" } } }, "/")).toThrow("unknown repository");
    expect(() => validateConfig({ repos: { "Bad Name": { url: "/x" } } }, "/")).toThrow("name");
    expect(() => validateConfig({ repos: { r: { url: "/x" } }, sources: { s: { path: "/x", repo: "r", schedule: "bad" } } }, "/")).toThrow();
    const c = validateConfig({ repos: { r: { url: "/x", passwordFile: "p" } }, sources: {} }, "/etc/b");
    expect(c.repos.r!.passwordFile).toBe("/etc/b/p");
    expect(c.restoreRoot).toBe("/etc/b/data/restore");
    const ssh = validateConfig(
      { repos: { r: { url: "/x" } }, sources: { s: { path: "ssh://bk@h/srv", repo: "r", ssh: { forced: true, identity: "k" } } } },
      "/etc/b",
    );
    expect(ssh.sources.s!.path).toBe("ssh://bk@h/srv");
    expect(ssh.sources.s!.ssh!.identity).toBe("/etc/b/k");
    expect(() => validateConfig({ repos: { r: { url: "/x" } }, sources: { s: { path: "ssh://h", repo: "r" } } }, "/")).toThrow();
  });
});

describe("service + HTTP + MCP", () => {
  let svc: Service;
  let handler: (r: Request) => Promise<Response>;
  let src: string;
  let cfg: Config;
  const ADMIN = "admin-token";
  const READER = "reader-token";

  beforeAll(async () => {
    const root = await tmp("arca-test-srv-");
    src = join(root, "src");
    await makeTree(src);
    await Repository.init(new LocalBackend(join(root, "repo")), "srv-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "srv-pass\n");
    cfg = validateConfig(
      {
        dataDir: join(root, "data"),
        tokens: [
          { name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] },
          { name: "reader", sha256: hashToken(READER), scopes: ["read"] },
        ],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "30 4 * * 0", check: "" } },
        sources: { test: { path: src, repo: "main", schedule: "0 3 * * *", exclude: ["node_modules/"], retention: { last: 2 } } },
      },
      root,
    );
    svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
    handler = makeHandler(svc);
  });
  afterAll(async () => {
    await svc.stop();
    await cleanup();
  });

  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const r = await handler(
      new Request(`http://x${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: r.status, body: (r.status === 202 ? null : await r.json()) as any };
  };
  const mcp = async (token: string, method: string, params?: unknown, notify = false) =>
    call("POST", "/mcp", token, { jsonrpc: "2.0", ...(notify ? {} : { id: 1 }), method, params });
  const tool = async (token: string, name: string, args: unknown = {}) => {
    const r = await mcp(token, "tools/call", { name, arguments: args });
    const c = r.body.result;
    return { isError: !!c.isError, data: c.isError ? c.content[0].text : JSON.parse(c.content[0].text) };
  };

  test("authentication and scopes", async () => {
    expect((await call("GET", "/api/health")).status).toBe(200);
    expect((await call("GET", "/api/sources")).status).toBe(401);
    expect((await call("GET", "/api/sources", "wrong")).status).toBe(401);
    expect((await call("GET", "/api/sources", READER)).status).toBe(200);
    expect((await call("POST", "/api/sources/test/backup", READER)).status).toBe(403);
    expect((await call("POST", "/api/sources/nope/backup", ADMIN)).status).toBe(404);
  });

  test("backup via API, history, retention", async () => {
    const r1 = await call("POST", "/api/sources/test/backup?wait=1", ADMIN);
    expect(r1.body.status).toBe("ok");
    expect(r1.body.snapshot).toMatch(/^[0-9a-f]{64}$/);
    await call("POST", "/api/sources/test/backup?wait=1", ADMIN);
    const r3 = await call("POST", "/api/sources/test/backup?wait=1", ADMIN);
    expect(r3.body.summary).toContain("retention removed 1");
    const snaps = await call("GET", "/api/repos/main/snapshots", READER);
    expect(snaps.body.length).toBe(2);
    const runs = await call("GET", "/api/runs?source=test", READER);
    expect(runs.body.runs.length).toBe(3);
    const src = (await call("GET", "/api/sources", READER)).body[0];
    expect(src.last.status).toBe("ok");
    expect(src.next).toBeTruthy();
  });

  test("MCP: initialize, tools/list by scope, notifications", async () => {
    const init = await mcp(READER, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect(init.body.result.serverInfo.name).toBe("arca");
    expect((await mcp(READER, "notifications/initialized", undefined, true)).status).toBe(202);
    const readerTools = (await mcp(READER, "tools/list")).body.result.tools.map((t: any) => t.name);
    expect(readerTools).toContain("snapshots_list");
    expect(readerTools).not.toContain("backup_run");
    expect(readerTools).not.toContain("snapshot_restore");
    const adminTools = (await mcp(ADMIN, "tools/list")).body.result.tools.map((t: any) => t.name);
    expect(adminTools).toContain("snapshot_restore");
    const denied = await tool(READER, "backup_run", { source: "test" });
    expect(denied.isError).toBe(true);
  });

  test("MCP: backup, browse, restore into restoreRoot", async () => {
    await writeFile(join(src, "hello.txt"), "new version\n");
    const b = await tool(ADMIN, "backup_run", { source: "test" });
    expect(b.data.status).toBe("ok");
    const list = await tool(READER, "snapshots_list", { repo: "main", source: "test" });
    expect(list.data.length).toBe(2);
    const ls = await tool(READER, "snapshot_ls", { repo: "main", snapshot: "latest", path: "docs" });
    expect(ls.data.items.map((i: any) => i.name)).toEqual(["copy-of-big.bin", "deep"]);
    expect(ls.data.items[0].content).toBeUndefined();

    const bad = await tool(ADMIN, "snapshot_restore", { repo: "main", snapshot: "latest", target: "../escape" });
    expect(bad.isError).toBe(true);
    const r = await tool(ADMIN, "snapshot_restore", { repo: "main", snapshot: "latest", target: "t1", path: "hello.txt" });
    expect(r.data.status).toBe("ok");
    expect(await readFile(join(cfg.restoreRoot, "t1/hello.txt"), "utf8")).toBe("new version\n");
  });

  test("check via MCP and the scheduler", async () => {
    const c = await tool(ADMIN, "repo_check", { repo: "main", readData: 1 });
    expect(c.data.status).toBe("ok");
    expect(svc.dueAt(new Date("2026-10-29T03:00:00"))).toEqual([{ kind: "backup", name: "test" }]);
    expect(svc.dueAt(new Date("2026-11-01T04:30:00"))).toEqual([{ kind: "prune", name: "main" }]);
    expect(svc.dueAt(new Date("2026-10-29T05:00:00"))).toEqual([]); // check disabled ("")
  });

  test("a failing job lands in the history instead of crashing the server", async () => {
    svc.cfg.sources.broken = { path: "/nonexistent-arca-test", repo: "main" };
    const r = await call("POST", "/api/sources/broken/backup?wait=1", ADMIN);
    expect(r.body.status).toBe("error");
    expect(r.body.summary).toContain("nonexistent");
    delete svc.cfg.sources.broken;
  });
});

describe("service: a damaged snapshot file", () => {
  test("backups go on with a warning; check names the file; forget by id clears it", async () => {
    const root = await tmp("arca-test-srv-bad-");
    const src = join(root, "src");
    await makeTree(src);
    await Repository.init(new LocalBackend(join(root, "repo")), "srv-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "srv-pass\n");
    const cfg = validateConfig(
      {
        dataDir: join(root, "data"),
        tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
        sources: { test: { path: src, repo: "main", retention: { last: 3 } } },
      },
      root,
    );
    const call = async (svc: Service, method: string, path: string, body?: unknown) => {
      const r = await makeHandler(svc)(
        new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
      );
      return (await r.json()) as any;
    };
    const first = new Service(cfg, () => {}, new RunsDb(":memory:"));
    await call(first, "POST", "/api/sources/test/backup?wait=1");
    const bad = (await call(first, "POST", "/api/sources/test/backup?wait=1")).snapshot as string;
    await first.stop();
    const file = join(root, "repo", "snapshots", bad);
    await writeFile(file, new Uint8Array((await readFile(file)).length)); // the contents lost, the size kept

    const svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
    try {
      const r = await call(svc, "POST", "/api/sources/test/backup?wait=1");
      expect(r.status).toBe("warning");
      expect(r.summary).toContain(`1 damaged snapshot in the repository (${bad.slice(0, 12)})`);
      const c = await call(svc, "POST", "/api/repos/main/check?wait=1");
      expect(c.status).toBe("error");
      expect(c.summary).toContain(`snapshots/${bad}`);
      expect(c.summary).toContain("all zeros");
      // The snapshot list learns about it, with the file's size; prune waits for a clean check.
      const marks = (await call(svc, "GET", "/api/integrity")).main;
      expect(marks.unreadable).toEqual([{ id: bad, reason: expect.stringContaining("all zeros"), size: expect.any(Number), wrongKey: false }]);
      expect(marks.prunePaused).toBe(true);
      const pr = await call(svc, "POST", "/api/repos/main/prune?wait=1");
      expect(pr.status).toBe("error");
      expect(pr.summary).toContain("Prune is paused until a clean check");
      let v = (await call(svc, "GET", "/api/overview")).repos[0].integrity;
      expect(v.steps.map((x: any) => x.id)).toEqual(["forget", "check"]);
      expect(v.problems[0]).toMatchObject({ kind: "snapshot-unreadable", snapshot: bad, resolved: null });

      expect((await call(svc, "POST", "/api/repos/main/forget", { ids: [bad.slice(0, 8)] })).removed).toEqual([bad]);
      v = (await call(svc, "GET", "/api/overview")).repos[0].integrity;
      expect(v.steps[0].done).toMatchObject({ by: "api:admin" });
      expect(v.problems[0].resolved).toMatchObject({ how: "forgotten", by: "api:admin" });
      expect((await call(svc, "GET", "/api/integrity")).main.unreadable).toEqual([]);
      expect((await call(svc, "POST", "/api/sources/test/backup?wait=1")).status).toBe("ok");
      expect((await call(svc, "POST", "/api/repos/main/check?wait=1")).status).toBe("ok");
      expect((await call(svc, "POST", "/api/repos/main/prune?wait=1")).status).toBe("ok");
    } finally {
      await svc.stop();
    }
  });

  test("a missing pack: check lists what it takes, repair-index, a backup heals it, then prune runs again", async () => {
    const root = await tmp("arca-test-srv-pack-");
    const src = join(root, "src");
    await makeTree(src);
    await Repository.init(new LocalBackend(join(root, "repo")), "srv-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "srv-pass\n");
    const cfg = validateConfig(
      {
        dataDir: join(root, "data"),
        tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
        sources: { test: { path: src, repo: "main" } },
      },
      root,
    );
    const svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await makeHandler(svc)(
        new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
      );
      return (await r.json()) as any;
    };
    try {
      const snap = (await call("POST", "/api/sources/test/backup?wait=1")).snapshot as string;
      const repo = await svc.repo("main");
      await repo.loadIndex();
      const pack = [...repo.entries()].find(([, e]) => e.type === "data")![1].pack;
      await rm(join(root, "repo", "data", pack.slice(0, 2), pack));

      const c = await call("POST", "/api/repos/main/check?wait=1");
      expect(c.status).toBe("error");
      expect(c.details.problems[0]).toMatchObject({ kind: "pack-missing", pack, affected: [expect.objectContaining({ snapshot: snap, source: "test" })] });
      let v = (await call("GET", "/api/overview")).repos[0].integrity;
      expect(v.steps.map((x: any) => [x.id, x.sources ?? null, !!x.done])).toEqual([["repair", null, false], ["backup", ["test"], false], ["check", null, false]]);
      expect((await call("GET", "/api/integrity")).main.damaged[snap].files).toBeGreaterThan(0);
      const big = async () => (await call("GET", `/api/repos/main/snapshots/${snap}/browse`)).items.find((x: any) => x.name === "big.bin");
      expect((await big()).damaged).toBe(true);

      const dry = await call("POST", "/api/repos/main/repair-index?wait=1", { dryRun: true });
      expect(dry.summary).toStartWith("Would drop");
      v = (await call("GET", "/api/overview")).repos[0].integrity;
      expect(v.steps[0].done).toBeNull(); // a dry run is not the step
      const rep = await call("POST", "/api/repos/main/repair-index?wait=1");
      expect(rep).toMatchObject({ kind: "repair", status: "ok" });
      expect(rep.summary).toContain("1 missing pack");
      v = (await call("GET", "/api/overview")).repos[0].integrity;
      expect(v.steps[0].done).toMatchObject({ by: "api:admin" });
      expect(v.steps[1].done).toBeNull();

      const again = await call("POST", "/api/sources/test/backup?wait=1");
      expect(again.status).toBe("ok");
      // Compare in Snapshots: browse one snapshot against any other, not only its parent.
      const cmp = await call("GET", `/api/repos/main/snapshots/${again.snapshot}/browse?against=${snap.slice(0, 8)}`);
      expect(cmp.comparedWith).toMatchObject({ id: snap, source: "test" });
      expect(cmp.removed).toEqual([]);
      v = (await call("GET", "/api/overview")).repos[0].integrity;
      expect(v.steps[1].done).toBeTruthy();
      expect(v.problems[0].resolved).toMatchObject({ how: "backed-up" });
      expect((await call("GET", "/api/integrity")).main.damaged).toEqual({});
      expect((await big()).damaged).toBeUndefined(); // the backup uploaded the same blobs again
      expect((await call("POST", "/api/repos/main/check?wait=1", { readData: 1 })).status).toBe("ok");
      expect((await call("POST", "/api/repos/main/prune?wait=1")).status).toBe("ok");
    } finally {
      await svc.stop();
    }
  });

  test("compare two snapshots: new, changed, unchanged and removed, also in a nested folder", async () => {
    const root = await tmp("arca-test-srv-cmp-");
    const src = join(root, "src");
    await makeTree(src);
    await Repository.init(new LocalBackend(join(root, "repo")), "srv-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "srv-pass\n");
    const cfg = validateConfig(
      {
        dataDir: join(root, "data"),
        tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
        sources: { test: { path: src, repo: "main" } },
      },
      root,
    );
    const svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
    const call = async (path: string, method = "GET") =>
      (await (await makeHandler(svc)(new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm" } }))).json()) as any;
    try {
      const first = (await call("/api/sources/test/backup?wait=1", "POST")).snapshot as string;
      await writeFile(join(src, "hello.txt"), "Hello again!\n");
      await writeFile(join(src, "docs/deep/added.md"), "new\n");
      await rm(join(src, "app.log"));
      await rm(join(src, "docs/deep/er"), { recursive: true });
      const second = (await call("/api/sources/test/backup?wait=1", "POST")).snapshot as string;
      const marks = (l: any) => Object.fromEntries(l.items.map((i: any) => [i.name, i.change ?? "same"]));
      const top = await call(`/api/repos/main/snapshots/${second}/browse?against=${first}`);
      expect(top.comparedWith).toMatchObject({ id: first, source: "test", root: src });
      expect(marks(top)).toMatchObject({ "hello.txt": "changed", "big.bin": "same", docs: "changed", "node_modules": "same" });
      expect(top.items.find((i: any) => i.name === "docs").added).toBe(4);
      expect(top.removed.map((r: any) => r.name)).toEqual(["app.log"]);
      const deep = await call(`/api/repos/main/snapshots/${second}/browse?against=${first}&path=docs/deep`);
      expect(marks(deep)).toEqual({ "added.md": "new" });
      expect(deep.removed).toMatchObject([{ name: "er", type: "dir" }]);
      // The other way round, the removed file is new.
      const back = await call(`/api/repos/main/snapshots/${first}/browse?against=${second}`);
      expect(marks(back)["app.log"]).toBe("new");
      expect(back.removed).toEqual([]);
    } finally {
      await svc.stop();
    }
  });
});
