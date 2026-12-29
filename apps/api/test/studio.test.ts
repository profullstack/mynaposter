/**
 * Myna Studio, the parts that need no database: plan limits and periods,
 * sealing, the origin a redirect is built from, the private-address guard,
 * the c0mpute client against a fake fetch, and one send through a fake network.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { registerNetwork, type Network } from "@profullstack/myna-core";
import { NO_CAPS } from "../../../packages/core/src/net/types.ts";
import { unregisterNetwork } from "../../../packages/core/src/net/registry.ts";
import { effectivePlan, nextUntil, monthStart, statusOnSchedule, can, PLANS, planChargeKey } from "../src/studio/plans.ts";
import { seal, unseal, sign, verify, studioKey, pkce } from "../src/studio/crypto.ts";
import { requestOrigin, allowedOrigins, sessionCookie } from "../src/studio/routes.ts";
import { publicUrlProblem, studioNetworks, studioNetwork } from "../src/studio/networks.ts";
import * as c0 from "../src/studio/c0mpute.ts";
import { sendTo } from "../src/studio/sender.ts";
import { apiPath } from "../../web/src/proxy.ts";

const DAY = 86_400_000;

describe("plans", () => {
  test("a bought plan holds until it lapses, then free", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    expect(effectivePlan("team", new Date(now.getTime() + DAY), now).id).toBe("team");
    expect(effectivePlan("team", new Date(now.getTime() - 1), now).id).toBe("free");
    expect(effectivePlan("team", null, now).id).toBe("free");
    expect(effectivePlan("bogus", new Date(now.getTime() + DAY), now).id).toBe("free");
  });

  test("renewing the same plan extends from its end; switching starts now", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const until = new Date(now.getTime() + 10 * DAY);
    expect(nextUntil({ plan: "team", until }, "team", now).getTime()).toBe(until.getTime() + 30 * DAY);
    expect(nextUntil({ plan: "team", until }, "agency", now).getTime()).toBe(now.getTime() + 30 * DAY);
    expect(nextUntil({ plan: "free", until: null }, "creator", now).getTime()).toBe(now.getTime() + 30 * DAY);
  });

  test("every price fits one c0mpute app charge and paid plans cost less than they give", () => {
    for (const p of Object.values(PLANS)) expect(p.priceUsd).toBeLessThanOrEqual(50);
    expect(PLANS.free.priceUsd).toBe(0);
    expect(PLANS.team.approvals && PLANS.agency.approvals).toBe(true);
    expect(PLANS.creator.approvals).toBe(false);
  });

  test("roles: editors wait for approval only when approvals are on", () => {
    expect(statusOnSchedule("editor", true)).toBe("pending");
    expect(statusOnSchedule("editor", false)).toBe("scheduled");
    expect(statusOnSchedule("admin", true)).toBe("scheduled");
    expect(can.write("viewer")).toBe(false);
    expect(can.billing("admin")).toBe(false);
    expect(can.billing("owner")).toBe(true);
  });

  test("month start is UTC and charge keys are printable and bounded", () => {
    expect(monthStart(new Date("2026-12-31T23:59:00Z")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    const key = planChargeKey("w_abc", "team", "n".repeat(200));
    expect(key.length).toBeLessThanOrEqual(120);
    expect(/^[\x21-\x7e]+$/.test(key)).toBe(true);
  });
});

describe("crypto", () => {
  const key = randomBytes(32);
  test("seal round-trips and refuses a tampered or foreign value", () => {
    const sealed = seal('{"password":"hunter2"}', key);
    expect(sealed).not.toContain("hunter2");
    expect(unseal(sealed, key)).toBe('{"password":"hunter2"}');
    expect(() => unseal(sealed, randomBytes(32))).toThrow();
    const parts = sealed.split(".");
    parts[3] = Buffer.from("x").toString("base64url");
    expect(() => unseal(parts.join("."), key)).toThrow();
  });
  test("signed state verifies and rejects edits", () => {
    const s = sign({ state: "abc" }, key);
    expect(verify<{ state: string }>(s, key)?.state).toBe("abc");
    expect(verify(s.replace(/.$/, s.endsWith("A") ? "B" : "A"), key)).toBeNull();
    expect(verify("", key)).toBeNull();
  });
  test("the key must be 64 hex characters", () => {
    expect(studioKey({ MYNA_STUDIO_KEY: "ab" })).toBeNull();
    expect(studioKey({ MYNA_STUDIO_KEY: "a".repeat(64) })?.length).toBe(32);
    const { verifier, challenge } = pkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("origins and cookies", () => {
  const headers = (h: Record<string, string>) => new Headers(h);
  test("redirects use an allowed origin only", () => {
    const origins = allowedOrigins({});
    expect(requestOrigin(headers({ "x-studio-origin": "https://crawlproof.com" }), origins)).toBe("https://crawlproof.com");
    expect(requestOrigin(headers({ "x-forwarded-host": "mynaposter.com", "x-forwarded-proto": "https" }), origins)).toBe("https://mynaposter.com");
    expect(requestOrigin(headers({ "x-studio-origin": "https://evil.example" }), origins)).toBe("https://mynaposter.com");
    expect(requestOrigin(headers({ "x-forwarded-host": "evil.example" }), origins)).toBe("https://mynaposter.com");
    expect(allowedOrigins({ MYNA_STUDIO_ORIGINS: "http://localhost:3000/" })).toEqual(["http://localhost:3000"]);
  });
  test("the session cookie is HttpOnly, Secure, Lax and scoped to /studio", () => {
    const c = sessionCookie("mst_x");
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/studio"]) expect(c).toContain(part);
  });
  test("the site sends /studio/api/* to /v1/studio/*", () => {
    expect(apiPath("/studio/api/me")).toBe("/v1/studio/me");
    expect(apiPath("/studio/api/w/w_1/posts")).toBe("/v1/studio/w/w_1/posts");
    expect(apiPath("/studio/")).toBeNull();
    expect(apiPath("/studio/app.js")).toBeNull();
  });
});

describe("networks", () => {
  test("the catalog only offers paste-in sign-ins and keeps the adapter's fields", () => {
    const nets = studioNetworks();
    const ids = nets.map((n) => n.id);
    expect(ids).toContain("bluesky");
    expect(ids).toContain("mastodon");
    expect(ids).not.toContain("x");
    expect(ids).not.toContain("htmlblog");
    expect(nets.find((n) => n.id === "mastodon")!.fields.map((f) => f.key)).toEqual(["instance", "token"]);
    expect(studioNetwork("linkedin")).toBeNull();
  });
  test("private and plain-http addresses are refused", () => {
    expect(publicUrlProblem("https://mastodon.social")).toBeNull();
    expect(publicUrlProblem("mastodon.social")).toBeNull();
    expect(publicUrlProblem("alice.bsky.social")).toBeNull();
    expect(publicUrlProblem("hunter2-app-password")).toBeNull();
    expect(publicUrlProblem("http://mastodon.social")).not.toBeNull();
    expect(publicUrlProblem("https://127.0.0.1:8787")).not.toBeNull();
    expect(publicUrlProblem("https://10.0.0.5")).not.toBeNull();
    expect(publicUrlProblem("https://localhost")).not.toBeNull();
    expect(publicUrlProblem("https://mynaposter-api.railway.internal")).not.toBeNull();
    expect(publicUrlProblem("https://[::1]/")).not.toBeNull();
    expect(publicUrlProblem("192.168.1.10")).not.toBeNull();
  });
});

describe("c0mpute client", () => {
  const fake = (status: number, body: unknown, seen: Array<{ url: string; init?: RequestInit }> = []): c0.Fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as unknown as c0.Fetch;

  test("authorize asks for PKCE S256 with the studio's client", () => {
    const u = new URL(c0.authorizeUrl(c0.c0mputeConfig({}), { redirectUri: "https://mynaposter.com/studio/api/auth/callback", challenge: "c".repeat(43), state: "s", scope: "inference billing" }));
    expect(u.origin).toBe("https://c0mpute.com");
    expect(u.searchParams.get("client_id")).toBe(c0.DEFAULT_CLIENT_ID);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toBe("inference billing");
  });

  test("a plan charge is kind social.plan with our idempotency key", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const cfg = { ...c0.c0mputeConfig({}), fetchImpl: fake(200, { charged: true, cost_usd: 19, balance_usd: 31 }, seen) };
    const out = await c0.charge(cfg, "c0k_x", { idemKey: "studio:w:team:n1", costUsd: 19, meta: {} });
    expect(out).toEqual({ charged: true, balanceUsd: 31 });
    expect(seen[0]!.url).toBe("https://c0mpute.com/api/v1/billing/charge");
    expect(JSON.parse(String(seen[0]!.init!.body))).toMatchObject({ kind: "social.plan", idem_key: "studio:w:team:n1", cost_usd: 19 });
  });

  test("an empty balance comes back as a top-up link, not an error", async () => {
    const cfg = { ...c0.c0mputeConfig({}), fetchImpl: fake(402, { charged: false, reason: "insufficient_balance", balance_usd: 2, top_up_url: "https://c0mpute.com/checkout" }) };
    const out = await c0.charge(cfg, "c0k_x", { idemKey: "k12345678", costUsd: 19, meta: {} });
    expect(out).toMatchObject({ charged: false, reason: "insufficient_balance", balanceUsd: 2, topUpUrl: "https://c0mpute.com/checkout" });
  });

  test("me reads the id and spendable balance; a dead key says sign in again", async () => {
    const ok = { ...c0.c0mputeConfig({}), fetchImpl: fake(200, { id: "usr_1", name: "Ada", coinpay: true, balance: { spendable_usd: "12.500000" } }) };
    expect(await c0.me(ok, "t")).toEqual({ id: "usr_1", name: "Ada", coinpay: true, balanceUsd: 12.5 });
    const dead = { ...c0.c0mputeConfig({}), fetchImpl: fake(401, { error: "unauthorized" }) };
    await expect(c0.me(dead, "t")).rejects.toBeInstanceOf(c0.C0mputeAuthError);
  });

  test("AI writing calls c0mpute's c0mpute-first AI endpoint and reports who wrote it", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const cfg = { ...c0.c0mputeConfig({}), fetchImpl: fake(200, { text: "one\n---\ntwo", provider: "c0mpute", model: "qwen3:4b", billed: { by: "network", cost_usd: 0, charged_usd: 0, line: null } }, seen) };
    const w = await c0.complete(cfg, "t", "sys", "user", { idemKey: "studio-w1-x" });
    expect(w).toEqual({ text: "one\n---\ntwo", provider: "c0mpute", model: "qwen3:4b", billed: { by: "network", costUsd: 0, chargedUsd: 0, line: null } });
    expect(seen[0]!.url).toBe("https://c0mpute.com/api/v1/ai/text");
    const sent = JSON.parse(String(seen[0]!.init!.body));
    expect(sent).toMatchObject({ app: "myna-studio", idem_key: "studio-w1-x", max_tokens: 900 });
    expect(sent.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
  });

  test("a fallback draft carries the provider and the 2x charge", async () => {
    const line = "fallback: anthropic claude-haiku-5-5, 1500 tokens (1000 in, 500 out) at list price, $0.000350";
    const cfg = { ...c0.c0mputeConfig({}), fetchImpl: fake(200, { text: "a", provider: "anthropic", model: "claude-haiku-5-5", billed: { by: "fallback", cost_usd: 0.00035, charged_usd: 0.0007, line } }) };
    expect(await c0.complete(cfg, "t", "sys", "user")).toMatchObject({ provider: "anthropic", billed: { by: "fallback", costUsd: 0.00035, chargedUsd: 0.0007, line } });
    const broke = { ...c0.c0mputeConfig({}), fetchImpl: fake(402, { error: { code: "insufficient_balance", message: "top up" } }) };
    await expect(c0.complete(broke, "t", "s", "u")).rejects.toThrow("balance is empty");
  });
});

describe("sender", () => {
  test("long text is threaded through the network's own adapter, title derived where needed", async () => {
    const calls: Array<{ text: string; replyTo?: string; title?: string }> = [];
    const fakeNet: Network = {
      id: "studiofake",
      name: "Fake",
      category: "minor",
      blurb: "test",
      auth: { kind: "token", fields: [] },
      caps: { ...NO_CAPS, charLimit: 40, threads: true },
      async login() {
        return { handle: "me", creds: {}, meta: {} };
      },
      async post(_account, input) {
        calls.push({ text: input.text, replyTo: input.replyTo, title: input.title });
        return { id: `id${calls.length}`, url: `https://fake.example/${calls.length}` };
      },
    };
    registerNetwork(fakeNet);
    try {
      const account = { id: "studiofake:me", network: "studiofake", handle: "me", addedAt: "", creds: {}, meta: {} };
      const out = await sendTo(account, { text: "This is a sentence that is longer than forty characters for sure.", title: null });
      expect(out.ok).toBe(true);
      expect(calls.length).toBeGreaterThan(1);
      expect(calls[1]!.replyTo).toBe("id1");
      if (out.ok) expect(out.first.url).toBe("https://fake.example/1");
    } finally {
      // The registry is module state shared by every test file in the run. Left
      // in, this fixture (no auth fields, on purpose) fails core's
      // "every network can be logged into" checks on bun 1.4.
      unregisterNetwork("studiofake");
    }
  });
});
