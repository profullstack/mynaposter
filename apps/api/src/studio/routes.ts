/**
 * Myna Studio over HTTP: /v1/studio/* on the API, reached from a browser as
 * <site>/studio/api/* (the site proxies it; see apps/web/src/proxy.ts).
 *
 * Sign-in is "Sign in with c0mpute" (OAuth 2.1 + PKCE against c0mpute.com,
 * which signs people in with CoinPay). The session is an HttpOnly cookie
 * scoped to /studio. Every write needs the `x-studio: 1` header as well as the
 * cookie: a cross-site form cannot set a custom header, and the API sends no
 * CORS headers here, so the cookie alone can never make a change.
 *
 * The studio runs on more than one hostname (mynaposter.com/studio and
 * crawlproof.com/studio, which proxies to it), so redirects are built from the
 * origin the request came through, checked against MYNA_STUDIO_ORIGINS.
 */
import { Hono, type Context } from "hono";
import { hasDatabase } from "../db/index.ts";
import * as c0 from "./c0mpute.ts";
import { pkce, randomId, seal, sign, studioKey, unseal, verify } from "./crypto.ts";
import { publicUrlProblem, studioNetwork, studioNetworks } from "./networks.ts";
import { can, isPlanId, nextUntil, PLAN_IDS, PLANS, planChargeKey } from "./plans.ts";
import * as store from "./store.ts";
import { refreshStats } from "./sender.ts";
import { readCookie } from "../session.ts";

export const COOKIE = "myna_studio";
const STATE_COOKIE = "myna_studio_oauth";
const PATH = "/studio";
const SCOPE_FULL = "inference billing";
const SCOPE_BASIC = "inference";

export const DEFAULT_ORIGINS = ["https://mynaposter.com", "https://crawlproof.com"];

export function allowedOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const extra = (env.MYNA_STUDIO_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return extra.length ? extra : DEFAULT_ORIGINS;
}

/** The public origin this request came through, from the proxies' headers, or the first allowed one. */
export function requestOrigin(headers: { get(name: string): string | null | undefined }, origins = allowedOrigins()): string {
  const explicit = (headers.get("x-studio-origin") ?? "").trim().replace(/\/+$/, "");
  if (explicit && origins.includes(explicit)) return explicit;
  const host = (headers.get("x-forwarded-host") ?? "").split(",")[0]!.trim();
  const proto = (headers.get("x-forwarded-proto") ?? "https").split(",")[0]!.trim();
  const forwarded = host ? `${proto}://${host}` : "";
  if (forwarded && origins.includes(forwarded)) return forwarded;
  return origins[0]!;
}

export function sessionCookie(token: string, maxAge = 30 * 86_400): string {
  return `${COOKIE}=${token}; Path=${PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

const cfg = () => c0.c0mputeConfig();

type Vars = { Variables: { user: store.StudioUser; key: Buffer } };

function fail(c: Context, error: unknown) {
  if (error instanceof store.StudioError) return c.json({ ok: false, error: error.message }, error.status as never);
  if (error instanceof c0.C0mputeAuthError) return c.json({ ok: false, error: error.message, signIn: true }, 401);
  console.error(`studio: ${(error as Error).message}`);
  return c.json({ ok: false, error: (error as Error).message || "Something went wrong." }, 500);
}

export const studioRoutes = new Hono<Vars>();

// Everything needs the database and the sealing key.
studioRoutes.use("*", async (c, next) => {
  const key = studioKey();
  if (!hasDatabase() || !key) return c.json({ ok: false, error: "Myna Studio is not configured on this server." }, 503);
  c.set("key", key);
  c.header("cache-control", "no-store");
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-studio") !== "1") {
    return c.json({ ok: false, error: "Missing the x-studio header." }, 403);
  }
  return next();
});

// ── sign-in with c0mpute ────────────────────────────────────────────────────

studioRoutes.get("/auth/start", (c) => {
  const origin = requestOrigin(c.req.raw.headers);
  const redirectUri = `${origin}${PATH}/api/auth/callback`;
  const { verifier, challenge } = pkce();
  const state = randomId(16);
  const scope = c.req.query("basic") === "1" ? SCOPE_BASIC : SCOPE_FULL;
  const invite = /^msi_[A-Za-z0-9_-]{10,40}$/.test(c.req.query("invite") ?? "") ? c.req.query("invite") : undefined;
  const signed = sign({ state, verifier, redirectUri, scope, invite, exp: Date.now() + 15 * 60_000 }, c.get("key"));
  c.header("set-cookie", `${STATE_COOKIE}=${signed}; Path=${PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=900`);
  return c.redirect(c0.authorizeUrl(cfg(), { redirectUri, challenge, state, scope }), 302);
});

studioRoutes.get("/auth/callback", async (c) => {
  const origin = requestOrigin(c.req.raw.headers);
  const home = `${origin}${PATH}/`;
  const saved = verify<{ state: string; verifier: string; redirectUri: string; scope: string; invite?: string; exp: number }>(
    readCookie(c.req.header("cookie"), STATE_COOKIE),
    c.get("key"),
  );
  if (!saved || saved.exp < Date.now() || saved.state !== c.req.query("state")) return c.redirect(`${home}#error=signin_expired`, 302);
  const error = c.req.query("error");
  // c0mpute only lets approved apps ask for "billing"; until this one is, sign in without it.
  if (error === "invalid_scope" && saved.scope === SCOPE_FULL) return c.redirect(`${origin}${PATH}/api/auth/start?basic=1`, 302);
  if (error) return c.redirect(`${home}#error=${encodeURIComponent(error)}`, 302);
  try {
    const { token, scope } = await c0.exchangeCode(cfg(), { code: c.req.query("code") ?? "", redirectUri: saved.redirectUri, verifier: saved.verifier });
    const who = await c0.me(cfg(), token);
    const user = await store.upsertUser({ c0mputeId: who.id, name: who.name, tokenSealed: seal(token, c.get("key")), scope });
    let after = home;
    if (saved.invite) {
      try {
        const ws = await store.acceptInvite(user.id, saved.invite);
        after = `${home}#w=${ws}`;
      } catch (e) {
        after = `${home}#error=${encodeURIComponent((e as Error).message)}`;
      }
    }
    const session = await store.createSession(user.id);
    c.header("set-cookie", sessionCookie(session));
    c.header("set-cookie", `${STATE_COOKIE}=; Path=${PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, { append: true });
    return c.redirect(after, 302);
  } catch (e) {
    console.error(`studio sign-in: ${(e as Error).message}`);
    return c.redirect(`${home}#error=signin_failed`, 302);
  }
});

studioRoutes.post("/auth/signout", async (c) => {
  const token = readCookie(c.req.header("cookie"), COOKIE);
  if (token) await store.endSession(token);
  c.header("set-cookie", sessionCookie("", 0));
  return c.json({ ok: true });
});

// Public: the catalog, the plans.
studioRoutes.get("/plans", (c) =>
  c.json({
    ok: true,
    plans: PLAN_IDS.map((id) => {
      const p = PLANS[id];
      return { ...p, members: Number.isFinite(p.members) ? p.members : null, postsPerMonth: Number.isFinite(p.postsPerMonth) ? p.postsPerMonth : null };
    }),
  }),
);
studioRoutes.get("/networks", (c) => c.json({ ok: true, networks: studioNetworks() }));

// Everything below is signed in.
const authed = new Hono<Vars>();
authed.use("*", async (c, next) => {
  const user = await store.sessionUser(readCookie(c.req.header("cookie"), COOKIE));
  if (!user) return c.json({ ok: false, error: "Sign in first.", signIn: true }, 401);
  c.set("user", user);
  return next();
});

const tokenOf = (c: Context<Vars>) => unseal(c.get("user").token_sealed, c.get("key"));

authed.get("/me", async (c) => {
  const user = c.get("user");
  let c0mpute: { balanceUsd: number | null; coinpay: boolean } | null = null;
  try {
    const who = await c0.me(cfg(), tokenOf(c));
    c0mpute = { balanceUsd: who.balanceUsd, coinpay: who.coinpay };
  } catch (e) {
    if (e instanceof c0.C0mputeAuthError) return fail(c, e);
  }
  return c.json({
    ok: true,
    user: { id: user.id, name: user.name },
    billing: user.scope.split(" ").includes("billing"),
    c0mpute,
    c0mputeUrl: cfg().base,
    workspaces: await store.workspacesFor(user.id),
  });
});

authed.post("/workspaces", async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const ws = await store.createWorkspace(c.get("user").id, String(body.name ?? "New workspace"));
    return c.json({ ok: true, id: ws.id });
  } catch (e) {
    return fail(c, e);
  }
});

authed.post("/invites/accept", async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { code?: string };
    return c.json({ ok: true, workspace: await store.acceptInvite(c.get("user").id, String(body.code ?? "")) });
  } catch (e) {
    return fail(c, e);
  }
});

// Per workspace.
const ws = new Hono<Vars & { Variables: { m: store.Membership } }>();
ws.use("*", async (c, next) => {
  try {
    c.set("m", await store.membership(c.get("user").id, c.req.param("ws") ?? ""));
  } catch (e) {
    return fail(c, e);
  }
  return next();
});

const route = <T>(fn: (c: Context<Vars & { Variables: { m: store.Membership } }>) => Promise<T>) => async (c: Context<Vars & { Variables: { m: store.Membership } }>) => {
  try {
    return c.json({ ok: true, ...((await fn(c)) as object) });
  } catch (e) {
    return fail(c, e);
  }
};
const body = async (c: Context) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

ws.get("/", route(async (c) => ({ workspace: await store.workspaceSummary(c.get("m")) })));
ws.patch(
  "/",
  route(async (c) => {
    const b = await body(c);
    const m = c.get("m");
    await store.renameWorkspace(m, typeof b.name === "string" ? b.name : m.workspace.name, typeof b.approvals === "boolean" ? b.approvals : undefined);
    return {};
  }),
);

ws.get("/channels", route(async (c) => ({ channels: (await store.channels(c.get("m").workspace.id)).map(store.publicChannel) })));
ws.post(
  "/channels",
  route(async (c) => {
    const b = await body(c);
    const m = c.get("m");
    if (!can.manageChannels(m.role)) throw new store.StudioError("Only an owner or admin can connect channels.", 403);
    const found = studioNetwork(String(b.network ?? ""));
    if (!found) throw new store.StudioError("Studio cannot connect that network yet.");
    const given = (b.fields ?? {}) as Record<string, unknown>;
    const input: Record<string, string> = {};
    for (const key of found.fields) {
      const value = String(given[key] ?? "").trim();
      if (value.length > 4000) throw new store.StudioError(`${key} is too long.`);
      const problem = publicUrlProblem(value);
      if (problem) throw new store.StudioError(`${key}: ${problem}`);
      if (value) input[key] = value;
    }
    const field = found.network.auth.fields.find((f) => !f.optional && found.fields.includes(f.key) && !input[f.key]);
    if (field) throw new store.StudioError(`${field.label} is required.`);
    let account;
    try {
      account = await found.network.login(input, {
        report: () => {},
        openUrl: async () => {
          throw new Error("This network needs a browser sign-in; paste a token instead.");
        },
      });
    } catch (e) {
      throw new store.StudioError(`${found.network.name} refused that: ${(e as Error).message}`.slice(0, 400));
    }
    const channel = await store.addChannel(m, c.get("user").id, {
      network: found.network.id,
      handle: account.handle,
      displayName: account.displayName,
      credsSealed: seal(JSON.stringify(account.creds), c.get("key")),
      meta: account.meta ?? {},
    });
    return { channel: store.publicChannel(channel) };
  }),
);
ws.delete(
  "/channels/:id",
  route(async (c) => {
    await store.removeChannel(c.get("m"), (c.req.param("id") ?? ""));
    return {};
  }),
);

ws.get(
  "/posts",
  route(async (c) => {
    const from = new Date(c.req.query("from") ?? Date.now() - 31 * 86_400_000);
    const to = new Date(c.req.query("to") ?? Date.now() + 62 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to.getTime() - from.getTime() > 400 * 86_400_000) throw new store.StudioError("from/to: a range under 400 days.");
    return { posts: await store.listPosts(c.get("m").workspace.id, from, to) };
  }),
);
ws.post(
  "/posts",
  route(async (c) => {
    const post = await store.savePost(c.get("m"), c.get("user").id, await body(c));
    return { post: { id: post.id, status: post.status } };
  }),
);
ws.patch(
  "/posts/:id",
  route(async (c) => {
    const post = await store.savePost(c.get("m"), c.get("user").id, await body(c), (c.req.param("id") ?? ""));
    return { post: { id: post.id, status: post.status } };
  }),
);
ws.delete(
  "/posts/:id",
  route(async (c) => {
    await store.deletePost(c.get("m"), c.get("user").id, (c.req.param("id") ?? ""));
    return {};
  }),
);
ws.post(
  "/posts/:id/review",
  route(async (c) => {
    const b = await body(c);
    const decision = b.decision === "approve" ? "approve" : b.decision === "reject" ? "reject" : null;
    if (!decision) throw new store.StudioError("decision: approve or reject.");
    await store.review(c.get("m"), c.get("user").id, (c.req.param("id") ?? ""), decision, typeof b.note === "string" ? b.note : undefined);
    return {};
  }),
);

ws.get(
  "/members",
  route(async (c) => ({
    members: (await store.members(c.get("m"))).map((r) => ({ userId: r.user_id, name: r.name, role: r.role, addedAt: new Date(r.added_at).toISOString() })),
  })),
);
ws.post(
  "/invites",
  route(async (c) => {
    const b = await body(c);
    const code = await store.createInvite(c.get("m"), c.get("user").id, String(b.role ?? "editor"));
    const origin = requestOrigin(c.req.raw.headers);
    return { code, url: `${origin}${PATH}/api/auth/start?invite=${code}` };
  }),
);
ws.patch(
  "/members/:uid",
  route(async (c) => {
    const b = await body(c);
    await store.setRole(c.get("m"), (c.req.param("uid") ?? ""), String(b.role ?? ""));
    return {};
  }),
);
ws.delete(
  "/members/:uid",
  route(async (c) => {
    await store.setRole(c.get("m"), (c.req.param("uid") ?? ""), null);
    return {};
  }),
);

ws.get("/analytics", route(async (c) => ({ analytics: await store.analytics(c.get("m").workspace.id, Math.min(90, Math.max(1, Number(c.req.query("days") ?? 30) || 30))) })));
ws.post("/analytics/refresh", route(async (c) => ({ refreshed: await refreshStats(c.get("m").workspace.id, c.get("key")) })));

/**
 * AI writer: drafts on the c0mpute network first, billed to the signed-in
 * person's balance at the network's rates; when no node starts in time c0mpute
 * has OpenAI or Anthropic write them and charges 2x that provider's cost. The
 * answer says who wrote it.
 */
ws.post(
  "/ai/write",
  route(async (c) => {
    const m = c.get("m");
    if (!can.write(m.role)) throw new store.StudioError("Viewers cannot write posts.", 403);
    const b = await body(c);
    const brief = String(b.brief ?? "").trim().slice(0, 4000);
    if (!brief) throw new store.StudioError("Tell the writer what the post is about.");
    const nets = Array.isArray(b.networks) ? b.networks.map(String).slice(0, 12) : [];
    const limits = nets
      .map((id) => studioNetwork(id)?.network)
      .filter(Boolean)
      .map((n) => `${n!.name}: ${n!.caps.charLimit || "no"} character limit`);
    const tone = String(b.tone ?? "").slice(0, 200);
    const system =
      "You write social media posts for a small business or an independent creator. Plain, specific, no hype, no emoji unless asked, no em dashes, no hashtags unless asked. Each draft must stand on its own. Answer with exactly three drafts separated by a line containing only ---. No preamble, no numbering, no commentary.";
    const prompt = `What the post is about:\n${brief}\n\n${tone ? `Tone: ${tone}\n` : ""}${limits.length ? `It goes to: ${limits.join("; ")}. Keep every draft under the smallest limit.\n` : ""}`;
    const written = await c0.complete(cfg(), tokenOf(c as unknown as Context<Vars>), system, prompt, { idemKey: `studio-${m.workspace.id}-${randomId()}`.slice(0, 100) });
    const drafts = written.text
      .split(/\n\s*-{3,}\s*\n/)
      .map((d) => d.trim().replace(/—/g, ", "))
      .filter(Boolean)
      .slice(0, 3);
    return { drafts, provider: written.provider, model: written.model, billed: written.billed };
  }),
);

/** Buy a 30-day plan from the owner's c0mpute balance. `nonce` is new per click, so a retried request is never a second charge. */
ws.post(
  "/plan",
  route(async (c) => {
    const m = c.get("m");
    const user = c.get("user");
    if (!can.billing(m.role)) throw new store.StudioError("Only the workspace owner can buy a plan.", 403);
    const b = await body(c);
    if (!isPlanId(b.plan) || b.plan === "free") throw new store.StudioError("plan: creator, team or agency.");
    const nonce = String(b.nonce ?? "");
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(nonce)) throw new store.StudioError("nonce: 8 to 40 letters, digits, _ or -.");
    if (!user.scope.split(" ").includes("billing")) {
      throw new store.StudioError("Your c0mpute sign-in does not allow plan charges yet. Sign out and sign in again to grant billing.", 402);
    }
    const plan = PLANS[b.plan];
    const idemKey = planChargeKey(m.workspace.id, plan.id, nonce);
    const fresh = await store.recordCharge({ idemKey, workspaceId: m.workspace.id, userId: user.id, plan: plan.id, costUsd: plan.priceUsd, outcome: "pending" });
    if (!fresh && (await store.chargeOutcome(idemKey)) === "charged") return { charged: true, already: true };
    const out = await c0.charge(cfg(), tokenOf(c as unknown as Context<Vars>), {
      idemKey,
      costUsd: plan.priceUsd,
      meta: { workspace: m.workspace.id, plan: plan.id, days: 30 },
    });
    if ("error" in out) {
      await store.updateChargeOutcome(idemKey, "error");
      throw new store.StudioError(out.error, out.status);
    }
    if (!out.charged) {
      await store.updateChargeOutcome(idemKey, `declined:${out.reason}`);
      return { charged: false, reason: out.reason, balanceUsd: out.balanceUsd, topUpUrl: out.topUpUrl, priceUsd: plan.priceUsd };
    }
    const until = nextUntil({ plan: m.workspace.plan, until: m.workspace.plan_until }, plan.id);
    await store.setPlan(m.workspace.id, plan.id, until);
    await store.updateChargeOutcome(idemKey, "charged");
    return { charged: true, plan: plan.id, until: until.toISOString(), balanceUsd: out.balanceUsd };
  }),
);

authed.route("/w/:ws", ws as never);
studioRoutes.route("/", authed);
