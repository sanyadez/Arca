/**
 * `arca client`: runs on a machine whose folders are backed up. It asks the server for jobs (long poll),
 * runs the backup locally with the same core (chunking, deduplication, encryption), writes through the
 * server's storage proxy, and streams progress and log lines back. Only the server address and the client
 * token are kept on disk; the repository password comes with each job and stays in memory.
 */
import { hostname } from "node:os";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { RemoteBackend } from "../backends/remote";
import { Repository } from "../core/repo";
import { backup, type BackupProgress } from "../core/backup";
import { withLock } from "../core/lock";
import { LocalSource, summarizeListing } from "../core/source";
import { CommandSource, LocalRunner, checkDumpSpec, defaultFileName, dumpTarget, runHook, testCommand, type CommandResult, type Runner, type Stage } from "../sources/command";
import { VERSION_STRING } from "../version";
import type { ClientBackupResult, ClientJob, ClientRequest, ClientRequestAnswer } from "../server/clients";
import type { DumpSpec } from "../sources/command";

export const DEFAULT_CLIENT_CONFIG = "/etc/arca/client.json";

export interface ClientConfig {
  server: string;
  token: string;
  /**
   * Database dumps this machine allows, by pattern: "postgres:<container>", "postgres:@host", "mysql:…",
   * "sqlite:<absolute path>". The client builds the command itself from checked parameters.
   */
  allowDumps?: string[];
  /** Exact command lines this machine allows: custom commands and hooks. */
  allowCommands?: string[];
  /**
   * Database passwords, kept on this machine only: dump pattern (as in allowDumps) → file whose first line is the
   * password, readable by its owner only. The dump gets it as PGPASSWORD / MYSQL_PWD; the server never sees it.
   */
  dumpPasswords?: Record<string, string>;
}

export async function loadClientConfig(path = DEFAULT_CLIENT_CONFIG): Promise<ClientConfig> {
  const raw = JSON.parse(await readFile(path, "utf8"));
  if (typeof raw.server !== "string" || typeof raw.token !== "string") throw new Error(`${path}: server and token are required`);
  const list = (k: string) => {
    if (raw[k] === undefined) return undefined;
    if (!Array.isArray(raw[k]) || raw[k].some((x: unknown) => typeof x !== "string")) throw new Error(`${path}: ${k} is a list of strings`);
    return raw[k] as string[];
  };
  let dumpPasswords: Record<string, string> | undefined;
  if (raw.dumpPasswords !== undefined) {
    const m = raw.dumpPasswords;
    if (!m || typeof m !== "object" || Array.isArray(m) || Object.values(m).some((x) => typeof x !== "string" || !String(x).startsWith("/")))
      throw new Error(`${path}: dumpPasswords maps a dump pattern to the absolute path of a password file`);
    dumpPasswords = m;
  }
  return { server: raw.server.replace(/\/+$/, ""), token: raw.token, allowDumps: list("allowDumps"), allowCommands: list("allowCommands"), dumpPasswords };
}

/** The first line of a password file that only its owner can read. */
export async function readPasswordFile(file: string): Promise<string> {
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) throw new Error(`password file ${file} is missing`);
  if (st.mode & 0o077) throw new Error(`password file ${file} can be read by others: run chmod 600 ${file}`);
  const pw = (await readFile(file, "utf8")).split("\n")[0]!.replace(/\r$/, "");
  if (!pw) throw new Error(`password file ${file} is empty`);
  return pw;
}

/** Writes the config; the allow lists already in the file stay (a new enrolment only changes server and token). */
export async function saveClientConfig(path: string, c: ClientConfig) {
  const p = resolve(path);
  await mkdir(dirname(p), { recursive: true });
  const old = await loadClientConfig(p).catch(() => null);
  const out = { ...c, allowDumps: c.allowDumps ?? old?.allowDumps, allowCommands: c.allowCommands ?? old?.allowCommands, dumpPasswords: c.dumpPasswords ?? old?.dumpPasswords };
  const tmp = `${p}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, p);
}

type Log = (msg: string) => void;

export interface Hello {
  client: string;
  server: { version: string; host: string };
  sources: { name: string; path: string; repo: string; schedule: string | null }[];
}

export class ClientAgent {
  private stopped = false;
  private poller: AbortController | undefined;
  private current: AbortController | undefined;

  constructor(
    readonly cfg: ClientConfig,
    private log: Log = (m) => console.log(m),
  ) {}

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.cfg.token}`, "X-Arca-Version": VERSION_STRING, "X-Arca-Host": hostname(), ...extra };
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.cfg.server}/api/client${path}`, {
      method,
      signal,
      headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(`${method} ${path}: ${data.error ?? `HTTP ${res.status}`}`);
    return data as T;
  }

  hello(): Promise<Hello> {
    return this.call<Hello>("GET", "/hello");
  }

  /** Poll and run jobs until stop(). Network errors are retried with a growing pause. */
  async run(o: { wait?: number } = {}) {
    let pause = 1000;
    const h = await this.hello().catch((e) => (this.log(`server not reachable yet: ${e.message}`), null));
    if (h) this.log(`connected to ${this.cfg.server} (Arca ${h.server.version}) as client ${h.client}; sources: ${h.sources.map((s) => `${s.name}=${s.path}`).join(", ") || "none yet"}`);
    while (!this.stopped) {
      try {
        this.poller = new AbortController();
        const { job, request } = await this.call<{ job: ClientJob | null; request?: ClientRequest | null }>("GET", `/poll?wait=${o.wait ?? 25}`, undefined, this.poller.signal);
        pause = 1000;
        if (request) await this.answer(request);
        if (job) await this.runJob(job);
      } catch (e: any) {
        if (this.stopped) break;
        this.log(`poll failed: ${e?.message ?? e}; retrying in ${Math.round(pause / 1000)} s`);
        await Bun.sleep(pause);
        pause = Math.min(pause * 2, 60_000);
      }
    }
  }

  async stop() {
    this.stopped = true;
    this.poller?.abort();
    this.current?.abort();
  }

  /** A runner that only starts what client.json allows (allowDumps by pattern, allowCommands exactly). */
  private runner(): Runner {
    const local = new LocalRunner();
    const allowDumps = this.cfg.allowDumps ?? [];
    const allowCommands = this.cfg.allowCommands ?? [];
    const runOk = (cmd: string) => {
      if (!allowCommands.includes(cmd)) throw new Error(`command not allowed: ${cmd} (add it to allowCommands in ${DEFAULT_CLIENT_CONFIG} on ${hostname()})`);
    };
    return {
      where: hostname(),
      dump: async (c, password) => {
        checkDumpSpec(c);
        if (c.preset === "custom") runOk(c.command!.trim());
        else if (!allowDumps.includes(dumpTarget(c))) throw new Error(`dump not allowed: ${dumpTarget(c)} (add it to allowDumps in ${DEFAULT_CLIENT_CONFIG} on ${hostname()})`);
        // The password comes from this machine's own file, never from the server.
        const file = this.passwordFile(c);
        return local.dump(c, file ? await readPasswordFile(file) : password);
      },
      run: async (cmd, env) => (runOk(cmd), local.run(cmd, env)),
      containers: () => local.containers(),
      defaults: (c) => local.defaults(c),
    };
  }

  /** The password file client.json names for a PostgreSQL or MySQL dump, if any. */
  private passwordFile(c: DumpSpec): string | undefined {
    return c.preset === "postgres" || c.preset === "mysql" ? this.cfg.dumpPasswords?.[dumpTarget(c)] : undefined;
  }

  /** A command test that reports its bytes every second and stops when the server says nobody waits any more. */
  private async test(r: Extract<ClientRequest, { kind: "test" }>) {
    const stop = new AbortController();
    let bytes = 0;
    let busy = false;
    const tick = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const a = await this.call<{ cancel?: boolean }>("POST", `/requests/${r.id}/progress`, { bytes });
        if (a.cancel && !stop.signal.aborted) {
          this.log(`request #${r.id}: test cancelled on the server`);
          stop.abort();
        }
      } catch {
        // an older server has no progress: the test runs to the end
      } finally {
        busy = false;
      }
    }, 1000);
    try {
      return await testCommand(this.runner(), r.command, undefined, stop.signal, (n) => (bytes = n));
    } finally {
      clearInterval(tick);
    }
  }

  /** A question from the server (the source wizard). A failure is an answer too. */
  private async answer(r: ClientRequest) {
    let a: ClientRequestAnswer;
    try {
      if (r.kind === "list") a = { ok: true, ...summarizeListing(await new LocalSource(r.path).list()) };
      else if (r.kind === "containers") a = { ok: true, containers: await this.runner().containers() };
      else if (r.kind === "defaults") a = { ok: true, ...(await this.runner().defaults(r.container)) };
      else if (r.kind === "test") a = { ok: true, result: await this.test(r), password: !!this.passwordFile(r.command) };
      else if (r.kind === "check") {
        const allowed = r.dump
          ? r.dump.preset === "custom" ? (this.cfg.allowCommands ?? []).includes(r.dump.command!.trim()) : (this.cfg.allowDumps ?? []).includes(dumpTarget(r.dump))
          : (this.cfg.allowCommands ?? []).includes(r.run ?? "");
        a = { ok: true, allowed, allowDumps: this.cfg.allowDumps ?? [], allowCommands: this.cfg.allowCommands ?? [], ...(r.dump ? { password: !!this.passwordFile(r.dump) } : {}) };
      } else return; // a newer server: stay silent, it says the client is too old
    } catch (e: any) {
      a = { ok: false, error: e?.message ?? String(e) };
    }
    await this.call("POST", `/requests/${r.id}`, a).catch((e) => this.log(`could not answer request #${r.id}: ${e?.message ?? e}`));
  }

  /** One backup job; the result (or the error) always goes back to the server. */
  async runJob(job: ClientJob) {
    this.log(`run #${job.runId}: backup ${job.source} (${job.path}) → ${job.repo}`);
    const abort = (this.current = new AbortController());
    let progress: BackupProgress | undefined;
    let logs: { stage: string; text: string }[] = [];
    let sending: Promise<void> | null = null;
    // Progress at most every second, and a heartbeat even when nothing changes.
    const flush = async () => {
      const body = { progress: progress ? { ...progress } : undefined, logs };
      logs = [];
      try {
        const r = await this.call<{ cancel: boolean }>("POST", `/runs/${job.runId}/events`, body);
        if (r.cancel && !abort.signal.aborted) {
          this.log(`run #${job.runId}: cancelled on the server`);
          abort.abort();
        }
      } catch (e: any) {
        this.log(`run #${job.runId}: could not send progress: ${e?.message ?? e}`);
      }
    };
    const tick = setInterval(() => {
      if (!sending) sending = flush().finally(() => (sending = null));
    }, 1000);

    let report: { ok: boolean; result?: ClientBackupResult; error?: string; cancelled?: boolean; stages?: Stage[]; command?: CommandResult | null };
    let repo: Repository | undefined;
    const stages: Stage[] = [];
    const runner = this.runner();
    const env = { ARCA_SOURCE: job.source, ARCA_RUN: String(job.runId) };
    let from: LocalSource | CommandSource | undefined;
    try {
      if (job.hooks?.before) {
        logs.push({ stage: "before", text: `Before: ${job.hooks.before.command}` });
        const h = await runHook(runner, "before", job.hooks.before, env, abort.signal);
        stages.push(h);
        logs.push({ stage: "before", text: h.error ? `Before command failed: ${h.error}` : "Before command finished" });
        if (h.error && (job.hooks.before.onFail ?? "stop") === "stop") throw new Error(`Before command failed: ${h.error}`);
      }
      const backend = new RemoteBackend({ server: this.cfg.server, token: this.cfg.token, repo: job.repo, ranged: job.ranged });
      repo = await Repository.open(backend, job.password);
      from = job.command ? new CommandSource(runner, job.command, job.command.fileName ?? defaultFileName(job.source, job.command), undefined, hostname()) : new LocalSource(job.path, { skipCaches: job.skipCaches, oneFilesystem: job.oneFilesystem });
      const r = await withLock(repo, false, `backup ${job.source} (client ${hostname()})`, () =>
        backup(repo!, {
          from,
          source: job.source,
          exclude: job.command ? undefined : job.exclude,
          tags: job.tags,
          owner: job.owner,
          signal: abort.signal,
          onProgress: (p) => (progress = p),
          onLog: (stage, text) => logs.push({ stage, text }),
        }),
      );
      report = { ok: true, result: { options: true, id: r.id, changed: r.changed, stats: r.snapshot.stats!, errors: r.errors.slice(0, 200), command: from instanceof CommandSource ? from.result : undefined } };
      this.log(`run #${job.runId}: snapshot ${r.id.slice(0, 8)}, ${r.changed} changed, ${r.errors.length} errors`);
    } catch (e: any) {
      const cancelled = e?.name === "AbortError";
      report = { ok: false, cancelled, error: e?.message ?? String(e), ...(e?.result ? { command: e.result } : {}) };
      this.log(`run #${job.runId}: ${cancelled ? "cancelled" : `failed: ${report.error}`}`);
    }
    if (job.hooks?.after && ((job.hooks.after.when ?? "always") === "always" || report.ok)) {
      const status = report.ok ? (report.result!.errors.length ? "warning" : "ok") : "error";
      const h = await runHook(runner, "after", job.hooks.after, { ...env, ARCA_STATUS: status, ...(report.result ? { ARCA_SNAPSHOT: report.result.id } : {}) });
      stages.push(h);
      logs.push({ stage: "after", text: h.error ? `After command failed: ${h.error}` : "After command finished" });
    }
    if (stages.length) {
      if (report.result) report.result.stages = stages;
      else report.stages = stages;
    }
    try {
      // (cleanup below)
    } finally {
      clearInterval(tick);
      await sending;
      await repo?.close().catch(() => {});
      this.current = undefined;
    }
    await flush();
    for (let i = 0; ; i++) {
      try {
        await this.call("POST", `/runs/${job.runId}/finish`, report);
        return;
      } catch (e: any) {
        if (i >= 5 || this.stopped) return this.log(`run #${job.runId}: could not report the result: ${e?.message ?? e}`);
        await Bun.sleep(1000 * 2 ** i);
      }
    }
  }
}
