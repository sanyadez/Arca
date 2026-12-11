/**
 * Web UI in a real browser (headless Chromium over the DevTools protocol): no page is wider than a 390 px
 * phone, and a folder in the snapshot browser can be ticked for restore. Skipped when Chromium is not installed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateConfig } from "../src/server/config";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { LocalBackend } from "../src/backends/local";
import { Repository } from "../src/core/repo";
import { FAST_KDF, SMALL_CHUNKER, cleanup, makeTree, tmp } from "./helpers";

const CHROME = process.env.ARCA_CHROME ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const ADMIN = "admin-token";

let svc: Service;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let snapId = "";
let dumpSnap = "";
let hookRun = 0;
let browser: Browser;

/** The bare minimum of the DevTools protocol: one page, evaluate, navigate, viewport. */
class Browser {
  private proc!: ReturnType<typeof Bun.spawn>;
  private ws!: WebSocket;
  private id = 0;
  private pending = new Map<number, (v: any) => void>();
  errors: string[] = [];

  async open() {
    const port = 9400 + Math.floor(Math.random() * 500);
    this.proc = Bun.spawn([CHROME!, "--headless", `--remote-debugging-port=${port}`, "--no-sandbox", "--hide-scrollbars", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    let list: any;
    for (let i = 0; i < 100 && !list; i++) {
      await Bun.sleep(100);
      list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => null);
    }
    this.ws = new WebSocket(list.find((t: any) => t.type === "page").webSocketDebuggerUrl);
    await new Promise((r) => (this.ws.onopen = r));
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && this.pending.has(m.id)) this.pending.get(m.id)!(m.result ?? m.error);
      if (m.method === "Runtime.exceptionThrown") this.errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
    };
    await this.send("Page.enable");
    await this.send("Runtime.enable");
  }
  send(method: string, params: any = {}) {
    return new Promise<any>((r) => {
      const i = ++this.id;
      this.pending.set(i, r);
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async eval(expression: string) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    return r.result?.value;
  }
  viewport(width: number, height: number) {
    const mobile = width < 768;
    return this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  }
  /** Open a page by hash and wait until the router has drawn it and pending loads have settled. */
  async go(hash: string) {
    await this.send("Page.navigate", { url: `${base}/?r=${Math.random()}#/${hash}` });
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(100);
      if (await this.eval(`!!document.querySelector("#page")?.children.length && !document.querySelector("#page .sk, #page .spin")`)) break;
    }
    await Bun.sleep(300);
  }
  close() {
    this.ws?.close();
    this.proc?.kill();
  }
}

beforeAll(async () => {
  if (!CHROME) return;
  const root = await tmp("arca-test-ui-");
  await makeTree(join(root, "src"));
  await Repository.init(new LocalBackend(join(root, "repo")), "pw", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
  await writeFile(join(root, "pass"), "pw\n");
  const cfg = validateConfig(
    {
      dataDir: join(root, "data"),
      tokens: [{ name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] }],
      repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass") } },
      sources: {
        "documents-with-a-rather-long-name": { path: join(root, "src"), repo: "main", schedule: "0 3 * * *" },
        broken: { path: join(root, "missing"), repo: "main", schedule: "30 */6 * * *" },
        "agent-reports": { path: "inbox://agent-reports", repo: "main", description: "Reports an agent saves" },
        "app-dump": {
          path: "command://local",
          repo: "main",
          command: { preset: "custom", command: "seq 1 3000", minBytes: 1 },
          hooks: { before: { command: "echo stopping app" }, after: { command: "echo 'Bind for 0.0.0.0:3000 failed: port is already allocated' >&2; exit 1" } },
        },
      },
    },
    root,
  );
  svc = new Service(cfg, () => {}, new RunsDb(":memory:"));
  await svc.runBackup("documents-with-a-rather-long-name", "manual").done;
  await svc.runBackup("broken", "manual").done.catch(() => {});
  const dump = await svc.runBackup("app-dump", "manual").done;
  dumpSnap = dump.snapshot!;
  hookRun = dump.id;
  const handler = makeHandler(svc);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  base = `http://127.0.0.1:${server.port}`;
  const snaps: any = await (await handler(new Request(`${base}/api/snapshots`, { headers: { authorization: `Bearer ${ADMIN}` } }))).json();
  snapId = (snaps.snapshots ?? snaps).find((x: any) => x.source === "documents-with-a-rather-long-name").id;
  browser = new Browser();
  await browser.open();
  await browser.send("Page.navigate", { url: `${base}/` });
  await Bun.sleep(500);
  await browser.eval(`fetch('/api/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:${JSON.stringify(ADMIN)}})}).then(r=>r.status)`);
}, 60_000);

afterAll(async () => {
  browser?.close();
  server?.stop(true);
  await svc?.stop();
  await cleanup();
});

describe.skipIf(!CHROME)("web UI in a browser", () => {
  test("no page scrolls sideways on a 390 px phone", async () => {
    await browser.viewport(390, 844);
    const pages = ["", "sources", "sources/documents-with-a-rather-long-name", "sources/agent-reports", "sources/new", "snapshots", `snapshots/main/${snapId}`, "runs", "clients", "repositories", "access", "recovery", "settings", "settings/notifications", "more", `snapshots/main/${dumpSnap}`, `runs/${hookRun}`];
    const wide: string[] = [];
    for (const p of pages) {
      await browser.go(p);
      // Wider than the screen: the page itself, or any box that sticks out of it, unless it sits in a
      // container that scrolls sideways on purpose (a wide table, a code line). A box clipped by an
      // overflow: hidden parent counts too: its content is cut off.
      const r = await browser.eval(`(() => {
        const scrolls = (e) => { for (let p = e.parentElement; p && p.id !== "page"; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === "auto" || o === "scroll") return true; } return false; };
        const out = [...document.querySelectorAll("#page *")].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > 391 && !scrolls(e));
        const leaves = out.filter((e) => !out.some((o) => o !== e && e.contains(o)));
        const name = (e) => e.tagName.toLowerCase() + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\\s+/).join(".") : "");
        return { w: document.documentElement.scrollWidth, who: leaves.slice(0, 4).map((e) => name(e) + " " + Math.round(e.getBoundingClientRect().right)) };
      })()`);
      if (r.w > 390 || r.who.length) wide.push(`#/${p}: ${r.w}px (${r.who.join(", ")})`);
    }
    expect(wide).toEqual([]);
    expect(browser.errors).toEqual([]);
  }, 120_000);

  test("the database / command wizard: test a command, no sideways scroll on a phone", async () => {
    await browser.viewport(390, 844);
    await browser.go("sources/new");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const q = (s) => document.querySelector(s);
      const type = (s, v) => { const e = q(s); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); };
      q("[data-type=command]").click();
      await w(200);
      type("#f-name", "seq-dump");
      q("#next").click();
      await w(300);
      q("[data-preset-kind=custom]").click();
      await w(200);
      type("#f-command", "seq 1 3000");
      q("#f-minsize").value = "0";
      q("#f-minsize").dispatchEvent(new Event("input", { bubbles: true }));
      const nextBefore = q("#next").disabled;
      q("#run-test").click();
      for (let i = 0; i < 50 && !q(".test-stats"); i++) await w(100);
      return { nextBefore, nextAfter: q("#next").disabled, ok: !!q("#cmd-right .notice.ok"), width: document.documentElement.scrollWidth };
    })()`);
    expect(r).toEqual({ nextBefore: true, nextAfter: false, ok: true, width: 390 });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("a run whose After command failed offers to run it again", async () => {
    await browser.viewport(1440, 900);
    await browser.go(`runs/${hookRun}`);
    const r = await browser.eval(`(() => ({ banner: document.querySelector(".after-banner b")?.textContent, steps: document.querySelectorAll(".after-step").length, stages: [...document.querySelectorAll(".stage-top b")].map((b) => b.textContent.trim()) }))()`);
    expect(r).toEqual({ banner: "After command failed: app-dump may still be stopped", steps: 2, stages: ["Before", "Backup", "After"] });
  }, 30_000);

  test("the ⋯ menu works from the keyboard and gives focus back", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources");
    const r = await browser.eval(`(async () => {
      const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      const b = document.querySelector("[data-menu]");
      b.focus();
      b.click();
      const first = document.activeElement.textContent.trim();
      key("ArrowDown");
      const second = document.activeElement.textContent.trim();
      key("End");
      const last = document.activeElement.textContent.trim();
      key("Escape");
      return { first, second, last, open: !!document.querySelector(".menu"), back: document.activeElement === b };
    })()`);
    expect(r).toEqual({ first: "Back up now", second: "Edit", last: "Runs", open: false, back: true });
  }, 60_000);

  test("a table row opens with Enter", async () => {
    await browser.go("sources");
    const r = await browser.eval(`(async () => {
      const row = document.querySelector("tr.click[data-name='broken']");
      const tabbable = row.tabIndex === 0;
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return { tabbable, hash: location.hash };
    })()`);
    expect(r).toEqual({ tabbable: true, hash: "#/sources/broken" });
  }, 60_000);

  test("filters are dropdowns: keyboard, type-ahead, change event, clear", async () => {
    await browser.viewport(1440, 900);
    await browser.go("snapshots");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      const native = document.querySelector("#f-status");
      const trig = document.querySelector("#f-status-dd");
      const out = { hidden: getComputedStyle(native).display === "none", role: trig.getAttribute("role") };
      let changed = 0;
      native.addEventListener("change", () => changed++);
      trig.focus();
      key("ArrowDown");
      out.open = trig.getAttribute("aria-expanded") === "true" && !!document.querySelector(".dd-panel [role=listbox]");
      key("o"); // type-ahead: "OK"
      out.active = document.getElementById(trig.getAttribute("aria-activedescendant"))?.textContent.trim();
      key("Enter");
      await w(50);
      out.value = native.value;
      out.changed = changed;
      out.closed = !document.querySelector(".dd-panel") && document.activeElement === trig;
      out.applied = trig.closest(".dd-filt").classList.contains("applied");
      document.querySelector("#f-status-dd").closest(".dd-filt").querySelector(".dd-clear").click();
      await w(50);
      out.cleared = document.querySelector("#f-status").value;
      return out;
    })()`);
    expect(r).toEqual({ hidden: true, role: "combobox", open: true, active: "OK", value: "ok", changed: 1, closed: true, applied: true, cleared: "" });
  }, 60_000);

  test("Escape closes an open dropdown in a dialog, not the dialog", async () => {
    await browser.go("access");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector("#new").click();
      await w(300);
      document.querySelector("#t-exp-dd").click();
      await w(50);
      const open = !!document.querySelector(".dd-panel");
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await w(50);
      const res = { open, panelGone: !document.querySelector(".dd-panel"), dialog: !!document.querySelector(".modal") };
      document.querySelector(".modal [data-v='__cancel']").click();
      return res;
    })()`);
    expect(r).toEqual({ open: true, panelGone: true, dialog: true });
  }, 60_000);

  test("a folder in the snapshot browser can be ticked", async () => {
    await browser.viewport(1440, 900);
    await browser.go(`snapshots/main/${snapId}`);
    const r = await browser.eval(`(() => {
      const row = document.querySelector("tr[data-dir='1']");
      const box = row.querySelector("input[data-sel]");
      box.click();
      return { checked: box.checked, picked: row.classList.contains("picked"), stillHere: location.hash.endsWith(${JSON.stringify(snapId)}) };
    })()`);
    expect(r).toEqual({ checked: true, picked: true, stillHere: true });
  }, 60_000);
});
