/**
 * Storage on a WebDAV server (Nextcloud, ownCloud, a NAS, Apache mod_dav, rclone serve webdav…) over Bun's fetch:
 * no extra dependencies.
 *
 * URL: `webdav://host[:port]/path` over https, `webdav+http://…` over plain http. The login never goes into the
 * address: it comes from the options (a file of its own on the server) or ARCA_WEBDAV_USER / ARCA_WEBDAV_PASSWORD.
 * A server with its own certificate is trusted by pinning: its CA (`ca`, PEM) or the SHA-256 fingerprint of its
 * self-signed certificate (`fingerprint`, also `?fingerprint=` in the URL). There is no "ignore TLS errors".
 *
 * Writes go to a temporary name in the same folder and are then moved into place (MOVE), so a cut-off upload never
 * looks like a finished file. A server without MOVE gets the file under its final name, and its size is read back.
 * Temporary names (`.arca-tmp-…`) are never listed. Locks rely on what every WebDAV server gives: a file written is
 * seen by the next PROPFIND (docs: FORMAT.md, "Storage").
 */
import { connect } from "node:tls";
import { randomBytes } from "node:crypto";
import { type Backend, type FileInfo, NotFoundError, TruncatedError, checkPath } from "./types";

export interface WebdavLocation {
  /** http(s)://host[:port]/path/ with a trailing slash. */
  base: string;
  /** SHA-256 fingerprint of the server's self-signed certificate, hex with or without colons. */
  fingerprint?: string;
}

export interface WebdavCredentials {
  username: string;
  password: string;
}

export interface WebdavOptions extends WebdavLocation, Partial<WebdavCredentials> {
  /** PEM of the CA (or the self-signed certificate) to trust instead of the system CAs. */
  ca?: string;
  /** Attempts for network trouble, 429 and 5xx (except 507). */
  attempts?: number;
  /** Longest pause asked by Retry-After that is honoured, in ms. */
  maxRetryAfterMs?: number;
}

export const isWebdavUrl = (url: string) => /^webdav(\+https?)?:\/\//.test(url);
const TMP = ".arca-tmp-";

/** Parse a webdav:// URL. A login in it is refused: it belongs in the credentials file. */
export function parseWebdavUrl(url: string): WebdavLocation {
  const m = /^webdav(\+https?)?:\/\/([^/?#]*)(\/[^?#]*)?(?:\?([^#]*))?$/.exec(url.trim());
  if (!m || !m[2]) throw new Error(`Invalid WebDAV address: ${url} (expected webdav://host[:port]/path)`);
  if (m[2].includes("@")) throw new Error("Put the WebDAV login in the credentials, not in the address");
  const scheme = m[1] === "+http" ? "http" : "https";
  let u: URL;
  try {
    u = new URL(`${scheme}://${m[2]}${m[3] ?? "/"}`);
  } catch {
    throw new Error(`Invalid WebDAV address: ${url}`);
  }
  const q = new URLSearchParams(m[4] ?? "");
  const fp = q.get("fingerprint");
  return { base: u.href.endsWith("/") ? u.href : `${u.href}/`, ...(fp ? { fingerprint: normFingerprint(fp) } : {}) };
}

/** The address shown to people and kept in the config: webdav://host/path (webdav+http:// for plain http). */
export function webdavUrl(base: string): string {
  const u = new URL(base.includes("://") ? base : `https://${base}`);
  if (u.username || u.password) throw new Error("Put the WebDAV login in the credentials, not in the address");
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol === "http:" ? "webdav+http" : "webdav"}://${u.host}${path}`;
}

/** "ab:cd:…" upper case, from hex with or without colons; throws on anything that is not 32 bytes of hex. */
export function normFingerprint(fp: string): string {
  const hex = fp.replace(/^sha256[:=]/i, "").replace(/[:\s]/g, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) throw new Error("A certificate fingerprint is 64 hex digits (SHA-256)");
  return hex.match(/../g)!.join(":");
}

export type WebdavErrorKind = "network" | "auth" | "full" | "tls" | "http";

/**
 * A WebDAV failure that says nothing about the data: the network, the login, a full disk, TLS. Missing files are
 * NotFoundError and short ones TruncatedError, as for every storage.
 */
export class WebdavError extends Error {
  constructor(
    message: string,
    readonly kind: WebdavErrorKind,
    readonly http?: number,
  ) {
    super(message);
    this.name = "WebdavError";
  }
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export class WebdavBackend implements Backend {
  /** False once the server answered a Range request with the whole file (200): parts then cost a full download. */
  ranged = true;
  readonly label: string;
  private readonly auth: string | undefined;
  private readonly basePath: string;
  private dirs = new Set<string>([""]);
  private noMove = false;
  private tls: Promise<Record<string, unknown> | undefined> | undefined;

  constructor(readonly o: WebdavOptions) {
    this.label = webdavUrl(o.base);
    this.auth = o.username !== undefined ? `Basic ${Buffer.from(`${o.username}:${o.password ?? ""}`).toString("base64")}` : undefined;
    this.basePath = new URL(o.base).pathname;
  }

  /** The URL of a storage path; each segment encoded. */
  private url(path: string, dir = false) {
    const rel = path ? path.split("/").map(encodeURIComponent).join("/") : "";
    return new URL(rel + (dir && rel ? "/" : ""), this.o.base).href;
  }

  /** TLS options: the pinned CA, or the server's own certificate once its fingerprint matched. */
  private tlsOptions() {
    if (!this.tls) {
      const p = this.makeTls();
      this.tls = p;
      // A failure is not kept: the next request reads the certificate again.
      p.catch(() => {
        if (this.tls === p) this.tls = undefined;
      });
    }
    return this.tls;
  }

  private async makeTls(): Promise<Record<string, unknown> | undefined> {
    const u = new URL(this.o.base);
    if (u.protocol !== "https:") return undefined;
    if (this.o.ca) return { ca: this.o.ca };
    if (!this.o.fingerprint) return undefined;
    const want = normFingerprint(this.o.fingerprint);
    const attempts = this.o.attempts ?? 5;
    for (let i = 0; ; i++) {
      try {
        return await this.pinnedTls(u, want);
      } catch (e) {
        // A wrong certificate is final; the network is tried again.
        if (!(e instanceof WebdavError) || e.kind !== "network" || i >= attempts - 1) throw e;
        await Bun.sleep(this.pause(i, null));
      }
    }
  }

  private async pinnedTls(u: URL, want: string): Promise<Record<string, unknown>> {
    // Read the certificate once, and trust exactly that certificate afterwards: every connection is then checked
    // against it by TLS itself, so a later connection to another server fails.
    const pem = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: u.hostname, port: Number(u.port || 443), servername: /^[\d.]+$|:/.test(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false }, () => {
        const c = s.getPeerCertificate(true);
        s.end();
        if (!c?.raw) return reject(new WebdavError(`${this.label}: the server sent no certificate`, "tls"));
        if (c.fingerprint256 !== want) return reject(new WebdavError(`${this.label}: the server's certificate fingerprint is ${c.fingerprint256}, not the pinned ${want}`, "tls"));
        resolve(`-----BEGIN CERTIFICATE-----\n${c.raw.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`);
      });
      s.setTimeout(15_000, () => s.destroy(new Error("timed out")));
      s.on("error", (e) => reject(new WebdavError(`${this.label}: cannot connect: ${e.message}`, "network")));
    });
    // The pinned certificate stands for the name: the fingerprint is checked again on every connection.
    return { ca: pem, checkServerIdentity: (_h: string, cert: { fingerprint256?: string }) => (cert?.fingerprint256 && cert.fingerprint256 !== want ? new Error("certificate fingerprint changed") : undefined) };
  }

  /** One request with retries for the network, 429 and 5xx (not 507); Retry-After is honoured. */
  private async request(method: string, url: string, what: string, init: { body?: Uint8Array | string; headers?: Record<string, string>; noRetry?: number[] } = {}): Promise<Response> {
    const tls = await this.tlsOptions();
    const attempts = this.o.attempts ?? 5;
    let last: Error | undefined;
    for (let i = 0; i < attempts; i++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          body: init.body,
          redirect: "manual",
          headers: { ...(this.auth ? { Authorization: this.auth } : {}), ...init.headers },
          ...(tls ? { tls } : {}),
        } as RequestInit);
      } catch (e: any) {
        const msg = String(e?.code ?? e?.message ?? e);
        if (/CERT|TLS|SSL|SELF_SIGNED|ALTNAME|certificate/i.test(msg)) throw new WebdavError(`WebDAV ${what}: TLS: ${msg}`, "tls");
        last = new WebdavError(`WebDAV ${what}: ${msg}`, "network");
        await Bun.sleep(this.pause(i, null));
        continue;
      }
      if (RETRY_STATUS.has(res.status) && i < attempts - 1 && !init.noRetry?.includes(res.status)) {
        await res.body?.cancel().catch(() => {});
        last = new WebdavError(`WebDAV ${what}: HTTP ${res.status}`, "http", res.status);
        await Bun.sleep(this.pause(i, res.headers.get("retry-after")));
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        throw new WebdavError(`WebDAV ${what}: HTTP ${res.status}: ${res.status === 401 ? "the login was refused" : "no access"}`, "auth", res.status);
      }
      if (res.status === 507) {
        await res.body?.cancel().catch(() => {});
        throw new WebdavError(`WebDAV ${what}: HTTP 507: the server has no space left`, "full", 507);
      }
      return res;
    }
    throw last ?? new WebdavError(`WebDAV ${what}: failed`, "network");
  }

  /**
   * A request whose body is read too: a connection that breaks in the middle of the body (or a 207 cut short)
   * is tried again like one that broke before the headers.
   */
  private async withBody<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const attempts = this.o.attempts ?? 5;
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e: any) {
        const cut = e instanceof BodyCut;
        if (!cut || i >= attempts - 1) throw cut ? new WebdavError(`WebDAV ${what}: ${e.message}`, "network") : e;
        await Bun.sleep(this.pause(i, null));
      }
    }
  }

  private async bytes(res: Response): Promise<Uint8Array> {
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch (e: any) {
      throw new BodyCut(`the answer broke off: ${e?.code ?? e?.message ?? e}`);
    }
  }

  private async text(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch (e: any) {
      throw new BodyCut(`the answer broke off: ${e?.code ?? e?.message ?? e}`);
    }
  }

  /** 0.5 s, 1 s, 2 s…, or what Retry-After asks (seconds or a date), within the limit. */
  private pause(i: number, retryAfter: string | null): number {
    const max = this.o.maxRetryAfterMs ?? 60_000;
    if (retryAfter) {
      const s = Number(retryAfter);
      const ms = Number.isFinite(s) ? s * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, max);
    }
    return Math.min(500 * 2 ** i, max);
  }

  private fail(res: Response, what: string): never {
    void res.body?.cancel().catch(() => {});
    throw new WebdavError(`WebDAV ${what}: HTTP ${res.status} ${res.statusText}`.trim(), "http", res.status);
  }

  /** Create the folders of a path, from the top; a folder that exists is fine. */
  private async mkdirs(dir: string) {
    const parts = dir.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      if (this.dirs.has(d)) continue;
      let res = await this.request("MKCOL", this.url(d, true), `create folder ${d}`);
      await res.body?.cancel().catch(() => {});
      if (res.status === 409 && i === 1 && !this.dirs.has("/")) {
        await this.mkbase();
        res = await this.request("MKCOL", this.url(d, true), `create folder ${d}`);
        await res.body?.cancel().catch(() => {});
      }
      // 201 created; 405 (or 301 on some servers) it is already there
      if (res.status !== 201 && res.status !== 405 && res.status !== 301 && !res.ok) this.fail(res, `create folder ${d}`);
      this.dirs.add(d);
    }
  }

  /** The repository folder itself is not there yet: create it (only it; its parent must exist). */
  private async mkbase() {
    const res = await this.request("MKCOL", this.o.base, "create the repository folder");
    await res.body?.cancel().catch(() => {});
    if (res.status === 409) throw new WebdavError(`WebDAV: the folder above ${this.label} does not exist`, "http", 409);
    if (res.status !== 201 && res.status !== 405 && res.status !== 301 && !res.ok) this.fail(res, "create the repository folder");
    this.dirs.add("/");
  }

  private async putRaw(path: string, data: Uint8Array) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (!this.dirs.has(dir)) await this.mkdirs(dir);
    let res = await this.request("PUT", this.url(path), `put ${path}`, { body: data, headers: { "Content-Type": "application/octet-stream" } });
    if (res.status === 409 || res.status === 404) {
      // the folder went away meanwhile
      await res.body?.cancel().catch(() => {});
      this.dirs.delete(dir);
      if (!dir && !this.dirs.has("/")) await this.mkbase();
      else await this.mkdirs(dir);
      res = await this.request("PUT", this.url(path), `put ${path}`, { body: data, headers: { "Content-Type": "application/octet-stream" } });
    }
    if (!res.ok) this.fail(res, `put ${path}`);
    await res.body?.cancel().catch(() => {});
  }

  /** The size the server reports for a file, or null if it is not there. */
  private async sizeOf(path: string): Promise<number | null> {
    const res = await this.request("HEAD", this.url(path), `check ${path}`);
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res, `check ${path}`);
    const n = Number(res.headers.get("content-length"));
    return Number.isFinite(n) ? n : null;
  }

  async put(path: string, data: Uint8Array) {
    checkPath(path);
    const slash = path.lastIndexOf("/");
    const tmp = `${path.slice(0, slash + 1)}${TMP}${randomBytes(6).toString("hex")}-${path.slice(slash + 1)}`;
    if (!this.noMove) {
      await this.putRaw(tmp, data);
      let res = await this.request("MOVE", this.url(tmp), `put ${path}`, { headers: { Destination: this.url(path), Overwrite: "T" }, noRetry: [502] });
      // Behind a TLS proxy Apache refuses a Destination with the outside scheme or port: 502 "Destination … different scheme".
      const refused = res.status === 502 && /destination|scheme|different/i.test(await res.text().catch(() => ""));
      if (res.status === 502 && !refused) res = await this.request("MOVE", this.url(tmp), `put ${path}`, { headers: { Destination: this.url(path), Overwrite: "T" } });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return;
      // A retried MOVE after a lost answer finds its source gone: the first one went through if the file is whole.
      if (res.status === 404 && (await this.sizeOf(path)) === data.length) return;
      await this.delete(tmp).catch(() => {});
      if (!refused && res.status !== 405 && res.status !== 501 && res.status !== 400) this.fail(res, `put ${path} (move into place)`);
      this.noMove = true; // this server (or a proxy in front) cannot move: write in place and read the size back
    }
    await this.putRaw(path, data);
    const got = await this.sizeOf(path);
    if (got !== data.length) {
      // Content-named files: an earlier copy had the same bytes and the PUT has replaced it already, so a short one
      // goes. A lock is rewritten in place: keep it, the next refresh writes it again.
      if (!path.startsWith("locks/")) await this.delete(path).catch(() => {});
      throw new WebdavError(`WebDAV put ${path}: the server kept ${got ?? "no"} bytes of ${data.length}`, "http");
    }
  }

  async get(path: string, range?: { offset: number; length: number }) {
    checkPath(path);
    return this.withBody(`get ${path}`, () => this.getOnce(path, range));
  }

  private async getOnce(path: string, range?: { offset: number; length: number }) {
    const res = await this.request("GET", this.url(path), `get ${path}`, range ? { headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } } : {});
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new NotFoundError(path);
    }
    if (res.status === 416) {
      await res.body?.cancel().catch(() => {});
      throw new TruncatedError(path); // the file ends before the part asked for
    }
    if (!res.ok) this.fail(res, `get ${path}`);
    const buf = await this.bytes(res);
    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && !res.headers.get("content-encoding") && buf.length !== declared) throw new BodyCut(`got ${buf.length} of ${declared} bytes`);
    if (!range) return buf;
    if (res.status === 206) {
      if (buf.length !== range.length) throw new TruncatedError(path);
      return buf;
    }
    // 200: the server sent the whole file. Not damage: take the part, and stop counting on ranges.
    this.ranged = false;
    if (buf.length < range.offset + range.length) throw new TruncatedError(path);
    return buf.slice(range.offset, range.offset + range.length);
  }

  /** One PROPFIND Depth 1: files and folders right under a folder; null if the folder is not there. */
  private propfind(dir: string) {
    return this.withBody(`list ${dir || "/"}`, () => this.propfindOnce(dir));
  }

  private async propfindOnce(dir: string): Promise<{ files: (FileInfo & { mtime: number })[]; dirs: string[] } | null> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`;
    const res = await this.request("PROPFIND", this.url(dir, true), `list ${dir || "/"}`, { body, headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" } });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status !== 207) this.fail(res, `list ${dir || "/"}`);
    const xml = await this.text(res);
    // A listing cut short must not read as "fewer files".
    if (!/<\/(?:[A-Za-z0-9_-]+:)?multistatus\s*>\s*$/.test(xml)) throw new BodyCut("the listing is incomplete (no closing multistatus)");
    const self = this.relPath(this.url(dir, true));
    const files: (FileInfo & { mtime: number })[] = [];
    const dirs: string[] = [];
    let sawSelf = false;
    for (const r of parseMultistatus(xml)) {
      const rel = this.relPath(r.href);
      if (rel === null)
        throw new WebdavError(`WebDAV list ${dir || "/"}: the server answers with ${r.href}, outside ${this.basePath}: a proxy that rewrites paths? Use the address the server itself uses.`, "http", 207);
      if (rel === self) {
        sawSelf = true;
        continue;
      }
      if (r.collection) dirs.push(rel);
      else files.push({ name: rel, size: r.size, mtime: r.mtime });
    }
    if (!sawSelf) throw new WebdavError(`WebDAV list ${dir || "/"}: the answer does not include the folder itself: a proxy that rewrites paths? Use the address the server itself uses.`, "http", 207);
    return { files, dirs };
  }

  /** The storage path of an href (absolute URL or path), or null if it is outside the base. Compared decoded: %7E and ~ are one. */
  private relPath(href: string): string | null {
    let p: string[];
    try {
      p = segments(new URL(href, this.o.base).pathname);
    } catch {
      return null;
    }
    const base = segments(this.basePath);
    if (p.length < base.length || base.some((s, i) => s !== p[i])) return null;
    return p.slice(base.length).join("/");
  }

  async list(dir: string): Promise<FileInfo[]> {
    checkPath(dir);
    const out: FileInfo[] = [];
    const stale: string[] = [];
    // Folders a level at a time, a few at once (Depth: infinity is off on most servers).
    let level = [dir];
    while (level.length) {
      const next: string[] = [];
      for (let i = 0; i < level.length; i += 8) {
        const part = level.slice(i, i + 8);
        const got = await Promise.all(part.map((d) => this.propfind(d)));
        for (const [k, g] of got.entries()) {
          if (!g) {
            // A subfolder the parent just listed: gone only if the parent no longer lists it.
            if (part[k] !== dir) await this.confirmGone(part[k]!);
            continue;
          }
          for (const d of g.dirs) {
            this.dirs.add(d);
            next.push(d);
          }
          for (const f of g.files) {
            const base = f.name.slice(f.name.lastIndexOf("/") + 1);
            if (base.startsWith(TMP)) {
              // left by an upload that was cut off; harmless, removed once it is a day old
              if (f.mtime && Date.now() - f.mtime > 86_400_000) stale.push(f.name);
              continue;
            }
            out.push({ name: f.name, size: f.size });
          }
        }
      }
      level = next;
    }
    for (const s of stale) await this.delete(s).catch(() => {});
    return out;
  }

  private async confirmGone(d: string) {
    await Bun.sleep(this.pause(0, null));
    if (await this.propfind(d)) throw new WebdavError(`WebDAV list ${d}: the folder answered 404, then was there`, "http", 404);
    const parent = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "";
    if ((await this.propfind(parent))?.dirs.includes(d)) throw new WebdavError(`WebDAV list ${d}: the server lists this folder but answers 404 for it`, "http", 404);
  }

  async delete(path: string) {
    checkPath(path);
    const res = await this.request("DELETE", this.url(path), `delete ${path}`);
    await res.body?.cancel().catch(() => {});
    if (!res.ok && res.status !== 404) this.fail(res, `delete ${path}`);
  }

  async exists(path: string) {
    checkPath(path);
    return (await this.sizeOf(path).catch((e) => {
      if (e instanceof WebdavError && e.http === 405) return null; // a folder of that name
      throw e;
    })) !== null;
  }

  /** Quota (RFC 4331), where the server reports it. */
  async usage(): Promise<{ total: number; used: number } | null> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>`;
    const res = await this.request("PROPFIND", this.url("", true), "quota", { body, headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" } });
    if (res.status !== 207) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const xml = await res.text();
    const avail = Number(tagText(xml, "quota-available-bytes"));
    const used = Number(tagText(xml, "quota-used-bytes"));
    if (!Number.isFinite(avail) || !Number.isFinite(used) || avail < 0 || tagText(xml, "quota-available-bytes") === null) return null;
    return { total: avail + used, used };
  }

  /** True once writes go straight to the final name (the server or a proxy refused MOVE). */
  get writesInPlace() {
    return this.noMove;
  }

  async close() {}
}

/** The body of an answer broke off (or a listing came cut short): the request is tried again. */
class BodyCut extends Error {}

const segments = (p: string) => p.split("/").filter(Boolean).map((x) => {
  try {
    return decodeURIComponent(x);
  } catch {
    return x;
  }
});

// ── multistatus XML (namespace prefixes vary: d:, D:, lp1:, none) ──

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

function tagText(xml: string, name: string): string | null {
  const m = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${name}>`).exec(xml);
  return m ? unxml(m[1]!.trim()) : null;
}

/** The responses of a 207 Multi-Status: href, whether a collection, size and modification time (200 propstat only). */
export function parseMultistatus(xml: string): { href: string; collection: boolean; size: number; mtime: number }[] {
  const out = [];
  const re = /<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/g;
  for (let m; (m = re.exec(xml)); ) {
    const r = m[1]!;
    const href = tagText(r, "href");
    if (!href) continue;
    // only the props the server found (a 404 propstat lists the missing ones)
    const stats = [...r.matchAll(/<(?:[A-Za-z0-9_-]+:)?propstat(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?propstat>/g)].map((x) => x[1]!);
    const ok = stats.filter((s) => /\s200\b/.test(tagText(s, "status") ?? "")).join("") || stats.join("");
    const collection = /<(?:[A-Za-z0-9_-]+:)?collection\s*\/?>/.test(ok);
    const size = Number(tagText(ok, "getcontentlength") ?? 0) || 0;
    const lm = tagText(ok, "getlastmodified");
    out.push({ href, collection, size, mtime: lm ? Date.parse(lm) || 0 : 0 });
  }
  return out;
}

/** The certificate a server shows, read without trusting it: for the wizard to offer pinning it. */
export async function peerCertificate(base: string): Promise<{ fingerprint: string; subject: string; issuer: string; validTo: string; selfSigned: boolean } | null> {
  const u = new URL(base);
  if (u.protocol !== "https:") return null;
  return new Promise((resolve) => {
    const s = connect({ host: u.hostname, port: Number(u.port || 443), servername: /^[\d.]+$|:/.test(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false }, () => {
      const c = s.getPeerCertificate(false);
      s.end();
      if (!c?.fingerprint256) return resolve(null);
      const name = (x: any) => (x ? String(x.CN ?? x.O ?? "") : "");
      resolve({ fingerprint: c.fingerprint256, subject: name(c.subject), issuer: name(c.issuer), validTo: c.valid_to, selfSigned: JSON.stringify(c.subject) === JSON.stringify(c.issuer) });
    });
    s.setTimeout(10_000, () => (s.destroy(), resolve(null)));
    s.on("error", () => resolve(null));
  });
}
