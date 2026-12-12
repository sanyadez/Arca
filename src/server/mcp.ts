/**
 * MCP server (Streamable HTTP, JSON responses only, no SSE and no sessions): agents run backups,
 * browse snapshots and restore. The protocol is JSON-RPC 2.0 in the body of POST /mcp.
 */
import type { Run } from "./db";
import { type Service, HttpError } from "./service";
import type { TokenConf } from "./config";
import { assertOwnSource, assertRunVisible, ownSnapshot, ownSources, ownerFilter, runScope, runVisible } from "./owner";
import { VERSION } from "../version";

type Scope = TokenConf["scopes"][number];

interface Tool {
  name: string;
  description: string;
  scope: Scope;
  inputSchema: Record<string, unknown>;
  run: (svc: Service, args: any, who: TokenConf, ctx: { origin: string }) => Promise<unknown>;
}

const str = (description: string) => ({ type: "string", description });
const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: props,
  required,
  additionalProperties: false,
});

/** Wait for the run at most timeoutSec; otherwise return the current state (the agent can wait via run_get). */
/** Wait limit: Bun.serve drops the connection after 255 s of idle time. */
const MAX_WAIT_SEC = 240;

async function waitRun(svc: Service, r: { runId: number; done: Promise<Run> }, wait: boolean | undefined, timeoutSec = MAX_WAIT_SEC) {
  if (wait === false) return { runId: r.runId, status: "running" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<null>((res) => (timer = setTimeout(() => res(null), Math.min(timeoutSec, MAX_WAIT_SEC) * 1000)));
  const run = await Promise.race([r.done, t]);
  clearTimeout(timer);
  return run ?? { runId: r.runId, status: "running", note: "Still running — check run_get" };
}

/** An upload's result as the agent needs it. */
async function uploadResult(svc: Service, r: { runId: number; done: Promise<Run> }) {
  const run = (await waitRun(svc, r, true)) as Run & { note?: string };
  if (!("kind" in run)) return run;
  const d = run.details ?? {};
  if (run.status === "error" || run.status === "interrupted") throw new Error(`Upload failed (run ${run.id}): ${run.summary}`);
  return {
    runId: run.id,
    status: run.status,
    snapshot: run.snapshot?.slice(0, 16),
    files: d.files,
    bytes: d.stats?.bytes,
    newBytes: d.stats?.newBytes,
    summary: run.summary,
  };
}

const fileList = {
  type: "array",
  description: "Files of this upload",
} as const;

const waitProps = {
  wait: { type: "boolean", description: "Wait for completion (default: true)" },
  timeoutSec: { type: "integer", description: "How long to wait, in seconds (default and maximum: 240)" },
};

export const TOOLS: Tool[] = [
  {
    name: "sources_list",
    description: "Backup sources (directories on the server): path, repository, schedule, next run, last result.",
    scope: "read",
    inputSchema: obj({}),
    run: async (svc, _a, who) => {
      const owner = ownerFilter(who);
      return owner ? svc.sourcesInfo().filter((x) => ownSources(svc, owner).has(x.name)) : svc.sourcesInfo();
    },
  },
  {
    name: "problems_list",
    description:
      "What is wrong right now: sources whose last backup failed (since when, how many failed runs, last error), failing check/prune of repositories, offline clients and storage fill level. Empty lists mean all is well.",
    scope: "read",
    inputSchema: obj({}),
    run: async (svc, _a, who) => {
      const owner = ownerFilter(who);
      const pr = svc.problems();
      return owner ? { ...pr, sources: pr.sources.filter((x) => ownSources(svc, owner).has(x.source)), repos: [] } : pr;
    },
  },
  {
    name: "repos_list",
    description: "Repositories (storages: a folder, SFTP, S3 or WebDAV) and their maintenance schedules.",
    scope: "read",
    inputSchema: obj({}),
    run: async (svc) => svc.reposInfo(),
  },
  {
    name: "backup_run",
    description: "Run a source's backup now. The source's retention policy is applied after the backup.",
    scope: "backup",
    inputSchema: obj({ source: str("Source name (sources_list)"), ...waitProps }, ["source"]),
    run: async (svc, a, who) => {
      assertOwnSource(svc, a.source, ownerFilter(who));
      return waitRun(svc, svc.runBackup(a.source, `mcp:${who.name}`), a.wait, a.timeoutSec);
    },
  },
  {
    name: "runs_list",
    description: "Run history (backups, retention, prune, check, restore), newest first, plus runs in progress.",
    scope: "read",
    inputSchema: obj({
      source: str("Only this source"),
      repo: str("Only this repository"),
      kind: { type: "string", enum: ["backup", "upload", "prune", "check", "restore", "download", "restore-test", "copy"] },
      limit: { type: "integer", description: "How many (default 20)" },
    }),
    run: async (svc, a, who) => ({
      active: svc.activeRuns().filter((r) => runVisible(svc, r, who)),
      runs: svc.db.list({ source: a.source, repo: a.repo, kind: a.kind, visible: runScope(svc, who), limit: a.limit ?? 20 }).map(({ details, ...r }) => r),
    }),
  },
  {
    name: "run_get",
    description: "A single run in full: status, summary, stats, file read errors.",
    scope: "read",
    inputSchema: obj({ id: { type: "integer" } }, ["id"]),
    run: async (svc, a, who) => {
      const r = svc.db.get(a.id);
      if (!r) throw new HttpError(404, `Run ${a.id} not found`);
      assertRunVisible(svc, r, who);
      return { ...r, progress: svc.activeRuns().find((x) => x.id === a.id)?.progress };
    },
  },
  {
    name: "snapshots_list",
    description: "Snapshots in a repository, oldest first. ids can be shortened to 8 characters.",
    scope: "read",
    inputSchema: obj({ repo: str("Repository (repos_list)"), source: str("Only this source") }, ["repo"]),
    run: async (svc, a, who) =>
      (await svc.snapshots(a.repo, { source: a.source, owner: ownerFilter(who) })).map(({ id, snapshot: s }) => ({
        id: id.slice(0, 16),
        time: s.time,
        source: s.source,
        host: s.host,
        tags: s.tags,
        stats: s.stats,
      })),
  },
  {
    name: "snapshot_ls",
    description: "Snapshot contents: files and directories at a path (default: the root).",
    scope: "read",
    inputSchema: obj(
      {
        repo: str("Repository"),
        snapshot: str("Snapshot id, its prefix, or latest"),
        path: str("Path inside the snapshot"),
        recursive: { type: "boolean" },
        limit: { type: "integer", description: "Maximum number of entries (default 500)" },
      },
      ["repo", "snapshot"],
    ),
    run: async (svc, a, who) =>
      svc.ls(a.repo, await ownSnapshot(svc, a.repo, a.snapshot, ownerFilter(who)), a.path ?? "", !!a.recursive, Math.min(a.limit ?? 500, 5000)),
  },
  {
    name: "snapshot_restore",
    description:
      "Restore a snapshot or part of it on the server into a new directory inside the restore directory (restoreRoot). " +
      "Never overwrites existing files. Returns the absolute path of the result.",
    scope: "restore",
    inputSchema: obj(
      {
        repo: str("Repository"),
        snapshot: str("Snapshot id, prefix, or latest"),
        path: str("What to restore inside the snapshot (default: everything)"),
        target: str("Name of the new subdirectory in restoreRoot (default: generated)"),
        ...waitProps,
      },
      ["repo", "snapshot"],
    ),
    run: async (svc, a, who) => waitRun(svc, svc.runRestore(a.repo, await ownSnapshot(svc, a.repo, a.snapshot, ownerFilter(who)), { path: a.path, target: a.target }, `mcp:${who.name}`), a.wait, a.timeoutSec),
  },
  {
    name: "inbox_list",
    description:
      "Inboxes this token can upload into, with their limits (bytes and files per upload, allowed file types), and the latest uploads there (the token's own unless it is admin): to check what arrived.",
    scope: "inbox",
    inputSchema: obj({ source: str("Only this inbox"), limit: { type: "integer", description: "Uploads per inbox (default 10)" } }),
    run: async (svc, a, who) =>
      svc.inbox
        .sourcesFor(who)
        .filter((x) => !a.source || x.name === a.source)
        .map((x) => ({
          ...x,
          uploading: svc.inbox.uploading(x.name).filter((u) => who.scopes.includes("admin") || u.agent === who.name),
          uploads: svc.db
            .list({ kind: "upload", source: x.name, trigger: who.scopes.includes("admin") ? undefined : `mcp:${who.name}`, limit: Math.min(a.limit ?? 10, 100) })
            .map((r) => ({
              runId: r.id,
              time: r.started,
              status: r.details?.rejected ? "rejected" : r.status,
              agent: r.details?.agent ?? r.trigger.replace(/^mcp:/, ""),
              note: r.details?.note ?? null,
              files: r.details?.files ?? null,
              snapshot: r.snapshot?.slice(0, 16) ?? null,
              summary: r.summary,
            })),
        })),
  },
  {
    name: "inbox_put",
    description:
      "Back up files into an inbox: one call, one new snapshot (tagged with this token's name). Content is base64 (default) or UTF-8 text; " +
      "at most 8 MiB per call — use inbox_upload_url for bigger files. The inbox's limits apply; a refused upload stores nothing and says why.",
    scope: "inbox",
    inputSchema: obj(
      {
        source: str("Inbox name (inbox_list)"),
        note: str("What this upload is, shown with it (up to 500 characters)"),
        session: str("Label of your session or job, shown as where the upload came from"),
        files: {
          ...fileList,
          items: obj(
            {
              path: str("Relative path inside the upload, folders with /"),
              content: str("File contents"),
              encoding: { type: "string", enum: ["base64", "utf-8"], description: "Of content (default base64)" },
            },
            ["path", "content"],
          ),
        },
      },
      ["source", "files"],
    ),
    run: async (svc, a, who) => uploadResult(svc, await svc.inbox.put(who, a)),
  },
  {
    name: "inbox_upload_url",
    description:
      "For big files: get a one-time PUT link per file (valid 15 minutes), send each file's bytes there (curl -T file url), then call inbox_commit. " +
      "Nothing is stored until the commit; sizes must be exact.",
    scope: "inbox",
    inputSchema: obj(
      {
        source: str("Inbox name (inbox_list)"),
        note: str("What this upload is (up to 500 characters)"),
        session: str("Label of your session or job"),
        files: { ...fileList, items: obj({ path: str("Relative path inside the upload"), size: { type: "integer", description: "Exact size in bytes" } }, ["path", "size"]) },
      },
      ["source", "files"],
    ),
    run: async (svc, a, who, ctx) => svc.inbox.uploadUrl(who, a, ctx.origin),
  },
  {
    name: "inbox_commit",
    description: "Finish an upload started with inbox_upload_url once every file is sent: makes the snapshot.",
    scope: "inbox",
    inputSchema: obj({ uploadId: str("From inbox_upload_url") }, ["uploadId"]),
    run: async (svc, a, who) => uploadResult(svc, svc.inbox.commit(who, a.uploadId)),
  },
  {
    name: "restore_get",
    description:
      "Get restored files back in the reply instead of on the server's disk. A file up to 8 MiB comes inline (UTF-8 text, or base64 for binary); " +
      "a folder, a bigger file, or link=true gives a one-time link to a .tar.zst (one download, valid 15 minutes). Every delivery is recorded with this token's name.",
    scope: "restore",
    inputSchema: obj(
      {
        repo: str("Repository"),
        snapshot: str("Snapshot id, prefix, or latest"),
        path: str("File or folder inside the snapshot (default: everything)"),
        encoding: { type: "string", enum: ["auto", "base64"], description: "auto (default): text when the file is UTF-8" },
        link: { type: "boolean", description: "Always give a download link" },
      },
      ["repo", "snapshot"],
    ),
    run: async (svc, a, who, ctx) => svc.inbox.get(who, a, ctx.origin, `mcp:${who.name}`),
  },
  {
    name: "repo_check",
    description: "Check repository integrity. readData is the share of packs (0..1) to download and decrypt.",
    scope: "backup",
    inputSchema: obj({ repo: str("Repository"), readData: { type: "number" }, ...waitProps }, ["repo"]),
    run: async (svc, a, who) => waitRun(svc, svc.runCheck(a.repo, `mcp:${who.name}`, a.readData), a.wait, a.timeoutSec),
  },
  {
    name: "restore_test_run",
    description:
      "Restore test of a repository: restores random files (by default 200, up to 5 GiB per source) from the newest snapshot of each source into a scratch folder on the server, compares them with the snapshot (content, size, mode, mtime) and removes them. Proves the data reads back from the storage and decrypts; it does not compare with the live folders. Uses the repository's restore test settings even when the schedule is off.",
    scope: "admin",
    inputSchema: obj({ repo: str("Repository"), ...waitProps }, ["repo"]),
    run: async (svc, a, who) => waitRun(svc, svc.runRestoreTest(a.repo, `mcp:${who.name}`), a.wait, a.timeoutSec),
  },
  {
    name: "repo_integrity",
    description:
      "What the last check of a repository found: each problem (missing or damaged pack, unreadable snapshot, blobs not in the index…) with the snapshots and files it reaches and whether it is resolved, the steps to take in order (forget, repair-index, back up, check again) and whether prune is paused. Null if never checked.",
    scope: "read",
    inputSchema: obj({ repo: str("Repository") }, ["repo"]),
    run: async (svc, a, who) => {
      if (!svc.cfg.repos[a.repo]) throw new Error(`Unknown repository: ${a.repo}`);
      // it names every source's snapshots and files: not for an owner's token
      return ownerFilter(who) ? null : svc.integrityOf(a.repo);
    },
  },
];

export function allowed(who: TokenConf, scope: Scope) {
  return who.scopes.includes("admin") || who.scopes.includes(scope);
}

export { ownerFilter };

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface RpcReq {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}

async function handleOne(svc: Service, who: TokenConf, m: RpcReq, ctx: { origin: string }): Promise<unknown | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  if (m.id === undefined) return undefined; // notification (notifications/initialized etc.)
  switch (m.method) {
    case "initialize": {
      const v = m.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(v) ? v : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "arca", version: VERSION },
        instructions:
          "Arca: encrypted, deduplicated backups of server directories. " +
          "sources_list — what is backed up; backup_run — run now; snapshots_list/snapshot_ls — browse backups; " +
          "snapshot_restore — restore into a new directory on the server (overwrites nothing); restore_get — get restored files in the reply or as a one-time link; " +
          "inbox_put/inbox_upload_url — hand files over to be backed up (each upload is a snapshot); problems_list — what is failing now; repo_integrity — what the last check found and what to do.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: TOOLS.filter((t) => allowed(who, t.scope)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === m.params?.name);
      if (!t) return fail(-32602, `Unknown tool: ${m.params?.name}`);
      if (!allowed(who, t.scope)) return reply({ content: [{ type: "text", text: `Missing scope "${t.scope}" for ${t.name}` }], isError: true });
      try {
        const out = await t.run(svc, m.params?.arguments ?? {}, who, ctx);
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e: any) {
        return reply({ content: [{ type: "text", text: e?.message ?? String(e) }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not supported: ${m.method}`);
  }
}

/** The address clients reached this server at (behind a proxy: its X-Forwarded-* headers). */
export function publicOrigin(req: Request) {
  const u = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ?? req.headers.get("host");
  return `${proto || u.protocol.replace(":", "")}://${host || u.host}`;
}

export async function handleMcp(svc: Service, who: TokenConf, req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: { Allow: "POST" } });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs: RpcReq[] = batch ? body : [body];
  const out = (await Promise.all(msgs.map((m) => handleOne(svc, who, m, { origin: publicOrigin(req) })))).filter((x) => x !== undefined);
  if (out.length === 0) return new Response(null, { status: 202 });
  return Response.json(batch ? out : out[0]);
}
