// A token with an owner reads only that owner's data, wherever it reads: lists, ls, browse (and ?against=), search,
// restore, download, runs and their events, sources, MCP.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateConfig } from "../src/server/config";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

let svc: Service, handler: (r: Request) => Promise<Response>;
let alice: { run: number; id: string }, bob: { run: number; id: string };
beforeAll(async () => {
  const root = await tmp("arca-owner-");
  await makeTree(join(root, "a"));
  await makeTree(join(root, "b"));
  await Repository.init(new LocalBackend(join(root, "repo")), "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  await writeFile(join(root, "pass"), "pw\n");
  const cfg = validateConfig(
    {
      dataDir: join(root, "data"),
      restoreRoot: join(root, "restore"),
      tokens: [
        { name: "admin", sha256: hashToken("A"), scopes: ["admin"] },
        { name: "bob", sha256: hashToken("B"), scopes: ["read", "restore", "backup"], owner: "bob" },
      ],
      repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
      sources: { alice: { path: join(root, "a"), repo: "main", owner: "alice" }, bobs: { path: join(root, "b"), repo: "main", owner: "bob" } },
    },
    root,
  );
  svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
  handler = makeHandler(svc) as any;
  const ra = await svc.runBackup("alice", "t").done;
  const rb = await svc.runBackup("bobs", "t").done;
  alice = { run: ra.id, id: ra.snapshot! };
  bob = { run: rb.id, id: rb.snapshot! };
});
afterAll(async () => {
  await svc.stop();
  await cleanup();
});
const call = async (path: string, token = "B", method = "GET", body?: unknown) => {
  const r = await handler(new Request(`http://arca.test${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
};
const mcp = async (name: string, args: Record<string, unknown>) => {
  const r = await handler(new Request("http://arca.test/mcp", { method: "POST", headers: { authorization: "Bearer B", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
  const j = (await r.json()) as any;
  return { error: !!j.result?.isError, text: j.result?.content?.[0]?.text ?? "" };
};

test("another owner's snapshot: 404 on every route that reads it", async () => {
  const a = alice.id.slice(0, 8);
  for (const p of [`/api/repos/main/snapshots/${a}`, `/api/repos/main/snapshots/${a}/ls?recursive=1`, `/api/repos/main/snapshots/${a}/browse`, `/api/repos/main/snapshots/${bob.id.slice(0, 8)}/browse?against=${a}`]) {
    expect([p, (await call(p)).status]).toEqual([p, 404]);
  }
  expect((await call(`/api/repos/main/snapshots/${a}/restore?wait=1`, "B", "POST", {})).status).toBe(404);
  expect((await call(`/api/repos/main/snapshots/${a}/download`, "B", "POST", { path: "" })).status).toBe(404);
  // "latest" is the latest of the token's own
  expect((await call("/api/repos/main/snapshots/latest")).body.source).toBe("bobs");
  // the admin still sees everything; the owner reads their own
  expect((await call(`/api/repos/main/snapshots/${a}/ls`, "A")).status).toBe(200);
  expect((await call(`/api/repos/main/snapshots/${bob.id.slice(0, 8)}/ls`)).status).toBe(200);
});

test("runs, run details, events and sources: only the owner's", async () => {
  const runs = (await call("/api/runs")).body.runs.map((r: any) => r.source);
  expect(runs).toEqual(["bobs"]);
  expect((await call(`/api/runs/${alice.run}`)).status).toBe(404);
  expect((await call(`/api/runs/${alice.run}/events`)).status).toBe(404);
  expect((await call(`/api/runs/${bob.run}`)).status).toBe(200);
  expect((await call("/api/sources")).body.map((s: any) => s.name)).toEqual(["bobs"]);
  expect((await call("/api/sources/alice")).status).toBe(404);
  expect((await call("/api/sources/alice/backup", "B", "POST")).status).toBe(404);
});

test("MCP: the same limits", async () => {
  const a = alice.id.slice(0, 8);
  expect((await mcp("snapshot_ls", { repo: "main", snapshot: a })).error).toBe(true);
  expect((await mcp("snapshot_restore", { repo: "main", snapshot: a })).error).toBe(true);
  expect((await mcp("run_get", { id: alice.run })).error).toBe(true);
  expect((await mcp("runs_list", {})).text).not.toContain('"alice"');
  expect((await mcp("sources_list", {})).text).not.toContain('"alice"');
  expect((await mcp("repo_integrity", { repo: "main" })).text).not.toContain("alice");
  expect((await mcp("snapshot_ls", { repo: "main", snapshot: bob.id.slice(0, 8) })).error).toBe(false);
});
