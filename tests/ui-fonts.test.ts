// The web UI's fonts come from the server: woff2 files, no font CDN anywhere in the UI.
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { serveUi } from "../src/server/ui";

test("the server serves Inter and JetBrains Mono as woff2", async () => {
  for (const f of ["Inter", "JetBrainsMono"]) {
    const r = await serveUi(`/assets/fonts/${f}.woff2`, new Request("http://x/"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("font/woff2");
    const b = new Uint8Array(await r.arrayBuffer());
    expect(new TextDecoder().decode(b.slice(0, 4))).toBe("wOF2");
    expect(b.length).toBeGreaterThan(20_000);
  }
  const css = await (await serveUi("/assets/tokens.css", new Request("http://x/"))).text();
  expect(css).toContain("url('/assets/fonts/Inter.woff2')");
});

test("no font or style comes from another host", async () => {
  const dir = new URL("../src/ui/", import.meta.url).pathname;
  for (const file of new Glob("**/*.{js,css,html}").scanSync(dir)) {
    const src = await Bun.file(dir + file).text();
    expect(src).not.toMatch(/fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr|unpkg\.com|@import\s+url\(\s*['"]?https?:/);
  }
});
