/**
 * A small in-memory WebDAV server for the tests: PUT, GET (Range), HEAD, DELETE, MKCOL, MOVE, PROPFIND Depth 0/1,
 * Basic auth, RFC 4331 quota. Faults on request: no MOVE, no Range (200 with the whole file), a few 503s with
 * Retry-After, a full disk (507), a body cut off on the first PUT.
 */
export interface FakeDavOptions {
  user?: string;
  pass?: string;
  /** Base path the share lives under, e.g. "/remote.php/dav/files/u/". */
  root?: string;
  noMove?: boolean;
  noRange?: boolean;
  /** This many requests answer 503 with Retry-After first. */
  flaky?: number;
  retryAfter?: string;
  full?: boolean;
  /** Quota to report: total bytes. */
  quota?: number;
  tls?: { cert: string; key: string };
}

export function fakeDav(o: FakeDavOptions = {}) {
  const root = o.root ?? "/dav/";
  const files = new Map<string, { data: Uint8Array; mtime: number }>();
  const dirs = new Set<string>([""]);
  const calls: string[] = [];
  let flaky = o.flaky ?? 0;
  const opts = { ...o };
  const parent = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const rel = (pathname: string) => decodeURIComponent(pathname).slice(root.length).replace(/\/+$/, "");
  const href = (p: string, dir: boolean) => root + p.split("/").filter(Boolean).map(encodeURIComponent).join("/") + (dir && p ? "/" : "");
  const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const used = () => [...files.values()].reduce((a, f) => a + f.data.length, 0);

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    ...(o.tls ? { tls: o.tls } : {}),
    async fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${decodeURIComponent(u.pathname)}`);
      if (opts.user !== undefined) {
        const want = `Basic ${Buffer.from(`${opts.user}:${opts.pass ?? ""}`).toString("base64")}`;
        if (req.headers.get("authorization") !== want) return new Response("no", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="dav"' } });
      }
      if (flaky > 0) {
        flaky--;
        return new Response("busy", { status: 503, headers: { "Retry-After": opts.retryAfter ?? "0" } });
      }
      const dp = decodeURIComponent(u.pathname);
      if (!dp.startsWith(root) && dp + "/" !== root) return new Response(null, { status: 404 });
      const p = dp + "/" === root ? "" : rel(u.pathname);
      switch (req.method) {
        case "MKCOL":
          if (dirs.has(p) || files.has(p)) return new Response(null, { status: 405 });
          if (!dirs.has(parent(p))) return new Response(null, { status: 409 });
          dirs.add(p);
          return new Response(null, { status: 201 });
        case "PUT": {
          if (!dirs.has(parent(p))) return new Response(null, { status: 409 });
          if (opts.full) return new Response(null, { status: 507 });
          const data = new Uint8Array(await req.arrayBuffer());
          files.set(p, { data, mtime: Date.now() });
          return new Response(null, { status: 201 });
        }
        case "GET":
        case "HEAD": {
          const f = files.get(p);
          if (!f) return new Response(null, { status: dirs.has(p) ? 405 : 404 });
          const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
          if (r && !opts.noRange) {
            const a = Number(r[1]);
            if (a >= f.data.length) return new Response(null, { status: 416 });
            const part = f.data.slice(a, Number(r[2]) + 1);
            return new Response(req.method === "HEAD" ? null : part, { status: 206, headers: { "Content-Range": `bytes ${a}-${a + part.length - 1}/${f.data.length}` } });
          }
          return new Response(req.method === "HEAD" ? null : f.data, { status: 200, headers: { "Content-Length": String(f.data.length) } });
        }
        case "DELETE": {
          if (files.delete(p)) return new Response(null, { status: 204 });
          if (dirs.has(p) && p) {
            for (const k of [...files.keys()]) if (k.startsWith(`${p}/`)) files.delete(k);
            for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d);
            return new Response(null, { status: 204 });
          }
          return new Response(null, { status: 404 });
        }
        case "MOVE": {
          if (opts.noMove) return new Response(null, { status: 405 });
          const f = files.get(p);
          if (!f) return new Response(null, { status: 404 });
          const dest = rel(new URL(req.headers.get("destination") ?? "", req.url).pathname);
          if (!dirs.has(parent(dest))) return new Response(null, { status: 409 });
          const existed = files.has(dest);
          if (existed && req.headers.get("overwrite") === "F") return new Response(null, { status: 412 });
          files.delete(p);
          files.set(dest, f);
          return new Response(null, { status: existed ? 204 : 201 });
        }
        case "PROPFIND": {
          const depth = req.headers.get("depth") ?? "infinity";
          if (depth === "infinity") return new Response(null, { status: 403 });
          if (!dirs.has(p) && !files.has(p)) return new Response(null, { status: 404 });
          const entry = (q: string, dir: boolean) => {
            const f = files.get(q);
            const props = dir ? `<D:resourcetype><D:collection/></D:resourcetype>` : `<D:resourcetype/><D:getcontentlength>${f!.data.length}</D:getcontentlength><D:getlastmodified>${new Date(f!.mtime).toUTCString()}</D:getlastmodified>`;
            const quota = q === "" && opts.quota ? `<D:quota-available-bytes>${opts.quota - used()}</D:quota-available-bytes><D:quota-used-bytes>${used()}</D:quota-used-bytes>` : "";
            return `<D:response><D:href>${xmlEsc(href(q, dir))}</D:href><D:propstat><D:prop>${props}${quota}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat><D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`;
          };
          const out = [entry(p, dirs.has(p))];
          if (depth === "1" && dirs.has(p)) {
            const pre = p ? `${p}/` : "";
            for (const d of dirs) if (d && parent(d) === p && d.startsWith(pre)) out.push(entry(d, true));
            for (const k of files.keys()) if (parent(k) === p) out.push(entry(k, false));
          }
          return new Response(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${out.join("")}</D:multistatus>`, { status: 207, headers: { "Content-Type": "application/xml; charset=utf-8" } });
        }
      }
      return new Response(null, { status: 501 });
    },
  });
  const base = `${o.tls ? "https" : "http"}://127.0.0.1:${server.port}${root}`;
  return {
    server,
    base,
    url: `${o.tls ? "webdav" : "webdav+http"}://127.0.0.1:${server.port}${root.replace(/\/$/, "")}`,
    files,
    dirs,
    calls,
    opts,
    setFlaky: (n: number) => (flaky = n),
  };
}
