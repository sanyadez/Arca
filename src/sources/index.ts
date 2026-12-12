/**
 * Source by URL: a path is a local directory, `ssh://user@host[:port]/path` is over SSH,
 * `client://<client>/path` is a folder on a machine running `arca client` (the backup runs there, not here).
 */
import { type ListOptions, LocalSource, type Source } from "../core/source";
import { SshSource, parseSshUrl, type SshSourceOptions } from "./ssh";
import { LocalRunner, SshRunner, type Runner } from "./command";

export type SshExtra = Partial<Pick<SshSourceOptions, "identity" | "forced" | "sshOptions" | "sshCommand">>;

export function isRemoteSource(path: string) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path);
}

const CLIENT_URL = /^client:\/\/([a-z0-9][a-z0-9_-]{0,62})(\/.*)$/;

export const isClientSource = (path: string) => path.startsWith("client://");

/** `inbox://<source>`: files that agents upload through MCP; each upload becomes a snapshot. */
export const isInboxSource = (path: string) => path.startsWith("inbox://");

/** `client://laptop/home/me` → { client: "laptop", path: "/home/me" }. */
export function parseClientUrl(url: string): { client: string; path: string } {
  const m = CLIENT_URL.exec(url);
  if (!m || m[2]!.split("/").some((p, i) => i > 0 && (p === "." || p === ".."))) throw new Error(`Invalid client source: ${url} (expected client://<client>/<absolute path>)`);
  return { client: m[1]!, path: m[2]!.length > 1 ? m[2]!.replace(/\/+$/, "") : "/" };
}

/** Where a command source (or a hook) runs: this server, an SSH host or a client. */
export type CommandPlace = { kind: "local" } | { kind: "ssh"; user?: string; host: string; port?: number } | { kind: "client"; client: string };

/** `command://local`, `ssh://user@host[:port][/]` or `client://<client>[/]`. */
export function commandPlace(path: string): CommandPlace {
  if (path === "command://local") return { kind: "local" };
  if (path.startsWith("ssh://")) {
    const u = new URL(path);
    if (u.pathname && u.pathname !== "/") throw new Error(`A command source on an SSH host has no path: ssh://user@host (${path})`);
    return { kind: "ssh", user: u.username ? decodeURIComponent(u.username) : undefined, host: u.hostname, port: u.port ? Number(u.port) : undefined };
  }
  const m = /^client:\/\/([a-z0-9][a-z0-9_-]{0,62})\/?$/.exec(path);
  if (m) return { kind: "client", client: m[1]! };
  throw new Error(`Invalid place for a command: ${path} (command://local, ssh://user@host or client://<client>)`);
}

/** Where the hooks of a folder source run: the same machine the folder is on. */
export function hookPlace(path: string): CommandPlace {
  if (path.startsWith("ssh://")) {
    // The host of a folder (ssh://user@host/dir) or of a command (ssh://user@host).
    const u = new URL(path);
    return { kind: "ssh", user: u.username ? decodeURIComponent(u.username) : undefined, host: u.hostname, port: u.port ? Number(u.port) : undefined };
  }
  if (isClientSource(path)) return { kind: "client", client: parseClientUrl(path).client };
  if (path === "command://local" || !isRemoteSource(path)) return { kind: "local" };
  return commandPlace(path);
}

/** A runner on the server's side (a client runs its own commands). */
export function runnerFor(place: CommandPlace, ssh: SshExtra = {}): Runner {
  if (place.kind === "local") return new LocalRunner();
  if (place.kind === "ssh") {
    if (!ssh.forced) throw new Error("Commands on an SSH host need the forced command arca-src (ssh.forced)");
    return new SshRunner({ user: place.user, host: place.host, port: place.port, identity: ssh.identity, sshOptions: ssh.sshOptions }, ssh.sshCommand);
  }
  throw new Error("A client runs its own commands");
}

export function openSource(path: string, ssh: SshExtra = {}, o: ListOptions = {}): Source {
  if (path.startsWith("ssh://")) {
    if (o.oneFilesystem) throw new Error("Staying on one file system works for folders of this machine and of clients, not over SSH");
    return new SshSource({ ...parseSshUrl(path), ...ssh, skipCaches: o.skipCaches });
  }
  if (isClientSource(path)) throw new Error(`${path} is backed up by the client on that machine, not by the server`);
  if (isInboxSource(path)) throw new Error(`${path} receives uploads from agents; it has nothing to read`);
  if (isRemoteSource(path)) throw new Error(`Unknown source type: ${path}`);
  return new LocalSource(path, o);
}
