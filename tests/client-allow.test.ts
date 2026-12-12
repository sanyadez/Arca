/**
 * The client.json lists the source wizard shows: pasted as they are, the client allows the new source's command and
 * hooks, and still allows what its other sources need.
 */
import { afterAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClientAgent, loadClientConfig } from "../src/client/agent";
import { loadConfig } from "../src/server/config";
import { ConfigStore } from "../src/server/configstore";
import { RunsDb } from "../src/server/db";
import { hashToken, makeHandler } from "../src/server/http";
import { Service } from "../src/server/service";
import { cleanup, tmp } from "./helpers";

afterAll(cleanup);

test("the pasted snippet allows the custom command and both hooks, and keeps the other sources' entries", async () => {
  const root = await tmp();
  await writeFile(join(root, "pass"), "password-1\n");
  const raw = {
    dataDir: join(root, "data"),
    tokens: [{ name: "admin", sha256: hashToken("adm"), scopes: ["admin"] }],
    repos: { main: { url: join(root, "repo"), passwordFile: join(root, "pass"), prune: "", check: "" } },
    sources: {
      // another source of the same client: a postgres dump and a hook
      "laptop-db": { path: "client://laptop/", repo: "main", command: { preset: "postgres", container: "pg", db: "app", user: "postgres" }, hooks: { after: { command: "echo other-after" } } },
      // a source of another client: not in the lists
      "desk-files": { path: "client://desk/home", repo: "main", hooks: { before: { command: "echo desk" } } },
    },
  };
  const cfgPath = join(root, "config.json");
  await writeFile(cfgPath, JSON.stringify(raw));
  const svc = new Service(await loadConfig(cfgPath), () => {}, new RunsDb(":memory:"), new ConfigStore(cfgPath));
  const h = makeHandler(svc);
  try {
    const res = await h(new Request("http://x/api/commands/client-allow", {
      method: "POST",
      headers: { authorization: "Bearer adm", "content-type": "application/json" },
      body: JSON.stringify({ path: "client://laptop/", command: { preset: "custom", command: "echo dump-it" }, hooks: { before: { command: "echo stop" }, after: { command: "echo start" } } }),
    }));
    const r = (await res.json()) as any;
    expect(res.status).toBe(200);
    // each key once: JSON takes the last of a repeated key, which once dropped the command
    expect(r.snippet.match(/"allowCommands"/g)).toHaveLength(1);
    expect(r.snippet.match(/"allowDumps"/g)).toHaveLength(1);

    // paste it into client.json as the wizard says, then ask the client itself
    const file = join(root, "client.json");
    await writeFile(file, `{"server": "http://x", "token": "t",\n${r.snippet}\n}`);
    const cfg = await loadClientConfig(file);
    const runner = (new ClientAgent(cfg, () => {}) as any).runner();
    expect((await runner.run("echo stop", {})).exitCode ?? 0).toBe(0);
    expect((await runner.run("echo start", {})).exitCode ?? 0).toBe(0);
    expect((await runner.run("echo other-after", {})).exitCode ?? 0).toBe(0);
    await expect(runner.run("echo desk", {})).rejects.toThrow("not allowed");
    expect(cfg.allowCommands).toContain("echo dump-it");
    expect(cfg.allowDumps).toEqual(["postgres:pg"]);
  } finally {
    await svc.stop();
  }
});
