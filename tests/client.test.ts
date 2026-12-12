// Clients (`arca client`): jobs over long poll, backup through the storage proxy, the proxy's append-only rules.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateConfig } from "../src/server/config";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { ClientAgent } from "../src/client/agent";
import { parseClientUrl } from "../src/sources";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

describe("client sources", () => {
  test("client:// addresses", () => {
    expect(parseClientUrl("client://laptop/home/me/")).toEqual({ client: "laptop", path: "/home/me" });
    expect(parseClientUrl("client://pc/")).toEqual({ client: "pc", path: "/" });
    expect(() => parseClientUrl("client://laptop")).toThrow();
    expect(() => parseClientUrl("client://Bad/x")).toThrow();
    expect(() => parseClientUrl("client://pc/a/../etc")).toThrow();
    const base = { repos: { r: { url: "/x" } } };
    expect(() => validateConfig({ ...base, sources: { s: { path: "client://pc/srv", repo: "r" } } }, "/")).not.toThrow();
    expect(() => validateConfig({ ...base, tokens: [{ name: "pc", sha256: "a".repeat(64), scopes: ["client", "read"] }] }, "/")).toThrow("cannot be combined");
  });
});

describe("client end to end", () => {
  let svc: Service;
  let server: ReturnType<typeof Bun.serve>;
  let base: string;
  let src: string;
  let root: string;
  let agent: ClientAgent;
  let agentDone: Promise<void>;
  const ADMIN = "admin-token";
  const LAPTOP = "laptop-token";
  const ROGUE = "rogue-token";

  beforeAll(async () => {
    root = await tmp("arca-test-client-");
    src = join(root, "laptop-files");
    await makeTree(src);
    await Repository.init(new LocalBackend(join(root, "repo")), "client-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "client-pass\n");
    const cfg = validateConfig(
      {
        dataDir: join(root, "data"),
        tokens: [
          { name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] },
          { name: "laptop", sha256: hashToken(LAPTOP), scopes: ["client"] },
          { name: "rogue", sha256: hashToken(ROGUE), scopes: ["client"] },
        ],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
        sources: {
          lap: { path: `client://laptop${src}`, repo: "main", exclude: ["node_modules/"], retention: { last: 1 } },
          rog: { path: "client://rogue/srv", repo: "main" },
          ghost: { path: "client://nobody/srv", repo: "main" },
        },
      },
      root,
    );
    svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: makeHandler(svc) });
    base = `http://127.0.0.1:${server.port}`;
    agent = new ClientAgent({ server: base, token: LAPTOP }, () => {});
  });
  afterAll(async () => {
    await agent.stop();
    await agentDone;
    server.stop(true);
    await svc.stop();
    await cleanup();
  });

  const call = async (method: string, path: string, token: string, body?: string | Uint8Array, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, body, headers: { authorization: `Bearer ${token}`, ...headers } });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.status, body: json, raw: text };
  };

  test("an offline or unknown client fails the run at once", async () => {
    const off = await svc.runBackup("lap", "test").done;
    expect(off.status).toBe("error");
    expect(off.summary).toContain("offline");
    const ghost = await svc.runBackup("ghost", "test").done;
    expect(ghost.summary).toContain('Unknown client "nobody"');
  });

  test("client tokens reach only the client API, and only client tokens reach it", async () => {
    expect((await call("GET", "/api/sources", LAPTOP)).status).toBe(403);
    expect((await call("GET", "/api/client/hello", ADMIN)).status).toBe(403);
    const signIn = await fetch(`${base}/api/session`, { method: "POST", body: JSON.stringify({ token: LAPTOP }) });
    expect(signIn.status).toBe(401);
    const h = await call("GET", "/api/client/hello", LAPTOP);
    expect(h.status).toBe(200);
    expect(h.body.client).toBe("laptop");
    expect(h.body.sources).toEqual([{ name: "lap", path: src, repo: "main", schedule: null }]);
  });

  test("backup on the client, retention on the server", async () => {
    agentDone = agent.run({ wait: 1 });
    await Bun.sleep(100);
    const first = await svc.runBackup("lap", "test").done;
    expect(first.status).toBe("ok");
    expect(first.snapshot).toBeTruthy();
    expect(first.details.log.map((l: any) => l.text).join("\n")).toContain("Client laptop started the backup");

    // The server reads what the client wrote.
    const snaps = await svc.snapshots("main");
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.snapshot.source).toBe("lap");
    const out = join(root, "restored");
    const repo = await svc.repo("main");
    await restore(repo, snaps[0]!.snapshot.tree, out);
    expect(await readFile(join(out, "big.bin"))).toEqual(await readFile(join(src, "big.bin")));
    expect(await Bun.file(join(out, "node_modules/pkg/index.js")).exists()).toBe(false);

    // Caches: the client skips them itself. One older than the option would skip nothing, and the run says so.
    await mkdir(join(src, "cache"));
    await writeFile(join(src, "cache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    await writeFile(join(src, "cache/junk"), "x");
    svc.cfg.sources.lap!.skipCaches = true;
    const skipped = await svc.runBackup("lap", "test").done;
    expect(skipped.details.stats.files).toBe(first.details.stats.files + 1);
    expect(skipped.summary).not.toContain("update the client");
    const clients = svc.clients as any;
    const real = clients.backup;
    clients.backup = async (...a: unknown[]) => ({ ...(await real.apply(clients, a)), options: undefined });
    expect((await svc.runBackup("lap", "test").done).summary).toContain("update the client");
    clients.backup = real;
    delete svc.cfg.sources.lap!.skipCaches;
    await rm(join(src, "cache"), { recursive: true });

    // A second run reuses everything; retention (last: 1) runs on the server and leaves one snapshot.
    await writeFile(join(src, "new.txt"), "new file\n");
    const second = await svc.runBackup("lap", "test").done;
    expect(second.status).toBe("ok");
    expect(second.summary).toContain("1 file changed");
    expect(second.summary).toContain("retention removed 1");
    expect(await svc.snapshots("main")).toHaveLength(1);
    expect(svc.clients.state("laptop")).toMatchObject({ online: true, running: null });
  });

  test("the wizard reads a folder on the machine through the client", async () => {
    const ok = (await (await call("POST", "/api/sources/preview", ADMIN, JSON.stringify({ path: `client://laptop${src}` }))).body) as any;
    expect(ok).toMatchObject({ ok: true });
    expect(ok.files).toBeGreaterThan(0);
    expect(ok.dirs.map((d: any) => d.path)).toContain("node_modules");

    const missing = (await call("POST", "/api/sources/preview", ADMIN, JSON.stringify({ path: "client://laptop/no/such/folder" }))).body;
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("Not a directory");

    const off = (await call("POST", "/api/sources/preview", ADMIN, JSON.stringify({ path: "client://nobody/srv" }))).body;
    expect(off).toEqual({ ok: false, error: 'Unknown client "nobody"' });
    const bad = (await call("POST", "/api/sources/preview", ADMIN, JSON.stringify({ path: "client://laptop/a/../b" }))).body;
    expect(bad.ok).toBe(false);
  });

  test("a client that ignores requests (an older version) gets a clear error", async () => {
    await call("GET", "/api/client/hello", ROGUE); // online, but nothing is polling
    svc.clients.requestPickupMs = 50;
    const r = (await call("POST", "/api/sources/preview", ADMIN, JSON.stringify({ path: "client://rogue/srv" }))).body;
    svc.clients.requestPickupMs = 10_000;
    expect(r.ok).toBe(false);
    expect(r.error).toContain("did not answer");
    // A request can only be answered by its own client, and only once.
    expect((await call("POST", "/api/client/requests/999", ROGUE, "{}")).status).toBe(404);
    const poll = await call("GET", "/api/client/poll?wait=0", ROGUE);
    expect(poll.body).toEqual({ job: null, request: null });
  });

  test("commands on a client: only what client.json allows", async () => {
    const dumpbox = { path: "client://laptop/", repo: "main", command: { preset: "custom" as const, command: "seq 1 3000" }, hooks: { after: { command: "echo after-ok" } } };
    svc.applyConfig({ ...svc.cfg, sources: { ...svc.cfg.sources, dumpbox } });
    try {
      const denied = await svc.runBackup("dumpbox", "test").done;
      expect(denied.status).toBe("error");
      expect(denied.summary).toContain("allowCommands");
      const check = (await call("POST", "/api/commands/check", ADMIN, JSON.stringify({ path: "client://laptop/", run: ["seq 1 3000"] }))).body;
      expect(check).toMatchObject({ ok: true, results: [{ what: "seq 1 3000", allowed: false }] });

      agent.cfg.allowCommands = ["seq 1 3000", "echo after-ok"];
      const t = (await call("POST", "/api/commands/test", ADMIN, JSON.stringify({ path: "client://laptop/", command: { preset: "custom", command: "seq 1 3000" } }))).body;
      expect(t.result).toMatchObject({ exitCode: 0, error: null, lines: 3000 });
      const ok = await svc.runBackup("dumpbox", "test").done;
      expect(ok.status).toBe("ok");
      expect(ok.details.stages.map((x: any) => `${x.stage}:${x.status}`)).toEqual(["backup:ok", "after:ok"]);
      const snap = (await svc.snapshots("main")).find((x) => x.id === ok.snapshot)!;
      const out = join(root, "restored-dump");
      await restore(await svc.repo("main"), snap.snapshot.tree, out);
      expect((await readFile(join(out, "dumpbox.out"), "utf8")).split("\n").length).toBe(3001);

      // A dump pattern is checked the same way: a database the list does not name is refused.
      agent.cfg.allowDumps = ["postgres:gitea-db"];
      const dump = (await call("POST", "/api/commands/check", ADMIN, JSON.stringify({ path: "client://laptop/", dump: { preset: "postgres", container: "other", db: "x", user: "y" } }))).body;
      expect(dump.results[0]).toMatchObject({ what: "postgres:other", allowed: false });
    } finally {
      const { dumpbox: _, ...rest } = svc.cfg.sources;
      svc.applyConfig({ ...svc.cfg, sources: rest });
      agent.cfg.allowCommands = undefined;
      agent.cfg.allowDumps = undefined;
    }
  }, 30_000);

  /** The wizard's streamed test: progress lines, then done / error / cancelled. `stopAt` cancels once it holds. */
  async function streamTest(body: unknown, stopAt?: (p: { bytes: number; seconds: number }) => boolean) {
    const ctl = new AbortController();
    const r = await fetch(`${base}/api/commands/test?stream=1`, { method: "POST", signal: ctl.signal, body: JSON.stringify(body), headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
    expect(r.headers.get("content-type")).toContain("ndjson");
    const lines: any[] = [];
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          lines.push(line);
          if (stopAt && line.progress && stopAt(line.progress)) {
            ctl.abort();
            return lines;
          }
        }
      }
    } catch (e: any) {
      if (e.name !== "AbortError") throw e;
    }
    return lines;
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a command test streams its progress, and Cancel stops the process on the client and on the server", async () => {
    const loop = (f: string) => `sh -c 'echo $$ > ${f}; while :; do echo some-output-line; sleep 0.1; done'`;
    for (const [where, pidFile] of [["client://laptop/", join(root, "client-test.pid")], ["command://local", join(root, "local-test.pid")]] as const) {
      const command = loop(pidFile);
      agent.cfg.allowCommands = [command];
      try {
        const lines = await streamTest({ path: where, command: { preset: "custom", command } }, (p) => p.bytes > 0 && p.seconds >= 1.5);
        const last = lines.at(-1).progress;
        expect(last.bytes).toBeGreaterThan(0);
        expect(last.seconds).toBeGreaterThanOrEqual(1.5);
        const pid = Number((await readFile(pidFile, "utf8")).trim());
        // The client hears it at its next progress report (every second).
        const until = Date.now() + 5000;
        while (alive(pid) && Date.now() < until) await Bun.sleep(100);
        expect(alive(pid)).toBe(false);
      } finally {
        agent.cfg.allowCommands = undefined;
      }
    }
    // Run to the end: the last line is the result.
    agent.cfg.allowCommands = ["seq 1 3000"];
    try {
      const lines = await streamTest({ path: "client://laptop/", command: { preset: "custom", command: "seq 1 3000" } });
      expect(lines[0].progress).toBeDefined();
      expect(lines.at(-1).done.result).toMatchObject({ exitCode: 0, error: null, lines: 3000 });
    } finally {
      agent.cfg.allowCommands = undefined;
    }
  }, 30_000);

  test("a database password on a client stays in its own file: in the environment of the dump only", async () => {
    // A stand-in pg_dump that says where it got the password from.
    const bin = join(root, "fake-bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "pg_dump"), `#!/bin/sh
echo "-- PostgreSQL database dump"
echo "-- args: $*"
[ "$PGPASSWORD" = "s3cret-Pa55-word" ] && echo "-- password: right" || echo "-- password: wrong"
i=0; while [ $i -lt 60 ]; do echo "INSERT INTO t VALUES ($i, 'padding padding padding');"; i=$((i+1)); done
echo "-- PostgreSQL database dump complete"
`);
    await chmod(join(bin, "pg_dump"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    const secret = "s3cret-Pa55-word";
    const pwFile = join(root, "client-db.pass");
    await writeFile(pwFile, `${secret}\n`, { mode: 0o644 });
    const command = { preset: "postgres" as const, container: "@host", db: "app", user: "app" };
    agent.cfg.allowDumps = ["postgres:@host"];
    agent.cfg.dumpPasswords = { "postgres:@host": pwFile };
    const pgbox = { path: "client://laptop/", repo: "main", command };
    svc.applyConfig({ ...svc.cfg, sources: { ...svc.cfg.sources, pgbox } });
    try {
      // Readable by others: refused, and the error names the file, not the password.
      await chmod(pwFile, 0o644);
      const loose = await streamTest({ path: "client://laptop/", command });
      expect(loose.at(-1).error).toContain("chmod 600");
      await chmod(pwFile, 0o600);

      const check = (await call("POST", "/api/commands/check", ADMIN, JSON.stringify({ path: "client://laptop/", dump: command }))).body;
      expect(check.results[0]).toMatchObject({ allowed: true, password: true });
      const lines = await streamTest({ path: "client://laptop/", command });
      const done = lines.at(-1).done;
      expect(done.result).toMatchObject({ exitCode: 0, error: null });
      expect(done.result.head).toContain("-- password: right"); // the dump got it…
      expect(done.result.head).toContain("-- args: -U app -d app --no-owner"); // …and argv has none
      const run = await svc.runBackup("pgbox", "test").done;
      expect(run.status).toBe("ok");
      // The server never had it: not in the API answers, the run, its log.
      const everything = JSON.stringify([loose, lines, check, run, (await call("GET", `/api/runs/${run.id}`, ADMIN)).body]);
      expect(everything).not.toContain(secret);
      // A server request with a password for a client is refused.
      const refused = await call("POST", "/api/commands/test", ADMIN, JSON.stringify({ path: "client://laptop/", command, password: "x" }));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain("dumpPasswords");
    } finally {
      process.env.PATH = oldPath;
      const { pgbox: _, ...rest } = svc.cfg.sources;
      svc.applyConfig({ ...svc.cfg, sources: rest });
      agent.cfg.allowDumps = undefined;
      agent.cfg.dumpPasswords = undefined;
    }
  }, 30_000);

  test("the list of clients: state and sources, for read tokens too", async () => {
    const all = (await call("GET", "/api/clients", ADMIN)).body;
    expect(all.map((c: any) => c.name)).toEqual(["laptop", "rogue"]);
    expect(all[0]).toMatchObject({ name: "laptop", online: true, known: true, sources: ["lap"] });
    expect(JSON.stringify(all)).not.toContain("sha256");
    expect((await call("GET", "/api/clients", LAPTOP)).status).toBe(403); // a client token does not see the others
    const detail = (await call("GET", "/api/sources/ghost", ADMIN)).body;
    expect(detail.client).toMatchObject({ name: "nobody", known: false, online: false });
  });

  test("the storage proxy only appends, and only during a job", async () => {
    const st = "/api/client/storage/main";
    expect((await call("GET", `${st}/list?dir=index`, ROGUE)).status).toBe(403); // no job yet

    await call("GET", "/api/client/hello", ROGUE); // online
    const run = svc.runBackup("rog", "test");
    const poll = await call("GET", "/api/client/poll?wait=5", ROGUE);
    const job = poll.body.job;
    expect(job).toMatchObject({ runId: run.runId, source: "rog", path: "/srv", repo: "main" });

    expect((await call("GET", `${st}/list?dir=keys`, ROGUE)).body.files.length).toBe(1);
    expect((await call("GET", `${st}/list?dir=`, ROGUE)).status).toBe(403);
    expect((await call("GET", `${st}/f/config`, ROGUE)).status).toBe(200);
    expect((await call("PUT", `${st}/f/config`, ROGUE, "x")).status).toBe(403);
    expect((await call("PUT", `${st}/f/keys/${"a".repeat(64)}`, ROGUE, "x")).status).toBe(403);

    const snap = (await call("GET", `${st}/list?dir=snapshots`, ROGUE)).body.files[0].name as string;
    const data = (await fetch(`${base}${st}/f/${snap}`, { headers: { authorization: `Bearer ${ROGUE}` } }).then((r) => r.arrayBuffer())) as ArrayBuffer;
    expect((await call("PUT", `${st}/f/${snap}`, ROGUE, new Uint8Array(data))).status).toBe(200); // same contents: a no-op
    expect((await call("PUT", `${st}/f/${snap}`, ROGUE, "forged")).status).toBe(400);
    expect((await call("DELETE", `${st}/f/${snap}`, ROGUE)).status).toBe(403);
    const pack = (await call("GET", `${st}/list?dir=data`, ROGUE)).body.files[0].name as string;
    expect((await call("DELETE", `${st}/f/${pack}`, ROGUE)).status).toBe(403);
    expect((await call("GET", `${st}/f/${pack}`, ROGUE, undefined, { range: "bytes=0-9" })).raw.length).toBeGreaterThan(0);

    // The client has the key, so the server opens what it writes: only its own source, only shared locks dated now.
    const key = await Repository.open(new LocalBackend(join(root, "repo")), "client-pass");
    const seal = (v: unknown) => (key as any).sealJson(v) as Uint8Array;
    const sha = (d: Uint8Array) => new Bun.CryptoHasher("sha256").update(d).digest("hex");
    const now = new Date().toISOString();
    const snapOf = (source: string, time: string) => seal({ v: 1, time, host: "x", source, root: "/", tree: "0".repeat(64), tags: [], owner: "default" });
    for (const [d, why] of [[snapOf("victim", now), "another source"], [snapOf("rog", "2099-01-01T00:00:00Z"), "from the future"]] as const) {
      expect([why, (await call("PUT", `${st}/f/snapshots/${sha(d)}`, ROGUE, d)).status]).toEqual([why, 403]);
    }
    const lock = `locks/${"b".repeat(32)}`;
    expect((await call("PUT", `${st}/f/${lock}`, ROGUE, "lock")).status).toBe(400);
    expect((await call("PUT", `${st}/f/${lock}`, ROGUE, seal({ time: now, exclusive: true }))).status).toBe(403);
    expect((await call("PUT", `${st}/f/${lock}`, ROGUE, seal({ time: "2099-01-01T00:00:00Z", exclusive: false }))).status).toBe(403);
    expect((await call("DELETE", `${st}/f/${lock}`, ROGUE)).status).toBe(403); // not this job's
    expect((await call("PUT", `${st}/f/${lock}`, ROGUE, seal({ time: now, exclusive: false }))).status).toBe(200);
    expect((await call("PUT", `${st}/f/${lock}`, ROGUE, seal({ time: new Date().toISOString(), exclusive: false }))).status).toBe(200);
    expect((await call("DELETE", `${st}/f/${lock}`, ROGUE)).status).toBe(200);

    // The laptop has no job on this run.
    expect((await call("POST", `/api/client/runs/${run.runId}/events`, LAPTOP, "{}")).status).toBe(404);

    // Cancel on the server: the client hears it in the reply to its next event.
    svc.cancel(run.runId);
    const ev = await call("POST", `/api/client/runs/${run.runId}/events`, ROGUE, JSON.stringify({ logs: [{ stage: "scan", text: "hi" }] }));
    expect(ev.body).toEqual({ cancel: true });
    await call("POST", `/api/client/runs/${run.runId}/finish`, ROGUE, JSON.stringify({ ok: false, cancelled: true, error: "cancelled" }));
    const done = await run.done;
    expect(done.status).toBe("interrupted");
    expect((await call("GET", `${st}/list?dir=index`, ROGUE)).status).toBe(403); // job over
  });
});
