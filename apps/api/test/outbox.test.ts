/**
 * The outbox and the connect redirect without a database: what an app's
 * post body may carry, which acks are allowed, and the redirect_uri rules.
 */
import { test, expect } from "bun:test";
import { parsePostInput, canAck, MAX_TEXT, OutboxInputError } from "../src/outbox.ts";
import { parseRedirectUri, redirectTarget, parseScopes, DEFAULT_SCOPES, SCOPES } from "../src/openconnection.ts";

const fieldOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof OutboxInputError ? error.field : `not an OutboxInputError: ${(error as Error).message}`;
  }
};

test("a post body: text and idempotency_key required, the rest checked and normalised", () => {
  const ok = parsePostInput({ text: "  hello  ", url: "https://bot.seo.w3bs.org/r/1", targets: "bluesky, mastodon:me@mastodon.social,bluesky", not_before: "2026-12-13T10:00:00Z", idempotency_key: " k1 " });
  expect(ok).toEqual({
    text: "hello",
    url: "https://bot.seo.w3bs.org/r/1",
    targets: "bluesky,mastodon:me@mastodon.social",
    notBefore: new Date("2026-12-13T10:00:00Z"),
    idempotencyKey: "k1",
  });
  expect(parsePostInput({ text: "x", idempotency_key: "k" })).toMatchObject({ url: null, targets: null, notBefore: null });
  expect(parsePostInput({ text: "x", idempotency_key: "k", targets: ["linkedin"] }).targets).toBe("linkedin");

  expect(fieldOf(() => parsePostInput(null))).toBe("text");
  expect(fieldOf(() => parsePostInput({ text: "   ", idempotency_key: "k" }))).toBe("text");
  expect(fieldOf(() => parsePostInput({ text: "x".repeat(MAX_TEXT + 1), idempotency_key: "k" }))).toBe("text");
  expect(parsePostInput({ text: "x".repeat(MAX_TEXT), idempotency_key: "k" }).text).toHaveLength(MAX_TEXT);
  expect(fieldOf(() => parsePostInput({ text: "x" }))).toBe("idempotency_key");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k".repeat(201) }))).toBe("idempotency_key");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k", url: "javascript:alert(1)" }))).toBe("url");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k", url: "not a url" }))).toBe("url");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k", targets: "all" }))).toBe("targets");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k", targets: "bluesky;rm -rf" }))).toBe("targets");
  expect(fieldOf(() => parsePostInput({ text: "x", idempotency_key: "k", not_before: "tomorrow-ish" }))).toBe("not_before");
});

test("acks move forward only, and a repeat of the same ack is fine", () => {
  expect(canAck("claimed", "queued")).toBe(true);
  expect(canAck("pending", "queued")).toBe(true);
  expect(canAck("queued", "queued")).toBe(true);
  expect(canAck("queued", "posted")).toBe(true);
  expect(canAck("queued", "failed")).toBe(true);
  expect(canAck("claimed", "posted")).toBe(true);
  expect(canAck("posted", "posted")).toBe(true);
  expect(canAck("posted", "failed")).toBe(false);
  expect(canAck("failed", "queued")).toBe(false);
  expect(canAck("posted", "queued")).toBe(false);
});

test("redirect_uri must be https without credentials; the browser goes back with setup and state", () => {
  expect(parseRedirectUri("https://bot.seo.w3bs.org/myna/callback?x=1#frag").toString()).toBe("https://bot.seo.w3bs.org/myna/callback?x=1");
  expect(() => parseRedirectUri("http://bot.seo.w3bs.org/cb")).toThrow(/https/);
  expect(() => parseRedirectUri("javascript:alert(1)")).toThrow(/https/);
  expect(() => parseRedirectUri("https://user:pw@evil.example/cb")).toThrow(/credentials/);
  expect(() => parseRedirectUri("")).toThrow(/required/);
  expect(() => parseRedirectUri("nope")).toThrow(/not a URL/);

  const target = new URL(redirectTarget(parseRedirectUri("https://bot.seo.w3bs.org/cb?x=1"), "SECRET", "opaque state"));
  expect(target.origin + target.pathname).toBe("https://bot.seo.w3bs.org/cb");
  expect(target.searchParams.get("x")).toBe("1");
  expect(target.searchParams.get("setup")).toBe("SECRET");
  expect(target.searchParams.get("state")).toBe("opaque state");
  expect(new URL(redirectTarget(parseRedirectUri("https://a.example/cb"), "S")).searchParams.has("state")).toBe(false);
});

test("post:queue is offered but never implied: an empty scope list leaves it out", () => {
  expect(SCOPES["post:queue"]).toMatch(/queue posts/i);
  expect(DEFAULT_SCOPES).not.toContain("post:queue");
  expect(parseScopes("")).not.toContain("post:queue");
  expect(parseScopes("post:queue")).toEqual(["post:queue"]);
});
