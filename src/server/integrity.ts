/**
 * What the last check of a repository found, and what has been done about it since: which unreadable snapshots were
 * forgotten, whether the index was repaired, which affected sources were backed up again. The web UI turns this
 * into the "What to do" steps; prune stays paused until a check comes back without errors.
 */
import type { CheckProblem, CheckResult, RepairResult } from "../core/maintenance";
import type { RunsDb } from "./db";

/** Kept per repository (kv `check:<repo>`), replaced by every check. */
export interface CheckRecord {
  runId: number;
  at: string;
  readData: number;
  result: CheckResult;
  forgotten: Record<string, { at: string; by: string }>;
  repaired?: { at: string; by: string; runId: number; result: RepairResult };
}

const key = (repo: string) => `check:${repo}`;
/** How many affected snapshots a problem keeps (the count stays exact). */
const AFFECTED_MAX = 50;

/** Problems that repairIndex deals with (the data is gone or damaged, the index still promises it). */
const REPAIRABLE = new Set<CheckProblem["kind"]>(["pack-missing", "pack-damaged", "pack-header-mismatch", "blob-auth-failed"]);
/** Problems whose files a new backup brings back. */
const DATA = new Set<CheckProblem["kind"]>([...REPAIRABLE, "blob-not-in-index", "tree-unreadable"]);

export function saveCheck(db: RunsDb, repo: string, runId: number, readData: number, c: CheckResult) {
  const result: CheckResult = {
    ...c,
    problems: c.problems.map((p) => ({ ...p, affected: p.affected.slice(0, AFFECTED_MAX), affectedCount: p.affected.length }) as CheckProblem),
  };
  db.setValue(key(repo), { runId, at: new Date().toISOString(), readData, result, forgotten: {} } satisfies CheckRecord);
  checkDamage(db, repo, runId, readData, c);
}

export const loadCheck = (db: RunsDb, repo: string) => db.getValue<CheckRecord>(key(repo));

export function noteForgotten(db: RunsDb, repo: string, ids: string[], by: string) {
  const r = loadCheck(db, repo);
  if (!r) return;
  const at = new Date().toISOString();
  for (const id of ids) r.forgotten[id] = { at, by };
  db.setValue(key(repo), r);
}

export function noteRepaired(db: RunsDb, repo: string, runId: number, by: string, result: RepairResult) {
  const r = loadCheck(db, repo);
  if (!r) return;
  r.repaired = { at: new Date().toISOString(), by, runId, result };
  db.setValue(key(repo), r);
}

/**
 * Damaged data found by reading it (a check that read data, a restore test). Unlike other check errors, a later
 * Quick check or Read 10% cannot clear it, as they do not read all the data: only a clean Read all does.
 */
export interface DamageRecord {
  at: string;
  by: "check" | "restore-test";
  runId: number;
  text: string;
}
const damageKey = (repo: string) => `damage:${repo}`;
/** Problems a check finds only by reading the data. */
const READ_ONLY = new Set<CheckProblem["kind"]>(["pack-damaged", "pack-header-mismatch", "blob-auth-failed"]);

export const loadDamage = (db: RunsDb, repo: string) => db.getValue<DamageRecord>(damageKey(repo));
export function noteDamage(db: RunsDb, repo: string, d: DamageRecord) {
  db.setValue(damageKey(repo), d);
}

/** After a check: damage it found by reading is remembered; a clean check that read all data clears it. */
function checkDamage(db: RunsDb, repo: string, runId: number, readData: number, c: CheckResult) {
  const bad = c.problems.filter((p) => p.severity === "error" && READ_ONLY.has(p.kind)).length;
  if (readData > 0 && bad) noteDamage(db, repo, { at: new Date().toISOString(), by: "check", runId, text: `check #${runId} found damaged data` });
  else if (readData >= 1 && !c.errors.length) db.deleteValue(damageKey(repo));
}

/** Why prune must not run now, or null. */
export function prunePause(db: RunsDb, repo: string): string | null {
  const r = loadCheck(db, repo);
  if (r?.result.errors.length)
    return `Prune is paused until a clean check: check #${r.runId} found ${r.result.errors.length} error${r.result.errors.length === 1 ? "" : "s"}. Follow its steps, then check again`;
  const d = loadDamage(db, repo);
  if (d) return `Prune is paused until a clean Read all check: ${d.text}. Quick and Read 10% checks do not read all the data`;
  return null;
}

/** A run that counts as done: a backup of the source that finished (ok or with warnings) after `since`. */
function backedUp(db: RunsDb, source: string, since: string) {
  const run = db.list({ kind: "backup", source, status: "ok,warning", since, limit: 1 })[0];
  return run ? { at: run.finished ?? run.started, by: run.trigger, runId: run.id } : null;
}

type Done = { at: string; by: string; runId?: number } | null;

/** The last check with each problem's state and the steps to take, in order. Null when there is no check yet. */
export function integrityView(db: RunsDb, repo: string, sources: string[]) {
  const r = loadCheck(db, repo);
  if (!r) return null;
  const c = r.result;
  const configured = new Set(sources);
  const repaired = r.repaired && r.repaired.at > r.at ? r.repaired : undefined;
  const after = repaired?.at ?? r.at;
  const sourcesOf = (p: CheckProblem) => [...new Set(p.affected.map((a) => a.source))].filter((s) => configured.has(s));

  const problems = c.problems.map((p) => {
    let resolved: (Done & { how: string }) | null = null;
    if (p.kind === "snapshot-unreadable" && p.snapshot && r.forgotten[p.snapshot]) resolved = { how: "forgotten", ...r.forgotten[p.snapshot]! };
    else if (DATA.has(p.kind) && (!REPAIRABLE.has(p.kind) || repaired)) {
      const src = sourcesOf(p);
      const runs = src.map((s) => backedUp(db, s, after));
      if (src.length && runs.every(Boolean)) {
        const last = runs.sort((a, b) => b!.at.localeCompare(a!.at))[0]!;
        resolved = { how: "backed-up", ...last };
      }
    }
    return { ...p, affectedCount: (p as CheckProblem & { affectedCount?: number }).affectedCount ?? p.affected.length, resolved };
  });

  const steps: { id: "forget" | "repair" | "backup" | "check"; snapshots?: string[]; sources?: string[]; done: Done }[] = [];
  const unreadable = problems.filter((p) => p.kind === "snapshot-unreadable");
  if (unreadable.length) {
    const last = unreadable.map((p) => p.resolved).sort((a, b) => (b?.at ?? "").localeCompare(a?.at ?? ""))[0];
    steps.push({ id: "forget", snapshots: unreadable.map((p) => p.snapshot!), done: unreadable.every((p) => p.resolved) ? last! : null });
  }
  if (problems.some((p) => REPAIRABLE.has(p.kind))) steps.push({ id: "repair", done: repaired ? { at: repaired.at, by: repaired.by, runId: repaired.runId } : null });
  const toBackUp = [...new Set(problems.filter((p) => DATA.has(p.kind)).flatMap(sourcesOf))];
  if (toBackUp.length) {
    const runs = toBackUp.map((s) => backedUp(db, s, after));
    const ready = !steps.some((s) => s.id === "repair" && !s.done);
    steps.push({ id: "backup", sources: toBackUp, done: ready && runs.every(Boolean) ? runs.sort((a, b) => b!.at.localeCompare(a!.at))[0]! : null });
  }
  if (c.errors.length) steps.push({ id: "check", done: null });

  const count = (k: CheckProblem["kind"]) => problems.filter((p) => p.kind === k).length;
  return {
    runId: r.runId,
    at: r.at,
    readData: r.readData,
    errors: c.errors.length,
    warnings: c.warnings.length,
    totals: {
      snapshots: c.snapshots,
      unreadable: count("snapshot-unreadable"),
      damagedSnapshots: Object.keys(c.damaged).length,
      packs: c.packs,
      missingPacks: count("pack-missing"),
      damagedPacks: count("pack-damaged") + count("pack-header-mismatch"),
      extraPacks: count("pack-unreferenced"),
      packsRead: c.packsRead,
      bytesRead: c.bytesRead,
      blobs: c.blobs,
      badBlobs: c.badBlobs.length,
    },
    problems,
    steps,
    prunePaused: prunePause(db, repo) !== null,
  };
}

/**
 * Marks for the snapshot list: unreadable snapshot files (with why and how big) and readable snapshots with damaged
 * files, as the last check of each repository found them. Forgotten ones are left out.
 */
export function snapshotMarks(db: RunsDb, repos: string[], sources: string[]) {
  return Object.fromEntries(
    repos.map((repo) => {
      const v = integrityView(db, repo, sources);
      if (!v) return [repo, null];
      const unreadable = v.problems
        .filter((p) => p.kind === "snapshot-unreadable" && !p.resolved)
        .map((p) => ({ id: p.snapshot!, reason: p.reason ?? "", size: p.size ?? null, wrongKey: /does not decrypt/.test(p.reason ?? "") }));
      // Per damaged snapshot: the files that lose data, and the first problem that explains it.
      const damaged: Record<string, { files: number; kind: string; pack?: string; example: string }> = {};
      for (const p of v.problems)
        if (!p.resolved)
          for (const a of p.affected) {
            const d = damaged[a.snapshot];
            if (d) d.files += a.files;
            else damaged[a.snapshot] = { files: a.files, kind: p.kind, pack: p.pack, example: a.example };
          }
      return [repo, { runId: v.runId, at: v.at, readData: v.readData, errors: v.errors, prunePaused: v.prunePaused, problems: v.problems.filter((p) => !p.resolved).length, unreadable, damaged }];
    }),
  );
}
