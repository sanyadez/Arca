/**
 * Clients: machines running `arca client` that back up their own folders (sources `client://<name>/path`).
 *
 * A client calls the server, never the other way round, so it works behind NAT: it long-polls for jobs,
 * runs the backup with the same core locally (chunking, deduplication and encryption happen on the client),
 * reaches the repository through the storage proxy below, streams progress and log lines, and reports the
 * result. Schedules, the queue, the history and retention stay on the server. The server can also ask a client
 * to read a folder, so that the source wizard can show what is on the machine.
 *
 * The storage proxy only appends: a client may add data, index and snapshot files (named by the sha256 of
 * their contents, which is checked) and manage locks, nothing else. A stolen client token cannot delete or
 * overwrite existing backups, and it reaches the storage only while one of its jobs is running.
 */
import type { CommandConf, CommandResult, DumpSpec, Hooks, Stage } from "../sources/command";
import { createHash } from "node:crypto";
import type { Backend } from "../backends";
import { NotFoundError } from "../backends/types";
import type { FolderSummary } from "../core/source";
import type { Repository } from "../core/repo";
import { parseClientUrl } from "../sources";
import { repoBackend, repoPassword, type Config } from "./config";
import { HttpError, type JobControl } from "./service";

/** A client that polled within this time counts as online. */
export const ONLINE_MS = 75_000;
/** A running job whose client sent nothing for this long has failed. */
const SILENT_MS = 3 * 60_000;
/** A job nobody picked up in this time fails: the client went away. */
const PICKUP_MS = 2 * 60_000;
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

const POLL_MAX_MS = 30_000;
/** A client that is polling takes a request at once; if it does not, it is older than the server or stuck. */
const REQUEST_PICKUP_MS = 10_000;
const REQUEST_ANSWER_MS = 2 * 60_000;

export interface ClientJob {
  runId: number;
  kind: "backup";
  source: string;
  /** Folder on the client machine. */
  path: string;
  exclude: string[];
  skipCaches?: boolean;
  oneFilesystem?: boolean;
  tags: string[];
  owner?: string;
  repo: string;
  password: string;
  /** Whether the storage reads parts of files (RemoteBackend uses ranged reads then). */
  ranged: boolean;
  /** A command source: the client runs it (if its client.json allows) and stores the output. */
  command?: CommandConf;
  hooks?: Hooks;
}

export interface ClientBackupResult {
  /** The client knows skipCaches and oneFilesystem; an older one ignores them without a word. */
  options?: boolean;
  id: string;
  changed: number;
  stats: { files: number; dirs: number; bytes: number; newBlobs: number; newBytes: number; errors: number; seconds: number };
  errors: { path: string; error: string }[];
  stages?: Stage[];
  command?: CommandResult | null;
}

/** A question to the client outside any run. Clients that do not know a kind do not answer. */
export type ClientRequest = { id: number } & (
  | { kind: "list"; /** Folder on the client machine. */ path: string }
  | { kind: "containers" }
  | { kind: "defaults"; container: string }
  | { kind: "test"; command: CommandConf }
  | { kind: "check"; dump?: DumpSpec; run?: string }
);

export type ClientRequestAnswer = ({ ok: true } & Record<string, any>) | { ok: false; error: string };

interface PendingRequest {
  client: string;
  request: ClientRequest;
  settle: (a: ClientRequestAnswer | Error) => void;
  /** Starts the time the client has to answer, once it has taken the request. */
  taken: () => void;
  /** What the client reports while it works (a command test: bytes so far). */
  onProgress?: (p: { bytes: number }) => void;
}

interface Pending {
  client: string;
  job: ClientJob;
  /** Opens what the client writes, to check it before it is stored. */
  repo?: Repository;
  /** Locks this job wrote: the only ones it may delete. */
  locks: Set<string>;
  ctl: JobControl;
  picked: boolean;
  last: number;
  resolve: (r: ClientBackupResult) => void;
  reject: (e: Error) => void;
}

export interface ClientState {
  name: string;
  online: boolean;
  lastSeen: string | null;
  version: string | null;
  host: string | null;
  /** Run id of the job it is running now. */
  running: number | null;
  /** False once its token is gone: the sources that name it cannot run. */
  known: boolean;
}

type Meta = { at: number; version?: string; host?: string };

/** Storage files a client may write: the name is the sha256 of the contents. */
const CONTENT_FILE = /^(?:data\/[0-9a-f]{2}\/|index\/|snapshots\/)([0-9a-f]{64})$/;
const LOCK_FILE = /^locks\/[0-9a-f]{32}$/;
/** How far a client's clock may be from the server's for a lock or a snapshot time. */
const SKEW_MS = 15 * 60 * 1000;
const READABLE = /^(?:config|keys\/[0-9a-f]{64}|data\/[0-9a-f]{2}\/[0-9a-f]{64}|index\/[0-9a-f]{64}|snapshots\/[0-9a-f]{64}|locks\/[0-9a-f]{32})$/;
const LISTABLE = new Set(["keys", "data", "index", "snapshots", "locks"]);

export class ClientHub {
  private seen = new Map<string, Meta>();
  private queued = new Map<string, Pending[]>();
  private running = new Map<number, Pending>();
  private waiters = new Map<string, Set<() => void>>();
  private backends = new Map<string, Backend>();
  private requests = new Map<number, PendingRequest>();
  private requestQueue = new Map<string, PendingRequest[]>();
  private nextRequest = 1;
  requestPickupMs = REQUEST_PICKUP_MS;
  private watchdog: ReturnType<typeof setInterval> | undefined;

  constructor(
    private cfg: () => Config,
    private persist: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void; del: (k: string) => void },
  ) {}

  // ── presence ──

  touch(name: string, meta: { version?: string; host?: string } = {}) {
    const prev = this.seen.get(name) ?? this.persist.get<Meta>(`client:${name}`) ?? undefined;
    const now = Date.now();
    const next: Meta = { at: now, version: meta.version ?? prev?.version, host: meta.host ?? prev?.host };
    this.seen.set(name, next);
    // The database only needs "last seen" for after a restart: write it at most once a minute.
    if (!prev || now - prev.at > 60_000 || prev.version !== next.version || prev.host !== next.host) this.persist.set(`client:${name}`, next);
  }

  state(name: string): ClientState {
    const m = this.seen.get(name) ?? this.persist.get<Meta>(`client:${name}`);
    const run = [...this.running.values()].find((p) => p.client === name);
    return {
      name,
      online: !!m && Date.now() - m.at < ONLINE_MS,
      lastSeen: m ? new Date(m.at).toISOString() : null,
      version: m?.version ?? null,
      host: m?.host ?? null,
      running: run?.job.runId ?? null,
      known: this.names().includes(name),
    };
  }

  /** Online, and heard from since this process started: after a restart "last seen" alone may be from before it. */
  isHere(name: string): boolean {
    return this.seen.has(name) && this.state(name).online;
  }

  /** Clients known from the config: tokens with the client scope. */
  names(): string[] {
    return this.cfg().tokens.filter((t) => t.scopes.includes("client")).map((t) => t.name);
  }

  /** Drop what is remembered about a removed client, so that a new one with its name starts clean. */
  forget(name: string) {
    this.seen.delete(name);
    this.persist.del(`client:${name}`);
  }

  // ── requests: reading a folder on the machine ──

  /** What is in a folder on the client. Throws if the client cannot be asked or does not answer. */
  async listFolder(client: string, path: string): Promise<FolderSummary> {
    const a = await this.ask(client, { kind: "list", path }, `read ${path}`);
    return { files: a.files, size: a.size, dirs: a.dirs, errors: a.errors };
  }

  /** Ask the client something (a folder, its containers, a command test). Throws on its error or silence. */
  ask(
    client: string,
    req: DistributiveOmit<ClientRequest, "id">,
    what: string,
    answerMs = REQUEST_ANSWER_MS,
    o: { onProgress?: (p: { bytes: number }) => void; signal?: AbortSignal } = {},
  ): Promise<Record<string, any>> {
    if (!this.names().includes(client)) throw new Error(`Unknown client "${client}"`);
    const st = this.state(client);
    if (!st.online) throw new Error(`Client ${client} is offline${st.lastSeen ? ` (last seen ${st.lastSeen})` : " (it has never connected)"}`);
    if (st.running) throw new Error(`Client ${client} is running a backup. Try again when it finishes.`);
    const id = this.nextRequest++;
    return new Promise<Record<string, any>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const leave = () => {
        clearTimeout(timer);
        this.requests.delete(id);
        const q = this.requestQueue.get(client);
        if (q) this.requestQueue.set(client, q.filter((x) => x.request.id !== id));
      };
      const fail = (message: string) => {
        leave();
        reject(new Error(message));
      };
      const pending: PendingRequest = {
        client,
        request: { id, ...req } as ClientRequest,
        settle: (a) => {
          leave();
          if (a instanceof Error) reject(a);
          else if (a.ok) resolve(a);
          else reject(new Error(a.error));
        },
        taken: () => {
          clearTimeout(timer);
          timer = setTimeout(() => fail(`Client ${client} took too long to ${what}`), answerMs);
        },
        onProgress: o.onProgress,
      };
      // Cancelled here: the request is dropped, and the client's next progress report is told to stop.
      o.signal?.addEventListener("abort", () => {
        if (!this.requests.has(id)) return;
        leave();
        reject(new DOMException("Cancelled", "AbortError"));
      }, { once: true });
      timer = setTimeout(() => fail(`Client ${client} did not answer. It may be busy, or its Arca may be older than the server's: update it if this repeats.`), this.requestPickupMs);
      this.requests.set(id, pending);
      this.requestQueue.set(client, [...(this.requestQueue.get(client) ?? []), pending]);
      this.wake(client);
    });
  }

  /** Progress of a request the client is working on; `cancel` when nobody waits for it any more. */
  progress(client: string, id: number, p: { bytes?: unknown }) {
    this.touch(client);
    const r = this.requests.get(id);
    if (!r || r.client !== client) return { cancel: true };
    if (typeof p.bytes === "number" && Number.isFinite(p.bytes)) r.onProgress?.({ bytes: p.bytes });
    return { cancel: false };
  }

  answer(client: string, id: number, a: ClientRequestAnswer) {
    this.touch(client);
    const p = this.requests.get(id);
    if (!p || p.client !== client) throw new HttpError(404, `No open request #${id} for this client`);
    p.settle(a);
    return { ok: true };
  }

  // ── jobs, server side ──

  /** Run a backup on the client; resolves with its result. Fails at once if the client is offline. */
  async backup(sourceName: string, job: Omit<ClientJob, "password" | "ranged" | "path"> & { url: string }, ctl: JobControl, repo?: Repository): Promise<ClientBackupResult> {
    const { client, path } = parseClientUrl(job.url);
    if (!this.names().includes(client)) throw new Error(`Unknown client "${client}": add it with arca client add ${client}`);
    const st = this.state(client);
    if (!st.online) throw new Error(`Client ${client} is offline${st.lastSeen ? ` (last seen ${st.lastSeen})` : " (it has never connected)"}`);
    const rc = this.cfg().repos[job.repo]!;
    const full: ClientJob = {
      runId: job.runId,
      kind: "backup",
      source: sourceName,
      path,
      exclude: job.exclude,
      ...(job.skipCaches ? { skipCaches: true } : {}),
      ...(job.oneFilesystem ? { oneFilesystem: true } : {}),
      tags: job.tags,
      owner: job.owner,
      repo: job.repo,
      password: await repoPassword(job.repo, rc),
      ranged: (await this.backend(job.repo)).ranged,
      ...(job.command ? { command: job.command } : {}),
      ...(job.hooks ? { hooks: job.hooks } : {}),
    };
    ctl.log("client", `Waiting for client ${client} to pick up the job`);
    return new Promise<ClientBackupResult>((resolve, reject) => {
      const p: Pending = { client, job: full, repo, locks: new Set(), ctl, picked: false, last: Date.now(), resolve, reject };
      const q = this.queued.get(client) ?? [];
      q.push(p);
      this.queued.set(client, q);
      ctl.signal.addEventListener("abort", () => {
        if (p.picked) return; // the client learns it from the reply to its next event
        this.dropQueued(p);
        reject(new DOMException("cancelled while queued", "AbortError"));
      });
      this.wake(client);
      this.startWatchdog();
    });
  }

  private dropQueued(p: Pending) {
    const q = this.queued.get(p.client);
    if (q) this.queued.set(p.client, q.filter((x) => x !== p));
  }

  private wake(client: string) {
    for (const w of this.waiters.get(client) ?? []) w();
  }

  private startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      const now = Date.now();
      for (const [client, q] of this.queued)
        for (const p of q.filter((x) => now - x.last > PICKUP_MS)) {
          this.dropQueued(p);
          p.reject(new Error(`Client ${client} did not pick up the job (it went offline)`));
        }
      for (const [id, p] of this.running)
        if (now - p.last > SILENT_MS) {
          this.running.delete(id);
          p.reject(new Error(`Client ${p.client} stopped responding during the backup`));
        }
      if (!this.running.size && ![...this.queued.values()].some((q) => q.length)) {
        clearInterval(this.watchdog);
        this.watchdog = undefined;
      }
    }, 5_000);
    this.watchdog.unref?.();
  }

  // ── jobs, client side (the HTTP API) ──

  /** Long poll: the next request or job for this client, or nulls after `waitMs`. */
  async poll(client: string, waitMs: number, signal?: AbortSignal): Promise<{ job: ClientJob | null; request: ClientRequest | null }> {
    const deadline = Date.now() + Math.min(Math.max(waitMs, 0), POLL_MAX_MS);
    for (;;) {
      this.touch(client);
      // Requests first: someone is waiting in the wizard, and a job may then keep the client busy for hours.
      const r = this.requestQueue.get(client)?.shift();
      if (r) {
        r.taken();
        return { job: null, request: r.request };
      }
      const p = this.queued.get(client)?.shift();
      if (p) {
        p.picked = true;
        p.last = Date.now();
        this.running.set(p.job.runId, p);
        p.ctl.log("client", `Client ${client} started the backup`);
        return { job: p.job, request: null };
      }
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) return { job: null, request: null };
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(client) ?? new Set();
        this.waiters.set(client, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, left);
        set.add(done);
        signal?.addEventListener("abort", done);
      });
    }
  }

  private job(client: string, runId: number): Pending {
    const p = this.running.get(runId);
    if (!p || p.client !== client) throw new HttpError(404, `No running job #${runId} for this client`);
    return p;
  }

  /** Progress and log lines from the client. The reply tells it whether the run was cancelled. */
  event(client: string, runId: number, b: { progress?: unknown; logs?: { stage: string; text: string }[] }) {
    this.touch(client);
    const p = this.job(client, runId);
    p.last = Date.now();
    if (b.progress) p.ctl.progress(b.progress);
    for (const l of b.logs ?? []) p.ctl.log(String(l.stage), String(l.text));
    return { cancel: p.ctl.signal.aborted };
  }

  finish(client: string, runId: number, b: { ok: boolean; result?: ClientBackupResult; error?: string; cancelled?: boolean; stages?: Stage[]; command?: CommandResult | null }) {
    this.touch(client);
    const p = this.job(client, runId);
    this.running.delete(runId);
    if (b.ok && b.result) p.resolve(b.result);
    else {
      const e: any = b.cancelled ? new DOMException(b.error ?? "cancelled", "AbortError") : new Error(b.error ?? "the client reported a failure");
      // The client's hooks and its command's result belong to the run even when it failed.
      if (b.stages) e.stages = b.stages;
      if (b.command) e.result = b.command;
      p.reject(e);
    }
    return { ok: true };
  }

  // ── storage proxy ──

  private async backend(repo: string): Promise<Backend> {
    const rc = this.cfg().repos[repo];
    if (!rc) throw new HttpError(404, `Unknown repository: ${repo}`);
    let b = this.backends.get(rc.url);
    if (!b) this.backends.set(rc.url, (b = await repoBackend(rc)));
    return b;
  }

  /** `/api/client/storage/<repo>/f/<path>` and `/api/client/storage/<repo>/list?dir=`. */
  async storage(client: string, repo: string, rest: string, req: Request, url: URL): Promise<Response> {
    this.touch(client);
    const job = [...this.running.values()].find((p) => p.client === client && p.job.repo === repo);
    if (!job) throw new HttpError(403, `No running job of this client uses repository ${repo}`);
    job.last = Date.now();
    const b = await this.backend(repo);

    if (rest === "list" && req.method === "GET") {
      const dir = url.searchParams.get("dir") ?? "";
      if (!LISTABLE.has(dir)) throw new HttpError(403, `Not allowed to list ${dir}`);
      return Response.json({ files: await b.list(dir) });
    }
    if (!rest.startsWith("f/")) throw new HttpError(404, "Not found");
    const path = rest.slice(2);

    if (req.method === "GET" || req.method === "HEAD") {
      if (!READABLE.test(path)) throw new HttpError(403, `Not allowed to read ${path}`);
      if (req.method === "HEAD") return new Response(null, { status: (await b.exists(path)) ? 200 : 404 });
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
      try {
        let data: Uint8Array;
        if (range) {
          const offset = Number(range[1]);
          const length = Number(range[2]) - offset + 1;
          data = b.ranged ? await b.get(path, { offset, length }) : (await b.get(path)).subarray(offset, offset + length);
        } else data = await b.get(path);
        return new Response(data, { status: range ? 206 : 200, headers: { "Content-Type": "application/octet-stream" } });
      } catch (e) {
        if (e instanceof NotFoundError) return Response.json({ error: "not found" }, { status: 404 });
        throw e;
      }
    }

    if (req.method === "PUT") {
      const data = new Uint8Array(await req.arrayBuffer());
      if (LOCK_FILE.test(path)) {
        // The client has the key: a lock it writes must be a shared one, dated now, or it could hold the repository forever.
        const l = this.opened<{ time?: string; exclusive?: boolean }>(job, data, path);
        if (l.exclusive || !(Math.abs(Date.parse(l.time ?? "") - Date.now()) < SKEW_MS)) throw new HttpError(403, `A client may only write a shared lock dated now (${path})`);
        await b.put(path, data);
        job.locks.add(path);
        return Response.json({ ok: true });
      }
      const m = CONTENT_FILE.exec(path);
      if (!m) throw new HttpError(403, `Not allowed to write ${path}`);
      if (createHash("sha256").update(data).digest("hex") !== m[1]) throw new HttpError(400, `Contents of ${path} do not match its name`);
      // Same name means same contents: a repeated upload (a retry) is fine and changes nothing.
      if (await b.exists(path)) return Response.json({ ok: true });
      if (path.startsWith("snapshots/")) {
        // Only a snapshot of its own source, not from the future: otherwise retention of another source could keep a
        // forged snapshot and forget the real ones.
        const s = this.opened<{ source?: string; time?: string }>(job, data, path);
        if (s.source !== job.job.source) throw new HttpError(403, `A snapshot of ${job.job.source} cannot be of source ${JSON.stringify(s.source)}`);
        if (!(Date.parse(s.time ?? "") < Date.now() + SKEW_MS)) throw new HttpError(403, `The snapshot's time ${JSON.stringify(s.time)} is not now`);
      }
      await b.put(path, data);
      return Response.json({ ok: true });
    }

    if (req.method === "DELETE") {
      if (!LOCK_FILE.test(path)) throw new HttpError(403, `Not allowed to delete ${path}`);
      if (!job.locks.has(path)) throw new HttpError(403, `Only a lock this job wrote can be deleted (${path})`);
      await b.delete(path).catch((e) => {
        if (!(e instanceof NotFoundError)) throw e;
      });
      return Response.json({ ok: true });
    }
    throw new HttpError(405, "Method not allowed");
  }

  /** Decrypt what the client sends; without the repository (never in practice) nothing can be checked, so refuse. */
  private opened<T>(job: Pending, data: Uint8Array, path: string): T {
    if (!job.repo) throw new HttpError(403, `Cannot check ${path}`);
    try {
      return job.repo.openSealed<T>(data, path);
    } catch {
      throw new HttpError(400, `${path} does not open with the repository key`);
    }
  }

  async close() {
    clearInterval(this.watchdog);
    for (const b of this.backends.values()) await b.close().catch(() => {});
    this.backends.clear();
  }
}
