import { expect, test } from "bun:test";
import { mcpPathOf, protectedResourceMetadata, resourceMatches, siteOrigin, wwwAuthenticate } from "../src/mcp-oauth.ts";

test("the MCP server is /mcp, and /api/mcp still names itself for connectors added there", () => {
  const o = siteOrigin();
  expect(protectedResourceMetadata().resource).toBe(`${o}/mcp`);
  expect(protectedResourceMetadata(undefined, mcpPathOf("/.well-known/oauth-protected-resource/api/mcp")).resource).toBe(`${o}/api/mcp`);
  expect(wwwAuthenticate()).toContain(`${o}/.well-known/oauth-protected-resource/mcp"`);
  expect(wwwAuthenticate(undefined, "/api/mcp")).toContain(`${o}/.well-known/oauth-protected-resource/api/mcp"`);
  for (const path of ["/mcp", "/mcp/", "/api/mcp"]) expect(resourceMatches(o + path)).toBe(true);
  expect(resourceMatches(`${o}/other`)).toBe(false);
});
