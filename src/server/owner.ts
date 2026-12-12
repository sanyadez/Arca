// What a token with an owner may read: its owner's sources, their snapshots and their runs. Admin tokens and tokens
// without an owner read everything. One place for it, so the routes and the MCP tools cannot drift apart.
import type { TokenConf } from "./config";
import { HttpError, type Service } from "./service";

/** The owner a token is limited to, or undefined when it reads everything. */
export function ownerFilter(who: TokenConf): string | undefined {
  return who.scopes.includes("admin") ? undefined : who.owner;
}

/** Names of the sources an owner's token sees (a source without an owner belongs to "default", as its snapshots). */
export function ownSources(svc: Service, owner: string): Set<string> {
  return new Set(Object.entries(svc.cfg.sources).filter(([, s]) => (s.owner ?? "default") === owner).map(([n]) => n));
}

/** 404, the same as for an unknown source, when the source is someone else's. */
export function assertOwnSource(svc: Service, name: string, owner: string | undefined) {
  if (owner && !ownSources(svc, owner).has(name)) throw new HttpError(404, `Unknown source: ${name}`);
}

/** The full id of a snapshot the owner may read ("latest" is the latest of theirs); 404 for anyone else's. */
export async function ownSnapshot(svc: Service, repo: string, ref: string, owner: string | undefined): Promise<string> {
  if (!owner) return ref;
  const r = await svc.repo(repo);
  try {
    return (await r.findSnapshot(ref, (s) => s.owner === owner)).id;
  } catch (e: any) {
    throw new HttpError(404, e?.message ?? String(e));
  }
}

/** Runs an owner's token sees: those of their sources and those the token started itself (a restore has no source). */
export function runScope(svc: Service, who: TokenConf): { sources: string[]; triggers: string[] } | undefined {
  const owner = ownerFilter(who);
  return owner ? { sources: [...ownSources(svc, owner)], triggers: [`api:${who.name}`, `mcp:${who.name}`] } : undefined;
}

export function runVisible(svc: Service, run: { source?: string | null; trigger?: string }, who: TokenConf): boolean {
  const v = runScope(svc, who);
  return !v || (!!run.source && v.sources.includes(run.source)) || (!!run.trigger && v.triggers.includes(run.trigger));
}

export function assertRunVisible<T extends { source?: string | null; trigger?: string }>(svc: Service, run: T | null | undefined, who: TokenConf): T {
  if (!run || !runVisible(svc, run, who)) throw new HttpError(404, "Run not found");
  return run;
}

/**
 * Before a route runs for an owner's token: a source in the path must be theirs, a snapshot in the path (and in
 * ?against=) must be theirs and becomes its full id, a run in the path must be visible to them.
 */
export async function limitRoute(svc: Service, who: TokenConf, pattern: string, p: Record<string, string | undefined>, url: URL) {
  const owner = ownerFilter(who);
  if (!owner) return;
  if (pattern.startsWith("/api/sources/:name")) assertOwnSource(svc, p.name!, owner);
  if (pattern.startsWith("/api/repos/:name/snapshots/:id")) p.id = await ownSnapshot(svc, p.name!, p.id!, owner);
  if (pattern.startsWith("/api/runs/:id")) assertRunVisible(svc, svc.db.get(Number(p.id)), who);
  const against = url.searchParams.get("against");
  if (against && p.name) url.searchParams.set("against", await ownSnapshot(svc, p.name, against, owner));
}
