import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, validateConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Notifier, type NotifyHost, type Problems } from "../src/server/notify";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

/** A fake receiver: records requests; `script` answers with given statuses in turn (then 200). */
function receiver() {
  const got: { path: string; headers: Headers; body: string }[] = [];
  let script: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.text();
      got.push({ path: new URL(req.url).pathname, headers: req.headers, body });
      const status = script.shift() ?? 200;
      if (status !== 200) return new Response('{"ok":false,"description":"Bad Request: chat not found"}', { status });
      if (req.url.includes("/getMe")) return Response.json({ ok: true, result: { username: "arca_vault_bot" } });
      if (req.url.includes("/getUpdates"))
        return Response.json({ ok: true, result: [{ message: { chat: { id: -100, title: "Ops", type: "group" } } }, { message: { chat: { id: 7, first_name: "Olena", type: "private" } } }] });
      return Response.json({ ok: true, result: { message_id: 18422, chat: { title: "Ops", type: "group" } } });
    },
  });
  return {
    got,
    url: `http://127.0.0.1:${server.port}`,
    answer: (...s: number[]) => (script = s),
    json: (i: number) => JSON.parse(got[i]!.body),
    stop: () => server.stop(true),
  };
}

let rx: ReturnType<typeof receiver>;
beforeAll(() => {
  rx = receiver();
});
afterAll(async () => {
  rx.stop();
  await cleanup();
});

async function setup(notifications: unknown[]) {
  const root = await tmp("arca-test-notify-");
  const src = join(root, "src");
  await makeTree(src);
  await Repository.init(new LocalBackend(join(root, "repo")), "pass", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  await writeFile(join(root, "pass"), "pass\n");
  await writeFile(join(root, "hmac"), "hook-secret\n");
  const cfg = validateConfig(
    {
      dataDir: join(root, "data"),
      tokens: [],
      repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
      sources: { docs: { path: src, repo: "main" } },
      notifications,
    },
    root,
  );
  const svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
  svc.notifier.retryDelays = [10, 10];
  return { svc, src, root };
}

describe("notifications", () => {
  test("a failing source alerts once, recovers, alerts again; webhooks are signed", async () => {
    rx.got.length = 0;
    const { svc, src } = await setup([{ name: "hook", type: "webhook", url: `${rx.url}/in`, secretFile: "hmac" }]);
    try {
      const moved = `${src}-away`;
      await rm(moved, { recursive: true, force: true });
      await Bun.$`mv ${src} ${moved}`;
      const r1 = await svc.runBackup("docs", "schedule").done;
      expect(r1.status).toBe("error");
      await svc.runBackup("docs", "schedule").done; // still failing: no second alert
      await svc.notifier.idle();
      expect(rx.got).toHaveLength(1);
      const m = rx.json(0);
      expect(m).toMatchObject({ event: "run-failed", severity: "error", title: "Backup of docs failed", subject: { kind: "source", name: "docs" }, runId: r1.id });
      expect(rx.got[0]!.headers.get("x-arca-event")).toBe("run-failed");
      expect(rx.got[0]!.headers.get("x-arca-signature")).toBe("sha256=" + createHmac("sha256", "hook-secret").update(rx.got[0]!.body).digest("hex"));

      // Hours later it is still failing: one reminder from the sweep.
      const st = svc.db.getValue<Record<string, { since: string; lastSent: number }>>("notify:state")!;
      st["backup:docs"]!.lastSent -= 7 * 3_600_000;
      svc.db.setValue("notify:state", st);
      svc.notifier.sweep();
      svc.notifier.sweep();
      await svc.notifier.idle();
      expect(rx.got).toHaveLength(2);
      expect(rx.json(1).title).toBe("Backup of docs is still failing");
      expect(rx.json(1).text).toContain("2 failed runs");
      expect(svc.problems().sources).toMatchObject([{ source: "docs", failures: 2, runId: r1.id + 1 }]);

      await Bun.$`mv ${moved} ${src}`;
      expect((await svc.runBackup("docs", "api").done).status).toBe("ok");
      await svc.notifier.idle();
      expect(rx.got).toHaveLength(3);
      expect(rx.json(2)).toMatchObject({ event: "recovered", severity: "ok", title: "Backup of docs works again" });
      expect(svc.problems().sources).toEqual([]);

      await Bun.$`mv ${src} ${moved}`;
      await svc.runBackup("docs", "schedule").done;
      await svc.notifier.idle();
      expect(rx.got).toHaveLength(4);
      expect(rx.json(3).title).toBe("Backup of docs failed");
      await Bun.$`mv ${moved} ${src}`;
    } finally {
      await svc.stop();
    }
  });

  test("retries with backoff, records the outcome, never holds up the run", async () => {
    rx.got.length = 0;
    const { svc, src } = await setup([{ name: "hook", type: "webhook", url: `${rx.url}/in`, events: ["run-failed"] }]);
    try {
      await rm(src, { recursive: true });
      rx.answer(500, 502);
      await svc.runBackup("docs", "schedule").done;
      await svc.notifier.idle();
      expect(rx.got).toHaveLength(3);
      expect(svc.notifier.deliveries("hook")[0]).toMatchObject({ ok: true, attempts: 3, event: "run-failed", request: "POST /in", subject: { kind: "source", name: "docs" } });

      // A receiver that never answers: the run finishes anyway; the failure is recorded.
      svc.cfg.notifications[0]!.url = "http://127.0.0.1:9/";
      svc.db.deleteValue("notify:state");
      const t0 = Date.now();
      await svc.runBackup("docs", "schedule").done;
      expect(Date.now() - t0).toBeLessThan(5_000);
      await svc.notifier.idle();
      const d = svc.notifier.deliveries("hook")[0]!;
      expect(d.ok).toBe(false);
      expect(d.attempts).toBe(3);
      expect(d.error).toBeTruthy();
    } finally {
      await svc.stop();
    }
  });

  test("Telegram: sendMessage with the chat id; Detect lists chats; the bot token stays out of errors", async () => {
    rx.got.length = 0;
    const root = await tmp();
    await writeFile(join(root, "bot"), "123:SECRET\n");
    const host = fakeHost([{ name: "tg", type: "telegram", botTokenFile: join(root, "bot"), chatId: "-100", events: ["run-failed"] }]);
    const n = new Notifier(host);
    n.telegramApi = rx.url;
    const ok = await n.test(host.cfg.notifications[0]!, true);
    expect(ok).toMatchObject({ ok: true, info: "message 18422 in Ops (group)" });
    expect(rx.got[0]!.path).toBe("/bot123:SECRET/sendMessage");
    const body = rx.json(0);
    expect(body.chat_id).toBe("-100");
    expect(body.parse_mode).toBe("HTML");
    expect(body.text).toContain("<b>Test notification from Arca</b>");
    rx.answer(400);
    const bad = await n.test(host.cfg.notifications[0]!, true);
    expect(bad).toMatchObject({ ok: false, status: 400, response: "Bad Request: chat not found" });
    expect(JSON.stringify(n.deliveries("tg"))).not.toContain("SECRET");
    expect(await n.telegramChats("123:SECRET")).toEqual([
      { id: "7", title: "Olena", type: "private" },
      { id: "-100", title: "Ops", type: "group" },
    ]);
    // A draft (not saved yet) with an inline token leaves no history.
    const before = n.deliveries("tg").length;
    expect((await n.test({ name: "tg", type: "telegram", botToken: "9:X", chatId: "7", events: [] }, false)).ok).toBe(true);
    expect(n.deliveries("tg")).toHaveLength(before);
  });

  test("plain text webhooks (ntfy): title and priority in headers, text as the body", async () => {
    rx.got.length = 0;
    const n = new Notifier(fakeHost([]));
    await n.test({ name: "ntfy — phone", type: "webhook", url: `${rx.url}/arca`, format: "text", events: ["run-failed"] }, false);
    expect(rx.got[0]!.headers.get("title")).toBe("Test notification from Arca");
    expect(rx.got[0]!.headers.get("content-type")).toStartWith("text/plain");
    expect(rx.got[0]!.body).toBe("Channel ntfy — phone works. Events: run-failed.");
  });

  test("a webhook that redirects is not followed: its headers (an API key) stay with the configured address", async () => {
    rx.got.length = 0;
    const hop = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { Location: `${rx.url}/elsewhere` } }) });
    try {
      const r = await new Notifier(fakeHost([])).test({ name: "moved", type: "webhook", url: `http://127.0.0.1:${hop.port}/in`, headers: "X-Api-Key: k-123", events: [] }, false);
      expect(r.ok).toBe(false);
      expect(rx.got).toHaveLength(0);
    } finally {
      hop.stop(true);
    }
  });

  test("offline clients and full storage alert once per channel threshold; weekly summary only on Monday 09:00", async () => {
    rx.got.length = 0;
    const host = fakeHost([
      { name: "a", type: "webhook", url: `${rx.url}/a`, events: ["client-offline", "repo-full", "weekly-summary"], clientOfflineHours: 2, repoFullPercent: 80 },
      { name: "b", type: "webhook", url: `${rx.url}/b`, events: ["client-offline"] }, // default: 24 h
    ]);
    const n = new Notifier(host);
    const now = new Date("2026-12-14T09:00:00"); // a Monday, local time
    host.p.clients = [{ client: "laptop", lastSeen: new Date(now.getTime() - 3 * 3_600_000).toISOString() }];
    host.p.storage = [{ repo: "main", used: 85, total: 100, percent: 85 }];
    n.sweep(now);
    n.sweep(new Date(now.getTime() + 60_000));
    await n.idle();
    const titles = (path: string) => rx.got.filter((g) => g.path === path).map((g) => JSON.parse(g.body).title);
    expect(titles("/a")).toEqual(["Client laptop is offline", "Storage of main is 85% full", "Arca weekly: all good"]);
    expect(titles("/b")).toEqual([]);
    host.p.clients = [];
    host.p.storage = [{ repo: "main", used: 50, total: 100, percent: 50 }];
    n.sweep(new Date(now.getTime() + 120_000));
    await n.idle();
    expect(titles("/a").at(-1)).toBe("Client laptop is back online");
    expect(rx.got).toHaveLength(4);
  });

  test("disabled channels and unsubscribed events send nothing; recovery goes to the failure's channels", async () => {
    rx.got.length = 0;
    const host = fakeHost([
      { name: "off", type: "webhook", url: `${rx.url}/x`, enabled: false },
      { name: "checks", type: "webhook", url: `${rx.url}/y`, events: ["check-failed"] },
      { name: "runs", type: "webhook", url: `${rx.url}/z`, events: ["run-failed"] },
    ]);
    const n = new Notifier(host);
    const run = { id: 1, kind: "check" as const, repo: "main", source: null, trigger: "schedule", status: "error" as const, started: "2026-12-01T05:00:00Z", finished: null, snapshot: null, summary: "boom", details: null };
    n.runFinished(run);
    n.runFinished({ ...run, id: 2, status: "ok", summary: "fine" });
    n.runFinished({ ...run, id: 3, kind: "restore", summary: "disk full" });
    n.runFinished({ ...run, id: 4, kind: "restore", summary: "disk full" }); // restores are not deduplicated
    await n.idle();
    expect(rx.got.map((g) => [g.path, JSON.parse(g.body).title])).toEqual([
      ["/y", "Check of repository main failed"],
      ["/y", "Check of repository main works again"],
      ["/z", "Restore from main failed"],
      ["/z", "Restore from main failed"],
    ]);
  });
});

describe("restore test notifications", () => {
  test("a failed test alerts its own event once, a passing one says it works again; permission differences alone say nothing", async () => {
    rx.got.length = 0;
    const host = fakeHost([
      { name: "tests", type: "webhook", url: `${rx.url}/t`, events: ["restore-test-failed"] },
      { name: "runs", type: "webhook", url: `${rx.url}/r`, events: ["run-failed"] },
    ]);
    const n = new Notifier(host);
    const run = { id: 1, kind: "restore-test" as const, repo: "nas", source: null, trigger: "schedule", status: "error" as const, started: "2026-12-01T07:00:00Z", finished: null, snapshot: null, summary: "6 of 384 files did not match", details: null };
    n.runFinished({ ...run, id: 1, status: "warning", summary: "3 of 200 files did not match" });
    n.runFinished(run);
    n.runFinished({ ...run, id: 2 }); // still failing: not repeated within 6 hours
    n.runFinished({ ...run, id: 3, status: "ok", summary: "801 of 801 files match" });
    await n.idle();
    expect(rx.got.map((g) => [g.path, JSON.parse(g.body).event, JSON.parse(g.body).title])).toEqual([
      ["/t", "restore-test-failed", "Restore test of nas failed"],
      ["/t", "recovered", "Restore test of nas works again"],
    ]);
  });

  test("a test that stopped without finding damage says it did not finish, as a warning", async () => {
    rx.got.length = 0;
    const n = new Notifier(fakeHost([{ name: "tests", type: "webhook", url: `${rx.url}/t`, events: ["restore-test-failed"] }]));
    const details = { restoreTest: { picked: 300, verified: 230, mismatched: 0, errors: 0, incomplete: { source: "docs", error: "docs: could not read a pack from the storage: read ECONNRESET" } } };
    n.runFinished({ id: 9, kind: "restore-test", repo: "nas", source: null, trigger: "schedule", status: "error", started: "2026-12-01T07:00:00Z", finished: null, snapshot: null, summary: "Not finished after 230 files", details } as any);
    await n.idle();
    const m = JSON.parse(rx.got[0]!.body);
    expect([m.event, m.severity, m.title]).toEqual(["restore-test-failed", "warning", "Restore test of nas did not finish"]);
    expect(m.text).toBe("docs: could not read a pack from the storage: read ECONNRESET. 230 files were checked, all match. No damage found, prune is not paused. Fix the storage or the folder, then test again.");
  });
});

describe("notifications API", () => {
  test("create, list without secrets, test, edit, delete", async () => {
    rx.got.length = 0;
    const dir = await tmp("arca-test-notify-api-");
    await mkdir(dir, { recursive: true });
    const cfgPath = join(dir, "config.json");
    await writeFile(cfgPath, JSON.stringify({ dataDir: "data", tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }, { name: "r", sha256: hashToken("rd"), scopes: ["read"] }], repos: {}, sources: {} }));
    const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
    svc.notifier.telegramApi = rx.url;
    const handler = makeHandler(svc);
    const call = async (method: string, path: string, body?: unknown, token = "adm") => {
      const r = await handler(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      const hook = `${rx.url}/hook/0123456789abcdef?token=q1`;
      expect((await call("POST", "/api/notifications", { name: "n8n", type: "webhook", url: hook, secret: "s3cret" }, "rd")).status).toBe(403);
      expect((await call("POST", "/api/notifications", { name: "bad", type: "webhook", url: "ftp://x" })).status).toBe(400);
      expect((await call("POST", "/api/notifications", { name: "bad", type: "webhook", url: hook, events: ["nope"] })).status).toBe(400);
      // A test before saving: the form's values, nothing recorded.
      const draft = await call("POST", "/api/notifications/test", { type: "webhook", url: hook, secret: "s3cret", events: ["run-failed"] });
      expect(draft.body).toMatchObject({ ok: true, event: "test", request: "POST /hook/0123456789abcdef" });
      expect(rx.got.at(-1)!.headers.get("x-arca-signature")).toStartWith("sha256=");
      const c = await call("POST", "/api/notifications", { name: "n8n — alerts", type: "webhook", url: hook, secret: "s3cret", events: ["run-failed", "check-failed"] });
      expect(c.status).toBe(200);
      expect(c.body).toMatchObject({ name: "n8n — alerts", type: "webhook", url: hook, signed: true, events: ["run-failed", "check-failed"], enabled: true, last: null });
      expect((await call("POST", "/api/notifications", { name: "N8N — ALERTS", type: "webhook", url: hook })).status).toBe(409);
      const raw = JSON.parse(await readFile(cfgPath, "utf8"));
      const secretFile = raw.notifications[0].secretFile as string;
      expect(raw.notifications[0].url).toBe(hook);
      expect((await readFile(secretFile, "utf8")).trim()).toBe("s3cret");

      const list = await call("GET", "/api/notifications");
      expect(JSON.stringify(list.body)).not.toContain("s3cret");
      expect(list.body.events).toContain("weekly-summary");

      const N = encodeURIComponent("n8n — alerts");
      const t = await call("POST", `/api/notifications/${N}/test`);
      expect(t.body).toMatchObject({ ok: true, event: "test", attempts: 1 });
      expect(rx.got.at(-1)!.path).toBe("/hook/0123456789abcdef");
      expect(list.body.recent).toEqual([]);
      expect((await call("GET", "/api/notifications")).body.channels[0].last).toMatchObject({ ok: true, event: "test" });
      expect((await call("GET", "/api/notifications")).body.repeatHours).toBe(6);
      // Older deliveries a page at a time: everything before a moment, newest first.
      const page = await call("GET", `/api/notifications/deliveries?before=${encodeURIComponent(new Date(Date.now() + 1000).toISOString())}&limit=1`);
      expect(page.body.deliveries).toHaveLength(1);
      expect(page.body.deliveries[0]).toMatchObject({ channel: "n8n — alerts", event: "test" });
      expect((await call("GET", "/api/notifications/deliveries?before=2000-01-01T00:00:00Z")).body.deliveries).toEqual([]);

      // Edit without url/secret keeps both; a new secret replaces the file.
      const e = await call("PUT", `/api/notifications/${N}`, { events: ["run-failed"], enabled: false });
      expect(e.body).toMatchObject({ enabled: false, signed: true, events: ["run-failed"] });
      expect(e.body.pausedSince).toBeTruthy();
      expect(svc.cfg.notifications[0]!.url).toBe(hook);
      await call("PUT", `/api/notifications/${N}`, { secret: "other" });
      expect(existsSync(secretFile)).toBe(false);
      // Rename keeps the history.
      const r = await call("PUT", `/api/notifications/${N}`, { name: "n8n", secret: null, enabled: true });
      expect(r.body).toMatchObject({ name: "n8n", signed: false, enabled: true, pausedSince: null, last: { ok: true, event: "test" } });

      // Extra headers: sent with every request, only their names come back; a bad line is refused without echoing it.
      expect((await call("PUT", "/api/notifications/n8n", { headers: "Bearer tok-123" })).body.error).not.toContain("tok-123");
      expect((await call("POST", "/api/notifications/test", { existing: "n8n", headers: "X-Webhook-Token: draft-tok" })).body.ok).toBe(true);
      expect(rx.got.at(-1)!.headers.get("x-webhook-token")).toBe("draft-tok");
      const hd = await call("PUT", "/api/notifications/n8n", { headers: "Authorization: Bearer tok-123\n\nX-Extra:  two " });
      expect(hd.body.headers).toEqual(["Authorization", "X-Extra"]);
      expect(JSON.stringify((await call("GET", "/api/notifications")).body)).not.toContain("tok-123");
      await call("POST", "/api/notifications/n8n/test");
      expect(rx.got.at(-1)!.headers.get("authorization")).toBe("Bearer tok-123");
      expect(rx.got.at(-1)!.headers.get("x-extra")).toBe("two");
      const headersFile = svc.cfg.notifications[0]!.headersFile!;
      expect((await call("PUT", "/api/notifications/n8n", { headers: null })).body.headers).toEqual([]);
      expect(existsSync(headersFile)).toBe(false);

      const tg = await call("POST", "/api/notifications", { name: "tg", type: "telegram", botToken: "7312948810:AAHsecretsecretk3Q", chatId: 42, chatTitle: "Olena" });
      expect(tg.body).toMatchObject({ type: "telegram", chatId: "42", chatTitle: "Olena", botToken: "7312948810:AAH…k3Q", botName: "@arca_vault_bot" });
      expect((await call("POST", "/api/notifications/telegram-chats", { existing: "tg" })).body).toEqual({
        bot: "@arca_vault_bot",
        chats: [
          { id: "7", title: "Olena", type: "private" },
          { id: "-100", title: "Ops", type: "group" },
        ],
      });
      expect(JSON.stringify((await call("GET", "/api/notifications")).body)).not.toContain("secretsecret");
      const tgFile = JSON.parse(await readFile(cfgPath, "utf8")).notifications[1].botTokenFile;
      expect((await call("DELETE", "/api/notifications/tg")).body).toEqual({ removed: "tg" });
      expect(existsSync(tgFile)).toBe(false);
      expect((await call("POST", "/api/notifications/tg/test")).status).toBe(404);
    } finally {
      await svc.stop();
    }
  });
});

function fakeHost(notifications: unknown[]): NotifyHost & { p: Problems } {
  const kv = new Map<string, unknown>();
  const p: Problems = { sources: [], repos: [], clients: [], storage: [] };
  return {
    p,
    cfg: validateConfig({ dataDir: "/tmp/x", notifications }, "/tmp"),
    db: { getValue: (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null) as any, setValue: (k, v) => kv.set(k, structuredClone(v)), deleteValue: (k) => kv.delete(k) },
    log: () => {},
    problems: () => p,
    weekSummary: () => ({ title: p.sources.length ? "Arca weekly: failing" : "Arca weekly: all good", text: "…" }),
  };
}
