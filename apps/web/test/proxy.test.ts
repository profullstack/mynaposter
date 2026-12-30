/**
 * mynaposter.com/api is the API: the prefix comes off, the API's own /api/mcp
 * stays reachable, and the forward carries method, body and query through.
 */
import { test, expect } from "bun:test";
import { apiPath, forward } from "../src/proxy.ts";

test("site paths map onto API paths", () => {
  expect(apiPath("/")).toBeNull();
  expect(apiPath("/apiary")).toBeNull();
  expect(apiPath("/api")).toBe("/");
  expect(apiPath("/api/")).toBe("/");
  expect(apiPath("/api/health")).toBe("/health");
  expect(apiPath("/openconnection/claim/abc")).toBe("/openconnection/claim/abc");
  expect(apiPath("/openconnection/v1/posts")).toBe("/openconnection/v1/posts");
  expect(apiPath("/openconnectionx")).toBeNull();
  expect(apiPath("/api/v1/accounts")).toBe("/v1/accounts");
  expect(apiPath("/api/v1/reshare/profile.md")).toBe("/v1/reshare/profile.md");
  expect(apiPath("/mcp")).toBe("/mcp");
  expect(apiPath("/api/mcp")).toBe("/api/mcp");
  expect(apiPath("/api/api/mcp")).toBe("/api/mcp");
});

test("OAuth discovery at the origin goes to the API unchanged", () => {
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp", "/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api", "/.well-known/openid-configuration"]) {
    expect(apiPath(p), p).toBe(p);
  }
  expect(apiPath("/.well-known/openmcp.json")).toBeNull();
  expect(apiPath("/.well-known/oauth-protected-resourcex")).toBeNull();
});

test("OAuth callback pages under /api are the site's, never the API's", () => {
  // Registered on the providers' apps with these exact URLs. The API answered
  // them 401, so Google sign-ins landed on {"error":"Unauthorized"}.
  for (const p of ["/api/v1/google/oauth/callback", "/api/v1/facebook/oauth/callback", "/api/v1/instagram/oauth/callback", "/api/linkedin/callback", "/api/v1/google/oauth/callback.html"]) {
    expect(apiPath(p), p).toBeNull();
  }
  // Everything else under /api/v1 still goes to the API.
  expect(apiPath("/api/v1/google/oauth/token")).toBe("/v1/google/oauth/token");
  expect(apiPath("/api/v1/newsletter/u/inbox/token")).toBe("/v1/newsletter/u/inbox/token");
});

test("the forward keeps method, query, body and headers, and says so when the API is down", async () => {
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      return Response.json({ path: url.pathname, query: url.search, method: request.method, auth: request.headers.get("authorization"), host: request.headers.get("x-forwarded-host"), body: await request.text() });
    },
  });
  try {
    const base = `http://127.0.0.1:${upstream.port}`;
    const request = new Request("https://mynaposter.com/api/v1/post?dry=1", { method: "POST", headers: { authorization: "Bearer t", host: "mynaposter.com" }, body: "{\"text\":\"hi\"}" });
    const answer = await forward(request, apiPath("/api/v1/post") as string, base);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ path: "/v1/post", query: "?dry=1", method: "POST", auth: "Bearer t", host: "mynaposter.com", body: "{\"text\":\"hi\"}" });

    const down = await forward(new Request("https://mynaposter.com/api/health"), "/health", "http://127.0.0.1:9");
    expect(down.status).toBe(502);
    expect(((await down.json()) as { error: string }).error).toMatch(/not answering/);
  } finally {
    upstream.stop(true);
  }
});
