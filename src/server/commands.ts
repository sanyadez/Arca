/**
 * The web UI's helpers for command sources and hooks: test a command before saving, list containers and their
 * database / user variables, ask arca-src or a client whether a command is allowed, build the authorized_keys
 * line for an SSH host, and serve arca-src itself (GET /arca-src.sh, no token: it holds no secret).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as arcaSrcM from "../../scripts/arca-src.sh" with { type: "text" };
import type { Service } from "./service";
import { HttpError } from "./service";
import type { SourceConf } from "./config";
import { type CommandPlace, type SshExtra, commandPlace, hookPlace, runnerFor } from "../sources";
import { sshKey } from "./admin";
import { type CommandConf, type DumpSpec, type Runner, SshRunner, checkDumpSpec, commandText, dumpTarget, shWord, testCommand } from "../sources/command";

const arcaSrcText: string = (arcaSrcM as any).default ?? arcaSrcM;
export const arcaSrc = { text: arcaSrcText, sha256: createHash("sha256").update(arcaSrcText).digest("hex"), version: /^VERSION=(\d+)/m.exec(arcaSrcText)?.[1] ?? "" };

/** One line for the host: download from this server, check the hash, install (no `curl | sudo`: a cut-off download would install half a script). */
export function installCommand(origin: string) {
  return `f=$(mktemp) && curl -fsSL ${origin}/arca-src.sh -o "$f" && echo "${arcaSrc.sha256}  $f" | sha256sum -c && sudo install -m 755 "$f" /usr/local/bin/arca-src`;
}

/** The place of a draft: `path` of the source, plus SSH options like the source form sends them. */
function draftPlace(b: any): { place: CommandPlace; ssh: SshExtra } {
  if (typeof b.path !== "string" || !b.path.trim()) throw new HttpError(400, "path is required");
  let place: CommandPlace;
  try {
    place = b.hooks ? hookPlace(b.path.trim()) : commandPlace(b.path.trim());
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  const ssh: SshExtra = place.kind === "ssh" ? { forced: true, identity: b.ssh?.identity, sshOptions: b.ssh?.sshOptions ?? ["StrictHostKeyChecking=accept-new"] } : {};
  return { place, ssh };
}

/** The key file the server uses unless the draft names one (the UI does not see key paths). */
async function withIdentity(svc: Service, ssh: SshExtra, source?: string): Promise<SshExtra> {
  if (!("forced" in ssh)) return ssh;
  const old = source ? svc.cfg.sources[source]?.ssh?.identity : undefined;
  return { ...ssh, identity: ssh.identity ?? old ?? (await sshKey(svc)).identity };
}

/** The wizard's runner: on an SSH host always over a new connection, so a just-replaced line counts. */
async function wizardRunner(svc: Service, place: CommandPlace, ssh: SshExtra, source?: string): Promise<Runner> {
  const r = runnerFor(place, await withIdentity(svc, ssh, source));
  if (r instanceof SshRunner) await r.fresh();
  return r;
}

function commandFromBody(c: any): CommandConf {
  if (!c || typeof c !== "object") throw new HttpError(400, "command is required");
  const out: CommandConf = { preset: c.preset };
  for (const k of ["container", "db", "user", "file", "command"] as const) if (typeof c[k] === "string" && c[k].trim()) out[k] = c[k].trim();
  for (const k of ["timeoutSec", "minBytes"] as const) if (c[k] !== undefined && c[k] !== null && c[k] !== "") out[k] = Number(c[k]);
  try {
    checkDumpSpec(out);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  return out;
}

async function savedPassword(svc: Service, source: unknown) {
  const f = typeof source === "string" ? svc.cfg.sources[source]?.command?.passwordFile : undefined;
  return f ? (await readFile(f, "utf8")).split("\n")[0] : undefined;
}

/** Where a command would run, and for an SSH host whether its arca-src knows commands. */
export async function connect(svc: Service, b: any, origin: string) {
  const { place, ssh } = draftPlace(b);
  if (place.kind === "local") return { ok: true, where: "this server" };
  if (place.kind === "client") {
    if (!svc.clients.names().includes(place.client)) return { ok: false, error: `Unknown client: ${place.client}` };
    const c = svc.clients.state(place.client);
    return { ok: c.online, where: place.client, ...(c.online ? {} : { error: `${place.client} is offline` }) };
  }
  const r = (await wizardRunner(svc, place, ssh, b.source)) as SshRunner;
  const v = await r.version();
  if (v.state === "error") return { ok: false, error: v.error };
  if (v.state === "old") return { ok: true, where: place.host, arcaSrc: { state: "old", install: installCommand(origin) } };
  return { ok: true, where: place.host, arcaSrc: { ...v, install: installCommand(origin), current: arcaSrc.version } };
}

/**
 * arca-src on the host of an SSH source with the forced command: its version, and the one this server ships (an older
 * one still works within ARCA_SRC_MIN, but the page asks to update it). `state: "none"` for other sources.
 */
export async function sourceArcaSrc(svc: Service, name: string, origin: string, sshCommand?: string[]) {
  const s = svc.cfg.sources[name];
  if (!s) throw new HttpError(404, `No source named ${name}`);
  const place = hookPlace(s.path);
  if (place.kind !== "ssh" || !s.ssh?.forced) return { state: "none" as const };
  // the source's own SSH settings, exactly as its backups connect
  const v = await (runnerFor(place, { ...s.ssh, sshCommand }) as SshRunner).version();
  const outdated = v.state === "old" || (v.state === "ok" && Number(v.version) < Number(arcaSrc.version));
  return { ...v, host: place.host, current: arcaSrc.version, outdated, install: installCommand(origin) };
}

/**
 * The test as a stream of JSON lines for the wizard: `{"progress":{"bytes":…,"seconds":…}}` about twice a second,
 * then `{"done":<what test returns>}` or `{"error":"…"}`. Closing the stream (Cancel) stops the command, on a
 * client too: its next progress report is told to stop.
 */
export function testStream(svc: Service, b: any, signal: AbortSignal): Response {
  const ctl = new AbortController();
  signal.addEventListener("abort", () => ctl.abort(), { once: true });
  const t0 = Date.now();
  let bytes = 0;
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(out) {
      const send = (x: unknown) => {
        try {
          out.enqueue(enc.encode(JSON.stringify(x) + "\n"));
        } catch {
          // closed: Cancel
        }
      };
      const tick = () => send({ progress: { bytes, seconds: Math.round((Date.now() - t0) / 100) / 10 } });
      tick();
      timer = setInterval(tick, 500);
      test(svc, b, ctl.signal, (n) => (bytes = n))
        .then((r) => send({ done: r }), (e: any) => send(e?.name === "AbortError" ? { cancelled: true } : { error: e?.message ?? String(e), status: e instanceof HttpError ? e.status : 500 }))
        .finally(() => {
          clearInterval(timer);
          try {
            out.close();
          } catch {
            // already closed
          }
        });
    },
    cancel() {
      clearInterval(timer);
      ctl.abort();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}

/** Run the command of a draft once: the output is counted and checked, nothing is stored. */
export async function test(svc: Service, b: any, signal: AbortSignal, onBytes?: (bytes: number) => void) {
  const { place, ssh } = draftPlace(b);
  const c = commandFromBody(b.command);
  if (place.kind === "client") {
    if (typeof b.password === "string" && b.password) throw new HttpError(400, "A client keeps the database password itself: name a password file in dumpPasswords in its client.json");
    const a = await svc.clients.ask(place.client, { kind: "test", command: c }, "test the command", (c.timeoutSec ?? 3600) * 1000 + 30_000, {
      signal,
      onProgress: (p) => onBytes?.(p.bytes),
    });
    return { ok: true, command: commandText(c, { password: !!a.password }), result: a.result, password: !!a.password };
  }
  const password = typeof b.password === "string" && b.password ? b.password : await savedPassword(svc, b.source);
  const runner = await wizardRunner(svc, place, ssh, b.source);
  try {
    const result = await testCommand(runner, c, password, signal, onBytes);
    return { ok: true, command: commandText(c, { password: !!password }), result };
  } finally {
    await runner.close?.().catch(() => {});
  }
}

/** Running Docker containers (names and images) where the command would run. */
export async function containers(svc: Service, b: any) {
  const { place, ssh } = draftPlace(b);
  try {
    if (place.kind === "client") return { ok: true, containers: (await svc.clients.ask(place.client, { kind: "containers" }, "list containers")).containers };
    return { ok: true, containers: await (await wizardRunner(svc, place, ssh, b.source)).containers() };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** The database and user variables of one container (never anything else of its environment). */
export async function defaults(svc: Service, b: any) {
  const { place, ssh } = draftPlace(b);
  const container = String(b.container ?? "");
  try {
    if (place.kind === "client") {
      const a = await svc.clients.ask(place.client, { kind: "defaults", container }, "read the container's variables");
      return { ok: true, db: a.db, user: a.user };
    }
    return { ok: true, ...(await runnerFor(place, await withIdentity(svc, ssh, b.source)).defaults(container)) };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Whether a dump pattern and exact commands are allowed where they would run; runs nothing. */
export async function check(svc: Service, b: any) {
  const { place, ssh } = draftPlace(b);
  const runs: string[] = Array.isArray(b.run) ? b.run.map(String).filter((x: string) => x.trim()) : [];
  const dump: DumpSpec | undefined = b.dump ? commandFromBody(b.dump) : undefined;
  const items: ({ run: string } | { dump: DumpSpec })[] = [...(dump ? [{ dump }] : []), ...runs.map((run) => ({ run }))];
  const label = (i: (typeof items)[number]) => ("run" in i ? i.run : i.dump.preset === "custom" ? i.dump.command! : dumpTarget(i.dump));
  if (place.kind === "local") return { ok: true, results: items.map((i) => ({ what: label(i), allowed: true, reason: "" })) };
  try {
    const results = [];
    if (place.kind === "client") {
      for (const i of items) {
        const a = await svc.clients.ask(place.client, { kind: "check", ...i }, "check the command");
        results.push({ what: label(i), allowed: !!a.allowed, reason: a.reason ?? "", ...("dump" in i && typeof a.password === "boolean" ? { password: a.password } : {}) });
      }
    } else {
      const r = (await wizardRunner(svc, place, ssh, b.source)) as SshRunner;
      for (const i of items) {
        const what = "dump" in i && i.dump.preset === "custom" ? { run: i.dump.command! } : i;
        results.push({ what: label(i), ...(await r.check(what)) });
      }
    }
    return { ok: true, results };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

// ── authorized_keys ──

type Allow = { kind: "dir" | "dump" | "run"; value: string; source: string; docker: boolean };

/** What a source needs from arca-src on its host. */
function allowsOf(name: string, s: Pick<SourceConf, "path" | "command" | "hooks">): Allow[] {
  const out: Allow[] = [];
  const dockerRun = (cmd: string) => /\bdocker\b/.test(cmd);
  if (s.command) {
    if (s.command.preset === "custom") out.push({ kind: "run", value: s.command.command!, source: name, docker: dockerRun(s.command.command!) });
    else out.push({ kind: "dump", value: s.command.preset === "sqlite" ? `sqlite:${s.command.file}` : dumpTarget(s.command), source: name, docker: s.command.preset !== "sqlite" && s.command.container !== "@host" });
  } else {
    const p = new URL(s.path).pathname;
    out.push({ kind: "dir", value: decodeURIComponent(p), source: name, docker: false });
  }
  for (const h of [s.hooks?.before, s.hooks?.after]) if (h) out.push({ kind: "run", value: h.command, source: name, docker: dockerRun(h.command) });
  return out;
}

const hostKey = (p: CommandPlace) => (p.kind === "ssh" ? `${p.user ?? ""}@${p.host}:${p.port ?? 22}` : "");

/**
 * The authorized_keys line for the host of a draft, from all forced SSH sources of the same user@host plus the
 * draft (which replaces the source it edits). sshd uses the first line of a key, so the line is replaced, not added.
 */
export async function authorizedLine(svc: Service, b: any) {
  const { place } = draftPlace({ ...b, hooks: true });
  if (place.kind !== "ssh") throw new HttpError(400, "Only for an SSH host");
  const key = hostKey(place);
  const self = typeof b.source === "string" ? b.source : "";
  const allows: (Allow & { isNew?: boolean })[] = [];
  for (const [name, s] of Object.entries(svc.cfg.sources)) {
    if (name === self || !s.path.startsWith("ssh://") || !s.ssh?.forced) continue;
    let p: CommandPlace;
    try {
      p = hookPlace(s.path);
    } catch {
      continue;
    }
    if (hostKey(p) === key) allows.push(...allowsOf(name, s));
  }
  // "new": not allowed yet by the line as the saved sources make it (the source being edited counts as saved).
  const saved = self && svc.cfg.sources[self] ? allowsOf(self, svc.cfg.sources[self]!) : [];
  const old = new Set([...allows, ...saved].map((a) => `${a.kind}\0${a.value}`));
  const draft: Pick<SourceConf, "path" | "command" | "hooks"> = { path: b.path.trim() };
  if (b.command) draft.command = commandFromBody(b.command);
  if (b.hooks && typeof b.hooks === "object") {
    draft.hooks = {};
    for (const k of ["before", "after"] as const) if (b.hooks[k]?.command?.trim()) draft.hooks[k] = { command: b.hooks[k].command.trim() };
  }
  const othersDocker = allows.some((a) => a.docker);
  for (const a of allowsOf(self || "new", draft)) allows.push({ ...a, isNew: !old.has(`${a.kind}\0${a.value}`) });
  // One entry per pattern: two sources may back up the same folder or share a hook.
  const seen = new Set<string>();
  const uniq = allows.filter((a) => (seen.has(`${a.kind}\0${a.value}`) ? false : seen.add(`${a.kind}\0${a.value}`)));
  const args = [
    ...uniq.filter((a) => a.kind === "dump").map((a) => `--dump ${shWord(a.value)}`),
    ...uniq.filter((a) => a.kind === "run").map((a) => `--run ${shWord(a.value)}`),
    ...uniq.filter((a) => a.kind === "dir").map((a) => shWord(a.value)),
  ];
  const k = await sshKey(svc);
  // sshd unescapes only \" inside an option.
  const command = `/usr/local/bin/arca-src ${args.join(" ")}`.replace(/"/g, '\\"');
  const line = `restrict,from="${k.serverAddresses.join(",")}",command="${command}" ${k.publicKey}`;
  const draftDocker = uniq.some((a) => a.isNew && a.docker);
  return {
    line,
    allows: uniq.map((a) => ({ kind: a.kind, value: a.value, source: a.source, new: !!a.isNew })),
    changed: uniq.some((a) => a.isNew),
    docker: { needed: draftDocker || uniq.some((a) => a.docker), first: draftDocker && !othersDocker },
  };
}

/**
 * The allow lists for client.json on a client: every dump and command of its sources plus the draft (which replaces
 * the source it edits). client.json takes each key once, so the snippet carries the whole lists, not just the draft.
 */
export function clientAllow(svc: Service, b: any) {
  const { place } = draftPlace({ ...b, hooks: true });
  if (place.kind !== "client") throw new HttpError(400, "Only for a client");
  const self = typeof b.source === "string" ? b.source : "";
  const allows: (Allow & { isNew?: boolean })[] = [];
  for (const [name, s] of Object.entries(svc.cfg.sources)) {
    if (name === self || !s.path.startsWith("client://")) continue;
    try {
      const p = hookPlace(s.path);
      if (p.kind === "client" && p.client === place.client) allows.push(...allowsOf(name, s));
    } catch {
      // not a client source we can read
    }
  }
  const saved = self && svc.cfg.sources[self] ? allowsOf(self, svc.cfg.sources[self]!) : [];
  const old = new Set([...allows, ...saved].map((a) => `${a.kind}\0${a.value}`));
  const draft: Pick<SourceConf, "path" | "command" | "hooks"> = { path: b.path.trim() };
  if (b.command) draft.command = commandFromBody(b.command);
  if (b.hooks && typeof b.hooks === "object") {
    draft.hooks = {};
    for (const k of ["before", "after"] as const) if (b.hooks[k]?.command?.trim()) draft.hooks[k] = { command: b.hooks[k].command.trim() };
  }
  for (const a of allowsOf(self || "new", draft)) allows.push({ ...a, isNew: !old.has(`${a.kind}\0${a.value}`) });
  const uniq = (kind: Allow["kind"]) => [...new Set(allows.filter((a) => a.kind === kind).map((a) => a.value))];
  const allowDumps = uniq("dump");
  const allowCommands = uniq("run");
  const parts = [allowDumps.length ? `"allowDumps": ${JSON.stringify(allowDumps)}` : "", allowCommands.length ? `"allowCommands": ${JSON.stringify(allowCommands)}` : ""].filter(Boolean);
  return {
    client: place.client,
    allowDumps,
    allowCommands,
    snippet: parts.join(",\n"),
    allows: allows.filter((a) => a.kind !== "dir").map((a) => ({ kind: a.kind, value: a.value, source: a.source, new: !!a.isNew })),
  };
}
