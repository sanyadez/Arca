// WebDAV storage: the backend against a small fake server (moves into place, no MOVE, no Range, retries with
// Retry-After, a full disk, a refused login, TLS pinned by CA or fingerprint), a whole repository life on it, and the
// restore test telling "the storage failed" from damage.
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openBackend } from "../src/backends";
import { WebdavBackend, WebdavError, normFingerprint, parseMultistatus, parseWebdavUrl, webdavUrl } from "../src/backends/webdav";
import { NotFoundError, TruncatedError, type Backend } from "../src/backends/types";
import { backup } from "../src/core/backup";
import { check, forget, prune } from "../src/core/maintenance";
import { Repository } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";
import { fakeDav } from "./davserver";

afterAll(cleanup);

const dav = (o: Parameters<typeof fakeDav>[0] = {}) => fakeDav({ user: "arca", pass: "dav-secret", root: "/remote.php/dav/files/arca/my backups/", ...o });
const open = (d: ReturnType<typeof fakeDav>, o: Partial<ConstructorParameters<typeof WebdavBackend>[0]> = {}) =>
  new WebdavBackend({ base: d.base, username: "arca", password: "dav-secret", maxRetryAfterMs: 50, ...o });

describe("WebDAV addresses", () => {
  test("parse and print; a login in the address is refused", () => {
    expect(parseWebdavUrl("webdav://cloud.example.com/remote.php/dav/files/me/arca")).toEqual({ base: "https://cloud.example.com/remote.php/dav/files/me/arca/" });
    expect(parseWebdavUrl("webdav+http://nas.lan:5005/backup/")).toEqual({ base: "http://nas.lan:5005/backup/" });
    expect(parseWebdavUrl(`webdav://nas.lan/x?fingerprint=${"ab".repeat(32)}`).fingerprint).toBe(Array(32).fill("AB").join(":"));
    expect(() => parseWebdavUrl("webdav://me:pw@nas.lan/x")).toThrow(/credentials/);
    expect(() => webdavUrl("https://me:pw@nas.lan/x")).toThrow(/credentials/);
    expect(webdavUrl("http://nas.lan:5005/backup/")).toBe("webdav+http://nas.lan:5005/backup");
    expect(webdavUrl("https://cloud.example.com/a b")).toBe("webdav://cloud.example.com/a%20b");
    expect(() => normFingerprint("12:34")).toThrow(/64 hex/);
  });

  test("the login comes from the options or ARCA_WEBDAV_*, never shows in the label", () => {
    const b = openBackend("webdav+http://nas.lan/backup", { webdav: { username: "u", password: "very-secret" } }) as WebdavBackend;
    expect(b).toBeInstanceOf(WebdavBackend);
    expect(b.label).toBe("webdav+http://nas.lan/backup");
    expect(JSON.stringify(b.label)).not.toContain("very-secret");
  });

  test("multistatus with other prefixes, absolute hrefs and a 404 propstat", () => {
    const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>https://x/dav/a%20b/</d:href><d:propstat><d:prop><d:resourcetype><d:collection /></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/dav/a%20b/f&amp;1</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>`;
    expect(parseMultistatus(xml)).toEqual([
      { href: "https://x/dav/a%20b/", collection: true, size: 0, mtime: 0 },
      { href: "/dav/a%20b/f&1", collection: false, size: 12, mtime: 0 },
    ]);
  });
});

describe("WebDAV backend on a fake server", () => {
  test("put moves a temporary file into place; get, ranged get, list, exists, delete, quota", async () => {
    const d = dav({ quota: 10_000 });
    try {
      const b = open(d);
      for (let i = 0; i < 5; i++) await b.put(`data/0${i}/f${i}`, new Uint8Array([i, 1, 2, 3, 4]));
      await b.put("snapshots/s1", new Uint8Array([9]));
      expect(d.calls.filter((c) => c.startsWith("MOVE")).length).toBe(6);
      expect([...d.files.keys()].some((k) => k.includes(".arca-tmp-"))).toBe(false);
      expect(await b.get("data/02/f2")).toEqual(new Uint8Array([2, 1, 2, 3, 4]));
      expect(await b.get("data/02/f2", { offset: 1, length: 3 })).toEqual(new Uint8Array([1, 2, 3]));
      expect(b.ranged).toBe(true);
      await expect(b.get("data/02/f2", { offset: 3, length: 4 })).rejects.toBeInstanceOf(TruncatedError);
      await expect(b.get("data/02/f2", { offset: 9, length: 1 })).rejects.toBeInstanceOf(TruncatedError);
      const list = await b.list("data");
      expect(list.map((f) => f.name).sort()).toEqual(["data/00/f0", "data/01/f1", "data/02/f2", "data/03/f3", "data/04/f4"]);
      expect(list.every((f) => f.size === 5)).toBe(true);
      expect(await b.list("nothing")).toEqual([]);
      expect(await b.exists("data/00/f0")).toBe(true);
      expect(await b.exists("data/00/zz")).toBe(false);
      await expect(b.get("data/00/zz")).rejects.toBeInstanceOf(NotFoundError);
      await b.delete("data/00/f0");
      await b.delete("data/00/f0"); // twice is fine
      expect(await b.exists("data/00/f0")).toBe(false);
      expect(await b.usage()).toEqual({ total: 10_000, used: 21 });
      await expect(b.put("../escape", new Uint8Array())).rejects.toThrow(/Invalid storage path/);
      // A same-name write (a lock refreshed) replaces the file.
      await b.put("snapshots/s1", new Uint8Array([7, 7]));
      expect(await b.get("snapshots/s1")).toEqual(new Uint8Array([7, 7]));
    } finally {
      d.server.stop(true);
    }
  });

  test("a repository folder that is not there yet is created on the first write, at the top or below", async () => {
    const d = dav();
    try {
      const top = new WebdavBackend({ base: `${d.base}fresh/`, username: "arca", password: "dav-secret" });
      await top.put(".arca-test", new Uint8Array([1]));
      expect(d.dirs.has("fresh")).toBe(true);
      const nested = new WebdavBackend({ base: `${d.base}other/`, username: "arca", password: "dav-secret" });
      await nested.put("data/ab/x", new Uint8Array([2]));
      expect(await nested.get("data/ab/x")).toEqual(new Uint8Array([2]));
      const deep = await new WebdavBackend({ base: `${d.base}no/such/`, username: "arca", password: "dav-secret" }).put("config", new Uint8Array([3])).catch((e) => e);
      expect(deep).toBeInstanceOf(WebdavError);
      expect(deep.message).toContain("does not exist");
    } finally {
      d.server.stop(true);
    }
  });

  test("an answer that breaks off is tried again: a cut GET body, a listing without its end", async () => {
    const d = dav();
    try {
      const b = open(d);
      await b.put("data/aa/p1", new Uint8Array(1000).fill(7));
      d.opts.cutGet = 2;
      expect(await b.get("data/aa/p1")).toEqual(new Uint8Array(1000).fill(7));
      expect(d.opts.cutGet).toBe(0);
      d.opts.cutList = 2;
      expect((await b.list("data")).map((f) => f.name)).toEqual(["data/aa/p1"]);
      // Never whole: an error, not a shorter list or a short file.
      d.opts.cutList = 99;
      expect(await open(d, { attempts: 2 }).list("data").catch((e) => e)).toMatchObject({ name: "WebdavError", kind: "network" });
      d.opts.cutList = 0;
      d.opts.cutGet = 99;
      expect(await open(d, { attempts: 2 }).get("data/aa/p1").catch((e) => e)).toMatchObject({ name: "WebdavError", kind: "network" });
    } finally {
      d.server.stop(true);
    }
  });

  test("listing: %7E and ~ are the same path; hrefs outside the address or no folder itself are an error, not an empty list", async () => {
    const d = dav({ root: "/~arca/dav/", encodeTilde: true });
    try {
      const b = open(d);
      await b.put("snapshots/s1", new Uint8Array([1]));
      expect((await b.list("snapshots")).map((f) => f.name)).toEqual(["snapshots/s1"]);
      d.opts.hrefRoot = "/other/";
      const e = await b.list("snapshots").catch((x) => x);
      expect(e).toBeInstanceOf(WebdavError);
      expect(e.message).toContain("proxy");
    } finally {
      d.server.stop(true);
    }
  });

  test("a subfolder the parent lists but that answers 404 is an error; one really deleted meanwhile is skipped", async () => {
    const d = dav();
    try {
      const b = open(d);
      await b.put("data/aa/p1", new Uint8Array([1]));
      await b.put("data/bb/p2", new Uint8Array([2]));
      d.opts.lying404 = ["data/bb"];
      expect(await b.list("data").catch((e) => e)).toMatchObject({ name: "WebdavError", http: 404 });
      d.opts.lying404 = [];
      expect((await b.list("data")).length).toBe(2);
      // the top folder missing is just "nothing there yet"
      expect(await b.list("index")).toEqual([]);
    } finally {
      d.server.stop(true);
    }
  });

  test("MOVE refused by a TLS proxy (502 different scheme): written in place with the size read back, no 5 retries", async () => {
    const d = dav({ moveProxy502: true });
    try {
      const b = open(d);
      await b.put("data/aa/p1", new Uint8Array([1, 2, 3]));
      expect(d.calls.filter((c) => c.startsWith("MOVE")).length).toBe(1);
      expect(b.writesInPlace).toBe(true);
      expect(await b.get("data/aa/p1")).toEqual(new Uint8Array([1, 2, 3]));
      expect([...d.files.keys()].some((k) => k.includes(".arca-tmp-"))).toBe(false);
    } finally {
      d.server.stop(true);
    }
  });

  test("a cut-off upload leaves only a temporary name, which is never listed", async () => {
    const d = dav();
    try {
      const b = open(d);
      await b.put("data/ab/whole", new Uint8Array(10));
      // what a PUT cut off before its MOVE leaves behind
      d.files.set("data/ab/.arca-tmp-0123456789ab-half", { data: new Uint8Array(3), mtime: Date.now() });
      d.files.set("data/ab/.arca-tmp-0123456789ab-old", { data: new Uint8Array(3), mtime: Date.now() - 2 * 86_400_000 });
      expect((await b.list("data")).map((f) => f.name)).toEqual(["data/ab/whole"]);
      expect(d.files.has("data/ab/.arca-tmp-0123456789ab-old")).toBe(false); // a day old: cleaned up
      expect(d.files.has("data/ab/.arca-tmp-0123456789ab-half")).toBe(true); // may still be uploading
    } finally {
      d.server.stop(true);
    }
  });

  test("a server without MOVE: written in place, the size read back", async () => {
    const d = dav({ noMove: true });
    try {
      const b = open(d);
      await b.put("data/00/a", new Uint8Array([1, 2, 3]));
      await b.put("data/00/b", new Uint8Array([4]));
      expect(await b.get("data/00/a")).toEqual(new Uint8Array([1, 2, 3]));
      expect(d.calls.filter((c) => c.startsWith("MOVE")).length).toBe(1); // asked once, then not again
      expect([...d.files.keys()].sort()).toEqual(["data/00/a", "data/00/b"]);
    } finally {
      d.server.stop(true);
    }
  });

  test("a server without Range: the whole file comes back (200), the part is cut out; not damage", async () => {
    const d = dav({ noRange: true });
    try {
      const b = open(d);
      await b.put("data/00/a", new Uint8Array([0, 1, 2, 3, 4, 5]));
      expect(await b.get("data/00/a", { offset: 2, length: 3 })).toEqual(new Uint8Array([2, 3, 4]));
      expect(b.ranged).toBe(false);
      await expect(b.get("data/00/a", { offset: 4, length: 5 })).rejects.toBeInstanceOf(TruncatedError);
    } finally {
      d.server.stop(true);
    }
  });

  test("503 and 429 are retried after Retry-After; a full disk, a wrong login and no server are not damage", async () => {
    const d = dav({ flaky: 2, retryAfter: "0" });
    try {
      const b = open(d);
      await b.put("data/00/a", new Uint8Array([1]));
      expect(await b.get("data/00/a")).toEqual(new Uint8Array([1]));

      // Retry-After as a date in the past is "now"; more 503s than attempts is an error, not NotFound.
      d.setFlaky(10);
      d.opts.retryAfter = new Date(Date.now() - 1000).toUTCString();
      const e1 = await open(d, { attempts: 3 }).get("data/00/a").catch((e) => e);
      expect(e1).toBeInstanceOf(WebdavError);
      expect(e1.http).toBe(503);
      d.setFlaky(0);

      d.opts.full = true;
      const e2 = await b.put("data/00/b", new Uint8Array([1])).catch((e) => e);
      expect(e2).toMatchObject({ name: "WebdavError", kind: "full", http: 507 });
      d.opts.full = false;

      const e3 = await open(d, { password: "wrong" }).list("data").catch((e) => e);
      expect(e3).toMatchObject({ name: "WebdavError", kind: "auth", http: 401 });
      expect(String(e3.message)).not.toContain("wrong");
    } finally {
      d.server.stop(true);
    }
    const gone = await new WebdavBackend({ base: "http://127.0.0.1:9/dav/", attempts: 2, maxRetryAfterMs: 10 }).exists("config").catch((e) => e);
    expect(gone).toMatchObject({ name: "WebdavError", kind: "network" });
  });

  test("a whole repository: backups, restore with verify, check --read-data, forget and prune", async () => {
    const d = dav();
    try {
      await repositoryLife(open(d));
      expect([...d.files.keys()].some((k) => k.startsWith("data/"))).toBe(true);
      expect([...d.files.keys()].some((k) => k.startsWith("locks/"))).toBe(false); // released
    } finally {
      d.server.stop(true);
    }
  });
});

describe("WebDAV over TLS with the server's own certificate", () => {
  const certs = async () => {
    const dir = await tmp();
    const r = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-subj", "/CN=nas.local"], { stderr: "ignore" });
    if (r.exitCode !== 0) return null;
    const fp = Bun.spawnSync(["openssl", "x509", "-in", join(dir, "cert.pem"), "-noout", "-fingerprint", "-sha256"]).stdout.toString().split("=")[1]!.trim();
    return { cert: await Bun.file(join(dir, "cert.pem")).text(), key: await Bun.file(join(dir, "key.pem")).text(), fp };
  };

  test("refused without a pin; works pinned by CA or by fingerprint; a wrong fingerprint is refused", async () => {
    const c = await certs();
    if (!c) return; // no openssl here
    const d = dav({ tls: { cert: c.cert, key: c.key } });
    try {
      const plain = await open(d).exists("config").catch((e) => e);
      expect(plain).toMatchObject({ name: "WebdavError", kind: "tls" });
      // A CA checks the name as usual: the certificate names nas.local, not 127.0.0.1. A fingerprint stands for the name.
      expect(await open(d, { ca: c.cert }).exists("config").catch((e) => e)).toMatchObject({ kind: "tls" });
      const byFp = open(d, { fingerprint: c.fp });
      await byFp.put("config", new Uint8Array([1]));
      expect(await byFp.exists("config")).toBe(true);
      const wrong = await open(d, { fingerprint: "00".repeat(32) }).exists("config").catch((e) => e);
      expect(wrong).toMatchObject({ name: "WebdavError", kind: "tls" });
      expect(wrong.message).toContain(c.fp);
    } finally {
      d.server.stop(true);
    }
  });

  test("Edit connection: a certificate that does not match comes back as in Add repository, with the pinned one beside it", async () => {
    const c = await certs();
    if (!c) return;
    const d = dav({ tls: { cert: c.cert, key: c.key } });
    const { Service } = await import("../src/server/service");
    const admin = await import("../src/server/admin");
    const repoadmin = await import("../src/server/repoadmin");
    const { ConfigStore } = await import("../src/server/configstore");
    const { loadConfig } = await import("../src/server/config");
    const { RunsDb } = await import("../src/server/db");
    const dir = await tmp();
    const cfgPath = join(dir, "config.json");
    await Bun.write(cfgPath, JSON.stringify({ dataDir: join(dir, "data"), tokens: [], repos: {}, sources: {} }));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    try {
      const body = { type: "webdav", address: d.base, username: "arca", password: "dav-secret", fingerprint: c.fp };
      await admin.createRepo(svc, { ...body, davUsername: "arca", davPassword: "dav-secret", name: "nas", password: "a long test password", create: true });
      // the pinned fingerprint no longer matches what the server sends (a renewed certificate, or someone in between)
      const pinned = "00".repeat(32).replace(/(..)(?!$)/g, "$1:").toUpperCase();
      const r: any = await repoadmin.testConnection(svc, "nas", { ...body, password: "", fingerprint: pinned });
      expect(r).toMatchObject({ reachable: false, davError: { kind: "tls", field: "certificate" }, certificate: { fingerprint: c.fp }, pinned });
      // Add repository says the same about a changed certificate
      expect(await admin.testStorage("", { ...body, fingerprint: pinned })).toMatchObject({ davError: { kind: "tls" }, certificate: { fingerprint: c.fp }, pinned });
      // The saved password is not sent over plain http on the same host, nor with the pin removed: typed again, it is.
      const refused = (b: any) => repoadmin.testConnection(svc, "nas", b).then(() => null, (e: any) => [e.status, e.message]);
      expect(await refused({ ...body, address: d.base.replace("https://", "http://"), password: "", fingerprint: "" })).toEqual([400, expect.stringContaining("plain http")]);
      expect(await refused({ ...body, password: "", fingerprint: "", keepCa: false })).toEqual([400, expect.stringContaining("pinned certificate is removed")]);
      expect(await refused({ ...body, password: "", fingerprint: "" })).toEqual([400, expect.stringContaining("pinned certificate is removed")]);
      expect(await refused({ ...body, password: "" })).toBeNull();
      expect(await refused({ ...body, fingerprint: "" })).toBeNull(); // a typed password: the user chose this
      // The kit prints the fingerprint in the address: a new pin is no longer "saved"; the same pin written another way is
      admin.setRecoveryState(svc, { saved: { nas: true } });
      const same = await repoadmin.updateConnection(svc, "nas", { ...body, fingerprint: c.fp.replace(/:/g, "").toLowerCase() });
      expect(same.kitChanged).toBe(false);
      expect(admin.setRecoveryState(svc, {}).saved.nas).toBe(true);
      // a renewed certificate: the new fingerprint is what the kit must print (as is a CA instead of a fingerprint)
      const url = "webdav://nas.lan/arca";
      expect(repoadmin.kitDiffers({ url, webdav: { fingerprint: "AB:CD" } }, { url, webdav: { fingerprint: "EF:01" } }, false)).toBe(true);
      expect(repoadmin.kitDiffers({ url, webdav: { fingerprint: "AB:CD" } }, { url, webdav: { fingerprint: "ab:cd" } }, false)).toBe(false);
      expect(repoadmin.kitDiffers({ url, webdav: { fingerprint: "AB:CD" } }, { url, webdav: { caFile: "/x/ca.pem" } }, true)).toBe(true);
      expect(repoadmin.kitDiffers({ url, webdav: { caFile: "/x/ca.pem" } }, { url, webdav: { caFile: "/x/ca2.pem" } }, true)).toBe(true);
      expect(repoadmin.kitDiffers({ url, webdav: { caFile: "/x/ca.pem" } }, { url, webdav: { caFile: "/x/ca.pem" } }, false)).toBe(false);
    } finally {
      await svc.stop();
      d.server.stop(true);
    }
  });

  test("a network failure while reading the certificate is not remembered: the next request reads it again", async () => {
    const c = await certs();
    if (!c) return;
    const d0 = dav({ tls: { cert: c.cert, key: c.key } });
    const port = Number(d0.server.port);
    d0.server.stop(true);
    const b = new WebdavBackend({ base: d0.base, username: "arca", password: "dav-secret", fingerprint: c.fp, attempts: 1 });
    expect(await b.exists("config").catch((e) => e)).toMatchObject({ name: "WebdavError", kind: "network" });
    const d = dav({ tls: { cert: c.cert, key: c.key }, port });
    try {
      await b.put("config", new Uint8Array([1]));
      expect(await b.exists("config")).toBe(true);
    } finally {
      d.server.stop(true);
    }
  });
});

/** Init, two backups, restore with verify, full check, forget the first snapshot and prune. */
async function repositoryLife(backend: Backend) {
  const src = await tmp();
  await makeTree(src, 7);
  const repo = await Repository.init(backend, "test-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  const first = await backup(repo, { root: src, source: "docs" });
  await Bun.write(join(src, "new.txt"), "a file added later\n".repeat(100));
  const second = await backup(repo, { root: src, source: "docs" });

  const again = await Repository.open(backend, "test-pass");
  const out = await tmp();
  const r = await restore(again, second.snapshot.tree, out, { verify: true });
  expect(r.errors).toEqual([]);
  expect(r.verified).toBe(r.files);

  const c = await check(again, { readData: 1 });
  expect(c.errors).toEqual([]);
  expect(c.packsRead).toBe(c.packs);

  const f = await forget(again, { last: 1 });
  expect(f.removed).toEqual([first.id]);
  await prune(again);
  expect((await check(again, { readData: 1 })).errors).toEqual([]);
}

describe("WebDAV failures are not damage", () => {
  test("a restore test stopped by a full disk, a refused login or a dead server is not finished, not damaged", async () => {
    const { RestoreTestIncomplete, damageOf, testSnapshot } = await import("../src/core/restoretest");
    for (const e of [new WebdavError("x", "network"), new WebdavError("x", "auth", 401), new WebdavError("x", "full", 507), new WebdavError("x", "tls")]) expect(damageOf(e)).toBeNull();
    expect(damageOf(new NotFoundError("data/x"))).toBe("missing");
    expect(damageOf(new TruncatedError("data/x"))).toBe("damaged");

    const d = dav();
    try {
      const src = await tmp();
      await makeTree(src, 3);
      const repo = await Repository.init(open(d), "test-pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
      const b = await backup(repo, { root: src, source: "docs" });
      for (const fault of ["login", "busy"] as const) {
        const again = await Repository.open(open(d, { attempts: 2 }), "test-pass");
        if (fault === "login") d.opts.pass = "changed";
        else d.setFlaky(1000);
        const out = await tmp();
        const err = await testSnapshot(again, { id: b.id, source: "docs", time: b.snapshot.time, tree: b.snapshot.tree }, out, { files: 50, maxBytes: 1 << 30, seed: 1, owners: false }).catch((e) => e);
        expect(err).toBeInstanceOf(RestoreTestIncomplete);
        d.opts.pass = "dav-secret";
        d.setFlaky(0);
      }
    } finally {
      d.server.stop(true);
    }
  }, 30_000);
});

describe("admin API: WebDAV connection test, a new repository, a new address, the recovery kit", () => {
  test("test, create with the login in a file, edit the connection, recovery address", async () => {
    const d = dav();
    const { Service } = await import("../src/server/service");
    const admin = await import("../src/server/admin");
    const repoadmin = await import("../src/server/repoadmin");
    const { ConfigStore } = await import("../src/server/configstore");
    const { loadConfig } = await import("../src/server/config");
    const { RunsDb } = await import("../src/server/db");
    const { stat } = await import("node:fs/promises");
    const dir = await tmp();
    const cfgPath = join(dir, "config.json");
    await Bun.write(cfgPath, JSON.stringify({ dataDir: join(dir, "data"), tokens: [], repos: {}, sources: {} }));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    const address = d.base;
    try {
      const body = { type: "webdav", address, username: "arca", password: "dav-secret" };
      const ok = await admin.testStorage("", body);
      expect(ok).toMatchObject({ reachable: true, isRepo: false, empty: true, insecure: true, url: d.url.replace(/ /g, "%20") });
      expect([...d.files.keys()]).toEqual([]); // the test file is gone

      const bad = await admin.testStorage("", { ...body, password: "wrong" });
      expect(bad).toMatchObject({ reachable: false, davError: { kind: "auth", http: 401, field: "password", op: "write" } });
      expect(JSON.stringify(bad)).not.toContain("wrong");
      d.opts.full = true;
      expect(await admin.testStorage("", body)).toMatchObject({ reachable: false, davError: { kind: "full", http: 507 } });
      d.opts.full = false;
      expect(await admin.testStorage("", { ...body, address: `http://arca:pw@127.0.0.1:${d.server.port}/x` })).toMatchObject({ reachable: false, error: expect.stringContaining("login") });

      const r = await admin.createRepo(svc, { type: "webdav", address, davUsername: "arca", davPassword: "dav-secret", name: "cloud", password: "a long test password", create: true });
      expect(r).toMatchObject({ name: "cloud", created: true });
      const saved = JSON.parse(await Bun.file(cfgPath).text()).repos.cloud;
      expect(saved.url).toBe(d.url.replace(/ /g, "%20"));
      expect(JSON.stringify(saved)).not.toContain("dav-secret");
      expect(JSON.parse(await Bun.file(saved.webdav.keysFile).text())).toEqual({ username: "arca", password: "dav-secret" });
      expect((await stat(saved.webdav.keysFile)).mode & 0o777).toBe(0o600);
      expect((await svc.repo("cloud")).backend.label).toBe(saved.url);

      // The form gets the address and the user, never the password.
      const conn = await repoadmin.repoConnection(svc, "cloud");
      expect(conn).toMatchObject({ type: "webdav", username: "arca", passwordSet: true, fingerprint: "", caSet: false });
      expect(JSON.stringify(conn)).not.toContain("dav-secret");
      // Another host gets no saved password: a blank one there is refused before anything is sent.
      const seen: string[] = [];
      const other = Bun.serve({ port: 0, fetch: (req) => (seen.push(req.headers.get("authorization") ?? ""), new Response("", { status: 401 })) });
      try {
        const e = await repoadmin.testConnection(svc, "cloud", { type: "webdav", address: `http://127.0.0.1:${other.port}/dav`, username: "arca", password: "" }).catch((x) => x);
        expect([e?.status, e?.message]).toEqual([400, expect.stringContaining("password again")]);
        expect(seen).toEqual([]);
      } finally {
        other.stop(true);
      }
      // The same storage under another name, with the password typed again.
      admin.setRecoveryState(svc, { saved: { cloud: true } });
      const moved = await repoadmin.updateConnection(svc, "cloud", { type: "webdav", address: address.replace("127.0.0.1", "localhost"), username: "arca", password: "dav-secret" });
      expect(moved.url).toContain("localhost");
      // the printed sheet shows the old address: no longer counted as saved
      expect(moved.kitChanged).toBe(true);
      expect(admin.setRecoveryState(svc, {}).saved.cloud).toBe(false);
      const now = JSON.parse(await Bun.file(cfgPath).text()).repos.cloud;
      expect(now.webdav.keysFile).not.toBe(saved.webdav.keysFile);
      expect(await Bun.file(saved.webdav.keysFile).exists()).toBe(false);

      const kit = await admin.recoveryInfo(svc);
      expect(kit.repos[0]).toMatchObject({ name: "cloud", url: now.url, webdav: { ca: false } });
      expect(JSON.stringify(kit)).not.toContain("dav-secret");
      // what MCP and the UI list
      expect(JSON.stringify(svc.reposInfo())).not.toContain("dav-secret");
    } finally {
      await svc.stop();
      d.server.stop(true);
    }
  }, 30_000);
});

// A real server: ARCA_WEBDAV_TEST=1 ARCA_WEBDAV_URL=webdav://host/folder ARCA_WEBDAV_USER=… ARCA_WEBDAV_PASSWORD=…
// [ARCA_WEBDAV_FINGERPRINT=…]. Works in a fresh subfolder and removes it afterwards.
const liveDav = process.env.ARCA_WEBDAV_TEST === "1" && process.env.ARCA_WEBDAV_URL;
describe.skipIf(!liveDav)("WebDAV on a real server (ARCA_WEBDAV_TEST=1)", () => {
  test("a whole repository in a fresh folder; quota; the pinned certificate; removed afterwards", async () => {
    const sub = `arca-test-${Date.now().toString(36)}`;
    const url = `${process.env.ARCA_WEBDAV_URL!.replace(/\/$/, "")}/${sub}`;
    const fingerprint = process.env.ARCA_WEBDAV_FINGERPRINT;
    const b = openBackend(url, { webdav: { fingerprint } }) as WebdavBackend;
    const top = openBackend(process.env.ARCA_WEBDAV_URL!, { webdav: { fingerprint } }) as WebdavBackend;
    try {
      await repositoryLife(b);
      expect((await b.list("data")).length).toBeGreaterThan(0);
      expect((await b.list("data")).some((f) => f.name.includes(".arca-tmp-"))).toBe(false);
      // Range on a real file
      const f = (await b.list("data"))[0]!;
      expect((await b.get(f.name, { offset: 1, length: 10 })).length).toBe(10);
      if (fingerprint) {
        const wrong = await (openBackend(url, { webdav: { fingerprint: "00".repeat(32) } }) as WebdavBackend).exists("config").catch((e) => e);
        expect(wrong).toMatchObject({ name: "WebdavError", kind: "tls" });
      }
      const bad = await (openBackend(url, { webdav: { fingerprint, password: "wrong" } }) as WebdavBackend).exists("config").catch((e) => e);
      expect(bad).toMatchObject({ name: "WebdavError", kind: "auth" });
    } finally {
      // remove the folder (a collection DELETE is recursive)
      const all = [...(await b.list("data").catch(() => [])), ...(await b.list("index").catch(() => [])), ...(await b.list("snapshots").catch(() => [])), ...(await b.list("keys").catch(() => []))];
      for (const x of all) await b.delete(x.name).catch(() => {});
      await top.delete(sub).catch(() => {});
    }
  }, 120_000);
});
