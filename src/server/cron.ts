/**
 * 5-field cron schedule (min hour day month weekday) in the process's local time, plus @hourly,
 * @daily, @weekly, @monthly, @yearly. As in classic cron: if both day of month and day of week
 * are restricted, either one matches.
 *
 * When the clocks change, a schedule with a set hour still runs once that day: a time the change skips runs in
 * the first minute after it, a time that comes twice runs the first time. Schedules with * in the hour just follow
 * the clock.
 */

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  set: Set<number>;
  any: boolean;
}

/** A schedule that cannot be parsed; `reason`, `field` and `value` let the web UI say it in the reader's language. */
export class CronError extends Error {
  constructor(
    message: string,
    readonly reason: "fields" | "value" | "step" | "range",
    readonly value: string,
    readonly field?: "minute" | "hour" | "day" | "month" | "weekday",
    readonly min?: number,
    readonly max?: number,
  ) {
    super(message);
  }
}

type FieldName = NonNullable<CronError["field"]>;

function parseField(field: FieldName, src: string, min: number, max: number, names?: string[], nameBase = 0): Field {
  const set = new Set<number>();
  const val = (s: string) => {
    const i = names?.indexOf(s.toLowerCase()) ?? -1;
    const n = i >= 0 ? i + nameBase : Number(s);
    if (!Number.isInteger(n) || n < min || n > max) throw new CronError(`Invalid value "${s}" in schedule (${field}: ${min}–${max})`, "value", s, field, min, max);
    return n;
  };
  for (const part of src.split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS === undefined ? 1 : Number(stepS);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`Invalid step "${stepS}" in schedule`, "step", String(stepS), field);
    let lo: number, hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range!.includes("-")) {
      const [a, b] = range!.split("-");
      [lo, hi] = [val(a!), val(b!)];
      if (lo > hi) throw new CronError(`Invalid range "${range}" in schedule`, "range", String(range), field);
    } else {
      lo = val(range!);
      hi = stepS === undefined ? lo : max;
    }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set, any: src === "*" };
}

export class Cron {
  private f: Field[];
  /** The hour is * or a step of it: such a schedule follows the clock when it changes. */
  private everyHour: boolean;
  constructor(readonly expr: string) {
    const e = ALIASES[expr.trim().toLowerCase()] ?? expr.trim();
    const parts = e.split(/\s+/);
    if (parts.length !== 5) throw new CronError(`Schedule must have 5 fields: "${expr}"`, "fields", expr);
    const dow = parseField("weekday", parts[4]!, 0, 7, DAYS);
    if (dow.set.delete(7)) dow.set.add(0);
    this.f = [
      parseField("minute", parts[0]!, 0, 59),
      parseField("hour", parts[1]!, 0, 23),
      parseField("day", parts[2]!, 1, 31),
      parseField("month", parts[3]!, 1, 12, MONTHS, 1),
      dow,
    ];
    this.everyHour = parts[1]!.startsWith("*");
  }

  matches(d: Date): boolean {
    if (this.matchesClock(d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay())) return this.everyHour || !isRepeated(d);
    if (this.everyHour || d.getMinutes() % 30) return false;
    // The first minute after the clocks went forward: the skipped times count as this one.
    const skipped = d.getTimezoneOffset() - new Date(d.getTime() - 60_000).getTimezoneOffset();
    for (let k = 1; k <= -skipped; k++) {
      const c = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes() - k));
      if (this.matchesClock(c.getUTCMinutes(), c.getUTCHours(), c.getUTCDate(), c.getUTCMonth() + 1, c.getUTCDay())) return true;
    }
    return false;
  }

  private matchesClock(minute: number, hour: number, day: number, month: number, weekday: number): boolean {
    const [mi, h, dom, mon, dow] = this.f as [Field, Field, Field, Field, Field];
    if (!mi.set.has(minute) || !h.set.has(hour) || !mon.set.has(month)) return false;
    const domOk = dom.set.has(day);
    const dowOk = dow.set.has(weekday);
    if (dom.any || dow.any) return domOk && dowOk;
    return domOk || dowOk;
  }

  /** Next matching minute after `from`; null if there is none within ~4 years. */
  next(from = new Date()): Date | null {
    const d = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
    for (let i = 0; i < 4 * 366 * 24 * 60; i++) {
      if (this.matches(d)) return d;
      d.setTime(d.getTime() + 60_000);
    }
    return null;
  }

  /** The last matching minute from `from` to `to`, both included; null if there is none. */
  last(from: Date, to: Date): Date | null {
    const d = new Date(Math.floor(to.getTime() / 60_000) * 60_000);
    for (; d >= from; d.setTime(d.getTime() - 60_000)) if (this.matches(d)) return d;
    return null;
  }
}

/** Has the clock shown this time already (the hour after the clocks went back)? */
function isRepeated(d: Date): boolean {
  const back = d.getTimezoneOffset() - new Date(d.getTime() - 3_600_000).getTimezoneOffset();
  if (back <= 0) return false;
  const before = new Date(d.getTime() - back * 60_000);
  return before.getHours() === d.getHours() && before.getMinutes() === d.getMinutes();
}
