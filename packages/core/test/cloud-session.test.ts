/**
 * The myna cloud session must outlive one bad moment.
 *
 * On 2026-12-14 the disk filled for a few minutes. The daemon refreshed its
 * sign-in, the server rotated the refresh token, and the new cloud.json could
 * not be written (ENOSPC). The next refresh presented the token the server had
 * already spent, the server revoked the session as stolen, and the client
 * deleted its tokens: every post queued for the outbox and every newsletter
 * stopped until a person signed in again.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudFetch, refreshSession, session, sessionHealth, CloudSessionExpiredError } from "../src/store/cloud.ts";

const SERVER = "https://cloud.test/api";
const realFetch = globalThis.fetch;
const root = process.getuid?.() === 0;

let dir: string;
let previousHome: string | undefined;
let previousConfirm: string | undefined;

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function serve(handler: Handler): { calls: Array<{ path: string; bearer?: string; refreshToken?: string }> } {
  const calls: Array<{ path: string; bearer?: string; refreshToken?: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const headers = new Headers(init.headers);
    const body = init.body instanceof URLSearchParams ? init.body : undefined;
    calls.push({
      path: url.pathname,
      bearer: headers.get("authorization")?.replace(/^Bearer /, ""),
      refreshToken: body?.get("refresh_token") ?? undefined,
    });
    return handler(url, init);
  }) as typeof fetch;
  return { calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokens = (n: number) => json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 900, email: "me@example.com" });

function signedIn(extra: Record<string, unknown> = {}): void {
  writeFileSync(join(dir, "cloud.json"), JSON.stringify({
    server: SERVER,
    email: "me@example.com",
    token: "access-1",
    refreshToken: "refresh-1",
    // Already due, so the next cloud call refreshes first.
    expiresAt: new Date(Date.now() - 1_000).toISOString(),
    since: "2026-12-14T07:41:27.414Z",
    status: "active",
    ...extra,
  }));
}

const onDisk = () => JSON.parse(readFileSync(join(dir, "cloud.json"), "utf8")) as Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myna-cloud-"));
  previousHome = process.env.MYNA_HOME;
  previousConfirm = process.env.MYNA_CLOUD_CONFIRM_MS;
  process.env.MYNA_HOME = dir;
  process.env.MYNA_CLOUD_CONFIRM_MS = "0";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (previousHome === undefined) delete process.env.MYNA_HOME; else process.env.MYNA_HOME = previousHome;
  if (previousConfirm === undefined) delete process.env.MYNA_CLOUD_CONFIRM_MS; else process.env.MYNA_CLOUD_CONFIRM_MS = previousConfirm;
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

(root ? test.skip : test)("a refresh the disk refuses to save keeps the session, and the call still goes through", async () => {
  signedIn();
  let issued = 1;
  const { calls } = serve((url) => {
    if (url.pathname.endsWith("/v1/oauth/token")) {
      // The server has rotated; from here the config dir takes no new file,
      // as a full disk does.
      if (issued === 1) chmodSync(dir, 0o500);
      return tokens(++issued);
    }
    return json({ ok: true });
  });

  const first = await cloudFetch(`${SERVER}/v1/outbox`);
  expect(first.status).toBe(200);
  // The call was sent with the token that could not be saved.
  expect(calls.at(-1)).toMatchObject({ path: "/api/v1/outbox", bearer: "access-2" });

  // A second call in the same process reuses it and does not rotate again.
  await cloudFetch(`${SERVER}/v1/outbox`);
  expect(calls.filter((call) => call.path.endsWith("/v1/oauth/token")).length).toBe(1);
  expect(calls.at(-1)?.bearer).toBe("access-2");

  // Nothing was thrown away: the sign-in on disk is the one from before.
  expect(sessionHealth().state).toBe("active");
  expect(onDisk().refreshToken).toBe("refresh-1");

  // The disk is back. The next refresh presents the token still on disk (the
  // server accepts a spent token again while its replacement is unused), and
  // this time the result is saved.
  chmodSync(dir, 0o700);
  rmSync(join(dir, "cloud.json.refresh-lock"), { force: true });
  expect((await refreshSession({ force: true })).state).toBe("active");
  expect(calls.at(-1)).toMatchObject({ path: "/api/v1/oauth/token", refreshToken: "refresh-1" });
  expect(onDisk()).toMatchObject({ token: "access-3", refreshToken: "refresh-3", status: "active", since: "2026-12-14T07:41:27.414Z" });
});

test("a 401 for a token issued a moment ago does not end the session", async () => {
  signedIn();
  let issued = 1;
  serve((url) => (url.pathname.endsWith("/v1/oauth/token") ? tokens(++issued) : json({ ok: false, error: "Unauthorized" }, 401)));

  const response = await cloudFetch(`${SERVER}/v1/outbox`);
  expect(response.status).toBe(401);
  expect(sessionHealth().state).toBe("active");
  expect(session()?.refreshToken).toBe("refresh-3");
});

test("a failed refresh that is not the server's invalid_grant keeps the session", async () => {
  for (const reply of [
    () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    () => json({ error: "server_error", error_description: "could not verify: invalid_grant lookup timed out" }, 503),
    () => json({ error: "invalid_grant" }, 502),
    () => { throw new Error("socket hang up"); },
  ]) {
    signedIn();
    serve((url) => (url.pathname.endsWith("/v1/oauth/token") ? reply() : json({ ok: true })));
    await expect(cloudFetch(`${SERVER}/v1/outbox`)).rejects.not.toBeInstanceOf(CloudSessionExpiredError);
    expect(sessionHealth().state).toBe("active");
    expect(onDisk().refreshToken).toBe("refresh-1");
  }
});

test("the server's invalid_grant still ends the session", async () => {
  signedIn();
  serve((url) => (url.pathname.endsWith("/v1/oauth/token") ? json({ error: "invalid_grant" }, 400) : json({ ok: true })));

  await expect(cloudFetch(`${SERVER}/v1/outbox`)).rejects.toBeInstanceOf(CloudSessionExpiredError);
  expect(sessionHealth().state).toBe("expired");
  expect(onDisk().token).toBe("");
});

test("a token with no refresh token survives one 401 the account route does not confirm", async () => {
  signedIn({ refreshToken: undefined, expiresAt: undefined });
  serve((url) => (url.pathname.endsWith("/v1/cloud/me") ? json({ ok: true, email: "me@example.com" }) : json({ ok: false }, 401)));

  expect((await cloudFetch(`${SERVER}/v1/outbox`)).status).toBe(401);
  expect(sessionHealth().state).toBe("active");
  expect(onDisk().token).toBe("access-1");
});

test("a token with no refresh token ends once the account route refuses it too", async () => {
  signedIn({ refreshToken: undefined, expiresAt: undefined });
  serve(() => json({ ok: false, error: "Unauthorized" }, 401));

  await expect(cloudFetch(`${SERVER}/v1/outbox`)).rejects.toBeInstanceOf(CloudSessionExpiredError);
  expect(sessionHealth().state).toBe("expired");
});
