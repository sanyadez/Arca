/**
 * Storage in an S3-compatible bucket (AWS S3, Backblaze B2, Cloudflare R2, Wasabi, Hetzner, MinIO…) through Bun's
 * built-in S3 client: no extra dependencies.
 *
 * URL: `s3://<endpoint host[:port]>/<bucket>[/<prefix>]` over https, `s3+http://…` over plain http (MinIO on a LAN).
 * Region and path-style addressing come from the options or the query: `?region=eu-central-003&path-style=1`.
 *
 * A PUT in S3 is atomic (the object is either there in full or not at all), and every provider listed above is
 * strongly consistent for read-after-write and list, which is what the lock files (locks/…) rely on.
 */
import { createHash, createHmac } from "node:crypto";
import { type Backend, type FileInfo, NotFoundError, TruncatedError, checkPath } from "./types";

export interface S3Location {
  /** Full endpoint URL with the scheme, e.g. https://s3.eu-central-003.backblazeb2.com */
  endpoint: string;
  bucket: string;
  /** Path inside the bucket without leading or trailing slashes; "" for the bucket root. */
  prefix: string;
  region?: string;
  /** Bucket in the path (MinIO and most self-hosted servers) instead of in the host name. */
  pathStyle?: boolean;
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export type S3Options = S3Location & S3Credentials;

/** Parse an s3:// URL; region and path style from the query, if given. */
export function parseS3Url(url: string): S3Location {
  const m = /^s3(\+https?)?:\/\/([^/?#]+)\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?$/.exec(url.trim());
  if (!m) throw new Error(`Invalid S3 address: ${url} (expected s3://endpoint/bucket[/prefix])`);
  const scheme = m[1] === "+http" ? "http" : "https";
  const q = new URLSearchParams(m[5] ?? "");
  const ps = q.get("path-style");
  return {
    endpoint: `${scheme}://${m[2]}`,
    bucket: decodeURIComponent(m[3]!),
    prefix: (m[4] ?? "").split("/").filter(Boolean).map(decodeURIComponent).join("/"),
    ...(q.get("region") ? { region: q.get("region")! } : {}),
    ...(ps !== null ? { pathStyle: ps === "1" || ps === "true" } : {}),
  };
}

/** The address shown to people: s3://host/bucket/prefix (s3+http:// for plain http). */
export function s3Url(l: Pick<S3Location, "endpoint" | "bucket" | "prefix">): string {
  const u = new URL(l.endpoint.includes("://") ? l.endpoint : `https://${l.endpoint}`);
  return `${u.protocol === "http:" ? "s3+http" : "s3"}://${u.host}/${l.bucket}${l.prefix ? `/${l.prefix}` : ""}`;
}

/** An error from S3 in a form people (and the UI) can act on. */
export class S3StorageError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly http?: number,
  ) {
    super(message);
    this.name = "S3StorageError";
  }
}

/**
 * What keeps the objects of a bucket from being destroyed with the key Arca holds. "unknown": the key may not read
 * the setting (or the provider does not answer it), which is not an error.
 */
export interface BucketProtection {
  /** enabled: a delete leaves the old version behind; suspended: it did once, new writes have no versions. */
  versioning: "enabled" | "suspended" | "off" | "unknown";
  /** Object lock: off, unknown, or on with the default retention new objects get (none: only per-object holds). */
  lock: "off" | "unknown" | { mode: "GOVERNANCE" | "COMPLIANCE" | null; days: number | null; years: number | null };
}

/** Old versions or locked objects stay after a delete: space is freed later, by the bucket's lifecycle rule. */
export function keepsDeleted(p: BucketProtection | null | undefined) {
  return !!p && (p.versioning === "enabled" || p.versioning === "suspended" || typeof p.lock === "object");
}

const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]?.trim() ?? null;

/** A path segment as Signature V4 wants it: everything but A–Z a–z 0–9 - _ . ~ percent-encoded. */
const awsEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const RETRYABLE = /SlowDown|InternalError|ServiceUnavailable|RequestTimeout|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket|network/i;

export class S3Backend implements Backend {
  readonly ranged = true;
  readonly label: string;
  private client: Bun.S3Client;
  private base: string;

  constructor(readonly o: S3Options) {
    this.client = new Bun.S3Client({
      accessKeyId: o.accessKeyId,
      secretAccessKey: o.secretAccessKey,
      bucket: o.bucket,
      endpoint: o.endpoint,
      region: o.region || "us-east-1",
      virtualHostedStyle: !o.pathStyle,
      retry: 3,
    });
    this.base = o.prefix ? `${o.prefix}/` : "";
    this.label = s3Url(o);
  }

  private key(path: string) {
    return this.base + checkPath(path);
  }

  /** A few attempts for throttling and network trouble; other errors go up at once. */
  private async retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i < 4; i++) {
      if (i) await Bun.sleep(400 * 2 ** (i - 1));
      try {
        return await fn();
      } catch (e) {
        last = e;
        if (isNotFound(e) || !RETRYABLE.test(`${errCode(e)} ${(e as Error)?.message}`)) break;
      }
    }
    throw wrap(last, what);
  }

  async put(path: string, data: Uint8Array) {
    const key = this.key(path);
    await this.retry(`put ${path}`, async () => {
      if (await this.needsChecksum()) return this.putWithChecksum(key, data);
      try {
        await this.client.write(key, data, { type: "application/octet-stream" });
      } catch (e) {
        // Object lock that the key may not see, or turned on since: the refusal names the header.
        if (!/Content-MD5|x-amz-checksum/i.test(String((e as Error)?.message))) throw e;
        this.checksum = Promise.resolve(true);
        await this.putWithChecksum(key, data);
      }
    });
  }

  /** Object lock is on: S3 then wants a checksum header with every PUT, which Bun's client does not send. Asked once. */
  private checksum: Promise<boolean> | undefined;
  private needsChecksum() {
    return (this.checksum ??= this.objectLock().then((l) => typeof l === "object"));
  }

  private async putWithChecksum(key: string, data: Uint8Array) {
    const body = new Uint8Array(data); // also when `data` is a view into a larger buffer
    const res = await this.signed("PUT", key, {
      headers: { "content-md5": createHash("md5").update(body).digest("base64"), "content-type": "application/octet-stream" },
      body,
      timeoutMs: 15 * 60_000,
    }).catch((e) => {
      throw Object.assign(new Error(`network: ${e?.message ?? e}`), { code: errCode(e) });
    });
    const text = await res.text();
    if (res.status === 200) return;
    throw Object.assign(new Error(tag(text, "Message") ?? `HTTP ${res.status}`), { code: tag(text, "Code") ?? (res.status >= 500 ? "ServiceUnavailable" : `HTTP${res.status}`) });
  }

  async get(path: string, range?: { offset: number; length: number }) {
    const f = this.client.file(this.key(path));
    try {
      const buf = await this.retry(`get ${path}`, () => (range ? f.slice(range.offset, range.offset + range.length) : f).arrayBuffer());
      if (range && buf.byteLength !== range.length) throw new TruncatedError(path);
      return new Uint8Array(buf);
    } catch (e) {
      if (isNotFound(e) || isNotFound((e as { cause?: unknown })?.cause)) throw new NotFoundError(path);
      throw e;
    }
  }

  async list(dir: string): Promise<FileInfo[]> {
    const prefix = `${this.key(dir)}/`;
    const out: FileInfo[] = [];
    let token: string | undefined;
    do {
      const page = await this.retry(`list ${dir}`, () => this.client.list({ prefix, maxKeys: 1000, ...(token ? { continuationToken: token } : {}) }));
      for (const c of page.contents ?? []) if (!c.key.endsWith("/")) out.push({ name: c.key.slice(this.base.length), size: c.size ?? 0 });
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async delete(path: string) {
    const key = this.key(path);
    await this.retry(`delete ${path}`, async () => {
      try {
        await this.client.delete(key);
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    });
  }

  async exists(path: string) {
    const key = this.key(path);
    return this.retry(`exists ${path}`, () => this.client.exists(key));
  }

  /** Versioning and object lock of the bucket: two signed GETs of bucket settings (Bun's client has no call for them). */
  async protection(): Promise<BucketProtection> {
    const versioning = await this.bucketGet("versioning").then(
      (r) => {
        if (r.status !== 200) return "unknown" as const;
        const st = tag(r.body, "Status");
        return st === "Enabled" ? ("enabled" as const) : st === "Suspended" ? ("suspended" as const) : ("off" as const);
      },
      () => "unknown" as const,
    );
    const lock = await this.objectLock();
    if (lock !== "unknown") this.checksum = Promise.resolve(typeof lock === "object");
    return { versioning, lock };
  }

  private objectLock(): Promise<BucketProtection["lock"]> {
    return this.bucketGet("object-lock").then(
      (r): BucketProtection["lock"] => {
        // No configuration: S3 answers 404 ObjectLockConfigurationNotFoundError (MinIO too)
        if (r.status === 404 && /ObjectLockConfigurationNotFound/i.test(r.body)) return "off";
        if (r.status !== 200) return "unknown";
        if (tag(r.body, "ObjectLockEnabled") !== "Enabled") return "off";
        const mode = tag(r.body, "Mode");
        const n = (x: string | null) => (x && /^\d+$/.test(x) ? Number(x) : null);
        return { mode: mode === "GOVERNANCE" || mode === "COMPLIANCE" ? mode : null, days: n(tag(r.body, "Days")), years: n(tag(r.body, "Years")) };
      },
      () => "unknown" as const,
    );
  }

  private async bucketGet(sub: string): Promise<{ status: number; body: string }> {
    const res = await this.signed("GET", "", { query: sub, timeoutMs: 15_000 });
    return { status: res.status, body: await res.text() };
  }

  /** A request signed with AWS Signature V4, for what Bun's client cannot send. `key` "": the bucket itself. */
  private async signed(method: string, key: string, r: { query?: string; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer>; timeoutMs: number }): Promise<Response> {
    const o = this.o;
    const ep = new URL(o.endpoint);
    const host = o.pathStyle ? ep.host : `${o.bucket}.${ep.host}`;
    const path = `/${[...(o.pathStyle ? [o.bucket] : []), ...(key ? key.split("/") : [])].map(awsEncode).join("/")}`;
    const query = r.query ? `${r.query}=` : "";
    const region = o.region || "us-east-1";
    const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const day = now.slice(0, 8);
    const payload = createHash("sha256").update(r.body ?? "").digest("hex");
    const signed: Record<string, string> = { ...r.headers, host, "x-amz-content-sha256": payload, "x-amz-date": now };
    const names = Object.keys(signed).sort();
    const canonical = [method, path, query, ...names.map((n) => `${n}:${signed[n]}`), "", names.join(";"), payload].join("\n");
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", now, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
    const hmac = (k: string | Buffer, v: string) => createHmac("sha256", k).update(v).digest();
    const sigKey = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), region), "s3"), "aws4_request");
    const sig = createHmac("sha256", sigKey).update(toSign).digest("hex");
    const { host: _host, ...headers } = signed;
    return fetch(`${ep.protocol}//${host}${path}${query ? `?${query}` : ""}`, {
      method,
      headers: { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}` },
      ...(r.body ? { body: r.body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(r.timeoutMs),
    });
  }

  async close() {}
}

/** The HTTP status S3 answers with for the usual codes (Bun's error does not carry it). */
const HTTP_OF: Record<string, number> = { SignatureDoesNotMatch: 403, InvalidAccessKeyId: 403, AccessDenied: 403, NoSuchBucket: 404, NoSuchKey: 404, PermanentRedirect: 301, AuthorizationHeaderMalformed: 400, SlowDown: 503 };

function errCode(e: unknown): string {
  return String((e as { code?: unknown })?.code ?? (e as { name?: unknown })?.name ?? "");
}

function isNotFound(e: unknown) {
  return /NoSuchKey|NotFound|ERR_S3_.*NOT_FOUND/i.test(errCode(e)) || /\b404\b|does not exist/i.test(String((e as Error)?.message ?? ""));
}

function wrap(e: unknown, what: string): Error {
  if (e instanceof S3StorageError) return e;
  const code = errCode(e) || "Error";
  const msg = (e as Error)?.message ?? String(e);
  const http = Number(/\b([45]\d\d)\b/.exec(msg)?.[1]) || HTTP_OF[code];
  const err = new S3StorageError(`S3 ${what}: ${code}${msg && msg !== code ? ` — ${msg}` : ""}`, code, http);
  (err as { cause?: unknown }).cause = e;
  return err;
}
