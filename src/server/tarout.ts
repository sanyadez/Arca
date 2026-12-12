/**
 * A snapshot (or part of it) as a tar stream, read straight from the repository: for one-time download
 * links (MCP restore_get, the web UI). POSIX ustar with PAX records for long names and big files.
 */
import type { Repository } from "../core/repo";
import { findNode, loadTree, splitPath, type TreeNode } from "../core/tree";

const enc = new TextEncoder();
const BLOCK = 512;

function octal(n: number, len: number) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function paxRecord(key: string, value: string) {
  const body = ` ${key}=${value}\n`;
  const b = enc.encode(body).length;
  let len = b + 1;
  while (String(len).length + b !== len) len = String(len).length + b;
  return `${len}${body}`;
}

function header(name: string, type: string, o: { mode: number; uid: number; gid: number; mtime: number; size: number; link?: string }) {
  const h = new Uint8Array(BLOCK);
  const put = (s: string, at: number, len: number) => h.set(enc.encode(s).subarray(0, len), at);
  put(name, 0, 100);
  put(octal(o.mode & 0o7777, 8), 100, 8);
  put(octal(Math.min(o.uid, 0o7777777), 8), 108, 8);
  put(octal(Math.min(o.gid, 0o7777777), 8), 116, 8);
  put(octal(Math.min(o.size, 0o77777777777), 12), 124, 12);
  put(octal(Math.max(0, Math.floor(o.mtime / 1000)), 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  if (o.link) put(o.link, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(octal(sum, 7) + " ", 148, 8);
  return h;
}

/** Header blocks of one entry: a PAX header first when the name, link or size do not fit ustar. */
function entryHeader(path: string, n: TreeNode): Uint8Array[] {
  const type = n.type === "dir" ? "5" : n.type === "symlink" ? "2" : "0";
  const name = n.type === "dir" ? `${path}/` : path;
  const size = n.type === "file" ? (n.size ?? 0) : 0;
  const pax: string[] = [];
  if (enc.encode(name).length > 100) pax.push(paxRecord("path", name));
  if (n.target && enc.encode(n.target).length > 100) pax.push(paxRecord("linkpath", n.target));
  if (size > 0o77777777777) pax.push(paxRecord("size", String(size)));
  const out: Uint8Array[] = [];
  if (pax.length) {
    const body = enc.encode(pax.join(""));
    out.push(header("PaxHeader", "x", { mode: 0o644, uid: 0, gid: 0, mtime: n.mtime, size: body.length }), body, pad(body.length));
  }
  out.push(header(name, type, { mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime, size, link: n.target }));
  return out;
}

const pad = (len: number) => new Uint8Array((BLOCK - (len % BLOCK)) % BLOCK);

async function* walk(repo: Repository, node: TreeNode, path: string): AsyncGenerator<Uint8Array> {
  yield* entryHeader(path, node);
  if (node.type === "file") {
    let n = 0;
    for (const id of node.content ?? []) {
      const b = await repo.loadBlob(id);
      n += b.length;
      yield b;
    }
    if (n !== (node.size ?? 0)) throw new Error(`${path}: size in the tree is ${node.size}, the data has ${n} bytes`);
    yield pad(n);
  } else if (node.type === "dir" && node.subtree) {
    // A hostile tree can name a link and a folder alike, or carry a type tar has no word for: the first name wins,
    // unknown types are left out, so no extractor is led to write through a link.
    const seen = new Set<string>();
    for (const c of (await loadTree(repo, node.subtree)).nodes) {
      if (seen.has(c.name) || !["file", "dir", "symlink"].includes(c.type)) continue;
      seen.add(c.name);
      yield* walk(repo, c, `${path}/${c.name}`);
    }
  }
}

/**
 * Tar of `path` inside a snapshot tree (the whole snapshot for ""). Entries are named relative to the
 * parent of `path`, so a folder unpacks into a folder of the same name; the whole snapshot unpacks into
 * a folder named `rootName`.
 */
export async function* snapshotTar(repo: Repository, rootTree: string, path: string, rootName: string): AsyncGenerator<Uint8Array> {
  const parts = splitPath(path);
  const node = await findNode(repo, rootTree, path);
  yield* walk(repo, parts.length ? node : { ...node, name: rootName }, parts.length ? parts.at(-1)! : rootName);
  yield new Uint8Array(BLOCK * 2);
}

/** Total size of a node: for the "how big is this" check before a reply. */
export async function nodeSize(repo: Repository, node: TreeNode, limit = Infinity): Promise<{ bytes: number; files: number }> {
  if (node.type === "file") return { bytes: node.size ?? 0, files: 1 };
  if (node.type !== "dir" || !node.subtree) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  for (const c of (await loadTree(repo, node.subtree)).nodes) {
    const s = await nodeSize(repo, c, limit - bytes);
    bytes += s.bytes;
    files += s.files;
    if (bytes > limit) break;
  }
  return { bytes, files };
}

/** An async generator as a byte stream, compressed with zstd. */
/** The receiver stopped reading (the browser cancelled the download): not a failure of the snapshot. */
export class DownloadStopped extends Error {
  override name = "DownloadStopped";
  constructor(readonly bytes: number) {
    super(`stopped by the browser after ${bytes} bytes`);
  }
}

export function zstdStream(gen: AsyncGenerator<Uint8Array>, onEnd: (err?: unknown) => void): ReadableStream<Uint8Array> {
  let total = 0;
  let stopped = false;
  const raw = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        const { value, done } = await gen.next();
        if (done) {
          ctl.close();
          onEnd();
        } else if (value.length) {
          total += value.length;
          ctl.enqueue(value);
        }
      } catch (e) {
        if (stopped) return; // a read still on its way when the receiver went
        onEnd(e);
        ctl.error(e);
      }
    },
    async cancel() {
      stopped = true;
      onEnd(new DownloadStopped(total));
      await gen.return(undefined).catch(() => {});
    },
  });
  return raw.pipeThrough(new CompressionStream("zstd" as any) as unknown as TransformStream<Uint8Array, Uint8Array>);
}
