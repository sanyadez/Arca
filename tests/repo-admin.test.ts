/**
 * Repository upkeep from the API: a new address for the same storage, passwords, locks left behind.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Service } from "../src/server/service";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

afterAll(cleanup);

async function setup() {
  const root = await tmp();
  const src = join(root, "src");
  await makeTree(src, 2);
  await Repository.init(new LocalBackend(join(root, "repo")), "password-1", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  await writeFile(join(root, "pass"), "password-1\n");
  const raw = {
    dataDir: join(root, "data"),
    tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
    repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
    sources: { docs: { path: src, repo: "main" } },
  };
  const cfgPath = join(root, "config.json");
  await writeFile(cfgPath, JSON.stringify(raw));
  const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
  svc.kdf = FAST_KDF;
  const h = makeHandler(svc);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await h(new Request(`http://x${path}`, { method, headers: { authorization: "Bearer adm", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { http: res.status, ...((await res.json()) as any) };
  };
  return { root, svc, call };
}

describe("edit connection", () => {
  test("the repository moved: the new address is checked to be the same repository, snapshots stay", async () => {
    const { root, svc, call } = await setup();
    try {
      expect((await call("POST", "/api/sources/docs/backup?wait=1")).status).toBe("ok");
      const ids = async () => {
        const { http, ...r } = await call("GET", "/api/repos/main/snapshots");
        return Object.values(r).map((x: any) => x.id);
      };
      const before = await ids();
      expect(before).toHaveLength(1);
      expect((await call("GET", "/api/repos/main/connection"))).toMatchObject({ type: "local", url: join(root, "repo") });
      await rename(join(root, "repo"), join(root, "moved"));

      // another repository, an empty folder: refused, the config is unchanged
      await Repository.init(new LocalBackend(join(root, "other")), "password-1", { kdf: FAST_KDF });
      const other = await call("PUT", "/api/repos/main/connection", { url: join(root, "other") });
      expect(other.http).toBe(409);
      expect(other.error).toContain("another repository");
      await mkdir(join(root, "empty"));
      expect((await call("POST", "/api/repos/main/connection/test", { url: join(root, "empty") })).error).toContain("no Arca repository");
      expect(svc.cfg.repos.main!.url).toBe(join(root, "repo"));

      const test = await call("POST", "/api/repos/main/connection/test", { url: join(root, "moved") });
      expect(test).toMatchObject({ reachable: true, same: true, error: null });
      const ok = await call("PUT", "/api/repos/main/connection", { url: join(root, "moved") });
      expect(ok).toMatchObject({ http: 200, url: join(root, "moved") });
      expect(svc.cfg.repos.main!.url).toBe(join(root, "moved"));
      expect(await ids()).toEqual(before);
      expect((await call("POST", "/api/sources/docs/backup?wait=1")).status).toBe("ok");
    } finally {
      await svc.stop();
    }
  });

  test("no recorded id and the old storage gone: the same password alone is not taken as the same repository", async () => {
    const { root, svc, call } = await setup();
    try {
      // never opened by this server, and the old folder is gone
      await rename(join(root, "repo"), join(root, "gone"));
      await Repository.init(new LocalBackend(join(root, "other")), "password-1", { kdf: FAST_KDF });
      const test = await call("POST", "/api/repos/main/connection/test", { url: join(root, "other") });
      expect(test).toMatchObject({ reachable: true, same: false, unconfirmed: true });
      expect(test.error).toContain("Cannot confirm it is the same repository");
      expect((await call("PUT", "/api/repos/main/connection", { url: join(root, "other") })).http).toBe(409);
      expect((await call("PUT", "/api/repos/main/connection", { url: join(root, "other"), confirmId: "0".repeat(64) })).http).toBe(409);
      expect(svc.cfg.repos.main!.url).toBe(join(root, "repo"));
      // confirmed for that very id: saved, and the id is recorded from now on
      const ok = await call("PUT", "/api/repos/main/connection", { url: join(root, "other"), confirmId: test.id });
      expect(ok).toMatchObject({ http: 200, id: test.id });
      expect(svc.db.getValue("repo-id:main")).toBe(test.id);
    } finally {
      await svc.stop();
    }
  });

  test("no recorded id but the old storage answers: its id is read there", async () => {
    const { root, svc, call } = await setup();
    try {
      await Repository.init(new LocalBackend(join(root, "other")), "password-1", { kdf: FAST_KDF });
      const test = await call("POST", "/api/repos/main/connection/test", { url: join(root, "other") });
      expect(test).toMatchObject({ same: false });
      expect(test.unconfirmed).toBeUndefined();
      expect(test.error).toContain("another repository");
    } finally {
      await svc.stop();
    }
  });

  test("a copy with the same id but a different password does not pass", async () => {
    const { root, svc, call } = await setup();
    try {
      await call("GET", "/api/repos/main/keys"); // opens it: the server learns the id
      await writeFile(join(root, "pass"), "password-2\n"); // the server's password no longer opens it
      const r = await call("POST", "/api/repos/main/connection/test", { url: join(root, "repo") });
      expect(r.same).toBe(false);
      expect(r.error).toContain("does not open it");
    } finally {
      await svc.stop();
    }
  });
});

describe("passwords", () => {
  test("list, add with a name, remove; never the last one or the server's own", async () => {
    const { svc, call } = await setup();
    try {
      const one = (await call("GET", "/api/repos/main/keys")).keys;
      expect(one).toHaveLength(1);
      expect(one[0]).toMatchObject({ current: true, label: null });
      expect((await call("DELETE", `/api/repos/main/keys/${one[0].id}`)).error).toContain("only password");

      expect((await call("POST", "/api/repos/main/keys", { password: "short" })).http).toBe(400);
      const added = await call("POST", "/api/repos/main/keys", { password: "offsite-password", label: "offsite-key" });
      expect(added.keys).toHaveLength(2);
      const off = added.keys.find((k: any) => k.label === "offsite-key");
      expect(off).toMatchObject({ current: false });
      // the new password opens the repository
      const repo = await Repository.open(new LocalBackend(svc.cfg.repos.main!.url), "offsite-password");
      expect(repo.keyId).toBe(off.id);

      expect((await call("DELETE", `/api/repos/main/keys/${one[0].id}`)).error).toContain("this server opens the repository with");
      const removed = await call("DELETE", `/api/repos/main/keys/${off.id}`);
      expect(removed.keys.map((k: any) => k.id)).toEqual([one[0].id]);
      await expect(Repository.open(new LocalBackend(svc.cfg.repos.main!.url), "offsite-password")).rejects.toThrow("Wrong password");
      expect((await call("DELETE", "/api/repos/main/keys/0000")).http).toBe(404);
    } finally {
      await svc.stop();
    }
  });
});

describe("locks", () => {
  test("a lock left by another machine is listed with who and when, and can be removed", async () => {
    const { svc, call } = await setup();
    try {
      const repo = await svc.repo("main");
      const old = new Date(Date.now() - 25 * 3600_000).toISOString(); // a day old: abandoned whatever the clocks
      await repo.putSealedAt("locks/aaaaaaaaaaaaaaaa", { time: old, exclusive: true, host: "old-server", pid: 4127, what: "prune" });
      await repo.putSealedAt("locks/bbbbbbbbbbbbbbbb", { time: new Date().toISOString(), exclusive: false, host: "laptop", pid: 77, what: "backup" });
      const l = (await call("GET", "/api/repos/main/locks")).locks;
      expect(l.map((x: any) => [x.id, x.host, x.pid, x.what, x.stale, x.ours])).toEqual([
        ["aaaaaaaaaaaaaaaa", "old-server", 4127, "prune", true, false],
        ["bbbbbbbbbbbbbbbb", "laptop", 77, "backup", false, false],
      ]);
      // prune waits for an exclusive lock: the old one alone would have been dropped; the fresh one blocks it
      expect((await call("POST", "/api/repos/main/prune?wait=1")).summary).toContain("busy");
      expect((await call("DELETE", "/api/repos/main/locks/bbbbbbbbbbbbbbbb")).lock).toMatchObject({ host: "laptop", what: "backup" });
      expect((await call("DELETE", "/api/repos/main/locks/bbbbbbbbbbbbbbbb")).http).toBe(404);
      expect((await call("DELETE", "/api/repos/main/locks/..%2Fconfig")).http).toBeGreaterThanOrEqual(400);
      expect((await call("POST", "/api/repos/main/prune?wait=1")).status).toBe("ok");
      expect((await call("GET", "/api/repos/main/locks")).locks).toEqual([]);
    } finally {
      await svc.stop();
    }
  });
});
