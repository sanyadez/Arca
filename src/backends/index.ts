/**
 * Storage by URL: a path or `local:/path` is a local directory, `sftp://user@host:port/path` is SFTP,
 * `s3://endpoint/bucket/prefix` (or `s3+http://…`) is an S3-compatible bucket, `webdav://host/path` (or
 * `webdav+http://…`) a WebDAV folder.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LocalBackend } from "./local";
import { S3Backend, parseS3Url, type S3Credentials, type S3Location } from "./s3";
import { SftpBackend, parseSftpUrl, type SftpOptions } from "./sftp";
import type { Backend } from "./types";
import { WebdavBackend, isWebdavUrl, parseWebdavUrl, type WebdavCredentials } from "./webdav";

export type { Backend } from "./types";

export interface BackendExtra extends Partial<SftpOptions> {
  /** For s3://: region and addressing (override the URL query) and the keys (else AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY). */
  s3?: Partial<Pick<S3Location, "region" | "pathStyle">> & Partial<S3Credentials>;
  /** For webdav://: the login (else ARCA_WEBDAV_USER / ARCA_WEBDAV_PASSWORD) and the pinned CA or fingerprint. */
  webdav?: Partial<WebdavCredentials> & { ca?: string; fingerprint?: string };
}

export { isWebdavUrl } from "./webdav";

export const isS3Url = (url: string) => /^s3(\+https?)?:\/\//.test(url);

export function openBackend(url: string, extra: BackendExtra = {}): Backend {
  if (isS3Url(url)) {
    const { s3 } = extra;
    const loc = parseS3Url(url);
    const accessKeyId = s3?.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = s3?.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) throw new Error(`S3 keys are missing for ${url} (set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY)`);
    return new S3Backend({
      ...loc,
      region: s3?.region ?? loc.region ?? process.env.AWS_REGION,
      pathStyle: s3?.pathStyle ?? loc.pathStyle,
      accessKeyId,
      secretAccessKey,
    });
  }
  if (isWebdavUrl(url)) {
    const loc = parseWebdavUrl(url);
    const w = extra.webdav;
    const username = w?.username ?? process.env.ARCA_WEBDAV_USER;
    const password = w?.password ?? process.env.ARCA_WEBDAV_PASSWORD;
    const ca = w?.ca ?? (process.env.ARCA_WEBDAV_CA ? readFileSync(process.env.ARCA_WEBDAV_CA, "utf8") : undefined);
    return new WebdavBackend({ ...loc, fingerprint: w?.fingerprint ?? loc.fingerprint, ca, username, password });
  }
  const { s3: _s3, webdav: _w, ...sftp } = extra;
  if (url.startsWith("sftp://")) return new SftpBackend({ ...parseSftpUrl(url), ...sftp });
  if (url.startsWith("local:")) return new LocalBackend(resolve(url.slice("local:".length)));
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) throw new Error(`Unknown storage type: ${url}`);
  return new LocalBackend(resolve(url));
}
