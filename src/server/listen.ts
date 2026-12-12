// Can this server listen on an address? Checked before a new listen address is saved (Settings) and when the config
// is read again from disk, so that a restart does not leave the server without its web UI. Starting with an address
// that does not work stays an error: the server never moves to another address on its own.
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";

export interface ListenCheck {
  ok: boolean;
  /** Why not, in words for the person. */
  error?: string;
  /** Only this machine reaches it (127.0.0.1, ::1, localhost). */
  loopback: boolean;
  /** Where the web UI is then: http://host:port. */
  url: string;
}

const WILDCARD = new Set(["0.0.0.0", "::", "[::]"]);
const isLoopback = (a: string) => a === "::1" || a.startsWith("127.");

function localAddresses(): Set<string> {
  const out = new Set<string>(["127.0.0.1", "::1"]);
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) out.add(a.address.replace(/%.*$/, ""));
  return out;
}

async function bindable(host: string, port: number): Promise<string | null> {
  try {
    const s = Bun.listen({ hostname: host, port, socket: { data() {} } });
    s.stop(true);
    return null;
  } catch (e: any) {
    const m = String(e?.code ?? e?.message ?? e);
    if (/EADDRINUSE|in use/i.test(m)) return `Port ${port} is already in use on this machine`;
    if (/EACCES|permission/i.test(m)) return `This server may not listen on port ${port} (ports below 1024 need extra rights)`;
    if (/EADDRNOTAVAIL/i.test(m)) return `${host} is not an address of this machine`;
    return `Cannot listen on ${host}:${port}: ${e?.message ?? e}`;
  }
}

/** active: what the server listens on now; that address (and its port) counts as available. */
export async function checkListen(hostIn: string, port: number, active: { host: string; port: number }): Promise<ListenCheck> {
  const host = String(hostIn ?? "").trim().replace(/^\[|\]$/g, "");
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const no = (error: string, loopback = false): ListenCheck => ({ ok: false, error, loopback, url });
  if (!host) return no("Enter a host: 0.0.0.0 for every address of this machine, or one of its addresses");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return no("The port must be a whole number from 1 to 65535");
  let addrs: string[];
  if (WILDCARD.has(host)) addrs = [host];
  else {
    try {
      addrs = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      return no(`${host} is not an address or a name this machine knows`);
    }
  }
  const loopback = addrs.every(isLoopback);
  if (!WILDCARD.has(host)) {
    const mine = localAddresses();
    if (!addrs.some((a) => mine.has(a))) return no(`${host} is not an address of this machine (it has ${[...mine].filter((a) => !isLoopback(a)).slice(0, 4).join(", ") || "only 127.0.0.1"})`, loopback);
  }
  // The port the server holds now is busy only with itself: binding it again here would fail, and that is fine.
  if (port !== active.port) {
    const err = await bindable(host, port);
    if (err) return no(err, loopback);
  }
  return { ok: true, loopback, url };
}
