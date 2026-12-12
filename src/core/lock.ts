/**
 * Repository locks: files `locks/<random id>`. Shared for backup/restore/check,
 * exclusive for prune (it deletes packs, so nobody else may write meanwhile).
 * A lock is refreshed every 5 min (its file changes each time). It is abandoned when its process is gone: on this
 * machine (the same machine tag: one hostname may name several machines or containers), its pid is not running; elsewhere, this process saw the file unchanged for 30 min by its own clock, or its
 * time is a day old. The writer's clock alone never decides: a machine whose clock is behind does not lose a live lock.
 * The holder checks that its lock is still there before it writes a snapshot or deletes anything.
 */
import { NotFoundError } from "../backends/types";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { randomHex } from "./crypto";
import type { Repository } from "./repo";

export const STALE_MS = 30 * 60 * 1000;
/** By the lock's own time: old enough that no clock is that wrong. */
export const STALE_BY_TIME_MS = 24 * 60 * 60 * 1000;
const REFRESH_MS = 5 * 60 * 1000;

/** The clock for "seen unchanged for": replaceable in tests. */
export const lockClock = { now: () => performance.now() + performance.timeOrigin };

/** What this process saw of other processes' locks: the file's contents and since when they stayed the same. */
const seen = new Map<string, { sig: string; since: number }>();

let tag: string | null | undefined;
/**
 * This machine and pid namespace: a hash of the machine id and /proc/self/ns/pid. Two machines (or containers) with
 * the same hostname have different tags, so a pid is only looked up where it means something. Null where unknown.
 */
export function machineTag(): string | null {
  if (tag !== undefined) return tag;
  const read = (f: () => string) => {
    try {
      return f().trim();
    } catch {
      return "";
    }
  };
  const id = read(() => readFileSync("/etc/machine-id", "utf8")) || read(() => readFileSync("/var/lib/dbus/machine-id", "utf8"));
  const ns = read(() => readlinkSync("/proc/self/ns/pid"));
  tag = id && ns ? createHash("sha256").update(`${id}\0${ns}`).digest("hex").slice(0, 16) : null;
  return tag;
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // running, as another user
  }
};

/** Locks this process holds or is taking now. */
const mine = new Set<string>();

let owner: string | undefined;
/**
 * A server's lasting id, written into its locks. Only one process at a time uses a server's database, where the id is
 * kept: a lock with it that this process does not hold is from before a crash or a power cut. Pids do not tell: after
 * a reboot they are given out anew, and a container gets another pid namespace.
 */
export const setLockOwner = (id: string | undefined) => void (owner = id);

/** Whether a lock's process is gone (see the top of the file). Each call is an observation. */
export function abandoned(name: string, raw: Uint8Array, l: LockInfo): boolean {
  // A lock without a tag (beta.5 and older) waits like another machine's.
  const here = machineTag();
  if (mine.has(name)) return false;
  if (owner && l.owner === owner && l.host === hostname()) return true;
  if (here && l.machine === here && l.host === hostname() && l.pid > 0 && (l.pid === process.pid || !pidAlive(l.pid))) return true;
  const sig = createHash("sha256").update(raw).digest("hex");
  const now = lockClock.now();
  const o = seen.get(name);
  if (!o || o.sig !== sig) seen.set(name, { sig, since: now });
  else if (now - o.since > STALE_MS) return true;
  return Date.now() - Date.parse(l.time) > STALE_BY_TIME_MS;
}

/** The lock of this operation was removed by another process (it took it for abandoned): stop before writing. */
export class LockLostError extends Error {
  constructor(path: string) {
    super(`The repository lock ${path.split("/").pop()!.slice(0, 8)} is gone (another process removed it): stopping without writing or deleting. Run the operation again`);
    this.name = "LockLostError";
  }
}

export interface LockInfo {
  time: string;
  exclusive: boolean;
  host: string;
  pid: number;
  what: string;
  /** machineTag() of the writer; optional, older versions write none and ignore it. */
  machine?: string;
  /** setLockOwner() of the writer; optional, servers only. */
  owner?: string;
}

export class Lock {
  private timer: ReturnType<typeof setInterval> | undefined;
  private lost = false;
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
    const m = machineTag();
    const info: LockInfo = { time: new Date().toISOString(), exclusive, host: hostname(), pid: process.pid, what, ...(m ? { machine: m } : {}), ...(owner ? { owner } : {}) };
    const conflict = await Lock.findConflict(repo, exclusive, path);
    if (conflict) throw conflict;
    mine.add(path);
    try {
      await repo.putSealedAt(path, info);
      // Check again after writing: two processes may have entered at once.
      const again = await Lock.findConflict(repo, exclusive, path);
      if (again) {
        await repo.backend.delete(path);
        throw again;
      }
    } catch (e) {
      mine.delete(path);
      throw e;
    }
    const lock = new Lock(repo, path, info);
    repo.heldLocks.add(lock);
    return lock;
  }

  /** Throws LockLostError if the lock file is not there anymore. */
  async assertHeld() {
    if (!this.lost && !(await this.repo.backend.exists(this.path))) this.lost = true;
    if (this.lost) throw new LockLostError(this.path);
  }

  private static async findConflict(repo: Repository, exclusive: boolean, own: string): Promise<Error | null> {
    for (const f of await repo.backend.list("locks")) {
      if (f.name === own) continue;
      let l: LockInfo;
      let raw: Uint8Array;
      try {
        raw = await repo.backend.get(f.name);
        l = repo.openSealed<LockInfo>(raw, f.name);
      } catch (e) {
        if (e instanceof NotFoundError) continue; // released between list and get
        // Unreadable (the storage failed, or the file is cut short): it may belong to a live process, so in doubt
        // the repository is busy. A lock left by a dead process is removed under Repositories → Locks.
        return new Error(`Repository is busy: lock ${f.name.split("/").pop()!.slice(0, 8)} cannot be read (${(e as Error)?.message ?? e}); if no process uses the repository, remove it`);
      }
      if (abandoned(f.name, raw, l)) {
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
    this.refreshing = (async () => {
      // Removed by another process: writing it back would hide that. The holder stops at its next check.
      if (this.lost || !(await this.repo.backend.exists(this.path))) {
        this.lost = true;
        return;
      }
      await this.repo.putSealedAt(this.path, this.info);
    })().catch(() => {});
    return this.refreshing;
  }

  async release() {
    clearInterval(this.timer);
    this.repo.heldLocks.delete(this);
    // A refresh still on its way would write the lock back after the delete.
    await this.refreshing;
    await this.repo.backend.delete(this.path).catch(() => {});
    mine.delete(this.path);
  }
}

export interface LockEntry extends LockInfo {
  /** locks/<id> */
  id: string;
  /** Its process is gone (see abandoned()). */
  stale: boolean;
}

/** The locks in the repository, oldest first. A lock file that cannot be read is listed with what is known. */
export async function listLocks(repo: Repository): Promise<LockEntry[]> {
  const out: LockEntry[] = [];
  for (const f of await repo.backend.list("locks")) {
    const id = f.name.slice("locks/".length);
    try {
      const raw = await repo.backend.get(f.name);
      const l = repo.openSealed<LockInfo>(raw, f.name);
      out.push({ ...l, id, stale: abandoned(f.name, raw, l) });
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
