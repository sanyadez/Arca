// A hostile repository (someone with its password) crafts trees: restore must stay inside its target.
import { afterAll, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restore } from "../src/core/restore";
import { encodeTree } from "../src/core/tree";
import { snapshotTar } from "../src/server/tarout";
import { insideRoot } from "../src/server/service";
import { cleanup, newRepo } from "./helpers";

afterAll(cleanup);
const base = { mode: 0o644, uid: 0, gid: 0, mtime: 0 };
const dir = (p: string) => mkdtemp(join(tmpdir(), p));

test("a node of unknown type after a link of the same name: no chmod or utimes through the link", async () => {
  const outside = await dir("arca-out-");
  const victim = join(outside, "victim");
  await writeFile(victim, "secret");
  await chmod(victim, 0o600);
  const before = (await stat(victim)).mtimeMs;
  const { repo } = await newRepo();
  const { id: tree } = await repo.saveBlob("tree" as any, encodeTree({ nodes: [
    { ...base, name: "x", type: "symlink", target: victim },
    { ...base, name: "x", type: "fifo" as any, mode: 0o4777, mtime: 86_400_000 },
  ] }));
  await repo.flush();
  const r = await restore(repo, tree, join(await dir("arca-t-"), "r"));
  const s = await stat(victim);
  expect(s.mode & 0o7777).toBe(0o600);
  expect(s.mtimeMs).toBe(before);
  expect(r.errors.map((e) => e.error).join()).toContain("unknown node type");
});

test("a restore target that is a link, or runs through one left by an earlier restore, is refused", async () => {
  const outside = await dir("arca-out-");
  const root = await dir("arca-root-");
  const { repo } = await newRepo();
  const { id: t1 } = await repo.saveBlob("tree" as any, encodeTree({ nodes: [{ ...base, name: "esc", type: "symlink", target: outside }] }));
  const { id: t2 } = await repo.saveBlob("tree" as any, encodeTree({ nodes: [{ ...base, name: "f", type: "file", content: [], size: 0 }] }));
  await repo.flush();
  await restore(repo, t1, join(root, "r1"));
  await expect(insideRoot(root, join(root, "r1/esc/new"))).rejects.toThrow("subdirectory");
  await expect(insideRoot(root, join(root, "r1/esc"))).rejects.toThrow("subdirectory");
  await insideRoot(root, join(root, "r2/new")); // a plain new folder is fine
  await expect(restore(repo, t2, join(root, "r1/esc"))).rejects.toThrow("symbolic link");
  expect(await lstat(join(outside, "f")).catch(() => null)).toBeNull();
});

test("tar of a hostile tree: a folder named like an earlier link and unknown types are left out", async () => {
  const { repo } = await newRepo();
  const { id: sub } = await repo.saveBlob("tree" as any, encodeTree({ nodes: [{ ...base, name: "passwd", type: "file", content: [], size: 0 }] }));
  const { id: tree } = await repo.saveBlob("tree" as any, encodeTree({ nodes: [
    { ...base, name: "a", type: "symlink", target: "/etc" },
    { ...base, name: "a", type: "dir", subtree: sub },
    { ...base, name: "p", type: "fifo" as any },
  ] }));
  await repo.flush();
  const chunks: Uint8Array[] = [];
  for await (const c of snapshotTar(repo, tree, "", "snap")) chunks.push(c);
  const text = Buffer.concat(chunks).toString("latin1");
  expect(text).toContain("snap/a");
  expect(text).not.toContain("a/passwd");
  expect(text).not.toContain("snap/p");
});
