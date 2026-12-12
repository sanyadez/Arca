// Cancelling a dump in a Docker container stops the dump inside the container: `docker exec` leaves it running when
// its client goes. Here a fake `docker` does the same (the command it runs leaves its session), so the test sees
// whether Arca stops exactly its own process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { backup } from "../src/core/backup";
import { CommandSource, IN_CONTAINER_RUN, IN_CONTAINER_STOP, LocalRunner } from "../src/sources/command";
import { cleanup, newRepo, tmp } from "./helpers";

let dir = "";
const saved = { PATH: process.env.PATH, ARCA_TEST_DUMP_PID: process.env.ARCA_TEST_DUMP_PID };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
beforeAll(async () => {
  dir = await tmp("arca-ctdump-");
  const bin = join(dir, "bin");
  await mkdir(bin);
  // docker exec [-e VAR]… <container> <command…>: the command runs in a session of its own, as in a container
  await writeFile(join(bin, "docker"), '#!/bin/sh\n[ "$1" = exec ] || exit 1\nshift\nwhile [ "$1" = -e ]; do shift 2; done\nshift\nsetsid "$@" &\nwait $!\n');
  await writeFile(join(bin, "pg_dump"), '#!/bin/sh\necho $$ >"$ARCA_TEST_DUMP_PID"\nwhile :; do echo "INSERT INTO t VALUES (1);"; sleep 0.05; done\n');
  for (const f of ["docker", "pg_dump"]) await chmod(join(bin, f), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.ARCA_TEST_DUMP_PID = join(dir, "dump.pid");
});
afterAll(async () => {
  const pid = Number(await readFile(join(dir, "dump.pid"), "utf8").catch(() => "0"));
  if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL"); // left by a failing run: only this exact process
  process.env.PATH = saved.PATH;
  if (saved.ARCA_TEST_DUMP_PID === undefined) delete process.env.ARCA_TEST_DUMP_PID;
  else process.env.ARCA_TEST_DUMP_PID = saved.ARCA_TEST_DUMP_PID;
  await cleanup();
});

test("cancel stops the dump inside the container, not only docker exec", async () => {
  const p = await new LocalRunner().dump({ preset: "postgres", container: "db", db: "app", user: "app" }, "secret");
  const reader = p.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("INSERT");
  const pid = Number(await readFile(join(dir, "dump.pid"), "utf8"));
  expect(alive(pid)).toBe(true);
  p.kill();
  await p.exited;
  reader.releaseLock();
  await Bun.sleep(200);
  expect(alive(pid)).toBe(false);
});

test("a cancelled backup ends only after the dump in the container has stopped (a server stopping exits right after)", async () => {
  const { repo } = await newRepo();
  await writeFile(join(dir, "dump.pid"), "");
  const src = new CommandSource(new LocalRunner(), { preset: "postgres", container: "db", db: "app", user: "app" }, "app.sql");
  const ac = new AbortController();
  const run = backup(repo, { from: src, source: "db", signal: ac.signal }).catch((e) => e);
  while (!(await readFile(join(dir, "dump.pid"), "utf8"))) await Bun.sleep(20);
  const pid = Number(await readFile(join(dir, "dump.pid"), "utf8"));
  await Bun.sleep(100);
  ac.abort();
  expect((await run)?.name).toBe("AbortError");
  expect(alive(pid)).toBe(false);
});

test("arca-src runs the same scripts in the container", async () => {
  const sh = await readFile(join(import.meta.dir, "../scripts/arca-src.sh"), "utf8");
  expect(sh).toContain(`in_run='${IN_CONTAINER_RUN}'`);
  expect(sh).toContain(`in_stop='${IN_CONTAINER_STOP}'`);
});

test("arca-src: when the connection goes, the dump in the container stops too", async () => {
  await writeFile(join(dir, "dump.pid"), "");
  const p = Bun.spawn(["sh", join(import.meta.dir, "../scripts/arca-src.sh"), "--dump", "postgres:db"], {
    env: { ...process.env, SSH_ORIGINAL_COMMAND: "arca-src dump postgres:db db=app user=app" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("INSERT");
  const pid = Number(await readFile(join(dir, "dump.pid"), "utf8"));
  expect(alive(pid)).toBe(true);
  p.kill("SIGHUP"); // what sshd's side sees of a dropped session
  await p.exited;
  await Bun.sleep(200);
  expect(alive(pid)).toBe(false);
});

test("a dump that ends by itself leaves no pid file behind", async () => {
  await writeFile(join(dir, "bin", "pg_dump"), '#!/bin/sh\necho "SELECT 1;"\n');
  const before = new Set((await Array.fromAsync(new Bun.Glob("arca-dump-*.pid").scan("/tmp"))));
  const p = await new LocalRunner().dump({ preset: "postgres", container: "db", db: "app", user: "app" });
  expect(await new Response(p.stdout).text()).toBe("SELECT 1;\n");
  expect(await p.exited).toBe(0);
  const after = (await Array.fromAsync(new Bun.Glob("arca-dump-*.pid").scan("/tmp"))).filter((f) => !before.has(f));
  expect(after).toEqual([]);
});
