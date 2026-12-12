/**
 * Web UI in a real browser (headless Chromium over the DevTools protocol): no page is wider than a 390 px
 * phone, and a folder in the snapshot browser can be ticked for restore. Skipped when Chromium is not installed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/server/config";
import { Service } from "../src/server/service";
import { RunsDb } from "../src/server/db";
import { ConfigStore } from "../src/server/configstore";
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
let rtRun = 0;
let browser: Browser;
let serverZone = "";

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
      // A page that catches its own bug reports it with console.error (loadFailed): that is a failure too.
      // A page left with unsaved input asks "Leave site?" when the next test opens another page: leave.
      if (m.method === "Page.javascriptDialogOpening" && m.params.type === "beforeunload") this.send("Page.handleJavaScriptDialog", { accept: true });
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") this.errors.push(m.params.args.map((a: any) => a.description ?? a.value).join(" "));
    };
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    // focus and blur work as in a window that has the focus
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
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
  /** Open a page by hash and wait until the router has drawn it and pending loads have settled. False: it never
   *  got past its skeleton. */
  async go(hash: string) {
    await this.send("Page.navigate", { url: `${base}/?r=${Math.random()}#/${hash}` });
    let drawn = false;
    for (let i = 0; i < 50 && !drawn; i++) {
      await Bun.sleep(100);
      drawn = await this.eval(`!!document.querySelector("#page")?.children.length && !document.querySelector("#page .sk, #page .spin")`);
    }
    await Bun.sleep(300);
    return drawn;
  }
  /** A real mouse click (pointerdown, mousedown, focus, pointerup, click) at a point of the viewport. */
  async click(x: number, y: number) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await Bun.sleep(150);
  }
  /** A real key press, with the browser's own default action (Tab moves the focus). */
  async key(key: string, shift = false) {
    const code = key === "Tab" ? 9 : key === "Escape" ? 27 : 0;
    const p = { key, code: key, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...p });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...p });
    await Bun.sleep(100);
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
  const raw = {
      dataDir: join(root, "data"),
      tokens: [{ name: "admin", sha256: hashToken(ADMIN), scopes: ["admin"] }],
      repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass") } },
      sources: {
        "documents-with-a-rather-long-name": { path: join(root, "src"), repo: "main", schedule: "0 3 * * *" },
        broken: { path: join(root, "missing"), repo: "main", schedule: "30 */6 * * *" },
        "agent-reports": { path: "inbox://agent-reports", repo: "main", description: "Reports an agent saves" },
        // never run, nothing uploaded: the empty states
        "empty-inbox": { path: "inbox://empty-inbox", repo: "main" },
        "never-run": { path: join(root, "src"), repo: "main" },
        "app-dump": {
          path: "command://local",
          repo: "main",
          command: { preset: "custom", command: "seq 1 3000", minBytes: 1 },
          hooks: { before: { command: "echo stopping app" }, after: { command: "echo 'Bind for 0.0.0.0:3000 failed: port is already allocated' >&2; exit 1" } },
        },
      },
    };
  // a config file, as on a real server: pages that change the config (SSH lines, keys) need it
  await writeFile(join(root, "config.json"), JSON.stringify(raw));
  const cfg = validateConfig(raw, root);
  svc = new Service(cfg, () => {}, new RunsDb(":memory:"), new ConfigStore(join(root, "config.json")));
  await svc.runBackup("documents-with-a-rather-long-name", "manual").done;
  await svc.runBackup("broken", "manual").done.catch(() => {});
  const dump = await svc.runBackup("app-dump", "manual").done;
  dumpSnap = dump.snapshot!;
  hookRun = dump.id;
  rtRun = (await svc.runRestoreTest("main", "manual").done).id;
  const handler = makeHandler(svc);
  // The server's zone as the web UI sees it can be set by a test (the process zone cannot change at run time).
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (r) => {
      const res = await handler(r);
      if (!serverZone || r.method !== "GET" || new URL(r.url).pathname !== "/api/session" || !res.ok) return res;
      const j: any = await res.json();
      if (j.server) j.server.timeZone = serverZone;
      return Response.json(j, { status: res.status });
    },
  });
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
  const PHONE_PAGES = () => ["", "sources", "sources/documents-with-a-rather-long-name", "sources/agent-reports", "sources/empty-inbox", "sources/never-run", "sources/new", "snapshots", `snapshots/main/${snapId}`, "runs", "clients", "repositories", "access", "recovery", "settings", "settings/notifications", "more", `snapshots/main/${dumpSnap}`, `runs/${hookRun}`, `runs/${rtRun}`];

  /** Pages wider than a 390 px phone, or stuck on their skeleton. */
  async function widePages() {
    await browser.viewport(390, 844);
    const wide: string[] = [];
    for (const p of PHONE_PAGES()) {
      if (!(await browser.go(p))) wide.push(`#/${p}: never drawn`);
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
    return wide;
  }

  test("no page scrolls sideways on a 390 px phone", async () => {
    browser.errors = [];
    expect(await widePages()).toEqual([]);
    expect(browser.errors).toEqual([]);
  }, 120_000);

  test("nor in Ukrainian, with a long time zone name shown next to times", async () => {
    // The server's zone differs from the browser's, so times say which zone they are in.
    serverZone = "America/Argentina/ComodRivadavia";
    await browser.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
    await browser.go("");
    await browser.eval(`localStorage.setItem("arca-lang", "uk")`);
    browser.errors = [];
    try {
      const zoneShown = async () => {
        await browser.go("sources");
        return browser.eval(`document.documentElement.lang + " " + document.querySelector("#sub").textContent.includes("America/Argentina/ComodRivadavia")`);
      };
      expect(await zoneShown()).toBe("uk true");
      expect(await widePages()).toEqual([]);
      expect(browser.errors).toEqual([]);
    } finally {
      await browser.eval(`localStorage.removeItem("arca-lang")`);
      await browser.send("Emulation.setTimezoneOverride", { timezoneId: "" });
      serverZone = "";
    }
  }, 180_000);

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

  test("a running test shows time and output so far; Cancel stops the command", async () => {
    await browser.viewport(1280, 900);
    await browser.go("sources/new");
    const pidFile = join(tmpdir(), `arca-ui-test-${process.pid}.pid`);
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const q = (s) => document.querySelector(s);
      const type = (s, v) => { const e = q(s); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); };
      q("[data-type=command]").click();
      await w(200);
      type("#f-name", "loop-dump");
      q("#next").click();
      await w(300);
      q("[data-preset-kind=custom]").click();
      await w(200);
      type("#f-command", ${JSON.stringify(`sh -c 'echo $$ > ${pidFile}; while :; do echo line; sleep 0.1; done'`)});
      q("#run-test").click();
      for (let i = 0; i < 40 && !/received/.test(q("#test-progress")?.textContent ?? ""); i++) await w(100);
      await w(1200);
      const progress = q("#test-progress")?.textContent ?? "";
      q("#cancel-test").click();
      for (let i = 0; i < 30 && !q("#run-test"); i++) await w(100);
      return { progress, back: !!q("#run-test"), result: !!q(".test-stats") };
    })()`);
    expect(r.progress).toMatch(/^0:0[1-9] · [\d.,]+ (B|KiB) received$/);
    expect(r).toMatchObject({ back: true, result: false });
    const pid = Number(await Bun.file(pidFile).text());
    await rm(pidFile, { force: true });
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(100);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("SSH hosts other sources use are offered in a list; New host gives the fields", async () => {
    const saved = svc.cfg.sources;
    svc.applyConfig({ ...svc.cfg, sources: { ...saved, "db-over-ssh": { path: "ssh://arca-src@db.example.lan:2222", repo: "main", ssh: { forced: true }, command: { preset: "postgres", container: "pg", db: "app", user: "app" } } } });
    try {
      await browser.viewport(1280, 900);
      await browser.go("sources/new");
      const r = await browser.eval(`(async () => {
        const w = (ms) => new Promise((r) => setTimeout(r, ms));
        const q = (s) => document.querySelector(s);
        q("[data-type=command]").click();
        await w(200);
        q("[data-run-on=ssh]").click();
        await w(300);
        const sel = q("#f-known-host");
        const first = { options: [...sel.options].map((o) => o.textContent.trim()), meta: sel.options[0].dataset.meta, hostField: !!q("#f-host") };
        sel.value = "__new";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        await w(300);
        return { first, after: { hostField: !!q("#f-host"), host: q("#f-host")?.value, user: q("#f-user")?.value, port: q("#f-port")?.value } };
      })()`);
      expect(r.first.options).toEqual(["arca-src@db.example.lan:2222", "New host…"]);
      expect(r.first.meta).toBe("db-over-ssh");
      expect(r.first.hostField).toBe(false);
      expect(r.after).toEqual({ hostField: true, host: "", user: "arca-src", port: "22" });
      expect(browser.errors).toEqual([]);
    } finally {
      svc.applyConfig({ ...svc.cfg, sources: saved });
    }
  }, 60_000);

  test("a client source in a repository with other sources gets the shared-password warning; its own repository does not", async () => {
    const saved = svc.cfg;
    svc.applyConfig({
      ...saved,
      tokens: [...saved.tokens, { name: "laptop", sha256: hashToken("laptop-token"), scopes: ["client"] }],
      repos: { ...saved.repos, "laptop-own": { ...saved.repos.main! } },
    });
    try {
      await browser.viewport(1280, 900);
      await browser.go("sources/new?client=laptop");
      const r = await browser.eval(`(async () => {
        const w = (ms) => new Promise((r) => setTimeout(r, ms));
        const q = (s) => document.querySelector(s);
        await w(300);
        const shared = q("#shared-repo")?.textContent ?? null;
        const sel = q("#f-repo");
        sel.value = "laptop-own";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        await w(300);
        return { shared, own: !!q("#shared-repo") };
      })()`);
      expect(r.shared).toContain("can read all of them");
      expect(r.own).toBe(false);
      expect(browser.errors).toEqual([]);
    } finally {
      svc.applyConfig(saved);
    }
  }, 60_000);

  test("Copy over plain http: a hidden field inside the open dialog, else the text selected with Press Ctrl+C", async () => {
    await browser.viewport(1280, 900);
    await browser.go("repositories?new=1");
    // as on http://: no navigator.clipboard; execCommand reports what it would copy and from where
    const stub = (works: boolean) => browser.eval(`(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      window.__copied = [];
      document.execCommand = (c) => { const a = document.activeElement; window.__copied.push({ c, text: a.value, inModal: !!a.closest(".modal") }); return ${works}; };
      return true;
    })()`);
    const clickCopy = async () => {
      const r = await browser.eval(`(() => { const b = document.querySelector("#copy-pass"); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, pass: document.querySelector("#f-pass, #r-pass, input[type=password]")?.value ?? null }; })()`);
      await browser.click(r.x, r.y);
      await Bun.sleep(200);
      return r;
    };
    await stub(true);
    await clickCopy();
    const one = await browser.eval(`({ copied: window.__copied, toast: document.querySelector(".toasts")?.textContent ?? "", dialogs: document.querySelectorAll(".scrim .modal").length })`);
    expect(one.copied.length).toBe(1);
    expect(one.copied[0]).toMatchObject({ c: "copy", inModal: true });
    expect(one.copied[0].text.length).toBeGreaterThan(10);
    expect(one.toast).toContain("Copied");
    expect(one.dialogs).toBe(1);

    await stub(false);
    await clickCopy();
    const two = await browser.eval(`(() => { const ta = document.querySelector("#manual-copy"); return { shown: !!ta, selected: ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : "", text: document.querySelectorAll(".scrim .modal").length }; })()`);
    expect(two.shown).toBe(true);
    expect(two.selected).toBe(one.copied[0].text);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("a listen address this machine cannot use is refused under the field; loopback asks first", async () => {
    await browser.viewport(1280, 900);
    await browser.go("settings");
    const save = async (v: string) =>
      browser.eval(`(async () => {
        const w = (ms) => new Promise((r) => setTimeout(r, ms));
        const i = document.querySelector("#set-listen");
        i.value = ${JSON.stringify(v)};
        i.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#save").click();
        await w(600);
        const err = document.querySelector("#listen-err");
        return { err: err.hidden ? null : err.textContent, red: i.classList.contains("error"), dialog: document.querySelector(".scrim .modal")?.textContent ?? null, saveOn: !document.querySelector("#save").disabled };
      })()`);
    const bad = await save("203.0.113.7:7350");
    expect(bad.err).toContain("not an address of this machine");
    expect(bad).toMatchObject({ red: true, dialog: null, saveOn: true });
    const local = await save(`localhost:${svc.listenActive.port}`);
    expect(local.err).toBeNull();
    expect(local.dialog).toContain("Only this machine will reach");
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`);
    expect(svc.cfg.listen).toEqual(svc.listenActive); // nothing saved
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("after a lost connection comes back, a form, typed values and an open dialog stay as they were", async () => {
    await browser.viewport(1280, 900);
    const blip = () =>
      browser.eval(`(async () => {
        const { api } = await import("/assets/lib.js");
        const real = window.fetch;
        window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
        await api("/api/overview").catch(() => {});
        window.fetch = real;
        await api("/api/overview").catch(() => {});
        await new Promise((r) => setTimeout(r, 600));
        return true;
      })()`);
    // the source wizard: a step chosen and a name typed
    await browser.go("sources/new");
    await browser.eval(`(() => { document.querySelector("[data-type=ssh]").click(); return true; })()`);
    await Bun.sleep(200);
    await browser.eval(`(() => { const i = document.querySelector("#f-host"); i.value = "files.example.lan"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await blip();
    expect(await browser.eval(`document.querySelector("#f-host")?.value ?? null`)).toBe("files.example.lan");
    // an open dialog on a list page
    await browser.go("repositories?new=1");
    await blip();
    expect(await browser.eval(`!!document.querySelector(".scrim .modal")`)).toBe(true);
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]")?.click()`);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("the authorized_keys line: Copy only takes the full line from the server; a known host says replace", async () => {
    const saved = svc.cfg.sources;
    svc.applyConfig({ ...svc.cfg, sources: { ...saved, "www-ssh": { path: "ssh://arca-src@files.example.lan/var/www", repo: "main", ssh: { forced: true } } } });
    try {
      await browser.viewport(1280, 900);
      await browser.go("sources/new");
      const r = await browser.eval(`(async () => {
        const w = (ms) => new Promise((r) => setTimeout(r, ms));
        const q = (s) => document.querySelector(s);
        q("[data-type=ssh]").click();
        await w(300);
        const type = (id, v) => { const i = q(id); i.focus(); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
        const box = () => ({ text: q("#ssh-allow .code").textContent, copy: q("#ssh-allow .copy").disabled, data: q("#ssh-allow .copy").dataset.copy ?? null, p: q("#ssh-allow p").textContent });
        const empty = box();
        const known = q("#f-known-host")?.value ?? null; // the host www-ssh uses is offered first
        if (!known) type("#f-host", "files.example.lan");
        type("#f-rpath", "/srv/data");
        const typing = box();
        const focused = document.activeElement?.id;
        await w(1200);
        return { known, empty, typing, focused, after: box(), stillFocused: document.activeElement?.id };
      })()`);
      expect(r.empty.copy).toBe(true);
      expect(r.typing.copy).toBe(true); // no half line while it loads
      expect(r.after.copy).toBe(false);
      expect(r.after.data).toContain("/srv/data");
      expect(r.after.data).toContain("/var/www"); // what this host already allows another source
      expect(r.after.p).toContain("Replace that line");
      expect(r.stillFocused).toBe("f-rpath");
      expect(browser.errors).toEqual([]);
    } finally {
      svc.applyConfig({ ...svc.cfg, sources: saved });
    }
  }, 60_000);

  test("Edit connection, WebDAV: a changed certificate shows the pinned and the new fingerprint, the field and a replace button", async () => {
    await browser.viewport(1280, 900);
    await browser.go("repositories");
    const fpNew = "AB:".repeat(31) + "AB";
    const fpOld = "CD:".repeat(31) + "CD";
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const real = window.fetch;
      const tests = [];
      window.fetch = async (u, o) => {
        const path = String(u);
        if (path.endsWith("/api/repos/nas/connection")) return Response.json({ type: "webdav", url: "webdav://nas.lan/arca", address: "https://nas.lan/arca", username: "arca", passwordSet: true, fingerprint: ${JSON.stringify(fpOld)}, caSet: false });
        if (path.endsWith("/api/repos/nas/connection/test")) {
          tests.push(JSON.parse(o.body));
          return Response.json({ reachable: false, url: "webdav://nas.lan/arca", same: false, error: "certificate mismatch", davError: { kind: "tls", http: null, op: "read", field: "certificate", hint: "" }, pinned: JSON.parse(o.body).fingerprint || null, certificate: { subject: "nas.lan", issuer: "nas.lan", selfSigned: true, validTo: "2027-12-01", fingerprint: ${JSON.stringify(fpNew)} } });
        }
        return real(u, o);
      };
      const { editConnection } = await import("/assets/repomaint.js");
      editConnection({ name: "nas" });
      await w(300);
      document.querySelector("#ec-test").click();
      await w(400);
      const res = document.querySelector("#ec-res").textContent;
      const out = { res, fpRed: document.querySelector("#ec-fp").classList.contains("error"), open: document.querySelector(".dav-cert").open, btn: document.querySelector("#ec-res [data-pin]")?.textContent ?? null };
      document.querySelector("#ec-res [data-pin]").click();
      await w(400);
      out.second = tests.at(-1)?.fingerprint;
      out.calls = tests.length;
      // a fingerprint in the wrong form: said at the field, nothing sent
      const fp = document.querySelector("#ec-fp");
      fp.value = "AB:CD:EF";
      fp.classList.remove("error");
      document.querySelector("#ec-test").click();
      await w(300);
      out.short = { calls: tests.length, red: fp.classList.contains("error"), res: document.querySelector("#ec-res").textContent.includes("Check the fingerprint: 64 hex digits") };
      document.querySelector(".scrim [data-v=__cancel]").click();
      window.fetch = real;
      return out;
    })()`);
    expect(r.res).toContain("The certificate has changed");
    expect(r.res).toContain(fpOld);
    expect(r.res).toContain(fpNew);
    expect(r).toMatchObject({ fpRed: true, open: true, btn: "Replace the pinned fingerprint", calls: 2, second: fpNew, short: { calls: 2, red: true, res: true } });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("Add repository: a refusal stays in the dialog next to its field, with everything typed", async () => {
    await browser.viewport(1280, 900);
    await browser.go("repositories?new=1");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const q = (s) => document.querySelector(s);
      const type = (id, v) => { const i = q(id); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
      q('#mode [data-m="connect"]').click();
      await w(200);
      type("#r-name", "main"); // already taken
      type("#r-url", "/tmp/nowhere-arca");
      type("#r-pass", "secret words");
      const go = q(".scrim .m-foot .btn.primary");
      go.disabled = false;
      go.click();
      await w(600);
      return { open: !!q(".scrim .modal"), err: q("#err").classList.contains("hidden") ? null : q("#err").textContent, nameRed: q("#r-name").classList.contains("error"), url: q("#r-url").value, pass: q("#r-pass").value };
    })()`);
    expect(r.open).toBe(true);
    expect(r.err).toBeTruthy();
    expect(r).toMatchObject({ nameRed: true, url: "/tmp/nowhere-arca", pass: "secret words" });
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("leaving unsaved input asks first; Stay keeps it; Back in the wizard goes to the previous step", async () => {
    await browser.viewport(1280, 900);
    await browser.go("settings");
    const w = (ms: number) => Bun.sleep(ms);
    await browser.eval(`(() => { const i = document.querySelector("#set-name"); i.value = "renamed"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await browser.eval(`location.hash = "#/sources"`);
    await w(300);
    expect(await browser.eval(`document.querySelector(".scrim .modal")?.textContent ?? ""`)).toContain("Leave without saving?");
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`); // Stay
    await w(200);
    expect(await browser.eval(`({ hash: location.hash, name: document.querySelector("#set-name")?.value })`)).toEqual({ hash: "#/settings", name: "renamed" });
    await browser.eval(`location.hash = "#/sources"`);
    await w(300);
    await browser.eval(`document.querySelector(".scrim .m-foot .btn.danger").click()`); // Leave
    await w(500);
    expect(await browser.eval(`location.hash`)).toBe("#/sources");
    expect(await browser.eval(`!!document.querySelector("#set-name")`)).toBe(false);

    // the wizard: Next adds a history entry, Back returns to the step before
    await browser.go("sources/new");
    await browser.eval(`(() => { const i = document.querySelector("#f-path"); i.value = "/tmp"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await w(200);
    await browser.eval(`document.querySelector("#next")?.click()`);
    await w(600);
    const step1 = await browser.eval(`!!document.querySelector("#f-path")`);
    await browser.eval(`history.back()`);
    await w(500);
    expect(step1).toBe(false);
    expect(await browser.eval(`({ hash: location.hash, path: document.querySelector("#f-path")?.value ?? null, dialog: !!document.querySelector(".scrim .modal") })`)).toEqual({ hash: "#/sources/new", path: "/tmp", dialog: false });
    // leaving it now asks; Leave goes
    await browser.eval(`location.hash = "#/runs"`);
    await w(300);
    expect(await browser.eval(`!!document.querySelector(".scrim .modal")`)).toBe(true);
    await browser.eval(`document.querySelector(".scrim .m-foot .btn.danger").click()`);
    await w(400);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("Settings: after a refused save Save works again once fixed; a session length not in the list is kept", async () => {
    const saved = svc.cfg;
    svc.applyConfig({ ...saved, sessionDays: 14 });
    try {
      await browser.viewport(1280, 900);
      await browser.go("settings");
      const r = await browser.eval(`(async () => {
        const w = (ms) => new Promise((r) => setTimeout(r, ms));
        const q = (s) => document.querySelector(s);
        const days = q("#set-days").value;
        const name = q("#set-name");
        name.value = "renamed";
        name.dispatchEvent(new Event("input", { bubbles: true }));
        const what = q("#save-what").textContent;
        const i = q("#set-listen");
        i.value = "0.0.0.0:99999";
        i.dispatchEvent(new Event("input", { bubbles: true }));
        q("#save").click();
        await w(500);
        const err = q("#listen-err").hidden ? null : q("#listen-err").textContent;
        return { days, what, err, saveOn: !q("#save").disabled };
      })()`);
      expect(r.days).toBe("14");
      expect(r.what).toContain("1 unsaved change");
      expect(r.err).toContain("1 to 65535");
      expect(r.saveOn).toBe(true);
      expect(browser.errors).toEqual([]);
    } finally {
      svc.applyConfig(saved);
      await browser.go("sources"); // leave without the guard: a fresh load
    }
  }, 60_000);

  test("on a phone the wizard footer with Next sits above the bottom menu", async () => {
    await browser.viewport(390, 844);
    await browser.go("sources/new");
    const r = await browser.eval(`(() => { const f = document.querySelector(".wiz-foot").getBoundingClientRect(); const m = document.querySelector(".tabbar").getBoundingClientRect(); return { foot: Math.round(f.bottom), menu: Math.round(m.top), inView: f.top < innerHeight }; })()`);
    expect(r.foot).toBeLessThanOrEqual(r.menu + 1);
    expect(r.inView).toBe(true);
    await browser.viewport(1280, 900);
  }, 60_000);

  test("a run whose After command failed offers to run it again", async () => {
    await browser.viewport(1440, 900);
    await browser.go(`runs/${hookRun}`);
    const r = await browser.eval(`(() => ({ banner: document.querySelector(".after-banner b")?.textContent, steps: document.querySelectorAll(".after-step").length, stages: [...document.querySelectorAll(".stage-top b")].map((b) => b.textContent.trim()) }))()`);
    expect(r).toEqual({ banner: "After command failed: app-dump may still be stopped", steps: 2, stages: ["Before", "Backup", "After"] });
  }, 30_000);

  test("a restore test: its run, the card row, the menu and the settings dialog", async () => {
    browser.errors = [];
    await browser.viewport(1440, 900);
    await browser.go(`runs/${rtRun}`);
    const run = await browser.eval(`(() => ({ h1: document.querySelector("#h1").textContent.trim(), banner: document.querySelector("#banner .notice b")?.textContent, rows: document.querySelectorAll(".rt-table tbody tr").length }))()`);
    expect(run.h1).toStartWith("Restore test · main");
    expect(run.banner).toBe("The files restored exactly as backed up");
    expect(run.rows).toBeGreaterThan(1);
    await browser.go("repositories");
    const r = await browser.eval(`(async () => {
      const row = [...document.querySelectorAll(".rrow")].map((x) => x.textContent.replace(/\\s+/g, " ").trim()).find((x) => x.startsWith("Restore test"));
      document.querySelector("[data-check=main]").click();
      const items = [...document.querySelectorAll(".menu button")].map((b) => b.textContent.trim());
      [...document.querySelectorAll(".menu button")].find((b) => b.textContent.includes("Restore test settings")).click();
      await new Promise((ok) => setTimeout(ok, 800));
      const m = document.querySelector(".rt-modal");
      const out = { row, items, modal: !!m, space: m?.querySelector("#rt-space")?.textContent.trim() ?? "", footer: [...(m?.querySelectorAll(".m-foot button") ?? [])].map((b) => b.textContent.trim()) };
      m?.closest(".scrim").querySelector("[data-v=__cancel]").click();
      return out;
    })()`);
    expect(r.row).toContain("Off");
    expect(r.items).toEqual(expect.arrayContaining(["Test restore now200 per source", "Restore test settings…"]));
    expect(r.modal).toBe(true);
    expect(r.space).toContain("this test needs up to");
    expect(r.footer).toEqual(["Test restore now", "Cancel", "Save"]);
    expect(browser.errors).toEqual([]);
  }, 60_000);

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

  test("a click outside an open list only closes the list", async () => {
    await browser.viewport(1440, 900);
    // in a dialog: the dialog stays, with what was typed
    await browser.go("access");
    await browser.eval(`(async () => { document.querySelector("#new").click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector(".modal input").value = "typed"; document.querySelector("#t-exp-dd").click(); })()`);
    await Bun.sleep(100);
    const opened = await browser.eval(`!!document.querySelector(".dd-panel")`);
    await browser.click(8, 890); // the dialog's backdrop
    const dialog = await browser.eval(`({ panel: !!document.querySelector(".dd-panel"), dialog: !!document.querySelector(".modal"), typed: document.querySelector(".modal input")?.value, focus: document.activeElement?.id })`);
    await browser.eval(`document.querySelector(".modal [data-v='__cancel']")?.click()`);
    expect({ opened, ...dialog }).toEqual({ opened: true, panel: false, dialog: true, typed: "typed", focus: "t-exp-dd" });

    // on a page: the row under the click is not opened
    await browser.go("snapshots");
    await browser.eval(`document.querySelector("#f-status-dd").click()`);
    await Bun.sleep(100);
    const row = await browser.eval(`(() => { const r = document.querySelector("#list tbody tr, #list [data-row], #list .click").getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
    await browser.click(row[0], row[1]);
    expect(await browser.eval(`({ panel: !!document.querySelector(".dd-panel"), hash: location.hash })`)).toEqual({ panel: false, hash: "#/snapshots" });
  }, 60_000);

  test("Tab from a list's search field goes on to the next field", async () => {
    await browser.viewport(1440, 900);
    await browser.go("snapshots");
    await browser.eval(`(async () => {
      const box = document.createElement("div");
      box.innerHTML = '<button id="t-before">before</button><select id="t-many">' + Array.from({ length: 12 }, (_, i) => '<option value="' + i + '">Option ' + i + '</option>').join("") + '</select><input id="t-after" />';
      document.querySelector("#page").prepend(box);
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector("#t-many-dd").click();
    })()`);
    await Bun.sleep(150);
    const search = await browser.eval(`document.activeElement?.closest(".dd-search") ? "search" : document.activeElement?.id`);
    await browser.key("Tab");
    const after = await browser.eval(`({ panel: !!document.querySelector(".dd-panel"), focus: document.activeElement?.id })`);
    expect({ search, ...after }).toEqual({ search: "search", panel: false, focus: "t-after" });
  }, 60_000);

  test("a page that refreshes does not redraw the trigger under an open list", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources");
    // a list on the page (as the Agent filter of an inbox): Sources draws itself again every 5 s
    await browser.eval(`(async () => {
      const box = document.createElement("div");
      box.innerHTML = '<select id="t-poll"><option>a</option><option>b</option></select>';
      document.querySelector("#chips").append(box);
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector("#t-poll-dd").click();
    })()`);
    await Bun.sleep(6000);
    const open = await browser.eval(`({ panel: !!document.querySelector(".dd-panel"), trigger: !!document.querySelector("#t-poll-dd") })`);
    await browser.key("Escape");
    await Bun.sleep(5500);
    const after = await browser.eval(`!!document.querySelector("#t-poll-dd")`);
    expect({ ...open, redrawnAfterClose: !after }).toEqual({ panel: true, trigger: true, redrawnAfterClose: true });
  }, 60_000);

  test("Wizard › What: a typed pattern is added on leaving the field, a tree click or Next, never lost", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources/documents-with-a-rather-long-name/edit");
    const w = (ms: number) => Bun.sleep(ms);
    await browser.eval(`document.querySelector("[data-go='1']").click()`);
    await w(800);
    const box = async (sel: string) => JSON.parse(await browser.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
    const typeIn = async (text: string) => {
      const b = await box("#f-pattern");
      await browser.click(b.x, b.y);
      await browser.send("Input.insertText", { text });
      await w(100);
    };
    const chips = () => browser.eval(`[...document.querySelectorAll("#excl-card .tag")].map((e) => e.textContent.trim())`);
    // typed, then a real click on a folder's checkbox: the pattern is added and the checkbox still toggles
    await typeIn("*.bak");
    const dir = await browser.eval(`document.querySelector("input[data-dir]")?.dataset.dir`);
    expect(dir).toBeTruthy();
    const c = await box(`input[data-dir="${dir}"]`);
    await browser.click(c.x, c.y);
    await w(300);
    expect(await chips()).toContain("*.bak");
    expect(await browser.eval(`document.querySelector('input[data-dir="${dir}"]').checked`)).toBe(false);
    // typed, then Next: on the next step, and back on What the pattern is there
    await typeIn("*.old");
    const n = await box("#next");
    await browser.click(n.x, n.y);
    await w(500);
    expect(await browser.eval(`!!document.querySelector("#f-pattern")`)).toBe(false);
    await browser.eval(`document.querySelector("[data-go='1']").click()`);
    await w(500);
    expect(await chips()).toEqual(expect.arrayContaining(["*.bak", "*.old"]));
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("Wizard: a bad name or cron blocks Next with the reason; an unreadable folder is named on Review; Create sends once", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources/new");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (s) => document.querySelector(s);
      const type = (sel, v) => { const i = $(sel); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
      const out = {};
      type("#f-path", "/no/such/folder-x");
      await w(200);
      type("#f-name", "My Folder");
      await w(100);
      out.badName = { next: $("#next").disabled, field: $("#name-err").hidden ? "" : $("#name-err").textContent, foot: $(".wiz-foot .grow").textContent.includes("lowercase") };
      type("#f-name", "folder-x");
      await w(100);
      out.goodName = { next: $("#next").disabled, err: $("#name-err").hidden };
      $("#next").click();
      await w(1500); // What reads the folder and fails
      $("#next").click();
      await w(400);
      $('[data-sched="custom"]').click();
      await w(300);
      type("#f-cron", "61 99 * *");
      out.pending = $("#next").disabled;
      await w(900);
      out.badCron = { next: $("#next").disabled, foot: $(".wiz-foot .grow").textContent.includes("not valid"), review: $("[data-go='4']").disabled, why: $("#next-runs").textContent.trim() };
      type("#f-cron", "0 4 * * *");
      await w(900);
      out.goodCron = $("#next").disabled;
      $("#next").click();
      await w(400);
      $("#next").click();
      await w(600);
      out.notice = $("#rv-unreadable")?.textContent.includes("could not read this folder") ?? false;
      // Create asks first; a second click while it asks opens nothing more; Cancel sends nothing
      let posts = 0;
      const real = window.fetch;
      window.fetch = (u, o) => {
        if (String(u).endsWith("/api/sources") && o?.method === "POST") {
          posts++;
          return w(500).then(() => new Response(JSON.stringify({ error: "A source named folder-x already exists" }), { status: 409, headers: { "Content-Type": "application/json" } }));
        }
        return real(u, o);
      };
      $("#save").click();
      await w(200);
      $("#save").click();
      await w(200);
      out.asks = { dialogs: document.querySelectorAll(".scrim .modal").length, title: $(".scrim .modal")?.textContent.includes("Create folder-x anyway?") };
      $(".scrim [data-v=__cancel]").click();
      await w(300);
      out.afterCancel = posts;
      $("#save").click();
      await w(200);
      $(".scrim .m-foot .btn.primary").click();
      await w(100);
      out.busy = { disabled: $("#save").disabled, text: $("#save").textContent.trim() };
      $("#save").click();
      $("#save").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await w(900);
      out.posts = posts;
      out.after = { disabled: $("#save").disabled, text: $("#save").textContent.trim() };
      window.fetch = real;
      return out;
    })()`);
    expect(r).toEqual({
      badName: { next: true, field: expect.stringContaining("lowercase"), foot: true },
      goodName: { next: false, err: true },
      pending: true,
      badCron: { next: true, foot: true, review: true, why: "A cron expression has 5 fields: minute, hour, day of month, month, day of week" },
      goodCron: false,
      notice: true,
      asks: { dialogs: 1, title: true },
      afterCancel: 0,
      busy: { disabled: true, text: "Creating…" },
      posts: 1,
      after: { disabled: false, text: "Create source" },
    });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("Compare on two dumps shows size, lines and time side by side", async () => {
    const second = (await svc.runBackup("app-dump", "manual").done).snapshot!;
    await browser.viewport(1440, 900);
    await browser.go(`snapshots/main/${second}?against=${dumpSnap}`);
    const r = await browser.eval(`(() => { const c = document.querySelector("#dump-compare"); return c ? { text: c.textContent, rows: c.querySelectorAll("tbody tr").length } : null; })()`);
    expect(r).not.toBeNull();
    expect(r.text).toContain(`Compared with ${dumpSnap.slice(0, 8)}`);
    expect(r.text).toContain(second.slice(0, 8));
    expect(r.rows).toBe(4);
    expect(r.text.match(/3\D?000/g)?.length).toBe(4); // lines of seq 1 3000 both sides, and the command in What
    // What: each one's command; the same here, so no warning
    const what = () => browser.eval(`({ what: [...(document.querySelector("#compare-what")?.cells ?? [])].map((c) => c.textContent.trim()).join(" ") || null, warn: document.querySelector("#compare-differs")?.textContent.trim() ?? null })`);
    expect(await what()).toEqual({ what: "What seq 1 3000 seq 1 3000 same", warn: null });
    // against a folder snapshot: not a dump
    await browser.go(`snapshots/main/${second}?against=${snapId}`);
    const folder = await what();
    expect(folder.what).toBe("What — seq 1 3000 different");
    expect(folder.warn).toContain(`${snapId.slice(0, 8)} is not a dump but a snapshot of the folder`);
    // the note keeps the same space above it (from the line under the title) as below
    expect(await browser.eval(`(() => { const s = getComputedStyle(document.querySelector("#compare-differs")); return [s.marginTop, s.marginBottom]; })()`)).toEqual(["12px", "12px"]);
    // a dump made by another command
    const saved = svc.cfg;
    const src = saved.sources["app-dump"]!;
    svc.applyConfig({ ...saved, sources: { ...saved.sources, "app-dump": { ...src, command: { ...src.command!, command: "seq 1 2000" } } } });
    let third = "";
    try {
      third = (await svc.runBackup("app-dump", "manual").done).snapshot!;
    } finally {
      svc.applyConfig(saved);
    }
    await browser.go(`snapshots/main/${third}?against=${second}`);
    const other = await what();
    expect(other.what).toBe("What seq 1 3000 seq 1 2000 different");
    expect(other.warn).toContain("was made by another command");
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("the user menu opens on a desktop and offers Sign out", async () => {
    await browser.viewport(1440, 900);
    await browser.go("");
    const b = JSON.parse(await browser.eval(`(() => { const r = document.querySelector("#user-menu").getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
    await browser.click(b.x, b.y);
    await Bun.sleep(300);
    expect(await browser.eval(`[...document.querySelectorAll('[role=menuitem]')].map((x) => x.textContent.trim())`)).toEqual(["Sign out", "Sign out everywhere"]);
    await browser.key("Escape");
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("a retry still on its way when the connection is back does not bring the Lost connection banner back", async () => {
    await browser.viewport(1440, 900);
    await browser.go("runs");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const { api } = await import("/assets/lib.js");
      const real = window.fetch;
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      await api("/api/overview").catch(() => {});
      await w(200);
      const lost = !!document.querySelector("#banner .banner");
      window.fetch = (u, o) => w(400).then(() => real(u, o)); // a slow network
      document.querySelector("#retry-now").click(); // the retry waits on the slow network...
      await api("/api/overview").catch(() => {}); // ...while another request brings the connection back
      const cleared = !document.querySelector("#banner .banner");
      await w(1500); // the retry finishes after that
      window.fetch = real;
      return { lost, cleared, after: document.querySelector("#banner")?.textContent.trim() ?? "" };
    })()`);
    expect(r).toEqual({ lost: true, cleared: true, after: "" });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("unsaved input is what differs from the start: Edit unchanged does not ask, − / + does; Stay keeps the step and the history", async () => {
    await browser.viewport(1440, 900);
    const w = (ms: number) => Bun.sleep(ms);
    const unsaved = () => browser.eval(`import("/assets/lib.js").then((l) => l.unsaved())`);
    const dialogs = () => browser.eval(`document.querySelectorAll(".scrim .modal").length`);
    // C3: Edit opened and nothing changed, a folder and a dump
    await browser.go("sources/documents-with-a-rather-long-name/edit");
    expect(await unsaved()).toBe(false);
    await browser.go("sources/app-dump/edit");
    expect(await unsaved()).toBe(false);
    // B5: a change made with buttons counts; undone, it does not
    await browser.go("sources/documents-with-a-rather-long-name/edit");
    await browser.eval(`document.querySelector("[data-go='3']").click()`);
    await w(400);
    await browser.eval(`document.querySelector("[data-inc]").click()`);
    await w(200);
    expect(await unsaved()).toBe(true);
    await browser.eval(`document.querySelector("[data-dec]").click()`);
    await w(200);
    expect(await unsaved()).toBe(false);
    await browser.eval(`document.querySelector("[data-inc]").click()`);
    await w(200);
    // C1: a menu link from step 4 asks, and Stay keeps step 4 (not step 1)
    await browser.eval(`document.querySelector('a[href="#/runs"]').click()`);
    await w(400);
    expect(await dialogs()).toBe(1);
    const stepBehind = await browser.eval(`document.querySelector(".stepper .stp.cur")?.dataset.go`);
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`);
    await w(400);
    expect({ stepBehind, step: await browser.eval(`document.querySelector(".stepper .stp.cur")?.dataset.go`), hash: await browser.eval(`location.hash`) }).toEqual({ stepBehind: "3", step: "3", hash: "#/sources/documents-with-a-rather-long-name/edit" });
    await browser.eval(`document.querySelector('a[href="#/runs"]').click()`);
    await w(400);
    await browser.eval(`document.querySelector(".scrim .m-foot .btn.danger").click()`);
    await w(600);
    expect(await browser.eval(`location.hash`)).toBe("#/runs");
    // C2: Runs → Settings, typed; Back twice asks once; Stay keeps the history; Back → Leave goes to Runs
    await browser.eval(`location.hash = "#/settings"`);
    await w(800);
    await browser.eval(`(() => { const i = document.querySelector("#set-name"); i.value = "renamed"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await browser.eval(`history.back()`);
    await w(300);
    await browser.eval(`history.back()`);
    await w(400);
    expect(await dialogs()).toBe(1);
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`);
    await w(400);
    expect(await browser.eval(`({ hash: location.hash, name: document.querySelector("#set-name")?.value, dialogs: document.querySelectorAll(".scrim .modal").length })`)).toEqual({ hash: "#/settings", name: "renamed", dialogs: 0 });
    await browser.eval(`history.back()`);
    await w(400);
    await browser.eval(`document.querySelector(".scrim .m-foot .btn.danger").click()`);
    await w(800);
    expect(await browser.eval(`location.hash`)).toBe("#/runs");
    expect(browser.errors).toEqual([]);
  }, 90_000);

  test("after the connection is back: a cron typed offline is checked again; Settings opened offline load with their fields", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources/new");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (s) => document.querySelector(s);
      const { api } = await import("/assets/lib.js");
      const type = (sel, v) => { const i = $(sel); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
      type("#f-path", "/tmp");
      await w(200);
      $("#next").click();
      await w(1200);
      $("#next").click();
      await w(500);
      $('[data-sched="custom"]').click();
      await w(300);
      const real = window.fetch;
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      type("#f-cron", "6 4 * * *");
      await w(900);
      const offline = { next: $("#next").disabled, box: $("#next-runs").textContent.includes("Could not check"), foot: $(".wiz-foot .grow").textContent.trim() };
      window.fetch = real;
      await api("/api/overview").catch(() => {}); // the connection is back
      await w(900);
      const back = { next: $("#next").disabled, runs: $("#next-runs").querySelectorAll(".next-run").length };
      // Settings opened while offline
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      location.hash = "#/runs";
      await w(400);
      if (document.querySelector(".scrim .modal")) document.querySelector(".scrim .m-foot .btn.danger").click();
      await w(300);
      location.hash = "#/settings";
      await w(600);
      const settingsOffline = { field: !!$("#set-name"), readOnly: document.body.textContent.includes("Set by an admin") };
      window.fetch = real;
      await api("/api/overview").catch(() => {});
      await w(1200);
      return { offline, back, settingsOffline, settingsBack: !!$("#set-name") };
    })()`);
    expect(r).toEqual({
      offline: { next: true, box: true, foot: "Could not check the schedule" },
      back: { next: false, runs: 5 },
      settingsOffline: { field: false, readOnly: false },
      settingsBack: true,
    });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("Edit connection: a new fingerprint alone says to print the recovery sheet again", async () => {
    await browser.viewport(1440, 900);
    await browser.go("repositories");
    const fpOld = "CD:".repeat(31) + "CD";
    const fpNew = "AB:".repeat(31) + "AB";
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const real = window.fetch;
      const puts = [];
      window.fetch = async (u, o) => {
        const path = String(u);
        if (path.endsWith("/api/repos/nas/connection") && (!o || !o.method || o.method === "GET")) return Response.json({ type: "webdav", url: "webdav://nas.lan/arca", address: "https://nas.lan/arca", username: "arca", passwordSet: true, fingerprint: ${JSON.stringify(fpOld)}, caSet: false });
        if (path.endsWith("/api/repos/nas/connection/test")) return Response.json({ reachable: true, same: true, url: "webdav://nas.lan/arca", id: "abcdef0123456789" });
        if (path.endsWith("/api/repos/nas/connection") && o.method === "PUT") {
          puts.push(JSON.parse(o.body));
          return Response.json({ name: "nas", url: "webdav://nas.lan/arca", id: "abcdef0123456789", kitChanged: true });
        }
        return real(u, o);
      };
      const { editConnection } = await import("/assets/repomaint.js");
      editConnection({ name: "nas" });
      await w(300);
      const fp = document.querySelector("#ec-fp");
      fp.value = ${JSON.stringify(fpNew)};
      fp.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#ec-test").click();
      await w(400);
      document.querySelector(".scrim .m-foot .btn.primary").click();
      await w(500);
      window.fetch = real;
      return { sent: puts[0]?.fingerprint, toast: [...document.querySelectorAll(".toast")].map((x) => x.textContent).join(" ") };
    })()`);
    expect(r.sent).toBe(fpNew);
    expect(r.toast).toContain("Print the recovery sheet again");
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("phone: the Review footer is a checkbox row above the buttons, and a field reached with Tab stays above the footer", async () => {
    for (const lang of ["en", "uk"]) {
      await browser.viewport(390, 844);
      await browser.go("");
      await browser.eval(`localStorage.setItem("arca-lang", ${JSON.stringify(lang)})`);
      try {
        await browser.go("sources/new");
        // C6: on Review the footer and the bottom menu leave most of the screen to the page
        const r = await browser.eval(`(async () => {
          const w = (ms) => new Promise((r) => setTimeout(r, ms));
          const $ = (s) => document.querySelector(s);
          const i = $("#f-path"); i.value = "/tmp"; i.dispatchEvent(new Event("input", { bubbles: true }));
          await w(200);
          for (let n = 0; n < 6 && !$("#save"); n++) { $("#next").click(); await w(900); }
          const foot = $(".wiz-foot").getBoundingClientRect(), check = $(".foot-check").getBoundingClientRect(), save = $("#save").getBoundingClientRect(), back = $("#back").getBoundingClientRect();
          return { review: !!$("#f-backup-after"), above: check.bottom <= Math.min(save.top, back.top), fullRow: check.width > 300, oneRow: Math.abs(save.top - back.top) < 2, covered: Math.round(window.innerHeight - foot.top) };
        })()`);
        expect({ lang, ...r, covered: r.covered < 844 / 4 }).toEqual({ lang, review: true, above: true, fullRow: true, oneRow: true, covered: true });
      } finally {
        await browser.eval(`localStorage.removeItem("arca-lang")`);
      }
    }
    // C7: Tab through a long step on a short phone screen; every field it lands on is above the footer
    await browser.viewport(390, 600);
    await browser.go("sources/new");
    await browser.eval(`(async () => { const $ = (s) => document.querySelector(s); const i = $("#f-path"); i.value = "/tmp"; i.dispatchEvent(new Event("input", { bubbles: true })); await new Promise((r) => setTimeout(r, 200)); $("#next").click(); await new Promise((r) => setTimeout(r, 900)); window.scrollTo(0, 0); document.activeElement?.blur(); })()`);
    const hidden: string[] = [];
    for (let n = 0; n < 40; n++) {
      await browser.key("Tab");
      const f = await browser.eval(`(() => { const a = document.activeElement; if (!a || a === document.body || a.closest(".wiz-foot, .bottom-nav, nav, header")) return null; const r = a.getBoundingClientRect(); const top = document.querySelector(".wiz-foot").getBoundingClientRect().top; return r.bottom > top + 1 ? (a.id || a.tagName) + " " + Math.round(r.bottom) + ">" + Math.round(top) : ""; })()`);
      if (f) hidden.push(f);
    }
    expect(hidden).toEqual([]);
    await browser.viewport(1440, 900);
  }, 120_000);

  test("a language switch with unsaved input asks first; Stay keeps the old language", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources/documents-with-a-rather-long-name/edit");
    await browser.eval(`document.querySelector("[data-go='3']").click()`);
    await Bun.sleep(400);
    await browser.eval(`document.querySelector("[data-inc]").click()`);
    await Bun.sleep(200);
    await browser.eval(`import("/assets/lib.js").then((l) => { window.__lang = l.setLang("uk"); })`);
    await Bun.sleep(400);
    const asked = await browser.eval(`({ dialog: document.querySelector(".scrim .modal h2, .scrim .modal .m-title")?.textContent ?? document.querySelector(".scrim .modal")?.textContent.slice(0, 40) ?? null, saved: localStorage.getItem("arca-lang") })`);
    expect(asked.saved).toBeNull(); // nothing saved before the answer
    expect(asked.dialog).toContain("Leave without saving?");
    await browser.eval(`document.querySelector(".scrim [data-v=__cancel]").click()`);
    expect(await browser.eval(`window.__lang.then((r) => ({ r, saved: localStorage.getItem("arca-lang"), lang: document.documentElement.lang, step: document.querySelector(".stepper .stp.cur")?.dataset.go }))`)).toEqual({ r: false, saved: null, lang: "en", step: "3" });
    await browser.eval(`document.querySelector("[data-dec]").click()`);
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("S3 protection line: off, or suspended without a lock, is a yellow warning; versioning or a lock is not", async () => {
    await browser.viewport(1440, 900);
    await browser.go("repositories");
    const r = await browser.eval(`import("/assets/pages/repositories.js").then(({ protectionLine }) => {
      const show = (p) => { const d = document.createElement("div"); d.innerHTML = protectionLine(p).s; document.body.append(d); const el = d.querySelector("[data-protection]"); const out = { text: el.textContent.trim(), warn: el.getAttribute("style").includes("--warn") }; d.remove(); return out; };
      return {
        off: show({ versioning: "off", lock: "off" }),
        suspended: show({ versioning: "suspended", lock: "off" }),
        suspendedLocked: show({ versioning: "suspended", lock: { mode: "GOVERNANCE", days: 1, years: null } }),
        on: show({ versioning: "enabled", lock: "off" }),
        locked: show({ versioning: "enabled", lock: { mode: "COMPLIANCE", days: null, years: 2 } }),
        unknown: show({ versioning: "unknown", lock: "unknown" }),
      };
    })`);
    expect(r).toEqual({
      off: { text: "Versioning off · Object lock off — the key Arca holds can delete every backup", warn: true },
      suspended: { text: "Versioning suspended · Object lock off — new backups are not protected: deleting them is final", warn: true },
      suspendedLocked: { text: "Versioning suspended · Object lock: governance, 1 day", warn: false },
      on: { text: "Versioning on · Object lock off", warn: false },
      locked: { text: "Versioning on · Object lock: compliance, 2 years", warn: false },
      unknown: { text: "Versioning: unknown · Object lock: unknown", warn: false },
    });
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("restore tests on, but no channel gets Restore test failed: the channel and the test settings say so", async () => {
    const saved = svc.cfg;
    const old = { name: "old-hook", type: "webhook" as const, url: "http://127.0.0.1:9/hook", events: ["run-failed", "check-failed"] as any };
    svc.applyConfig({ ...saved, notifications: [old], repos: { ...saved.repos, main: { ...saved.repos.main!, restoreTest: { enabled: true, schedule: "0 7 1 * *" } } } });
    try {
      await browser.viewport(1440, 900);
      await browser.go("settings/notifications");
      const ch = await browser.eval(`(() => { const n = [...document.querySelectorAll('[data-rt-gap="old-hook"]')].find((x) => x.getClientRects().length); return n ? { text: n.textContent.trim(), edit: !!n.querySelector('[data-edit="old-hook"]') } : null; })()`);
      expect(ch?.text).toContain("Restore tests are on in main, but no channel gets “Restore test failed”");
      expect(ch?.edit).toBe(true);
      // the settings of the test say it too, with a link to the channels
      const open = () => browser.eval(`(async () => {
        const { api } = await import("/assets/lib.js");
        const o = await api("/api/overview");
        const repo = o.repos.find((r) => r.name === "main");
        import("/assets/restoretest.js").then((m) => m.restoreTestSettings(repo, [{ name: "never-run" }]));
        for (let i = 0; i < 30 && !document.querySelector("#rt-on"); i++) await new Promise((r) => setTimeout(r, 100));
        const n = document.querySelector("#rt-unheard");
        const out = n ? { text: n.textContent.trim(), link: n.querySelector("a")?.getAttribute("href") } : null;
        document.querySelector(".scrim [data-v=__cancel], .scrim .m-close")?.click();
        return out;
      })()`);
      const rt = await open();
      expect(rt?.text).toContain("No channel gets “Restore test failed”");
      expect(rt?.link).toBe("#/settings/notifications");
      // with the event on the channel, neither note
      svc.applyConfig({ ...svc.cfg, notifications: [{ ...old, events: [...old.events, "restore-test-failed"] }] });
      await browser.go("settings/notifications");
      expect(await browser.eval(`document.querySelectorAll("[data-rt-gap]").length`)).toBe(0);
      expect(await open()).toBeNull();
      // a paused channel with the event does not count
      svc.applyConfig({ ...svc.cfg, notifications: [{ ...old, events: [...old.events, "restore-test-failed"], enabled: false }] });
      expect(await open()).not.toBeNull();
    } finally {
      svc.applyConfig(saved);
      await browser.eval(`document.querySelector(".scrim [data-v=__cancel], .scrim .m-close")?.click()`);
    }
    expect(browser.errors).toEqual([]);
  }, 60_000);

  test("offline: a tab opened without the server retries and comes alive; data from memory says its time", async () => {
    await browser.viewport(1440, 900);
    // the server does not answer while sessionStorage says so: set before the page's own scripts run
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `{ const real = window.fetch; window.fetch = (...a) => (sessionStorage.getItem("down") ? Promise.reject(new TypeError("Failed to fetch")) : real(...a)); }`,
    });
    try {
      await browser.go("");
      await browser.eval(`sessionStorage.setItem("down", "1"); location.reload()`);
      await Bun.sleep(1500);
      expect(await browser.eval(`({ cold: !!document.querySelector("#cold-offline"), retry: !!document.querySelector("#cold-retry"), shell: !!document.querySelector("#banner") })`)).toEqual({ cold: true, retry: true, shell: false });
      await browser.eval(`sessionStorage.removeItem("down")`);
      await Bun.sleep(6000); // the next try, within 5 s
      expect(await browser.eval(`({ cold: !!document.querySelector("#cold-offline"), shell: !!document.querySelector("#banner") })`)).toEqual({ cold: false, shell: true });
      // the overview, loaded once; the server goes away; opened again from memory: the banner says from when
      await browser.go("");
      await browser.eval(`location.hash = "#/runs"`);
      await Bun.sleep(800);
      await browser.eval(`sessionStorage.setItem("down", "1"); location.hash = "#/"`);
      await Bun.sleep(1800);
      const b = await browser.eval(`({ stale: document.querySelector("#stale-at")?.textContent ?? null, page: !!document.querySelector("#page h1") })`);
      expect(b.page).toBe(true);
      expect(b.stale).toMatch(/^Showing data from \d{2}:\d{2}\.$/);
      await browser.eval(`sessionStorage.removeItem("down")`);
      await Bun.sleep(9000); // the banner's next retry brings the connection back
      expect(await browser.eval(`document.querySelector("#stale-at")`)).toBeNull();
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await browser.eval(`sessionStorage.removeItem("down")`).catch(() => {});
    }
  }, 60_000);

  test("settings: missed runs and the heartbeat are saved, tested and turned off; a caught-up run says when it was due", async () => {
    const hits: string[] = [];
    const ping = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (hits.push(new URL(r.url).pathname), new Response("OK")) });
    const w = `const w = (ms) => new Promise((r) => setTimeout(r, ms)); const q = (s) => document.querySelector(s); const put = (s, v) => { q(s).value = v; q(s).dispatchEvent(new Event("input", { bubbles: true })); };`;
    try {
      await browser.viewport(1280, 900);
      await browser.go("settings");
      // The condition alone, without an address, is nothing to save.
      expect(await browser.eval(`(async () => { ${w} q("#hb-healthy").click(); await w(50); return q("#save-bar").hidden; })()`)).toBe(true);
      expect(await browser.eval(`(async () => { ${w} put("#hb-url", "hc-ping.com/x"); q("#save").click(); await w(200); return q("#hb-err").textContent; })()`)).toContain("http://");
      const typed = await browser.eval(`(async () => { ${w} put("#hb-url", "http://127.0.0.1:${ping.port}/s3cret"); q("#hb-test").click(); await w(500); q("#set-catchup").click(); await w(50); const state = q("#hb-state").textContent; const what = q("#save-what").textContent; q("#save").click(); await w(900); return { state, what, err: q("#hb-err").hidden }; })()`);
      expect(typed.state).toContain("Delivered");
      expect(typed.what).toContain("Missed runs, Heartbeat address, Heartbeat condition");
      expect(hits).toEqual(["/s3cret"]);
      expect(svc.cfg).toMatchObject({ catchUp: false, heartbeat: { onlyWhenHealthy: true } });
      const shown = await browser.eval(`({ ph: document.querySelector("#hb-url").placeholder, html: document.documentElement.innerHTML.includes("s3cret"), catchUp: document.querySelector("#set-catchup").checked, bar: document.querySelector("#save-bar").hidden })`);
      expect(shown).toEqual({ ph: `http://127.0.0.1:${ping.port}/•••`, html: false, catchUp: false, bar: true });
      await browser.eval(`(async () => { ${w} q("#hb-off").click(); q("#set-catchup").click(); await w(50); q("#save").click(); await w(900); return true; })()`);
      expect([svc.cfg.heartbeat, svc.cfg.catchUp]).toEqual([undefined, undefined]);

      const day = new Date(Date.now() - 2 * 86400_000).toISOString();
      const id = svc.db.start("check", "main", null, `schedule:missed ${day}`);
      svc.db.finish(id, "ok", "fine");
      await browser.go("runs?trigger=schedule");
      expect(await browser.eval(`document.querySelector("tr[data-id='${id}']").textContent`)).toContain("caught up, was due on");
      await browser.go(`runs/${id}`);
      expect(await browser.eval(`document.querySelector("#sub").textContent`)).toMatch(/, caught up, was due on .+ at \d\d:\d\d/);
      expect(browser.errors).toEqual([]);
    } finally {
      await ping.stop(true);
      svc.applyConfig({ ...svc.cfg, heartbeat: undefined, catchUp: undefined });
    }
  }, 60_000);

  test("a second copy: set up from the repository card, run, seen on both sides", async () => {
    const root = await tmp("arca-test-ui-copy-");
    await Repository.init(new LocalBackend(join(root, "offsite")), "pw2", { kdf: FAST_KDF, chunker: SMALL_CHUNKER });
    await writeFile(join(root, "pass2"), "pw2\n");
    const change = async (f: (raw: any) => void) => svc.applyConfig(await svc.configStore!.update(f));
    await change((raw) => (raw.repos.offsite = { url: join(root, "offsite"), passwordFile: join(root, "pass2") }));
    try {
      await browser.viewport(1440, 900);
      await browser.go("repositories");
      expect(await browser.eval(`document.querySelector('[data-copy-settings="main"]') !== null`)).toBe(true);
      await browser.eval(`document.querySelector('[data-copy-settings="main"]').click()`);
      await browser.eval(`document.querySelector("#cp-on").click()`);
      for (let i = 0; i < 40 && !(await browser.eval(`/Now to copy: \\d+/.test(document.querySelector("#cp-preview")?.textContent ?? "")`)); i++) await Bun.sleep(100);
      expect(await browser.eval(`document.querySelector("#cp-preview").textContent`)).toContain("Now to copy");
      // both are folders of one machine: the dialog says so
      expect(await browser.eval(`document.querySelector("#cp-place").textContent`)).toContain("same disk");
      // no rule at all cannot be saved
      await browser.eval(`document.querySelector('input[name="cp-keep"][value="rules"]').click()`);
      await browser.eval(`document.querySelectorAll("[data-rule]").forEach((x) => { x.value = 0; x.dispatchEvent(new Event("input")); })`);
      expect(await browser.eval(`document.querySelector(".m-foot .btn.primary").disabled`)).toBe(true);
      await browser.eval(`document.querySelector('input[name="cp-keep"][value="all"]').click()`);
      await browser.eval(`document.querySelector(".m-foot .btn.primary").click()`);
      for (let i = 0; i < 50 && !svc.cfg.repos.main!.copy; i++) await Bun.sleep(100);
      expect(svc.cfg.repos.main!.copy).toEqual({ to: "offsite" });

      const { runId, done } = svc.runCopy("main", "manual");
      await done;
      await browser.go("repositories");
      const card = await browser.eval(`document.querySelector('[data-copy-row="main"]').textContent`);
      expect(card).toContain("offsite");
      expect(card).toContain("up to date");
      expect(await browser.eval(`document.body.textContent.includes("Holds copies")`)).toBe(true);

      await browser.go(`runs/${runId}`);
      expect(await browser.eval(`document.querySelector("#h1").textContent`)).toContain("main → offsite");
      expect(await browser.eval(`document.querySelector("#main").textContent`)).toContain("documents-with-a-rather-long-name");
      expect(await browser.eval(`document.querySelector("#copy-again") !== null`)).toBe(true);
      await browser.go("snapshots?repo=offsite");
      expect(await browser.eval(`document.querySelector("#list").textContent`)).toContain("copy from main");

      await browser.viewport(390, 844);
      for (const page of ["repositories", `runs/${runId}`, "runs", "snapshots?repo=offsite"]) {
        await browser.go(page);
        expect([page, await browser.eval(`document.documentElement.scrollWidth`)]).toEqual([page, 390]);
      }
      expect(browser.errors).toEqual([]);
    } finally {
      await change((raw) => (delete raw.repos.main.copy, delete raw.repos.offsite));
    }
  }, 60_000);

  test("source form: what is skipped, as the source has it, also on a phone", async () => {
    const name = "documents-with-a-rather-long-name";
    try {
      await browser.viewport(1440, 900);
      await browser.go(`sources/${name}/edit`);
      await browser.eval(`document.querySelector('[data-go="1"]')?.click()`);
      for (let i = 0; i < 40 && !(await browser.eval(`document.querySelector("#f-caches") !== null`)); i++) await Bun.sleep(100);
      // an existing source: both off
      expect(await browser.eval(`[document.querySelector("#f-caches").checked, document.querySelector("#f-onefs").checked]`)).toEqual([false, false]);
      await browser.viewport(390, 844);
      expect(await browser.eval(`document.documentElement.scrollWidth`)).toBe(390);
      // a long text beside it does not squeeze the switch
      expect(await browser.eval(`[document.querySelector("#f-caches").offsetWidth, document.querySelector("#f-onefs").offsetWidth]`)).toEqual([36, 36]);
      await browser.eval(`document.querySelector("#f-onefs").click()`);
      expect(await browser.eval(`document.querySelector("#f-onefs").checked`)).toBe(true);
      await browser.eval(`document.querySelector("#f-onefs").click()`); // nothing left to save
      expect(browser.errors).toEqual([]);
    } finally {
      await browser.eval(`location.hash = "#/"`);
      await browser.viewport(1440, 900);
    }
  }, 30_000);

  test("a wrong or empty time keeps Next and Save off", async () => {
    await browser.viewport(1440, 900);
    await browser.go("sources/documents-with-a-rather-long-name/edit");
    const r = await browser.eval(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector("[data-go='2']").click();
      await w(300);
      const time = document.querySelector("#f-time");
      const state = () => ({ next: document.querySelector("#next")?.disabled, saveStep: !document.querySelector("[data-go='3']") || document.querySelector("[data-go='3']").disabled, err: !!document.querySelector(".dd-time.error"), invalid: time.getAttribute("aria-invalid") });
      const type = async (v) => { time.focus(); time.value = v; time.dispatchEvent(new Event("input", { bubbles: true })); time.blur(); time.dispatchEvent(new Event("change", { bubbles: true })); await w(300); return state(); };
      return { bad: await type("25:00"), empty: await type(""), good: await type("4:30"), value: time.value };
    })()`);
    expect(r).toEqual({
      bad: { next: true, saveStep: true, err: true, invalid: "true" },
      empty: { next: true, saveStep: true, err: true, invalid: "true" },
      good: { next: false, saveStep: false, err: false, invalid: null },
      value: "04:30",
    });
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
