/**
 * The myna HTTP API.
 *
 * Every route mirrors a CLI command, so the API is learnable from `myna help`.
 * Writes require a bearer token; the token is compared in constant time and
 * never logged.
 */
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { timingSafeEqual, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hasDatabase, migrate, closeDatabase } from "./db/index.ts";
import {
  startScheduler,
  configDir,
  availableRasterizers,
  writerAvailable,
  fetchPage,
  readSiteFiles,
  projectCopy,
  variations,
  suggestPlaces,
  type ProjectBrief,
  asksApi,
  hubsApi,
} from "@profullstack/myna-core";
import * as service from "./service.ts";
import { handleMcpBody } from "./mcp.ts";
import * as cloud from "./cloud.ts";
import { sessionRoutes, sessionCookie, tokenFrom } from "./session.ts";
import { oauthRoutes, CLI_CLIENT_ID, ACCESS_TOKEN_SECONDS, DEVICE_POLL_SECONDS } from "./oauth.ts";
import { authorizationServerMetadata, CORS_HEADERS, isOperator, LEGACY_MCP_PATH, MCP_PATH, mcpPathOf, openidConfiguration, protectedResourceMetadata, wwwAuthenticate } from "./mcp-oauth.ts";
import * as passwordReset from "./password-reset.ts";
import * as reshare from "./reshare.ts";
import * as atproto from "./atproto.ts";
import * as handoff from "./handoff.ts";
import * as newsletter from "./newsletter.ts";
import * as hostedMail from "./mail.ts";
import * as connections from "./connections.ts";
import * as oc from "./openconnection.ts";
import * as outbox from "./outbox.ts";
import * as porkbunCallback from "./porkbun-callback.ts";
import * as webhooks from "./webhooks.ts";
import * as credits from "./credits.ts";
import { store as synconfigStore } from "./synconfig.ts";
import { handleGet as synconfigGet, handlePut as synconfigPut, handleRevisions as synconfigRevisions } from "@profullstack/synconfig/server";
import { VERSION, emailQueueStartupProblems } from "@profullstack/myna-core";
import { studioRoutes } from "./studio/routes.ts";
import { startSender } from "./studio/sender.ts";
import { studioKey } from "./studio/crypto.ts";

const app = new Hono();



/** Compare without leaking length or position through timing. */
function sameToken(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

app.use("*", async (context, next) => {
  const started = Date.now();
  await next();
  // Method, path and status only. Never the body, which carries post text.
  console.log(`${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status} ${Date.now() - started}ms`);
});

/** Read routes are open when no token is configured; writes never are. */
app.use("/v1/*", async (context, next) => {
  // Cloud routes carry their own auth: MYNA_API_TOKEN is the operator driving
  // this instance, while those belong to an end user with an account. Running
  // both would mean nobody could sign up without the operator's token.
  const path = new URL(context.req.url).pathname;
  // Porkbun cannot send the operator token (its webhook URLs refuse credentials);
  // its deliveries authenticate by HMAC in porkbun-callback.ts instead.
  if (context.req.method === "POST" && /^\/v1\/callbacks\/porkbun(\/[^/]+)?\/?$/.test(path)) return next();
  // CoinPay deliveries authenticate by their own HMAC signature (credits.ts).
  if (context.req.method === "POST" && path === "/v1/callbacks/coinpay") return next();
  if (path.startsWith("/v1/cloud") || path.startsWith("/v1/oauth") || path.startsWith("/v1/reshare") || path.startsWith("/v1/atproto") || path.startsWith("/v1/handoff") || path.startsWith("/v1/newsletter") || path.startsWith("/v1/mail") || path.startsWith("/v1/synconfig") || path.startsWith("/v1/syncfg") || path.startsWith("/v1/openconnection") || path.startsWith("/v1/webhooks") || path.startsWith("/v1/studio") || path.startsWith("/v1/outbox") || path === "/v1/events") return next();

  const expected = process.env.MYNA_API_TOKEN;
  const isRead = context.req.method === "GET";

  if (!expected) {
    if (isRead) return next();
    return context.json({ error: "MYNA_API_TOKEN is not set, so this server will not accept writes." }, 503);
  }

  const header = context.req.header("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!supplied || !sameToken(supplied, expected)) {
    return context.json({ error: "Unauthorized" }, 401);
  }
  return next();
});

/** Turn a thrown Error into a clean JSON body rather than a stack trace. */
const guard =
  <T>(fn: () => T | Promise<T>) =>
  async (context: { json: (body: unknown, status?: never) => Response }) => {
    try {
      return context.json({ ok: true, ...(await fn()) } as never);
    } catch (error) {
      return context.json({ ok: false, error: (error as Error).message } as never, 400 as never);
    }
  };

/**
 * MCP over HTTP, for an agent that cannot launch a subprocess.
 *
 * Always authenticated, unlike the read routes below. tools/call can publish,
 * so an open MCP endpoint would be an open posting endpoint, and the fact that
 * the caller has to name a tool first is not a security boundary.
 *
 * Two credentials work: the operator's MYNA_API_TOKEN, as before, and an OAuth
 * access token from a connector (claude.ai, ChatGPT, Claude Code) that signed
 * in through /v1/oauth (mcp-oauth.ts). Anything else is HTTP 401 with
 * WWW-Authenticate pointing at the protected-resource metadata, which is how a
 * connector knows to start OAuth. An OAuth user who is not one of the
 * instance's operators can list the tools but not run them.
 */
for (const path of [MCP_PATH, LEGACY_MCP_PATH] as const) app.options(path, (context) => {
  for (const [key, value] of Object.entries(CORS_HEADERS)) context.header(key, value);
  return context.body(null, 204);
});

for (const path of [MCP_PATH, LEGACY_MCP_PATH] as const) app.post(path, async (context) => {
  for (const [key, value] of Object.entries(CORS_HEADERS)) context.header(key, value);
  const expected = process.env.MYNA_API_TOKEN;
  const header = context.req.header("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const challenge = (error?: "invalid_token") => {
    context.header("www-authenticate", wwwAuthenticate(error, path));
    context.header("cache-control", "no-store");
    return context.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: error ? "Unauthorized: the access token is invalid or expired" : "Unauthorized: sign in with OAuth, or send the operator token as a Bearer" } }, 401);
  };
  if (!supplied) return challenge();

  let canCall: boolean;
  let hostedUser: { id: string; email: string } | null = null;
  let chatgpt = false;
  if (expected && sameToken(supplied, expected)) {
    canCall = true;
  } else {
    const user = hasDatabase() ? await cloud.whoami(supplied, { mcp: true }) : null;
    if (!user) return challenge("invalid_token");
    canCall = isOperator(user.id);
    // Everyone else gets the hosted tools for their own account (hosted-mcp.ts).
    if (!canCall) {
      hostedUser = { id: user.id, email: user.email };
      chatgpt = await cloud.isChatGptToken(supplied).catch(() => false);
    }
  }

  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const reply = await handleMcpBody(body, { canCall, user: hostedUser, chatgpt });
  // A notification gets no body at all, which is what 202 is for.
  return reply === null ? context.body(null, 202) : context.json(reply);
});

/**
 * The OpenMCP descriptor (https://logicsrc.com/openmcp): where the MCP endpoint
 * is, how to authenticate to it, and which catalogs list it.
 *
 * One file, kept with the site's assets because mynaposter.com is the origin a
 * catalog probes and the site serves it as a static file; this route is the
 * same bytes from the API's own origin. Read on every request so a redeploy is
 * enough to change it. Public, unlike /api/mcp itself: a catalog verifies the
 * listing with no token.
 */
const OPENMCP_DESCRIPTOR = new URL("../../web/assets/.well-known/openmcp.json", import.meta.url);

app.get("/.well-known/openmcp.json", (context) => {
  let body: string;
  try {
    body = readFileSync(OPENMCP_DESCRIPTOR, "utf8");
  } catch {
    return context.json({ ok: false, error: "Not found" }, 404);
  }
  return context.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=300",
  });
});

app.get("/", (context) =>
  context.json({
    name: "myna",
    version: VERSION,
    docs: "https://mynaposter.com",
    endpoints: [
      "GET  /v1/networks",
      "GET  /v1/accounts",
      "POST /v1/post",
      "POST /v1/schedule",
      "GET  /v1/queue",
      "DELETE /v1/queue/:id",
      "GET  /v1/history",
      "POST /v1/write",
      "GET  /v1/timeline/:target",
      "GET  /v1/search/:target?q=",
      "POST /mcp",
      "POST /v1/cloud/signup",
      "POST /v1/cloud/login",
      "POST /v1/cloud/session {email, password}   browser sign-in, HttpOnly cookie, reads only",
      "DELETE /v1/cloud/session",
      "GET  /v1/oauth/authorize       OAuth 2.1 authorization code + PKCE",
      "POST /v1/oauth/token           authorization_code, refresh_token, device_code",
      "POST /v1/oauth/revoke          revoke an OAuth token and its session",
      "POST /v1/oauth/device_authorization   headless CLI sign-in",
      "GET  /v1/oauth/device          approve a headless CLI sign-in",
      "POST /v1/cloud/password/forgot {email}   mail a reset link (same answer either way)",
      "POST /v1/cloud/password/reset {token, password}   set it, revoke old tokens, set the cookie",
      "GET  /v1/cloud/me",
      "PUT  /v1/cloud/backup",
      "GET  /v1/cloud/backup",
      "PUT  /v1/reshare/profile",
      "GET  /v1/reshare/profile",
      "POST /v1/reshare/requests",
      "GET  /v1/reshare/requests",
      "GET  /v1/reshare/matches",
      "POST /v1/reshare/claims",
      "PATCH /v1/reshare/claims/:id",
      "GET  /v1/reshare/ledger",
      "GET  /v1/atproto?kind=&online=1&q=",
      "POST /v1/atproto {url, description?, tags?}",
      "POST /v1/atproto/:id/refresh",
      "DELETE /v1/atproto/:id",
      "GET  /v1/handoff/:id",
      "POST /v1/handoff {place, title, text, openUrl?, steps?, account?}",
      "POST /v1/handoff/:id/done {done?}",
      "GET  /v1/handoff?all=1",
      "DELETE /v1/handoff/:id",
      "GET  /v1/synconfig            (alias /v1/syncfg)",
      "PUT  /v1/synconfig {snapshot, ifRevision}",
      "GET  /v1/synconfig/revisions",
      "POST /v1/mail/send {kind, messages[]}   hosted sending, myna cloud account, daily cap",
      "GET  /v1/webhooks             your endpoints + event_types (myna cloud token)",
      "POST /v1/webhooks {url, events?, description?}   returns the signing secret once",
      "GET|PATCH|DELETE /v1/webhooks/:id",
      "GET  /v1/webhooks/:id/secret  POST /v1/webhooks/:id/rotate  POST /v1/webhooks/:id/test",
      "GET  /v1/webhooks/deliveries  GET /v1/webhooks/:id/deliveries  POST /v1/webhooks/deliveries/:id/retry",
      "POST /v1/events {events: [{type, data, subject?}]}   your myna reports post.published, post.failed, newsletter.sent",
    ],
    mcp: { endpoint: "/mcp", transport: "streamable-http", tools: 11 },
  }),
);

app.get("/health", (context) =>
  context.json({
    ok: true,
    version: VERSION,
    database: hasDatabase() ? "configured" : "local mode",
    rasterizers: availableRasterizers(),
    writer: writerAvailable().ok,
  }),
);

app.get("/v1/networks", guard(() => ({ networks: service.networks() })));
app.get("/v1/accounts", guard(() => ({ accounts: service.accounts() })));
app.get("/v1/queue", guard(() => ({ queue: service.queue() })));

app.get("/v1/history", (context) =>
  guard(() => ({ history: service.history(Number(context.req.query("limit") ?? 50)) }))(context),
);

app.get("/v1/timeline/:target", (context) =>
  guard(() => service.timeline(context.req.param("target"), Number(context.req.query("limit") ?? 20)))(context),
);

app.get("/v1/search/:target", (context) =>
  guard(() =>
    service.search(context.req.param("target"), context.req.query("q") ?? "", Number(context.req.query("limit") ?? 10)),
  )(context),
);

app.post("/v1/post", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => service.post(body))(context);
});

app.post("/v1/schedule", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => ({ queued: service.schedule(body) }))(context);
});

app.delete("/v1/queue/:id", (context) =>
  guard(() => {
    if (!service.cancel(context.req.param("id"))) throw new Error("No queued post with that id.");
    return { cancelled: context.req.param("id") };
  })(context),
);

app.get("/v1/brand", guard(() => service.brand()));

app.post("/v1/brand/learn", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => service.brandLearn(body))(context);
});

app.get("/v1/plan", (context) => guard(() => service.plan(context.req.query("status")))(context));

app.post("/v1/plan/generate", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => service.planGenerate(body))(context);
});

app.post("/v1/atomize", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => service.planAtomize(body))(context);
});

app.post("/v1/plan/:id/draft", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { force?: unknown };
  return guard(() => service.planDraft(context.req.param("id"), Boolean(body.force)))(context);
});

app.post("/v1/plan/:id/queue", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(() => service.planQueue(context.req.param("id"), body))(context);
});

app.delete("/v1/plan/:id", (context) => guard(() => service.planDrop(context.req.param("id")))(context));

app.get("/v1/autopilot", guard(() => service.autopilot()));

app.post("/v1/autopilot/run", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { dryRun?: unknown };
  return guard(() => service.autopilotRun(Boolean(body.dryRun)))(context);
});

app.post("/v1/autopilot/enabled", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { enabled?: unknown };
  return guard(() => service.autopilotEnabled(Boolean(body.enabled)))(context);
});

app.post("/v1/write", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  return guard(async () => ({ drafts: await service.write(body) }))(context);
});

/**
 * The upvoter. Same shape as `myna upvote`, because the CLI is the spec.
 *
 * `POST /v1/upvote/send` is the only one that touches somebody else's post,
 * and it honours every cap and the manual-only list exactly as the daemon
 * does — naming a network in the body is the "a person said so" that a
 * manual-only network requires.
 */
app.get("/v1/upvote", (context) => guard(() => service.upvoteQueue(context.req.query("status")))(context));

app.get("/v1/upvote/topics", guard(() => service.upvoteTopics()));

app.post("/v1/upvote/scan", (context) => guard(async () => await service.upvoteScan())(context));

app.post("/v1/upvote/send", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as {
    limit?: number;
    dryRun?: boolean;
    networks?: string[] | string;
  };
  const networks = Array.isArray(body.networks)
    ? body.networks
    : typeof body.networks === "string"
      ? body.networks.split(",").map((id) => id.trim()).filter(Boolean)
      : [];
  return guard(async () =>
    await service.upvoteSend({
      ...(body.limit ? { limit: Number(body.limit) } : {}),
      ...(body.dryRun ? { dryRun: true } : {}),
      ...(networks.length ? { networks } : {}),
    }),
  )(context);
});

app.post("/v1/upvote/enabled", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { enabled?: boolean };
  return guard(() => service.upvoteEnabled(Boolean(body.enabled)))(context);
});

app.patch("/v1/upvote/:id", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { skip?: boolean; reply?: string };
  return guard(() => service.upvoteEdit(context.req.param("id"), body))(context);
});

/**
 * Asks: people on Reddit asking for a site that does X, Y and Z. Same shape
 * as `myna asks`. Nothing here posts to Reddit: a reply is a hand-off card.
 */
app.get("/v1/asks", (context) =>
  guard(() =>
    asksApi.asksList({
      status: context.req.query("status"),
      sub: context.req.query("sub"),
      idea: context.req.query("idea"),
      ...(context.req.query("limit") ? { limit: Number(context.req.query("limit")) } : {}),
    }),
  )(context),
);

app.get("/v1/asks/overview", guard(() => asksApi.asksOverview()));

app.get("/v1/asks/ideas", (context) => guard(() => asksApi.asksIdeas({ all: context.req.query("all") === "1" }))(context));

app.get("/v1/asks/ideas/:id", (context) => guard(() => asksApi.asksIdea(context.req.param("id")))(context));

app.get("/v1/asks/stats", (context) => guard(async () => await asksApi.asksStats({ refresh: context.req.query("refresh") === "1" }))(context));

app.post("/v1/asks/scan", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { subs?: string[] | string };
  const subs = Array.isArray(body.subs) ? body.subs : typeof body.subs === "string" ? body.subs.split(",") : [];
  return guard(async () => await asksApi.asksScan(subs.map((sub) => String(sub).trim()).filter(Boolean)))(context);
});

/** A product's pain phrases: GET reads, PUT edits ({set, add, remove, generate}). */
app.get("/v1/asks/products/:id/phrases", (context) => guard(async () => await asksApi.asksPhrases(context.req.param("id")))(context));

app.put("/v1/asks/products/:id/phrases", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { set?: string[]; add?: string[]; remove?: string[]; generate?: boolean };
  const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.map(String) : undefined);
  return guard(async () =>
    await asksApi.asksPhrases(context.req.param("id"), {
      ...(strings(body.set) ? { set: strings(body.set) } : {}),
      ...(strings(body.add) ? { add: strings(body.add) } : {}),
      ...(strings(body.remove) ? { remove: strings(body.remove) } : {}),
      generate: Boolean(body.generate),
    }),
  )(context);
});

app.get("/v1/asks/:id", (context) => guard(() => asksApi.asksShow(context.req.param("id")))(context));

app.post("/v1/asks/:id/reply", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { text?: string; force?: boolean };
  return guard(async () => await asksApi.asksReply(context.req.param("id"), body))(context);
});

app.patch("/v1/asks/:id", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { status?: string };
  return guard(() => asksApi.asksSet({ id: context.req.param("id"), ...(body.status ? { status: body.status } : {}) }))(context);
});

app.patch("/v1/asks/ideas/:id", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { status?: string; label?: string; note?: string; mergeInto?: string };
  return guard(() =>
    asksApi.asksSet({
      idea: context.req.param("id"),
      ...(body.status ? { ideaStatus: body.status } : {}),
      ...(body.label ? { label: body.label } : {}),
      ...(typeof body.note === "string" ? { note: body.note } : {}),
      ...(body.mergeInto ? { mergeInto: body.mergeInto } : {}),
    }),
  )(context);
});

app.post("/v1/asks/enabled", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { enabled?: boolean };
  return guard(() => asksApi.asksSet({ enabled: Boolean(body.enabled) }))(context);
});

/**
 * Hubs: the accounts a campaign's buyers follow and answer, and reply drafts
 * under their posts. Same shape as `myna hubs`. Drafts only: approving queues
 * a reply that pacing sends, or makes a hand-off card.
 */
app.get("/v1/hubs", (context) => guard(() => hubsApi.hubsOverview({ ...(context.req.query("campaign") ? { campaignId: context.req.query("campaign") } : {}) }))(context));

app.post("/v1/hubs", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as {
    network?: string;
    handle?: string;
    score?: number;
    campaignId?: string;
    hubs?: Array<{ network: string; handle: string; score?: number; why?: string; displayName?: string; url?: string }>;
    product?: { name: string; url: string; about?: string };
    replace?: boolean;
  };
  return guard(() => {
    if (Array.isArray(body.hubs)) {
      return hubsApi.hubsImport({
        hubs: body.hubs,
        ...(body.campaignId ? { campaignId: body.campaignId } : {}),
        ...(body.product ? { product: body.product } : {}),
        ...(body.replace ? { replace: true } : {}),
      });
    }
    if (!body.network || !body.handle) throw new Error("network and handle, or hubs[], are required.");
    return hubsApi.hubsAdd({ network: body.network, handle: body.handle, ...(body.score !== undefined ? { score: body.score } : {}), ...(body.campaignId ? { campaignId: body.campaignId } : {}) });
  })(context);
});

app.delete("/v1/hubs/:ref", (context) => guard(() => hubsApi.hubsRemove(decodeURIComponent(context.req.param("ref"))))(context));

app.post("/v1/hubs/scan", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { hubs?: string[]; campaignId?: string };
  return guard(async () =>
    await hubsApi.hubsScan({
      ...(Array.isArray(body.hubs) ? { hubs: body.hubs.map(String) } : {}),
      ...(body.campaignId ? { campaignId: body.campaignId } : {}),
    }),
  )(context);
});

app.get("/v1/hubs/drafts", (context) => guard(() => hubsApi.hubsDrafts(context.req.query("status") ?? "pending"))(context));

app.patch("/v1/hubs/drafts/:id", async (context) => {
  const body = (await context.req.json().catch(() => ({}))) as { action?: string; text?: string; account?: string };
  const action = body.action === "skip" || body.action === "edit" ? body.action : body.action === "approve" ? "approve" : undefined;
  return guard(() => {
    if (!action) throw new Error('action is "approve", "skip" or "edit".');
    return hubsApi.hubsDecide(context.req.param("id"), {
      action,
      ...(body.text ? { text: body.text } : {}),
      ...(body.account ? { account: body.account } : {}),
    });
  })(context);
});

/**
 * Cloud backup. Entirely optional, and needs the database.
 *
 * These routes sit outside the /v1/* token middleware because they carry their
 * own auth: the operator's MYNA_API_TOKEN is for driving this instance, while
 * these belong to an end user with an account.
 */
const cloudRoutes = new Hono();

cloudRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) {
    return context.json({ ok: false, error: "This instance has no DATABASE_URL, so cloud backup is off." }, 503);
  }
  return next();
});

/** Resolve the caller, or answer 401. */
async function requireUser(context: { req: { method: string; header(name: string): string | undefined } }) {
  // The bearer header, or on a read the dashboard's session cookie.
  return cloud.whoami(tokenFrom(context.req));
}

const body = async (context: { req: { json(): Promise<unknown> } }) =>
  (await context.req.json().catch(() => ({}))) as Record<string, string>;

cloudRoutes.post("/signup", async (context) => {
  try {
    const input = await body(context);
    const { user, token } = await cloud.signup(input.email, input.password);
    return context.json({ ok: true, email: user.email, token });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

cloudRoutes.post("/login", async (context) => {
  try {
    const input = await body(context);
    const { user, token } = await cloud.login(input.email, input.password);
    return context.json({ ok: true, email: user.email, token });
  } catch (error) {
    // 401 rather than 400: it is a rejected credential, not a malformed request.
    return context.json({ ok: false, error: (error as Error).message }, 401);
  }
});

cloudRoutes.post("/logout", async (context) => {
  const header = context.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const input = await body(context);
  const ok = token ? await cloud.logout(token) : input.token ? await cloud.logout(input.token) : false;
  return context.json({ ok });
});

cloudRoutes.get("/me", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const status = await cloud.backupStatus(user.id);
  return context.json({ ok: true, email: user.email, backup: status });
});

// Credits for the hosted MCP's AI tools: free monthly, then CoinPay top-ups (credits.ts).
cloudRoutes.get("/credits", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  return context.json({
    ok: true,
    email: user.email,
    credits: await credits.balance(user.id),
    free_monthly: credits.freeMonthly(),
    usd_per_credit: credits.USD_PER_CREDIT,
    packs_usd: credits.PACKS_USD,
    buying: credits.coinpayConfigured(),
  });
});

cloudRoutes.post("/credits/topup", async (context) => {
  // The pricing page posts with the session cookie. A cookie counts only when the browser
  // itself says the request is same-origin (Sec-Fetch-Site cannot be set by a cross-site page).
  const sameSite = context.req.header("sec-fetch-site") === "same-origin";
  const user = sameSite
    ? await cloud.whoami(tokenFrom({ method: "GET", header: (name: string) => context.req.header(name) }))
    : await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const input = (await context.req.json().catch(() => ({}))) as { usd?: unknown };
  try {
    const out = await credits.startTopup(user, Number(input.usd) || 5);
    return context.json({ ok: true, checkout_url: out.checkoutUrl, usd: out.usd, credits: out.credits });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, (Number((error as { status?: number }).status) || 502) as never);
  }
});

// Hosted connections (connections.ts): the key vault and the social accounts the hosted
// MCP posts with. Reads take the bearer or the dashboard cookie; a write takes the cookie
// only when the browser says the request is same-origin, as the credit top-up does.
async function writeUser(context: { req: { method: string; header(name: string): string | undefined } }) {
  if (context.req.header("sec-fetch-site") === "same-origin") {
    return cloud.whoami(tokenFrom({ method: "GET", header: (name: string) => context.req.header(name) }));
  }
  return requireUser(context);
}
const connectionFail = (context: { json(body: unknown, status: never): Response }, error: unknown) =>
  context.json({ ok: false, error: (error as Error).message }, ((error as { status?: number }).status ?? 400) as never);

cloudRoutes.get("/connections", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  context.header("cache-control", "no-store");
  return context.json({
    ok: true,
    email: user.email,
    vault: await connections.vaultStatus(user.id),
    connections: await connections.listConnections(user.id),
    networks: connections.catalog(),
  });
});

cloudRoutes.post("/vault", async (context) => {
  const user = await writeUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    context.header("cache-control", "no-store");
    return context.json({ ok: true, ...(await connections.createVault(user.id, input.passphrase, input.ttl)) });
  } catch (error) {
    return connectionFail(context, error);
  }
});

cloudRoutes.post("/vault/unlock", async (context) => {
  const user = await writeUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    return context.json({ ok: true, vault: await connections.unlockVault(user.id, input) });
  } catch (error) {
    return connectionFail(context, error);
  }
});

cloudRoutes.post("/vault/lock", async (context) => {
  const user = await writeUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  connections.lockVault(user.id);
  return context.json({ ok: true, vault: await connections.vaultStatus(user.id) });
});

cloudRoutes.post("/connections", async (context) => {
  const user = await writeUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    return context.json({ ok: true, connection: await connections.connect(user.id, input.network, input.fields) });
  } catch (error) {
    return connectionFail(context, error);
  }
});

cloudRoutes.delete("/connections/:id", async (context) => {
  const user = await writeUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const removed = await connections.disconnect(user.id, context.req.param("id") ?? "");
  return removed ? context.json({ ok: true }) : context.json({ ok: false, error: "No such connection on your account." }, 404);
});

cloudRoutes.put("/backup", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  try {
    const input = (await context.req.json().catch(() => ({}))) as { blob?: string; meta?: Record<string, unknown> };
    if (!input.blob) throw new Error("Send the sealed bundle as `blob`.");
    const saved = await cloud.putBackup(user.id, input.blob, input.meta ?? null);
    return context.json({ ok: true, ...saved });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

cloudRoutes.get("/backup", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const backup = await cloud.getBackup(user.id);
  if (!backup) return context.json({ ok: false, error: "No backup stored yet." }, 404);
  return context.json({ ok: true, ...backup });
});

cloudRoutes.delete("/backup", async (context) => {
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  return context.json({ ok: await cloud.deleteBackup(user.id) });
});

// Forgot password: a one-time link by mail, then a new password and a fresh session.
cloudRoutes.post("/password/forgot", async (context) => {
  const input = await body(context);
  const reply = await passwordReset.forgotPassword(String(input.email ?? ""));
  return context.json(reply.body, reply.status);
});

cloudRoutes.post("/password/reset", async (context) => {
  const input = await body(context);
  try {
    const { user, token } = await passwordReset.resetPassword(String(input.token ?? ""), String(input.password ?? ""));
    context.header("set-cookie", sessionCookie(token));
    context.header("cache-control", "no-store");
    return context.json({ ok: true, email: user.email });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

// The dashboard's browser sign-in: an HttpOnly cookie, honoured on reads only.
cloudRoutes.route("/session", sessionRoutes);

app.route("/v1/cloud", cloudRoutes);

/**
 * Discovery. The site forwards its own /.well-known/oauth-* and
 * openid-configuration here unchanged (apps/web/src/proxy.ts), and the old
 * mynaposter.com/api/.well-known/oauth-authorization-server still answers.
 * The path-suffixed forms (…/oauth-protected-resource/mcp, RFC 9728 §3.1,
 * and …/oauth-authorization-server/api, the old issuer) answer the same.
 */
const discovery = (body: (path: string) => object) => (context: { req: { path: string }; header(name: string, value: string): void; json(body: unknown): Response }) => {
  for (const [key, value] of Object.entries(CORS_HEADERS)) context.header(key, value);
  context.header("cache-control", "public, max-age=3600");
  return context.json(body(context.req.path));
};
const asMetadata = () => ({
  ...authorizationServerMetadata(),
  cli_client_id: CLI_CLIENT_ID,
  access_token_lifetime: ACCESS_TOKEN_SECONDS,
  device_poll_interval: DEVICE_POLL_SECONDS,
});
app.get("/.well-known/oauth-authorization-server", discovery(() => asMetadata()));
app.get("/.well-known/oauth-authorization-server/*", discovery(() => asMetadata()));
app.get("/.well-known/openid-configuration", discovery(() => openidConfiguration()));
app.get("/.well-known/openid-configuration/*", discovery(() => openidConfiguration()));
app.get("/.well-known/oauth-protected-resource", discovery((path) => protectedResourceMetadata(undefined, mcpPathOf(path))));
app.get("/.well-known/oauth-protected-resource/*", discovery((path) => protectedResourceMetadata(undefined, mcpPathOf(path))));
// OpenAI's domain check for the ChatGPT plugin: the token the platform shows, set as
// MYNA_OPENAI_APPS_CHALLENGE. The site forwards this path here (apps/web/src/proxy.ts).
app.get("/.well-known/openai-apps-challenge", (context) => {
  const token = (process.env.MYNA_OPENAI_APPS_CHALLENGE ?? "").trim();
  if (!token) return context.text("Not found", 404);
  context.header("cache-control", "no-store");
  return context.text(token);
});
app.options("/.well-known/*", (context) => {
  for (const [key, value] of Object.entries(CORS_HEADERS)) context.header(key, value);
  return context.body(null, 204);
});

app.route("/v1/oauth", oauthRoutes);

/**
 * The reshare network. Same sign-in as cloud backup, same database, and the
 * same rule: the server never holds a social token. It matches profiles to
 * requests and keeps score; every reshare is done by a sharer's own myna.
 */
const reshareRoutes = new Hono<{ Variables: { user: cloud.CloudUser } }>();

reshareRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) {
    return context.json({ ok: false, error: "This instance has no DATABASE_URL, so the reshare network is off." }, 503);
  }
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  context.set("user", user);
  return next();
});

const userOf = (context: { get(key: "user"): cloud.CloudUser }): cloud.CloudUser => context.get("user");

/** Run one call and shape the answer, with a thrown Error as a clean 400. */
const answer =
  <T>(fn: () => Promise<T>) =>
  async (context: { json: (body: unknown, status?: never) => Response }) => {
    try {
      return context.json({ ok: true, ...(await fn()) } as never);
    } catch (error) {
      return context.json({ ok: false, error: (error as Error).message } as never, 400 as never);
    }
  };

reshareRoutes.put("/profile", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { markdown?: string };
  return answer(async () => ({ profile: await reshare.putProfile(userOf(context).id, input.markdown ?? "") }))(context);
});

reshareRoutes.get("/profile", (context) => answer(async () => ({ profile: await reshare.getProfile(userOf(context).id) }))(context));

reshareRoutes.get("/profile.md", async (context) => {
  const markdown = await reshare.getProfileMarkdown(userOf(context).id);
  if (markdown === null) return context.json({ ok: false, error: "No profile published." }, 404);
  return context.body(markdown, 200, { "content-type": "text/markdown; charset=utf-8" });
});

reshareRoutes.delete("/profile", (context) => answer(async () => ({ left: await reshare.leave(userOf(context).id) }))(context));

reshareRoutes.post("/requests", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as reshare.RequestInput;
  return answer(() => reshare.createRequest(userOf(context).id, input))(context);
});

reshareRoutes.get("/requests", (context) => answer(async () => ({ requests: await reshare.listRequests(userOf(context).id) }))(context));

reshareRoutes.delete("/requests/:id", (context) =>
  answer(async () => ({ closed: await reshare.closeRequest(userOf(context).id, context.req.param("id")) }))(context),
);

reshareRoutes.get("/matches", (context) =>
  answer(async () => ({ matches: await reshare.matchesFor(userOf(context).id, Number(context.req.query("limit") ?? 10)) }))(context),
);

reshareRoutes.post("/claims", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { requestId?: string; network?: string };
  return answer(async () => ({ claim: await reshare.claim(userOf(context).id, input.requestId ?? "", input.network ?? "") }))(context);
});

reshareRoutes.patch("/claims/:id", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
  return answer(async () => {
    if (!(await reshare.report(userOf(context).id, context.req.param("id"), input))) throw new Error("No claim of yours awaiting a report with that id.");
    return { reported: true };
  })(context);
});

reshareRoutes.patch("/claims/:id/paid", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { ref?: string };
  return answer(async () => {
    if (!(await reshare.markPaid(userOf(context).id, context.req.param("id"), input.ref ?? ""))) {
      throw new Error("No unpaid, done claim on a request of yours with that id.");
    }
    return { paid: true };
  })(context);
});

reshareRoutes.get("/ledger", (context) => answer(() => reshare.ledger(userOf(context).id))(context));

app.route("/v1/reshare", reshareRoutes);

/**
 * The atproto directory: PDSes, relays, feed generators and labelers, listed
 * by anyone with a myna cloud account, probed before they are shown, at
 * mynaposter.com/listing/atproto. Reading is public.
 */
const atprotoRoutes = new Hono<{ Variables: { user: cloud.CloudUser | null } }>();

atprotoRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so the atproto directory is off." }, 503);
  context.set("user", context.req.method === "GET" ? null : await requireUser(context));
  return next();
});

atprotoRoutes.get("/", async (context) => {
  try {
    const servers = await atproto.listServers({
      kind: context.req.query("kind") || undefined,
      online: context.req.query("online") === "1",
      q: context.req.query("q") || undefined,
    });
    return context.json({ ok: true, servers, total: servers.length });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 500);
  }
});

atprotoRoutes.post("/", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Sign in with myna cloud login to list a server." }, 401);
  try {
    const input = (await context.req.json().catch(() => ({}))) as { url?: string; description?: string; tags?: unknown };
    return context.json({ ok: true, server: await atproto.addServer(user.id, input) }, 201);
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

atprotoRoutes.post("/:id/refresh", async (context) => {
  if (!context.get("user")) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const server = await atproto.refreshServer(context.req.param("id"));
  return server ? context.json({ ok: true, server }) : context.json({ ok: false, error: "No such server." }, 404);
});

atprotoRoutes.delete("/:id", async (context) => {
  const user = context.get("user");
  const header = context.req.header("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  const operator = Boolean(process.env.MYNA_API_TOKEN) && supplied !== "" && sameToken(supplied, process.env.MYNA_API_TOKEN as string);
  if (!user && !operator) return context.json({ ok: false, error: "Unauthorized" }, 401);
  try {
    const removed = await atproto.removeServer(context.req.param("id"), user?.id ?? null, operator);
    return removed ? context.json({ ok: true }) : context.json({ ok: false, error: "No such server." }, 404);
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 403);
  }
});

app.route("/v1/atproto", atprotoRoutes);

// Every listed atproto server is probed again every half hour, so "online"
// means recently. Only where there is a database to hold the list.
if (hasDatabase()) {
  setInterval(() => {
    void atproto.refreshAll().then((r) => console.log(`atproto refresh: ${r.online}/${r.probed} online`)).catch((error: Error) => console.error(`atproto refresh failed: ${error.message}`));
  }, 30 * 60_000).unref();
}

/**
 * Hand-offs: the steps only a person can do, as cards at
 * mynaposter.com/handoff/<id>. Made by a signed-in myna cloud user; read and
 * marked done by anyone holding the link, which is 128 random bits and the
 * whole secret. Listing and deleting are the owner's.
 */
const handoffRoutes = new Hono<{ Variables: { user: cloud.CloudUser | null } }>();

handoffRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so hand-offs are off." }, 503);
  const path = new URL(context.req.url).pathname.replace(/\/+$/, "");
  const readOne = context.req.method === "GET" && path !== "/v1/handoff";
  const markDone = context.req.method === "POST" && path.endsWith("/done");
  context.set("user", readOne || markDone ? null : await requireUser(context));
  return next();
});

handoffRoutes.get("/", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const handoffs = await handoff.listHandoffs(user.id, { all: context.req.query("all") === "1" });
  return context.json({ ok: true, handoffs, total: handoffs.length });
});

handoffRoutes.get("/:id", async (context) => {
  const card = await handoff.getHandoff(context.req.param("id"));
  return card ? context.json({ ok: true, handoff: card }) : context.json({ ok: false, error: "No such hand-off." }, 404);
});

handoffRoutes.post("/", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Sign in with myna cloud login to publish a hand-off." }, 401);
  try {
    const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const card = await handoff.createHandoff(user.id, input);
    await webhooks.emit(user.id, "handoff.created", card, `handoff:${card.id}`);
    return context.json({ ok: true, handoff: card }, 201);
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

handoffRoutes.post("/:id/done", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { done?: unknown };
  const id = context.req.param("id");
  const before = await handoff.getHandoff(id);
  const card = await handoff.finishHandoff(id, input.done !== false);
  // Only the moment it becomes done; marking a done card again says nothing new.
  if (card?.doneAt && before && !before.doneAt) await webhooks.emit(await webhooks.handoffOwner(id), "handoff.completed", card, `handoff:${id}`);
  return card ? context.json({ ok: true, handoff: card }) : context.json({ ok: false, error: "No such hand-off." }, 404);
});

handoffRoutes.delete("/:id", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  try {
    const removed = await handoff.removeHandoff(context.req.param("id"), user.id);
    return removed ? context.json({ ok: true }) : context.json({ ok: false, error: "No such hand-off." }, 404);
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 403);
  }
});

app.route("/v1/handoff", handoffRoutes);

/**
 * Newsletter one-click unsubscribe. The link in every issue is
 * /v1/newsletter/u/<inbox>/<token> (mynaposter.com/api/v1/... on the site):
 * a click (GET) or a mail client's one-click (POST) unsubscribes, and the
 * page offers Re-subscribe. The sender's myna, signed in, opens its inbox
 * and pulls the tokens back; the addresses never come here.
 */
const newsletterRoutes = new Hono<{ Variables: { user: cloud.CloudUser | null } }>();

const htmlReply = (html: string, status = 200) =>
  new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": newsletter.PAGE_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });

newsletterRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so newsletter unsubscribes are off." }, 503);
  const path = new URL(context.req.url).pathname;
  context.set("user", path.startsWith("/v1/newsletter/u/") ? null : await requireUser(context));
  return next();
});

/** A reader left or came back: tell the list owner's webhooks (the token, never an address; the server has none). */
const subscriptionChanged = async (change: { inbox: string; token: string; state: newsletter.SubscriptionState; at: string }): Promise<void> =>
  webhooks.emit(await webhooks.inboxOwner(change.inbox), change.state === "unsubscribed" ? "newsletter.unsubscribed" : "newsletter.resubscribed", change, `unsubscribe:${change.token}`);

// Actions are relative, so the pages work under mynaposter.com/api and on
// the API's own host alike.
const resubscribeAction = (token: string): string => `${token}/resubscribe`;
const unsubscribeAction = (token: string): string => `../${token}`;

// The footer link: one click and it is done, with Re-subscribe on the page.
// A HEAD (a link checker) records nothing.
newsletterRoutes.get("/u/:inbox/:token", async (context) => {
  const { inbox, token } = context.req.param();
  const recorded = context.req.method === "HEAD"
    ? newsletter.PART_SHAPE.test(token) && (await newsletter.inboxExists(inbox))
    : await newsletter.recordUnsubscribe(inbox, token, subscriptionChanged);
  return recorded ? htmlReply(newsletter.unsubscribedPage(resubscribeAction(token))) : htmlReply(newsletter.unknownPage(), 404);
});

// RFC 8058 one-click: the mail client POSTs `List-Unsubscribe=One-Click` and
// reads only the status. The resubscribed page's Unsubscribe button posts
// here too, and wants a page back.
newsletterRoutes.post("/u/:inbox/:token", async (context) => {
  const { inbox, token } = context.req.param();
  const recorded = await newsletter.recordUnsubscribe(inbox, token, subscriptionChanged);
  const wantsHtml = (context.req.header("accept") ?? "").includes("text/html");
  if (wantsHtml) return recorded ? htmlReply(newsletter.unsubscribedPage(resubscribeAction(token))) : htmlReply(newsletter.unknownPage(), 404);
  return recorded ? context.json({ ok: true }) : context.json({ ok: false, error: "Unknown link." }, 404);
});

newsletterRoutes.post("/u/:inbox/:token/resubscribe", async (context) => {
  const { inbox, token } = context.req.param();
  const recorded = await newsletter.recordResubscribe(inbox, token, subscriptionChanged);
  return recorded ? htmlReply(newsletter.resubscribedPage(unsubscribeAction(token))) : htmlReply(newsletter.unknownPage(), 404);
});

newsletterRoutes.post("/inbox", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Sign in with myna cloud login to host unsubscribe links." }, 401);
  return context.json({ ok: true, inbox: await newsletter.ensureInbox(user.id) });
});

newsletterRoutes.get("/unsubscribes", async (context) => {
  const user = context.get("user");
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  return context.json({ ok: true, unsubscribes: await newsletter.listUnsubscribes(user.id, context.req.query("since")) });
});

app.route("/v1/newsletter", newsletterRoutes);

/**
 * Hosted sending: the `myna-cloud` mail provider posts here and the message
 * goes out through Profullstack's Resend account (RESEND_API_KEY), gated by
 * the signed-in account, a per-account daily cap and the verified-from rule.
 * See mail.ts.
 */
const mailRoutes = new Hono();

mailRoutes.post("/send", async (context) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so hosted sending is off.", retryable: false }, 503);
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Sign in with myna cloud login to send through myna cloud.", retryable: false }, 401);
  const input = await context.req.json().catch(() => null);
  const reply = await hostedMail.hostedSend(user, input, { ledger: hostedMail.pgLedger, idempotencyKey: context.req.header("idempotency-key") });
  return context.json(reply.body, reply.status);
});

app.route("/v1/mail", mailRoutes);

/**
 * Settings sync: a user's settings.json, OpenProfile and skills as one
 * snapshot under a revision, so every machine signed in to the same account
 * sees the same myna. The handlers and the conflict rule live in
 * @profullstack/synconfig; this only wires them to a Postgres store and the
 * cloud user. /v1/syncfg is the same thing under the short name.
 */
const synconfigRoutes = new Hono<{ Variables: { user: cloud.CloudUser } }>();

synconfigRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so settings sync is off." }, 503);
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  context.set("user", user);
  return next();
});

synconfigRoutes.get("/", async (context) => {
  const reply = await synconfigGet(synconfigStore, context.get("user").id);
  return context.json(reply.body, reply.status as 200);
});

synconfigRoutes.put("/", async (context) => {
  const body = await context.req.json().catch(() => ({}));
  const reply = await synconfigPut(synconfigStore, context.get("user").id, body);
  return context.json(reply.body, reply.status as 200);
});

synconfigRoutes.get("/revisions", async (context) => {
  const reply = await synconfigRevisions(synconfigStore, context.get("user").id);
  return context.json(reply.body, reply.status as 200);
});

app.route("/v1/synconfig", synconfigRoutes);
app.route("/v1/syncfg", synconfigRoutes);

/**
 * OpenConnection (https://logicsrc.com/openconnection): the door an app that
 * cannot register walks through. A signed-in person makes a setup token at
 * /v1/openconnection/setup (or mynaposter.com/connect), pastes it into the
 * app, and the app claims it once at /openconnection/claim/<secret> for a
 * bearer of its own. From then on the app acts under /openconnection/v1
 * with that bearer, scoped to what the person chose, revocable from the
 * person's list. CORS is open on these routes because the bearer is the
 * credential and no cookie is involved: a browser extension is the first
 * app, and it has no origin a server could allowlist.
 */
app.get("/.well-known/openconnection.json", (context) =>
  context.json(oc.descriptor(handoff.siteUrl()), 200, {
    "cache-control": "public, max-age=300",
    "access-control-allow-origin": "*",
  }),
);

const ocPersonRoutes = new Hono<{ Variables: { user: cloud.CloudUser } }>();

ocPersonRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so OpenConnection is off." }, 503);
  const user = await requireUser(context);
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  context.set("user", user);
  return next();
});

ocPersonRoutes.get("/", (context) => context.json({ ok: true, descriptor: oc.descriptor(handoff.siteUrl()) }));

ocPersonRoutes.post("/setup", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as oc.SetupOptions;
  try {
    return context.json({ ok: true, ...(await oc.issueSetup(context.get("user").id, input)) }, 201);
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

ocPersonRoutes.get("/apps", async (context) => {
  const apps = await oc.listApps(context.get("user").id, { all: context.req.query("all") === "1" });
  return context.json({ ok: true, apps, total: apps.length });
});

ocPersonRoutes.delete("/apps/:id", async (context) => {
  const removed = await oc.revokeApp(context.get("user").id, context.req.param("id"));
  return removed ? context.json({ ok: true }) : context.json({ ok: false, error: "No such connection." }, 404);
});

app.route("/v1/openconnection", ocPersonRoutes);

/**
 * The outbox, from the person's own myna (outbox.ts): GET pulls what apps
 * queued with post:queue and marks it claimed; POST /:id/ack says what the
 * local pacer did with it. The cloud bearer only, never the dashboard cookie:
 * a pull changes state, and a cross-site GET must not be able to claim.
 */
const outboxRoutes = new Hono<{ Variables: { user: cloud.CloudUser } }>();

outboxRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so the outbox is off." }, 503);
  const header = context.req.header("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const user = bearer ? await cloud.whoami(bearer) : null;
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  context.set("user", user);
  return next();
});

outboxRoutes.get("/", async (context) => {
  const items = await outbox.pull(context.get("user").id, Number(context.req.query("limit")) || 20);
  return context.json({ ok: true, items, claim_minutes: outbox.CLAIM_MINUTES });
});

outboxRoutes.post("/:id/ack", async (context) => {
  const input = await context.req.json().catch(() => ({}));
  try {
    return context.json({ ok: true, ...(await outbox.ack(context.get("user").id, context.req.param("id"), input)) });
  } catch (error) {
    if (error instanceof outbox.AckError) return context.json({ ok: false, error: error.message }, error.status);
    throw error;
  }
});

app.route("/v1/outbox", outboxRoutes);

// Porkbun webhooks: optional route segment, optional signing secret. See porkbun-callback.ts.
const porkbunHook = async (context: { req: { param: (k: string) => string | undefined; text: () => Promise<string>; header: (k: string) => string | undefined }; json: (b: unknown, s?: never) => Response }) => {
  const result = await porkbunCallback.receive({
    route: context.req.param("route"),
    rawBody: await context.req.text(),
    headers: {
      "x-porkbun-signature": context.req.header("x-porkbun-signature"),
      "x-porkbun-webhook-timestamp": context.req.header("x-porkbun-webhook-timestamp"),
    },
  });
  return context.json(result.body, result.status as never);
};
app.post("/v1/callbacks/coinpay", async (context) => {
  const raw = await context.req.text();
  try {
    const out = await credits.handleCoinPayWebhook(raw, context.req.header(credits.COINPAY_WEBHOOK_SIGNATURE_HEADER) ?? null);
    if (out.status !== 200) console.warn(`[coinpay] webhook ${out.status}: ${out.result}`);
    return context.json({ ok: out.status === 200, result: out.result }, out.status as never);
  } catch (error) {
    console.warn(`[coinpay] webhook failed: ${(error as Error).message}`);
    return context.json({ ok: false, error: "temporary failure" }, 500);
  }
});
app.post("/v1/callbacks/porkbun", porkbunHook as never);
app.post("/v1/callbacks/porkbun/:route", porkbunHook as never);
// Reading what arrived is the operator's, through the /v1 token check above.
app.get("/v1/callbacks/porkbun/events", async (context) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "no database configured" }, 503);
  const events = await porkbunCallback.listEvents(Number(context.req.query("limit") ?? 50), context.req.query("route") || undefined);
  return context.json({ ok: true, events });
});

type OcEnv = { Variables: { connection: oc.Connection } };
const ocRoutes = new Hono<OcEnv>();

ocRoutes.use(
  "*",
  cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type"], allowMethods: ["GET", "POST", "DELETE", "OPTIONS"], maxAge: 600 }),
);

ocRoutes.use("*", async (context, next) => {
  if (!hasDatabase()) return context.json({ error: "unavailable", message: "This instance has no DATABASE_URL, so OpenConnection is off." }, 503);
  return next();
});

ocRoutes.post("/claim/:secret", async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { app?: unknown };
  try {
    return context.json(await oc.claim(context.req.param("secret"), input.app));
  } catch (error) {
    if (error instanceof oc.ClaimError) return context.json({ error: error.code, message: error.message }, error.status);
    return context.json({ error: "claim", message: (error as Error).message }, 400);
  }
});

const ocAuth: MiddlewareHandler<OcEnv> = async (context, next) => {
  const header = context.req.header("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  try {
    context.set("connection", await oc.authenticate(bearer));
  } catch (error) {
    if (error instanceof oc.AuthError) return context.json({ error: error.code, message: error.message }, 401);
    throw error;
  }
  return next();
};
ocRoutes.use("/v1", ocAuth);
ocRoutes.use("/v1/*", ocAuth);

const scoped =
  (scope: string): MiddlewareHandler<OcEnv> =>
  async (context, next) => {
    if (!oc.hasScope(context.get("connection").scopes, scope)) {
      return context.json({ error: "scope", scope, message: `This connection lacks ${scope}. Ask the person for a setup token that carries it.` }, 403);
    }
    return next();
  };

// The bridge pays for every model call, so writes are metered per connection.
const ocWriteLimiter = new oc.RateLimiter(Number(process.env.OC_WRITES_PER_HOUR ?? 60), 60 * 60 * 1000);
const ocReadLimiter = new oc.RateLimiter(Number(process.env.OC_READS_PER_HOUR ?? 600), 60 * 60 * 1000);

const limited =
  (limiter: oc.RateLimiter): MiddlewareHandler<OcEnv> =>
  async (context, next) => {
    const taken = limiter.take(context.get("connection").id);
    if (!taken.ok) {
      return context.json({ error: "rate_limited", message: `Too many requests; try again in ${taken.retryAfter}s.` }, 429, { "retry-after": String(taken.retryAfter) });
    }
    return next();
  };

const writerGate: MiddlewareHandler<OcEnv> = async (context, next) => {
  const state = writerAvailable();
  if (!state.ok) return context.json({ error: "writer", message: state.reason ?? "The writer is off on this bridge." }, 503);
  return next();
};

const briefOf = (input: unknown): ProjectBrief | null => {
  const project = (input && typeof input === "object" ? input : null) as Record<string, unknown> | null;
  if (!project || typeof project.name !== "string" || !project.name.trim()) return null;
  return {
    name: project.name.trim().slice(0, 200),
    description: typeof project.description === "string" ? project.description.slice(0, 2000) : "",
    audience: typeof project.audience === "string" ? project.audience.slice(0, 500) : undefined,
    features: Array.isArray(project.features) ? project.features.map(String).slice(0, 10) : undefined,
    tone: typeof project.tone === "string" ? project.tone.slice(0, 40) : undefined,
    url: typeof project.url === "string" && /^https?:\/\//.test(project.url) ? project.url.slice(0, 500) : undefined,
  };
};

ocRoutes.get("/v1/info", limited(ocReadLimiter), async (context) => {
  const connection = context.get("connection");
  return context.json({
    versions: [...oc.VERSIONS],
    profiles: [...oc.PROFILES],
    scopes: connection.scopes,
    principal: { name: await oc.principalName(connection.userId) },
    app: connection.app,
    issued: connection.issuedAt,
    expires: connection.expiresAt,
  });
});

ocRoutes.get("/v1/accounts", limited(ocReadLimiter), scoped("accounts:read"), async (context) =>
  context.json(await oc.accountsFor(context.get("connection").userId)),
);

const ocLeave: MiddlewareHandler<OcEnv> = async (context) => {
  await oc.revokeToken(context.get("connection").id);
  return context.json({ ok: true, revoked: true });
};
ocRoutes.delete("/v1", ocLeave);
ocRoutes.delete("/v1/", ocLeave);

ocRoutes.post("/v1/analyze", limited(ocWriteLimiter), scoped("analyze:create"), writerGate, async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as { url?: unknown };
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (!url || !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(url)) return context.json({ error: "url", message: "analyze needs a URL." }, 400);
  try {
    const [files, page] = await Promise.all([readSiteFiles(url), fetchPage(url)]);
    const copy = await projectCopy({ page, openprofile: files.openprofile, llms: files.llms });
    return context.json({ ...copy, url: page.url, image: page.image || null, read_from: [...files.readFrom, "html"] });
  } catch (error) {
    return context.json({ error: "analyze", message: (error as Error).message }, 502);
  }
});

ocRoutes.post("/v1/write", limited(ocWriteLimiter), scoped("write:create"), writerGate, async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
  const project = briefOf(input.project);
  if (!project) return context.json({ error: "project", message: "write needs a project with a name." }, 400);
  const raw = input.context && typeof input.context === "object" ? (input.context as Record<string, unknown>) : null;
  try {
    const result = await variations({
      kind: input.kind === "comment" ? "comment" : "post",
      network: typeof input.network === "string" ? input.network : null,
      count: Number(input.count) || 5,
      project,
      context: raw
        ? {
            title: typeof raw.title === "string" ? raw.title : undefined,
            content: typeof raw.content === "string" ? raw.content : undefined,
            url: typeof raw.url === "string" ? raw.url : undefined,
          }
        : null,
      includeLink: Boolean(input.include_link ?? input.includeLink),
      title: Boolean(input.title),
    });
    return context.json({ title: result.title, variations: result.variations, network: result.network });
  } catch (error) {
    return context.json({ error: "write", message: (error as Error).message }, 502);
  }
});

ocRoutes.post("/v1/suggest", limited(ocWriteLimiter), scoped("suggest:create"), writerGate, async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
  const project = briefOf(input.project);
  if (!project) return context.json({ error: "project", message: "suggest needs a project with a name." }, 400);
  try {
    const places = await suggestPlaces(project);
    const forums = await oc.forumsFor(places.keywords.length ? places.keywords : [project.name]);
    const submit = `https://nichedb.dev/submit${project.url ? `?url=${encodeURIComponent(project.url)}` : ""}`;
    return context.json({ ...places, forums, directories: [{ name: "nichedb.dev", url: submit }] });
  } catch (error) {
    return context.json({ error: "suggest", message: (error as Error).message }, 502);
  }
});

ocRoutes.get("/v1/activity", limited(ocReadLimiter), scoped("activity:write"), async (context) =>
  context.json({ activity: await oc.listActivity(context.get("connection").userId, Number(context.req.query("limit")) || 100) }),
);

ocRoutes.post("/v1/activity", limited(ocReadLimiter), scoped("activity:write"), async (context) => {
  const input = (await context.req.json().catch(() => ({}))) as oc.ActivityInput;
  try {
    return context.json(await oc.recordActivity(context.get("connection"), input), 201);
  } catch (error) {
    return context.json({ error: "activity", message: (error as Error).message }, 400);
  }
});

// post:queue: the app hands myna a post; the person's own myna posts it later
// from their computer with their own accounts (outbox.ts). 202 for a new one,
// 200 with the same id when the idempotency key was seen before.
ocRoutes.post("/v1/posts", scoped("post:queue"), async (context) => {
  const connection = context.get("connection");
  const body = await context.req.json().catch(() => null);
  let input: outbox.OutboxInput;
  try {
    input = outbox.parsePostInput(body);
  } catch (error) {
    if (error instanceof outbox.OutboxInputError) return context.json({ error: "invalid", field: error.field, message: error.message }, 400);
    throw error;
  }
  try {
    const queued = await outbox.queuePost(connection, input);
    return context.json({ id: queued.id, status: queued.status }, queued.created ? 202 : 200);
  } catch (error) {
    if (error instanceof outbox.OutboxRateLimited) {
      return context.json({ error: "rate_limited", message: error.message }, 429, { "retry-after": String(error.retryAfter) });
    }
    throw error;
  }
});

ocRoutes.get("/v1/posts/:id", limited(ocReadLimiter), scoped("post:queue"), async (context) => {
  const post = await outbox.getPost(context.get("connection"), context.req.param("id"));
  return post ? context.json(post) : context.json({ error: "not_found", message: "No such post on this connection." }, 404);
});

app.route("/openconnection", ocRoutes);

/**
 * Customer webhooks (webhooks.ts): the account's endpoints, keys, event
 * filters, test pings and delivery log, at mynaposter.com/api/v1/webhooks.
 * Signed in with the myna cloud token; the dashboard's cookie from the site.
 */
const webhooksApi = webhooks.webhooksHandler();
const webhooksRoute = async (context: { req: { raw: Request }; notFound(): Response | Promise<Response> }) =>
  (await webhooksApi(context.req.raw)) ?? context.notFound();
app.all("/v1/webhooks", webhooksRoute as never);
app.all("/v1/webhooks/*", webhooksRoute as never);

/**
 * What the account's own myna reports: a post went out or failed, an issue
 * finished sending. Delivered to that account's endpoints and nobody else's.
 */
app.post("/v1/events", async (context) => {
  if (!hasDatabase()) return context.json({ ok: false, error: "This instance has no DATABASE_URL, so webhooks are off." }, 503);
  const header = context.req.header("authorization") ?? "";
  const user = await cloud.whoami(header.startsWith("Bearer ") ? header.slice(7) : "");
  if (!user) return context.json({ ok: false, error: "Unauthorized" }, 401);
  const raw = await context.req.text();
  if (raw.length > webhooks.MAX_RELAY_BYTES) return context.json({ ok: false, error: "Too large." }, 413);
  try {
    return context.json({ ok: true, ...(await webhooks.relay(user.id, JSON.parse(raw || "{}"))) });
  } catch (error) {
    return context.json({ ok: false, error: (error as Error).message }, 400);
  }
});

// Myna Studio: the multi-user social scheduler (studio/routes.ts), with its own auth.
app.route("/v1/studio", studioRoutes);

app.notFound((context) => context.json({ ok: false, error: "Not found" }, 404));

const port = Number(process.env.PORT ?? 8787);

await migrate().catch((error: Error) => {
  console.error(`Migration failed: ${error.message}`);
  process.exit(1);
});

// The hosted scheduler. Off unless asked for, so a read-only deployment does
// not start posting on its own.
if (process.env.MYNA_SCHEDULER === "1") {
  startScheduler(Number(process.env.MYNA_SCHEDULER_INTERVAL ?? 30) * 1000, (runs) => {
    for (const run of runs) console.log(`scheduler ${run.post.id}: ${run.results.filter((r) => r.ok).length}/${run.results.length}`);
  });
  console.log("Scheduler on.");
}

// Myna Studio's sender: due posts out through myna's adapters, every 30 s.
// On wherever the studio is configured (database + MYNA_STUDIO_KEY); MYNA_STUDIO_SENDER=0 turns it off.
{
  const key = studioKey();
  if (hasDatabase() && key && process.env.MYNA_STUDIO_SENDER !== "0") {
    startSender(key, Number(process.env.MYNA_STUDIO_SENDER_INTERVAL ?? 30) * 1000);
    console.log("Studio sender on.");
  }
}

// Drain due webhook deliveries every few seconds, once per process.
webhooks.hooks()?.start();

for (const problem of emailQueueStartupProblems()) console.error(`email-queue: ${problem}`);
console.log(`myna api ${VERSION} on :${port} (${hasDatabase() ? "postgres" : "local mode"}, config ${configDir()})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void closeDatabase().finally(() => process.exit(0));
  });
}

// `::` so the project's private network (IPv6) reaches it from the site, and
// IPv4 still does on a box that only has that.
export default { port, hostname: "::", fetch: app.fetch };
