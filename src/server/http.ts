/**
 * HTTP API, MCP and the web UI on top of Service. Everything except /api/health, sign-in and the
 * UI's static files requires a token (`Authorization: Bearer …`) or a UI session cookie (auth.ts).
 */
import type { TokenConf } from "./config";
import { CSRF_HEADER, clearCookie, resolveCaller, startSession, tokenFromSecret } from "./auth";
import { serveUi } from "./ui";
import * as admin from "./admin";
import * as repoadmin from "./repoadmin";
import * as commands from "./commands";
import { allowed, handleMcp, publicOrigin } from "./mcp";
import { assertRunVisible, limitRoute, ownSources, ownerFilter, runScope, runVisible } from "./owner";
import { HttpError, type Service } from "./service";
import type { Run } from "./db";
import { VERSION, VERSION_STRING } from "../version";
import { isClientSource, parseClientUrl } from "../sources";

export { authenticate, hashToken } from "./auth";

type Handler = (svc: Service, p: Record<string, string>, req: Request, who: TokenConf, url: URL) => Promise<unknown>;

/** Run trigger as shown in history: "api:<token>" — who started it. */
const by = (who: TokenConf) => `api:${who.name}`;
/** Whether an owner's token sees this source (every token without an owner does). */
const mine = (s: Service, who: TokenConf, source: string) => {
  const owner = ownerFilter(who);
  return !owner || ownSources(s, owner).has(source);
};

async function waitParam(url: URL, r: { runId: number; done: Promise<Run> }) {
  if (url.searchParams.get("wait") !== "1") return { runId: r.runId, status: "running" };
  return r.done;
}

async function jsonBody(req: Request): Promise<any> {
  const t = await req.text();
  if (!t) return {};
  try {
    return JSON.parse(t);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

const ROUTES: [string, string, TokenConf["scopes"][number], Handler][] = [
  ["GET", "/api/sources", "read", async (s, _p, _r, w) => s.sourcesInfo().filter((x) => mine(s, w, x.name))],
  ["GET", "/api/repos", "read", async (s) => s.reposInfo()],
  ["GET", "/api/overview", "read", async (s, _p, _r, w) => {
    const o = s.overview();
    if (!ownerFilter(w)) return o;
    return { ...o, sources: o.sources.filter((x) => mine(s, w, x.name)), repos: o.repos.map((r) => ({ ...r, integrity: null })) };
  }],
  // admin: config changes and the helpers of the forms
  ["POST", "/api/sources", "admin", async (s, _p, r) => admin.createSource(s, await jsonBody(r))],
  ["PUT", "/api/sources/:name", "admin", async (s, p, r) => admin.updateSource(s, p.name!, await jsonBody(r))],
  ["DELETE", "/api/sources/:name", "admin", async (s, p) => admin.deleteSource(s, p.name!)],
  ["POST", "/api/sources/:name/exclude", "admin", async (s, p, r) => admin.addExclude(s, p.name!, (await jsonBody(r)).pattern)],
  ["POST", "/api/sources/preview", "admin", async (s, _p, r) => admin.previewSource(s, await jsonBody(r))],
  ["POST", "/api/repos", "admin", async (s, _p, r) => admin.createRepo(s, await jsonBody(r))],
  ["POST", "/api/repos/test", "admin", async (_s, _p, r) => {
    const b = await jsonBody(r);
    return admin.testStorage(b.url, b);
  }],
  ["PUT", "/api/repos/:name", "admin", async (s, p, r) => admin.updateRepo(s, p.name!, await jsonBody(r))],
  ["DELETE", "/api/repos/:name", "admin", async (s, p) => admin.removeRepo(s, p.name!)],
  ["POST", "/api/repos/:name/prune-preview", "admin", async (s, p) => admin.prunePreview(s, p.name!)],
  ["GET", "/api/repos/:name/connection", "admin", async (s, p) => repoadmin.repoConnection(s, p.name!)],
  ["POST", "/api/repos/:name/connection/test", "admin", async (s, p, r) => repoadmin.testConnection(s, p.name!, await jsonBody(r))],
  ["PUT", "/api/repos/:name/connection", "admin", async (s, p, r) => repoadmin.updateConnection(s, p.name!, await jsonBody(r))],
  ["GET", "/api/repos/:name/keys", "admin", async (s, p) => repoadmin.listKeys(s, p.name!)],
  ["POST", "/api/repos/:name/keys", "admin", async (s, p, r) => repoadmin.addKey(s, p.name!, await jsonBody(r))],
  ["DELETE", "/api/repos/:name/keys/:id", "admin", async (s, p) => repoadmin.removeKey(s, p.name!, p.id!)],
  ["GET", "/api/repos/:name/locks", "admin", async (s, p) => repoadmin.locks(s, p.name!)],
  ["DELETE", "/api/repos/:name/locks/:id", "admin", async (s, p) => repoadmin.unlock(s, p.name!, p.id!)],
  ["GET", "/api/tokens", "admin", async (s) => admin.listTokens(s)],
  ["POST", "/api/tokens", "admin", async (s, _p, r) => admin.createToken(s, await jsonBody(r))],
  ["DELETE", "/api/tokens/:name", "admin", async (s, p) => admin.revokeToken(s, p.name!)],
  ["PUT", "/api/tokens/:name/inbox", "admin", async (s, p, r) => admin.setTokenInbox(s, p.name!, (await jsonBody(r)).inbox)],
  ["GET", "/api/clients", "read", async (s) => admin.listClients(s)],
  ["POST", "/api/clients", "admin", async (s, _p, r) => admin.createClient(s, await jsonBody(r))],
  ["DELETE", "/api/clients/:name", "admin", async (s, p) => admin.removeClient(s, p.name!)],
  ["GET", "/api/notifications", "admin", async (s) => admin.listNotifications(s)],
  ["GET", "/api/notifications/deliveries", "admin", async (s, _p, _r, _w, u) => admin.notificationDeliveries(s, u)],
  ["POST", "/api/notifications", "admin", async (s, _p, r) => admin.saveNotification(s, null, await jsonBody(r))],
  ["PUT", "/api/notifications/:name", "admin", async (s, p, r) => admin.saveNotification(s, p.name!, await jsonBody(r))],
  ["DELETE", "/api/notifications/:name", "admin", async (s, p) => admin.deleteNotification(s, p.name!)],
  ["POST", "/api/notifications/test", "admin", async (s, _p, r) => admin.testNotificationDraft(s, await jsonBody(r))],
  ["POST", "/api/notifications/telegram-chats", "admin", async (s, _p, r) => admin.telegramChats(s, await jsonBody(r))],
  ["POST", "/api/notifications/:name/test", "admin", async (s, p) => admin.testNotification(s, p.name!)],
  ["GET", "/api/problems", "read", async (s, _p, _r, w) => {
    const pr = s.problems();
    return ownerFilter(w) ? { ...pr, sources: pr.sources.filter((x) => mine(s, w, x.source)), repos: [] } : pr;
  }],
  ["GET", "/api/ssh/key", "admin", async (s, _p, r) => ({ ...(await admin.sshKey(s)), arcaSrc: { version: commands.arcaSrc.version, sha256: commands.arcaSrc.sha256, install: commands.installCommand(publicOrigin(r)) } })],
  ["POST", "/api/commands/connect", "admin", async (s, _p, r) => commands.connect(s, await jsonBody(r), publicOrigin(r))],
  ["POST", "/api/commands/test", "admin", async (s, _p, r) => (new URL(r.url).searchParams.get("stream") === "1" ? commands.testStream(s, await jsonBody(r), r.signal) : commands.test(s, await jsonBody(r), r.signal))],
  ["POST", "/api/commands/containers", "admin", async (s, _p, r) => commands.containers(s, await jsonBody(r))],
  ["POST", "/api/commands/defaults", "admin", async (s, _p, r) => commands.defaults(s, await jsonBody(r))],
  ["POST", "/api/commands/check", "admin", async (s, _p, r) => commands.check(s, await jsonBody(r))],
  ["POST", "/api/commands/authorized-line", "admin", async (s, _p, r) => commands.authorizedLine(s, await jsonBody(r))],
  ["POST", "/api/commands/client-allow", "admin", async (s, _p, r) => commands.clientAllow(s, await jsonBody(r))],
  ["GET", "/api/cron", "read", async (_s, _p, _r, _w, u) => admin.cronPreview(u.searchParams.get("expr") ?? "")],
  ["POST", "/api/retention/preview", "read", async (_s, _p, r) => {
    const b = await jsonBody(r);
    return admin.retentionPreview(String(b.schedule ?? ""), b.retention ?? {});
  }],
  ["GET", "/api/settings", "admin", async (s) => admin.serverSettings(s)],
  ["PUT", "/api/settings", "admin", async (s, _p, r) => admin.setServerSettings(s, await jsonBody(r))],
  ["POST", "/api/settings/listen-check", "admin", async (s, _p, r) => admin.listenCheck(s, await jsonBody(r))],
  ["POST", "/api/settings/heartbeat-test", "admin", async (s, _p, r) => admin.testHeartbeat(s, await jsonBody(r))],
  ["GET", "/api/config/file", "admin", async (s) => admin.configFile(s)],
  ["POST", "/api/config/reload", "admin", async (s) => admin.reloadConfig(s)],
  ["GET", "/api/recovery", "read", async (s) => admin.recoveryInfo(s)],
  ["PUT", "/api/recovery", "admin", async (s, _p, r) => admin.setRecoveryState(s, await jsonBody(r))],
  ["GET", "/api/sources/:name", "read", async (s, p) => s.sourceDetail(p.name!)],
  ["GET", "/api/sources/:name/arca-src", "admin", async (s, p, r) => commands.sourceArcaSrc(s, p.name!, publicOrigin(r))],
  [
    "GET",
    "/api/sources/:name/uploads",
    "read",
    async (s, p, _r, _w, u) =>
      s.inboxUploads(p.name!, { agent: u.searchParams.get("agent") || undefined, limit: Number(u.searchParams.get("limit") ?? 50), offset: Number(u.searchParams.get("offset") ?? 0) }),
  ],
  ["POST", "/api/sources/:name/dismiss", "admin", async (s, p) => s.dismissInboxAlert(p.name!)],
  [
    "GET",
    "/api/snapshots",
    "read",
    async (s, _p, _r, w, u) => {
      const q = (k: string) => u.searchParams.get(k) || undefined;
      return s.allSnapshots({ repo: q("repo"), source: q("source"), host: q("host"), tag: q("tag"), owner: ownerFilter(w) });
    },
  ],
  [
    "GET",
    "/api/search",
    "read",
    async (s, _p, r, w, u) => {
      const q = (k: string) => u.searchParams.get(k) || undefined;
      return s.searchFiles(q("q") ?? "", { repo: q("repo"), source: q("source"), snapshot: q("snapshot"), host: q("host"), tag: q("tag"), since: Number(q("since") ?? 0) || undefined, owner: ownerFilter(w), limit: Number(q("limit") ?? 200) }, r.signal);
    },
  ],
  ["GET", "/api/repos/:name/snapshots/:id", "read", async (s, p) => s.snapshotInfo(p.name!, p.id!)],
  [
    "GET",
    "/api/repos/:name/snapshots/:id/browse",
    "read",
    async (s, p, _r, _w, u) =>
      s.browse(p.name!, p.id!, u.searchParams.get("path") ?? "", {
        compare: u.searchParams.get("compare") === "1",
        against: u.searchParams.get("against") || undefined,
        limit: Number(u.searchParams.get("limit") ?? 500),
        offset: Number(u.searchParams.get("offset") ?? 0),
      }),
  ],
  [
    "POST",
    "/api/repos/:name/forget",
    "admin",
    async (s, p, r, w) => {
      const b = await jsonBody(r);
      if (!Array.isArray(b.ids) || b.ids.length === 0) throw new HttpError(400, "ids: a list of snapshot ids is required");
      return s.forgetSnapshots(p.name!, b.ids.map(String), by(w));
    },
  ],
  ["POST", "/api/sources/:name/backup", "backup", async (s, p, _r, w, u) => waitParam(u, s.runBackup(p.name!, by(w)))],
  [
    "GET",
    "/api/runs",
    "read",
    async (s, _p, _r, w, u) => {
      const q = (k: string) => u.searchParams.get(k) || undefined;
      const visible = runScope(s, w);
      const days = Number(q("days") ?? 0);
      const base = { source: q("source"), repo: q("repo"), q: q("q"), since: days > 0 ? new Date(Date.now() - days * 86400_000).toISOString() : undefined, visible };
      const filter = { ...base, kind: q("kind"), status: q("status"), trigger: q("trigger") };
      return {
        active: s.activeRuns().filter((r) => runVisible(s, r, w)),
        runs: s.db.list({ ...filter, limit: Number(q("limit") ?? 50), offset: Number(q("offset") ?? 0) }).map(({ details, ...r }) => (details?.to ? { ...r, to: details.to as string } : r)),
        total: s.db.count(filter),
        // per status without the status filter itself, for the filter chips
        statusCounts: s.db.statusCounts({ ...base, kind: filter.kind, trigger: filter.trigger }),
      };
    },
  ],
  [
    "GET",
    "/api/runs/:id",
    "read",
    async (s, p) => {
      const r = s.db.get(Number(p.id));
      if (!r) throw new HttpError(404, "Run not found");
      const live = s.live(r.id);
      const to = live?.to ?? r.details?.to;
      return { ...r, ...(to ? { to } : {}), progress: live?.progress ?? null, log: live ? live.log : (r.details?.log ?? []) };
    },
  ],
  ["POST", "/api/runs/:id/cancel", "backup", async (s, p) => ({ cancelled: s.cancel(Number(p.id)) })],
  ["POST", "/api/runs/:id/after", "admin", async (s, p) => s.retryAfter(Number(p.id))],
  [
    "GET",
    "/api/repos/:name/snapshots",
    "read",
    async (s, p, _r, w, u) => s.snapshots(p.name!, { source: u.searchParams.get("source") ?? undefined, owner: ownerFilter(w) }),
  ],
  [
    "GET",
    "/api/repos/:name/snapshots/:id/ls",
    "read",
    async (s, p, _r, _w, u) =>
      s.ls(p.name!, p.id!, u.searchParams.get("path") ?? "", u.searchParams.get("recursive") === "1", Number(u.searchParams.get("limit") ?? 1000)),
  ],
  [
    "POST",
    "/api/repos/:name/snapshots/:id/download",
    "restore",
    async (s, p, r, w) => {
      const b = await jsonBody(r);
      return s.inbox.get(w, { repo: p.name, snapshot: p.id, path: b.path ?? "", link: true, raw: !!b.raw }, publicOrigin(r), by(w));
    },
  ],
  [
    "POST",
    "/api/repos/:name/snapshots/:id/restore",
    "restore",
    async (s, p, r, _w, u) => {
      const b = await jsonBody(r);
      const paths = Array.isArray(b.paths) ? b.paths.map(String) : undefined;
      return waitParam(u, s.runRestore(p.name!, p.id!, { path: b.path, paths, target: b.target, verify: !!b.verify, owners: b.owners }, by(_w)));
    },
  ],
  [
    "POST",
    "/api/repos/:name/check",
    "backup",
    async (s, p, r, w, u) => waitParam(u, s.runCheck(p.name!, by(w), (await jsonBody(r)).readData)),
  ],
  ["POST", "/api/repos/:name/copy", "backup", async (s, p, _r, w, u) => waitParam(u, s.runCopy(p.name!, by(w)))],
  ["POST", "/api/repos/:name/copy/preview", "admin", async (s, p, r) => admin.copyPreview(s, p.name!, await jsonBody(r))],
  [
    "POST",
    "/api/repos/:name/restore-test",
    "admin",
    async (s, p, r, w, u) => {
      // The settings form's "Test restore now" runs with its values without saving them.
      const b = await jsonBody(r);
      const over = b && Object.keys(b).length ? admin.restoreTestFromBody(b) : {};
      return waitParam(u, s.runRestoreTest(p.name!, by(w), over));
    },
  ],
  [
    "GET",
    "/api/repos/:name/restore-test/estimate",
    "admin",
    async (s, p, _r, _w, u) => {
      if (!s.cfg.repos[p.name!]) throw new HttpError(404, `Unknown repository: ${p.name}`);
      const q = u.searchParams;
      const num = (k: string) => (q.get(k) ? Number(q.get(k)) : undefined);
      const over = admin.restoreTestFromBody({
        ...(q.get("mode") ? { mode: q.get("mode") } : {}),
        ...(num("files") !== undefined ? { files: num("files") } : {}),
        ...(num("maxBytes") !== undefined ? { maxBytes: num("maxBytes") } : {}),
        ...(q.get("dir") ? { dir: q.get("dir") } : {}),
        ...(q.get("sources") !== null ? { sources: q.get("sources") === "all" ? "all" : q.get("sources")!.split(",").filter(Boolean) } : {}),
      });
      return s.restoreTestEstimate(p.name!, over);
    },
  ],
  ["POST", "/api/sources/:name/restore-test", "admin", async (s, p, r) => admin.setSourceRestoreTest(s, p.name!, (await jsonBody(r)).skip)],
  ["POST", "/api/repos/:name/repair-index", "admin", async (s, p, r, w, u) => waitParam(u, s.runRepair(p.name!, by(w), !!(await jsonBody(r)).dryRun))],
  ["GET", "/api/integrity", "read", async (s, _p, _r, w) => (ownerFilter(w) ? {} : s.integrity())],
  ["POST", "/api/repos/:name/prune", "admin", async (s, p, _r, w, u) => waitParam(u, s.runPrune(p.name!, by(w)))],
];

function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split("/");
  const b = path.split("/");
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.startsWith(":")) params[a[i]!.slice(1)] = decodeURIComponent(b[i]!);
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

/** Server-sent events of one run: its current state first, then progress, log lines and the end. */
function runEvents(svc: Service, id: number, req: Request): Response {
  const run = svc.db.get(id);
  if (!run) throw new HttpError(404, "Run not found");
  const live = svc.live(id);
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      const send = (event: string, data: unknown) => {
        try {
          ctl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };
      const close = () => {
        cleanup();
        try {
          ctl.close();
        } catch {}
      };
      const { details, ...row } = run;
      send("init", { run: row, status: live?.status ?? run.status, progress: live?.progress ?? null, log: live ? live.log : (details?.log ?? []) });
      if (!live) return close();
      const ping = setInterval(() => {
        try {
          ctl.enqueue(enc.encode(": ping\n\n"));
        } catch {
          cleanup();
        }
      }, 15_000);
      const off = live.subscribe((e) => {
        if (e.type === "done") {
          const { details: _d, ...done } = e.run;
          send("done", { run: done });
          close();
        } else send(e.type, e);
      });
      cleanup = () => {
        clearInterval(ping);
        off();
      };
      req.signal.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}

const noStore = { "Cache-Control": "no-store" };

/** The API of `arca client` (clients.ts): only for tokens with the client scope; the token name is the client. */
async function clientApi(svc: Service, who: TokenConf, req: Request, url: URL): Promise<Response> {
  const name = who.name;
  const p = url.pathname.slice("/api/client".length);
  svc.clients.touch(name, { version: req.headers.get("x-arca-version") ?? undefined, host: req.headers.get("x-arca-host") ?? undefined });
  if (p === "/hello" && req.method === "GET") {
    const sources = Object.entries(svc.cfg.sources)
      .filter(([, s]) => isClientSource(s.path) && parseClientUrl(s.path).client === name)
      .map(([n, s]) => ({ name: n, path: parseClientUrl(s.path).path, repo: s.repo, schedule: s.schedule ?? null }));
    return Response.json({ client: name, server: { version: VERSION_STRING, host: svc.serverName }, sources }, { headers: noStore });
  }
  if (p === "/poll" && req.method === "GET") {
    return Response.json(await svc.clients.poll(name, Number(url.searchParams.get("wait") ?? 25) * 1000, req.signal), { headers: noStore });
  }
  const answer = /^\/requests\/(\d+)$/.exec(p);
  if (answer && req.method === "POST") return Response.json(svc.clients.answer(name, Number(answer[1]), await jsonBody(req)));
  const prog = /^\/requests\/(\d+)\/progress$/.exec(p);
  if (prog && req.method === "POST") return Response.json(svc.clients.progress(name, Number(prog[1]), await jsonBody(req)));
  const run = /^\/runs\/(\d+)\/(events|finish)$/.exec(p);
  if (run && req.method === "POST") {
    const b = await jsonBody(req);
    return Response.json(run[2] === "events" ? svc.clients.event(name, Number(run[1]), b) : svc.clients.finish(name, Number(run[1]), b));
  }
  const st = /^\/storage\/([^/]+)\/(.+)$/.exec(p);
  if (st) return svc.clients.storage(name, decodeURIComponent(st[1]!), st[2]!, req, url);
  return Response.json({ error: "Not found" }, { status: 404 });
}

export function makeHandler(svc: Service) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/health") return Response.json({ ok: true, version: VERSION_STRING, host: svc.serverName });
      // The forced command for SSH hosts: no secret in it, and the install command checks its hash.
      if (url.pathname === "/arca-src.sh" && req.method === "GET")
        return new Response(commands.arcaSrc.text, { headers: { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-cache" } });
      if (!url.pathname.startsWith("/api/") && url.pathname !== "/mcp") return serveUi(url.pathname, req);

      // One-time links: the link itself is the credential (inbox uploads, downloads of restored files).
      const up = /^\/api\/inbox\/uploads\/([\w-]+)\/([\w-]+)$/.exec(url.pathname);
      if (up) return req.method === "PUT" ? await svc.inbox.receive(up[1]!, up[2]!, req) : Response.json({ error: "PUT the file here" }, { status: 405, headers: { Allow: "PUT" } });
      const dl = /^\/api\/downloads\/([\w-]+)$/.exec(url.pathname);
      if (dl && req.method === "GET") return await svc.inbox.send(dl[1]!);

      // Sign-in: exchange a token for a session cookie.
      if (url.pathname === "/api/session" && req.method === "POST") {
        const b = await jsonBody(req);
        const found = typeof b.token === "string" ? tokenFromSecret(svc.cfg.tokens, b.token) : null;
        // Client and inbox-only tokens are for machines and agents, not for the web UI.
        const who = found?.scopes.includes("client") || found?.scopes.every((x) => x === "inbox") ? null : found;
        if (!who) {
          await Bun.sleep(400); // slows down guessing
          return Response.json({ error: "This token is not valid on this server", reason: "invalid" }, { status: 401, headers: noStore });
        }
        const cookie = startSession(svc.db, req, who, !!b.remember);
        return Response.json({ name: who.name, scopes: who.scopes }, { headers: { ...noStore, "Set-Cookie": cookie } });
      }

      const auth = resolveCaller(req, svc.cfg.tokens, svc.db);
      if (!auth.ok) {
        if (auth.reason === "csrf") return Response.json({ error: `Missing ${CSRF_HEADER} header` }, { status: 403 });
        return Response.json(
          { error: auth.reason === "revoked" ? "The token of this session was revoked" : auth.reason === "expired" ? "The session has expired" : "Token required", reason: auth.reason },
          { status: 401, headers: { "WWW-Authenticate": "Bearer", ...noStore } },
        );
      }
      const who = auth.who;
      if (who.scopes.includes("client") !== url.pathname.startsWith("/api/client/"))
        return Response.json({ error: who.scopes.includes("client") ? "A client token works only for the client API" : "The client API needs a client token" }, { status: 403 });
      admin.noteTokenUse(svc, who, who.scopes.includes("client") ? "client" : auth.via === "session" ? "web" : url.pathname === "/mcp" ? "MCP" : "API");
      if (who.scopes.includes("client")) return await clientApi(svc, who, req, url);
      if (url.pathname === "/mcp") return await handleMcp(svc, who, req);
      if (url.pathname === "/api/recovery/arca-restore" && req.method === "GET") {
        const bin = await admin.restoreBinary();
        if (!bin) return Response.json({ error: "arca-restore is not next to this server's binary (development run?)" }, { status: 404 });
        return new Response(Bun.file(bin.path), {
          headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="arca-restore-${VERSION}-linux-${process.arch === "arm64" ? "arm64" : "x64"}"` },
        });
      }

      if (url.pathname === "/api/session") {
        if (req.method === "GET")
          return Response.json({ name: who.name, scopes: who.scopes, via: auth.via, ...(allowed(who, "read") ? { server: svc.overview().server } : {}) }, { headers: noStore });
        if (req.method === "DELETE") {
          if (auth.sessionId) svc.db.deleteSession(auth.sessionId);
          return Response.json({ ok: true }, { headers: { "Set-Cookie": clearCookie(req) } });
        }
      }
      if (url.pathname === "/api/sessions" && req.method === "DELETE") {
        const closed = svc.db.deleteSessionsOf(who.sha256);
        return Response.json({ closed }, { headers: { "Set-Cookie": clearCookie(req) } });
      }
      const ev = /^\/api\/runs\/(\d+)\/events$/.exec(url.pathname);
      if (ev && req.method === "GET") {
        if (!allowed(who, "read")) return Response.json({ error: `Missing scope "read"` }, { status: 403 });
        assertRunVisible(svc, svc.db.get(Number(ev[1])), who);
        return runEvents(svc, Number(ev[1]), req);
      }

      for (const [method, pattern, scope, h] of ROUTES) {
        const p = match(pattern, url.pathname);
        if (!p || method !== req.method) continue;
        if (!allowed(who, scope)) return Response.json({ error: `Missing scope "${scope}"` }, { status: 403 });
        await limitRoute(svc, who, pattern, p, url);
        const out = await h(svc, p, req, who, url);
        return out instanceof Response ? out : Response.json(out, { headers: noStore });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      return Response.json({ error: e?.message ?? String(e) }, { status });
    }
  };
}
