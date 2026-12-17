/**
 * Refresh-token rotation when the client loses the reply, through the real API
 * routes against a real Postgres. Skipped unless DATABASE_URL is set.
 *
 * The bug this pins: a rotation the server committed but the client never
 * saved (a timeout, a 502 during a deploy, a kill, a full disk that refused the
 * new cloud.json) left the client holding only the spent token. Its next
 * refresh was treated as theft, the whole session was revoked, and the daemon
 * was signed out within hours of every sign-in.
 */
import { randomBytes } from "node:crypto";
import { test, expect, beforeAll, afterAll } from "bun:test";
import { migrate, closeDatabase, hasDatabase } from "../src/db/index.ts";
import * as cloud from "../src/cloud.ts";

const enabled = hasDatabase();
const it = enabled ? test : test.skip;

const PASSWORD = "a long enough password";
const unique = () => `r${Date.now()}${Math.random().toString(36).slice(2, 8)}@example.com`;

let fetchApp: (request: Request) => Response | Promise<Response>;

beforeAll(async () => {
  if (!enabled) return;
  process.env.MYNA_API_TOKEN = `op_${randomBytes(16).toString("hex")}`;
  delete process.env.MYNA_PUBLIC_URL;
  await migrate();
  fetchApp = (await import("../src/server.ts")).default.fetch;
});
afterAll(async () => {
  if (enabled) await closeDatabase();
});

const call = (path: string, init: RequestInit = {}) => Promise.resolve(fetchApp(new Request(`http://api.test${path}`, init)));
const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});

type TokenSet = { access_token: string; refresh_token: string };

/** Sign in the way `myna cloud login --device` does. */
async function signIn(): Promise<TokenSet> {
  const email = unique();
  await cloud.signup(email, PASSWORD);
  const start = await call("/v1/oauth/device_authorization", form({ client_id: "myna-cli" }));
  const device = (await start.json()) as { device_code: string; user_code: string };
  const page = await call(`/v1/oauth/device?user_code=${encodeURIComponent(device.user_code)}`);
  const html = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const cookie = /name="cookie" value="([^"]+)"/.exec(html)![1]!;
  const approve = await call("/v1/oauth/device", {
    ...form({ csrf, cookie, user_code: device.user_code, email, password: PASSWORD, decision: "approve" }),
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${cookie}=${encodeURIComponent(csrf)}` },
  });
  expect(approve.status).toBe(200);
  const token = await call("/v1/oauth/token", form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: "myna-cli", device_code: device.device_code }));
  expect(token.status).toBe(200);
  return (await token.json()) as TokenSet;
}

const refresh = (refreshToken: string) => call("/v1/oauth/token", form({ grant_type: "refresh_token", client_id: "myna-cli", refresh_token: refreshToken }));
const me = (accessToken: string) => call("/v1/cloud/me", { headers: { authorization: `Bearer ${accessToken}` } });

it("a spent refresh token works again when the reply that replaced it was lost", async () => {
  const first = await signIn();

  // The server rotates, and the reply never reaches the client.
  const lost = await refresh(first.refresh_token);
  expect(lost.status).toBe(200);

  // The client still holds only the spent token, and retries with it.
  const retry = await refresh(first.refresh_token);
  expect(retry.status).toBe(200);
  const second = (await retry.json()) as TokenSet;
  expect((await me(second.access_token)).status).toBe(200);

  // More than once, as a full disk makes every turn a retry.
  const again = await refresh(first.refresh_token);
  expect(again.status).toBe(200);
  const third = (await again.json()) as TokenSet;

  // Once a replacement is used, rotation carries on from it as usual.
  const next = await refresh(third.refresh_token);
  expect(next.status).toBe(200);
  expect((await me(((await next.json()) as TokenSet).access_token)).status).toBe(200);
});

it("still revokes the session when a spent token returns after its replacement was used", async () => {
  const first = await signIn();
  const second = (await (await refresh(first.refresh_token)).json()) as TokenSet;
  const third = (await (await refresh(second.refresh_token)).json()) as TokenSet;
  expect((await me(third.access_token)).status).toBe(200);

  // Someone else holds the first token: the replacement was demonstrably received.
  const stolen = await refresh(first.refresh_token);
  expect(stolen.status).toBe(400);
  expect(((await stolen.json()) as { error: string }).error).toBe("invalid_grant");
  expect((await me(third.access_token)).status).toBe(401);
  expect((await refresh(third.refresh_token)).status).toBe(400);
});

it("revokes the session when a retired replacement is presented", async () => {
  const first = await signIn();
  const owner = (await (await refresh(first.refresh_token)).json()) as TokenSet;

  // A thief replays the spent token before the owner refreshes again.
  const thief = (await (await refresh(first.refresh_token)).json()) as TokenSet;
  expect(thief.refresh_token).toBeTruthy();

  // The owner's next refresh presents the token the replay retired.
  const detected = await refresh(owner.refresh_token);
  expect(detected.status).toBe(400);
  expect((await me(thief.access_token)).status).toBe(401);
  expect((await refresh(thief.refresh_token)).status).toBe(400);
});
