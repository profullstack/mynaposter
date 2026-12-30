/**
 * The API under the site: mynaposter.com/api is the myna API.
 *
 * The site and the API are two services in one project, and the site is the
 * one with the domain. Anything under /api is handed to the API over the
 * project's private network with the prefix taken off, so
 * mynaposter.com/api/v1/accounts is the API's /v1/accounts and
 * mynaposter.com/api/v1/... is /v1/.... The MCP server is mynaposter.com/mcp. One host, one certificate, no CORS
 * and no second DNS record to keep alive.
 */

/** Where the API listens, private. Railway's private network is IPv6, so the API binds `::`. */
export const DEFAULT_UPSTREAM = "http://mynaposter-api.railway.internal:8787";

/** The API path for a site path, or null when the request is not for the API. */
/**
 * OAuth callback pages the SITE builds under /api (build.ts copies
 * oauth-callback.html there), because each provider's app is registered with
 * that exact URL. They must be served as pages, not handed to the API: the
 * API answered them 401, which is how `myna login gcal` broke (the browser
 * landed on {"error":"Unauthorized"} instead of the page that relays the code).
 */
const SITE_CALLBACK = /^\/api\/(v1\/[a-z0-9-]+\/oauth\/callback|linkedin\/callback)(\.html)?\/?$/;

/**
 * OAuth discovery at the origin, which is where MCP connectors look for it
 * (RFC 9728 protected-resource metadata, RFC 8414 authorization-server
 * metadata, OpenID discovery), including the path-suffixed forms. The API
 * owns the documents, so these go to it with the path unchanged.
 */
const OAUTH_DISCOVERY = /^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server|openid-configuration|openai-apps-challenge)(\/.*)?$/;

export function apiPath(pathname: string): string | null {
  if (OAUTH_DISCOVERY.test(pathname)) return pathname;
  // The MCP server's public address. A trailing slash is forgiven.
  if (pathname === "/mcp" || pathname === "/mcp/") return "/mcp";
  // Myna Studio's API sits under the studio's own prefix, /studio/api/*, so a
  // host that proxies only /studio/* (crawlproof.com) reaches it too.
  if (pathname === "/studio/api" || pathname.startsWith("/studio/api/")) return `/v1/studio${pathname.slice("/studio/api".length) || "/"}`;
  // OpenConnection at the origin too: an app that builds the claim or access
  // URL from the site root (mynaposter.com/openconnection/claim/<secret>)
  // reaches the same routes as /api/openconnection/*.
  if (pathname.startsWith("/openconnection/")) return pathname;
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return null;
  if (SITE_CALLBACK.test(pathname)) return null;
  const rest = pathname.slice("/api".length) || "/";
  // The MCP address before 2026-12-30, kept for connectors added there; so is
  //  /api/api/mcp, which is what a client with server=/api builds.
  if (rest === "/mcp" || rest === "/mcp/") return "/api/mcp";
  return rest;
}

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection"]);

/** Forward one request to the API and hand its answer back, streaming. */
export async function forward(request: Request, target: string, upstream = process.env.MYNA_API_UPSTREAM ?? DEFAULT_UPSTREAM): Promise<Response> {
  const incoming = new URL(request.url);
  const url = new URL(target + incoming.search, upstream);
  const headers = new Headers();
  for (const [key, value] of request.headers) if (!HOP.has(key.toLowerCase())) headers.set(key, value);
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));
  headers.set("x-forwarded-prefix", "/api");
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  let answer: Response;
  try {
    answer = await fetch(url, { method: request.method, headers, body, redirect: "manual" });
  } catch (error) {
    return new Response(JSON.stringify({ ok: false, error: `The API is not answering: ${(error as Error).message}` }), {
      status: 502,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  const out = new Headers(answer.headers);
  for (const key of ["connection", "keep-alive", "transfer-encoding"]) out.delete(key);
  return new Response(answer.body, { status: answer.status, headers: out });
}
