/** What a folder source leaves out by itself: caches (CACHEDIR.TAG) and other file systems. */
import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { backup } from "../src/core/backup";
import { Repository } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { CACHE_SIGNATURE, dropCaches, LocalSource } from "../src/core/source";
import { ConfigStore } from "../src/server/configstore";
import { loadConfig } from "../src/server/config";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Service } from "../src/server/service";
import { cleanup, FAST_KDF, SMALL_CHUNKER, tmp } from "./helpers";

afterAll(cleanup);

/** Caches at two levels, and folders that only look like one. */
async function tree() {
  const root = await tmp();
  const put = async (path: string, text: string) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  };
  const tag = `${CACHE_SIGNATURE}\n# made by a test\n`;
  await put("docs/a.txt", "kept");
  await put("app/cache/CACHEDIR.TAG", tag);
  await put("app/cache/big.bin", "x".repeat(5000));
  await put("app/cache/deep/inner/CACHEDIR.TAG", tag);
  await put("app/cache/deep/inner/f", "x");
  await put("app/cache-not/f", "kept: only the name starts the same");
  await put("named/CACHEDIR.TAG", "just a file with this name, not the signature at all ..............");
  await put("named/f", "kept");
  await put("short/CACHEDIR.TAG", "Signature: 8a47");
  await put("short/f", "kept");
  await put("linked/f", "kept");
  await symlink("../app/cache/CACHEDIR.TAG", join(root, "linked/CACHEDIR.TAG"));
  return root;
}

const KEPT = ["app", "app/cache", "app/cache-not", "app/cache-not/f", "app/cache/CACHEDIR.TAG", "docs", "docs/a.txt", "linked", "linked/CACHEDIR.TAG", "linked/f", "named", "named/CACHEDIR.TAG", "named/f", "short", "short/CACHEDIR.TAG", "short/f"];

test("caches: the signature decides, the folder and its tag stay; the same for a listing made elsewhere", async () => {
  const root = await tree();
  const all = await new LocalSource(root).list();
  expect(all.entries.some((e) => e.path === "app/cache/big.bin")).toBe(true);
  const src = new LocalSource(root, { skipCaches: true });
  const l = await src.list();
  expect(l.entries.map((e) => e.path).sort()).toEqual(KEPT);
  expect(l.skipped).toEqual([{ path: "app/cache", why: "cache" }]);

  const remote = await dropCaches(all, (p) => src.read(p));
  expect(remote.entries.map((e) => e.path).sort()).toEqual(KEPT);
  expect(remote.skipped).toEqual([{ path: "app/cache", why: "cache" }]);
});

test("the source folder itself is backed up even when it is marked as a cache", async () => {
  const root = join(await tree(), "app/cache");
  const src = new LocalSource(root, { skipCaches: true });
  const paths = (await src.list()).entries.map((e) => e.path).sort();
  expect(paths).toEqual(["CACHEDIR.TAG", "big.bin", "deep", "deep/inner", "deep/inner/CACHEDIR.TAG"]);
  const remote = await dropCaches(await new LocalSource(root).list(), (p) => src.read(p));
  expect(remote.entries.map((e) => e.path).sort()).toEqual(paths);
});

test("a snapshot without caches restores, the log names what was skipped; turned on later it drops them", async () => {
  const root = await tree();
  const dir = await tmp();
  const repo = await Repository.init(new LocalBackend(dir), "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  const before = await backup(repo, { root, source: "s" });
  const log: string[] = [];
  const r = await backup(repo, { from: new LocalSource(root, { skipCaches: true }), source: "s", onLog: (_s, t) => log.push(t) });
  expect(log).toContain("Cache folders skipped: app/cache");
  expect(before.snapshot.stats!.files - r.snapshot.stats!.files).toBe(3);
  expect(r.changed).toBe(0);
  const out = join(await tmp(), "out");
  expect((await restore(repo, r.snapshot.tree, out, { verify: true })).errors).toEqual([]);
  expect([existsSync(join(out, "app/cache/CACHEDIR.TAG")), existsSync(join(out, "app/cache/big.bin"))]).toEqual([true, false]);
  await repo.close();
});

const mount = async () => (process.platform === "linux" && existsSync("/dev/shm") ? (await lstat("/dev/shm")).dev !== (await lstat("/dev")).dev : false);
test.skipIf(!(await mount()))("one file system: a mount point stays as an empty folder", async () => {
  // /dev has /dev/shm mounted below it on any Linux; only names are listed.
  const l = await new LocalSource("/dev", { oneFilesystem: true }).list();
  expect(l.skipped).toContainEqual({ path: "shm", why: "filesystem" });
  expect(l.entries.some((e) => e.path === "shm")).toBe(true);
  expect(l.entries.some((e) => e.path.startsWith("shm/"))).toBe(false);
});

test("in the server: caches are off for a source that does not say, on for a new one; an edit keeps them", async () => {
  const root = await tree();
  const dir = await tmp();
  await writeFile(join(dir, "pw"), "x\n");
  await (await Repository.init(new LocalBackend(join(dir, "repo")), "x", { kdf: FAST_KDF })).close();
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ dataDir: "data", tokens: [{ name: "a", sha256: hashToken("t"), scopes: ["admin"] }], repos: { main: { url: join(dir, "repo"), passwordFile: "pw" } }, sources: { old: { path: root, repo: "main" } } }));
  const svc = new Service(await loadConfig(path), () => {}, new RunsDb(":memory:"), new ConfigStore(path));
  const handler = makeHandler(svc);
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await handler(new Request(`http://x${p}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
    return { status: r.status, body: (await r.json()) as any };
  };
  const onDisk = async (n: string) => JSON.parse(await readFile(path, "utf8")).sources[n];
  try {
    expect((await call("GET", "/api/sources/old")).body).toMatchObject({ skipCaches: false, oneFilesystem: false });
    await call("PUT", "/api/sources/old", { path: root, repo: "main" });
    expect((await onDisk("old")).skipCaches).toBeUndefined();

    expect((await call("POST", "/api/sources", { name: "fresh", path: root, repo: "main" })).status).toBe(200);
    await call("PUT", "/api/sources/fresh", { path: root, repo: "main", oneFilesystem: true });
    await call("PUT", "/api/sources/fresh", { path: root, repo: "main", exclude: ["docs/"] });
    expect(await onDisk("fresh")).toMatchObject({ skipCaches: true, oneFilesystem: true });
    expect((await call("POST", "/api/sources", { name: "far", path: "ssh://h/srv", repo: "main", oneFilesystem: true })).status).toBe(400);

    const files = async (n: string) => (await svc.runBackup(n, "api:a").done).details.stats.files;
    expect([await files("old"), await files("fresh")]).toEqual([11, 7]);
  } finally {
    await svc.stop();
  }
});
