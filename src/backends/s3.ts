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
import { type Backend, type FileInfo, NotFoundError, checkPath } from "./types";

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
    await this.retry(`put ${path}`, () => this.client.write(key, data, { type: "application/octet-stream" }));
  }

  async get(path: string, range?: { offset: number; length: number }) {
    const f = this.client.file(this.key(path));
    try {
      const buf = await this.retry(`get ${path}`, () => (range ? f.slice(range.offset, range.offset + range.length) : f).arrayBuffer());
      if (range && buf.byteLength !== range.length) throw new Error(`File is shorter than expected: ${path}`);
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
