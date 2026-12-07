/**
 * The mynaposter.com marketing site.
 *
 * Static files with a tiny server in front, because the site is four pages and
 * a stylesheet. No framework, no build step, no client-side JavaScript beyond
 * the copy button.
 */
import { join, extname, normalize } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { apiPath, forward } from "./proxy.ts";
import { handoffPath } from "./handoff-page.ts";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "public");
const port = Number(process.env.PORT ?? 3000);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  // Plain text so `curl | sh` works and a browser shows it rather than downloading.
  ".sh": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".json": "application/json",
};

/** Resolve a URL path to a file, refusing anything that escapes the root. */
function resolve(pathname: string): string | null {
  const clean = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  let candidate = join(root, clean);
  if (!candidate.startsWith(root)) return null;

  if (existsSync(candidate) && statSync(candidate).isDirectory()) candidate = join(candidate, "index.html");
  if (existsSync(candidate)) return candidate;

  // Extensionless URLs map to .html, so /docs serves docs.html.
  const asHtml = `${candidate}.html`;
  return existsSync(asHtml) ? asHtml : null;
}

/**
 * CSP 'sha256-…' sources for a page's inline scripts. The only one is the
 * @profullstack/footer newsletter form's (0.4.0+), which posts to pit.world and
 * reports the result inline. The HTML is baked once at container start and served
 * as a file, so a per-request nonce cannot reach it; a hash of the exact text can.
 * JSON-LD and other typed blocks do not execute, so they are skipped.
 */
const scriptHashCache = new Map<string, string>();
function inlineScriptHashes(file: string, body: Buffer): string {
  const key = `${file}:${statSync(file).mtimeMs}`;
  let hashes = scriptHashCache.get(key);
  if (hashes === undefined) {
    hashes = [...body.toString("utf8").matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)]
      .map((m) => `'sha256-${createHash("sha256").update(m[1] ?? "", "utf8").digest("base64")}'`)
      .join(" ");
    scriptHashCache.set(key, hashes);
  }
  return hashes;
}

const server = Bun.serve({
  port,
  fetch(request) {
    const url = new URL(request.url);

    // One canonical host. www is a permanent redirect to the apex so links,
    // search results and the install command all agree on one address.
    const host = request.headers.get("host") ?? "";
    if (host.toLowerCase().startsWith("www.")) {
      const target = new URL(url);
      target.host = host.slice(4);
      target.protocol = "https:";
      target.port = "";
      return new Response(null, {
        status: 301,
        headers: { location: target.toString(), "cache-control": "public, max-age=3600" },
      });
    }

    // The API, under the site.
    const api = apiPath(url.pathname);
    if (api !== null) return forward(request, api);

    // Myna Studio lives under /studio/ (relative to nothing: every path in it is
    // absolute under /studio/, which crawlproof.com proxies here unchanged).
    if (url.pathname === "/studio") {
      return new Response(null, { status: 301, headers: { location: "/studio/", "cache-control": "public, max-age=3600" } });
    }
    let studioShell: string | null = null;
    if (url.pathname === "/studio/" || url.pathname === "/studio/index.html") {
      const crawlproof = (request.headers.get("x-studio-origin") ?? "") === "https://crawlproof.com";
      const shell = join(root, "studio", crawlproof ? "index.crawlproof.html" : "index.html");
      if (existsSync(shell)) studioShell = shell;
    }

    // A hand-off card is one page for every id: the shell is static, the
    // card is read from the API once the page is open.
    const file = studioShell ?? (handoffPath(url.pathname) ? join(root, "handoff", "index.html") : resolve(url.pathname));

    if (!file) {
      const notFound = join(root, "404.html");
      return new Response(existsSync(notFound) ? readFileSync(notFound) : "Not found", {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    const type = TYPES[extname(file)] ?? "application/octet-stream";
    // Assets are content-addressed by name; HTML is not, so it revalidates.
    // HTML and the installer revalidate; everything else is content-stable.
    const volatile = type.startsWith("text/html") || file.endsWith("install.sh") || file.endsWith(".txt") || file.endsWith(".xml");
    // A well-known file is fetched by its fixed name, so it can never be
    // immutable; five minutes is what the OpenMCP catalog expects.
    const wellKnown = file.startsWith(join(root, ".well-known") + "/");
    const cache = wellKnown ? "public, max-age=300" : volatile ? "public, max-age=0, must-revalidate" : "public, max-age=31536000, immutable";

    const body = readFileSync(file);
    const scriptHashes = type.startsWith("text/html") ? inlineScriptHashes(file, body) : "";

    return new Response(body, {
      headers: {
        "content-type": type,
        "cache-control": cache,
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "content-security-policy":
          // connect-src so a page may read the API under the same origin: the
          // atproto directory and a hand-off card both do. https://pit.world: the
          // footer's newsletter form posts to pit.world/api/subscribe (connect-src)
          // and falls back to a plain POST to pit.world/subscribe (form-action).
          // img-src https: because the footer's badges come from a dozen directory
          // hosts plus jsDelivr, and that list changes with every footer release.
          `default-src 'none'; img-src 'self' data: https:; style-src 'self'; script-src 'self'${scriptHashes ? ` ${scriptHashes}` : ""}; font-src 'self'; connect-src 'self' https://pit.world; base-uri 'none'; form-action https://pit.world`,
      },
    });
  },
});

console.log(`mynaposter.com on :${server.port}`);
