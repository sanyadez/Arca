/** Shared by everything that goes through the system OpenSSH: options and one connection per host (ControlMaster). */
import { chmod, lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SshConn {
  user?: string;
  host: string;
  port?: number;
  identity?: string;
  /** Extra `-o` options for ssh (e.g. "StrictHostKeyChecking=accept-new"). */
  sshOptions?: string[];
  /** How many seconds to keep the background connection after the last operation. */
  persist?: number;
}

let ctlDir: Promise<string> | undefined;

export function controlPath(): Promise<string> {
  ctlDir ??= (async () => {
    const base = join(tmpdir(), `arca-ssh-${process.getuid?.() ?? "u"}`);
    await mkdir(base, { recursive: true, mode: 0o700 });
    await checkCtlDir(base);
    return base;
  })();
  return ctlDir.then((d) => join(d, "cm-%C"));
}

/**
 * The folder of the connection sockets is in a shared /tmp: it must be ours and closed to others, or another user
 * could have made it first and put a socket of theirs there (ssh would hand them its session, dump passwords included).
 */
export async function checkCtlDir(dir: string) {
  const s = await lstat(dir);
  const uid = process.getuid?.();
  if (!s.isDirectory() || (uid !== undefined && s.uid !== uid)) throw new Error(`${dir} is not a folder of this user: remove it, Arca makes it again`);
  if (s.mode & 0o077) await chmod(dir, 0o700);
}

/** `-o …` options for ssh and sftp (the caller adds the port: -p for ssh, -P for sftp). */
export async function sshOptionArgs(c: SshConn): Promise<string[]> {
  const a = [
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${await controlPath()}`,
    "-o", `ControlPersist=${c.persist ?? 60}`,
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
  ];
  if (c.identity) a.push("-i", c.identity);
  for (const opt of c.sshOptions ?? []) a.push("-o", opt);
  return a;
}

export function sshTarget(c: SshConn) {
  return c.user ? `${c.user}@${c.host}` : c.host;
}

/**
 * Retire the background connection to the host: it takes no new sessions (the next one connects afresh), while the
 * sessions other jobs have open on it run to their end ("exit" would cut them off).
 */
export async function sshCloseMaster(c: SshConn) {
  const p = Bun.spawn(
    ["ssh", "-O", "stop", "-o", `ControlPath=${await controlPath()}`, ...(c.port ? ["-p", String(c.port)] : []), sshTarget(c)],
    { stdout: "ignore", stderr: "ignore" },
  );
  await p.exited;
}

/** Single-quoted string for the remote shell. */
export function shQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
