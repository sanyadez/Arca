import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, validateConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { cleanPath } from "../src/server/inbox";
import { FAST_KDF, SMALL_CHUNKER, cleanup, prng, tmp } from "./helpers";

const ADMIN = "admin-token";
const AGENT = "agent-token";
const OTHER = "other-token";
const RESTORER = "restore-token";
const READER = "reader-token";

describe("inbox and restore_get over MCP", () => {
  let svc: Service;
  let handler: (r: Request) => Promise<Response>;
  let root: string;
  let rpcId = 0;

  const mcp = async (token: string, name: string, args: unknown) => {
    const r = await handler(
      new Request("http://arca.test:7350/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const j: any = await r.json();
    const text = j.result.content[0].text as string;
    return { error: !!j.result.isError, text, data: j.result.isError ? null : JSON.parse(text) };
  };
  const toolsOf = async (token: string) => {
    const r = await handler(
      new Request("http://arca.test:7350/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
      }),
    );
    return ((await r.json()) as any).result.tools.map((t: any) => t.name) as string[];
  };
  const api = (token: string, path: string, init: RequestInit = {}) =>
    handler(new Request(`http://arca.test:7350${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } }));
  const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

  beforeAll(async () => {
    root = await tmp("arca-test-inbox-");
    await Repository.init(new LocalBackend(join(root, "repo")), "pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass"), "pass\n");
    const raw = {
        dataDir: join(root, "data"),
        tokens: [
          { name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] },
          { name: "code-agent", sha256: hashToken(AGENT), scopes: ["inbox"], inbox: ["reports"] },
          { name: "other", sha256: hashToken(OTHER), scopes: ["inbox"], inbox: ["typed"] },
          { name: "restorer", sha256: hashToken(RESTORER), scopes: ["read", "restore"] },
          { name: "reader", sha256: hashToken(READER), scopes: ["read", "backup"] },
        ],
        repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), check: "", prune: "" } },
        sources: {
          reports: { path: "inbox://reports", repo: "main", retention: { last: 3 } },
          typed: { path: "inbox://typed", repo: "main", inbox: { maxBytes: 1000, maxFiles: 2, allowedExt: ["md", "txt"] } },
        },
      };
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify(raw));
    svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    handler = makeHandler(svc);
  });
  afterAll(async () => {
    await svc.stop();
    await cleanup();
  });

  test("config: inbox sources have their own path and no schedule", () => {
    const base = { repos: { r: { url: "/x" } } };
    expect(() => validateConfig({ ...base, sources: { a: { path: "inbox://b", repo: "r" } } }, "/")).toThrow("inbox://a");
    expect(() => validateConfig({ ...base, sources: { a: { path: "inbox://a", repo: "r", schedule: "0 * * * *" } } }, "/")).toThrow("no schedule");
    expect(() => validateConfig({ ...base, sources: { a: { path: "/x", repo: "r", inbox: { maxFiles: 2 } } } }, "/")).toThrow("only for inbox");
    expect(() => validateConfig({ ...base, tokens: [{ name: "t", sha256: "a".repeat(64), scopes: ["read"], inbox: ["a"] }] }, "/")).toThrow("inbox scope");
  });

  test("paths an agent sends are checked", () => {
    expect(cleanPath("./a/b.txt")).toBe("a/b.txt");
    for (const bad of ["/etc/passwd", "a/../b", "a//b", "", "..", "a/./b", 5]) expect(cleanPath(bad)).toBeNull();
  });

  test("tools follow scopes: inbox tokens only write, restore_get needs restore", async () => {
    const agent = await toolsOf(AGENT);
    expect(agent.sort()).toEqual(["inbox_commit", "inbox_list", "inbox_put", "inbox_upload_url"]);
    expect(await toolsOf(READER)).not.toContain("restore_get");
    expect(await toolsOf(READER)).not.toContain("inbox_put");
    expect(await toolsOf(RESTORER)).toContain("restore_get");
    const r = await mcp(READER, "restore_get", { repo: "main", snapshot: "latest" });
    expect(r.error).toBe(true);
    expect(r.text).toContain('Missing scope "restore"');
    // an inbox token cannot browse or read
    expect((await mcp(AGENT, "snapshots_list", { repo: "main" })).text).toContain("Missing scope");
    expect((await api(AGENT, "/api/sources")).status).toBe(403);
    // nor sign in to the web UI
    const s = await handler(new Request("http://arca.test:7350/api/session", { method: "POST", body: JSON.stringify({ token: AGENT }) }));
    expect(s.status).toBe(401);
    // and learns nothing about the server (version, paths, address)
    const who = (await (await api(AGENT, "/api/session")).json()) as { name: string; server?: unknown };
    expect(who.name).toBe("code-agent");
    expect(who.server).toBeUndefined();
    expect(((await (await api(READER, "/api/session")).json()) as { server?: unknown }).server).toBeDefined();
  });

  test("inbox_put: each upload is a snapshot tagged with the agent", async () => {
    const r = await mcp(AGENT, "inbox_put", {
      source: "reports",
      note: "Nightly report",
      session: "homelab-ops",
      files: [
        { path: "report.md", content: "# Report\nall good\n", encoding: "utf-8" },
        { path: "data/blob.bin", content: b64(new Uint8Array([0, 1, 2, 3, 255])) },
      ],
    });
    expect(r.error).toBe(false);
    expect(r.data.status).toBe("ok");
    expect(r.data.files).toBe(2);
    const snaps = await svc.snapshots("main", { source: "reports" });
    expect(snaps.length).toBe(1);
    const s = snaps[0]!.snapshot;
    expect(s.tags).toEqual(expect.arrayContaining(["agent:code-agent", "session:homelab-ops", "mcp"]));
    expect(s.note).toBe("Nightly report");
    expect(s.root).toBe("inbox://reports");
    // a second upload: new and unchanged files are told apart
    const r2 = await mcp(AGENT, "inbox_put", { source: "reports", files: [{ path: "report.md", content: "# Report\nall good\n", encoding: "utf-8" }, { path: "new.txt", content: b64("x") }] });
    expect(r2.data.status).toBe("ok");
    const page = (await (await api(ADMIN, "/api/sources/reports/uploads")).json()) as any;
    expect(page.items.length).toBe(2);
    expect(page.items[0].list).toEqual([
      { path: "new.txt", size: 1, state: "new" },
      { path: "report.md", size: 18, state: "unchanged" },
    ]);
    expect(page.items[0].agent).toBe("code-agent");
    expect(page.stats.uploads30).toBe(2);
    // staging is gone
    expect(await readdir(join(root, "data", "inbox")).catch(() => [])).toEqual([]);
    // inbox_list shows the agent its uploads
    const l = await mcp(AGENT, "inbox_list", {});
    expect(l.data.map((x: any) => x.name)).toEqual(["reports"]);
    expect(l.data[0].uploads.length).toBe(2);
  });

  test("refusals store nothing, carry a code and show on the inbox", async () => {
    const before = (await svc.snapshots("main")).length;
    const no = await mcp(AGENT, "inbox_put", { source: "typed", files: [{ path: "a.md", content: b64("x") }] });
    expect(no.error).toBe(true);
    expect(no.text).toContain("no_access");
    const big = await mcp(OTHER, "inbox_put", { source: "typed", files: [{ path: "a.md", content: b64("x".repeat(2000)) }] });
    expect(big.text).toContain("too_large");
    const many = await mcp(OTHER, "inbox_put", { source: "typed", files: ["a", "b", "c"].map((n) => ({ path: `${n}.md`, content: "" })) });
    expect(many.text).toContain("too_many_files");
    const type = await mcp(OTHER, "inbox_put", { source: "typed", files: [{ path: "a.exe", content: "" }] });
    expect(type.text).toContain("type_not_allowed");
    const bad = await mcp(OTHER, "inbox_put", { source: "typed", files: [{ path: "../a.md", content: "" }] });
    expect(bad.text).toContain("invalid");
    expect((await svc.snapshots("main")).length).toBe(before);
    const page = (await (await api(ADMIN, "/api/sources/typed/uploads")).json()) as any;
    expect(page.items.map((x: any) => x.reason?.code)).toEqual(["invalid", "type_not_allowed", "too_many_files", "too_large", "no_access"]);
    expect(page.items.every((x: any) => x.status === "rejected")).toBe(true);
    const ov = svc.overview().sources.find((s) => s.name === "typed")!;
    expect(ov.status).toBe("warning");
    expect((ov as any).inbox.alert.kind).toBe("rejected");
    // the next upload that passes clears it
    const ok = await mcp(OTHER, "inbox_put", { source: "typed", files: [{ path: "a.md", content: b64("fine") }] });
    expect(ok.data.status).toBe("ok");
    expect(svc.overview().sources.find((s) => s.name === "typed")!.status).toBe("ok");
    // "Back up now" makes no sense for an inbox
    expect((await api(ADMIN, "/api/sources/typed/backup", { method: "POST" })).status).toBe(409);
  });

  test("inbox_upload_url: one-time PUT links, exact sizes, commit by the same token", async () => {
    const data = prng(7)(300_000);
    const r = await mcp(AGENT, "inbox_upload_url", {
      source: "reports",
      note: "big one",
      files: [
        { path: "dump/db.sql.gz", size: data.length },
        { path: "readme.txt", size: 5 },
      ],
    });
    expect(r.error).toBe(false);
    const [f1, f2] = r.data.files;
    expect(f1.url.startsWith("http://arca.test:7350/api/inbox/uploads/")).toBe(true);
    const put = (url: string, body: string | Uint8Array) => handler(new Request(url, { method: "PUT", body }));
    // not everything is there yet
    expect((await mcp(AGENT, "inbox_commit", { uploadId: r.data.uploadId })).text).toContain("2 of 2 files are not uploaded");
    expect((await put(f1.url, data)).status).toBe(200);
    expect((await put(f1.url, data)).status).toBe(409); // once
    expect((await put(f2.url, "toolong")).status).toBe(413);
    expect((await put(f2.url, "abc")).status).toBe(400);
    expect((await put(f2.url, "hello")).status).toBe(200);
    // the page sees the upload in progress
    const page = (await (await api(ADMIN, "/api/sources/reports/uploads")).json()) as any;
    expect(page.uploading[0]).toMatchObject({ files: 2, filesDone: 2, received: data.length + 5 });
    // another token cannot commit it
    expect((await mcp(ADMIN, "inbox_commit", { uploadId: r.data.uploadId })).text).toContain("Unknown upload");
    const c = await mcp(AGENT, "inbox_commit", { uploadId: r.data.uploadId });
    expect(c.data.status).toBe("ok");
    expect(c.data.files).toBe(2);
    // used up
    expect((await put(f2.url, "hello")).status).toBe(410);
    expect((await mcp(AGENT, "inbox_commit", { uploadId: r.data.uploadId })).text).toContain("Unknown upload");
    // retention of the source applies (last 3)
    expect((await svc.snapshots("main", { source: "reports" })).length).toBe(3);
  });

  test("an upload that is never committed ends as interrupted", async () => {
    const r = await mcp(AGENT, "inbox_upload_url", { source: "reports", files: [{ path: "a.txt", size: 1 }, { path: "b.txt", size: 1 }] });
    await handler(new Request(r.data.files[0].url, { method: "PUT", body: "a" }));
    await (svc.inbox as any).expireUpload(r.data.uploadId);
    const page = (await (await api(ADMIN, "/api/sources/reports/uploads")).json()) as any;
    expect(page.items[0].status).toBe("interrupted");
    expect(page.items[0].summary).toContain("1 of 2 files sent");
    expect((await handler(new Request(r.data.files[1].url, { method: "PUT", body: "b" }))).status).toBe(410);
  });

  test("restore_get: small files inline, folders as a one-time tar.zst link", async () => {
    const snap = (await svc.snapshots("main", { source: "reports" })).at(-1)!;
    const text = await mcp(RESTORER, "restore_get", { repo: "main", snapshot: snap.id.slice(0, 8), path: "readme.txt" });
    expect(text.data).toMatchObject({ path: "readme.txt", size: 5, encoding: "utf-8", content: "hello" });
    const bin = await mcp(RESTORER, "restore_get", { repo: "main", snapshot: snap.id.slice(0, 8), path: "readme.txt", encoding: "base64" });
    expect(Buffer.from(bin.data.content, "base64").toString()).toBe("hello");
    const dir = await mcp(RESTORER, "restore_get", { repo: "main", snapshot: snap.id.slice(0, 8), path: "dump" });
    expect(dir.data.type).toBe("dir");
    expect(dir.data.files).toBe(1);
    expect(dir.data.url.startsWith("http://arca.test:7350/api/downloads/")).toBe(true);
    // no token needed for the link, but it works once
    const res = await handler(new Request(dir.data.url));
    expect(res.status).toBe(200);
    const zst = new Uint8Array(await res.arrayBuffer());
    expect((await handler(new Request(dir.data.url))).status).toBe(410);
    // unpack with the system tar and compare
    const out = join(root, "unpacked");
    await mkdir(out);
    await writeFile(join(root, "x.tar.zst"), zst);
    const tar = Bun.spawnSync(["tar", "--zstd", "-xf", join(root, "x.tar.zst"), "-C", out]);
    if (tar.exitCode !== 0) {
      // no zstd in the system tar: decompress here and unpack plain tar
      await writeFile(join(root, "x.tar"), Bun.zstdDecompressSync(zst));
      expect(Bun.spawnSync(["tar", "-xf", join(root, "x.tar"), "-C", out]).exitCode).toBe(0);
    }
    expect((await readFile(join(out, "dump/db.sql.gz"))).length).toBe(300_000);
    // every delivery is in the history with the token's name
    const runs = svc.db.list({ kind: "download" });
    expect(runs.length).toBe(3);
    expect(runs.every((x) => x.trigger === "mcp:restorer")).toBe(true);
    expect(runs[0]!.status).toBe("ok");
    expect(runs[0]!.summary).toContain("Downloaded dump");
  });

  test("download links expire unused", async () => {
    const dir = await mcp(RESTORER, "restore_get", { repo: "main", snapshot: "latest", link: true });
    const k = dir.data.url.split("/").at(-1);
    const d = (svc.inbox as any).downloads.get(k);
    d.expires = Date.now() - 1;
    expect((await handler(new Request(dir.data.url))).status).toBe(410);
  });

  test("a download the browser stops is recorded as cancelled, not as an error; also a raw one", async () => {
    const before = svc.db.list({ kind: "download" }).length;
    for (const raw of [false, true]) {
      const r: any = await (await api(RESTORER, "/api/repos/main/snapshots/latest/download", { method: "POST", body: JSON.stringify({ path: raw ? "dump/db.sql.gz" : "", raw }) })).json();
      const res = await handler(new Request(r.url));
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await Bun.sleep(50);
    }
    const runs = svc.db.list({ kind: "download" }).slice(0, svc.db.list({ kind: "download" }).length - before);
    expect(runs.map((x) => [x.status, x.summary])).toEqual([
      ["interrupted", expect.stringContaining("stopped by the browser")],
      ["interrupted", expect.stringContaining("stopped by the browser")],
    ]);
  });

  test("admin: inbox sources and upload tokens from the API", async () => {
    const s = await api(ADMIN, "/api/sources", { method: "POST", headers: {}, body: JSON.stringify({ name: "agents", type: "inbox", repo: "main", inbox: { maxBytes: 2048, allowedExt: [".PDF", "md"] }, description: "From agents" }) });
    expect(s.status).toBe(200);
    expect(svc.cfg.sources.agents).toMatchObject({ path: "inbox://agents", inbox: { maxBytes: 2048, allowedExt: ["pdf", "md"] }, description: "From agents" });
    expect((await api(ADMIN, "/api/tokens", { method: "POST", body: JSON.stringify({ name: "x", scopes: ["inbox"] }) })).status).toBe(400);
    expect((await api(ADMIN, "/api/tokens", { method: "POST", body: JSON.stringify({ name: "x", scopes: ["inbox"], inbox: ["main"] }) })).status).toBe(400);
    const t = (await (await api(ADMIN, "/api/tokens", { method: "POST", body: JSON.stringify({ name: "n8n", scopes: ["inbox"], inbox: ["agents"] }) })).json()) as any;
    expect(t.inbox).toEqual(["agents"]);
    const up = await mcp(t.token, "inbox_put", { source: "agents", files: [{ path: "a.md", content: b64("hi") }] });
    expect(up.data.status).toBe("ok");
    const page = (await (await api(ADMIN, "/api/sources/agents/uploads")).json()) as any;
    expect(page.tokens.map((x: any) => x.name)).toEqual(["n8n"]);
    // an existing token gets (and loses) inbox access
    const set = (name: string, inbox: string[]) => api(ADMIN, `/api/tokens/${name}/inbox`, { method: "PUT", body: JSON.stringify({ inbox }) });
    expect(((await (await set("reader", ["agents"])).json()) as any).scopes).toEqual(["read", "backup", "inbox"]);
    expect((await mcp(READER, "inbox_put", { source: "agents", files: [{ path: "b.md", content: b64("hi") }] })).data.status).toBe("ok");
    expect(((await (await set("reader", [])).json()) as any).scopes).toEqual(["read", "backup"]);
    expect((await set("n8n", [])).status).toBe(400); // inbox-only: revoke instead
    expect((await set("reader", ["main"])).status).toBe(400);
    // a web download link for the same upload
    const link = (await (await api(ADMIN, `/api/repos/main/snapshots/${page.items[0].snapshot}/download`, { method: "POST", body: "{}" })).json()) as any;
    expect((await handler(new Request(link.url))).status).toBe(200);
  });
});
