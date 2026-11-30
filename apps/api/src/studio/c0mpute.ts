/**
 * Myna Studio talks to c0mpute.com for three things, all as the signed-in
 * person, with the OAuth key they granted (scopes "inference billing"):
 *
 *  - who they are (/api/v1/me): their c0mpute user id, which c0mpute binds to
 *    their CoinPay subject. The studio keys accounts on that id and never on an
 *    email, so nobody can claim an account by typing an address.
 *  - plan charges (/api/v1/billing/charge, kind "social.plan"): a 30-day plan
 *    taken from their compute balance, idempotent on our key.
 *  - AI writing (/v1/chat/completions, model "auto"): drafts run on the c0mpute
 *    network and are billed to their balance at c0mpute's own rates.
 *
 * Every call takes `fetchImpl` so tests never touch the network.
 */

export const DEFAULT_C0MPUTE_URL = "https://c0mpute.com";
/** The studio's public OAuth client at c0mpute.com (registered 2026-11-30). Not a secret. */
export const DEFAULT_CLIENT_ID = "c0c_NmUFL6mr7ZL_CfFQQIuL8Q";

export type Fetch = typeof fetch;

export interface C0mputeConfig {
  base: string;
  clientId: string;
  fetchImpl?: Fetch;
}

export function c0mputeConfig(env: Record<string, string | undefined> = process.env): C0mputeConfig {
  return {
    base: (env.MYNA_STUDIO_C0MPUTE_URL || DEFAULT_C0MPUTE_URL).replace(/\/+$/, ""),
    clientId: env.MYNA_STUDIO_C0MPUTE_CLIENT_ID || DEFAULT_CLIENT_ID,
  };
}

export function authorizeUrl(cfg: C0mputeConfig, opts: { redirectUri: string; challenge: string; state: string; scope: string }): string {
  const u = new URL("/oauth/authorize", cfg.base);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("code_challenge", opts.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", opts.state);
  u.searchParams.set("scope", opts.scope);
  return u.toString();
}

export async function exchangeCode(cfg: C0mputeConfig, opts: { code: string; redirectUri: string; verifier: string }): Promise<{ token: string; scope: string }> {
  const r = await (cfg.fetchImpl ?? fetch)(`${cfg.base}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: cfg.clientId,
      code_verifier: opts.verifier,
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok || typeof data.access_token !== "string") {
    throw new Error(`c0mpute sign-in failed: ${String(data.error_description ?? data.error ?? r.status)}`);
  }
  return { token: data.access_token, scope: String(data.scope ?? "") };
}

export interface C0mputeMe {
  id: string;
  name: string;
  coinpay: boolean;
  balanceUsd: number | null;
}

export async function me(cfg: C0mputeConfig, token: string): Promise<C0mputeMe> {
  const r = await (cfg.fetchImpl ?? fetch)(`${cfg.base}/api/v1/me`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 401) throw new C0mputeAuthError("c0mpute no longer accepts this sign-in; sign in again.");
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok || typeof data.id !== "string") throw new Error(`c0mpute answered ${r.status}`);
  const bal = (data.balance ?? null) as Record<string, unknown> | null;
  const n = bal ? Number(bal.spendable_usd) : NaN;
  return {
    id: data.id,
    name: typeof data.name === "string" && data.name ? data.name : "c0mpute user",
    coinpay: data.coinpay === true,
    balanceUsd: Number.isFinite(n) ? n : null,
  };
}

export class C0mputeAuthError extends Error {}

export type ChargeOutcome =
  | { charged: true; balanceUsd: number | null }
  | { charged: false; reason: string; balanceUsd: number | null; topUpUrl: string }
  | { error: string; status: number };

export async function charge(
  cfg: C0mputeConfig,
  token: string,
  body: { idemKey: string; costUsd: number; meta: Record<string, unknown> },
): Promise<ChargeOutcome> {
  let r: Response;
  try {
    r = await (cfg.fetchImpl ?? fetch)(`${cfg.base}/api/v1/billing/charge`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ idem_key: body.idemKey, kind: "social.plan", cost_usd: body.costUsd, meta: body.meta }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return { error: `c0mpute billing did not answer: ${(error as Error).message}`, status: 503 };
  }
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  const bal = Number(data.balance_usd);
  const balanceUsd = Number.isFinite(bal) ? bal : null;
  if (r.status === 200 && data.charged === true) return { charged: true, balanceUsd };
  if (r.status === 402) {
    return { charged: false, reason: String(data.reason ?? "insufficient_balance"), balanceUsd, topUpUrl: String(data.top_up_url ?? `${cfg.base}/checkout`) };
  }
  if (r.status === 401) {
    return { error: "This sign-in cannot pay for plans yet. Sign out and sign in again to grant billing.", status: 402 };
  }
  const err = (data.error ?? {}) as Record<string, unknown>;
  return { error: String(err.message ?? `c0mpute billing answered ${r.status}`), status: r.status >= 500 ? 503 : 400 };
}

/** One completion on the c0mpute network, billed to the person. */
export async function complete(cfg: C0mputeConfig, token: string, system: string, user: string, maxTokens = 900): Promise<string> {
  const r = await (cfg.fetchImpl ?? fetch)(`${cfg.base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "auto",
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.status === 402) throw new Error("Your c0mpute balance is empty. Top it up to keep writing with AI.");
  if (!r.ok) {
    const err = data.error as Record<string, unknown> | string | undefined;
    const msg = typeof err === "string" ? err : String(err?.message ?? `c0mpute answered ${r.status}`);
    throw new Error(msg);
  }
  const choices = data.choices as Array<{ message?: { content?: string } }> | undefined;
  const text = choices?.[0]?.message?.content ?? "";
  if (!text.trim()) throw new Error("c0mpute returned an empty draft; try again.");
  return text.trim();
}
