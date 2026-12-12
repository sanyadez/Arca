/**
 * Service: open repositories, a job queue (one job per repository at a time),
 * the scheduler and run history. The HTTP API and MCP are thin wrappers over this class.
 */
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomHex, type KdfParams } from "../core/crypto";
import { Repository, type Snapshot } from "../core/repo";
import { backup } from "../core/backup";
import { restore } from "../core/restore";
import { copySnapshots } from "../core/copy";
import { check, forget, prune, repairIndex } from "../core/maintenance";
import { integrityView, loadCheck, loadDamage, noteDamage, noteForgotten, noteRepaired, prunePause, saveCheck, snapshotMarks } from "./integrity";
import { RESTORE_TEST_DEFAULTS, RestoreTestIncomplete, checkScratch, freeBytes, makeRunDir, newSeed, removeRunDir, testSnapshot, type RestoreTestProblem, type SourceTestResult } from "../core/restoretest";
import { setLockOwner, withLock } from "../core/lock";
import { findNode, walkTree, type ListedNode } from "../core/tree";
import { isEmptyPolicy, applyRetention } from "../core/retention";
import { Differ, searchSnapshots } from "../core/diff";
import { loadTree } from "../core/tree";
import { formatBytes, formatDuration } from "../util";
import { S3Backend, keepsDeleted, type BucketProtection } from "../backends/s3";
import { homedir, hostname } from "node:os";
import { existsSync } from "node:fs";
import { VERSION_STRING } from "../version";
import { commandPlace, hookPlace, isClientSource, isInboxSource, isRemoteSource, openSource, parseClientUrl, runnerFor } from "../sources";
import { CommandSource, SshRunner, commandText, defaultFileName, runHook, type CommandResult, type HookResult, type Stage } from "../sources/command";
import { type Config, type CopyConf, type RestoreTestConf, type SourceConf, repoBackend, repoPassword } from "./config";
import { setSessionDays } from "./auth";
import { Cron } from "./cron";
import { type CopyState, copySelection, forgetCopied, noteCopied, plan as planOfCopy, samePlace, tidyCopied } from "./copies";
import { Heartbeat } from "./heartbeat";
import { Scheduler, type Job } from "./scheduler";
import { RunsDb, type Run, type RunKind } from "./db";
import { LiveRun } from "./live";
import type { ConfigStore } from "./configstore";
import { ClientHub } from "./clients";
import { Inbox, type UploadMeta } from "./inbox";
import type { Source } from "../core/source";
import { Notifier, failingRun, type Problems } from "./notify";

export const DEFAULT_PRUNE = "30 4 * * 0";
export const DEFAULT_CHECK = "0 5 * * *";

type Log = (msg: string) => void;

export class Service {
  readonly db: RunsDb;
  /** Key derivation for new passwords (tests set a fast one); undefined: the default. */
  kdf: KdfParams | undefined;
  private repos = new Map<string, Promise<Repository>>();
  private queues = new Map<string, Promise<unknown>>();
  private active = new Map<number, LiveRun>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private crons = new Map<string, Cron>();
  readonly clients: ClientHub;
  readonly notifier: Notifier;
  readonly inbox: Inbox;
  readonly heartbeat: Heartbeat;

  constructor(
    readonly cfg: Config,
    readonly log: Log = (m) => console.log(m),
    db?: RunsDb,
    /** Lets the API change the config file (admin forms of the web UI). */
    readonly configStore?: ConfigStore,
  ) {
    this.db = db ?? new RunsDb(join(cfg.dataDir, "runs.sqlite"));
    this.notifier = new Notifier(this);
    this.inbox = new Inbox(this);
    this.heartbeat = new Heartbeat(this);
    this.clients = new ClientHub(() => this.cfg, { get: (k) => this.db.getValue(k), set: (k, v) => this.db.setValue(k, v), del: (k) => this.db.deleteValue(k) });
    this.listenActive = { ...cfg.listen };
    this.applyServerSettings();
  }

  /** The address the HTTP server was started on: a changed listen address applies after a restart. */
  readonly listenActive: { host: string; port: number };
  private startZone = process.env.TZ;

  /** How this server is labelled: the configured name, else the host name. */
  get serverName(): string {
    return this.cfg.name || hostname();
  }

  /** Time zone and session length apply at once; schedules are matched in local time. */
  private applyServerSettings() {
    const tz = this.cfg.timeZone ?? this.startZone;
    if (tz) process.env.TZ = tz;
    else delete process.env.TZ;
    setSessionDays(this.cfg.sessionDays);
  }

  /** Switch to a new config without a restart: open repositories whose address or password changed are reopened. */
  applyConfig(next: Config) {
    for (const [name, p] of this.repos) {
      const a = this.cfg.repos[name];
      const b = next.repos[name];
      if (!b || a?.url !== b.url || a?.passwordFile !== b.passwordFile || JSON.stringify(a?.s3 ?? null) !== JSON.stringify(b.s3 ?? null) || JSON.stringify(a?.webdav ?? null) !== JSON.stringify(b.webdav ?? null)) {
        this.repos.delete(name);
        void p.then((r) => r.close()).catch(() => {});
      }
    }
    this.cfg.tokens = next.tokens;
    this.cfg.repos = next.repos;
    this.cfg.sources = next.sources;
    this.cfg.restoreRoot = next.restoreRoot;
    this.cfg.notifications = next.notifications;
    this.cfg.name = next.name;
    this.cfg.timeZone = next.timeZone;
    this.cfg.sessionDays = next.sessionDays;
    this.cfg.listen = next.listen;
    this.cfg.catchUp = next.catchUp;
    this.cfg.heartbeat = next.heartbeat;
    this.applyServerSettings();
    this.log("config changed from the API");
  }

  // ── repositories ──

  repo(name: string): Promise<Repository> {
    const rc = this.cfg.repos[name];
    if (!rc) throw new HttpError(404, `Unknown repository: ${name}`);
    let p = this.repos.get(name);
    if (!p) {
      p = (async () => {
        const repo = await Repository.open(await repoBackend(rc), await repoPassword(name, rc));
        // Remembered so that a new address can be checked against it even when the old one is gone.
        if (this.db.getValue<string>(`repo-id:${name}`) !== repo.id) this.db.setValue(`repo-id:${name}`, repo.id);
        return repo;
      })();
      p.catch(() => this.repos.delete(name));
      this.repos.set(name, p);
    }
    return p;
  }

  /** Runs (live or queued) on a repository right now. */
  busy(repo: string) {
    return [...this.active.values()].filter((a) => a.repo === repo || a.to === repo).map((a) => a.summary());
  }

  /** Serialised per repository: two jobs never run against the same storage at once. */
  private serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(repo) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.queues.set(repo, next.catch(() => {}));
    return next;
  }

  source(name: string) {
    const s = this.cfg.sources[name];
    if (!s) throw new HttpError(404, `Unknown source: ${name}`);
    return s;
  }

  // ── jobs ──

  /**
   * Queue a job. Returns the run id immediately along with a promise of the result.
   * Errors are not thrown to the caller — they go to the history (status=error) and the log.
   */
  private enqueue(
    kind: RunKind,
    repo: string,
    source: string | null,
    trigger: string,
    fn: (r: Repository, ctl: JobControl, runId: number) => Promise<{
      /** "error": the job ran to the end and found problems (a check); its details are kept. */
      status?: "ok" | "warning" | "error";
      summary: string;
      snapshot?: string;
      details?: unknown;
    }>,
    /** A copy: the repository it writes to. It waits in that one's queue; the first one is only read. */
    to?: string,
  ): { runId: number; done: Promise<Run> } {
    const runId = this.db.start(kind, repo, source, trigger);
    const live = new LiveRun(runId, kind, repo, source, trigger, to);
    this.active.set(runId, live);
    const job = async () => {
      const label = `${kind}${source ? " " + source : ""} → ${repo} (#${runId}, ${trigger})`;
      const ctl: JobControl = {
        signal: live.abort.signal,
        progress: (p) => live.setProgress(p),
        log: (stage, text) => live.addLog(stage, text),
      };
      try {
        if (live.abort.signal.aborted) throw new DOMException("cancelled while queued", "AbortError");
        this.db.markRunning(runId);
        live.setRunning();
        live.addLog("run", `Run #${runId} started by ${trigger}: ${kind}${source ? " " + source : ""} → ${repo}`);
        const r = await this.repo(repo);
        const res = await fn(r, ctl, runId);
        live.addLog("run", `Finished: ${res.summary}`);
        this.db.finish(runId, res.status ?? "ok", res.summary, { ...res, details: { ...(res.details as object), log: live.log.slice(-300) } });
        this.log(`${res.status === "warning" ? "WARNING" : res.status === "error" ? "ERROR" : "ok"}: ${label}: ${res.summary}`);
      } catch (e: any) {
        // The server is stopping (also when that came out as some other error, such as a closed connection).
        const cutOff = this.stopping && !live.cancelled && live.abort.signal.aborted;
        const cancelled = e?.name === "AbortError" || cutOff;
        const msg = cancelled ? (cutOff ? "server stopped" : cancelSummary(live)) : (e?.message ?? String(e));
        live.addLog("run", cancelled ? `Cancelled: ${msg}` : `Failed: ${msg}`);
        this.db.finish(runId, cancelled ? "interrupted" : "error", msg, { details: { ...(e?.details ?? {}), log: live.log.slice(-300) } });
        if (cutOff) this.db.noteCutOff(runId);
        this.log(`${cancelled ? "cancelled" : "ERROR"}: ${label}: ${msg}`);
      } finally {
        this.active.delete(runId);
        live.finish(this.db.get(runId)!);
      }
      try {
        this.notifier.runFinished(this.db.get(runId)!);
      } catch (e: any) {
        this.log(`notifications: ${e?.message ?? e}`);
      }
      if (kind !== "restore" && kind !== "restore-test")
        for (const r of to ? [repo, to] : [repo]) void this.computeRepoStats(r).catch((e) => this.log(`stats ${r}: ${e?.message ?? e}`));
      const run = this.db.get(runId)!;
      if ((kind === "backup" || kind === "upload") && run.snapshot) this.copyAfter(repo, run);
      if (kind === "copy" && run.details?.copied?.length) this.copyAfter(to!, run); // and on to the next one, if that is set up
      return run;
    };
    if (kind !== "prune" && kind !== "repair") return { runId, done: this.track(this.serial(to ?? repo, job)) };
    // These need the repository for themselves. A copy that reads it may take hours: wait for it outside the queue, so
    // that backups go on meanwhile.
    const alone = async (): Promise<Run> => {
      for (;;) {
        while (this.readers.get(repo)?.size && !live.abort.signal.aborted) await Promise.race([...this.readers.get(repo)!, aborted(live.abort.signal)]);
        const r = await this.serial(repo, async () => {
          if (this.readers.get(repo)?.size && !live.abort.signal.aborted) return null;
          const p = job();
          this.alone.set(repo, p);
          return p.finally(() => this.alone.delete(repo));
        });
        if (r) return r;
      }
    };
    return { runId, done: this.track(alone()) };
  }

  /** Every job not finished yet, also one that waits outside the queues. */
  private jobs = new Set<Promise<unknown>>();
  private track<T>(p: Promise<T>): Promise<T> {
    this.jobs.add(p);
    void p.catch(() => {}).then(() => this.jobs.delete(p));
    return p;
  }

  /** Copies reading a repository now, and a prune or repair that has it for itself. */
  private readers = new Map<string, Set<Promise<unknown>>>();
  private alone = new Map<string, Promise<unknown>>();

  /**
   * Copy the snapshots of a repository to the one its settings name. It runs in the queue of the target. A prune of the
   * first repository already running is waited for; nothing waits for a job that has not started, so A→B and B→A
   * cannot wait for each other.
   */
  runCopy(repoName: string, trigger: string) {
    const c = this.cfg.repos[repoName]?.copy;
    if (!this.cfg.repos[repoName]) throw new HttpError(404, `Unknown repository: ${repoName}`);
    if (!c) throw new HttpError(409, `${repoName} is not copied anywhere: choose where first`);
    return this.enqueue("copy", repoName, null, trigger, async (_shared, ctl) => {
      while (this.alone.has(repoName)) {
        ctl.log("copy", `Waiting for a prune of ${repoName} to finish`);
        await Promise.race([this.alone.get(repoName), aborted(ctl.signal)]);
        ctl.signal.throwIfAborted();
      }
      const reading = Promise.withResolvers<void>();
      const readers = this.readers.get(repoName) ?? new Set();
      this.readers.set(repoName, readers.add(reading.promise));
      const opened: Repository[] = [];
      try {
        // Objects of its own: other jobs reload the index of the shared ones while this one works.
        for (const n of [repoName, c.to]) opened.push(await Repository.open(await repoBackend(this.cfg.repos[n]!), await repoPassword(n, this.cfg.repos[n]!)));
        const [from, to] = opened as [Repository, Repository];
        const sel = await copySelection(this.db, c, from, to);
        ctl.log("copy", `From ${repoName} to ${c.to}${c.sources ? `, sources: ${c.sources.join(", ")}` : ""}`);
        const r = await copySnapshots(from, to, {
          ...sel,
          signal: ctl.signal,
          onProgress: ctl.progress,
          onLog: ctl.log,
          onCopied: (key, id) => noteCopied(this.db, from, to, key, id),
        });
        await tidyCopied(this.db, from, to);
        const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
        const bad = [...r.unreadable].map(([id, reason]) => ({ id, reason }));
        let summary = `to ${c.to}: ${r.copied.length ? `${n(r.copied.length, "snapshot")}, +${formatBytes(r.newBytes)}` : "nothing new"}`;
        if (r.removed.length) summary += ` · retention removed ${r.removed.length}`;
        if (r.failed.length) summary = `${n(r.failed.length, "snapshot")} not copied (${r.failed[0]!.source}: ${r.failed[0]!.error}) · ${summary}`;
        else if (bad.length) summary = `${n(bad.length, "damaged snapshot")} in ${repoName} (${bad.map((b) => b.id.slice(0, 12)).join(", ")}) · ${summary}`;
        return {
          status: r.failed.length ? "error" : bad.length ? "warning" : "ok",
          summary,
          details: {
            to: c.to,
            copied: r.copied.slice(-200),
            failed: r.failed.slice(0, 200),
            removed: r.removed,
            already: r.already,
            newBytes: r.newBytes,
            ...(bad.length ? { unreadableSnapshots: bad } : {}),
          },
        };
      } catch (e: any) {
        e.details = { ...(e?.details ?? {}), to: c.to };
        throw e;
      } finally {
        for (const r of opened) await r.close().catch(() => {});
        readers.delete(reading.promise);
        reading.resolve();
        // The shared one does not know the new packs yet; this is its queue, so no job uses it now.
        await this.repos.get(c.to)?.then((r) => r.reloadIndex()).catch(() => {});
      }
    }, c.to);
  }

  /** After a backup, an upload or a copy into the repository: its own copy, unless it goes by a schedule or one is already waiting. */
  private copyAfter(repoName: string, run: Run) {
    const c = this.cfg.repos[repoName]?.copy;
    if (!c || c.schedule || this.stopping) return;
    if (run.source && c.sources && !c.sources.includes(run.source)) return;
    if ([...this.active.values()].some((a) => a.kind === "copy" && a.repo === repoName && a.status === "queued")) return;
    this.runCopy(repoName, `after:${run.id}`);
  }

  /** How the copy of a repository stands; null when it is not copied. Numbers are those after the last job on either side. */
  copyView(repoName: string) {
    const c = this.cfg.repos[repoName]?.copy;
    if (!c) return null;
    const st = this.db.getValue<CopyState>(`copy-state:${repoName}`);
    const last = this.db.list({ kind: "copy", repo: repoName, limit: 1 })[0];
    const good = this.db.lastGood("copy", { repo: repoName });
    const running = [...this.active.values()].find((a) => a.kind === "copy" && a.repo === repoName);
    return {
      ...c,
      sources: c.sources ?? null,
      next: c.schedule ? this.nextAt(c.schedule) : null,
      state: st?.to === c.to ? st : null,
      samePlace: samePlace(this.cfg.repos[repoName]!.url, this.cfg.repos[c.to]?.url ?? ""),
      last: last ? { id: last.id, status: last.status, started: last.started, finished: last.finished, summary: last.summary } : null,
      lastGood: good?.details?.to === c.to ? good.finished : null,
      running: running ? running.summary() : null,
    };
  }

  async computeCopyState(repoName: string) {
    const c = this.cfg.repos[repoName]?.copy;
    if (!c) return this.db.deleteValue(`copy-state:${repoName}`);
    const [from, to] = [await this.repo(repoName), await this.repo(c.to)];
    const p = await planOfCopy(this.db, c, from, to);
    this.db.setValue(`copy-state:${repoName}`, { to: c.to, behind: p.todo.length, copies: p.copies.length, newest: p.newest, at: new Date().toISOString() } satisfies CopyState);
  }

  /** For the settings form: how much these settings would copy now. */
  async copyPreview(repoName: string, c: Omit<CopyConf, "to"> & { to: string }) {
    for (const n of [repoName, c.to]) if (!this.cfg.repos[n]) throw new HttpError(404, `Unknown repository: ${n}`);
    const [from, to] = [await this.repo(repoName), await this.repo(c.to)];
    if (from.id === to.id) throw new HttpError(400, `${c.to} is the same repository under another name`);
    const p = await planOfCopy(this.db, c, from, to);
    // The newest of each source, whole: what a first copy moves at least, before deduplication.
    const latest = new Map(p.todo.map((x) => [`${x.snapshot.host}\0${x.snapshot.source}`, x.snapshot.stats?.bytes ?? 0]));
    return { snapshots: p.todo.length, already: p.already.length, bytes: [...latest.values()].reduce((a, b) => a + b, 0), samePlace: samePlace(this.cfg.repos[repoName]!.url, this.cfg.repos[c.to]!.url) };
  }

  /** Names of the repositories this server knows, by their id (to say where a copied snapshot came from). */
  private repoNames() {
    return new Map(Object.keys(this.cfg.repos).map((n) => [this.db.getValue<string>(`repo-id:${n}`) ?? "", n]));
  }

  activeRuns() {
    return [...this.active.values()].map((a) => a.summary());
  }

  live(runId: number): LiveRun | undefined {
    return this.active.get(runId);
  }

  cancel(runId: number): boolean {
    const a = this.active.get(runId);
    if (!a) return false;
    a.cancelled = true;
    this.db.markCancelling(runId);
    a.abort.abort();
    return true;
  }

  runBackup(sourceName: string, trigger: string) {
    const s = this.source(sourceName);
    if (isInboxSource(s.path)) throw new HttpError(409, `${sourceName} is an inbox: agents upload into it, there is nothing to back up`);
    const res = this.enqueue("backup", s.repo, sourceName, trigger, async (repo, ctl, runId) => {
      const stages: Stage[] = [];
      const onClient = isClientSource(s.path);
      // Hooks of a client source run on the client, around its own backup; the rest run here or over SSH.
      const hooks = onClient ? {} : (s.hooks ?? {});
      const hookRunner = hooks.before || hooks.after ? runnerFor(hookPlace(s.path), s.ssh) : null;
      // A new SSH connection per run: sshd reads the key's line (what arca-src allows) only when connecting.
      if (hookRunner instanceof SshRunner) await hookRunner.fresh();
      const env = { ARCA_SOURCE: sourceName, ARCA_RUN: String(runId) };
      let stop: string | null = null;
      if (hooks.before) {
        ctl.log("before", `Before: ${hooks.before.command}`);
        const h = await runHook(hookRunner!, "before", hooks.before, env, ctl.signal);
        stages.push(h);
        ctl.log("before", h.error ? `Before command failed: ${h.error}` : `Before command finished in ${formatDuration(h.durationMs)}`);
        if (h.error && (hooks.before.onFail ?? "stop") === "stop") stop = `Before command failed: ${h.error}`;
      }
      let res: Awaited<ReturnType<typeof this.backupOnce>> | null = null;
      let failure: any = null;
      const t0 = Date.now();
      try {
        if (stop) throw new Error(stop);
        res = await this.backupOnce(sourceName, s, repo, ctl, runId, trigger);
        stages.push({ stage: "backup", status: res.status === "warning" ? "warning" : "ok", startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0, summary: res.summary });
      } catch (e: any) {
        failure = e;
        if (!stop) stages.push({ stage: "backup", status: e?.name === "AbortError" ? "interrupted" : "error", startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0, error: e?.message ?? String(e) });
        for (const st of e?.stages ?? []) stages.splice(stages.length - 1, 0, st); // a client's own hooks
      }
      if (res?.stages) stages.splice(stages.length - 1, 0, ...res.stages.filter((x: Stage) => x.stage === "before"));
      if (hooks.after && ((hooks.after.when ?? "always") === "always" || !failure)) {
        const status = failure ? "error" : res!.status ?? "ok";
        ctl.log("after", `After: ${hooks.after.command}`);
        const h = await runHook(hookRunner!, "after", hooks.after, { ...env, ARCA_STATUS: status, ...(res?.snapshot ? { ARCA_SNAPSHOT: res.snapshot } : {}) });
        stages.push(h);
        ctl.log("after", h.error ? `After command failed: ${h.error}` : `After command finished in ${formatDuration(h.durationMs)}`);
      }
      if (res?.stages) stages.push(...res.stages.filter((x: Stage) => x.stage === "after"));
      const after = stages.find((x) => x.stage === "after" && x.status === "error") as HookResult | undefined;
      if (failure) {
        if (failure?.name !== "AbortError" && after) failure.message = `${failure.message} · After command failed too: ${after.error}`;
        failure.details = { ...(failure.details ?? {}), stages, ...(failure.result ? { command: failure.result } : {}), ...(after ? { afterFailed: true, hasBefore: !!(hooks.before ?? s.hooks?.before) } : {}) };
        throw failure;
      }
      const r = res!;
      if (after) {
        // The snapshot is fine, the service may still be down: a warning, and the notification says so.
        r.status = "warning";
        r.summary = `After command failed: ${after.error} · ${r.summary}`;
      }
      return { ...r, details: { ...(r.details as object), ...(stages.length ? { stages } : {}), ...(after ? { afterFailed: true, hasBefore: !!(hooks.before ?? s.hooks?.before) } : {}) } };
    });
    return res;
  }

  /** The backup itself, without hooks: a folder, a command, or a job for the client. */
  private async backupOnce(sourceName: string, s: SourceConf, repo: Repository, ctl: JobControl, runId: number, trigger: string) {
    {
      const tags = [...(s.tags ?? []), triggerTag(trigger)];
      let r: { options?: boolean; id: string; changed: number; stats: NonNullable<Snapshot["stats"]>; errors: { path: string; error: string }[]; unreadable?: Map<string, string>; stages?: Stage[]; command?: CommandResult | null };
      if (isClientSource(s.path)) {
        // The client chunks, encrypts and writes through the storage proxy; this repository only reads the result.
        r = await this.clients.backup(sourceName, { runId, kind: "backup", source: sourceName, url: s.path, exclude: s.exclude ?? [], skipCaches: s.skipCaches, oneFilesystem: s.oneFilesystem, tags, owner: s.owner, repo: s.repo, ...(s.command ? { command: s.command } : {}), ...(s.hooks ? { hooks: s.hooks } : {}) }, ctl, repo);
        await repo.reloadIndex();
      } else {
        await repo.reloadIndex();
        const from = s.command ? await this.commandSource(sourceName, s) : openSource(s.path, s.ssh, s);
        if (from instanceof CommandSource) ctl.log("command", `Running on ${from.runner.where}: ${commandText(s.command!)}`);
        const b = await withLock(repo, false, `backup ${sourceName}`, () =>
          backup(repo, { from, source: sourceName, exclude: s.command ? undefined : s.exclude, tags, owner: s.owner, signal: ctl.signal, onProgress: ctl.progress, onLog: ctl.log }),
        ).finally(() => from.close());
        r = { id: b.id, changed: b.changed, stats: b.snapshot.stats!, errors: b.errors, unreadable: b.unreadable, command: from instanceof CommandSource ? from.result : undefined };
        if (r.command) ctl.log("command", `Exit code 0, ${formatBytes(r.command.bytes)} in ${formatDuration(r.command.durationMs)}${r.command.complete ? ", the dump is complete" : ""}`);
      }
      const st = r.stats;
      let summary = `+${formatBytes(st.newBytes)}, ${r.changed} file${r.changed === 1 ? "" : "s"} changed · snapshot ${r.id.slice(0, 8)}`;
      const ignored = isClientSource(s.path) && !s.command && (s.skipCaches || s.oneFilesystem) && !r.options;
      if (ignored) ctl.log("client", "This client is older than the server and knows neither cache folders nor file system limits: nothing was skipped. Update Arca on it.");
      let forgotten: string[] = [];
      if (s.retention && !isEmptyPolicy(s.retention)) {
        const f = await withLock(repo, false, `forget ${sourceName}`, () =>
          forget(repo, s.retention!, { filter: (x) => x.source === sourceName }),
        );
        forgotten = f.removed;
        if (forgotten.length) summary += ` · retention removed ${forgotten.length}`;
      }
      if (r.errors.length) summary = `${r.errors.length} file${r.errors.length === 1 ? "" : "s"} unreadable · ${summary}`;
      if (ignored) summary += " · update the client: it does not skip caches or other file systems yet";
      // Damaged snapshot files no longer stop the backup, but they must stay visible until someone removes them.
      if (!forgotten.length) await repo.listSnapshots(); // refresh repo.unreadable (cheap: snapshots are cached)
      const badSnaps = [...repo.unreadable].map(([id, reason]) => ({ id, reason }));
      if (badSnaps.length)
        summary = `${badSnaps.length} damaged snapshot${badSnaps.length === 1 ? "" : "s"} in the repository (${badSnaps.map((b) => b.id.slice(0, 12)).join(", ")}) · ${summary}`;
      if (s.command) summary = `${formatBytes(st.bytes)} ${s.command.preset === "custom" ? "output" : "dump"} · ${summary.replace(/, \d+ files? changed/, "")}`;
      return {
        status: (r.errors.length || badSnaps.length || (ignored && s.oneFilesystem) ? "warning" : "ok") as "ok" | "warning" | "error",
        summary,
        snapshot: r.id,
        stages: r.stages,
        details: { stats: st, errors: r.errors.slice(0, 200), forgotten, ...(badSnaps.length ? { unreadableSnapshots: badSnaps } : {}), ...(r.command ? { command: r.command } : {}) } as Record<string, unknown>,
      };
    }
  }

  /** The source of a command source on this server or an SSH host. */
  private async commandSource(name: string, s: SourceConf) {
    const place = commandPlace(s.path);
    const password = s.command!.passwordFile ? (await readFile(s.command!.passwordFile, "utf8")).split("\n")[0] : undefined;
    const runner = runnerFor(place, s.ssh);
    if (runner instanceof SshRunner && !s.hooks?.before) await runner.fresh();
    return new CommandSource(runner, s.command!, s.command!.fileName ?? defaultFileName(name, s.command!), password, place.kind === "ssh" ? place.host : undefined);
  }

  /** Run the After command of a finished backup again (the service may still be down); the attempt joins the run. */
  async retryAfter(runId: number) {
    const run = this.db.get(runId);
    if (!run || run.kind !== "backup" || !run.source) throw new HttpError(404, `No backup run #${runId}`);
    const s = this.source(run.source);
    if (!s.hooks?.after) throw new HttpError(409, `${run.source} has no After command`);
    if (isClientSource(s.path)) throw new HttpError(409, "The After command of a client source runs on the client: run it there");
    const d = (run.details ?? {}) as any;
    const runner = runnerFor(hookPlace(s.path), s.ssh);
    if (runner instanceof SshRunner) await runner.fresh();
    const h = await runHook(runner, "after", s.hooks.after, {
      ARCA_SOURCE: run.source,
      ARCA_RUN: String(runId),
      ARCA_STATUS: run.status === "warning" || run.status === "ok" ? (d.afterFailed ? "ok" : run.status) : "error",
      ...(run.snapshot ? { ARCA_SNAPSHOT: run.snapshot } : {}),
    });
    const stages = [...(d.stages ?? []), { ...h, retry: true }];
    this.db.setDetails(runId, { ...d, stages, ...(h.error ? {} : { afterRecovered: h.startedAt }) });
    this.log(`after again for run #${runId}: ${h.error ?? "ok"}`);
    return h;
  }

  /** One inbox upload (staged by Inbox) becomes one snapshot of the source; then the source's retention. */
  runUpload(sourceName: string, from: Source, meta: UploadMeta) {
    const s = this.source(sourceName);
    return this.enqueue("upload", s.repo, sourceName, `mcp:${meta.agent}`, async (repo, ctl) => {
      await repo.reloadIndex();
      const tags = [...(s.tags ?? []), `agent:${meta.agent}`, ...(meta.session ? [`session:${meta.session}`] : []), "mcp"];
      const b = await withLock(repo, false, `upload ${sourceName}`, () =>
        backup(repo, { from, source: sourceName, tags, note: meta.note, owner: s.owner, signal: ctl.signal, onProgress: ctl.progress, onLog: ctl.log }),
      );
      const files = await uploadedFiles(repo, b.snapshot.tree, b.snapshot.parent);
      const st = b.snapshot.stats!;
      let summary = `${meta.files} file${meta.files === 1 ? "" : "s"} · +${formatBytes(st.newBytes)} new · snapshot ${b.id.slice(0, 8)}`;
      let forgotten: string[] = [];
      if (s.retention && !isEmptyPolicy(s.retention)) {
        forgotten = (await withLock(repo, false, `forget ${sourceName}`, () => forget(repo, s.retention!, { filter: (x) => x.source === sourceName }))).removed;
        if (forgotten.length) summary += ` · retention removed ${forgotten.length}`;
      }
      if (b.errors.length) summary = `${b.errors.length} file${b.errors.length === 1 ? "" : "s"} unreadable · ${summary}`;
      return {
        status: b.errors.length ? "warning" : "ok",
        summary,
        snapshot: b.id,
        details: { stats: st, ...meta, files: meta.files, list: files.slice(0, 200), forgotten, errors: b.errors.slice(0, 50) },
      };
    });
  }

  runPrune(repoName: string, trigger: string) {
    return this.enqueue("prune", repoName, null, trigger, async (repo) => {
      // With data missing or damaged, prune could repack or drop what is still needed: wait for a clean check.
      const paused = prunePause(this.db, repoName);
      if (paused) throw new Error(paused);
      await repo.reloadIndex();
      const p = await withLock(repo, true, "prune", () => prune(repo));
      // Versioning or object lock: a delete leaves the old version in the bucket until its lifecycle rule removes it.
      const prot = repo.backend instanceof S3Backend ? await repo.backend.protection().catch(() => null) : null;
      return pruneResult(p, prot);
    });
  }

  runCheck(repoName: string, trigger: string, readData?: number) {
    const share = readData ?? this.cfg.repos[repoName]?.checkReadData ?? 0.05;
    return this.enqueue("check", repoName, null, trigger, async (repo, _ctl, runId) => {
      await repo.reloadIndex();
      const c = await withLock(repo, false, "check", () => check(repo, { readData: share }));
      saveCheck(this.db, repoName, runId, share, c);
      const read = share >= 1 ? "read all data" : share > 0 ? `read ${Math.round(share * 100)}% of data` : "structure only";
      const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
      const summary = `${read}, ${n(c.errors.length, "error")}` + (c.warnings.length ? ` · ${n(c.warnings.length, "warning")}` : "") + (c.errors.length ? `; first: ${c.errors[0]}` : "");
      // The run keeps a short version; the full result is kept with the repository (integrity).
      const details = { ...c, badBlobs: c.badBlobs.length, problems: c.problems.map((p) => ({ ...p, affected: p.affected.slice(0, 10) })) };
      return { status: c.errors.length ? "error" : c.warnings.length ? "warning" : "ok", summary, details };
    });
  }

  /** Drop index entries for the data the last check found missing or damaged, so the next backups upload it again. */
  runRepair(repoName: string, trigger: string, dryRun = false) {
    return this.enqueue("repair", repoName, null, trigger, async (repo, _ctl, runId) => {
      await repo.reloadIndex();
      // Damaged blobs only from a check made after the last repair: since then a backup may have uploaded them again.
      const last = loadCheck(this.db, repoName);
      const bad = last && !last.repaired ? last.result.badBlobs : [];
      const r = await withLock(repo, true, "repair", () => repairIndex(repo, { badBlobs: bad, dryRun }));
      if (!dryRun) noteRepaired(this.db, repoName, runId, trigger, r);
      const what = `${r.dropped} index entr${r.dropped === 1 ? "y" : "ies"} (${r.missingPacks.length} missing pack${r.missingPacks.length === 1 ? "" : "s"}, ${r.damagedBlobs} damaged blob${r.damagedBlobs === 1 ? "" : "s"})`;
      return { summary: dryRun ? `Would drop ${what}` : r.dropped ? `Dropped ${what}; the next backups upload that data again` : "Nothing to repair: the index matches the storage", details: r };
    });
  }

  // ── restore test ──

  /** The settings a restore test of the repository runs with (config, defaults, then what the caller overrides). */
  restoreTestSettings(repoName: string, over: Partial<RestoreTestConf> = {}) {
    const c = this.cfg.repos[repoName]?.restoreTest ?? {};
    const t = { ...c, ...over };
    return {
      enabled: !!c.enabled,
      schedule: c.schedule ?? RESTORE_TEST_DEFAULTS.schedule,
      mode: t.mode ?? "sample",
      files: t.files ?? RESTORE_TEST_DEFAULTS.files,
      maxBytes: t.maxBytes ?? RESTORE_TEST_DEFAULTS.maxBytes,
      sources: t.sources ?? "all",
      dir: t.dir ?? join(this.cfg.dataDir, "restore-test"),
    };
  }

  /** Sources a restore test of the repository covers: its own, minus "skip", narrowed to the chosen ones. */
  restoreTestSources(repoName: string, sources: "all" | string[]) {
    return Object.entries(this.cfg.sources)
      .filter(([n, s]) => s.repo === repoName && s.restoreTest !== "skip" && (sources === "all" || sources.includes(n)))
      .map(([n]) => n);
  }

  /** Folders the scratch folder must stay out of: local sources and local repositories. */
  private scratchForbidden() {
    const out: string[] = [];
    for (const s of Object.values(this.cfg.sources)) if (!s.command && !isRemoteSource(s.path) && isAbsolute(s.path)) out.push(s.path);
    for (const r of Object.values(this.cfg.repos)) if (isAbsolute(r.url)) out.push(r.url);
    return out;
  }

  /** Space a test needs and has, and for remote storage how much it downloads. */
  async restoreTestEstimate(repoName: string, over: Partial<RestoreTestConf> = {}) {
    const set = this.restoreTestSettings(repoName, over);
    const repo = await this.repo(repoName);
    const names = this.restoreTestSources(repoName, set.sources);
    const snaps = await repo.listSnapshots();
    const per = names.map((name) => {
      const newest = snaps.filter((x) => x.snapshot.source === name).sort((a, b) => b.snapshot.time.localeCompare(a.snapshot.time))[0];
      const size = newest?.snapshot.stats?.bytes ?? 0;
      return { source: name, snapshot: newest?.id ?? null, size, need: !newest ? 0 : set.mode === "full" ? size : Math.min(set.maxBytes, size) };
    });
    const need = per.reduce((a, x) => a + x.need, 0);
    const problem = await checkScratch(set.dir, this.scratchForbidden(), { leftovers: this.leftoverNames(set.dir) });
    const free = await freeBytes(set.dir);
    const url = this.cfg.repos[repoName]!.url;
    return { ...set, sources: per, need, free, dirProblem: problem, enough: free === null || free >= need, download: isAbsolute(url) ? null : need };
  }

  private leftoverKey = "restore-test:dirs";
  private leftoverNames(base: string) {
    return (this.db.getValue<string[]>(this.leftoverKey) ?? []).filter((d) => resolve(d, "..") === resolve(base)).map((d) => d.split("/").at(-1)!);
  }
  private noteRunDir(dir: string, add: boolean) {
    const l = new Set(this.db.getValue<string[]>(this.leftoverKey) ?? []);
    if (add) l.add(dir);
    else l.delete(dir);
    this.db.setValue(this.leftoverKey, [...l]);
  }
  /** A restore test cut short (the server stopped) leaves its folder: remove it at start. */
  async cleanRestoreTestLeftovers() {
    for (const d of this.db.getValue<string[]>(this.leftoverKey) ?? []) {
      await removeRunDir(d).catch((e) => this.log(`restore test: could not remove ${d}: ${e?.message ?? e}`));
      this.noteRunDir(d, false);
    }
  }

  runRestoreTest(repoName: string, trigger: string, over: Partial<RestoreTestConf> = {}) {
    if (!this.cfg.repos[repoName]) throw new HttpError(404, `Unknown repository: ${repoName}`);
    return this.enqueue("restore-test", repoName, null, trigger, async (repo, ctl, runId) => {
      const est = await this.restoreTestEstimate(repoName, over);
      const seed = newSeed();
      const owners = process.getuid?.() === 0;
      const base = { mode: est.mode, files: est.files, maxBytes: est.maxBytes, dir: est.dir, seed, owners, need: est.need, free: est.free };
      const fail = (msg: string, extra: object = {}) => Object.assign(new Error(msg), { details: { restoreTest: { ...base, stage: "start", ...extra } } });
      if (est.dirProblem) throw fail(`Restore test did not start: ${est.dirProblem} (${est.dir})`);
      if (!est.enough) throw fail(`Restore test did not start: it needs ${formatBytes(est.need)} in ${est.dir}, ${formatBytes(est.free ?? 0)} is free. Nothing was restored`, { noSpace: true });
      const todo = est.sources.filter((x) => x.snapshot);
      // The data comes from the storage: a fresh index, no packs kept in memory from before.
      await repo.reloadIndex();
      const dir = await makeRunDir(est.dir, `run-${runId}`);
      this.noteRunDir(dir, true);
      const sources: SourceTestResult[] = [];
      const problems: RestoreTestProblem[] = [];
      let bytesRead = 0;
      // The storage or the folder failed: the test stops, what it found until then stays.
      let incomplete: { source: string; error: string } | null = null;
      try {
        await withLock(repo, false, "restore test", async () => {
          let done = 0;
          let current = 0;
          for (const [i, x] of todo.entries()) {
            try {
              const { snapshot } = await repo.findSnapshot(x.snapshot!).catch((e) => {
                throw Object.assign(new Error(`could not read snapshot ${x.snapshot!.slice(0, 8)} from the storage: ${e?.message ?? e}`), { cause: e });
              });
              ctl.log("restore", `${x.source}: snapshot ${x.snapshot!.slice(0, 8)}`);
              const r = await testSnapshot(repo, { id: x.snapshot!, source: x.source, time: snapshot.time, tree: snapshot.tree }, dir, {
                files: est.files,
                maxBytes: est.maxBytes,
                seed: seed + i,
                full: est.mode === "full",
                owners,
                signal: ctl.signal,
                // No percent: the sample size is known only per source.
                onFile: (b) => {
                  bytesRead += b;
                  ctl.progress({ stage: "restore-test", source: x.source, bytesRead, files: done + current } as any);
                },
                onChecked: (n) => {
                  current = n;
                  ctl.progress({ stage: "restore-test", source: x.source, bytesRead, files: done + current } as any);
                },
              });
              sources.push(r.result);
              problems.push(...r.problems);
              done += r.result.picked;
              current = 0;
              ctl.log("restore", `${x.source}: ${r.result.verified} of ${r.result.picked} files match${r.result.limit === "bytes" ? ` (size limit ${formatBytes(est.maxBytes)} reached)` : ""}`);
            } catch (e: any) {
              if (ctl.signal.aborted || e?.name === "AbortError") throw e;
              if (e instanceof RestoreTestIncomplete) {
                sources.push({ ...e.result, incomplete: true } as SourceTestResult);
                problems.push(...e.problems);
              }
              incomplete = { source: x.source, error: `${x.source}: ${e?.message ?? e}` };
              ctl.log("restore", `Stopped, not finished: ${incomplete.error}`);
              break;
            }
          }
        });
      } finally {
        await removeRunDir(dir);
        this.noteRunDir(dir, false);
      }
      const sum = (k: keyof SourceTestResult) => sources.reduce((a, s) => a + (s[k] as number), 0);
      const errors = problems.filter((p) => p.severity === "error").length;
      const warnings = problems.length - errors;
      const picked = sum("picked");
      const mismatched = sum("mismatched");
      const checked = sum("verified") + mismatched;
      const skipped = this.restoreTestSources(repoName, "all").length < Object.values(this.cfg.sources).filter((s) => s.repo === repoName).length;
      const status = errors ? "error" : warnings ? "warning" : "ok";
      const folders = problems.filter((p) => p.path.endsWith("/")).length;
      const stopped = incomplete as { source: string; error: string } | null;
      const summary = stopped
        ? errors
          ? `Restore test not finished: ${stopped.error} · before that, ${errors} damaged file${errors === 1 ? "" : "s"} found`
          : `Not finished after ${checked} file${checked === 1 ? "" : "s"}, no damage found: ${stopped.error}`
        : (!todo.length ? "Nothing to test: no snapshots yet" : mismatched ? `${mismatched} of ${picked} files did not match` : `${picked} of ${picked} files match`) +
          (folders ? ` · ${folders} folder${folders === 1 ? "" : "s"} unreadable` : "");
      if (errors) noteDamage(this.db, repoName, { at: new Date().toISOString(), by: "restore-test", runId, text: `restore test #${runId} found ${errors} damaged file${errors === 1 ? "" : "s"}` });
      return {
        status: (stopped ? "error" : status) as "ok" | "warning" | "error",
        summary,
        details: {
          restoreTest: {
            ...base,
            picked,
            restored: sum("restored"),
            verified: sum("verified"),
            mismatched,
            errors,
            warnings,
            bytesRead,
            total: sum("total"),
            ...(stopped ? { incomplete: stopped } : {}),
            skippedSources: skipped,
            sources: [
              ...sources,
              ...est.sources.filter((x) => !x.snapshot).map((x) => ({ source: x.source, snapshot: null, none: true })),
              ...todo.filter((x) => !sources.some((s) => s.source === x.source)).map((x) => ({ source: x.source, snapshot: null, notTested: true })),
              ...this.restoreTestSkipped(repoName, est.sources.map((x) => x.source)),
            ],
            problems: problems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1)).slice(0, 2000),
            problemCount: problems.length,
          },
        },
      };
    });
  }

  private restoreTestSkipped(repoName: string, tested: string[]) {
    return Object.entries(this.cfg.sources)
      .filter(([n, s]) => s.repo === repoName && !tested.includes(n))
      .map(([n]) => ({ source: n, snapshot: null, skipped: true }));
  }

  /**
   * The last restore test that reached a source, judged by its own files, and the last finished one it passed.
   * state: ok, warning, error (damage in its files), unfinished (stopped on it, nothing damaged), notReached (stopped
   * before it), notStarted (the run did not start), running.
   */
  sourceRestoreTest(name: string) {
    const s = this.cfg.sources[name];
    if (!s) return null;
    const runs = this.db.list({ kind: "restore-test", repo: s.repo, limit: 30 });
    const rtOf = (r: Run) => (r.details as any)?.restoreTest as any;
    const entry = (r: Run) => (rtOf(r)?.sources as any[] | undefined)?.find((x) => x.source === name);
    const mine = (r: Run) => (entry(r)?.snapshot ? entry(r) : null);
    const last = runs.find((r) => r.status === "running" || r.status === "queued" || mine(r) || entry(r)?.notTested || (r.status === "error" && rtOf(r)?.stage === "start"));
    if (!last) return null;
    const own = (r: Run) => {
      const x = mine(r);
      if (!x) return null;
      const probs = ((rtOf(r)?.problems as any[]) ?? []).filter((p) => p.source === name);
      const errors = probs.filter((p) => p.severity === "error").length;
      const state = errors ? "error" : x.incomplete ? "unfinished" : probs.length ? "warning" : "ok";
      return { x, errors, state };
    };
    const view = (r: Run) => {
      const o = own(r)!;
      return {
        run: r.id,
        state: o.state,
        time: r.finished ?? r.started,
        snapshot: o.x.snapshot,
        picked: o.x.picked ?? 0,
        total: o.x.total ?? 0,
        verified: o.x.verified ?? 0,
        mismatched: o.x.mismatched ?? 0,
        errors: o.errors,
        bytes: o.x.bytes ?? 0,
        limit: o.x.limit ?? null,
        incomplete: o.x.incomplete ? (rtOf(r)?.incomplete?.error ?? null) : null,
      };
    };
    // Passed: a finished run (not one that stopped) in which this source's files all matched.
    const passed = runs.find((r) => !rtOf(r)?.incomplete && own(r)?.state === "ok");
    const lastPassed = passed ? { run: passed.id, time: passed.finished ?? passed.started } : null;
    const base = { run: last.id, status: last.status, time: last.finished ?? last.started, lastPassed };
    if (last.status === "running" || last.status === "queued") return { ...base, state: "running", progress: this.active.get(last.id)?.progress ?? null };
    if (mine(last)) return { ...base, ...view(last), lastPassed };
    if (entry(last)?.notTested) {
      const prev = runs.find((r) => r.id !== last.id && mine(r));
      return { ...base, state: "notReached", stoppedBy: rtOf(last)?.incomplete?.error ?? null, previous: prev ? view(prev) : null };
    }
    return { ...base, state: "notStarted", error: last.summary };
  }

  /** target is a subdirectory of restoreRoot (relative path); returns the absolute path. */
  restoreTarget(target: string): string {
    const root = resolve(this.cfg.restoreRoot);
    const abs = resolve(root, target);
    const rel = relative(root, abs);
    if (!target || isAbsolute(rel) || rel.startsWith("..") || rel === "")
      throw new HttpError(400, `Target must be a subdirectory of ${root}`);
    return abs;
  }

  runRestore(
    repoName: string,
    snapshotRef: string,
    o: { path?: string; paths?: string[]; target?: string; verify?: boolean; owners?: boolean },
    trigger: string,
  ) {
    const target = this.restoreTarget(o.target ?? `${repoName}-${snapshotRef.slice(0, 8)}-${Date.now()}`);
    return this.enqueue("restore", repoName, null, trigger, async (repo, ctl) => {
      await mkdir(this.cfg.restoreRoot, { recursive: true });
      await insideRoot(this.cfg.restoreRoot, target);
      const { id, snapshot } = await repo.findSnapshot(snapshotRef);
      const r = await withLock(repo, false, "restore", () =>
        restore(repo, snapshot.tree, target, {
          path: o.path,
          paths: o.paths,
          verify: o.verify,
          owners: o.owners,
          signal: ctl.signal,
          onProgress: ctl.progress,
        }),
      );
      ctl.log("restore", `Restored ${r.files} files, ${r.dirs} folders from snapshot ${id.slice(0, 8)} into ${r.target}`);
      return {
        status: r.errors.length ? "warning" : "ok",
        summary: `${r.files} files, ${formatBytes(r.bytes)} to ${r.target}${o.verify ? `, ${r.verified} verified` : ""}${r.errors.length ? ` · ${r.errors.length} errors` : ""}`,
        snapshot: id,
        details: r,
      };
    });
  }

  /** The last check of one repository, its problems and steps. */
  integrityOf(repo: string) {
    return integrityView(this.db, repo, Object.keys(this.cfg.sources));
  }

  /** Per repository: unreadable snapshots and snapshots with damaged files, from the last check. */
  integrity() {
    return snapshotMarks(this.db, Object.keys(this.cfg.repos), Object.keys(this.cfg.sources));
  }

  /** Remove snapshots (admin). Their data is freed by the next prune. */
  async forgetSnapshots(repoName: string, ids: string[], by = "api") {
    const repo = await this.repo(repoName);
    let full: string[];
    try {
      full = await repo.resolveSnapshotIds(ids);
    } catch (e: any) {
      throw new HttpError(400, e.message);
    }
    const damaged = full.filter((id) => repo.unreadable.has(id));
    await withLock(repo, false, "forget", async () => {
      for (const id of full) await repo.deleteSnapshot(id);
    });
    if (damaged.length) for (const [n, r] of Object.entries(this.cfg.repos)) if (r.copy?.to === repoName) await this.repo(n).then((from) => forgetCopied(this.db, from, repo, damaged)).catch(() => {});
    this.log(`forgot ${full.length} snapshot(s) in ${repoName}`);
    noteForgotten(this.db, repoName, full, by);
    void this.computeRepoStats(repoName).catch(() => {});
    return { removed: full };
  }

  // ── browsing ──

  /** Snapshots of all (or one) repositories, newest first, with the fields the UI lists. */
  async allSnapshots(f: { repo?: string; source?: string; host?: string; tag?: string; owner?: string } = {}) {
    const names = f.repo ? [f.repo] : Object.keys(this.cfg.repos);
    const out: SnapshotRow[] = [];
    const byId = this.repoNames();
    for (const name of names) {
      let list: { id: string; snapshot: Snapshot }[];
      try {
        list = await (await this.repo(name)).listSnapshots();
      } catch (e: any) {
        if (f.repo) throw e;
        continue; // one unreachable repository must not hide the others
      }
      for (const { id, snapshot: s } of list) {
        if (f.source && s.source !== f.source) continue;
        if (f.host && s.host !== f.host) continue;
        if (f.tag && !s.tags.includes(f.tag)) continue;
        if (f.owner && s.owner !== f.owner) continue;
        out.push({ repo: name, id, time: s.time, host: s.host, source: s.source, root: s.root, tags: s.tags, parent: s.parent ?? null, stats: s.stats ?? null, ...(s.origin ? { origin: { repo: byId.get(s.origin.repo) ?? null, snapshot: s.origin.snapshot } } : {}) });
      }
    }
    return out.sort((a, b) => b.time.localeCompare(a.time));
  }

  async snapshotInfo(repoName: string, ref: string) {
    const repo = await this.repo(repoName);
    const { id, snapshot } = await repo.findSnapshot(ref);
    const parent = snapshot.parent ? (await repo.listSnapshots()).find((x) => x.id === snapshot.parent) : undefined;
    return {
      repo: repoName,
      id,
      ...snapshot,
      ...(snapshot.origin ? { origin: { repo: this.repoNames().get(snapshot.origin.repo) ?? null, snapshot: snapshot.origin.snapshot } } : {}),
      parentInfo: parent ? { id: parent.id, time: parent.snapshot.time, bytes: parent.snapshot.stats?.bytes ?? null } : null,
      restoreRoot: this.cfg.restoreRoot,
      ...(snapshot.root.startsWith("command://") ? { made: this.madeBy(id) } : {}),
    };
  }

  /** How a dump snapshot was made: its run, the command's result, and the source's settings now. */
  private madeBy(id: string) {
    const run = this.db.bySnapshot(id);
    const s = run?.source ? this.cfg.sources[run.source] : undefined;
    return {
      run: run ? { id: run.id, trigger: run.trigger, started: run.started, finished: run.finished, command: (run.details as any)?.command ?? null } : null,
      command: s?.command ? commandInfo(s.command) : null,
      path: s?.path ?? null,
    };
  }

  /** One folder of a snapshot, optionally with new/changed marks against the parent snapshot. */
  async browse(repoName: string, ref: string, path = "", o: { compare?: boolean; against?: string; limit?: number; offset?: number } = {}) {
    const repo = await this.repo(repoName);
    const { id, snapshot } = await repo.findSnapshot(ref);
    const node = await findNodeOrThrow(repo, snapshot.tree, path);
    if (node.type !== "dir") throw new HttpError(400, `Not a folder: ${path}`);
    const tree = await loadTree(repo, node.subtree!);
    let marks: Map<string, { change: string | null; added?: number }> | undefined;
    let comparedWith: { id: string; time: string; source: string; root: string } | null = null;
    let removed: { name: string; type: string; size?: number; mtime: number }[] | undefined;
    // Compared with its parent, or with any other snapshot of the repository (Compare in Snapshots).
    const base = o.against ? (await repo.findSnapshot(o.against)).id : o.compare ? snapshot.parent : null;
    if (base) {
      const parent = (await repo.listSnapshots()).find((x) => x.id === base);
      if (parent) {
        comparedWith = { id: parent.id, time: parent.snapshot.time, source: parent.snapshot.source, root: parent.snapshot.root };
        const prevNode = await findNodeOrNull(repo, parent.snapshot.tree, path);
        const d = await new Differ(repo).dir(node.subtree!, prevNode?.type === "dir" ? prevNode.subtree : undefined);
        marks = d.marks;
        // Only what the older snapshot had in this folder; listed once, with the first page.
        removed = d.removed.sort((a, b) => NAME_ORDER.compare(a.name, b.name)).map((n) => ({ name: n.name, type: n.type, size: n.size, mtime: n.mtime }));
      }
    }
    const offset = o.offset ?? 0;
    const limit = Math.min(o.limit ?? 500, 5000);
    // Folders first, then files; both by name.
    const sorted = [...tree.nodes].sort((a, b) => (a.type === "dir") === (b.type === "dir") ? NAME_ORDER.compare(a.name, b.name) : a.type === "dir" ? -1 : 1);
    // Files whose data is gone (not in the index, or in a pack the last check found missing) or damaged.
    const last = loadCheck(this.db, repoName)?.result;
    const lostPacks = new Set(last?.problems.filter((p) => p.kind === "pack-missing").map((p) => p.pack!) ?? []);
    const badBlobs = new Set(last?.badBlobs ?? []);
    await repo.loadIndex();
    const lost = (ids: string[]) => ids.some((b) => { const e = repo.lookup(b); return !e || lostPacks.has(e.pack) || badBlobs.has(b); });
    const items = sorted
      .slice(offset, offset + limit)
      .map(({ content, inode, subtree, ...n }) => ({ ...n, ...(marks?.get(n.name) ?? {}), ...(n.type === "file" && content && lost(content) ? { damaged: true } : {}) }));
    return { snapshot: id, path, total: tree.nodes.length, offset, items, comparedWith, ...(removed ? { removed: offset ? [] : removed } : {}) };
  }

  async searchFiles(q: string, f: { repo?: string; source?: string; snapshot?: string; owner?: string; host?: string; tag?: string; since?: number; limit?: number }, signal?: AbortSignal) {
    if (q.trim().length < 2) throw new HttpError(400, "Type at least 2 characters to search");
    const names = f.repo ? [f.repo] : Object.keys(this.cfg.repos);
    const hits: (Awaited<ReturnType<typeof searchSnapshots>>["hits"][number] & { repo: string })[] = [];
    let truncated = false;
    for (const name of names) {
      const repo = await this.repo(name);
      let snaps = await repo.listSnapshots();
      snaps = snaps.filter(
        (x) =>
          (!f.source || x.snapshot.source === f.source) &&
          (!f.owner || x.snapshot.owner === f.owner) &&
          (!f.snapshot || x.id.startsWith(f.snapshot)) &&
          (!f.host || x.snapshot.host === f.host) &&
          (!f.tag || (x.snapshot.tags ?? []).includes(f.tag)) &&
          (!f.since || Date.parse(x.snapshot.time) >= f.since),
      );
      const r = await searchSnapshots(repo, snaps, q.trim(), (f.limit ?? 200) - hits.length, signal);
      hits.push(...r.hits.map((h) => ({ ...h, repo: name })));
      if (r.truncated || hits.length >= (f.limit ?? 200)) {
        truncated = true;
        break;
      }
    }
    return { hits, truncated };
  }

  /** Everything the source page shows. */
  async sourceDetail(name: string) {
    const s = this.source(name);
    const info = this.sourcesInfo().find((x) => x.name === name)!;
    const st = this.sourceState(name);
    let snaps: SnapshotRow[] = [];
    try {
      snaps = await this.allSnapshots({ repo: s.repo, source: name });
    } catch {
      // the repository may be unreachable; the page still shows the configuration
    }
    let wouldKeep: number | null = null;
    if (s.retention && !isEmptyPolicy(s.retention) && snaps.length) {
      wouldKeep = applyRetention(snaps.map((x) => ({ snapshot: { ...x, tree: "", owner: "", v: 1 } as Snapshot })), s.retention).keep.length;
    }
    const lastRun = st.last ? this.db.get(st.last.id) : null;
    return {
      ...info,
      status: st.status,
      runId: st.running?.id ?? null,
      progress: st.running?.progress ?? null,
      tags: s.tags ?? [],
      client: isClientSource(s.path) ? this.clients.state(parseClientUrl(s.path).client) : null,
      ssh: s.path.startsWith("ssh://") ? { forced: !!s.ssh?.forced, identity: s.ssh?.identity ? true : false, fingerprint: keyFingerprint(s.ssh?.identity), lastConnected: st.good?.finished ?? null } : null,
      repoInfo: { name: s.repo, url: this.cfg.repos[s.repo]?.url ?? "", stats: this.repoStats(s.repo), lastCheck: this.db.list({ kind: "check", repo: s.repo, limit: 1 })[0] ?? null },
      restoreTest: {
        skip: s.restoreTest === "skip",
        repo: { enabled: !!this.cfg.repos[s.repo]?.restoreTest?.enabled, schedule: this.restoreTestSettings(s.repo).schedule, next: this.cfg.repos[s.repo]?.restoreTest?.enabled ? this.nextAt(this.restoreTestSettings(s.repo).schedule) : null },
        last: this.sourceRestoreTest(name),
        overdue: this.restoreTestOverdue(s.repo),
        running: [...this.active.values()].some((a) => a.kind === "restore-test" && a.repo === s.repo),
      },
      snapshots: snaps,
      kept: snaps.length,
      wouldKeep,
      lastRun: lastRun && { id: lastRun.id, status: lastRun.status, started: lastRun.started, finished: lastRun.finished, trigger: lastRun.trigger, summary: lastRun.summary, errors: lastRun.details?.errors ?? [] },
    };
  }

  async snapshots(repoName: string, o: { source?: string; owner?: string } = {}) {
    const repo = await this.repo(repoName);
    const all = await repo.listSnapshots();
    return all.filter(
      ({ snapshot: s }) => (!o.source || s.source === o.source) && (!o.owner || s.owner === o.owner),
    );
  }

  async ls(repoName: string, snapshotRef: string, path = "", recursive = false, limit = 1000) {
    const repo = await this.repo(repoName);
    const { id, snapshot } = await repo.findSnapshot(snapshotRef);
    const items: Omit<ListedNode, "content" | "inode">[] = [];
    let truncated = false;
    for await (const n of walkTree(repo, snapshot.tree, path, recursive)) {
      if (items.length >= limit) {
        truncated = true;
        break;
      }
      const { content, inode, ...rest } = n;
      items.push(rest);
    }
    return { snapshot: id, items, truncated };
  }

  sourcesInfo() {
    return Object.entries(this.cfg.sources).map(([name, s]) => {
      const last = this.db.lastOf(isInboxSource(s.path) ? "upload" : "backup", name);
      return {
        name,
        path: s.path,
        repo: s.repo,
        schedule: s.schedule ?? null,
        next: s.schedule ? (this.cron(s.schedule).next()?.toISOString() ?? null) : null,
        retention: s.retention ?? null,
        exclude: s.exclude ?? [],
        skipCaches: !!s.skipCaches,
        oneFilesystem: !!s.oneFilesystem,
        ...(isInboxSource(s.path) ? { inbox: s.inbox ?? null, description: s.description ?? null } : {}),
        ...(s.command ? { command: commandInfo(s.command) } : {}),
        ...(s.hooks ? { hooks: s.hooks } : {}),
        ...(s.ssh?.forced ? { forced: true } : {}),
        last: last && { id: last.id, status: last.status, started: last.started, finished: last.finished, summary: last.summary },
      };
    });
  }

  reposInfo() {
    return Object.entries(this.cfg.repos).map(([name, r]) => ({
      name,
      url: r.url,
      ...(r.s3 ? { s3: { region: r.s3.region ?? null, pathStyle: !!r.s3.pathStyle } } : {}),
      ...(r.webdav ? { webdav: { pinned: r.webdav.fingerprint ? "fingerprint" : r.webdav.caFile ? "ca" : null } } : {}),
      softLimit: r.softLimit ?? null,
      prune: r.prune ?? DEFAULT_PRUNE,
      check: r.check ?? DEFAULT_CHECK,
      restoreTest: { ...this.restoreTestSettings(name), configured: !!r.restoreTest, sources: this.restoreTestSources(name, r.restoreTest?.sources ?? "all") },
      lastRestoreTest: this.lastRestoreTest(name),
      restoreTestOverdue: this.restoreTestOverdue(name),
      nextRestoreTest: r.restoreTest?.enabled ? this.nextAt(r.restoreTest.schedule ?? RESTORE_TEST_DEFAULTS.schedule) : null,
      prunePaused: prunePause(this.db, name),
    }));
  }

  private lastRestoreTest(repo: string) {
    const r = this.db.list({ kind: "restore-test", repo, limit: 1 })[0];
    if (!r) return null;
    const t = (r.details as any)?.restoreTest ?? {};
    return { id: r.id, status: r.status, started: r.started, finished: r.finished, summary: r.summary, picked: t.picked ?? 0, mismatched: t.mismatched ?? 0, errors: t.errors ?? 0, warnings: t.warnings ?? 0, bytesRead: t.bytesRead ?? 0, noSpace: !!t.noSpace, incomplete: t.incomplete?.error ?? null };
  }

  /** The restore test is on but has not run for more than two of its intervals. */
  restoreTestOverdue(repo: string): boolean {
    const t = this.cfg.repos[repo]?.restoreTest;
    if (!t?.enabled) return false;
    try {
      const c = this.cron(t.schedule ?? RESTORE_TEST_DEFAULTS.schedule);
      const a = c.next(new Date());
      const b = a && c.next(new Date(a.getTime() + 60_000));
      if (!a || !b) return false;
      const last = this.db.list({ kind: "restore-test", repo, limit: 1 })[0];
      const since = Date.parse(last?.started ?? (this.db.getValue<string>(`restore-test:on:${repo}`) ?? new Date().toISOString()));
      return Date.now() - since > 2 * (b.getTime() - a.getTime());
    } catch {
      return false;
    }
  }

  private nextAt(expr: string): string | null {
    try {
      return this.cron(expr).next(new Date())?.toISOString() ?? null;
    } catch {
      return null;
    }
  }

  // ── repository stats and the overview ──

  /** Cached numbers of a repository; refreshed after every job, computed on first request. */
  repoStats(name: string): RepoStats | null {
    const cached = this.db.getValue<RepoStats>(`repo-stats:${name}`);
    if (!cached && !this.statsPending.has(name)) void this.computeRepoStats(name).catch(() => {});
    return cached;
  }

  private statsPending = new Set<string>();

  async computeRepoStats(name: string): Promise<RepoStats> {
    this.statsPending.add(name);
    try {
      const repo = await this.repo(name);
      const [packs, snaps, usage0, protection] = await Promise.all([
        repo.backend.list("data"),
        repo.listSnapshots(),
        repo.backend.usage?.().catch(() => null) ?? null,
        repo.backend instanceof S3Backend ? repo.backend.protection().catch(() => null) : null,
      ]);
      let usage = usage0;
      const latest = new Map<string, number>();
      for (const { snapshot: s } of snaps) latest.set(`${s.host}\0${s.source}`, s.stats?.bytes ?? 0);
      const stored = packs.reduce((a, f) => a + f.size, 0);
      // Storage that cannot tell its size (S3): the soft limit set for the repository, if any.
      const limit = this.cfg.repos[name]?.softLimit;
      if (!usage && limit) usage = { used: stored, total: limit };
      const protectedBytes = [...latest.values()].reduce((a, b) => a + b, 0);
      const stats: RepoStats = {
        stored,
        packs: packs.length,
        snapshots: snaps.length,
        protected: protectedBytes,
        dedup: stored > 0 ? Math.round((protectedBytes / stored) * 10) / 10 : null,
        usage,
        ...(protection ? { protection } : {}),
        computed: new Date().toISOString(),
      };
      this.db.setValue(`repo-stats:${name}`, stats);
      for (const [n, r] of Object.entries(this.cfg.repos)) if (r.copy && (n === name || r.copy.to === name)) await this.computeCopyState(n).catch((e) => this.log(`copy state ${n}: ${e?.message ?? e}`));
      return stats;
    } finally {
      this.statsPending.delete(name);
    }
  }

  /** State of a source for the UI: running, or the status of its last backup. */
  private sourceState(name: string) {
    if (isInboxSource(this.cfg.sources[name]?.path ?? "")) return this.inboxState(name);
    const running = [...this.active.values()].find((a) => a.kind === "backup" && a.source === name);
    const last = this.db.lastOf("backup", name);
    const good = last?.status === "ok" || last?.status === "warning" ? last : this.db.lastGood("backup", { source: name });
    const status = running ? running.status : (last?.status ?? "never");
    return { running, last, good, status, alert: null };
  }

  /** Tokens that could upload into an inbox but have expired (agents there are locked out). */
  inboxTokens(name: string) {
    return this.cfg.tokens.filter((t) => t.scopes.includes("inbox") && t.inbox?.includes(name));
  }

  /**
   * An inbox is fine until something needs a person: a refused upload (until a later upload passes or
   * the warning is dismissed), a failed one (the repository), or an expired upload token.
   * An interrupted upload says nothing: the agent simply did not finish.
   */
  private inboxState(name: string) {
    const running = [...this.active.values()].find((a) => a.kind === "upload" && a.source === name);
    const last = this.db.list({ kind: "upload", source: name, status: "ok,warning,error", limit: 1 })[0] ?? null;
    const good = this.db.lastGood("upload", { source: name });
    type Alert =
      | { kind: "rejected"; summary: string; agent: string; at: string | null; runId: number; code: string }
      | { kind: "token-expired"; token: string; expired: string };
    let alert: Alert | null = null;
    // A refused upload stays a warning until the same agent gets an upload through, or someone dismisses it.
    let status: string = last ? (last.status === "error" && last.details?.rejected ? (good ? "ok" : "never") : last.status) : "never";
    const rejected = this.db.list({ kind: "upload", source: name, status: "error", limit: 50 }).find((r) => r.details?.rejected);
    const dismissed = this.db.getValue<number>(`inbox-dismissed:${name}`) ?? 0;
    if (rejected && rejected.id > dismissed && !this.db.list({ kind: "upload", source: name, trigger: rejected.trigger, status: "ok,warning", limit: 1 }).some((r) => r.id > rejected.id)) {
      if (status !== "error") status = "warning";
      alert = { kind: "rejected", summary: rejected.summary ?? "", agent: rejected.details.agent ?? rejected.trigger.replace(/^mcp:/, ""), at: rejected.finished, runId: rejected.id, code: rejected.details.rejected.code };
    }
    if (!alert && status !== "error") {
      const expired = this.inboxTokens(name).find((t) => t.expires && Date.parse(t.expires) < Date.now());
      if (expired) {
        alert = { kind: "token-expired", token: expired.name, expired: expired.expires! };
        status = "warning";
      }
    }
    if (running) status = running.status;
    return { running, last, good, status, alert };
  }

  /** Everything the inbox page shows: uploads (finished, refused, interrupted, in progress), numbers, tokens, limits. */
  async inboxUploads(name: string, o: { agent?: string; limit?: number; offset?: number } = {}) {
    const s = this.source(name);
    if (!isInboxSource(s.path)) throw new HttpError(400, `${name} is not an inbox`);
    const trigger = o.agent ? `mcp:${o.agent}` : undefined;
    const runs = this.db.list({ kind: "upload", source: name, trigger, limit: o.limit ?? 50, offset: o.offset ?? 0 });
    let kept: Set<string> | null = null;
    try {
      kept = new Set((await (await this.repo(s.repo)).listSnapshots()).map((x) => x.id));
    } catch {
      // repository unreachable: the list still shows what the history knows
    }
    const agentOf = (r: Run) => r.details?.agent ?? r.trigger.replace(/^mcp:/, "");
    const month = this.db.list({ kind: "upload", source: name, since: new Date(Date.now() - 30 * 86400_000).toISOString(), limit: 500 });
    const all = this.db.list({ kind: "upload", source: name, status: "ok,warning", limit: 500 });
    const good = all[0] ?? null;
    const tokens = this.inboxTokens(name).map((t) => ({
      name: t.name,
      expires: t.expires ?? null,
      lastUsed: this.db.getValue<{ last: string }>(`token-use:${t.sha256}`)?.last ?? null,
    }));
    return {
      name,
      repo: s.repo,
      description: s.description ?? null,
      limits: this.inbox.limits(name),
      retention: s.retention ?? null,
      prune: this.cfg.repos[s.repo]?.prune ?? DEFAULT_PRUNE,
      alert: this.inboxState(name).alert,
      stats: {
        uploads30: month.filter((r) => r.status !== "interrupted").length,
        agents30: new Set(month.map(agentOf)).size,
        rejected30: month.filter((r) => r.details?.rejected).length,
        uploaded: all.reduce((n, r) => n + (r.details?.stats?.bytes ?? 0), 0),
        stored: all.filter((r) => r.snapshot && (!kept || kept.has(r.snapshot))).reduce((n, r) => n + (r.details?.stats?.newBytes ?? 0), 0),
        last: good && { at: good.finished, agent: agentOf(good), session: good.details?.session ?? null },
      },
      agents: [...new Set([...tokens.map((t) => t.name), ...this.db.list({ kind: "upload", source: name, limit: 500 }).map(agentOf)])].sort(),
      tokens,
      uploading: this.inbox.uploading(name).filter((u) => !o.agent || u.agent === o.agent),
      total: this.db.count({ kind: "upload", source: name, trigger }),
      items: runs.map((r) => {
        const d = r.details ?? {};
        return {
          runId: r.id,
          status: d.rejected ? "rejected" : r.status,
          agent: agentOf(r),
          session: d.session ?? null,
          note: d.note ?? null,
          files: d.files ?? null,
          bytes: d.stats?.bytes ?? d.bytes ?? null,
          newBytes: d.stats?.newBytes ?? null,
          list: d.list ?? d.paths?.map((path: string) => ({ path })) ?? [],
          snapshot: r.snapshot,
          forgotten: !!(r.snapshot && kept && !kept.has(r.snapshot)),
          started: r.started,
          finished: r.finished,
          summary: r.summary,
          reason: d.rejected ? { code: d.rejected.code, hint: d.rejected.hint } : null,
        };
      }),
    };
  }

  /** Hide the "last upload rejected" warning of an inbox. */
  dismissInboxAlert(name: string) {
    const last = this.db.list({ kind: "upload", source: name, limit: 1 })[0];
    if (last) this.db.setValue(`inbox-dismissed:${name}`, last.id);
    return { ok: true };
  }

  overview() {
    const now = Date.now();
    const since = new Date(now - 86400_000).toISOString();
    const sources = Object.entries(this.cfg.sources).map(([name, s]) => {
      const st = this.sourceState(name);
      const goodStats = (st.good?.details as { stats?: { bytes?: number; newBytes?: number } } | null)?.stats;
      return {
        name,
        path: s.path,
        repo: s.repo,
        schedule: s.schedule ?? null,
        next: s.schedule ? (this.cron(s.schedule).next()?.toISOString() ?? null) : null,
        status: st.status,
        lastBackup: st.good?.finished ?? null,
        size: goodStats?.bytes ?? null,
        newBytes: goodStats?.newBytes ?? null,
        runs: this.db.recentStatuses(isInboxSource(s.path) ? "upload" : "backup", name, 14),
        ...(s.command ? { command: s.command.preset } : {}),
        ...(s.hooks ? { hooks: true } : {}),
        lastRun: st.last && { id: st.last.id, status: st.last.status, finished: st.last.finished, summary: st.last.summary },
        ...(isInboxSource(s.path)
          ? { inbox: { alert: st.alert, lastAgent: st.good?.details?.agent ?? null, description: s.description ?? null, agents: this.inboxTokens(name).length } }
          : {}),
        progress: st.running?.progress ?? null,
        runId: st.running?.id ?? null,
      };
    });
    const repos = Object.entries(this.cfg.repos).map(([name, r]) => {
      const check = this.db.list({ kind: "check", repo: name, limit: 1 })[0];
      return {
        name,
        url: r.url,
        schedules: {
          check: r.check ?? DEFAULT_CHECK, prune: r.prune ?? DEFAULT_PRUNE, checkReadData: r.checkReadData ?? 0.05,
          nextCheck: this.nextAt(r.check ?? DEFAULT_CHECK), nextPrune: this.nextAt(r.prune ?? DEFAULT_PRUNE),
        },
        stats: this.repoStats(name),
        lastCheck: check && { id: check.id, status: check.status, finished: check.finished, summary: check.summary },
        integrity: integrityView(this.db, name, Object.keys(this.cfg.sources)),
        ...(r.s3 ? { s3: { region: r.s3.region ?? null, pathStyle: !!r.s3.pathStyle } } : {}),
        ...(r.webdav ? { webdav: { pinned: r.webdav.fingerprint ? "fingerprint" : r.webdav.caFile ? "ca" : null } } : {}),
        softLimit: r.softLimit ?? null,
        prunePause: prunePause(this.db, name),
        damage: loadDamage(this.db, name),
        restoreTest: { ...this.restoreTestSettings(name), sources: this.restoreTestSources(name, r.restoreTest?.sources ?? "all") },
        lastRestoreTest: this.lastRestoreTest(name),
        nextRestoreTest: r.restoreTest?.enabled ? this.nextAt(r.restoreTest.schedule ?? RESTORE_TEST_DEFAULTS.schedule) : null,
        restoreTestOverdue: this.restoreTestOverdue(name),
        copy: this.copyView(name),
        copiesFrom: Object.entries(this.cfg.repos).filter(([, x]) => x.copy?.to === name).map(([n]) => n),
      };
    });
    const attention = [
      ...sources
        .filter((s) => s.status === "error" || s.status === "warning")
        .map((s) => {
          const a = "inbox" in s ? s.inbox?.alert : null;
          // The title names the cause: an inbox has uploads, not backups.
          if (a?.kind === "token-expired") return { kind: "source" as const, what: "token-expired", name: s.name, status: s.status, summary: `Upload token ${a.token} expired: agents cannot upload here`, at: a.expired, runId: null };
          if (a?.kind === "rejected") return { kind: "source" as const, what: "upload-rejected", name: s.name, status: s.status, summary: a.summary, at: a.at, runId: a.runId };
          return { kind: "source" as const, what: "inbox" in s && s.inbox ? "upload" : "backup", name: s.name, status: s.status, summary: s.lastRun?.summary ?? "", at: s.lastRun?.finished ?? null, runId: s.lastRun?.id ?? null };
        }),
      ...repos.flatMap((r) => {
        const out: { kind: "repo"; what: "check" | "restore-test" | "restore-test-unfinished" | "prune" | "copy"; name: string; status: string; summary: string; at: string | null; runId: number | null; picked?: number; mismatched?: number; prunePaused?: boolean }[] = [];
        const checkBad = r.lastCheck?.status === "error";
        if (checkBad) out.push({ kind: "repo", what: "check", name: r.name, status: "error", summary: r.lastCheck!.summary ?? "", at: r.lastCheck!.finished, runId: r.lastCheck!.id });
        // A restore test that found damage, or one that stopped or did not start: the storage needs a look.
        const rt = r.lastRestoreTest;
        if (rt?.status === "error" && rt.errors)
          out.push({ kind: "repo", what: "restore-test", name: r.name, status: "error", summary: rt.summary ?? "", at: rt.finished, runId: rt.id, picked: rt.picked, mismatched: rt.mismatched, prunePaused: !!r.prunePause });
        else if (rt?.status === "error") out.push({ kind: "repo", what: "restore-test-unfinished", name: r.name, status: "warning", summary: rt.incomplete ?? rt.summary ?? "", at: rt.finished, runId: rt.id });
        else if (r.prunePause && !checkBad) out.push({ kind: "repo", what: "prune", name: r.name, status: "warning", summary: r.prunePause, at: null, runId: null });
        if (r.copy?.last?.status === "error") out.push({ kind: "repo", what: "copy", name: r.name, status: "error", summary: r.copy.last.summary ?? "", at: r.copy.last.finished, runId: r.copy.last.id });
        return out;
      }),
    ];
    const upcoming: { at: string; kind: "backup" | "prune" | "check" | "copy"; name: string }[] = [];
    for (const s of sources) if (s.next) upcoming.push({ at: s.next, kind: "backup", name: s.name });
    for (const [name, r] of Object.entries(this.cfg.repos)) {
      for (const [kind, expr] of [["prune", r.prune ?? DEFAULT_PRUNE], ["check", r.check ?? DEFAULT_CHECK], ["copy", r.copy?.schedule]] as const) {
        const at = expr ? this.cron(expr).next()?.toISOString() : null;
        if (at) upcoming.push({ at, kind, name });
      }
    }
    upcoming.sort((a, b) => a.at.localeCompare(b.at));
    const counts = this.db.statusCounts({ since });
    const runs24 = Object.values(counts).reduce((a, b) => a + b, 0);
    const protectedBytes = sources.reduce((a, s) => a + (s.size ?? 0), 0);
    const stored = repos.reduce((a, r) => a + (r.stats?.stored ?? 0), 0);
    return {
      server: { version: VERSION_STRING, host: this.serverName, restoreRoot: this.cfg.restoreRoot, configFile: this.configStore?.path ?? null, listen: this.listenActive, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      metrics: {
        sources: {
          total: sources.length,
          ok: sources.filter((s) => s.status === "ok").length,
          running: sources.filter((s) => s.status === "running" || s.status === "queued").length,
          issues: attention.filter((a) => a.kind === "source").length,
        },
        protected: protectedBytes,
        stored,
        dedup: stored > 0 ? Math.round((protectedBytes / stored) * 10) / 10 : null,
        runs24h: { total: runs24, ok: counts.ok ?? 0, warning: counts.warning ?? 0, error: counts.error ?? 0 },
        next: upcoming.find((u) => u.kind === "backup") ?? null,
      },
      attention,
      notifications: this.notifySummary(attention.filter((a) => a.kind === "source").map((a) => a.name)),
      running: this.activeRuns(),
      sources,
      repos,
      upcoming: upcoming.slice(0, 5),
    };
  }

  /** For the Overview banner: channels whose deliveries fail, and where alerts about failing sources went. */
  private notifySummary(sources: string[]) {
    const chans = this.cfg.notifications;
    const failing = chans
      .filter((c) => c.enabled !== false)
      .map((c) => ({ name: c.name, type: c.type, run: failingRun(this.notifier.deliveries(c.name)) }))
      .filter((c) => c.run)
      .map((c) => ({ name: c.name, type: c.type, error: c.run!.last.error ?? "", since: c.run!.since }));
    // The latest alert about one of these sources that got through, and every channel it reached.
    const names = new Set(sources);
    const alerts = this.notifier
      .recent(Date.now() - 30 * 86400_000)
      .filter((d) => d.ok && d.subject?.kind === "source" && names.has(d.subject.name) && d.event !== "recovered" && d.event !== "test");
    const top = alerts[0];
    const alert = top
      ? {
          event: top.event,
          subject: top.subject!.name,
          at: top.at,
          channels: [...new Set(alerts.filter((d) => d.event === top.event && d.subject!.name === top.subject!.name && Math.abs(Date.parse(d.at) - Date.parse(top.at)) < 600_000).map((d) => d.channel))],
        }
      : null;
    return { channels: chans.length, working: chans.filter((c) => c.enabled !== false).length - failing.length, failing, alert };
  }

  /** What is wrong right now: failing sources and maintenance, offline clients, nearly full storage. */
  problems(): Problems {
    const sources: Problems["sources"] = [];
    for (const [name, s] of Object.entries(this.cfg.sources)) {
      const last = this.db.list({ kind: "backup", source: name, status: "ok,warning,error", limit: 1 })[0];
      if (last?.status !== "error") continue;
      const good = this.db.lastGood("backup", { source: name });
      const errs = this.db.list({ kind: "backup", source: name, status: "error", since: good?.started, limit: 500 });
      sources.push({ source: name, repo: s.repo, since: errs.at(-1)?.started ?? null, failures: errs.length, error: last.summary ?? "", runId: last.id });
    }
    const repos: Problems["repos"] = [];
    for (const name of Object.keys(this.cfg.repos))
      for (const kind of ["check", "prune", "copy"] as const) {
        if (kind === "copy" && !this.cfg.repos[name]!.copy) continue; // turned off: an old failure does not matter
        const last = this.db.list({ kind, repo: name, status: "ok,warning,error", limit: 1 })[0];
        if (last?.status !== "error") continue;
        const good = this.db.list({ kind, repo: name, status: "ok,warning", limit: 1 })[0];
        const errs = this.db.list({ kind, repo: name, status: "error", since: good?.started, limit: 500 });
        repos.push({ repo: name, kind, since: errs.at(-1)?.started ?? null, error: last.summary ?? "", runId: last.id });
      }
    const clients: Problems["clients"] = [];
    for (const t of this.cfg.tokens)
      if (t.scopes.includes("client")) {
        const st = this.clients.state(t.name);
        if (!st.online && st.lastSeen) clients.push({ client: t.name, lastSeen: st.lastSeen });
      }
    const storage: Problems["storage"] = [];
    for (const name of Object.keys(this.cfg.repos)) {
      const u = this.db.getValue<RepoStats>(`repo-stats:${name}`)?.usage;
      if (u && u.total > 0) storage.push({ repo: name, used: u.used, total: u.total, percent: Math.round((u.used / u.total) * 100) });
    }
    return { sources, repos, clients, storage };
  }

  /** Text of the weekly summary notification. */
  weekSummary() {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const c = this.db.statusCounts({ since, kind: "backup" });
    const p = this.problems();
    const lines = [`Backups in the last 7 days: ${c.ok ?? 0} ok, ${c.warning ?? 0} with warnings, ${c.error ?? 0} failed.`];
    if (p.sources.length) lines.push(`Failing now: ${p.sources.map((s) => s.source).join(", ")}.`);
    if (p.repos.length) lines.push(`Maintenance failing: ${p.repos.map((r) => `${r.kind} ${r.repo}`).join(", ")}.`);
    for (const s of p.storage) lines.push(`Storage ${s.repo}: ${s.percent}% full.`);
    const rt = this.db.statusCounts({ since, kind: "restore-test" });
    const off = Object.entries(this.cfg.repos).filter(([, r]) => !r.restoreTest?.enabled).map(([n]) => n);
    const overdue = Object.keys(this.cfg.repos).filter((n) => this.restoreTestOverdue(n));
    if ((rt.ok ?? 0) + (rt.warning ?? 0) + (rt.error ?? 0) || overdue.length || off.length < Object.keys(this.cfg.repos).length)
      lines.push(
        [
          `Restore tests: ${(rt.ok ?? 0) + (rt.warning ?? 0)} passed, ${rt.error ?? 0} failed${rt.warning ? ` (${rt.warning} with permission differences)` : ""}`,
          ...(overdue.length ? [`overdue: ${overdue.join(", ")}`] : []),
          ...off.map((n) => `${n}: off`),
        ].join(" · ") + ".",
      );
    return { title: p.sources.length ? `Arca weekly: ${p.sources.length} source(s) failing` : "Arca weekly: all good", text: lines.join("\n") };
  }

  // ── scheduler ──

  private cron(expr: string) {
    let c = this.crons.get(expr);
    if (!c) this.crons.set(expr, (c = new Cron(expr)));
    return c;
  }

  /** What to run in this minute. Split out for tests. */
  dueAt(d: Date): Job[] {
    const due: Job[] = [];
    for (const [name, s] of Object.entries(this.cfg.sources))
      if (s.schedule && this.cron(s.schedule).matches(d)) due.push({ kind: "backup", name });
    for (const [name, r] of Object.entries(this.cfg.repos)) {
      const p = r.prune ?? DEFAULT_PRUNE;
      const c = r.check ?? DEFAULT_CHECK;
      if (p && this.cron(p).matches(d)) due.push({ kind: "prune", name });
      if (c && this.cron(c).matches(d)) due.push({ kind: "check", name });
      if (r.copy?.schedule && this.cron(r.copy.schedule).matches(d)) due.push({ kind: "copy", name });
      if (r.restoreTest?.enabled && this.cron(r.restoreTest.schedule ?? RESTORE_TEST_DEFAULTS.schedule).matches(d)) due.push({ kind: "restore-test", name });
    }
    return due;
  }

  /** Schedules whose missed runs are caught up: backups, checks and copies. Prunes and restore tests wait for their next time. */
  private catchUpSchedules(): Map<string, string> {
    const m = new Map<string, string>();
    for (const [name, s] of Object.entries(this.cfg.sources)) if (s.schedule) m.set(`backup:${name}`, s.schedule);
    for (const [name, r] of Object.entries(this.cfg.repos)) if (r.check ?? DEFAULT_CHECK) m.set(`check:${name}`, r.check ?? DEFAULT_CHECK);
    for (const [name, r] of Object.entries(this.cfg.repos)) if (r.copy?.schedule) m.set(`copy:${name}`, r.copy.schedule);
    return m;
  }

  private isActive(job: Job) {
    return [...this.active.values()].some((a) => a.kind === job.kind && (job.kind === "backup" ? a.source === job.name : a.repo === job.name));
  }

  readonly scheduler = new Scheduler({
    db: { getValue: (k) => this.db.getValue(k), setValue: (k, v) => this.db.setValue(k, v) },
    log: (m) => this.log(m),
    cron: (e) => this.cron(e),
    catchUp: () => this.cfg.catchUp !== false,
    due: (d) => this.dueAt(d),
    schedules: () => this.catchUpSchedules(),
    ranSince: (job, since) => this.isActive(job) || this.db.count({ kind: job.kind, since, ...(job.kind === "backup" ? { source: job.name } : { repo: job.name }) }) > 0,
    cutOff: () =>
      (this.db.getValue<number[]>("scheduler:cut-off") ?? []).flatMap((id): (Job & { id: number; at: string })[] => {
        const r = this.db.get(id);
        const kind = r?.kind;
        if (!r || (kind !== "backup" && kind !== "check" && kind !== "copy")) return [];
        return [{ kind, name: kind === "backup" ? r.source! : r.repo, id, at: r.started }];
      }),
    clearCutOff: () => this.db.setValue("scheduler:cut-off", []),
    ranAfter: (job, id) => this.isActive(job) || (this.db.list({ kind: job.kind, ...(job.kind === "backup" ? { source: job.name } : { repo: job.name }), limit: 1 })[0]?.id ?? 0) > id,
    ready: (job) => {
      const path = job.kind === "backup" ? this.cfg.sources[job.name]?.path : undefined;
      return !path || !isClientSource(path) || this.clients.isHere(parseClientUrl(path).client);
    },
    run: (job, trigger) => {
      // Don't queue again if the previous identical run hasn't finished yet.
      if (this.isActive(job)) return this.log(`skipped: ${job.kind} ${job.name} — previous run still in progress`);
      if (job.kind === "backup") this.runBackup(job.name, trigger);
      else if (job.kind === "prune") this.runPrune(job.name, trigger);
      else if (job.kind === "copy") this.runCopy(job.name, trigger);
      else if (job.kind === "restore-test") this.runRestoreTest(job.name, trigger);
      else this.runCheck(job.name, trigger);
    },
  });

  private tick(now = new Date()) {
    try {
      this.notifier.sweep(now);
    } catch (e: any) {
      this.log(`notifications: ${e?.message ?? e}`);
    }
    this.scheduler.tick(now);
    void this.heartbeat.beat(now); // only after a tick that went through
  }

  startScheduler() {
    // Locks of this server that the last power cut left behind are told apart from live ones by this id.
    let owner = this.db.getValue<string>("lock-owner");
    if (!owner) this.db.setValue("lock-owner", (owner = randomHex(16)));
    setLockOwner(owner);
    void this.cleanRestoreTestLeftovers();
    try {
      this.scheduler.start(new Date());
    } catch (e: any) {
      this.log(`scheduler ERROR: ${e?.message ?? e}`);
    }
    const arm = () => {
      const ms = 60_000 - (Date.now() % 60_000) + 50;
      this.timer = setTimeout(() => {
        try {
          this.tick();
        } catch (e: any) {
          this.log(`scheduler ERROR: ${e?.message ?? e}`);
        }
        arm();
      }, ms);
    };
    arm();
  }

  private stopping = false;

  async stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.heartbeat.stop();
    for (const a of this.active.values()) a.abort.abort();
    await Promise.allSettled([...this.queues.values(), ...this.jobs]);
    await this.clients.close();
    this.inbox.close();
    for (const p of this.repos.values()) await (await p.catch(() => null))?.close();
    this.db.close();
  }
}

export interface SnapshotRow {
  repo: string;
  id: string;
  time: string;
  host: string;
  source: string;
  root: string;
  tags: string[];
  parent: string | null;
  stats: Snapshot["stats"] | null;
  /** A copy: the repository it was first made in (null: not one of this server's) and its id there. */
  origin?: { repo: string | null; snapshot: string };
}

/** Natural order for file names: "conf-2" before "conf-10". */
const NAME_ORDER = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Files of an upload and how each compares with the previous upload: new, changed or unchanged. */
async function uploadedFiles(repo: Repository, tree: string, parent?: string) {
  const before = new Map<string, string>();
  if (parent) {
    const p = (await repo.listSnapshots()).find((x) => x.id === parent);
    if (p) for await (const n of walkTree(repo, p.snapshot.tree, "", true)) if (n.type === "file") before.set(n.path, (n.content ?? []).join());
  }
  const out: { path: string; size: number; state: "new" | "changed" | "unchanged" }[] = [];
  for await (const n of walkTree(repo, tree, "", true)) {
    if (n.type !== "file") continue;
    const was = before.get(n.path);
    out.push({ path: n.path, size: n.size ?? 0, state: was === undefined ? "new" : was === (n.content ?? []).join() ? "unchanged" : "changed" });
  }
  const order = { new: 0, changed: 1, unchanged: 2 };
  return out.sort((a, b) => order[a.state] - order[b.state] || NAME_ORDER.compare(a.path, b.path));
}

/** Resolves when the signal aborts. */
const aborted = (s: AbortSignal) => new Promise<void>((r) => (s.aborted ? r() : s.addEventListener("abort", () => r(), { once: true })));

function triggerTag(trigger: string) {
  return trigger.startsWith("schedule") ? "scheduled" : trigger.startsWith("mcp") ? "mcp" : "manual";
}

async function findNodeOrNull(repo: Repository, tree: string, path: string) {
  try {
    return await findNode(repo, tree, path);
  } catch {
    return null;
  }
}

async function findNodeOrThrow(repo: Repository, tree: string, path: string) {
  const n = await findNodeOrNull(repo, tree, path);
  if (!n) throw new HttpError(404, `Not in this snapshot: ${path}`);
  return n;
}

/** A prune's summary: with versioning or object lock the deleted packs stay as old versions until the lifecycle rule. */
export function pruneResult(p: { bytesFreed: number; packsDeleted: number; packsRepacked: number }, prot: BucketProtection | null) {
  const later = keepsDeleted(prot) && p.packsDeleted + p.packsRepacked > 0; // a repacked pack is deleted too
  const summary = `${formatBytes(p.bytesFreed)} ${later ? "to be freed later" : "freed"} (${p.packsDeleted} packs deleted, ${p.packsRepacked} repacked)`;
  return {
    summary: later ? `${summary}; the bucket keeps old versions, so the space is freed when its lifecycle rule removes them` : summary,
    details: { ...p, ...(prot ? { protection: prot, freedLater: later } : {}) },
  };
}

export interface RepoStats {
  /** Bytes of pack files in the storage. */
  stored: number;
  packs: number;
  snapshots: number;
  /** Logical size of the newest snapshot of every source. */
  protected: number;
  dedup: number | null;
  usage: { total: number; used: number } | null;
  /** S3: versioning and object lock of the bucket. */
  protection?: BucketProtection;
  computed: string;
}

export interface JobControl {
  signal: AbortSignal;
  progress: (p: unknown) => void;
  log: (stage: string, text: string) => void;
}

function cancelSummary(live: LiveRun): string {
  if (live.status === "queued") return "cancelled while queued";
  const p = live.progress as { bytesRead?: number; bytesToRead?: number } | undefined;
  const pct = p?.bytesToRead ? Math.floor(((p.bytesRead ?? 0) / p.bytesToRead) * 100) : undefined;
  return `cancelled${pct !== undefined ? ` at ${pct}%` : ""}${live.kind === "backup" ? ", no snapshot saved" : ""}`;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type { Snapshot };

/** A command as the API shows it: the password file becomes passwordSet. */
function commandInfo(c: NonNullable<SourceConf["command"]>) {
  const { passwordFile, ...rest } = c;
  return { ...rest, passwordSet: !!passwordFile, text: commandText(c, { password: !!passwordFile }) };
}

const fingerprints = new Map<string, string | null>();
/** The SHA256 fingerprint of the key an SSH source logs in with: its own key file, or the first default key of this user. */
export function keyFingerprint(identity?: string): string | null {
  const pubs = identity ? [`${identity}.pub`] : ["id_ed25519", "id_ecdsa", "id_rsa"].map((k) => join(homedir(), ".ssh", `${k}.pub`));
  const pub = pubs.find((p) => existsSync(p));
  if (!pub) return null;
  if (!fingerprints.has(pub)) {
    const r = Bun.spawnSync(["ssh-keygen", "-l", "-f", pub], { stdout: "pipe", stderr: "ignore" });
    fingerprints.set(pub, r.exitCode === 0 ? (r.stdout.toString().trim().split(/\s+/)[1] ?? null) : null);
  }
  return fingerprints.get(pub) ?? null;
}

/** The target, with links resolved as far as it exists, is still under the root: a link left by an earlier restore cannot lead out. */
export async function insideRoot(root: string, target: string) {
  const realRoot = await realpath(root);
  for (let p = resolve(target); ; p = dirname(p)) {
    const real = await realpath(p).catch(() => null);
    if (real !== null) {
      if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new HttpError(400, `Target must be a subdirectory of ${realRoot}`);
      return;
    }
    if (dirname(p) === p) return;
  }
}
