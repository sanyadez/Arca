/**
 * Notifications: tell people when runs fail, a check fails, a client goes quiet or the storage fills up, and once
 * when it works again.
 *
 * A channel (config `notifications`) is a webhook (POST, Arca JSON or plain text, optionally signed) or a Telegram
 * chat, with the events it wants. Alerts are not repeated while a problem lasts: a failing source alerts once,
 * then at most once per 6 hours ("still failing"), and again only after it has recovered and failed anew. The "works
 * again" message goes once to the channels that take the failure's event. Delivery never blocks a run: messages
 * are retried with backoff in the background, and every channel keeps its recent deliveries.
 */
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import type { Config } from "./config";
import type { Run } from "./db";
import { Cron } from "./cron";

export const EVENTS = ["run-failed", "check-failed", "restore-test-failed", "client-offline", "repo-full", "weekly-summary"] as const;
export type NotifyEvent = (typeof EVENTS)[number];
/** What a new channel gets unless told otherwise: everything except the weekly summary. */
export const DEFAULT_EVENTS: NotifyEvent[] = ["run-failed", "check-failed", "restore-test-failed", "client-offline", "repo-full"];
export const CHANNEL_TYPES = ["webhook", "telegram"] as const;
export const DEFAULT_WEEKLY = "0 9 * * 1";
export const DEFAULT_FULL_PERCENT = 85;
export const DEFAULT_OFFLINE_HOURS = 24;
/** A problem that lasts is repeated this often. */
export const REPEAT_MS = 6 * 3_600_000;

export interface NotificationConf {
  /** Free text, unique; shown in the UI and in messages. */
  name: string;
  type: (typeof CHANNEL_TYPES)[number];
  /** Default true. */
  enabled?: boolean;
  /** When it was paused (for the UI). */
  pausedSince?: string;
  created?: string;
  events: NotifyEvent[];
  /** webhook: where to POST. */
  url?: string;
  /** webhook: "json" (default, the Arca message) or "text" (title in a Title header, text as the body: ntfy). */
  format?: "json" | "text";
  /** webhook: file with the HMAC-SHA256 key; the signature goes in X-Arca-Signature: sha256=<hex of the body>. */
  secretFile?: string;
  /** webhook: file with extra request headers, one `Name: value` per line (an auth token for the receiver). */
  headersFile?: string;
  /** telegram: file with the bot token. */
  botTokenFile?: string;
  /** telegram: chat id (a number, or @channel), and the chat's title as Detect found it. */
  chatId?: string;
  chatTitle?: string;
  /** telegram: the bot's @username, looked up when the token is saved. */
  botName?: string;
  /** client-offline: how long a client may be unseen. */
  clientOfflineHours?: number;
  /** repo-full: alert when the storage's disk is at least this full. */
  repoFullPercent?: number;
  /** weekly-summary: when (cron, server time). */
  weeklyAt?: string;
}

/** A channel as the Test button sends it: secrets may come inline, before anything is saved. */
export type ChannelDraft = NotificationConf & { secret?: string; botToken?: string; headers?: string };

const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]*:[ \t]*(\S.*)$/;

/** Extra headers as written by the user: `Name: value` per line, blank lines ignored. Throws on a bad line. */
export function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const m = HEADER_LINE.exec(line);
    // The line itself is not quoted: it may hold a token.
    if (!m || /[^\x20-\x7e\t]/.test(m[2]!)) throw new Error(`Headers, line ${i + 1}: write it as Name: value (ASCII)`);
    out[m[1]!] = m[2]!.trim();
  }
  return out;
}

export interface Message {
  event: NotifyEvent | "recovered" | "test";
  severity: "error" | "warning" | "ok" | "info";
  title: string;
  text: string;
  /** What it is about. */
  subject?: { kind: "source" | "repo" | "client" | "server"; name: string };
  runId?: number;
  time: string;
  server: string;
}

export interface Delivery {
  at: string;
  channel: string;
  event: Message["event"];
  title: string;
  subject?: Message["subject"];
  ok: boolean;
  attempts: number;
  ms: number;
  /** "POST /webhook/…" (path only: no host, no token). */
  request?: string;
  status?: number;
  /** Start of the answer when it was not a success. */
  response?: string;
  error?: string;
  /** Telegram: where the message went, e.g. "message 18422 in Homelab ops (group, 4 members)". */
  info?: string;
}

/** What the notifier needs from the service (kept narrow for tests). */
export interface NotifyHost {
  cfg: Config;
  db: { getValue<T>(k: string): T | null; setValue(k: string, v: unknown): void; deleteValue(k: string): void };
  log(msg: string): void;
  problems(): Problems;
  weekSummary(): { title: string; text: string };
}

export interface Problems {
  sources: { source: string; repo: string; since: string | null; failures: number; error: string; runId: number }[];
  repos: { repo: string; kind: "check" | "prune" | "copy"; since: string | null; error: string; runId: number }[];
  clients: { client: string; lastSeen: string }[];
  storage: { repo: string; used: number; total: number; percent: number }[];
}

interface AlertState {
  since: string;
  lastSent: number;
}

const STATE_KEY = "notify:state";
const logKey = (ch: string) => `notify:log:${ch}`;
const KEEP_MS = 30 * 86_400_000;
const KEEP_MAX = 200;

const fmtTime = (iso: string | null | undefined) => (iso ? iso.replace("T", " ").slice(0, 16) + " UTC" : "unknown");

class SendError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly response?: string,
  ) {
    super(message);
  }
}

export class Notifier {
  /** Pauses before the 2nd, 3rd… attempt. */
  retryDelays = [5_000, 30_000, 120_000];
  timeoutMs = 10_000;
  /** ARCA_TELEGRAM_API points at a self-hosted Bot API server (or a test double). */
  telegramApi = process.env.ARCA_TELEGRAM_API?.replace(/\/+$/, "") || "https://api.telegram.org";
  private pending = new Set<Promise<unknown>>();
  private crons = new Map<string, Cron>();

  constructor(private host: NotifyHost) {}

  private channels(event: NotifyEvent): NotificationConf[] {
    return (this.host.cfg.notifications ?? []).filter((c) => c.enabled !== false && c.events.includes(event));
  }

  private get state(): Record<string, AlertState> {
    return this.host.db.getValue<Record<string, AlertState>>(STATE_KEY) ?? {};
  }
  private setState(s: Record<string, AlertState>) {
    this.host.db.setValue(STATE_KEY, s);
  }

  private msg(event: Message["event"], severity: Message["severity"], title: string, text: string, extra: Partial<Message> = {}): Message {
    return { event, severity, title, text, time: new Date().toISOString(), server: (this.host.cfg.name || hostname()), ...extra };
  }

  // ── events ──

  /** Called after every run; works out whether something started or stopped failing. */
  runFinished(run: Run) {
    if (run.kind === "forget" || run.kind === "upload" || run.kind === "download") return; // uploads show on their inbox page
    if (run.status !== "ok" && run.status !== "warning" && run.status !== "error") return; // interrupted: says nothing
    const event: NotifyEvent = run.kind === "check" ? "check-failed" : run.kind === "restore-test" ? "restore-test-failed" : "run-failed";
    const isSource = run.kind === "backup" && !!run.source;
    const subject = { kind: isSource ? ("source" as const) : ("repo" as const), name: isSource ? run.source! : run.repo };
    const what = isSource
      ? `Backup of ${run.source}`
      : run.kind === "restore"
        ? `Restore from ${run.repo}`
        : run.kind === "restore-test"
          ? `Restore test of ${run.repo}`
          : run.kind === "copy"
            ? `Copy of repository ${run.repo}`
          : `${run.kind === "check" ? "Check" : run.kind === "repair" ? "Index repair" : "Prune"} of repository ${run.repo}`;
    if (run.kind === "restore") {
      // A restore is a one-off: no state, no "works again".
      if (run.status === "error") this.emit(event, this.msg(event, "error", `${what} failed`, String(run.summary ?? ""), { subject, runId: run.id }));
      return;
    }
    const d = (run.details ?? {}) as { afterFailed?: boolean; hasBefore?: boolean; stages?: { stage: string; error?: string | null; output?: string; startedAt?: string }[] };
    if (isSource && run.status === "warning" && d.afterFailed) {
      // The snapshot is there, but the service may be down: as urgent as a failed run.
      const after = d.stages?.filter((x) => x.stage === "after").at(-1);
      const title = `After command failed: ${run.source}${d.hasBefore ? " may still be stopped" : ""}`;
      const since = d.hasBefore ? d.stages?.find((x) => x.stage === "before")?.startedAt : undefined;
      const body = [after?.error, after?.output && after.output !== after.error ? after.output : "", since ? `Stopped since ${fmtTime(since)}.` : ""].filter(Boolean).join("\n");
      this.emit("run-failed", this.msg("run-failed", "error", title, body || String(run.summary ?? ""), { subject, runId: run.id }));
    }
    const key = isSource ? `backup:${run.source}` : `${run.kind}:${run.repo}`;
    const state = this.state;
    const prev = state[key];
    if (run.status === "error") {
      if (prev && Date.now() - prev.lastSent < REPEAT_MS) return;
      state[key] = { since: prev?.since ?? run.started, lastSent: Date.now() };
      this.setState(state);
      const rt = run.kind === "restore-test" ? ((run.details ?? {}) as any).restoreTest : null;
      // A restore test that stopped (storage, folder) without finding damage is not lost data: say so.
      if (rt && !rt.errors) {
        const why = rt.incomplete?.error ?? String(run.summary ?? "");
        const checked = (rt.verified ?? 0) + (rt.mismatched ?? 0);
        const body = rt.stage === "start"
          ? `${run.summary}. The backups are not affected. Fix it, then test again.`
          : `${why}. ${checked} file${checked === 1 ? " was" : "s were"} checked, all match. No damage found, prune is not paused. Fix the storage or the folder, then test again.`;
        this.emit(event, this.msg(event, "warning", rt.stage === "start" ? `${what} did not start` : `${what} did not finish`, body, { subject, runId: run.id }));
        return;
      }
      const text = rt
        ? `${rt.mismatched ? `${rt.mismatched} of ${rt.picked} sampled files did not match` : String(run.summary ?? "")}. Prune is paused until a clean Read all check. Open the run for the steps.`
        : String(run.summary ?? "");
      this.emit(
        event,
        this.msg(event, "error", prev ? `${what} is still failing` : `${what} failed`, prev ? `Failing since ${fmtTime(prev.since)}. Last error: ${run.summary}` : text, {
          subject,
          runId: run.id,
        }),
      );
    } else if (prev) {
      delete state[key];
      this.setState(state);
      this.emit(event, this.msg("recovered", "ok", `${what} works again`, `It had been failing since ${fmtTime(prev.since)}. ${run.summary ?? ""}`.trim(), { subject, runId: run.id }));
    }
  }

  /** Once a minute: daily reminders, offline clients, full storage, weekly summaries. */
  sweep(now = new Date()) {
    const p = this.host.problems();
    const state = this.state;
    let changed = false;
    // Reminders for sources that keep failing even if nothing runs them any more.
    for (const s of p.sources) {
      const st = state[`backup:${s.source}`];
      if (st && now.getTime() - st.lastSent >= REPEAT_MS) {
        st.lastSent = now.getTime();
        changed = true;
        this.emit(
          "run-failed",
          this.msg("run-failed", "error", `Backup of ${s.source} is still failing`, `Failing since ${fmtTime(st.since)} (${s.failures} failed runs). Last error: ${s.error}`, {
            subject: { kind: "source", name: s.source },
            runId: s.runId,
          }),
        );
      }
    }
    // Thresholds differ per channel, so these states are per channel.
    for (const ch of this.host.cfg.notifications ?? []) {
      if (ch.enabled === false) continue;
      if (ch.events.includes("client-offline")) {
        const limit = (ch.clientOfflineHours ?? DEFAULT_OFFLINE_HOURS) * 3_600_000;
        const off = new Map(p.clients.filter((c) => now.getTime() - Date.parse(c.lastSeen) >= limit).map((c) => [c.client, c]));
        for (const [client, c] of off) {
          const k = `${ch.name}|client:${client}`;
          if (state[k]) continue;
          state[k] = { since: c.lastSeen, lastSent: now.getTime() };
          changed = true;
          this.deliverTo(ch, this.msg("client-offline", "warning", `Client ${client} is offline`, `Last seen ${fmtTime(c.lastSeen)}. Its backups cannot run until it is back.`, { subject: { kind: "client", name: client } }));
        }
        const prefix = `${ch.name}|client:`;
        for (const k of Object.keys(state)) {
          if (!k.startsWith(prefix) || off.has(k.slice(prefix.length))) continue;
          const client = k.slice(prefix.length);
          const since = state[k]!.since;
          delete state[k];
          changed = true;
          this.deliverTo(ch, this.msg("recovered", "ok", `Client ${client} is back online`, `It had been away since ${fmtTime(since)}.`, { subject: { kind: "client", name: client } }));
        }
      }
      if (ch.events.includes("repo-full")) {
        const limit = ch.repoFullPercent ?? DEFAULT_FULL_PERCENT;
        for (const s of p.storage) {
          const k = `${ch.name}|full:${s.repo}`;
          if (s.percent >= limit && !state[k]) {
            state[k] = { since: now.toISOString(), lastSent: now.getTime() };
            changed = true;
            const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
            this.deliverTo(ch, this.msg("repo-full", "warning", `Storage of ${s.repo} is ${s.percent}% full`, `${gb(s.used)} of ${gb(s.total)} used. Prune, tighten retention or add space.`, { subject: { kind: "repo", name: s.repo } }));
          } else if (state[k] && s.percent < limit - 5) {
            delete state[k];
            changed = true;
          }
        }
      }
      if (ch.events.includes("weekly-summary") && this.cron(ch.weeklyAt ?? DEFAULT_WEEKLY).matches(now)) {
        const k = `${ch.name}|weekly`;
        const minute = Math.floor(now.getTime() / 60_000);
        // Not twice either when the clock was set back by less than a day.
        const ahead = (state[k]?.lastSent ?? -Infinity) - minute;
        if (ahead < 0 || ahead >= 24 * 60) {
          state[k] = { since: now.toISOString(), lastSent: minute };
          changed = true;
          const w = this.host.weekSummary();
          this.deliverTo(ch, this.msg("weekly-summary", p.sources.length ? "warning" : "info", w.title, w.text, { subject: { kind: "server", name: (this.host.cfg.name || hostname()) } }));
        }
      }
    }
    if (changed) this.setState(state);
  }

  private cron(expr: string) {
    let c = this.crons.get(expr);
    if (!c) this.crons.set(expr, (c = new Cron(expr)));
    return c;
  }

  /** Forget the state and history of a removed (or renamed) channel. */
  forgetChannel(name: string) {
    const state = this.state;
    for (const k of Object.keys(state)) if (k.startsWith(`${name}|`)) delete state[k];
    this.setState(state);
    this.host.db.deleteValue(logKey(name));
  }

  /** Keep the history of a renamed channel. */
  renameChannel(from: string, to: string) {
    const log = this.deliveries(from).map((d) => ({ ...d, channel: to }));
    this.forgetChannel(from);
    if (log.length) this.host.db.setValue(logKey(to), log);
  }

  // ── delivery ──

  private emit(event: NotifyEvent, m: Message) {
    for (const ch of this.channels(event)) this.deliverTo(ch, m);
  }

  private deliverTo(ch: NotificationConf, m: Message) {
    const p = this.deliver(ch, m).catch(() => {});
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  /** Send with retries; records the outcome in the channel's history unless record is false. */
  async deliver(ch: ChannelDraft, m: Message, attempts = this.retryDelays.length + 1, record = true): Promise<Delivery> {
    let err: SendError | null = null;
    let info: string | undefined;
    let n = 0;
    const t0 = performance.now();
    for (; n < attempts; n++) {
      if (n) await Bun.sleep(this.retryDelays[Math.min(n - 1, this.retryDelays.length - 1)]!);
      try {
        info = await this.send(ch, m);
        err = null;
        break;
      } catch (e: any) {
        err = e instanceof SendError ? e : new SendError(String(e?.message ?? e));
      }
    }
    const d: Delivery = {
      at: new Date().toISOString(),
      channel: ch.name,
      event: m.event,
      title: m.title,
      ...(m.subject ? { subject: m.subject } : {}),
      ok: !err,
      attempts: Math.min(n + 1, attempts),
      ms: Math.round(performance.now() - t0),
      ...(ch.type === "webhook" && ch.url ? { request: `POST ${requestPath(ch.url)}` } : {}),
      ...(err?.status ? { status: err.status } : {}),
      ...(err?.response ? { response: err.response } : {}),
      ...(err ? { error: err.message } : {}),
      ...(info ? { info } : {}),
    };
    if (record) {
      const cut = Date.now() - KEEP_MS;
      const log = [d, ...this.deliveries(ch.name)].filter((x) => Date.parse(x.at) >= cut).slice(0, KEEP_MAX);
      this.host.db.setValue(logKey(ch.name), log);
    }
    if (err) this.host.log(`notification ${ch.name} (${m.event}) failed after ${d.attempts} attempt(s): ${err.message}`);
    return d;
  }

  deliveries(name: string): Delivery[] {
    return this.host.db.getValue<Delivery[]>(logKey(name)) ?? [];
  }

  /** Deliveries of all channels since a time, newest first. */
  recent(sinceMs: number): Delivery[] {
    return (this.host.cfg.notifications ?? [])
      .flatMap((c) => this.deliveries(c.name))
      .filter((d) => Date.parse(d.at) >= sinceMs)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  /** One page of the log of all channels, newest first, older than `before`. */
  older(before: string, limit: number): Delivery[] {
    return (this.host.cfg.notifications ?? [])
      .flatMap((c) => this.deliveries(c.name))
      .filter((d) => d.at < before)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit);
  }

  /** One attempt, for the Test button; a channel that is not saved yet leaves no history. */
  test(ch: ChannelDraft, saved: boolean): Promise<Delivery> {
    const events = ch.events.length ? ch.events.join(", ") : "none";
    return this.deliver(ch, this.msg("test", "info", "Test notification from Arca", `Channel ${ch.name} works. Events: ${events}.`), 1, saved);
  }

  private async send(ch: ChannelDraft, m: Message): Promise<string | undefined> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const timeout = (e: any, hide = (s: string) => s) =>
      new SendError(e?.name === "TimeoutError" ? `No answer in ${this.timeoutMs / 1000} s` : hide(String(e?.message ?? e)));
    if (ch.type === "webhook") {
      if (!ch.url) throw new SendError("No URL");
      const text = ch.format === "text";
      const body = text ? m.text : JSON.stringify(m);
      const headers: Record<string, string> = { "Content-Type": text ? "text/plain; charset=utf-8" : "application/json", "User-Agent": "Arca", "X-Arca-Event": m.event };
      // ntfy reads these; others ignore them. Header values must be ASCII-safe.
      if (text) Object.assign(headers, { Title: asciiHeader(m.title), Priority: m.severity === "error" ? "high" : "default", Tags: m.severity === "ok" ? "white_check_mark" : m.severity === "error" ? "rotating_light" : "information_source" });
      const secret = ch.secret ?? (ch.secretFile ? await readSecret(ch.secretFile) : "");
      if (secret) headers["X-Arca-Signature"] = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
      Object.assign(headers, parseHeaders(ch.headers ?? (ch.headersFile ? await readSecret(ch.headersFile) : "")));
      // No redirects: a redirect would carry the headers (an API key among them) to an address nobody configured.
      const res = await fetch(ch.url, { method: "POST", body, headers, signal, redirect: "manual" }).catch((e) => {
        throw timeout(e);
      });
      if (!res.ok) {
        const answer = await snippet(res);
        throw new SendError(statusLine(res), res.status, answer || undefined);
      }
      return undefined;
    }
    const token = ch.botToken ?? (ch.botTokenFile ? await readSecret(ch.botTokenFile) : "");
    if (!token || !ch.chatId) throw new SendError("No bot token or chat");
    const hide = (s: string) => s.split(token).join("<token>");
    const icon = { error: "🔴", warning: "🟠", ok: "🟢", info: "ℹ️" }[m.severity];
    const text = `${icon} <b>${esc(m.title)}</b>\n${esc(m.text)}\n<i>${m.runId ? `run #${m.runId} · ` : ""}${esc(m.server)}</i>`;
    const res = await fetch(`${this.telegramApi}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: ch.chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
      signal,
    }).catch((e) => {
      throw timeout(e, hide);
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; description?: string; result?: { message_id?: number; chat?: { title?: string; first_name?: string; type?: string } } } | null;
    if (!res.ok || !j?.ok) throw new SendError(statusLine(res), res.status, j?.description ? hide(j.description) : undefined);
    const chat = j.result?.chat;
    return j.result?.message_id ? `message ${j.result.message_id}${chat ? ` in ${chat.title ?? chat.first_name ?? ch.chatId} (${chat.type ?? "chat"})` : ""}` : undefined;
  }

  /** The bot's @username (getMe), or null if Telegram does not answer. */
  async telegramBot(token: string): Promise<string | null> {
    const j = (await fetch(`${this.telegramApi}/bot${token}/getMe`, { signal: AbortSignal.timeout(this.timeoutMs) })
      .then((r) => r.json())
      .catch(() => null)) as { ok?: boolean; result?: { username?: string } } | null;
    return j?.ok && j.result?.username ? `@${j.result.username}` : null;
  }

  /** Chats that wrote to the bot lately (Telegram getUpdates), for the Detect button. */
  async telegramChats(token: string): Promise<{ id: string; title: string; type: string }[]> {
    const hide = (s: string) => s.split(token).join("<token>");
    const res = await fetch(`${this.telegramApi}/bot${token}/getUpdates?allowed_updates=${encodeURIComponent('["message","my_chat_member","channel_post"]')}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    }).catch((e) => {
      throw new Error(hide(String(e?.message ?? e)));
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; description?: string; result?: any[] } | null;
    if (!j?.ok) throw new Error(`Telegram: ${j?.description ? hide(j.description) : `HTTP ${res.status}`}`);
    const chats = new Map<string, { id: string; title: string; type: string }>();
    for (const u of j.result ?? []) {
      const c = u.message?.chat ?? u.my_chat_member?.chat ?? u.channel_post?.chat;
      if (!c) continue;
      const title = c.title ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || c.username || String(c.id));
      chats.set(String(c.id), { id: String(c.id), title, type: c.type ?? "chat" });
    }
    return [...chats.values()].reverse();
  }

  /** Wait for deliveries in flight (tests, shutdown). */
  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}

/** Failed deliveries in a row, newest first, until the last success. */
export function failingRun(deliveries: Delivery[]) {
  const i = deliveries.findIndex((d) => d.ok);
  const bad = deliveries.slice(0, i < 0 ? undefined : i);
  if (!bad.length) return null;
  return {
    count: bad.length,
    since: bad.at(-1)!.at,
    /** The alerts that did not get through (event and subject), each once. */
    undelivered: [...new Map(bad.filter((d) => d.event !== "test").map((d) => [`${d.event}|${d.subject?.name ?? ""}`, { event: d.event, subject: d.subject }])).values()],
    last: bad[0]!,
    /** When something last got through, if ever. */
    lastOk: i < 0 ? null : deliveries[i]!.at,
  };
}

async function readSecret(file: string) {
  return (await readFile(file, "utf8")).trim();
}

/** What the receiver said: the message of a JSON error ({message}, {error}, {description}), or the start of the text. */
async function snippet(res: Response) {
  const text = (await res.text().catch(() => "")).trim();
  try {
    const j = JSON.parse(text);
    const m = [j?.message, j?.error?.message, j?.error, j?.description, j?.detail].find((x) => typeof x === "string" && x);
    if (m) return m.slice(0, 300);
  } catch {}
  return text.slice(0, 300);
}

/** "401 Unauthorized" */
function statusLine(res: Response) {
  const reason = res.statusText || STATUS_TEXT[res.status] || "";
  return `${res.status}${reason ? ` ${reason}` : ""}`;
}
const STATUS_TEXT: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const asciiHeader = (s: string) => s.replace(/[^\x20-\x7e]/g, "?");

/** Path of a webhook for the history: no host, no query string (it may hold a token). */
function requestPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "?";
  }
}

/** Telegram bot token for display: the bot id and the first and last characters of the secret. */
export function tokenHint(token: string): string {
  const [id, secret = ""] = token.split(":");
  return secret.length > 8 ? `${id}:${secret.slice(0, 3)}…${secret.slice(-3)}` : `${id}:…`;
}
