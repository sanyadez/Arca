/** Server entry point: `bun src/server/main.ts [config]` (defaults to ARCA_CONFIG or ./config.json). */
import { loadConfig } from "./config";
import { makeHandler } from "./http";
import { Service } from "./service";
import { ConfigStore } from "./configstore";
import { VERSION_STRING } from "../version";

const path = process.argv[2] ?? process.env.ARCA_CONFIG ?? "config.json";
const cfg = await loadConfig(path);
const svc = new Service(cfg, (m) => console.log(`${new Date().toISOString()} ${m}`), undefined, new ConfigStore(path));

await svc.inbox.cleanup();
if (cfg.tokens.length === 0) console.warn("Warning: the config has no tokens — the API and MCP are inaccessible to everyone");

let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
  hostname: cfg.listen.host,
  port: cfg.listen.port,
  idleTimeout: 255, // MCP calls with wait can take a long time
  // Inbox upload links stream big files (their limits are checked per upload); the default is 128 MiB.
  maxRequestBodySize: 1024 ** 4,
  fetch: makeHandler(svc),
  });
} catch (e: any) {
  // No other address on its own: the one in the file is what the person chose. Say where to change it.
  console.error(`Cannot listen on ${cfg.listen.host}:${cfg.listen.port}: ${e?.message ?? e}. Set "listen" in ${path} to an address of this machine and a free port, then start again.`);
  process.exit(1);
}
svc.startScheduler();
console.log(
  `Arca ${VERSION_STRING} listening on http://${cfg.listen.host}:${server.port} (sources: ${Object.keys(cfg.sources).length}, repositories: ${Object.keys(cfg.repos).length})`,
);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log("Stopping…");
    server.stop();
    await svc.stop();
    process.exit(0);
  });
}
