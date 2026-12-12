// Cancel and timeouts stop the whole command (a shell's pipeline too), and commands do not see the server's storage keys.
import { afterAll, expect, test } from "bun:test";
import { backup } from "../src/core/backup";
import { CommandSource, LocalRunner, runHook } from "../src/sources/command";
import { cleanup, newRepo } from "./helpers";

afterAll(cleanup);
const alive = (tag: string) => Bun.spawnSync(["pgrep", "-f", tag]).stdout.toString().trim().split("\n").filter(Boolean).length > 0;

test("a hook's timeout stops its pipeline at once, not when its children end", async () => {
  const tag = `sleep 7.${process.pid}1`;
  const t0 = Date.now();
  const h = await runHook(new LocalRunner(), "before", { command: `${tag} | cat; true`, timeoutSec: 1 }, {});
  expect(h.timedOut).toBe(true);
  expect(Date.now() - t0).toBeLessThan(3000);
  await Bun.sleep(100);
  expect(alive(tag)).toBe(false);
});

test("cancel stops a before hook", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  const h = await runHook(new LocalRunner(), "before", { command: `sleep 6.${process.pid}2` }, {}, ac.signal);
  expect(h.status).toBe("error");
  expect(Date.now() - t0).toBeLessThan(2500);
});

test("cancel stops a backup of a dump that prints nothing yet", async () => {
  const { repo } = await newRepo();
  const tag = `sleep 6.${process.pid}3`;
  const src = new CommandSource(new LocalRunner(), { preset: "custom", command: `${tag}; head -c 5000 /dev/zero` }, "dump.bin");
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 500);
  const t0 = Date.now();
  const e = await backup(repo, { from: src, source: "db", signal: ac.signal }).catch((x) => x);
  expect(e?.name).toBe("AbortError");
  expect(Date.now() - t0).toBeLessThan(3000);
  await Bun.sleep(100);
  expect(alive(tag)).toBe(false);
});

test("hooks and commands do not get the server's storage keys", async () => {
  process.env.AWS_SECRET_ACCESS_KEY = "s3-secret-for-test";
  process.env.ARCA_WEBDAV_PASSWORD = "dav-secret-for-test";
  try {
    const h = await runHook(new LocalRunner(), "after", { command: 'echo "[$AWS_SECRET_ACCESS_KEY][$ARCA_WEBDAV_PASSWORD][$ARCA_SOURCE]"' }, { ARCA_SOURCE: "docs" });
    expect(h.output).toBe("[][][docs]");
  } finally {
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.ARCA_WEBDAV_PASSWORD;
  }
});

test("the ssh socket folder must be ours and closed to others", async () => {
  const { checkCtlDir } = await import("../src/ssh");
  const { mkdtemp, chmod, stat, symlink } = await import("node:fs/promises");
  const d = await mkdtemp("/tmp/arca-ctl-");
  await chmod(d, 0o777);
  await checkCtlDir(d);
  expect((await stat(d)).mode & 0o777).toBe(0o700);
  const link = `${d}-link`;
  await symlink(d, link);
  await expect(checkCtlDir(link)).rejects.toThrow("not a folder of this user");
});

test("the CLI opening the runs file does not mark the server's live runs as interrupted", async () => {
  const { RunsDb } = await import("../src/server/db");
  const { mkdtemp } = await import("node:fs/promises");
  const f = `${await mkdtemp("/tmp/arca-db-")}/runs.sqlite`;
  const server = new RunsDb(f);
  const id = server.start("backup", "main", "docs", "test");
  new RunsDb(f, { owner: false });
  expect(server.get(id)?.status).toBe("queued");
  new RunsDb(f);
  expect(server.get(id)?.status).toBe("interrupted");
});

test("per-repository passwords (ARCA_PASSWORD_<NAME>) do not reach hooks and dumps either", async () => {
  process.env.ARCA_PASSWORD_MAIN = "repo-pass-for-test";
  process.env.ARCA_PASSWORD_OFF_SITE = "other-pass-for-test";
  try {
    const h = await runHook(new LocalRunner(), "after", { command: 'echo "[$ARCA_PASSWORD_MAIN][$ARCA_PASSWORD_OFF_SITE]"' }, {});
    expect(h.output).toBe("[][]");
  } finally {
    delete process.env.ARCA_PASSWORD_MAIN;
    delete process.env.ARCA_PASSWORD_OFF_SITE;
  }
});

test("every secret the code reads from the environment is kept from commands", async () => {
  const { childEnv } = await import("../src/sources/command");
  // Read from the environment, but not secret: settings and file paths.
  const NOT_SECRET = new Set(["TZ", "TMPDIR", "ARCA_WEBDAV_CA", "ARCA_REPO", "AWS_REGION", "ARCA_TELEGRAM_API", "ARCA_PASSWORD_FILE", "ARCA_CONFIG"]);
  const names = new Set<string>();
  for await (const f of new Bun.Glob("src/**/*.ts").scan(".")) {
    const text = await Bun.file(f).text();
    for (const m of text.matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1]!);
    for (const m of text.matchAll(/process\.env\[`([A-Z0-9_]+)\$\{/g)) names.add(`${m[1]}X`); // a family: ARCA_PASSWORD_<NAME>
  }
  expect(names.size).toBeGreaterThan(8);
  const saved = new Map([...names].map((n) => [n, process.env[n]]));
  for (const n of names) process.env[n] = "x";
  try {
    const env = childEnv();
    const leaked = [...names].filter((n) => !NOT_SECRET.has(n) && n in env);
    expect(leaked).toEqual([]);
  } finally {
    for (const [n, v] of saved) v === undefined ? delete process.env[n] : (process.env[n] = v);
  }
});
