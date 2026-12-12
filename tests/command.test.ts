/**
 * Command sources and hooks: dumps on this server, through arca-src (a fake ssh runs the script locally),
 * failures that must not become snapshots, before / after hooks, the wizard's API. Synthetic data only:
 * a temporary SQLite database and a fake pg_dump on PATH.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { restore } from "../src/core/restore";
import {
  type CommandConf,
  LocalRunner,
  SshRunner,
  arcaSrcDumpRequest,
  ARCA_SRC_MIN,
  checkDumpSpec,
  commandText,
  customWarnings,
  incompleteReason,
  parseDefaults,
  testCommand,
} from "../src/sources/command";
import { commandPlace } from "../src/sources";
import { cleanup, tmp } from "./helpers";

const SCRIPT = join(import.meta.dir, "../scripts/arca-src.sh");
const HAS_SQLITE = !!Bun.which("sqlite3");
const ADMIN = "admin-secret";

let dir: string;
let bin: string;
let db: string;

/** A fake pg_dump: prints a pg-like dump; FAKE_PG=cut leaves out the closing line, FAKE_PG=fail exits 1. */
async function fakePgDump() {
  const p = join(bin, "pg_dump");
  await writeFile(
    p,
    `#!/bin/sh
echo "--"
echo "-- PostgreSQL database dump"
echo "--"
echo "\\\\restrict abc"
echo "-- args: $*"
echo "-- password: \${PGPASSWORD:+set}"
i=0; while [ $i -lt 200 ]; do echo "INSERT INTO items VALUES ($i, 'synthetic row $i');"; i=$((i+1)); done
case "\${FAKE_PG:-}" in
  fail) echo 'pg_dump: error: connection to server failed: FATAL:  role "postgres" does not exist' >&2; exit 1;;
  cut) exit 0;;
esac
echo "--"
echo "-- PostgreSQL database dump complete"
echo "--"
echo
echo "\\\\unrestrict abc"
`,
  );
  await chmod(p, 0o755);
}

/** Fake ssh: drops options and the target, runs arca-src with the given arguments as the forced command. */
async function fakeSsh(name: string, args: string[]) {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const p = join(dir, name);
  await writeFile(
    p,
    `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -o|-i|-p) shift 2;; -*) shift;; *) break;; esac; done
shift
PATH=${q(bin)}:$PATH SSH_ORIGINAL_COMMAND="$*" exec sh ${q(SCRIPT)} ${args.map(q).join(" ")}
`,
  );
  await chmod(p, 0o755);
  return p;
}

beforeAll(async () => {
  dir = await tmp("arca-test-command-");
  bin = join(dir, "bin");
  await mkdir(bin);
  await fakePgDump();
  process.env.PATH = `${bin}:${process.env.PATH}`;
  db = join(dir, "app.db");
  if (HAS_SQLITE) {
    const rows = Array.from({ length: 300 }, (_, i) => `INSERT INTO notes VALUES (${i}, 'synthetic note ${i}');`).join("\n");
    const p = Bun.spawn(["sqlite3", db], { stdin: new TextEncoder().encode(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\n${rows}\n`) });
    expect(await p.exited).toBe(0);
  }
});
afterAll(cleanup);

describe("presets", () => {
  test("argv and checks", () => {
    expect(commandText({ preset: "postgres", container: "gitea-db", db: "gitea", user: "gitea" }, { password: true })).toBe(
      "docker exec -e PGPASSWORD gitea-db pg_dump -U gitea -d gitea --no-owner",
    );
    expect(commandText({ preset: "postgres", container: "@host", db: "all", user: "postgres" })).toBe("pg_dumpall -U postgres");
    expect(commandText({ preset: "mysql", container: "shop-db", db: "all", user: "root" })).toContain("--all-databases");
    expect(commandText({ preset: "sqlite", file: "/srv/a b.db" })).toBe("sqlite3 -readonly '/srv/a b.db' .dump");
    // Names that could become options or connection strings are refused.
    for (const bad of [
      { preset: "postgres", container: "c", db: "host=evil dbname=x", user: "u" },
      { preset: "postgres", container: "c", db: "-x", user: "u" },
      { preset: "postgres", container: "c", db: "postgresql://evil/x", user: "u" },
      { preset: "postgres", container: "-c", db: "d", user: "u" },
      { preset: "sqlite", file: "relative.db" },
      { preset: "sqlite", file: "/srv/../etc/x.db" },
      { preset: "custom", command: "echo a\necho b" },
    ] as any[])
      expect(() => checkDumpSpec(bad)).toThrow();
    expect(arcaSrcDumpRequest({ preset: "postgres", container: "gitea-db", db: "gitea", user: "gitea" }, true)).toBe(
      "arca-src dump postgres:gitea-db db=gitea user=gitea password=stdin",
    );
  });

  test("closing lines are searched in the tail", () => {
    const pg = { preset: "postgres", container: "c", db: "d", user: "u" } as const;
    expect(incompleteReason(pg, "x\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict k\n")).toBeNull();
    expect(incompleteReason(pg, "INSERT …\n")).toContain("cut off");
    expect(incompleteReason({ ...pg, db: "all" }, "-- PostgreSQL database cluster dump complete\n")).toBeNull();
    expect(incompleteReason({ preset: "mysql", container: "c", db: "d", user: "u" }, "-- Dump completed\n")).toBeNull();
    expect(incompleteReason({ preset: "mysql", container: "c", db: "d", user: "u" }, "-- Dump completed on 2026-12-12 03:10:00\n")).toBeNull();
    expect(incompleteReason({ preset: "sqlite", file: "/a.db" }, "COMMIT;\n")).toBeNull();
    expect(incompleteReason({ preset: "sqlite", file: "/a.db" }, "ROLLBACK; -- due to errors\n")).toContain("rolled back");
    expect(customWarnings("pg_dumpall | gzip")).toHaveLength(2);
  });

  test("container variables: only the database and the user", () => {
    expect(parseDefaults("POSTGRES_PASSWORD=secret\nPOSTGRES_USER=gitea\nPOSTGRES_DB=gitea\nPATH=/bin\n")).toEqual({ db: "gitea", user: "gitea" });
    expect(parseDefaults("MARIADB_DATABASE=shop\nMARIADB_USER=shop\nMARIADB_PASSWORD=x\n")).toEqual({ db: "shop", user: "shop" });
  });
});

describe("commands on this server", () => {
  test("a pg-like dump passes; exit code, cut-off, empty, small and slow output fail", async () => {
    const r = new LocalRunner();
    const pg: CommandConf = { preset: "postgres", container: "@host", db: "app", user: "app" };
    const ok = await testCommand(r, pg, "pw");
    expect(ok).toMatchObject({ exitCode: 0, complete: true, kind: "PostgreSQL", error: null });
    expect(ok.head).toContain("-- password: set");
    expect(ok.head).not.toContain("pw");

    process.env.FAKE_PG = "cut";
    expect((await testCommand(r, pg)).error).toContain("cut off");
    process.env.FAKE_PG = "fail";
    const failed = await testCommand(r, pg);
    expect(failed.error).toContain("exit code 1");
    expect(failed.advice).toContain("There is no database user postgres");
    delete process.env.FAKE_PG;

    expect((await testCommand(r, { preset: "custom", command: "true" })).error).toBe("the command printed nothing");
    expect((await testCommand(r, { preset: "custom", command: "echo hi" })).error).toBe("the output is smaller than 1 KiB (3 B)");
    expect((await testCommand(r, { preset: "custom", command: "echo hi", minBytes: 1 })).error).toBeNull();
    expect((await testCommand(r, { preset: "custom", command: "false | cat", minBytes: 1 })).error).toContain("exit code 1"); // pipefail
    const slow = await testCommand(r, { preset: "custom", command: "echo x; sleep 5", minBytes: 1, timeoutSec: 1 });
    expect(slow.timedOut).toBe(true);
    expect(slow.error).toContain("longer than 1 s");
  }, 20_000);

  (HAS_SQLITE ? test : test.skip)("SQLite", async () => {
    const res = await testCommand(new LocalRunner(), { preset: "sqlite", file: db });
    expect(res).toMatchObject({ exitCode: 0, complete: true, kind: "SQLite", error: null });
  });
});

describe("commands through arca-src", () => {
  test("version, dump by pattern, exact commands, refusals", async () => {
    const ssh = await fakeSsh("ssh-a", ["--dump", "postgres:@host", "--dump", `sqlite:${db}`, "--run", "echo before $ARCA_SOURCE", "/srv"]);
    const r = new SshRunner({ user: "arca-src", host: "h" }, [ssh]);
    expect(await r.version()).toMatchObject({ state: "ok", version: "4" });

    const pg = await testCommand(r, { preset: "postgres", container: "@host", db: "app", user: "app" }, "pw");
    expect(pg).toMatchObject({ exitCode: 0, complete: true, error: null });
    expect(pg.head).toContain("-- args: -U app -d app --no-owner");
    expect(pg.head).toContain("-- password: set");
    if (HAS_SQLITE) expect((await testCommand(r, { preset: "sqlite", file: db })).error).toBeNull();

    // Another container, another file, a command that is not listed: refused, nothing runs.
    const other = await testCommand(r, { preset: "postgres", container: "other", db: "app", user: "app" });
    expect(other.error).toContain("exit code 2");
    expect(other.stderr).toContain("not allowed");
    expect((await testCommand(r, { preset: "custom", command: "cat /etc/passwd" })).stderr).toContain("not allowed");

    // The exact command runs, with ARCA_* from stdin; check runs nothing.
    const p = await r.run("echo before $ARCA_SOURCE", { ARCA_SOURCE: "app", PATH: "/evil" });
    expect((await new Response(p.stdout).text()).trim()).toBe("before app");
    expect(await r.check({ run: "echo before $ARCA_SOURCE" })).toEqual({ allowed: true, reason: "" });
    expect((await r.check({ run: "echo other" })).allowed).toBe(false);
    expect((await r.check({ dump: { preset: "postgres", container: "@host", db: "x", user: "y" } })).allowed).toBe(true);
    expect((await r.check({ dump: { preset: "mysql", container: "@host", db: "x", user: "y" } })).allowed).toBe(false);
  }, 30_000);

  test("parameters are checked by the script too", async () => {
    const run = async (cmd: string) => {
      const p = Bun.spawn(["sh", SCRIPT, "--dump", "postgres:@host"], { env: { ...process.env, SSH_ORIGINAL_COMMAND: cmd }, stdin: "ignore", stderr: "pipe", stdout: "ignore" });
      return { code: await p.exited, err: await new Response(p.stderr).text() };
    };
    expect((await run("arca-src dump postgres:@host db=-x user=u")).err).toContain("invalid");
    expect((await run("arca-src dump postgres:@host db=host=evil user=u")).err).toContain("invalid");
    expect((await run("arca-src dump postgres:@host db=a db=b user=u")).err).toContain("repeated");
    expect((await run("arca-src dump postgres:@host db=a user=u port=1")).code).toBe(2);
    expect((await run("arca-src dump postgres:@host db=a user=u;id")).code).toBe(2);
  });

  test("an old arca-src is told apart from a broken connection", async () => {
    const old = join(dir, "ssh-old");
    await writeFile(old, `#!/bin/sh\necho "arca-src: command not allowed" >&2\nexit 2\n`);
    await chmod(old, 0o755);
    expect(await new SshRunner({ host: "h" }, [old]).version()).toEqual({ state: "old" });
    // Version 2 knows commands but let a multi-line request through: it counts as old too.
    const v2 = join(dir, "ssh-v2");
    await writeFile(v2, `#!/bin/sh\necho "arca-src 2 list read dump run check containers defaults"\n`);
    await chmod(v2, 0o755);
    expect(await new SshRunner({ host: "h" }, [v2]).version()).toEqual({ state: "old", version: "2" });
    expect(Number(/^VERSION=(\d+)/m.exec(await Bun.file(SCRIPT).text())![1])).toBeGreaterThanOrEqual(ARCA_SRC_MIN);
    const broken = join(dir, "ssh-broken");
    await writeFile(broken, `#!/bin/sh\necho "ssh: connect to host h port 22: Connection refused" >&2\nexit 255\n`);
    await chmod(broken, 0o755);
    expect(await new SshRunner({ host: "h" }, [broken]).version()).toMatchObject({ state: "error", error: expect.stringContaining("refused") });
  });
});

describe("arca-src allow lists cannot be bypassed", () => {
  const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64url");
  const shells = ["dash", "bash"].filter((x) => Bun.which(x));
  // Text that is the allowed line plus something else: the something else must never run, under any shell.
  const tricks = (ok: string, bad: string): [string, string][] => [
    ["line break inside", `${ok}\n${bad}`],
    ["line break at the start", `\n${ok}`],
    ["line break at the end", `${ok}\n`],
    ["empty line", ""],
    ["CR", `${ok}\r`],
    ["CR then a command", `${ok}\r\n${bad}`],
  ];
  const nul = (ok: string, bad: string) => b64(Buffer.concat([Buffer.from(ok), Buffer.from([0]), Buffer.from(bad)]));
  const exec = async (shell: string, args: string[], cmd: string) => {
    const p = Bun.spawn([shell, SCRIPT, ...args], { env: { ...process.env, SSH_ORIGINAL_COMMAND: cmd }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
  };

  for (const shell of shells) {
    test(`run and check run take exactly one allowed line (${shell})`, async () => {
      const mark = join(dir, `pwned-${shell}`);
      const ok = "echo allowed";
      const bad = `touch ${mark}`;
      const args = ["--run", ok];
      expect((await exec(shell, args, `arca-src run ${b64(ok)}`)).out.trim()).toBe("allowed");
      expect((await exec(shell, args, `arca-src check run ${b64(ok)}`)).code).toBe(0);
      const encoded = [...tricks(ok, bad).map(([, t]) => b64(t)), nul(ok, bad), b64(ok) + "AA", b64(ok).slice(0, -1) + "x"];
      for (const e of encoded) {
        for (const req of ["run", "check run"]) {
          const r = await exec(shell, args, `arca-src ${req} ${e}`);
          expect([req, e, r.code === 0]).toEqual([req, e, false]);
          expect(r.out).toBe("");
        }
      }
      // A line break in the request itself, around a valid one.
      for (const req of [`arca-src run ${b64(ok)}\n${bad}`, `arca-src check run ${b64(ok)}\r`]) expect((await exec(shell, args, req)).code).toBe(2);
      // An allowed line that is a prefix or a grep pattern of another: still exact.
      expect((await exec(shell, ["--run", "echo .*"], `arca-src run ${b64("echo allowed")}`)).code).toBe(2);
      expect((await exec(shell, ["--run", "echo allowed extra"], `arca-src run ${b64(ok)}`)).code).toBe(2);
      expect(await Bun.file(mark).exists()).toBe(false);
    });

    test(`sqlite paths and folders take one line too (${shell})`, async () => {
      const db = join(dir, "allowed.db");
      const args = ["--dump", `sqlite:${db}`, dir];
      for (const [name, t] of tricks(db, "/etc/passwd")) {
        for (const req of [`arca-src dump sqlite:${b64(t)}`, `arca-src check dump sqlite:${b64(t)}`]) {
          const r = await exec(shell, args, req);
          expect([name, req, r.code]).toEqual([name, req, 2]);
        }
      }
      expect((await exec(shell, args, `arca-src check dump sqlite:${nul(db, "x")}`)).code).toBe(2);
      expect((await exec(shell, args, `arca-src check dump sqlite:${b64(db)}`)).code).toBe(0);
      for (const t of [`${dir}\n/etc`, `${dir}\n`, `${dir}\r`, ""]) expect((await exec(shell, args, `arca-src list ${b64(t)}`)).code).toBe(2);
      expect((await exec(shell, args, `arca-src list ${nul(dir, "/etc")}`)).code).toBe(2);
      expect((await exec(shell, args, `arca-src list ${b64(dir)}`)).code).toBe(0);
      // dump parameters: a line break in the request is refused before anything is parsed.
      expect((await exec(shell, ["--dump", "postgres:@host"], "arca-src dump postgres:@host db=a user=u\nid")).code).toBe(2);
    });
  }

  test("checks do not depend on the locale", async () => {
    const r = await exec(shells[0]!, ["--dump", "postgres:@host"], "arca-src check dump postgres:é");
    const p = Bun.spawn(["sh", SCRIPT, "--dump", "postgres:@host"], { env: { ...process.env, LC_ALL: "en_US.UTF-8", SSH_ORIGINAL_COMMAND: "arca-src check dump postgres:aé" }, stdin: "ignore", stderr: "pipe" });
    expect(r.code).toBe(2);
    expect(await p.exited).toBe(2);
  });
});

describe("backup runs", () => {
  let svc: Service;
  let handler: (r: Request) => Promise<Response>;
  let cfgPath: string;
  const call = (method: string, path: string, body?: unknown, token = ADMIN) =>
    handler(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  const j = (r: Response): Promise<any> => r.json();

  beforeAll(async () => {
    cfgPath = join(dir, "config.json");
    await writeFile(cfgPath, JSON.stringify({ dataDir: "data", tokens: [{ name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] }], repos: {}, sources: {} }));
    svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    handler = makeHandler(svc);
    expect((await call("POST", "/api/repos", { name: "main", url: join(dir, "repo"), password: "correct horse battery", create: true })).status).toBe(200);
  });
  afterAll(() => svc.stop());

  test("an SSH source's page learns that its arca-src is older than this server's and how to update it", async () => {
    const bin = join(dir, "fake-bin");
    await mkdir(bin, { recursive: true });
    const fake = (v: string) => writeFile(join(bin, "ssh"), `#!/bin/sh\necho "arca-src ${v} list read dump run check containers defaults"\n`).then(() => chmod(join(bin, "ssh"), 0o755));
    const { sourceArcaSrc } = await import("../src/server/commands");
    const ask = () => sourceArcaSrc(svc, "remote", "http://arca.test", [join(bin, "ssh")]);
    svc.cfg.sources.remote = { path: "ssh://arca-src@h/srv", repo: "main", ssh: { forced: true, identity: join(dir, "no-key") } } as any;
    try {
      await fake("3");
      const old = await ask();
      expect(old).toMatchObject({ state: "ok", version: "3", current: "4", outdated: true, host: "h", install: expect.stringContaining("arca-src") });
      await fake("4");
      expect(await ask()).toMatchObject({ state: "ok", version: "4", outdated: false });
      expect(await j(await call("GET", "/api/sources/testdata-none/arca-src"))).toMatchObject({ error: expect.any(String) });
      expect((await call("GET", "/api/sources/remote/arca-src", undefined, "no-such-token")).status).toBe(401);
    } finally {
      delete svc.cfg.sources.remote;
    }
  });

  const snapshotFile = async (snapshot: string, file: string) => {
    const repo = await svc.repo("main");
    const snap = (await svc.snapshots("main")).find((x) => x.id === snapshot)!;
    const out = join(dir, `restore-${snapshot}`);
    await restore(repo, snap.snapshot.tree, out);
    return readFile(join(out, file), "utf8");
  };

  test("a dump becomes one file; the password stays in a 600 file", async () => {
    const r = await call("POST", "/api/sources", {
      name: "appdb",
      path: "command://local",
      repo: "main",
      command: { preset: "postgres", container: "@host", db: "app", user: "app" },
      password: "synthetic-pass",
    });
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.command).toMatchObject({ passwordSet: true });
    expect(JSON.stringify(body)).not.toContain("synthetic-pass");
    const pwFile = svc.cfg.sources.appdb!.command!.passwordFile!;
    expect((await stat(pwFile)).mode & 0o777).toBe(0o600);
    const info = (await j(await call("GET", "/api/sources"))).find((s: any) => s.name === "appdb");
    expect(info.command).toMatchObject({ preset: "postgres", passwordSet: true });
    expect(info.command.passwordFile).toBeUndefined();

    const run = await svc.runBackup("appdb", "test").done;
    expect(run.status).toBe("ok");
    expect(run.summary).toContain("dump");
    const text = await snapshotFile(run.snapshot!, "appdb.sql");
    expect(text).toContain("-- PostgreSQL database dump complete");
    expect(text).toContain("-- password: set");
    expect(text).not.toContain("synthetic-pass");

    // An edit without a password keeps it; removing the source removes the file.
    await call("PUT", "/api/sources/appdb", { path: "command://local", repo: "main", command: { preset: "postgres", container: "@host", db: "app", user: "app" } });
    expect(svc.cfg.sources.appdb!.command!.passwordFile).toBe(pwFile);
    expect((await call("DELETE", "/api/sources/appdb")).status).toBe(200);
    expect(await Bun.file(pwFile).exists()).toBe(false);
  }, 30_000);

  test("a failed command makes no snapshot; after runs anyway", async () => {
    const marker = join(dir, "after-ran");
    await call("POST", "/api/sources", {
      name: "bad",
      path: "command://local",
      repo: "main",
      command: { preset: "postgres", container: "@host", db: "app", user: "app" },
      hooks: { before: { command: "echo stopping" }, after: { command: `echo "$ARCA_STATUS" > ${marker}` } },
    });
    const before = (await svc.snapshots("main")).length;
    for (const mode of ["fail", "cut"]) {
      process.env.FAKE_PG = mode;
      const run = await svc.runBackup("bad", "test").done;
      expect(run.status).toBe("error");
      expect(run.snapshot).toBeFalsy();
      expect(run.summary).toContain(mode === "fail" ? "exit code 1" : "cut off");
      expect(run.details.stages.map((s: any) => `${s.stage}:${s.status}`)).toEqual(["before:ok", "backup:error", "after:ok"]);
      expect((await readFile(marker, "utf8")).trim()).toBe("error");
    }
    delete process.env.FAKE_PG;
    expect((await svc.snapshots("main")).length).toBe(before);
  }, 30_000);

  test("hooks: before stops the backup, a failed after is a warning that can be run again", async () => {
    const flag = join(dir, "service-up");
    await call("POST", "/api/sources", {
      name: "files",
      path: join(dir, "bin"),
      repo: "main",
      hooks: { before: { command: "exit 4" }, after: { command: `test -f ${flag} || { echo "port 3000 is busy" >&2; exit 1; }` } },
    });
    const stopped = await svc.runBackup("files", "test").done;
    expect(stopped.status).toBe("error");
    expect(stopped.summary).toContain("exit code 4");
    expect(stopped.snapshot).toBeFalsy();

    await call("PUT", "/api/sources/files", {
      path: join(dir, "bin"),
      repo: "main",
      hooks: { before: { command: "echo stop" }, after: { command: `test -f ${flag} || { echo "port 3000 is busy" >&2; exit 1; }` } },
    });
    const warned = await svc.runBackup("files", "test").done;
    expect(warned.status).toBe("warning");
    expect(warned.snapshot).toBeTruthy();
    expect(warned.summary).toStartWith("After command failed");
    expect(warned.details).toMatchObject({ afterFailed: true, hasBefore: true });

    await writeFile(flag, "");
    const again = await j(await call("POST", `/api/runs/${warned.id}/after`));
    expect(again).toMatchObject({ stage: "after", status: "ok" });
    const after = await j(await call("GET", `/api/runs/${warned.id}`));
    expect(after.status).toBe("warning");
    expect(after.details.stages.at(-1)).toMatchObject({ stage: "after", status: "ok", retry: true });
    expect(after.details.afterRecovered).toBeTruthy();
  }, 30_000);

  test("wizard API: test, check, authorized_keys line, arca-src download", async () => {
    const t = await j(await call("POST", "/api/commands/test", { path: "command://local", command: { preset: "custom", command: "seq 1 2000" } }));
    expect(t.result).toMatchObject({ exitCode: 0, error: null, complete: null, lines: 2000 });

    await svc.configStore!.update((raw) => {
      raw.sources.homefiles = { path: "ssh://arca-src@db.example/srv/data", repo: "main", ssh: { forced: true } };
    });
    svc.applyConfig(await loadConfig(cfgPath));
    const l = await j(
      await call("POST", "/api/commands/authorized-line", {
        path: "ssh://arca-src@db.example",
        command: { preset: "postgres", container: "gitea-db", db: "gitea", user: "gitea" },
        hooks: { before: { command: "docker stop gitea" }, after: { command: `echo "it's done"` } },
      }),
    );
    expect(l.line).toContain(`command="/usr/local/bin/arca-src --dump postgres:gitea-db --run 'docker stop gitea' --run 'echo \\"it'\\''s done\\"' /srv/data"`);
    expect(l.allows).toContainEqual({ kind: "dir", value: "/srv/data", source: "homefiles", new: false });
    expect(l.allows).toContainEqual({ kind: "dump", value: "postgres:gitea-db", source: "new", new: true });
    expect(l.docker).toEqual({ needed: true, first: true });

    const sh = await handler(new Request("http://x/arca-src.sh"));
    expect(sh.status).toBe(200);
    const text = await sh.text();
    expect(text).toBe(await readFile(SCRIPT, "utf8"));
    const key = await j(await call("GET", "/api/ssh/key"));
    expect(key.arcaSrc.install).toContain(`echo "${new Bun.CryptoHasher("sha256").update(text).digest("hex")}  $f" | sha256sum -c`);
    expect(key.arcaSrc.install).toContain("http://x/arca-src.sh");
  }, 30_000);

  test("command places", () => {
    expect(commandPlace("command://local")).toEqual({ kind: "local" });
    expect(commandPlace("ssh://u@h:2222")).toEqual({ kind: "ssh", user: "u", host: "h", port: 2222 });
    expect(commandPlace("client://box/")).toEqual({ kind: "client", client: "box" });
    expect(() => commandPlace("ssh://u@h/srv")).toThrow("no path");
  });
});
