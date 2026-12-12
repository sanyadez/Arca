/**
 * The web UI is plain JavaScript with no build step: a name that is used but never declared or imported only fails
 * in the browser, often inside a catch. tsc (a dev dependency) checks the UI for exactly those errors; its other
 * complaints about untyped JS are ignored.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
// Cannot find name (and "did you mean"), no such export, no such module, used before its declaration.
const CODES = ["TS2304", "TS2552", "TS2305", "TS2724", "TS2307", "TS2448", "TS2449", "TS2450"];

test("the web UI uses no undeclared names", async () => {
  const p = Bun.spawn(
    [process.execPath, join(ROOT, "node_modules/typescript/lib/tsc.js"), "--noEmit", "--allowJs", "--checkJs", "--skipLibCheck", "--target", "es2022", "--module", "esnext",
      "--moduleResolution", "bundler", "--lib", "dom,dom.iterable,es2023", "src/ui/app.js"],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(p.stdout).text();
  await p.exited;
  const bad = out.split("\n").filter((l) => CODES.some((c) => l.includes(`error ${c}:`)));
  expect(out).toContain("src/ui/"); // tsc really checked the UI
  expect(bad).toEqual([]);
}, 120_000);

test("every icon the web UI names is in the sprite", async () => {
  const { SPRITE } = await import("../src/ui/icons.js");
  const have = new Set([...SPRITE.matchAll(/<symbol id="i-([a-z0-9-]+)"/g)].map((m) => m[1]));
  const used = new Map<string, string>();
  for await (const f of new Bun.Glob("src/ui/**/*.js").scan(ROOT)) {
    const src = await Bun.file(join(ROOT, f)).text();
    // icon("name"), icon: "name" (menus, presets) and data-icon="name" (dropdown options)
    for (const m of src.matchAll(/\bicon\(\s*"([a-z0-9-]+)"|\bicon: "([a-z0-9-]+)"|data-icon="([a-z0-9-]+)"/g)) used.set((m[1] ?? m[2] ?? m[3])!, f);
  }
  expect(used.size).toBeGreaterThan(50);
  expect([...used].filter(([name]) => !have.has(name)).map(([name, f]) => `${name} (${f})`)).toEqual([]);
});

test("no event handler reads e.currentTarget after an await (it is null by then)", async () => {
  const bad: string[] = [];
  for await (const f of new Bun.Glob("src/ui/**/*.js").scan(ROOT)) {
    const src = await Bun.file(join(ROOT, f)).text();
    for (const m of src.matchAll(/\be\.currentTarget\b/g)) {
      const before = src.slice(0, m.index);
      // the function opened most recently before the read; only an async one can have awaited
      const start = Math.max(before.lastIndexOf("(e) =>"), before.lastIndexOf("function "));
      if (start < 0 || !/async\s*$/.test(before.slice(Math.max(0, start - 8), start))) continue;
      if (/\bawait\b/.test(before.slice(start))) bad.push(`${f}:${before.split("\n").length}`);
    }
  }
  expect(bad).toEqual([]);
});
