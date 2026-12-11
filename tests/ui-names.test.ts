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
