/**
 * Repository locks: files `locks/<random id>`. Shared for backup/restore/check,
 * exclusive for prune (it deletes packs, so nobody else may write meanwhile).
 * A lock is refreshed every 5 min; one older than 30 min is considered abandoned (the process died).
 */
import { NotFoundError } from "../backends/types";
import { hostname } from "node:os";
import { randomHex } from "./crypto";
import type { Repository } from "./repo";

export const STALE_MS = 30 * 60 * 1000;
const REFRESH_MS = 5 * 60 * 1000;

export interface LockInfo {
  time: string;
  exclusive: boolean;
  host: string;
  pid: number;
  what: string;
}

export class Lock {
  private timer: ReturnType<typeof setInterval> | undefined;
  private constructor(
    private repo: Repository,
    readonly path: string,
    private info: LockInfo,
  ) {
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  static async acquire(repo: Repository, exclusive: boolean, what: string): Promise<Lock> {
    const path = `locks/${randomHex(16)}`;
    const info: LockInfo = { time: new Date().toISOString(), exclusive, host: hostname(), pid: process.pid, what };
    const conflict = await Lock.findConflict(repo, exclusive, path);
    if (conflict) throw conflict;
    await repo.putSealedAt(path, info);
    // Check again after writing: two processes may have entered at once.
    const again = await Lock.findConflict(repo, exclusive, path);
    if (again) {
      await repo.backend.delete(path);
      throw again;
    }
    return new Lock(repo, path, info);
  }

  private static async findConflict(repo: Repository, exclusive: boolean, own: string): Promise<Error | null> {
    for (const f of await repo.backend.list("locks")) {
      if (f.name === own) continue;
      let l: LockInfo;
      try {
        l = await repo.getSealed<LockInfo>(f.name);
      } catch (e) {
        if (e instanceof NotFoundError) continue; // released between list and get
        // Unreadable (the storage failed, or the file is cut short): it may belong to a live process, so in doubt
        // the repository is busy. A lock left by a dead process is removed under Repositories → Locks.
        return new Error(`Repository is busy: lock ${f.name.split("/").pop()!.slice(0, 8)} cannot be read (${(e as Error)?.message ?? e}); if no process uses the repository, remove it`);
      }
      if (Date.now() - Date.parse(l.time) > STALE_MS) {
        await repo.backend.delete(f.name).catch(() => {});
        continue;
      }
      if (exclusive || l.exclusive)
        return new Error(`Repository is busy: ${l.what} (${l.host}, pid ${l.pid}, since ${l.time})`);
    }
    return null;
  }

  private refreshing: Promise<void> | undefined;

  private refresh() {
    this.info.time = new Date().toISOString();
    this.refreshing = this.repo.putSealedAt(this.path, this.info).catch(() => {});
    return this.refreshing;
  }

  async release() {
    clearInterval(this.timer);
    // A refresh still on its way would write the lock back after the delete.
    await this.refreshing;
    await this.repo.backend.delete(this.path).catch(() => {});
  }
}

export interface LockEntry extends LockInfo {
  /** locks/<id> */
  id: string;
  /** Older than STALE_MS: its process stopped refreshing it. */
  stale: boolean;
}

/** The locks in the repository, oldest first. A lock file that cannot be read is listed with what is known. */
export async function listLocks(repo: Repository): Promise<LockEntry[]> {
  const out: LockEntry[] = [];
  for (const f of await repo.backend.list("locks")) {
    const id = f.name.slice("locks/".length);
    try {
      const l = await repo.getSealed<LockInfo>(f.name);
      out.push({ ...l, id, stale: Date.now() - Date.parse(l.time) > STALE_MS });
    } catch {
      // vanished meanwhile, or not ours to read: shown so it can still be removed
      out.push({ id, time: "", exclusive: false, host: "", pid: 0, what: "unreadable lock file", stale: true });
    }
  }
  return out.sort((a, b) => a.time.localeCompare(b.time));
}

/** Remove one lock file. */
export async function removeLock(repo: Repository, id: string) {
  if (!/^[0-9a-f]{8,64}$/.test(id)) throw new Error(`Invalid lock id: ${id}`);
  await repo.backend.delete(`locks/${id}`);
}

export async function withLock<T>(repo: Repository, exclusive: boolean, what: string, fn: () => Promise<T>): Promise<T> {
  const lock = await Lock.acquire(repo, exclusive, what);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
