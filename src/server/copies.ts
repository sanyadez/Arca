/**
 * The second copy of a repository (docs/copies.md): what is remembered between runs, and what the pages show.
 * The copying itself is src/core/copy.ts; the run is Service.runCopy.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type CopyPlan, type CopySelection, originKey, originOf, planCopy } from "../core/copy";
import type { Repository } from "../core/repo";
import type { CopyConf } from "./config";
import type { RunsDb } from "./db";

/** Everything copied from A to B so far: origin → snapshot in B. What was removed from B on purpose is not copied again. */
const copiedKey = (from: Repository, to: Repository) => `copied:${from.id}:${to.id}`;
const copied = (db: RunsDb, from: Repository, to: Repository) => db.getValue<Record<string, string>>(copiedKey(from, to)) ?? {};

/**
 * What the settings select, and what not to copy again. A copy whose snapshot file in B is damaged does not count: it is
 * made anew. Call after listSnapshots of both.
 */
export async function copySelection(db: RunsDb, c: Omit<CopyConf, "to">, from: Repository, to: Repository): Promise<CopySelection> {
  await to.listSnapshots();
  const skip = new Set(Object.entries(copied(db, from, to)).filter(([, id]) => !to.unreadable.has(id)).map(([k]) => k));
  return { sources: c.sources, since: c.since, retention: c.retention, skip };
}

export function noteCopied(db: RunsDb, from: Repository, to: Repository, key: string, id: string) {
  db.setValue(copiedKey(from, to), { ...copied(db, from, to), [key]: id });
}

/** After a run: take in copies made otherwise (the CLI), drop what A does not have any more. */
export async function tidyCopied(db: RunsDb, from: Repository, to: Repository) {
  const have = copied(db, from, to);
  for (const x of await to.listSnapshots()) if (x.snapshot.origin) have[originKey(x.snapshot.origin)] = x.id;
  const inA = new Set((await from.listSnapshots()).map((x) => originKey(originOf(from.id, x))));
  db.setValue(copiedKey(from, to), Object.fromEntries(Object.entries(have).filter(([k]) => inA.has(k))));
}

/** Damaged snapshot files forgotten in B may be copied again: they were removed for the damage, not for the space. */
export function forgetCopied(db: RunsDb, from: Repository, to: Repository, ids: string[]) {
  const have = copied(db, from, to);
  const left = Object.entries(have).filter(([, id]) => !ids.includes(id));
  if (left.length !== Object.keys(have).length) db.setValue(copiedKey(from, to), Object.fromEntries(left));
}

export async function plan(db: RunsDb, c: Omit<CopyConf, "to">, from: Repository, to: Repository): Promise<CopyPlan> {
  const sel = await copySelection(db, c, from, to);
  return planCopy({ id: from.id, snapshots: await from.listSnapshots() }, { id: to.id, snapshots: await to.listSnapshots() }, sel);
}

/** What the card of a repository shows; computed after every job on either side. */
export interface CopyState {
  to: string;
  /** Snapshots selected and not copied yet. */
  behind: number;
  /** Copies in the target now. */
  copies: number;
  /** Time of the newest copied snapshot. */
  newest: string | null;
  at: string;
}

/** Both on one disk or one server: such a copy dies together with the first one. Null when nothing can be told. */
export function samePlace(a: string, b: string): "disk" | "host" | null {
  const local = (u: string) => (u.startsWith("local:") ? u.slice(6) : isAbsolute(u) ? u : null);
  const [pa, pb] = [local(a), local(b)];
  if (pa !== null && pb !== null) {
    try {
      return statSync(pa).dev === statSync(pb).dev ? "disk" : null;
    } catch {
      return null;
    }
  }
  if (pa !== null || pb !== null) return null;
  try {
    const host = (u: string) => new URL(u.replace(/^[a-z0-9+]+:/, "http:")).hostname;
    return host(a) === host(b) ? "host" : null;
  } catch {
    return null;
  }
}
