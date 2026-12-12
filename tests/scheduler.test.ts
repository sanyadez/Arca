/** The scheduler with a made-up clock: missed runs, the clock set forward and back, daylight saving time; the heartbeat. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { Cron } from "../src/server/cron";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Scheduler, type Job } from "../src/server/scheduler";
import { Service } from "../src/server/service";
import { LocalBackend } from "../src/backends/local";
import { Lock } from "../src/core/lock";
import { Repository } from "../src/core/repo";
import { cleanup, FAST_KDF, makeTree, tmp } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
const zone = process.env.TZ;
beforeAll(() => void (process.env.TZ = "Europe/Berlin"));
afterAll(async () => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  await cleanup();
});

/** A server whose minutes are ticked by hand. Jobs finish at once; `sched` is its process, replaced by `boot`. */
function world(o: { sources?: Record<string, string>; checks?: Record<string, string>; other?: Record<string, string> } = {}) {
  const kv = new Map<string, string>();
  const w = {
    sources: o.sources ?? { docs: "30 3 * * *" },
    checks: o.checks ?? {},
    /** Scheduled, but never caught up (prune). */
    other: o.other ?? {},
    catchUp: true,
    away: new Set<string>(),
    ran: [] as { job: string; trigger: string; at: number }[],
    /** Numbers (1…) of the runs in `ran` that the last process did not finish. */
    cut: [] as number[],
    now: 0,
    sched: null as unknown as Scheduler,
    boot(at: string | number) {
      w.now = typeof at === "number" ? at : Date.parse(at);
      const crons = new Map<string, Cron>();
      const cron = (e: string) => crons.get(e) ?? (crons.set(e, new Cron(e)), crons.get(e)!);
      const all = () => [...Object.entries(w.sources).map(([n, e]) => ["backup", n, e]), ...Object.entries(w.checks).map(([n, e]) => ["check", n, e]), ...Object.entries(w.other).map(([n, e]) => ["prune", n, e])] as [Job["kind"], string, string][];
      w.sched = new Scheduler({
        db: { getValue: (k) => (kv.has(k) ? JSON.parse(kv.get(k)!) : null), setValue: (k, v) => void kv.set(k, JSON.stringify(v)) },
        log: () => {},
        cron,
        catchUp: () => w.catchUp,
        due: (d) => all().filter(([, , e]) => cron(e).matches(d)).map(([kind, name]) => ({ kind, name })),
        schedules: () => new Map(all().filter(([k]) => k !== "prune").map(([k, n, e]) => [`${k}:${n}`, e])),
        ranSince: (j, since) => w.ran.some((r) => r.job === `${j.kind} ${j.name}` && r.at >= Date.parse(since)),
        cutOff: () =>
          w.cut.map((id) => {
            const r = w.ran[id - 1]!;
            const [kind, name] = r.job.split(" ") as [Job["kind"], string];
            return { kind, name, id, at: new Date(r.at).toISOString() };
          }),
        clearCutOff: () => void (w.cut = []),
        ranAfter: (j, id) => w.ran.slice(id).some((r) => r.job === `${j.kind} ${j.name}`),
        ready: (j) => !w.away.has(j.name),
        run: (j, trigger) => void w.ran.push({ job: `${j.kind} ${j.name}`, trigger, at: w.now }),
      });
      w.sched.start(new Date(w.now));
    },
    /** Tick every minute for this long. */
    live(ms: number) {
      const end = w.now + ms;
      for (let t = Math.floor(w.now / MIN) * MIN + MIN; t <= end; t += MIN) {
        w.now = t + 50;
        w.sched.tick(new Date(w.now));
      }
    },
    log: () => w.ran.map((r) => `${r.job} ${r.trigger}`),
  };
  return w;
}
const missed = (iso: string) => `schedule:missed ${iso}`;

describe("missed runs", () => {
  test("off for an hour across the schedule: one run after a pause, marked with the time it missed", () => {
    const w = world({ checks: { main: "45 3 * * *" }, other: { main: "40 3 * * *" } });
    w.boot("2026-12-10T03:00:20+01:00");
    w.live(10 * MIN);
    expect(w.ran).toEqual([]);
    w.boot("2026-12-10T04:10:20+01:00");
    w.live(MIN);
    expect(w.ran).toEqual([]); // the network gets its time first
    w.live(HOUR);
    // The prune waits for its own time.
    expect(w.log()).toEqual([`backup docs ${missed("2026-12-10T02:30:00.000Z")}`, `check main ${missed("2026-12-10T02:45:00.000Z")}`]);
    expect(w.ran[0]!.at - Date.parse("2026-12-10T04:10:20+01:00")).toBeLessThan(3 * MIN);
    w.live(24 * HOUR);
    expect(w.log().slice(2)).toEqual(["backup docs schedule", "prune main schedule", "check main schedule"].sort((a, b) => ["backup", "prune", "check"].indexOf(a.split(" ")[0]!) - ["backup", "prune", "check"].indexOf(b.split(" ")[0]!)));
  });

  test("off for three days: each once, with the last time it missed", () => {
    const w = world({ sources: { docs: "30 3 * * *", hourly: "5 * * * *", monthly: "0 1 1 * *" } });
    w.boot("2026-12-10T12:00:20+01:00");
    w.live(MIN);
    w.boot("2026-12-13T12:00:20+01:00");
    w.live(4 * MIN);
    expect(w.log()).toEqual([`backup docs ${missed("2026-12-13T02:30:00.000Z")}`, `backup hourly ${missed("2026-12-13T10:05:00.000Z")}`]);
  });

  test("restarted at once, also within the scheduled minute: nothing runs twice, nothing is lost", () => {
    const w = world();
    w.boot("2026-12-10T03:20:20+01:00");
    w.live(10 * MIN); // 03:30 ran
    expect(w.log()).toEqual(["backup docs schedule"]);
    for (let i = 0; i < 3; i++) {
      w.boot(w.now + 5_000);
      w.live(3 * MIN);
    }
    expect(w.ran.length).toBe(1);
    // Down only from 03:29:40 to 03:30:20: the minute went by without a tick.
    w.boot("2026-12-11T03:20:00+01:00");
    w.live(9 * MIN);
    w.boot("2026-12-11T03:30:20+01:00");
    w.live(5 * MIN);
    expect(w.log().slice(1)).toEqual([`backup docs ${missed("2026-12-11T02:30:00.000Z")}`]);
  });

  test("cut off by a power loss: once more after the pause; not if it ran since, is no longer scheduled, or catching up is off", () => {
    const cutOff = () => {
      const w = world({ checks: { main: "30 3 * * *" } });
      w.boot("2026-12-10T03:20:20+01:00");
      w.live(10 * MIN);
      expect(w.log()).toEqual(["backup docs schedule", "check main schedule"]);
      w.cut = [1, 2];
      return w;
    };
    const w = cutOff();
    w.boot("2026-12-10T03:31:20+01:00");
    w.live(MIN);
    w.boot("2026-12-10T03:33:20+01:00"); // off again during the pause: not forgotten
    w.live(HOUR);
    expect(w.log().slice(2)).toEqual(["backup docs schedule:repeat 1", "check main schedule:repeat 2"]);

    const since = cutOff();
    since.boot("2026-12-10T03:31:20+01:00");
    since.ran.push({ job: "backup docs", trigger: "api:admin", at: since.now });
    since.checks = {};
    since.live(HOUR);
    expect(since.ran.length).toBe(3);

    const off = cutOff();
    off.catchUp = false;
    off.boot("2026-12-10T03:31:20+01:00");
    off.live(HOUR);
    expect(off.ran.length).toBe(2);

    // Its next time passed as well: one run for both.
    const both = cutOff();
    both.boot("2026-12-11T05:00:20+01:00");
    both.live(HOUR);
    expect(both.log().slice(2)).toEqual([`backup docs ${missed("2026-12-11T02:30:00.000Z")}`, `check main ${missed("2026-12-11T02:30:00.000Z")}`]);
  });

  test("restarted again during the pause: the missed run is still remembered", () => {
    const w = world();
    w.boot("2026-12-10T03:00:20+01:00");
    w.live(MIN);
    w.boot("2026-12-10T05:00:20+01:00");
    w.live(MIN);
    w.boot("2026-12-10T05:01:40+01:00");
    w.live(5 * MIN);
    expect(w.log()).toEqual([`backup docs ${missed("2026-12-10T02:30:00.000Z")}`]);
  });

  test("not caught up: the first start, a source added or rescheduled in the gap, one that ran since, turned off", () => {
    const first = world();
    first.boot("2026-12-10T05:00:20+01:00");
    first.live(5 * MIN);
    expect(first.ran).toEqual([]);

    const w = world({ sources: { moved: "0 5 * * *", byhand: "30 3 * * *" } });
    w.boot("2026-12-10T03:00:20+01:00");
    w.live(MIN);
    w.sources = { moved: "30 3 * * *", byhand: "30 3 * * *", added: "30 3 * * *" };
    w.boot("2026-12-10T04:00:20+01:00");
    w.ran.push({ job: "backup byhand", trigger: "api:admin", at: w.now });
    w.live(5 * MIN);
    expect(w.log()).toEqual(["backup byhand api:admin"]);

    const off = world();
    off.catchUp = false;
    off.boot("2026-12-10T03:00:20+01:00");
    off.live(MIN);
    off.boot("2026-12-10T04:00:20+01:00");
    off.live(5 * MIN);
    off.catchUp = true; // turned on later: what was missed before stays missed
    off.live(5 * MIN);
    expect(off.ran).toEqual([]);
  });

  test("a client that is away: its run waits until it calls in, or for its next scheduled time", () => {
    const w = world();
    w.away.add("docs");
    w.boot("2026-12-10T03:00:20+01:00");
    w.live(MIN);
    w.boot("2026-12-10T04:00:20+01:00");
    w.live(HOUR);
    expect(w.ran).toEqual([]);
    w.away.clear();
    w.live(MIN);
    expect(w.log()).toEqual([`backup docs ${missed("2026-12-10T02:30:00.000Z")}`]);

    const gone = world();
    gone.away.add("docs");
    gone.boot("2026-12-10T03:00:20+01:00");
    gone.live(MIN);
    gone.boot("2026-12-10T04:00:20+01:00");
    gone.live(24 * HOUR);
    expect(gone.log()).toEqual(["backup docs schedule"]); // fails as offline then, as always

    // Started a moment before the schedule: the client has not had time to call in.
    const early = world();
    early.boot("2026-12-10T03:00:20+01:00");
    early.live(MIN);
    early.away.add("docs");
    early.boot("2026-12-10T03:29:30+01:00");
    early.live(MIN);
    expect(early.ran).toEqual([]);
    early.away.clear();
    early.live(3 * MIN);
    expect(early.log()).toEqual([`backup docs ${missed("2026-12-10T02:30:00.000Z")}`]);
  });
});

describe("the clock jumps", () => {
  test("forward while running (sleep, a corrected clock): caught up once", () => {
    const w = world();
    w.boot("2026-12-10T03:00:20+01:00");
    w.live(MIN);
    w.now = Date.parse("2026-12-10T08:00:00+01:00");
    w.live(10 * MIN);
    expect(w.log()).toEqual([`backup docs ${missed("2026-12-10T02:30:00.000Z")}`]);
  });

  test("forward right onto the scheduled minute of a job that also missed one: one run", () => {
    const w = world({ sources: { hourly: "0 * * * *" } });
    w.boot("2026-12-10T03:10:20+01:00");
    w.live(MIN);
    w.now = Date.parse("2026-12-10T07:59:30+01:00");
    w.live(10 * MIN);
    expect(w.log()).toEqual(["backup hourly schedule"]);
  });

  test("back by an hour, running or at a restart: nothing runs a second time", () => {
    for (const restart of [false, true]) {
      const w = world();
      w.boot("2026-12-10T03:00:20+01:00");
      w.live(40 * MIN);
      expect(w.ran.length).toBe(1);
      if (restart) w.boot(w.now - HOUR);
      else w.now -= HOUR;
      w.live(3 * HOUR);
      expect(w.ran.length).toBe(1);
      w.live(24 * HOUR);
      expect(w.log()).toEqual(["backup docs schedule", "backup docs schedule"]);
    }
  });

  test("back by years (a wrong clock was corrected): schedules go on from the new time", () => {
    const w = world();
    w.boot("2031-01-01T12:00:20+01:00");
    w.live(MIN);
    w.now = Date.parse("2026-12-10T03:00:00+01:00");
    w.live(HOUR);
    expect(w.log()).toEqual(["backup docs schedule"]);
    // A board without a clock battery starts in 1970 and gets the time from the network a little later.
    w.boot("1970-01-02T00:00:20Z");
    w.live(MIN);
    w.now = Date.parse("2026-12-10T05:00:00+01:00");
    w.live(10 * MIN);
    expect(w.ran.length).toBe(1);
  });
});

describe("daylight saving time", () => {
  // Berlin 2026: 29 March 02:00 → 03:00, 25 October 03:00 → 02:00.
  test("a skipped time runs right after the change, a repeated one runs once; hourly follows the clock", () => {
    const w = world({ sources: { docs: "30 2 * * *", hourly: "15 * * * *" } });
    w.boot("2026-03-28T23:59:20+01:00");
    w.live(5 * HOUR);
    expect(w.ran.map((r) => `${r.job} ${new Date(r.at - 50).toISOString().slice(11, 16)}`)).toEqual(["backup hourly 23:15", "backup hourly 00:15", "backup docs 01:00", "backup hourly 01:15", "backup hourly 02:15", "backup hourly 03:15"]);
    w.ran.length = 0;
    w.boot("2026-10-24T23:59:20+02:00");
    w.ran.length = 0;
    w.live(6 * HOUR);
    const at = w.ran.filter((r) => r.trigger === "schedule").map((r) => `${r.job} ${new Date(r.at - 50).toISOString().slice(11, 16)}`);
    expect(at.filter((x) => x.includes("docs"))).toEqual(["backup docs 00:30"]);
    expect(at.filter((x) => x.includes("hourly")).length).toBe(6);
  });

  test("off across the change: caught up once", () => {
    for (const [off, on, at] of [
      ["2026-03-29T01:30:20+01:00", "2026-03-29T05:00:20+02:00", "2026-03-29T01:00:00.000Z"],
      ["2026-10-25T01:30:20+02:00", "2026-10-25T05:00:20+01:00", "2026-10-25T00:30:00.000Z"],
    ] as const) {
      const w = world({ sources: { docs: "30 2 * * *" } });
      w.boot(off);
      w.live(MIN);
      w.boot(on);
      w.live(10 * MIN);
      expect(w.log()).toEqual([`backup docs ${missed(at)}`]);
    }
  });

  test("the next run", () => {
    const c = new Cron("30 2 * * *");
    expect(c.next(new Date("2026-03-28T12:00:00+01:00"))!.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(c.next(new Date("2026-10-25T02:30:00+02:00"))!.toISOString()).toBe("2026-10-26T01:30:00.000Z");
  });
});

describe("in the service", () => {
  const ADMIN = "admin-secret";
  const opened: { svc: Service; server?: ReturnType<typeof Bun.serve> }[] = [];
  afterEach(async () => {
    for (const x of opened.splice(0)) await x.server?.stop(true), await x.svc.stop().catch(() => {});
  });

  async function setup(extra: Partial<Config> = {}) {
    const dir = await tmp("arca-test-sched-");
    await makeTree(join(dir, "src"));
    await writeFile(join(dir, "pw"), "x\n");
    await (await Repository.init(new LocalBackend(join(dir, "repo")), "x", { kdf: FAST_KDF })).close();
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        dataDir: "data",
        tokens: [{ name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] }, { name: "laptop", sha256: hashToken("c"), scopes: ["client"] }],
        repos: { main: { url: join(dir, "repo"), passwordFile: "pw", check: "", prune: "" } },
        sources: { docs: { path: join(dir, "src"), repo: "main", schedule: "30 3 * * *" }, lap: { path: "client://laptop/home", repo: "main", schedule: "30 3 * * *" } },
        ...extra,
      }),
    );
    const logs: string[] = [];
    const svc = new Service(await loadConfig(path), (m) => logs.push(m), new RunsDb(join(dir, "runs.sqlite")), new ConfigStore(path));
    const handler = makeHandler(svc);
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await handler(new Request(`http://x${p}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
      const text = await r.text();
      return { status: r.status, text, body: JSON.parse(text) };
    };
    const x: (typeof opened)[number] = { svc };
    opened.push(x);
    const onDisk = async () => JSON.parse(await readFile(path, "utf8"));
    return { dir, svc, call, logs, onDisk, x, tick: (at: string | number) => (svc as any).tick(new Date(at)) };
  }

  test("a missed backup runs through the queue; a client seen only before the restart is waited for", async () => {
    const { svc, call, tick } = await setup();
    // Runs are recorded with the real time, so the made-up gap is in the past.
    const day = 24 * HOUR;
    const base = Math.floor(Date.now() / day) * day - 3 * day;
    svc.db.setValue("client:laptop", { at: Date.now() }); // "last seen" from the process before this one
    expect(svc.clients.state("laptop").online).toBe(true);
    expect(svc.clients.isHere("laptop")).toBe(false);
    svc.scheduler.start(new Date(base));
    tick(base + MIN);
    tick(base + day);
    tick(base + day + MIN);
    expect(svc.db.list()).toEqual([]);
    tick(base + day + 2 * MIN);
    const runs = (await call("GET", "/api/runs?trigger=schedule")).body.runs;
    expect(runs.map((r: any) => [r.source, r.trigger.startsWith("schedule:missed ")])).toEqual([["docs", true]]);
    svc.clients.touch("laptop");
    expect(svc.clients.isHere("laptop")).toBe(true);
    tick(base + day + 3 * MIN);
    expect(svc.db.list({ source: "lap" }).length).toBe(1);
  });

  test("power cut during a run: repeated once after the start, past the lock it left; cancelled and manual ones are not", async () => {
    const { dir, svc } = await setup();
    const docs = svc.db.start("backup", "main", "docs", "schedule");
    svc.db.markRunning(docs);
    const manual = svc.db.start("check", "main", null, "api:admin");
    const again = svc.db.start("backup", "main", "lap", "schedule:repeat 1");
    const stopped = svc.db.start("backup", "main", "lap", "schedule");
    svc.db.markCancelling(stopped);
    // What a prune of the server left: an exclusive lock with its id, the pid now belongs to another process.
    (svc as any).startScheduler();
    clearTimeout((svc as any).timer);
    const repo = await Repository.open(new LocalBackend(join(dir, "repo")), "x");
    const left = { time: new Date().toISOString(), exclusive: true, host: hostname(), pid: 1, what: "prune" };
    await repo.putSealedAt("locks/00112233445566778899aabbccddeeff", { ...left, owner: "another server" });
    await expect(Lock.acquire(repo, false, "x")).rejects.toThrow("busy");
    await repo.backend.delete("locks/00112233445566778899aabbccddeeff");
    await repo.putSealedAt("locks/00112233445566778899aabbccddeeff", { ...left, owner: svc.db.getValue("lock-owner") });

    const boot = async () => {
      const path = join(dir, "config.json");
      const next = new Service(await loadConfig(path), () => {}, new RunsDb(join(dir, "runs.sqlite")), new ConfigStore(path));
      opened.push({ svc: next });
      next.scheduler.start(new Date());
      (next as any).scheduler.settleUntil = 0;
      (next as any).scheduler.runMissed(new Date());
      await Promise.all((next as any).jobs);
      return next;
    };
    const next = await boot();
    for (const id of [docs, manual, again, stopped]) expect(next.db.get(id)!.status).toBe("interrupted");
    expect(next.db.list({ limit: 1 })[0]).toMatchObject({ source: "docs", trigger: `schedule:repeat ${docs}`, status: "ok" });
    expect(next.db.count()).toBe(5);
    expect(await repo.backend.list("locks")).toEqual([]);
    await repo.close();

    // Cut off while it is repeated: not a third time.
    next.db.start("backup", "main", "docs", `schedule:repeat ${docs}`);
    expect((await boot()).db.count()).toBe(6);
  });

  test("the server is stopped during a scheduled run: noted for the next start; one somebody cancelled is not", async () => {
    const { dir, svc } = await setup();
    const a = svc.runBackup("docs", "schedule");
    const b = svc.runCheck("main", "schedule");
    svc.cancel(b.runId);
    await svc.stop();
    opened.splice(opened.findIndex((x) => x.svc === svc), 1);
    const db = new RunsDb(join(dir, "runs.sqlite"));
    expect([db.get(a.runId)!.status, db.get(a.runId)!.summary]).toEqual(["interrupted", "server stopped"]);
    expect(db.getValue<number[]>("scheduler:cut-off")).toEqual([a.runId]);
    db.close();
  });

  test("settings: catching up is on by default; only Off is written", async () => {
    const { call, onDisk, svc } = await setup();
    expect((await call("GET", "/api/settings")).body).toMatchObject({ catchUp: true, heartbeat: null });
    expect((await call("PUT", "/api/settings", { catchUp: false })).body.catchUp).toBe(false);
    expect([(await onDisk()).catchUp, svc.cfg.catchUp]).toEqual([false, false]);
    await call("PUT", "/api/settings", { catchUp: true });
    expect((await onDisk()).catchUp).toBeUndefined();
  });

  test("heartbeat: called every N minutes, tried again each minute after a failure, the address is never shown", async () => {
    const { dir, svc, call, logs, onDisk, x, tick } = await setup();
    const hits: string[] = [];
    let answer = () => new Response("OK");
    x.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (hits.push(`${r.method} ${new URL(r.url).pathname}`), answer()) });
    const url = `http://127.0.0.1:${x.server.port}/ping/s3cret-uuid?key=hush`;
    const seen: string[] = [];
    const api = async (...a: Parameters<typeof call>) => {
      const r = await call(...a);
      seen.push(r.text);
      return r;
    };

    for (const bad of [{ url: "ftp://x/y" }, { url: "nope" }, {}, { url, everyMinutes: 0 }, { url, everyMinutes: 1.5 }]) expect((await api("PUT", "/api/settings", { heartbeat: bad })).status).toBe(400);
    expect((await readdir(dir)).filter((f) => f.startsWith("heartbeat-"))).toEqual([]);
    expect((await api("POST", "/api/settings/heartbeat-test", { url })).body).toMatchObject({ ok: true, status: 200 });
    const s = (await api("PUT", "/api/settings", { heartbeat: { url, everyMinutes: 3 } })).body;
    expect(s.heartbeat).toMatchObject({ address: `http://127.0.0.1:${x.server.port}/•••`, everyMinutes: 3, onlyWhenHealthy: false, last: null });
    expect(hits.splice(0)).toEqual(["GET /ping/s3cret-uuid"]);

    const t0 = Math.floor(Date.now() / MIN) * MIN;
    const beat = async (minute: number) => {
      tick(t0 + minute * MIN + 50);
      await (svc.heartbeat as any).inFlight;
      return hits.splice(0).length;
    };
    expect([await beat(0), await beat(1), await beat(2), await beat(3), await beat(4)]).toEqual([1, 0, 0, 1, 0]);
    answer = () => new Response("no such check s3cret-uuid", { status: 404 });
    expect([await beat(6), await beat(7)]).toEqual([1, 1]);
    const bad = (await api("GET", "/api/settings")).body.heartbeat;
    expect(bad.last).toMatchObject({ ok: false, status: 404, error: "HTTP 404" });
    expect(Date.parse(bad.lastOk)).toBe(t0 + 3 * MIN + 50);
    answer = () => Response.redirect("http://127.0.0.1:1/elsewhere", 302);
    expect((await api("POST", "/api/settings/heartbeat-test", {})).body.error).toContain("redirect");
    hits.length = 0;
    answer = () => new Response("OK");
    expect([await beat(8), await beat(9)]).toEqual([1, 0]);
    // Saved without an address: the old one stays.
    expect((await api("PUT", "/api/settings", { heartbeat: { everyMinutes: 1 } })).body.heartbeat).toMatchObject({ everyMinutes: 1, last: { ok: true } });

    await x.server.stop(true);
    x.server = undefined;
    expect(await beat(10)).toBe(0);
    expect((await api("GET", "/api/settings")).body.heartbeat.last.ok).toBe(false);
    expect((await onDisk()).heartbeat.urlFile).toMatch(/heartbeat-[0-9a-f]{12}\.secret$/);
    seen.push(JSON.stringify(await onDisk()), logs.join("\n"));
    expect(logs.filter((l) => l.startsWith("heartbeat")).length).toBe(3); // broke, works again, broke
    for (const text of seen) for (const secret of ["s3cret", "hush"]) expect(text).not.toContain(secret);

    expect((await api("PUT", "/api/settings", { heartbeat: null })).body.heartbeat).toBeNull();
    expect((await readdir(dir)).filter((f) => f.startsWith("heartbeat-"))).toEqual([]);
    expect((await onDisk()).heartbeat).toBeUndefined();
  });

  test("heartbeat: no answer ends at the timeout; held back while a source is failing", async () => {
    const { dir, svc, call, x, tick } = await setup();
    let hang = true;
    let hits = 0;
    x.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits++, hang ? new Promise<Response>(() => {}) : new Response("OK")) });
    svc.heartbeat.timeoutMs = 100;
    await call("PUT", "/api/settings", { heartbeat: { url: `http://127.0.0.1:${x.server.port}/p`, everyMinutes: 1, onlyWhenHealthy: true } });
    const t0 = Math.floor(Date.now() / MIN) * MIN;
    const beat = async (m: number) => (tick(t0 + m * MIN), await (svc.heartbeat as any).inFlight, (await call("GET", "/api/settings")).body.heartbeat);
    expect((await beat(0)).last.error).toBe("No answer in 0.1 s");
    hang = false;
    expect((await beat(1)).last.ok).toBe(true);
    const src = svc.cfg.sources.docs!.path;
    svc.cfg.sources.docs!.path = join(dir, "gone");
    await svc.runBackup("docs", "api:admin").done;
    const n = hits;
    expect((await beat(2)).heldSince).toBe(new Date(t0 + 2 * MIN).toISOString());
    expect(hits).toBe(n);
    svc.cfg.sources.docs!.path = src;
    expect((await svc.runBackup("docs", "api:admin").done).status).toBe("ok");
    expect((await beat(3)).heldSince).toBeNull();
    expect(hits).toBe(n + 1);
  });
});
