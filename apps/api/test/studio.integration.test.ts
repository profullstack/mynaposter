/**
 * Myna Studio end to end against a real Postgres, with c0mpute.com faked at
 * the fetch level. Skipped unless DATABASE_URL is set, like the other
 * integration tests here.
 *
 * What has to hold: sign-in with c0mpute makes a person and a workspace and
 * keys them on the c0mpute id; a write without the x-studio header is
 * refused; free limits bite; a plan is bought from the balance once per nonce;
 * an editor's post waits for approval when the plan has approvals; dragging a
 * post moves it; the sender sends due posts through myna's adapter exactly
 * once and analytics count it.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { registerNetwork, type Network } from "@profullstack/myna-core";
import { NO_CAPS } from "../../../packages/core/src/net/types.ts";
import { unregisterNetwork } from "../../../packages/core/src/net/registry.ts";
import { migrate, closeDatabase, hasDatabase, db } from "../src/db/index.ts";

const enabled = hasDatabase();
const it = enabled ? test : test.skip;

process.env.MYNA_STUDIO_KEY ??= randomBytes(32).toString("hex");
const { studioRoutes } = await import("../src/studio/routes.ts");
const store = await import("../src/studio/store.ts");
const { runSenderTurn } = await import("../src/studio/sender.ts");
const { studioKey, seal } = await import("../src/studio/crypto.ts");

const app = new Hono();
app.route("/v1/studio", studioRoutes);

// c0mpute.com, faked: one user per code, a balance that a charge draws down.
const balances = new Map<string, number>();
const charges: Array<{ idem: string; cost: number }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://c0mpute.com/")) return realFetch(input as never, init);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const who = auth.replace("Bearer c0k_", "");
  if (url.endsWith("/api/oauth/token")) {
    const code = new URLSearchParams(String(init?.body)).get("code") ?? "";
    return json(200, { access_token: `c0k_${code}`, scope: "inference billing" });
  }
  if (url.endsWith("/api/v1/me")) return json(200, { id: `usr_${who}`, name: who, coinpay: true, balance: { spendable_usd: String(balances.get(who) ?? 0) } });
  if (url.endsWith("/api/v1/billing/charge")) {
    const body = JSON.parse(String(init?.body));
    if (charges.some((c) => c.idem === body.idem_key)) return json(200, { charged: true, cost_usd: body.cost_usd, balance_usd: balances.get(who) });
    const bal = balances.get(who) ?? 0;
    if (bal < body.cost_usd) return json(402, { charged: false, reason: "insufficient_balance", balance_usd: bal, top_up_url: "https://c0mpute.com/checkout" });
    balances.set(who, bal - body.cost_usd);
    charges.push({ idem: body.idem_key, cost: body.cost_usd });
    return json(200, { charged: true, cost_usd: body.cost_usd, balance_usd: bal - body.cost_usd });
  }
  return json(404, {});
}) as typeof fetch;

const sent: string[] = [];
const fake: Network = {
  id: "studiotest",
  name: "Studio test",
  category: "minor",
  blurb: "test",
  auth: { kind: "token", fields: [] },
  caps: { ...NO_CAPS, charLimit: 500, stats: true },
  async login() {
    return { handle: "me", creds: {}, meta: {} };
  },
  async post(_a, input) {
    sent.push(input.text);
    return { id: `r${sent.length}`, url: `https://example.com/${sent.length}` };
  },
  async stats() {
    return { likes: 3, reposts: 1, replies: 2 };
  },
};

const unique = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function signIn(code: string, invite?: string): Promise<string> {
  const start = await app.request(`/v1/studio/auth/start${invite ? `?invite=${invite}` : ""}`, { headers: { "x-studio-origin": "https://crawlproof.com" } });
  expect(start.status).toBe(302);
  const loc = new URL(start.headers.get("location")!);
  expect(loc.searchParams.get("redirect_uri")).toBe("https://crawlproof.com/studio/api/auth/callback");
  const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const cb = await app.request(`/v1/studio/auth/callback?code=${code}&state=${loc.searchParams.get("state")}`, {
    headers: { cookie: stateCookie, "x-studio-origin": "https://crawlproof.com" },
  });
  expect(cb.status).toBe(302);
  expect(cb.headers.get("location")!.startsWith("https://crawlproof.com/studio/")).toBe(true);
  const session = cb.headers.getSetCookie().find((c) => c.startsWith("myna_studio="))!;
  return session.split(";")[0]!;
}

const call = (cookie: string, path: string, method = "GET", body?: unknown) =>
  app.request(`/v1/studio${path}`, {
    method,
    headers: { cookie, "x-studio": "1", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

// Registered for this file's tests only, and taken back out afterwards. It used
// to be registered when the module loaded, skipped or not, and the registry is
// module state shared by every test file in the run: this fixture (no auth
// fields, on purpose) then failed core's "every network" checks on bun 1.4.
beforeAll(async () => {
  registerNetwork(fake);
  if (enabled) await migrate();
});
afterAll(async () => {
  unregisterNetwork(fake.id);
  globalThis.fetch = realFetch;
  if (enabled) await closeDatabase();
});

it("sign in, limits, plan, approvals, drag, send, analytics", async () => {
  const owner = `own${unique}`;
  const editor = `edt${unique}`;
  balances.set(owner, 25);

  const ownerCookie = await signIn(owner);
  // Signing in twice is the same person, keyed on the c0mpute id.
  const again = await signIn(owner);
  const me = (await (await call(again, "/me")).json()) as { workspaces: Array<{ id: string; plan: string }>; billing: boolean; c0mpute: { balanceUsd: number } };
  expect(me.workspaces.length).toBe(1);
  expect(me.billing).toBe(true);
  expect(me.c0mpute.balanceUsd).toBe(25);
  const ws = me.workspaces[0]!.id;

  // A write without the header is refused even with the cookie.
  const noHeader = await app.request(`/v1/studio/w/${ws}/posts`, { method: "POST", headers: { cookie: ownerCookie, "content-type": "application/json" }, body: "{}" });
  expect(noHeader.status).toBe(403);

  // Free: three channels.
  const m = await store.membership((await store.sessionUser(ownerCookie.split("=")[1]!))!.id, ws);
  const key = studioKey()!;
  const ch: string[] = [];
  for (let i = 0; i < 3; i++) {
    ch.push((await store.addChannel(m, m.workspace.owner_id, { network: "studiotest", handle: `h${i}`, credsSealed: seal("{}", key), meta: {} })).id);
  }
  await expect(store.addChannel(m, m.workspace.owner_id, { network: "studiotest", handle: "h4", credsSealed: seal("{}", key), meta: {} })).rejects.toThrow(/allows 3 channels/);

  // Approvals need a plan that has them.
  expect((await call(ownerCookie, `/w/${ws}`, "PATCH", { name: "Acme", approvals: true })).status).toBe(402);

  // Buy Team ($19) from the $25 balance; the same nonce never charges twice.
  const buy = await (await call(ownerCookie, `/w/${ws}/plan`, "POST", { plan: "team", nonce: "nonce-one-1" })).json();
  expect(buy).toMatchObject({ ok: true, charged: true, plan: "team" });
  const retry = await (await call(ownerCookie, `/w/${ws}/plan`, "POST", { plan: "team", nonce: "nonce-one-1" })).json();
  expect(retry).toMatchObject({ charged: true, already: true });
  expect(charges.length).toBe(1);
  expect(balances.get(owner)).toBe(6);
  // Not enough for another period: a top-up link, no charge.
  const short = await (await call(ownerCookie, `/w/${ws}/plan`, "POST", { plan: "team", nonce: "nonce-two-2" })).json();
  expect(short).toMatchObject({ charged: false, topUpUrl: "https://c0mpute.com/checkout" });

  expect((await call(ownerCookie, `/w/${ws}`, "PATCH", { name: "Acme", approvals: true })).status).toBe(200);

  // Invite an editor; they sign in through the link.
  const inv = (await (await call(ownerCookie, `/w/${ws}/invites`, "POST", { role: "editor" })).json()) as { code: string; url: string };
  expect(inv.url).toContain("/studio/api/auth/start?invite=msi_");
  const editorCookie = await signIn(editor, inv.code);
  const edMe = (await (await call(editorCookie, "/me")).json()) as { workspaces: Array<{ id: string; role: string }> };
  expect(edMe.workspaces.some((w) => w.id === ws && w.role === "editor")).toBe(true);

  // The editor's post waits; the owner approves it.
  const soon = new Date(Date.now() + 3600_000).toISOString();
  const pending = (await (await call(editorCookie, `/w/${ws}/posts`, "POST", { text: "Editor post", channels: [ch[0]], scheduledFor: soon })).json()) as { post: { id: string; status: string } };
  expect(pending.post.status).toBe("pending");
  expect((await call(editorCookie, `/w/${ws}/posts/${pending.post.id}/review`, "POST", { decision: "approve" })).status).toBe(403);
  expect((await call(ownerCookie, `/w/${ws}/posts/${pending.post.id}/review`, "POST", { decision: "approve" })).status).toBe(200);

  // Dragging it to another day keeps it scheduled for the owner, sends it back to approval for an editor.
  const tomorrow = new Date(Date.now() + 26 * 3600_000).toISOString();
  const moved = (await (await call(editorCookie, `/w/${ws}/posts/${pending.post.id}`, "PATCH", { scheduledFor: tomorrow })).json()) as { post: { status: string } };
  expect(moved.post.status).toBe("pending");

  // The owner posts now to two channels; the sender sends it once.
  const now = (await (await call(ownerCookie, `/w/${ws}/posts`, "POST", { text: `Hello ${unique}`, channels: [ch[1], ch[2]], scheduledFor: new Date(Date.now() - 1000).toISOString() })).json()) as { post: { id: string; status: string } };
  expect(now.post.status).toBe("scheduled");
  await runSenderTurn(key);
  await runSenderTurn(key);
  expect(sent.filter((t) => t === `Hello ${unique}`).length).toBe(2);
  const [row] = await db()<{ status: string }[]>`SELECT status FROM studio_posts WHERE id = ${now.post.id}`;
  expect(row!.status).toBe("sent");

  // Analytics count the sends, and a refresh pulls engagement.
  expect((await (await call(ownerCookie, `/w/${ws}/analytics/refresh`, "POST")).json()).refreshed).toBe(2);
  const a = (await (await call(ownerCookie, `/w/${ws}/analytics`)).json()) as { analytics: { perChannel: Array<{ sent: number; likes: number }> } };
  expect(a.analytics.perChannel.reduce((n, r) => n + r.sent, 0)).toBe(2);
  expect(a.analytics.perChannel.reduce((n, r) => n + r.likes, 0)).toBe(6);

  // The calendar lists the posts in range, and a viewer-less stranger sees nothing.
  const list = (await (await call(ownerCookie, `/w/${ws}/posts`)).json()) as { posts: Array<{ id: string }> };
  expect(list.posts.length).toBe(2);
  const stranger = await signIn(`str${unique}`);
  expect((await call(stranger, `/w/${ws}/posts`)).status).toBe(404);
});
