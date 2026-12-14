/**
 * `myna cloud login --device` end to end, through the real API routes against a
 * real Postgres. Skipped unless DATABASE_URL is set, like the other integration
 * tests here.
 *
 * The bug this pins: the user code was stored hashed with its dash
 * ("ABCDE-FGHJK") and looked up hashed without it, so every code a person
 * typed was "expired or was already used".
 */
import { randomBytes } from "node:crypto";
import { test, expect, beforeAll, afterAll } from "bun:test";
import { migrate, closeDatabase, hasDatabase } from "../src/db/index.ts";
import * as cloud from "../src/cloud.ts";
import { normalizeUserCode } from "../src/oauth.ts";

const enabled = hasDatabase();
const it = enabled ? test : test.skip;

const PASSWORD = "a long enough password";
const unique = () => `d${Date.now()}${Math.random().toString(36).slice(2, 8)}@example.com`;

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

test("normalizeUserCode drops the dash, spaces and case", () => {
  expect(normalizeUserCode("abcde-fghjk")).toBe("ABCDEFGHJK");
  expect(normalizeUserCode(" ABCDE FGHJK ")).toBe("ABCDEFGHJK");
});

async function openPage(userCode: string) {
  const page = await call(`/v1/oauth/device?user_code=${encodeURIComponent(userCode)}`);
  const html = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const cookie = /name="cookie" value="([^"]+)"/.exec(html)![1]!;
  return { csrf, cookie, header: `${cookie}=${encodeURIComponent(csrf)}` };
}

for (const typed of [(code: string) => code, (code: string) => code.replace("-", "").toLowerCase()]) {
  it(`a user code typed as ${typed("ABCDE-FGHJK")} authorizes the CLI`, async () => {
    const email = unique();
    await cloud.signup(email, PASSWORD);

    const start = await call("/v1/oauth/device_authorization", form({ client_id: "myna-cli" }));
    expect(start.status).toBe(200);
    const device = (await start.json()) as { device_code: string; user_code: string };
    expect(device.user_code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

    const pending = await call("/v1/oauth/token", form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: "myna-cli", device_code: device.device_code }));
    expect(((await pending.json()) as { error: string }).error).toBe("authorization_pending");

    const page = await openPage(device.user_code);
    const approve = await call("/v1/oauth/device", {
      ...form({ csrf: page.csrf, cookie: page.cookie, user_code: typed(device.user_code), email, password: PASSWORD, decision: "approve" }),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: page.header },
    });
    const html = await approve.text();
    expect(html).not.toContain("expired or was already used");
    expect(approve.status).toBe(200);
    expect(html).toContain("authorized the myna CLI");

    const token = await call("/v1/oauth/token", form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: "myna-cli", device_code: device.device_code }));
    expect(token.status).toBe(200);
    expect(((await token.json()) as { access_token?: string }).access_token).toBeTruthy();
  });
}
