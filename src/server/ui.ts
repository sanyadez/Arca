/**
 * The web UI: static files embedded into the binary (text imports), served from memory.
 * Routing is hash-based (#/runs/12), so the only HTML page is "/".
 */
import * as indexHtmlM from "../ui/index.html" with { type: "text" };
import * as tokensCssM from "../ui/tokens.css" with { type: "text" };
import * as appCssM from "../ui/app.css" with { type: "text" };
import * as iconsJsM from "../ui/icons.js" with { type: "text" };
import * as libJsM from "../ui/lib.js" with { type: "text" };
import * as ukJsM from "../ui/uk.js" with { type: "text" };
import * as integrityJsM from "../ui/integrity.js" with { type: "text" };
import * as restoreTestJsM from "../ui/restoretest.js" with { type: "text" };
import * as copiesJsM from "../ui/copies.js" with { type: "text" };
import * as repoMaintJsM from "../ui/repomaint.js" with { type: "text" };
import * as dropdownJsM from "../ui/dropdown.js" with { type: "text" };
import * as appJsM from "../ui/app.js" with { type: "text" };
import * as overviewJsM from "../ui/pages/overview.js" with { type: "text" };
import * as runsJsM from "../ui/pages/runs.js" with { type: "text" };
import * as runJsM from "../ui/pages/run.js" with { type: "text" };
import * as sourcesJsM from "../ui/pages/sources.js" with { type: "text" };
import * as sourceJsM from "../ui/pages/source.js" with { type: "text" };
import * as snapshotsJsM from "../ui/pages/snapshots.js" with { type: "text" };
import * as snapshotJsM from "../ui/pages/snapshot.js" with { type: "text" };
import * as sourceformJsM from "../ui/pages/sourceform.js" with { type: "text" };
import * as repositoriesJsM from "../ui/pages/repositories.js" with { type: "text" };
import * as accessJsM from "../ui/pages/access.js" with { type: "text" };
import * as clientsJsM from "../ui/pages/clients.js" with { type: "text" };
import * as recoveryJsM from "../ui/pages/recovery.js" with { type: "text" };
import * as settingsJsM from "../ui/pages/settings.js" with { type: "text" };
import * as notificationsJsM from "../ui/pages/notifications.js" with { type: "text" };
import * as inboxJsM from "../ui/pages/inbox.js" with { type: "text" };
import interFontPath from "../ui/fonts/Inter.woff2" with { type: "file" };
import monoFontPath from "../ui/fonts/JetBrainsMono.woff2" with { type: "file" };
import { VERSION_STRING } from "../version";

/** A text import as a string (the TS types of .js/.html modules do not know about `type: "text"`). */
const txt = (m: unknown): string => (m as { default: string }).default;
const [indexHtml, tokensCss, appCss, iconsJs, libJs, ukJs, appJs] = [indexHtmlM, tokensCssM, appCssM, iconsJsM, libJsM, ukJsM, appJsM].map(txt) as [
  string, string, string, string, string, string, string,
];
const PAGES: Record<string, unknown> = {
  overview: overviewJsM, runs: runsJsM, run: runJsM, sources: sourcesJsM, source: sourceJsM, snapshots: snapshotsJsM, snapshot: snapshotJsM, sourceform: sourceformJsM,
  repositories: repositoriesJsM, access: accessJsM, clients: clientsJsM, recovery: recoveryJsM, settings: settingsJsM, notifications: notificationsJsM, inbox: inboxJsM,
};

const ASSETS: Record<string, [string, string]> = {
  "/assets/tokens.css": [tokensCss, "text/css"],
  "/assets/app.css": [appCss, "text/css"],
  "/assets/icons.js": [iconsJs, "text/javascript"],
  "/assets/lib.js": [libJs, "text/javascript"],
  "/assets/uk.js": [ukJs, "text/javascript"],
  "/assets/integrity.js": [txt(integrityJsM), "text/javascript"],
  "/assets/restoretest.js": [txt(restoreTestJsM), "text/javascript"],
  "/assets/copies.js": [txt(copiesJsM), "text/javascript"],
  "/assets/repomaint.js": [txt(repoMaintJsM), "text/javascript"],
  "/assets/dropdown.js": [txt(dropdownJsM), "text/javascript"],
  "/assets/app.js": [appJs, "text/javascript"],
  ...Object.fromEntries(Object.entries(PAGES).map(([name, m]) => [`/assets/pages/${name}.js`, [txt(m), "text/javascript"] as [string, string]])),
};

const ETAG = `"${Bun.hash(VERSION_STRING + Object.values(ASSETS).map((a) => a[0]).join("")).toString(36)}"`;

const SECURITY = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** The fonts are binary files, embedded in the compiled binary; read once. */
const FONTS: Record<string, string> = { "/assets/fonts/Inter.woff2": interFontPath, "/assets/fonts/JetBrainsMono.woff2": monoFontPath };
const fontCache = new Map<string, ArrayBuffer>();

export async function serveUi(path: string, req: Request): Promise<Response> {
  const font = FONTS[path];
  if (font) {
    if (req.headers.get("if-none-match") === ETAG) return new Response(null, { status: 304, headers: { ETag: ETAG } });
    let body = fontCache.get(path);
    if (!body) fontCache.set(path, (body = await Bun.file(font).arrayBuffer()));
    return new Response(body, { headers: { "Content-Type": "font/woff2", ETag: ETAG, "Cache-Control": "no-cache", ...SECURITY } });
  }
  const asset = path === "/" || path === "/index.html" ? ([indexHtml, "text/html; charset=utf-8"] as const) : ASSETS[path];
  if (!asset) return new Response("Not found", { status: 404 });
  if (req.headers.get("if-none-match") === ETAG) return new Response(null, { status: 304, headers: { ETag: ETAG } });
  return new Response(asset[0], {
    headers: { "Content-Type": asset[1].includes("charset") ? asset[1] : `${asset[1]}; charset=utf-8`, ETag: ETAG, "Cache-Control": "no-cache", ...SECURITY },
  });
}
