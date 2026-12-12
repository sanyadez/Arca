/** Admin API: config changes written to the file and applied live, tokens, previews, recovery state. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { cleanup, makeTree, tmp } from "./helpers";

const ADMIN = "admin-secret";
let dir: string;
let cfgPath: string;
let svc: Service;
let handler: (r: Request) => Promise<Response>;

beforeAll(async () => {
  dir = await tmp("arca-test-admin-");
  await makeTree(join(dir, "src"));
  cfgPath = join(dir, "config.json");
  await writeFile(cfgPath, JSON.stringify({ dataDir: "data", tokens: [{ name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] }], repos: {}, sources: {} }));
  svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
  handler = makeHandler(svc);
});
afterAll(async () => {
  await svc.stop();
  await cleanup();
});

const j = (r: Response): Promise<any> => r.json();
const call = (method: string, path: string, body?: unknown, token = ADMIN) =>
  handler(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
const onDisk = async () => JSON.parse(await readFile(cfgPath, "utf8"));

describe("clients", () => {
  test("add, refuse to remove while a source uses it, remove", async () => {
    expect((await call("POST", "/api/clients", { name: "Bad Name" })).status).toBe(400);
    const c = await j(await call("POST", "/api/clients", { name: "laptop" }));
    expect(c.token).toStartWith("arca_");
    expect((await onDisk()).tokens.find((t: any) => t.name === "laptop").scopes).toEqual(["client"]);
    expect(JSON.stringify(await onDisk())).not.toContain(c.token);
    expect((await call("POST", "/api/clients", { name: "laptop" })).status).toBe(409);

    // The token works at once, without a restart.
    expect((await handler(new Request("http://x/api/client/hello", { headers: { authorization: `Bearer ${c.token}`, "x-arca-host": "lap1" } }))).status).toBe(200);
    expect((await j(await call("GET", "/api/clients")))[0]).toMatchObject({ name: "laptop", online: true, host: "lap1", sources: [] });

    await svc.configStore!.update((raw) => {
      raw.repos.tmp = { url: join(dir, "client-repo") };
      raw.sources.lap = { path: "client://laptop/home/me", repo: "tmp" };
    });
    svc.applyConfig(await loadConfig(cfgPath));
    const used = await call("DELETE", "/api/clients/laptop");
    expect(used.status).toBe(409);
    expect((await j(used)).error).toContain("lap");
    await svc.configStore!.update((raw) => {
      delete raw.sources.lap;
      delete raw.repos.tmp;
    });
    svc.applyConfig(await loadConfig(cfgPath));

    expect((await call("DELETE", "/api/clients/laptop")).status).toBe(200);
    expect(await j(await call("GET", "/api/clients"))).toEqual([]);
    expect((await handler(new Request("http://x/api/client/hello", { headers: { authorization: `Bearer ${c.token}` } }))).status).toBe(401);
    expect((await call("DELETE", "/api/clients/admin")).status).toBe(404); // not a client: stays
    expect(svc.clients.state("laptop").lastSeen).toBeNull();
  });
});

describe("repositories and sources", () => {
  test("test storage, create a repository, add, edit and remove a source", async () => {
    const url = join(dir, "repo");
    expect(await j(await call("POST", "/api/repos/test", { url }))).toMatchObject({ reachable: true, isRepo: false, empty: true });
    expect((await call("POST", "/api/repos", { name: "main", url, password: "short", create: true })).status).toBe(400);
    const r = await call("POST", "/api/repos", { name: "main", url, password: "correct horse battery", create: true });
    expect(r.status).toBe(200);
    const disk = await onDisk();
    expect(disk.repos.main.url).toBe(url);
    expect(JSON.stringify(disk)).not.toContain("correct horse");
    expect(await readFile(disk.repos.main.passwordFile, "utf8")).toBe("correct horse battery\n");
    expect((await stat(cfgPath)).mode & 0o777).toBe(0o600);
    expect(await j(await call("POST", "/api/repos/test", { url }))).toMatchObject({ isRepo: true });
    expect((await call("POST", "/api/repos", { name: "again", url, password: "correct horse battery", create: true })).status).toBe(409);

    const bad = await call("POST", "/api/sources", { name: "docs", path: join(dir, "src"), repo: "nope" });
    expect(bad.status).toBe(400);
    expect((await j(bad)).error).toContain("unknown repository");
    const ok = await call("POST", "/api/sources", { name: "docs", path: join(dir, "src"), repo: "main", schedule: "30 2 * * *", exclude: ["*.log"], retention: { daily: 7, last: 0 } });
    expect(ok.status).toBe(200);
    expect((await onDisk()).sources.docs).toEqual({ path: join(dir, "src"), repo: "main", schedule: "30 2 * * *", exclude: ["*.log"], skipCaches: true, retention: { daily: 7 } });
    // applied live: the new source backs up without a restart
    const b = await j(await call("POST", "/api/sources/docs/backup?wait=1"));
    expect(b.status).toBe("ok");
    expect((await call("PUT", "/api/sources/docs", { path: join(dir, "src"), repo: "main", schedule: "bad cron" })).status).toBe(400);
    // an hour out of range (a wrong time typed in the web UI) is refused too, on create and on update
    for (const [method, path] of [["PUT", "/api/sources/docs"], ["POST", "/api/sources"]] as const) {
      const r = await call(method, path, { name: "docs-2", path: join(dir, "src"), repo: "main", schedule: "0 25 * * *" });
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error).toContain('Invalid value "25"');
    }
    expect((await onDisk()).sources.docs.schedule).toBe("30 2 * * *"); // an invalid change is never written
    // the preview says why, in parts the web UI translates
    const { cronPreview } = await import("../src/server/admin");
    expect(cronPreview("61 99 * *")).toMatchObject({ valid: false, reason: "fields", value: "61 99 * *" });
    expect(cronPreview("61 4 * * *")).toMatchObject({ valid: false, reason: "value", field: "minute", value: "61", min: 0, max: 59 });
    expect(cronPreview("0 5-3 * * *")).toMatchObject({ valid: false, reason: "range", field: "hour", value: "5-3" });
    expect((await call("DELETE", "/api/repos/main")).status).toBe(409); // still used
    const prev = await j(await call("POST", "/api/repos/main/prune-preview"));
    expect(prev).toMatchObject({ dryRun: true });
    expect((await call("DELETE", "/api/sources/docs")).status).toBe(200);
    expect(svc.cfg.sources.docs).toBeUndefined();
  }, 60_000);

  test("add exclude appends one pattern and keeps the rest of the source", async () => {
    await call("POST", "/api/sources", { name: "ex", path: join(dir, "src"), repo: "main", exclude: ["*.log"] });
    const r = await j(await call("POST", "/api/sources/ex/exclude", { pattern: "/docs/deep" }));
    expect(r.exclude).toEqual(["*.log", "/docs/deep"]);
    expect((await onDisk()).sources.ex.exclude).toEqual(["*.log", "/docs/deep"]);
    await call("DELETE", "/api/sources/ex");
  });

  test("connect an existing repository checks the password", async () => {
    const url = join(dir, "repo");
    expect((await call("POST", "/api/repos", { name: "other", url, password: "wrong password!", create: false })).status).toBe(400);
  });

  test("source preview lists folders with sizes", async () => {
    const p = await j(await call("POST", "/api/sources/preview", { path: join(dir, "src") }));
    expect(p.ok).toBe(true);
    expect(p.dirs.find((d: any) => d.path === "docs").size).toBeGreaterThan(0);
    const missing = await j(await call("POST", "/api/sources/preview", { path: join(dir, "nope") }));
    expect(missing.ok).toBe(false);
  });
});

describe("tokens", () => {
  test("create, use, revoke; the last admin token stays", async () => {
    const t = await j(await call("POST", "/api/tokens", { name: "agent", scopes: ["read", "backup"], expiresDays: 30 }));
    expect(t.token).toMatch(/^arca_/);
    expect((await call("GET", "/api/overview", undefined, t.token)).status).toBe(200);
    const list = await j(await call("GET", "/api/tokens"));
    const agent = list.find((x: any) => x.name === "agent");
    expect(agent.usedBy).toEqual(["API"]);
    expect(agent.expires).toBeTruthy();
    expect((await call("GET", "/api/tokens", undefined, t.token)).status).toBe(403);
    expect((await call("DELETE", "/api/tokens/admin")).status).toBe(409);
    expect((await call("DELETE", "/api/tokens/agent")).status).toBe(200);
    expect((await call("GET", "/api/overview", undefined, t.token)).status).toBe(401);
  });

  test("an expired token is refused", async () => {
    const t = await j(await call("POST", "/api/tokens", { name: "short", scopes: ["read"] }));
    svc.cfg.tokens.find((x) => x.name === "short")!.expires = new Date(Date.now() - 1000).toISOString();
    expect((await call("GET", "/api/overview", undefined, t.token)).status).toBe(401);
  });
});

describe("previews and recovery", () => {
  test("cron and retention previews", async () => {
    const c = await j(await call("GET", "/api/cron?expr=" + encodeURIComponent("0 3 * * *")));
    expect(c.valid).toBe(true);
    expect(c.next).toHaveLength(5);
    expect((await j(await call("GET", "/api/cron?expr=nope"))).valid).toBe(false);
    const r = await j(await call("POST", "/api/retention/preview", { schedule: "0 3 * * *", retention: { daily: 7, weekly: 4, monthly: 12 } }));
    expect(r.runs).toBeGreaterThan(360);
    // 7 daily + weekly beyond them + monthly beyond those, counted once each
    expect(r.kept).toBeGreaterThan(18);
    expect(r.kept).toBeLessThan(24);
    // the timeline: every kept snapshot with its age and rules, youngest first
    expect(r.points).toHaveLength(r.kept);
    expect(r.points[0].age).toBeLessThan(2);
    expect(r.points[0].reasons).toContain("daily");
    expect(r.points.at(-1).reasons).toEqual(["monthly"]);
  });

  test("recovery state is remembered", async () => {
    await call("PUT", "/api/recovery", { saved: { main: true }, tested: true });
    const info = await j(await call("GET", "/api/recovery"));
    expect(info.state.saved.main).toBe(true);
    expect(info.state.testedAt).toBeTruthy();
  });
});

describe("server settings", () => {
  test("name, time zone and session length apply at once; listen after a restart", async () => {
    const tz = process.env.TZ;
    try {
      const before = await j(await call("GET", "/api/settings"));
      expect(before).toMatchObject({ name: null, sessionDays: 30 });
      expect((await call("PUT", "/api/settings", { timeZone: "Mars/Olympus" })).status).toBe(400);
      expect((await call("PUT", "/api/settings", { sessionDays: 0 })).status).toBe(400);
      expect((await call("PUT", "/api/settings", { listen: { host: "0.0.0.0", port: 70000 } })).status).toBe(400);
      // an address this machine does not have, or a typo, is refused before it is written
      for (const host of ["0.0.0.0x", "203.0.113.7"]) {
        const r = await call("PUT", "/api/settings", { listen: { host, port: 7350 } });
        expect([host, r.status]).toEqual([host, 400]);
        expect((await j(r)).error).toContain("Listen address");
      }
      expect((await onDisk()).listen?.host).not.toBe("203.0.113.7");
      expect(await j(await call("POST", "/api/settings/listen-check", { host: "127.0.0.1", port: before.listenActive.port }))).toMatchObject({ ok: true, loopback: true });
      const s = await j(await call("PUT", "/api/settings", { name: " vault ", timeZone: "America/New_York", sessionDays: 7, listen: { host: "0.0.0.0", port: 8417 } }));
      expect(s).toMatchObject({ name: "vault", timeZone: "America/New_York", timeZoneNow: "America/New_York", sessionDays: 7, listen: { host: "0.0.0.0", port: 8417 } });
      expect(s.listenActive).toEqual(before.listenActive);
      expect(await onDisk()).toMatchObject({ name: "vault", timeZone: "America/New_York", sessionDays: 7 });
      expect((await j(await handler(new Request("http://x/api/health")))).host).toBe("vault");

      // A hand edit, then Reload from disk; a broken file is refused and changes nothing.
      const raw = await onDisk();
      await writeFile(cfgPath, JSON.stringify({ ...raw, name: "edited" }));
      expect((await j(await call("POST", "/api/config/reload"))).name).toBe("edited");
      // a listen address from the file that would not work: applied, with a warning
      await writeFile(cfgPath, JSON.stringify({ ...raw, name: "edited", listen: { host: "203.0.113.7", port: 7350 } }));
      expect((await j(await call("POST", "/api/config/reload"))).listenWarning).toContain("not an address of this machine");
      await writeFile(cfgPath, JSON.stringify({ ...raw, timeZone: "Nowhere/Here" }));
      expect((await call("POST", "/api/config/reload")).status).toBe(400);
      expect(svc.serverName).toBe("edited");

      const file = await call("GET", "/api/config/file");
      expect(file.headers.get("content-disposition")).toContain("config.json");
      expect(JSON.parse(await file.text()).timeZone).toBe("Nowhere/Here");

      await writeFile(cfgPath, JSON.stringify(raw));
      const back = await j(await call("PUT", "/api/settings", { name: "", timeZone: null, sessionDays: 30, listen: before.listen }));
      expect(back.name).toBeNull();
      expect((await onDisk()).name).toBeUndefined();
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});
