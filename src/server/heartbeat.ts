/**
 * Heartbeat: a GET to an address (Healthchecks.io, an Uptime Kuma push monitor) every few minutes while the
 * scheduler works. A dead server cannot send an alert; whoever waits for these calls can. The address holds a
 * secret, so it lives in its own file and is never logged or returned. A failed call changes nothing else.
 */
import { readFile } from "node:fs/promises";
import type { Config } from "./config";
import type { Problems } from "./notify";

export const DEFAULT_HEARTBEAT_MINUTES = 5;
const STATE = "heartbeat:state";

export interface BeatResult {
  at: string;
  ok: boolean;
  /** HTTP status, if there was an answer. */
  status?: number;
  error?: string;
  ms: number;
}

interface State {
  last?: BeatResult;
  lastOk?: string;
  /** Not called because sources are failing: since when. */
  heldSince?: string;
}

interface Host {
  readonly cfg: Config;
  db: { getValue<T>(k: string): T | null; setValue(k: string, v: unknown): void; deleteValue(k: string): void };
  log(m: string): void;
  problems(): Problems;
}

export class Heartbeat {
  timeoutMs = 10_000;
  private inFlight: Promise<unknown> | null = null;
  private abort = new AbortController();
  /** Goes up when the address changes: an answer from the old one is not written down. */
  private generation = 0;

  constructor(private host: Host) {}

  private get state(): State {
    return this.host.db.getValue<State>(STATE) ?? {};
  }

  /** After every tick of the scheduler: call the address if it is time. After a failure it is tried every minute. */
  async beat(now = new Date()): Promise<void> {
    const conf = this.host.cfg.heartbeat;
    if (!conf || this.inFlight) return;
    try {
      const st = this.state;
      if (conf.onlyWhenHealthy && this.host.problems().sources.length) {
        if (!st.heldSince) {
          this.host.db.setValue(STATE, { ...st, heldSince: now.toISOString() });
          this.host.log("heartbeat: held back, a source is failing");
        }
        return;
      }
      const since = now.getTime() - Date.parse(st.last?.at ?? "");
      // Half a minute of slack: ticks are not exactly a minute apart. A negative age: the clock went back.
      if (!st.heldSince && st.last?.ok && since >= 0 && since < (conf.everyMinutes ?? DEFAULT_HEARTBEAT_MINUTES) * 60_000 - 30_000) return;
      const p = this.call(conf.urlFile, now);
      this.inFlight = p;
      await p;
    } catch (e: any) {
      this.host.log(`heartbeat: ${e?.message ?? e}`);
    } finally {
      this.inFlight = null;
    }
  }

  private async call(file: string, now: Date): Promise<BeatResult> {
    const g = this.generation;
    const was = this.state.last;
    const r = await this.get(await readUrl(file), now);
    if (g !== this.generation || this.abort.signal.aborted) return r;
    this.host.db.setValue(STATE, { last: r, lastOk: r.ok ? r.at : this.state.lastOk } satisfies State);
    // Once when it breaks and once when it works again, not every minute.
    if (!r.ok && (was?.ok ?? true)) this.host.log(`heartbeat failed: ${r.error}`);
    if (r.ok && was && !was.ok) this.host.log("heartbeat works again");
    return r;
  }

  /** One call now. The saved address also updates what Settings shows. */
  test(url?: string): Promise<BeatResult> {
    return url ? this.get(url, new Date()) : this.call(this.host.cfg.heartbeat!.urlFile, new Date());
  }

  private async get(url: string | null, now: Date): Promise<BeatResult> {
    const t0 = performance.now();
    const done = (r: Pick<BeatResult, "ok" | "status" | "error">): BeatResult => ({ at: now.toISOString(), ms: Math.round(performance.now() - t0), ...r });
    if (!url) return done({ ok: false, error: "Cannot read the file with the address" });
    try {
      // No redirects: the secret in the address would go to a host nobody configured.
      const res = await fetch(url, { headers: { "User-Agent": "Arca" }, redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs), this.abort.signal]) });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return done({ ok: true, status: res.status });
      const redirect = res.status >= 300 && res.status < 400;
      return done({ ok: false, status: res.status, error: `HTTP ${res.status}${redirect ? " (a redirect; use the address it leads to)" : ""}` });
    } catch (e: any) {
      return done({ ok: false, error: e?.name === "TimeoutError" ? `No answer in ${this.timeoutMs / 1000} s` : hideUrl(String(e?.message ?? e), url) });
    }
  }

  /** For Settings: everything but the address itself. */
  async view() {
    const conf = this.host.cfg.heartbeat;
    if (!conf) return null;
    const url = await readUrl(conf.urlFile);
    const st = this.state;
    return {
      address: url ? maskUrl(url) : null,
      everyMinutes: conf.everyMinutes ?? DEFAULT_HEARTBEAT_MINUTES,
      onlyWhenHealthy: !!conf.onlyWhenHealthy,
      last: st.last ?? null,
      lastOk: st.lastOk ?? null,
      heldSince: conf.onlyWhenHealthy ? (st.heldSince ?? null) : null,
    };
  }

  forget() {
    this.generation++;
    this.host.db.deleteValue(STATE);
  }

  async stop() {
    this.abort.abort();
    await this.inFlight?.catch(() => {});
  }
}

async function readUrl(file: string): Promise<string | null> {
  const url = (await readFile(file, "utf8").catch(() => "")).trim();
  return /^https?:\/\/\S+$/.test(url) && URL.canParse(url) ? url : null;
}

/** "https://hc-ping.com/•••": the path, the query and a password in the address may all be secret. */
export function maskUrl(url: string): string {
  const u = new URL(url);
  return `${u.origin}/•••`;
}

function hideUrl(text: string, url: string): string {
  const u = new URL(url);
  let out = text;
  for (const s of [url, u.href, u.pathname + u.search, u.search, u.pathname, u.username, u.password]) if (s.length > 1) out = out.split(s).join("•••");
  return out;
}
