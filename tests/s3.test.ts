// S3 storage: the backend against a small fake S3 server (path-style, ListObjectsV2 with pagination), a whole
// repository life (backup, restore with verify, check --read-data, forget + prune) on it, the connection test of the
// admin API, and the same life on a real MinIO when ARCA_S3_TEST=1 and S3_* variables are set.
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openBackend } from "../src/backends";
import { S3Backend, parseS3Url, s3Url } from "../src/backends/s3";
import { NotFoundError, type Backend } from "../src/backends/types";
import { backup } from "../src/core/backup";
import { check, forget, prune } from "../src/core/maintenance";
import { Repository } from "../src/core/repo";
import { restore } from "../src/core/restore";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

afterAll(cleanup);

/** In-memory S3: objects by "bucket/key"; a wrong secret answers SignatureDoesNotMatch like real S3. */
function fakeS3(o: { page?: number; versioning?: "Enabled" | "Suspended"; lock?: string; denySettings?: boolean; wantMd5?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const withMd5: string[] = [];
  const xml = (status: number, body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "Content-Type": "application/xml" } });
  const error = (status: number, code: string) => xml(status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const [bucket, ...rest] = u.pathname.slice(1).split("/").map(decodeURIComponent);
      const key = rest.join("/");
      calls.push(`${req.method} ${key || "?" + u.searchParams.toString()}`);
      if (/Credential=wrong-key\//.test(req.headers.get("authorization") ?? "")) return error(403, "InvalidAccessKeyId");
      if (bucket !== "bkt") return error(404, "NoSuchBucket");
      const id = `${bucket}/${key}`;
      // bucket settings: versioning and object lock (a key without the right gets AccessDenied)
      if (req.method === "GET" && !key && (u.searchParams.has("versioning") || u.searchParams.has("object-lock"))) {
        if (!/^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/.test(req.headers.get("authorization") ?? ""))
          return error(403, "SignatureDoesNotMatch");
        if (o.denySettings) return error(403, "AccessDenied");
        if (u.searchParams.has("versioning")) return xml(200, `<VersioningConfiguration>${o.versioning ? `<Status>${o.versioning}</Status>` : ""}</VersioningConfiguration>`);
        return o.lock ? xml(200, `<ObjectLockConfiguration>${o.lock}</ObjectLockConfiguration>`) : error(404, "ObjectLockConfigurationNotFoundError");
      }
      if (req.method === "PUT") {
        const body = new Uint8Array(await req.arrayBuffer());
        // What AWS answers for a bucket with object lock.
        const md5 = req.headers.get("content-md5");
        if (o.wantMd5 && !md5) return xml(400, "<Error><Code>InvalidRequest</Code><Message>Content-MD5 OR x-amz-checksum- HTTP header is required for Put Object requests with Object Lock parameters</Message></Error>");
        if (md5) {
          if (md5 !== new Bun.CryptoHasher("md5").update(body).digest("base64")) return error(400, "BadDigest");
          if (!/SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date,/.test(req.headers.get("authorization") ?? "") || req.headers.get("x-amz-content-sha256") !== new Bun.CryptoHasher("sha256").update(body).digest("hex")) return error(403, "SignatureDoesNotMatch");
          withMd5.push(key);
        }
        objects.set(id, body);
        return new Response(null, { status: 200, headers: { ETag: '"x"' } });
      }
      if (req.method === "DELETE") {
        objects.delete(id);
        return new Response(null, { status: 204 });
      }
      if ((req.method === "GET" || req.method === "HEAD") && key) {
        const data = objects.get(id);
        if (!data) return req.method === "HEAD" ? new Response(null, { status: 404 }) : error(404, "NoSuchKey");
        const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
        if (r) {
          const part = data.slice(Number(r[1]), Number(r[2]) + 1);
          return new Response(req.method === "HEAD" ? null : part, { status: 206, headers: { "Content-Length": String(part.length), "Content-Range": `bytes ${r[1]}-${Number(r[1]) + part.length - 1}/${data.length}` } });
        }
        return new Response(req.method === "HEAD" ? null : data, { status: 200, headers: { "Content-Length": String(data.length) } });
      }
      if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const max = Math.min(Number(u.searchParams.get("max-keys") ?? 1000), o.page ?? 1000);
        const start = Number(u.searchParams.get("continuation-token") ?? 0);
        const keys = [...objects.keys()].filter((k) => k.startsWith(`bkt/${prefix}`)).map((k) => k.slice(4)).sort();
        const page = keys.slice(start, start + max);
        const more = start + max < keys.length;
        return xml(
          200,
          `<ListBucketResult><Name>bkt</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${more}</IsTruncated>` +
            (more ? `<NextContinuationToken>${start + max}</NextContinuationToken>` : "") +
            page.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(`bkt/${k}`)!.length}</Size></Contents>`).join("") +
            `</ListBucketResult>`,
        );
      }
      return error(400, "NotImplemented");
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  const backend = (prefix = "vault", accessKeyId = "test-key") =>
    new S3Backend({ endpoint, bucket: "bkt", prefix, pathStyle: true, region: "us-east-1", accessKeyId, secretAccessKey: "test-secret" });
  return { server, endpoint, objects, calls, withMd5, backend };
}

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
  expect(await Bun.file(join(out, "new.txt")).text()).toContain("added later");

  const c = await check(again, { readData: 1 });
  expect(c.errors).toEqual([]);
  expect(c.packsRead).toBe(c.packs);

  const f = await forget(again, { last: 1 });
  expect(f.removed).toEqual([first.id]);
  const p = await prune(again);
  expect(p.dryRun).toBe(false);
  expect((await check(again, { readData: 1 })).errors).toEqual([]);
  return { repo: again, first, second };
}

describe("S3 addresses", () => {
  test("parse and print", () => {
    expect(parseS3Url("s3://s3.eu-central-003.backblazeb2.com/arca-offsite/vault")).toEqual({
      endpoint: "https://s3.eu-central-003.backblazeb2.com",
      bucket: "arca-offsite",
      prefix: "vault",
    });
    expect(parseS3Url("s3+http://minio.lan:9000/bkt/a/b/?region=eu-1&path-style=1")).toEqual({
      endpoint: "http://minio.lan:9000",
      bucket: "bkt",
      prefix: "a/b",
      region: "eu-1",
      pathStyle: true,
    });
    expect(parseS3Url("s3://host/bkt").prefix).toBe("");
    expect(() => parseS3Url("s3://host")).toThrow(/Invalid S3 address/);
    expect(s3Url({ endpoint: "http://minio.lan:9000", bucket: "bkt", prefix: "vault" })).toBe("s3+http://minio.lan:9000/bkt/vault");
    expect(s3Url({ endpoint: "s3.example.com", bucket: "bkt", prefix: "" })).toBe("s3://s3.example.com/bkt");
  });

  test("openBackend needs keys: from the options or AWS_* variables", () => {
    const keep = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    try {
      expect(() => openBackend("s3://host/bkt")).toThrow(/keys are missing/);
      expect(openBackend("s3://host/bkt/p", { s3: { accessKeyId: "a", secretAccessKey: "b" } }).label).toBe("s3://host/bkt/p");
    } finally {
      if (keep.id) process.env.AWS_ACCESS_KEY_ID = keep.id;
      if (keep.secret) process.env.AWS_SECRET_ACCESS_KEY = keep.secret;
    }
  });
});

describe("S3 backend on a fake server", () => {
  test("put, get, ranged get, list with pages, exists, delete; keys live under the prefix", async () => {
    const s3 = fakeS3({ page: 2 });
    try {
      const b = s3.backend();
      for (let i = 0; i < 5; i++) await b.put(`data/0${i}/f${i}`, new Uint8Array([i, 1, 2, 3, 4]));
      await b.put("snapshots/s1", new Uint8Array([9]));
      expect([...s3.objects.keys()].every((k) => k.startsWith("bkt/vault/"))).toBe(true);
      expect(await b.get("data/02/f2")).toEqual(new Uint8Array([2, 1, 2, 3, 4]));
      expect(await b.get("data/02/f2", { offset: 1, length: 3 })).toEqual(new Uint8Array([1, 2, 3]));
      const list = await b.list("data");
      expect(list.map((f) => f.name).sort()).toEqual(["data/00/f0", "data/01/f1", "data/02/f2", "data/03/f3", "data/04/f4"]);
      expect(list.every((f) => f.size === 5)).toBe(true);
      expect(s3.calls.filter((c) => c.includes("list-type")).length).toBeGreaterThanOrEqual(3); // 5 keys, 2 per page
      expect(await b.list("nothing")).toEqual([]);
      expect(await b.exists("data/00/f0")).toBe(true);
      expect(await b.exists("data/00/zz")).toBe(false);
      await expect(b.get("data/00/zz")).rejects.toBeInstanceOf(NotFoundError);
      await b.delete("data/00/f0");
      await b.delete("data/00/f0"); // deleting twice is fine
      expect(await b.exists("data/00/f0")).toBe(false);
      expect(() => b.put("../escape", new Uint8Array())).toThrow(/Invalid storage path/);
    } finally {
      s3.server.stop(true);
    }
  });

  test("a whole repository: backups, restore with verify, check --read-data, forget and prune", async () => {
    const s3 = fakeS3({ page: 50 });
    try {
      await repositoryLife(s3.backend());
      expect([...s3.objects.keys()].some((k) => k.startsWith("bkt/vault/data/"))).toBe(true);
    } finally {
      s3.server.stop(true);
    }
  });

  test("object lock: every PUT carries Content-MD5, also when the key may not see the setting; other buckets go on as before", async () => {
    const lock = "<ObjectLockEnabled>Enabled</ObjectLockEnabled>";
    for (const o of [{ lock }, { denySettings: true }]) {
      const f = fakeS3({ ...o, wantMd5: true });
      try {
        await repositoryLife(f.backend("a vault (1)/+x"));
        expect(f.withMd5.length).toBe(f.calls.filter((c) => c.startsWith("PUT ")).length - ("lock" in o ? 0 : 1)); // the refused one
        expect(f.calls.filter((c) => c.startsWith("?object-lock") || c === "GET ?object-lock=").length).toBe(1);
        expect([...f.objects.keys()].every((k) => k.startsWith("bkt/a vault (1)/+x/"))).toBe(true);
        // A view into a larger buffer is sent as its own bytes.
        await f.backend().put("locks/v", new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4));
        expect([...f.objects.get("bkt/vault/locks/v")!]).toEqual([1, 2, 3]);
      } finally {
        f.server.stop(true);
      }
    }
    const plain = fakeS3();
    try {
      await plain.backend().put("locks/v", new Uint8Array([1]));
      expect(plain.withMd5).toEqual([]);
    } finally {
      plain.server.stop(true);
    }
  });

  test("errors carry the S3 code", async () => {
    const s3 = fakeS3();
    try {
      await expect(s3.backend("vault", "wrong-key").list("data")).rejects.toMatchObject({ code: "InvalidAccessKeyId" });
    } finally {
      s3.server.stop(true);
    }
  });
});

describe("S3 bucket protection: versioning and object lock", () => {
  test("read from the bucket settings; a key that may not read them gives unknown, not an error", async () => {
    const cases: [Parameters<typeof fakeS3>[0], unknown][] = [
      [{}, { versioning: "off", lock: "off" }],
      [{ versioning: "Enabled" }, { versioning: "enabled", lock: "off" }],
      [{ versioning: "Suspended" }, { versioning: "suspended", lock: "off" }],
      [
        { versioning: "Enabled", lock: "<ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>30</Days></DefaultRetention></Rule>" },
        { versioning: "enabled", lock: { mode: "GOVERNANCE", days: 30, years: null } },
      ],
      [{ versioning: "Enabled", lock: "<ObjectLockEnabled>Enabled</ObjectLockEnabled>" }, { versioning: "enabled", lock: { mode: null, days: null, years: null } }],
      [{ denySettings: true }, { versioning: "unknown", lock: "unknown" }],
    ];
    for (const [opts, want] of cases) {
      const s3 = fakeS3(opts);
      try {
        expect(await s3.backend().protection()).toEqual(want as any);
      } finally {
        s3.server.stop(true);
      }
    }
    // a server that does not answer at all: unknown too
    const gone = new S3Backend({ endpoint: "http://127.0.0.1:1", bucket: "bkt", prefix: "", pathStyle: true, accessKeyId: "k", secretAccessKey: "s" });
    expect(await gone.protection()).toEqual({ versioning: "unknown", lock: "unknown" });
  });

  test("prune says the space is freed later when the bucket keeps old versions", async () => {
    const { pruneResult } = await import("../src/server/service");
    const p = { bytesFreed: 5 * 1024 ** 2, packsDeleted: 3, packsRepacked: 1 };
    expect(pruneResult(p, { versioning: "off", lock: "off" }).summary).toBe("5.0 MiB freed (3 packs deleted, 1 repacked)");
    expect(pruneResult(p, null).summary).toBe("5.0 MiB freed (3 packs deleted, 1 repacked)");
    const kept = pruneResult(p, { versioning: "enabled", lock: "off" });
    expect(kept.summary).toBe("5.0 MiB to be freed later (3 packs deleted, 1 repacked); the bucket keeps old versions, so the space is freed when its lifecycle rule removes them");
    expect(kept.details).toMatchObject({ freedLater: true, protection: { versioning: "enabled" } });
    expect(pruneResult(p, { versioning: "unknown", lock: { mode: "COMPLIANCE", days: 7, years: null } }).details.freedLater).toBe(true);
    expect(pruneResult({ ...p, packsDeleted: 0 }, { versioning: "enabled", lock: "off" }).details.freedLater).toBe(true); // repacked packs are deleted too
    expect(pruneResult({ ...p, packsDeleted: 0, packsRepacked: 0 }, { versioning: "enabled", lock: "off" }).details.freedLater).toBe(false);
  });

  test("a whole repository life on a versioned bucket: prune does not fail, and the connection test and stats show it", async () => {
    const s3 = fakeS3({ versioning: "Enabled" });
    try {
      await repositoryLife(s3.backend("versioned"));
      const admin = await import("../src/server/admin");
      const body = { type: "s3", endpoint: s3.endpoint, bucket: "bkt", prefix: "versioned", pathStyle: true, accessKeyId: "test-key", secretAccessKey: "test-secret" };
      expect(await admin.testStorage("", body)).toMatchObject({ reachable: true, isRepo: true, protection: { versioning: "enabled", lock: "off" } });
    } finally {
      s3.server.stop(true);
    }
  });
});

describe("admin API: S3 connection test and a new repository", () => {
  test("write, read and delete a test object; then create a repository with its keys in a file", async () => {
    const s3 = fakeS3();
    const { Service } = await import("../src/server/service");
    const admin = await import("../src/server/admin");
    const { ConfigStore } = await import("../src/server/configstore");
    const { loadConfig } = await import("../src/server/config");
    const { RunsDb } = await import("../src/server/db");
    const dir = await tmp();
    const cfgPath = join(dir, "config.json");
    await Bun.write(cfgPath, JSON.stringify({ dataDir: join(dir, "data"), tokens: [], repos: {}, sources: {} }));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    try {
      const body = { type: "s3", endpoint: s3.endpoint, bucket: "bkt", prefix: "/vault/", pathStyle: true, accessKeyId: "test-key", secretAccessKey: "test-secret" };
      const ok = await admin.testStorage("", body);
      expect(ok).toMatchObject({ reachable: true, isRepo: false, empty: true, url: `s3+http://127.0.0.1:${s3.server.port}/bkt/vault` });
      expect(Object.keys((ok as { ms: object }).ms)).toEqual(["write", "read", "delete"]);
      expect([...s3.objects.keys()]).toEqual([]); // the test object is gone

      const bad = await admin.testStorage("", { ...body, accessKeyId: "wrong-key" });
      expect(bad).toMatchObject({ reachable: false, s3Error: { code: "InvalidAccessKeyId", field: "accessKeyId", op: "write" } });
      const noBucket = await admin.testStorage("", { ...body, bucket: "other" });
      expect(noBucket).toMatchObject({ reachable: false, s3Error: { code: "NoSuchBucket", field: "bucket" } });

      const r = await admin.createRepo(svc, { ...body, name: "cloud", password: "a long test password", create: true });
      expect(r).toMatchObject({ name: "cloud", created: true });
      const saved = JSON.parse(await Bun.file(cfgPath).text()).repos.cloud;
      expect(saved).toMatchObject({ url: `s3+http://127.0.0.1:${s3.server.port}/bkt/vault`, s3: { pathStyle: true }, checkReadData: 0.02 });
      expect(JSON.stringify(saved)).not.toContain("test-secret");
      expect(JSON.parse(await Bun.file(saved.s3.keysFile).text())).toEqual({ accessKeyId: "test-key", secretAccessKey: "test-secret" });
      expect((await admin.testStorage("", body)).isRepo).toBe(true);

      // The server opens it with the keys from the file; a soft limit gives it a size.
      const repo = await svc.repo("cloud");
      expect(repo.backend.label).toContain("/bkt/vault");
      await admin.updateRepo(svc, "cloud", { softLimit: 1024 ** 3 });
      expect(svc.repoStats("cloud")?.usage).toEqual({ used: 0, total: 1024 ** 3 });
      await admin.updateRepo(svc, "cloud", { softLimit: null });
      expect(svc.repoStats("cloud")?.usage).toBeNull();
      expect(svc.repoStats("cloud")?.protection).toEqual({ versioning: "off", lock: "off" });

      // A blank secret keeps the saved one only on the same host: it is never sent to another.
      const repoadmin = await import("../src/server/repoadmin");
      const seen: string[] = [];
      const other = Bun.serve({ port: 0, fetch: (req) => (seen.push(req.headers.get("authorization") ?? ""), new Response("", { status: 403 })) });
      try {
        const moved = { ...body, endpoint: `http://127.0.0.1:${other.port}`, secretAccessKey: "" };
        const e = await repoadmin.testConnection(svc, "cloud", moved).catch((x) => x);
        expect([e?.status, e?.message]).toEqual([400, expect.stringContaining("secret key again")]);
        expect(seen).toEqual([]);
        // the same host with another prefix keeps it
        expect(await repoadmin.testConnection(svc, "cloud", { ...body, prefix: "/elsewhere/", secretAccessKey: "" })).toMatchObject({ reachable: true });
        expect(await repoadmin.testConnection(svc, "cloud", { ...body, secretAccessKey: "" })).toMatchObject({ same: true, protection: { versioning: "off", lock: "off" } });
      } finally {
        other.stop(true);
      }
    } finally {
      await svc.stop();
      s3.server.stop(true);
    }
  });
});

const live = process.env.ARCA_S3_TEST === "1" && process.env.S3_ENDPOINT && process.env.S3_BUCKET;
describe.skipIf(!live)("S3 backend on a real server (ARCA_S3_TEST=1, S3_* variables)", () => {
  test("a whole repository under a fresh prefix, removed afterwards", async () => {
    const e = process.env;
    const b = new S3Backend({
      endpoint: e.S3_ENDPOINT!,
      bucket: e.S3_BUCKET!,
      prefix: `arca-test/${Date.now().toString(36)}`,
      region: e.S3_REGION,
      pathStyle: e.S3_PATH_STYLE !== "0",
      accessKeyId: e.S3_ACCESS_KEY_ID!,
      secretAccessKey: e.S3_SECRET_ACCESS_KEY!,
    });
    try {
      await repositoryLife(b);
    } finally {
      for (const d of ["config", "keys", "index", "snapshots", "data", "locks"]) {
        if (d === "config") await b.delete("config").catch(() => {});
        else for (const f of await b.list(d).catch(() => [])) await b.delete(f.name).catch(() => {});
      }
    }
  }, 120_000);
});
