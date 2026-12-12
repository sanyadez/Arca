/**
 * Command sources and hooks.
 *
 * A command source runs one command and stores what it prints as one file of the snapshot: a database dump
 * (pg_dump, pg_dumpall, mariadb-dump/mysqldump, sqlite3 .dump) or any custom command. The output streams into
 * the chunker; the snapshot is written only if the command exited with 0, printed at least `minBytes`, finished
 * in time and, for the known dump programs, printed its closing line. Otherwise the run fails and no snapshot
 * is made (the chunks already stored are dropped by the next prune).
 *
 * Hooks (`before`, `after`) are commands around the backup of any source: stop a container, flush a cache.
 *
 * Where a command runs:
 *  - this server: the presets are started as argv, never through a shell; a custom command goes to
 *    `bash -o pipefail -c` (or `sh -c` without bash);
 *  - an SSH host: only through the forced command arca-src (scripts/arca-src.sh). Presets are allowed there by a
 *    pattern (`--dump postgres:<container>`) and arca-src builds the command itself from strictly checked
 *    parameters; custom commands and hooks are allowed by their exact text (`--run '<command>'`);
 *  - a client: `arca client` builds the same commands, allowed by `allowDumps` / `allowCommands` in client.json.
 * A password never goes into argv or a log: it is an environment variable of the dump process (Docker gets
 * `-e PGPASSWORD` without a value and takes it from its own environment); over SSH it is the first line of stdin.
 */
import { randomBytes } from "node:crypto";
import type { ByteReader, ListResult, ReadItem, Source } from "../core/source";
import { type SshConn, sshCloseMaster, sshOptionArgs, sshTarget } from "../ssh";
import { formatBytes } from "../util";

/** "1 KiB", "212 B", "1.5 MiB". */
const sizeText = (n: number) => formatBytes(n).replace(/\.0 /, " ");

export type Preset = "postgres" | "mysql" | "sqlite" | "custom";
export const PRESETS: Preset[] = ["postgres", "mysql", "sqlite", "custom"];

/** What to run: a preset with its parameters, or a custom command line. */
export interface DumpSpec {
  preset: Preset;
  /** postgres, mysql: a Docker container, or "@host" for a server installed on the host itself. */
  container?: string;
  /** postgres, mysql: a database name, or "all" for every database (pg_dumpall, --all-databases). */
  db?: string;
  user?: string;
  /** sqlite: absolute path of the database file. */
  file?: string;
  /** custom: one command line. */
  command?: string;
}

export interface CommandConf extends DumpSpec {
  /** Name of the file in the snapshot (default: <source>.sql, or <source>.out for a custom command). */
  fileName?: string;
  /** Seconds before the command is stopped (default 3600). */
  timeoutSec?: number;
  /** Less output than this is a failure (default 1024 bytes). */
  minBytes?: number;
  /** File with the database password (mode 600), on the server. */
  passwordFile?: string;
}

export interface HookConf {
  command: string;
  /** Seconds (default 600). */
  timeoutSec?: number;
  /** before: "stop" (default) — a failure stops the backup; "continue" — back up anyway. */
  onFail?: "stop" | "continue";
  /** after: "always" (default) — also after a failure or cancel; "success" — only after a snapshot. */
  when?: "always" | "success";
}

export interface Hooks {
  before?: HookConf;
  after?: HookConf;
}

export const COMMAND_DEFAULTS = { timeoutSec: 3600, minBytes: 1024 };
export const HOOK_TIMEOUT = 600;
/** The oldest arca-src the server works with for commands: 2 compared allowed commands with grep (a line break in a
 *  request let a second command through), 3 compares them as strings and refuses multi-line requests. 4 also stops a
 *  container's dump when the connection goes; 3 still works and leaves it running. */
export const ARCA_SRC_MIN = 3;

const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** Database and user names: nothing that starts with "-", no spaces, quotes, "=", "/" or ":" (pg_dump -d takes connection strings). */
export const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
const ENV_VALUE_RE = /^[A-Za-z0-9_.:@+-]{0,200}$/;

/** Throws a readable error if the spec is not something we may run. */
export function checkDumpSpec(c: DumpSpec) {
  if (!PRESETS.includes(c.preset)) throw new Error(`Unknown preset: ${c.preset}`);
  if (c.preset === "custom") {
    if (typeof c.command !== "string" || !c.command.trim()) throw new Error("command is required");
    if (/[\r\n\0]/.test(c.command)) throw new Error("The command must be one line");
    return;
  }
  if (c.preset === "sqlite") {
    const f = c.file ?? "";
    if (!f.startsWith("/") || /[\r\n\0]/.test(f) || f.split("/").some((p) => p === "." || p === "..")) throw new Error("file must be an absolute path without . or ..");
    return;
  }
  const ct = c.container ?? "@host";
  if (ct !== "@host" && !CONTAINER_RE.test(ct)) throw new Error(`invalid container name: ${ct}`);
  if (!c.db || (c.db !== "all" && !NAME_RE.test(c.db))) throw new Error("invalid database name: use letters, digits, _ . and -. For other names use a custom command.");
  if (!c.user || !NAME_RE.test(c.user)) throw new Error("invalid user name: use letters, digits, _ . and -. For other names use a custom command.");
}

/** What arca-src and client.json allow a preset by: postgres:gitea-db, mysql:@host, sqlite:/var/lib/app/db.sqlite. */
export function dumpTarget(c: DumpSpec): string {
  if (c.preset === "sqlite") return `sqlite:${c.file}`;
  return `${c.preset}:${c.container ?? "@host"}`;
}

const inDocker = (c: DumpSpec) => c.preset !== "sqlite" && c.preset !== "custom" && (c.container ?? "@host") !== "@host";

/** The dump program the preset runs. */
export function dumpProgram(c: DumpSpec, mysqlTool = "mariadb-dump"): string | null {
  if (c.preset === "postgres") return c.db === "all" ? "pg_dumpall" : "pg_dump";
  if (c.preset === "mysql") return mysqlTool;
  if (c.preset === "sqlite") return "sqlite3";
  return null;
}

/**
 * In a container the dump runs under these two scripts (arca-src has the same, a test keeps them equal). `docker exec`
 * does not stop what it started when its client goes, so the dump's pid goes into a file named by a tag of this run,
 * and a cancel stops exactly that process and its children: nothing is stopped by name.
 */
export const IN_CONTAINER_RUN = 'f=/tmp/arca-dump-$1.pid; shift; "$@" & p=$!; echo $p >"$f"; wait $p; c=$?; rm -f "$f"; exit $c';
export const IN_CONTAINER_STOP =
  'f=/tmp/arca-dump-$1.pid; [ -f "$f" ] || exit 0; p=$(cat "$f"); k=$p; for s in /proc/[0-9]*/stat; do set -- $(sed "s/.*) //" "$s" 2>/dev/null); if [ "${2:-}" = "$p" ]; then d=${s#/proc/}; k="$k ${d%/stat}"; fi; done; kill $k 2>/dev/null; rm -f "$f"';
export const DUMP_TAG_RE = /^[0-9a-f]{16}$/;

/** argv of a preset (the same that arca-src and the client build); with a tag, a container's dump can be stopped. */
export function dumpArgv(c: DumpSpec, o: { password?: boolean; mysqlTool?: "mariadb-dump" | "mysqldump"; tag?: string } = {}): string[] {
  if (o.tag !== undefined && !DUMP_TAG_RE.test(o.tag)) throw new Error("invalid dump tag");
  const docker = (envVar: string) =>
    inDocker(c) ? ["docker", "exec", ...(o.password ? ["-e", envVar] : []), c.container!, ...(o.tag ? ["sh", "-c", IN_CONTAINER_RUN, "arca-dump", o.tag] : [])] : [];
  if (c.preset === "postgres") {
    const prog = c.db === "all" ? ["pg_dumpall", "-U", c.user!] : ["pg_dump", "-U", c.user!, "-d", c.db!, "--no-owner"];
    return [...docker("PGPASSWORD"), ...prog];
  }
  if (c.preset === "mysql") {
    const tool = o.mysqlTool ?? "mariadb-dump";
    return [...docker("MYSQL_PWD"), tool, "--single-transaction", "--quick", "--routines", "--skip-dump-date", "-u", c.user!, ...(c.db === "all" ? ["--all-databases"] : [c.db!])];
  }
  if (c.preset === "sqlite") return ["sqlite3", "-readonly", c.file!, ".dump"];
  throw new Error("a custom command has no argv");
}

export const shWord = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The command as one line, for the screen. */
export function commandText(c: DumpSpec, o: { password?: boolean; mysqlTool?: "mariadb-dump" | "mysqldump" } = {}): string {
  if (c.preset === "custom") return c.command!.trim();
  return dumpArgv(c, o).map(shWord).join(" ");
}

/** Default file name in the snapshot. */
export function defaultFileName(source: string, c: DumpSpec) {
  return c.preset === "custom" ? `${source}.out` : `${source}.sql`;
}

/** File names: one path segment. */
export function checkFileName(n: string) {
  if (!n || n.length > 200 || n.includes("/") || n === "." || n === ".." || /[\0\r\n]/.test(n)) throw new Error("invalid file name");
}

export const TAIL_BYTES = 4096;

/**
 * Did a known dump program finish? Looks in the last 4 KiB, not only the last line: blank lines follow the
 * closing line, and pg_dump 16.10+ prints `\unrestrict <key>` after it. null means complete (or not checked).
 */
export function incompleteReason(c: DumpSpec, tail: string, mysqlTool = "mariadb-dump"): string | null {
  const prog = dumpProgram(c, mysqlTool);
  if (!prog) return null;
  const lines = tail.split("\n").map((l) => l.trimEnd());
  if (prog === "pg_dump") return lines.includes("-- PostgreSQL database dump complete") ? null : "the dump is cut off: no “PostgreSQL database dump complete” line";
  if (prog === "pg_dumpall") return lines.includes("-- PostgreSQL database cluster dump complete") ? null : "the dump is cut off: no “PostgreSQL database cluster dump complete” line";
  if (prog === "sqlite3") {
    if (lines.some((l) => l.startsWith("ROLLBACK; -- due to errors"))) return "sqlite3 rolled back the dump because of errors";
    return lines.includes("COMMIT;") ? null : "the dump is cut off: no COMMIT; at the end";
  }
  return lines.some((l) => l.startsWith("-- Dump completed")) ? null : "the dump is cut off: no “Dump completed” line";
}

/** Recognised start of a dump: "PostgreSQL", "MySQL / MariaDB", "SQLite", or null. */
export function dumpKind(head: string): string | null {
  if (/^--\s*PostgreSQL database (cluster )?dump/m.test(head)) return "PostgreSQL";
  if (/^-- (MySQL|MariaDB) dump/m.test(head)) return "MySQL / MariaDB";
  if (/^PRAGMA foreign_keys=OFF;/m.test(head) || /^BEGIN TRANSACTION;/m.test(head)) return "SQLite";
  return null;
}

/** Advice for known errors of dump programs (stderr). */
export function adviceFor(stderr: string, c: DumpSpec): string | null {
  const s = stderr.toLowerCase();
  if (/role "([^"]+)" does not exist/.test(stderr)) return `There is no database user ${/role "([^"]+)"/.exec(stderr)![1]}. Set User to an existing one, then test again.`;
  if (/database "([^"]+)" does not exist/.test(stderr) || /unknown database/.test(s)) return "There is no such database. Check Database, then test again.";
  if (/password authentication failed|access denied for user|password/.test(s)) return "The password is wrong or missing. Set Password, then test again.";
  if (/is not running/.test(s)) return `The container ${c.container ?? ""} is not running. Start it, then test again.`;
  if (/no such container/.test(s)) return `There is no container ${c.container ?? ""} on this machine. Check the name.`;
  if (/command not found|executable file not found|not found in \$path/.test(s)) return "The program is not installed where the command runs.";
  if (/permission denied.*docker\.sock|docker daemon socket/.test(s)) return "The user cannot use Docker. Add it to the docker group (sudo usermod -aG docker <user>).";
  if (/dump not allowed|command not allowed/.test(s)) return "The machine does not allow this yet: update its allow list (step 1), then test again.";
  return null;
}

/** Warnings about a custom command that do not block it. */
export function customWarnings(cmd: string): string[] {
  const w: string[] = [];
  if (/\b(gzip|zstd|xz|bzip2|lz4)\b|\s-Fc\b|--format[= ]c/.test(cmd)) w.push("compressed output defeats deduplication: Arca compresses the chunks itself");
  if (cmd.includes("|")) w.push("with a pipe, the exit code of the first command can be lost (Arca runs it with pipefail where bash exists)");
  return w;
}

// ── runners ──

/** A started process: stdout to read, stderr and exit code when it ends. */
export interface Proc {
  stdout: ReadableStream<Uint8Array>;
  stderr: Promise<string>;
  exited: Promise<number>;
  kill(): void;
}

/** Where commands run: this server or an SSH host (the client has its own). */
export interface Runner {
  readonly where: string;
  dump(c: DumpSpec, password?: string): Promise<Proc>;
  run(command: string, env?: Record<string, string>): Promise<Proc>;
  /** Container names and images (Docker), for the wizard. */
  containers(): Promise<{ name: string; image: string }[]>;
  /** POSTGRES_DB / POSTGRES_USER or MYSQL_DATABASE / MYSQL_USER of a container. Nothing else. */
  defaults(container: string): Promise<{ db?: string; user?: string }>;
  close?(): Promise<void>;
}

const STDERR_MAX = 16 * 1024;
/** stderr of a process, keeping the last 16 KiB. */
async function stderrTail(s: ReadableStream<Uint8Array>) {
  let out = "";
  const dec = new TextDecoder();
  for await (const chunk of s as any as AsyncIterable<Uint8Array>) {
    out += dec.decode(chunk, { stream: true });
    if (out.length > STDERR_MAX * 2) out = out.slice(-STDERR_MAX);
  }
  return out.slice(-STDERR_MAX);
}

/**
 * group: the process leads a group of its own (detached), and kill stops the whole group: a shell's pipeline too.
 * stop: what else a kill (or a failure) must stop, such as a dump in a container; the process counts as ended after it.
 */
function wrap(p: ReturnType<typeof Bun.spawn>, group = false, stop?: () => Promise<unknown>): Proc {
  let killed = false;
  const kill = () => {
    killed = true;
    if (group && p.exitCode === null) {
      try {
        process.kill(-p.pid, "SIGTERM");
        return;
      } catch {}
    }
    p.kill();
  };
  const exited = !stop
    ? p.exited
    : p.exited.then(async (code) => {
        if (killed || code !== 0) await stop().catch(() => {});
        return code;
      });
  return { stdout: p.stdout as ReadableStream<Uint8Array>, stderr: stderrTail(p.stderr as ReadableStream<Uint8Array>), exited, kill };
}

/** Stop the dump of a tag in a container (IN_CONTAINER_STOP); gives up after 20 s. */
async function stopInContainer(container: string, tag: string) {
  const p = Bun.spawn(["docker", "exec", container, "sh", "-c", IN_CONTAINER_STOP, "arca-stop", tag], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
  const t = setTimeout(() => p.kill("SIGKILL"), 20_000);
  await p.exited.finally(() => clearTimeout(t));
}

/** The server's environment without the storage credentials it may hold: a hook or a dump has no use for them. */
// ARCA_PASSWORD_<NAME> is a repository's password (config.ts); ARCA_PASSWORD_FILE, only a path, goes too.
const SECRET_ENV = /^(AWS_(SECRET_ACCESS_KEY|ACCESS_KEY_ID|SESSION_TOKEN)|ARCA_(PASSWORD(_.+)?|NEW_PASSWORD|WEBDAV_USER|WEBDAV_PASSWORD|TOKEN|TO_.+))$/i;
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SECRET_ENV.test(k)) env[k] = v;
  return { ...env, ...extra };
}

let bashPath: string | null | undefined;
const shellArgv = (cmd: string) => {
  bashPath ??= Bun.which("bash");
  return bashPath ? [bashPath, "-o", "pipefail", "-c", cmd] : ["sh", "-c", cmd];
};

/** Which mysql dump program a container (or this machine) has: old MariaDB images only have mysqldump. */
async function mysqlTool(c: DumpSpec, exec: (argv: string[]) => Promise<number>): Promise<"mariadb-dump" | "mysqldump"> {
  const probe = inDocker(c) ? ["docker", "exec", c.container!, "sh", "-c", "command -v mariadb-dump"] : ["sh", "-c", "command -v mariadb-dump"];
  return (await exec(probe)) === 0 ? "mariadb-dump" : "mysqldump";
}

const ENV_KEYS = ["ARCA_SOURCE", "ARCA_STATUS", "ARCA_SNAPSHOT", "ARCA_RUN"];

export class LocalRunner implements Runner {
  readonly where = "this server";

  async dump(c: DumpSpec, password?: string) {
    checkDumpSpec(c);
    if (c.preset === "custom") return this.run(c.command!.trim());
    const tool = c.preset === "mysql" ? await mysqlTool(c, async (a) => Bun.spawn(a, { stdout: "ignore", stderr: "ignore" }).exited) : undefined;
    const env = childEnv();
    if (password) env[c.preset === "postgres" ? "PGPASSWORD" : "MYSQL_PWD"] = password;
    const tag = inDocker(c) ? randomBytes(8).toString("hex") : undefined;
    const p = Bun.spawn(dumpArgv(c, { password: !!password, mysqlTool: tool, tag }), { stdin: "ignore", stdout: "pipe", stderr: "pipe", env, detached: true } as Parameters<typeof Bun.spawn>[1]);
    return wrap(p, true, tag ? () => stopInContainer(c.container!, tag) : undefined);
  }

  async run(command: string, env: Record<string, string> = {}) {
    return wrap(Bun.spawn(shellArgv(command), { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: childEnv(env), detached: true } as Parameters<typeof Bun.spawn>[1]), true);
  }

  async containers() {
    const p = Bun.spawn(["docker", "ps", "--format", "{{.Names}}\t{{.Image}}"], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(err.trim().split("\n").at(-1) || `docker ps: exit code ${code}`);
    return parseContainers(out);
  }

  async defaults(container: string) {
    if (!CONTAINER_RE.test(container)) throw new Error("invalid container name");
    const p = Bun.spawn(["docker", "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", container], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(err.trim().split("\n").at(-1) || `docker inspect: exit code ${code}`);
    return parseDefaults(out);
  }
}

export function parseContainers(out: string) {
  return out.split("\n").filter(Boolean).map((l) => {
    const [name = "", image = ""] = l.split("\t");
    return { name, image };
  }).filter((c) => CONTAINER_RE.test(c.name));
}

/** Only the database and user variables of a container: never its password or anything else. */
export function parseDefaults(env: string): { db?: string; user?: string } {
  const v = new Map<string, string>();
  for (const l of env.split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) v.set(l.slice(0, i), l.slice(i + 1));
  }
  const pick = (...keys: string[]) => keys.map((k) => v.get(k)).find((x) => x && NAME_RE.test(x));
  return { db: pick("POSTGRES_DB", "MARIADB_DATABASE", "MYSQL_DATABASE"), user: pick("POSTGRES_USER", "MARIADB_USER", "MYSQL_USER") };
}

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** The arca-src request for a preset: `dump postgres:gitea-db db=gitea user=gitea password=stdin`. */
export function arcaSrcDumpRequest(c: DumpSpec, password: boolean) {
  checkDumpSpec(c);
  if (c.preset === "custom") return `arca-src run ${b64url(c.command!.trim())}`;
  if (c.preset === "sqlite") return `arca-src dump sqlite:${b64url(c.file!)}`;
  return `arca-src dump ${dumpTarget(c)} ${c.db === "all" ? "all" : `db=${c.db}`} user=${c.user}${password ? " password=stdin" : ""}`;
}

/** An SSH host with arca-src as the forced command of the key. */
export class SshRunner implements Runner {
  readonly where: string;
  constructor(
    readonly conn: SshConn,
    readonly sshCommand?: string[],
  ) {
    this.where = conn.host;
  }

  private async spawn(remote: string, stdin?: string) {
    const args = [...(this.sshCommand ?? ["ssh"]), ...(await sshOptionArgs(this.conn))];
    if (this.conn.port) args.push("-p", String(this.conn.port));
    args.push(sshTarget(this.conn), remote);
    const p = Bun.spawn(args, { stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
    if (stdin !== undefined) {
      const sink = p.stdin as import("bun").FileSink;
      sink.write(stdin);
      sink.end();
    }
    return p;
  }

  async dump(c: DumpSpec, password?: string) {
    return wrap(await this.spawn(arcaSrcDumpRequest(c, !!password), password ? `${password}\n` : ""));
  }

  async run(command: string, env: Record<string, string> = {}) {
    // No AcceptEnv needed: the variables go on stdin, and arca-src takes only ARCA_* with plain values.
    const lines = Object.entries(env).filter(([k, v]) => ENV_KEYS.includes(k) && ENV_VALUE_RE.test(v)).map(([k, v]) => `${k}=${v}\n`).join("");
    return wrap(await this.spawn(`arca-src run ${b64url(command)}`, lines));
  }

  /**
   * Drop the shared background connection: sshd applies the key's options (the forced command) when a
   * connection is made, so after a change of authorized_keys only a new connection sees the new line.
   */
  async fresh() {
    if (!this.sshCommand) await sshCloseMaster(this.conn);
  }

  /** stdout of a short request; a refusal throws with arca-src's own reason. */
  async ask(remote: string): Promise<{ code: number; out: string; err: string }> {
    const p = await this.spawn(remote);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err: err.trim() };
  }

  /** "ok" with what arca-src can do, "old" for a script without the version request or older than ARCA_SRC_MIN,
   *  or the connection error. */
  async version(): Promise<{ state: "ok"; version: string; features: string[] } | { state: "old"; version?: string } | { state: "error"; error: string }> {
    const r = await this.ask("arca-src version");
    if (r.code === 0 && r.out.startsWith("arca-src ")) {
      const [, version = "", ...features] = r.out.trim().split(/\s+/);
      if (!(Number(version) >= ARCA_SRC_MIN)) return { state: "old", version };
      return { state: "ok", version, features };
    }
    if (r.code === 2 && /arca-src: command not allowed/.test(r.err)) return { state: "old" };
    return { state: "error", error: r.err.split("\n").at(-1) || `ssh exit code ${r.code}` };
  }

  /** Whether arca-src allows a dump target or an exact command, without running it. */
  async check(what: { dump: DumpSpec } | { run: string }): Promise<{ allowed: boolean; reason: string }> {
    const req = "dump" in what
      ? `arca-src check dump ${what.dump.preset === "sqlite" ? `sqlite:${b64url(what.dump.file!)}` : dumpTarget(what.dump)}`
      : `arca-src check run ${b64url(what.run)}`;
    const r = await this.ask(req);
    if (r.code === 0) return { allowed: true, reason: "" };
    if (r.code === 3) return { allowed: false, reason: r.err.replace(/^arca-src: /, "") };
    throw new Error(r.err.split("\n").at(-1) || `ssh exit code ${r.code}`);
  }

  async containers() {
    const r = await this.ask("arca-src containers");
    if (r.code !== 0) throw new Error(r.err.split("\n").at(-1) || `ssh exit code ${r.code}`);
    return parseContainers(r.out);
  }

  async defaults(container: string) {
    if (!CONTAINER_RE.test(container)) throw new Error("invalid container name");
    const r = await this.ask(`arca-src defaults ${container}`);
    if (r.code !== 0) throw new Error(r.err.split("\n").at(-1) || `ssh exit code ${r.code}`);
    return parseDefaults(r.out);
  }
}

// ── running and checking a command ──

/** Thrown when the command's output must not become a snapshot. The backup stops (not a per-file error). */
export class CommandFailed extends Error {
  readonly fatal = true;
  constructor(
    message: string,
    readonly result: CommandResult,
  ) {
    super(message);
  }
}

export interface CommandResult {
  exitCode: number | null;
  bytes: number;
  lines: number;
  durationMs: number;
  /** First 8 lines (at most 2 KiB) as text, or the first 64 bytes as hex for binary output. */
  head: string;
  binary: boolean;
  tail: string;
  /** Known preset: its closing line was found. null: not checked (custom). */
  complete: boolean | null;
  kind: string | null;
  stderr: string;
  timedOut: boolean;
  /** Why the output cannot be a snapshot, or null. */
  error: string | null;
  advice: string | null;
}

const HEAD_MAX = 2048;

/** Reads a dump process to the end: counts, keeps head and tail, enforces the time limit. */
class Watch {
  bytes = 0;
  lines = 0;
  headBuf: Uint8Array[] = [];
  headLen = 0;
  tailBuf = new Uint8Array(0);
  t0 = performance.now();
  timedOut = false;
  private timer: ReturnType<typeof setTimeout>;

  constructor(
    readonly p: Proc,
    readonly spec: DumpSpec,
    readonly o: { timeoutSec: number; minBytes: number; mysqlTool?: string },
  ) {
    this.timer = setTimeout(() => {
      this.timedOut = true;
      p.kill();
    }, o.timeoutSec * 1000);
  }

  feed(chunk: Uint8Array) {
    this.bytes += chunk.length;
    for (const b of chunk) if (b === 10) this.lines++;
    if (this.headLen < HEAD_MAX) {
      const part = chunk.subarray(0, HEAD_MAX - this.headLen);
      this.headBuf.push(part.slice());
      this.headLen += part.length;
    }
    const t = new Uint8Array(Math.min(TAIL_BYTES, this.tailBuf.length + chunk.length));
    const fromChunk = Math.min(chunk.length, t.length);
    const fromOld = t.length - fromChunk;
    t.set(this.tailBuf.subarray(this.tailBuf.length - fromOld), 0);
    t.set(chunk.subarray(chunk.length - fromChunk), fromOld);
    this.tailBuf = t;
  }

  async finish(): Promise<CommandResult> {
    const code = await this.p.exited;
    clearTimeout(this.timer);
    const stderr = (await this.p.stderr).trim();
    const head = Buffer.concat(this.headBuf);
    const binary = head.subarray(0, 512).includes(0) || !isUtf8(head.subarray(0, Math.max(0, head.length - 4)));
    const headText = binary ? [...head.subarray(0, 64)].map((b) => b.toString(16).padStart(2, "0")).join(" ") : head.toString("utf8").split("\n").slice(0, 8).join("\n");
    const tail = Buffer.from(this.tailBuf).toString("utf8");
    const complete = this.spec.preset === "custom" ? null : incompleteReason(this.spec, tail, this.o.mysqlTool) === null;
    const r: CommandResult = {
      exitCode: this.timedOut ? null : code,
      bytes: this.bytes,
      lines: this.lines,
      durationMs: Math.round(performance.now() - this.t0),
      head: headText,
      binary,
      tail: binary ? "" : tail.split("\n").slice(-8).join("\n"),
      complete,
      kind: binary ? null : dumpKind(head.toString("utf8")),
      stderr: stderr.slice(-4000),
      timedOut: this.timedOut,
      error: null,
      advice: null,
    };
    const errLine = stderr.split("\n").filter(Boolean).at(-1);
    // Each failure says what to do next: the advice for a known stderr first, else the one for the kind of failure.
    let next: string | null = null;
    if (this.timedOut) (r.error = `the command ran longer than ${fmtSeconds(this.o.timeoutSec)} and was stopped`), (next = "Raise the timeout if the database is this big.");
    else if (code !== 0) r.error = `exit code ${code}${errLine ? `: ${errLine}` : ""}`;
    else if (this.bytes === 0) (r.error = "the command printed nothing"), (next = "Check that it writes the dump to stdout, not to a file.");
    else if (this.bytes < this.o.minBytes) (r.error = `the output is smaller than ${sizeText(this.o.minBytes)} (${sizeText(this.bytes)})`), (next = "Check the database name, or lower the limit.");
    else if (complete === false) (r.error = incompleteReason(this.spec, tail, this.o.mysqlTool)), (next = "Something stopped it early, for example a full disk or a lost connection.");
    if (r.error) r.advice = adviceFor(stderr, this.spec) ?? next;
    return r;
  }
}

function isUtf8(b: Uint8Array) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

export const fmtSeconds = (s: number) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** Run the command to the end without storing anything: what the wizard's Test shows. */
export async function testCommand(runner: Runner, c: CommandConf, password?: string, signal?: AbortSignal, onBytes?: (bytes: number) => void): Promise<CommandResult> {
  signal?.throwIfAborted();
  const p = await runner.dump(c, password);
  const w = new Watch(p, c, { timeoutSec: c.timeoutSec ?? COMMAND_DEFAULTS.timeoutSec, minBytes: c.minBytes ?? COMMAND_DEFAULTS.minBytes, mysqlTool: undefined });
  const onAbort = () => p.kill();
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) p.kill();
  try {
    for await (const chunk of p.stdout as any as AsyncIterable<Uint8Array>) {
      w.feed(chunk);
      onBytes?.(w.bytes);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  return w.finish();
}

/** A ByteReader over a process's stdout that checks the result at the end of the stream. */
class CheckedReader implements ByteReader {
  private reader: { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<void> };
  private buf: Uint8Array | null = null;
  private off = 0;
  private done = false;
  result: CommandResult | null = null;

  constructor(
    private w: Watch,
    private label: string,
  ) {
    this.reader = w.p.stdout.getReader() as any;
  }

  async read(out: Uint8Array, offset: number, length: number): Promise<number> {
    while (!this.buf || this.off >= this.buf.length) {
      if (this.done) return 0;
      const { value, done } = await this.reader.read();
      if (done) {
        this.done = true;
        this.result = await this.w.finish();
        if (this.result.error) throw new CommandFailed(`${this.label}: ${this.result.error}`, this.result);
        return 0;
      }
      this.w.feed(value!);
      this.buf = value!;
      this.off = 0;
    }
    const n = Math.min(length, this.buf.length - this.off);
    out.set(this.buf.subarray(this.off, this.off + n), offset);
    this.off += n;
    return n;
  }

  cancel() {
    this.w.p.kill();
    void this.reader.cancel().catch(() => {});
  }
}

/** A source of one file: what the command prints. */
export class CommandSource implements Source {
  readonly label: string;
  readonly host?: string;
  result: CommandResult | null = null;

  constructor(
    readonly runner: Runner,
    readonly conf: CommandConf,
    readonly fileName: string,
    readonly password?: string,
    host?: string,
  ) {
    this.label = `command://${runner.where}/${commandText(conf)}`.slice(0, 300);
    this.host = host;
  }

  async list(): Promise<ListResult> {
    // Always "changed": the size is known only once the command has run.
    return { entries: [{ path: this.fileName, type: "file", mode: 0o600, uid: 0, gid: 0, mtime: Date.now(), size: 0, ino: 0 }], errors: [] };
  }

  async *read(paths: string[]): AsyncGenerator<ReadItem> {
    if (!paths.includes(this.fileName)) return;
    const p = await this.runner.dump(this.conf, this.password);
    const w = new Watch(p, this.conf, { timeoutSec: this.conf.timeoutSec ?? COMMAND_DEFAULTS.timeoutSec, minBytes: this.conf.minBytes ?? COMMAND_DEFAULTS.minBytes });
    const r = new CheckedReader(w, this.fileName);
    try {
      yield { path: this.fileName, reader: r };
      // The consumer read to the end (or threw). Make sure the result was checked.
      if (!r.result) {
        const buf = new Uint8Array(65536);
        while ((await r.read(buf, 0, buf.length)) > 0);
      }
      this.result = r.result;
    } finally {
      if (!r.result) {
        r.cancel();
        // The run ends once the dump has (a container's dump included): a server stopping exits right after.
        await Promise.race([p.exited, Bun.sleep(25_000)]).catch(() => {});
      }
    }
  }

  async close() {
    await this.runner.close?.();
  }
}

// ── hooks ──

export interface HookResult {
  stage: "before" | "after";
  command: string;
  status: "ok" | "error";
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  /** Last lines of stdout and stderr. */
  output: string;
  error: string | null;
}

/** Run a hook to the end (never throws): its exit code, time and the end of its output. */
export async function runHook(runner: Runner, stage: "before" | "after", h: HookConf, env: Record<string, string>, signal?: AbortSignal): Promise<HookResult> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  try {
    signal?.throwIfAborted();
    const p = await runner.run(h.command, env);
    let timedOut = false;
    const timer = setTimeout(() => ((timedOut = true), p.kill()), (h.timeoutSec ?? HOOK_TIMEOUT) * 1000);
    const onAbort = () => p.kill();
    signal?.addEventListener("abort", onAbort);
    let out: string;
    let code: number;
    try {
      out = await new Response(p.stdout).text();
      code = await p.exited;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) throw new Error("cancelled");
    const err = await p.stderr;
    const output = `${out}\n${err}`.trim().split("\n").slice(-20).join("\n").slice(-4000);
    const lastErr = err.trim().split("\n").filter(Boolean).at(-1) ?? out.trim().split("\n").filter(Boolean).at(-1);
    const error = timedOut ? `ran longer than ${fmtSeconds(h.timeoutSec ?? HOOK_TIMEOUT)} and was stopped` : code !== 0 ? `exit code ${code}${lastErr ? `: ${lastErr}` : ""}` : null;
    return { stage, command: h.command, status: error ? "error" : "ok", startedAt, durationMs: Math.round(performance.now() - t0), exitCode: timedOut ? null : code, timedOut, output, error };
  } catch (e: any) {
    return { stage, command: h.command, status: "error", startedAt, durationMs: Math.round(performance.now() - t0), exitCode: null, timedOut: false, output: "", error: e?.message ?? String(e) };
  }
}

/** One step of a backup run: a hook, or the backup itself. */
export type Stage = (HookResult & { retry?: boolean }) | { stage: "backup"; status: "ok" | "warning" | "error" | "interrupted"; startedAt: string; durationMs: number; error?: string; summary?: string };

export function checkHooks(h: Hooks) {
  for (const [k, v] of Object.entries(h)) {
    if (!v) continue;
    if (k !== "before" && k !== "after") throw new Error(`Unknown hook: ${k}`);
    if (typeof v.command !== "string" || !v.command.trim()) throw new Error(`hooks.${k}.command is required`);
    if (/[\r\n\0]/.test(v.command)) throw new Error(`hooks.${k}.command must be one line`);
    if (v.timeoutSec !== undefined && (!Number.isInteger(v.timeoutSec) || v.timeoutSec <= 0)) throw new Error(`hooks.${k}.timeoutSec must be a positive whole number`);
    if (k === "before" && v.onFail && v.onFail !== "stop" && v.onFail !== "continue") throw new Error("hooks.before.onFail is stop or continue");
    if (k === "after" && v.when && v.when !== "always" && v.when !== "success") throw new Error("hooks.after.when is always or success");
  }
}
