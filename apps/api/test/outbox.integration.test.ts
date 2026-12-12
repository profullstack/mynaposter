/**
 * The outbox through the real routes, against a real Postgres. Skipped
 * unless DATABASE_URL is set, like the other integration tests here.
 *
 * What has to hold: the connect redirect flow hands a web app a setup secret
 * it claims for a post:queue bearer that does not expire; the app queues a
 * post (202), a repeat key gives the same row (200); only post:queue
 * bearers may; the person's myna pulls it (claimed), a second pull does not
 * see it, an unacked claim comes back after ten minutes; acks move it to
 * queued and posted and the app reads that; a revoked connection's posts
 * are never handed out; a connection is capped per day.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { migrate, closeDatabase, hasDatabase, db } from "../src/db/index.ts";
import * as cloud from "../src/cloud.ts";

const enabled = hasDatabase();
const it = enabled ? test : test.skip;

const PASSWORD = "a long enough password";
const unique = () => `ob${Date.now()}${Math.random().toString(36).slice(2, 8)}@example.com`;

let fetchApp: (request: Request) => Response | Promise<Response>;

beforeAll(async () => {
  if (!enabled) return;
  process.env.OC_OUTBOX_PER_DAY = "5";
  await migrate();
  fetchApp = (await import("../src/server.ts")).default.fetch;
});
afterAll(async () => {
  delete process.env.OC_OUTBOX_PER_DAY;
  if (enabled) await closeDatabase();
});

const call = (path: string, init: RequestInit = {}) => Promise.resolve(fetchApp(new Request(`http://api.test${path}`, init)));
const post = (path: string, body: unknown, bearer?: string): Promise<Response> =>
  call(path, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
const get = (path: string, bearer: string) => call(path, { headers: { authorization: `Bearer ${bearer}` } });

/** Sign up, run the redirect flow, claim: the cloud token and the app's bearer. */
async function connect(scopes = "post:queue") {
  const { token: cloudToken } = await cloud.signup(unique(), PASSWORD);
  const setup = await post("/v1/openconnection/setup", { scopes, app: "bot.seo", redirect_uri: "https://bot.seo.w3bs.org/myna/callback", state: "st8" }, cloudToken);
  expect(setup.status).toBe(201);
  const made = (await setup.json()) as { redirect: string };
  const back = new URL(made.redirect);
  expect(back.origin + back.pathname).toBe("https://bot.seo.w3bs.org/myna/callback");
  expect(back.searchParams.get("state")).toBe("st8");
  const secret = back.searchParams.get("setup") as string;
  expect(secret).toBeTruthy();

  const claimed = await post(`/openconnection/claim/${secret}`, {});
  expect(claimed.status).toBe(200);
  const body = (await claimed.json()) as { token: string; scopes: string[]; expires_at: string | null; expires: string | null };
  return { cloudToken, appToken: body.token, claim: body };
}

it("redirect flow: https only, the claim gives a post:queue bearer that never expires, named as approved", async () => {
  const { token: cloudToken } = await cloud.signup(unique(), PASSWORD);
  const bad = await post("/v1/openconnection/setup", { scopes: "post:queue", redirect_uri: "http://bot.seo.w3bs.org/cb" }, cloudToken);
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toMatch(/https/);

  const { claim, cloudToken: owner } = await connect();
  expect(claim.scopes).toEqual(["post:queue"]);
  expect(claim.expires_at).toBeNull();
  expect(claim.expires).toBeNull();
  expect(claim.token).toMatch(/^oc_/);

  const apps = (await (await get("/v1/openconnection/apps", owner)).json()) as { apps: Array<{ app: { name?: string; url?: string }; scopes: string[]; expiresAt: string | null }> };
  expect(apps.apps[0]).toMatchObject({ app: { name: "bot.seo", url: "https://bot.seo.w3bs.org" }, scopes: ["post:queue"], expiresAt: null });

  const info = (await (await get("/openconnection/v1/info", claim.token)).json()) as { expires: string | null; scopes: string[] };
  expect(info).toMatchObject({ expires: null, scopes: ["post:queue"] });
});

it("an app queues a post, the person's myna pulls it, acks it, and the app sees the outcome", async () => {
  const { cloudToken, appToken } = await connect();

  const first = await post("/openconnection/v1/posts", { text: "New on the blog", url: "https://example.com/p/1", targets: "bluesky", idempotency_key: "p1" }, appToken);
  expect(first.status).toBe(202);
  const queued = (await first.json()) as { id: string; status: string };
  expect(queued.status).toBe("pending");

  const again = await post("/openconnection/v1/posts", { text: "different text, same key", idempotency_key: "p1" }, appToken);
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ id: queued.id, status: "pending" });

  const bad = await post("/openconnection/v1/posts", { text: "", idempotency_key: "p2" }, appToken);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: "invalid", field: "text" });

  // Not due yet: held on the server until not_before.
  const later = await post("/openconnection/v1/posts", { text: "later", idempotency_key: "p3", not_before: new Date(Date.now() + 3_600_000).toISOString() }, appToken);
  expect(later.status).toBe(202);

  expect(await (await get(`/openconnection/v1/posts/${queued.id}`, appToken)).json()).toEqual({ id: queued.id, status: "pending", error: null });

  // The person's myna pulls with the cloud bearer.
  expect((await call("/v1/outbox")).status).toBe(401);
  const pulled = (await (await get("/v1/outbox?limit=10", cloudToken)).json()) as { items: Array<{ id: string; text: string; url: string; targets: string; app: string }> };
  expect(pulled.items).toHaveLength(1);
  expect(pulled.items[0]).toMatchObject({ id: queued.id, text: "New on the blog", url: "https://example.com/p/1", targets: "bluesky", app: "bot.seo" });
  expect((await (await get(`/openconnection/v1/posts/${queued.id}`, appToken)).json()) as { status: string }).toMatchObject({ status: "claimed" });

  // Claimed: a second pull does not see it.
  expect(((await (await get("/v1/outbox", cloudToken)).json()) as { items: unknown[] }).items).toHaveLength(0);

  // An unacked claim goes back after ten minutes.
  await db()`update outbox set claimed_at = now() - interval '11 minutes' where id = ${queued.id}`;
  expect(((await (await get("/v1/outbox", cloudToken)).json()) as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([queued.id]);

  expect((await post(`/v1/outbox/${queued.id}/ack`, { status: "nope" }, cloudToken)).status).toBe(400);
  const ackQueued = await post(`/v1/outbox/${queued.id}/ack`, { status: "queued" }, cloudToken);
  expect(ackQueued.status).toBe(200);
  expect(await ackQueued.json()).toEqual({ ok: true, id: queued.id, status: "queued", error: null });
  expect((await post(`/v1/outbox/${queued.id}/ack`, { status: "queued" }, cloudToken)).status).toBe(200);

  // Another person's myna cannot ack it.
  const { token: stranger } = await cloud.signup(unique(), PASSWORD);
  expect((await post(`/v1/outbox/${queued.id}/ack`, { status: "failed" }, stranger)).status).toBe(404);
  expect(((await (await get("/v1/outbox", stranger)).json()) as { items: unknown[] }).items).toHaveLength(0);

  expect((await post(`/v1/outbox/${queued.id}/ack`, { status: "posted" }, cloudToken)).status).toBe(200);
  expect((await post(`/v1/outbox/${queued.id}/ack`, { status: "failed", error: "late" }, cloudToken)).status).toBe(409);
  expect(await (await get(`/openconnection/v1/posts/${queued.id}`, appToken)).json()).toEqual({ id: queued.id, status: "posted", error: null });

  // Another connection of the same person cannot read this app's post.
  const other = await connect();
  expect((await get(`/openconnection/v1/posts/${queued.id}`, other.appToken)).status).toBe(404);
});

it("only post:queue bearers queue; a revoked connection's posts never go out; a connection is capped per day", async () => {
  const noScope = await connect("accounts:read");
  const refused = await post("/openconnection/v1/posts", { text: "x", idempotency_key: "k" }, noScope.appToken);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: "scope", scope: "post:queue" });

  const { cloudToken, appToken } = await connect();
  for (let n = 0; n < 5; n++) expect((await post("/openconnection/v1/posts", { text: `post ${n}`, idempotency_key: `cap${n}` }, appToken)).status).toBe(202);
  const capped = await post("/openconnection/v1/posts", { text: "one too many", idempotency_key: "cap5" }, appToken);
  expect(capped.status).toBe(429);
  expect(Number(capped.headers.get("retry-after"))).toBeGreaterThan(0);
  // A repeat of a known key is still answered, cap or no cap.
  expect((await post("/openconnection/v1/posts", { text: "post 0", idempotency_key: "cap0" }, appToken)).status).toBe(200);

  const apps = (await (await get("/v1/openconnection/apps", cloudToken)).json()) as { apps: Array<{ id: string }> };
  expect((await call(`/v1/openconnection/apps/${apps.apps[0].id}`, { method: "DELETE", headers: { authorization: `Bearer ${cloudToken}` } })).status).toBe(200);
  expect(((await (await get("/v1/outbox", cloudToken)).json()) as { items: unknown[] }).items).toHaveLength(0);
  expect((await post("/openconnection/v1/posts", { text: "after revoke", idempotency_key: "r" }, appToken)).status).toBe(401);
});
