/**
 * The scheduler's clock: which runs are due in this minute, and which were missed while the server was off, asleep
 * or its clock jumped forward. A scheduled run the server did not live to finish is started once more. Every minute of the wall clock is handled once, also when the clock is set back.
 * The time comes in as an argument, so tests need no real waiting.
 */
import type { Cron } from "./cron";

export interface Job {
  kind: "backup" | "prune" | "check" | "restore-test" | "copy";
  name: string;
}

interface Host {
  db: { getValue<T>(k: string): T | null; setValue(k: string, v: unknown): void };
  log(m: string): void;
  cron(expr: string): Cron;
  /** Is catching up turned on? */
  catchUp(): boolean;
  /** Everything scheduled for this minute. */
  due(d: Date): Job[];
  /** What may be caught up: "backup:<source>", "check:<repo>" or "copy:<repo>" → its schedule. */
  schedules(): Map<string, string>;
  /** Is it running now, or has a run started since (ISO time)? */
  ranSince(job: Job, since: string): boolean;
  /** Scheduled runs that were queued or running when the server stopped or died, not looked at yet. */
  cutOff(): (Job & { id: number; at: string })[];
  clearCutOff(): void;
  /** Is it running now, or has a run started after the one with this id? */
  ranAfter(job: Job, id: number): boolean;
  /** Can it start now? False for a source on a client that has not called in yet. */
  ready(job: Job): boolean;
  run(job: Job, trigger: string): void;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** After a start or a wake-up the network, disks and clients get this long before missed runs start. */
export const SETTLE_MS = 90_000;
/** How far back a missed time is looked for. */
const MAX_GAP = 366 * DAY;

const TICK = "scheduler:last-tick";
const KNOWN = "scheduler:schedules";
const PENDING = "scheduler:missed";

/** A missed run that has not started yet: when it should have, and the schedule that said so. */
interface Missed {
  at: string;
  schedule: string;
  /** The run that was cut off: this one is started in its place. */
  cut?: number;
}

/** Trigger of a caught-up run; the filter "schedule" finds it too. */
export const missedTrigger = (at: string) => `schedule:missed ${at}`;
/** Trigger of a run started again after the server went down during it. Never repeated itself. */
export const repeatTrigger = (id: number) => `schedule:repeat ${id}`;

export class Scheduler {
  private settleUntil = 0;
  private held = false;

  constructor(private host: Host) {}

  /** When the process starts: the minutes since the last tick, this one included, went by without us. */
  start(now: Date) {
    const minute = floor(now);
    const last = this.lastTick;
    this.takeCutOff();
    // After the cut-off ones: if its next time passed as well, one run makes up for both.
    if (last !== null && minute > last) this.miss(last + MINUTE, minute, now);
    // Waiting since before the restart: they get the same pause.
    if (Object.keys(this.pending).length) this.settleUntil = now.getTime() + SETTLE_MS;
    if (last === null || minute > last || last - minute >= DAY) this.host.db.setValue(TICK, minute);
    this.remember();
  }

  /** Once a minute. */
  tick(now: Date) {
    const minute = floor(now);
    const last = this.lastTick;
    // Set back: these minutes were handled already. A day or more: the old clock was wrong, so start from the new one.
    const back = last !== null && minute <= last && last - minute < DAY;
    if (back && last - minute >= MINUTE && !this.held) this.host.log(`the clock went back: schedules wait until ${new Date(last).toISOString()}`);
    this.held = back && last - minute >= MINUTE;
    if (!back) {
      if (last !== null && minute - last > MINUTE) this.miss(last + MINUTE, minute - MINUTE, now);
      this.host.db.setValue(TICK, minute);
      this.runDue(now, minute);
    }
    this.remember();
    this.runMissed(now);
  }

  private runDue(now: Date, minute: number) {
    const schedules = this.host.schedules();
    const pending = this.pending;
    const before = JSON.stringify(pending);
    for (const job of this.host.due(now)) {
      const key = `${job.kind}:${job.name}`;
      // Just started or woken up: a client that is not back yet gets the time to call in, not a failed run.
      if (this.host.catchUp() && now.getTime() < this.settleUntil && schedules.has(key) && !this.host.ready(job)) {
        pending[key] = { at: new Date(minute).toISOString(), schedule: schedules.get(key)! };
        continue;
      }
      delete pending[key]; // this run makes up for the missed one
      this.launch(job, "schedule");
    }
    if (JSON.stringify(pending) !== before) this.host.db.setValue(PENDING, pending);
  }

  /** Runs cut off when the server went down wait like the missed ones. */
  private takeCutOff() {
    const cut = this.host.cutOff();
    if (cut.length && this.host.catchUp()) {
      const schedules = this.host.schedules();
      const pending = this.pending;
      for (const { id, at, ...job } of cut) {
        const key = `${job.kind}:${job.name}`;
        const schedule = schedules.get(key);
        if (schedule) pending[key] = { at, schedule, cut: id };
      }
      this.host.db.setValue(PENDING, pending);
      this.host.log(`cut off when the server stopped: ${cut.map((c) => `${c.kind} ${c.name} (#${c.id})`).join(", ")}`);
    }
    this.host.clearCutOff();
  }

  /** Remember what was due in these minutes (both included): each job once, with the last time it missed. */
  private miss(from: number, to: number, now: Date) {
    if (!this.host.catchUp()) return;
    const known = this.host.db.getValue<Record<string, string>>(KNOWN) ?? {};
    const pending = this.pending;
    const found: string[] = [];
    for (const [key, schedule] of this.host.schedules()) {
      if (known[key] !== schedule) continue; // added or rescheduled meanwhile: nothing was promised for then
      const at = this.host.cron(schedule).last(new Date(Math.max(from, to - MAX_GAP)), new Date(to))?.toISOString();
      if (!at || this.host.ranSince(jobOf(key), at)) continue;
      pending[key] = { at, schedule };
      found.push(`${key.replace(":", " ")} (${at})`);
    }
    this.settleUntil = now.getTime() + SETTLE_MS;
    if (!found.length) return;
    this.host.db.setValue(PENDING, pending);
    this.host.log(`missed since ${new Date(from - MINUTE).toISOString()}: ${found.join(", ")}`);
  }

  private runMissed(now: Date) {
    const pending = this.pending;
    const keys = Object.keys(pending);
    if (!keys.length) return;
    if (this.settleUntil - now.getTime() > SETTLE_MS) this.settleUntil = now.getTime() + SETTLE_MS; // the clock went back
    if (now.getTime() < this.settleUntil) return;
    const schedules = this.host.schedules();
    for (const key of keys.sort((a, b) => Number(!a.startsWith("backup:")) - Number(!b.startsWith("backup:")) || pending[a]!.at.localeCompare(pending[b]!.at))) {
      const { at, schedule, cut } = pending[key]!;
      const job = jobOf(key);
      const stale = !this.host.catchUp() || schedules.get(key) !== schedule || (cut ? this.host.ranAfter(job, cut) : this.host.ranSince(job, at));
      if (!stale && !this.host.ready(job)) continue; // its client is away: when it calls in, or the next scheduled time
      delete pending[key];
      this.host.db.setValue(PENDING, pending); // before the start: a crash must not repeat it for ever
      if (!stale) this.launch(job, cut ? repeatTrigger(cut) : missedTrigger(at));
    }
  }

  private launch(job: Job, trigger: string) {
    try {
      this.host.run(job, trigger);
    } catch (e: any) {
      this.host.log(`scheduler: ${job.kind} ${job.name}: ${e?.message ?? e}`);
    }
  }

  /** The schedules as of now, to tell later which of them were there before a gap. */
  private remember() {
    const now = Object.fromEntries(this.host.schedules());
    if (JSON.stringify(this.host.db.getValue(KNOWN)) !== JSON.stringify(now)) this.host.db.setValue(KNOWN, now);
  }

  private get lastTick() {
    return this.host.db.getValue<number>(TICK);
  }

  private get pending() {
    return this.host.db.getValue<Record<string, Missed>>(PENDING) ?? {};
  }
}

const floor = (d: Date) => Math.floor(d.getTime() / MINUTE) * MINUTE;

function jobOf(key: string): Job {
  const i = key.indexOf(":");
  return { kind: key.slice(0, i) as Job["kind"], name: key.slice(i + 1) };
}
