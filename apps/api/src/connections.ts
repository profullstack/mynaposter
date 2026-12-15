/**
 * Hosted connections: the social accounts a myna cloud account connects so the
 * hosted MCP (ChatGPT, Claude, any MCP client) can post with them, the way
 * c0mpute's connections let its tools act through a person's accounts.
 *
 * Credentials follow the fleet rule "user keys are sealed by the user"
 * (@profullstack/sealed-secrets): each person creates a key vault with a
 * passphrase (plus a recovery key shown once). Connection credentials are
 * sealed under the vault's data key, bound to the user id and the connection
 * id, so a row copied elsewhere will not open. The server holds the data key
 * only in memory, only while the person has the vault unlocked (8 hours by
 * default, 7 days at most), and a restart locks every vault. Nothing the
 * operator holds can open a connection.
 *
 * Credentials are typed into mynaposter.com/dashboard, never into a chat: the
 * MCP tools hand out a link to that page, list connections and post.
 *
 * Networks and sign-in are Myna Studio's (studio/networks.ts): the same
 * adapter `login` that checks credentials in the terminal checks them here,
 * and the same `sendTo` (tailoring, threads, titles) sends.
 */
import {
  createSealer,
  UnlockStore,
  WrongPassphraseError,
  clampUnlockTtlSeconds,
  isSealRecord,
  wipe,
  MIN_PASSPHRASE_LENGTH,
  type CipherBlob,
  type SealRecord,
} from "@profullstack/sealed-secrets";
import type { Account, Network } from "@profullstack/myna-core";
import { db } from "./db/index.ts";
import { studioNetwork, studioNetworks, publicUrlProblem } from "./studio/networks.ts";
import { sendTo } from "./studio/sender.ts";
import { randomId } from "./studio/crypto.ts";

export const sealer = createSealer({ app: "myna", scope: "hosted_connections" });
export const unlocks = new UnlockStore();

export const MAX_CONNECTIONS = 25;
export const MAX_TEXT = 10_000;
/** Posts one account may send through the hosted MCP in a rolling day. */
export const postsPerDay = (): number => Math.max(1, Number(process.env.MYNA_HOSTED_POSTS_PER_DAY) || 40);

export const DASHBOARD_URL = "https://mynaposter.com/dashboard";
export const connectUrl = (network?: string) => `${DASHBOARD_URL}?connect=${encodeURIComponent(network || "1")}#connections`;

export class ConnectionError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const field = (connectionId: string) => `connection:${connectionId}`;

// ---------------------------------------------------------------- the vault

export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  expiresAt: string | null;
}

async function loadSeal(userId: string): Promise<SealRecord | null> {
  const [row] = await db()<{ seal: unknown }[]>`SELECT seal FROM hosted_vaults WHERE user_id = ${userId}`;
  return row && isSealRecord(row.seal) ? row.seal : null;
}

export async function vaultStatus(userId: string): Promise<VaultStatus> {
  const exists = Boolean(await loadSeal(userId));
  const s = unlocks.status(userId);
  return { exists, unlocked: exists && s.unlocked, expiresAt: exists ? s.expiresAt : null };
}

function checkPassphrase(passphrase: unknown): string {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new ConnectionError(`The vault passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  if (passphrase.length > 1000) throw new ConnectionError("That passphrase is too long.");
  return passphrase;
}

/** Make the vault and unlock it. The recovery key is returned once and never stored. */
export async function createVault(userId: string, passphrase: unknown, ttl?: unknown): Promise<VaultStatus & { recoveryKey: string }> {
  const pass = checkPassphrase(passphrase);
  if (await loadSeal(userId)) throw new ConnectionError("You already have a key vault; unlock it instead.", 409);
  const created = await sealer.createSeal(pass, userId);
  const inserted = await db()`INSERT INTO hosted_vaults (user_id, seal) VALUES (${userId}, ${db().json(created.seal as never)}) ON CONFLICT (user_id) DO NOTHING RETURNING user_id`;
  if (!inserted.length) {
    wipe(created.dek);
    throw new ConnectionError("You already have a key vault; unlock it instead.", 409);
  }
  unlocks.unlock(userId, created.dek, clampUnlockTtlSeconds(ttl));
  return { ...(await vaultStatus(userId)), recoveryKey: created.recoveryKey };
}

/** Unlock with the passphrase, or with the recovery key (then a new passphrase is required). */
export async function unlockVault(
  userId: string,
  input: { passphrase?: unknown; recoveryKey?: unknown; newPassphrase?: unknown; ttl?: unknown },
): Promise<VaultStatus> {
  const seal = await loadSeal(userId);
  if (!seal) throw new ConnectionError("No key vault yet; create one first.", 404);
  let dek: Uint8Array;
  try {
    if (typeof input.recoveryKey === "string" && input.recoveryKey.trim()) {
      const fresh = checkPassphrase(input.newPassphrase);
      dek = await sealer.unlockSealWithRecovery(seal, input.recoveryKey.trim(), userId);
      const rewrapped = await sealer.rewrapSeal(dek, seal, fresh, userId);
      await db()`UPDATE hosted_vaults SET seal = ${db().json(rewrapped as never)}, updated_at = now() WHERE user_id = ${userId}`;
    } else {
      dek = await sealer.unlockSeal(seal, checkPassphrase(input.passphrase), userId);
    }
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (error instanceof WrongPassphraseError) throw new ConnectionError("That passphrase or recovery key does not open the vault.", 401);
    throw new ConnectionError("That passphrase or recovery key does not open the vault.", 401);
  }
  unlocks.unlock(userId, dek, clampUnlockTtlSeconds(input.ttl));
  return vaultStatus(userId);
}

export function lockVault(userId: string): void {
  unlocks.lock(userId);
}

function requireKey(userId: string): Uint8Array {
  const key = unlocks.get(userId);
  if (!key) throw new ConnectionError(`Your myna key vault is locked. Unlock it at ${connectUrl()} and try again.`, 423);
  return key;
}

// ---------------------------------------------------------------- connections

interface ConnectionRow {
  id: string;
  user_id: string;
  network: string;
  handle: string;
  display_name: string | null;
  creds: CipherBlob;
  meta: Record<string, string> | null;
  created_at: Date;
  last_used_at: Date | null;
}

export interface PublicConnection {
  id: string;
  network: string;
  handle: string;
  display_name: string | null;
  connected_at: string;
  last_used_at: string | null;
}

const publicConnection = (row: ConnectionRow): PublicConnection => ({
  id: row.id,
  network: row.network,
  handle: row.handle,
  display_name: row.display_name,
  connected_at: new Date(row.created_at).toISOString(),
  last_used_at: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
});

export async function listConnections(userId: string): Promise<PublicConnection[]> {
  const rows = await db()<ConnectionRow[]>`SELECT * FROM hosted_connections WHERE user_id = ${userId} ORDER BY created_at`;
  return rows.map(publicConnection);
}

/** The networks a person can connect, with the fields each asks for. */
export const catalog = () => studioNetworks();

/** Check the pasted fields with the network itself, then seal and store them. */
export async function connect(
  userId: string,
  networkId: unknown,
  given: unknown,
  login: (network: Network, input: Record<string, string>) => Promise<Omit<Account, "id" | "network" | "addedAt">> = defaultLogin,
): Promise<PublicConnection> {
  const key = requireKey(userId);
  const found = studioNetwork(String(networkId ?? ""));
  if (!found) throw new ConnectionError("myna cannot connect that network from the web yet.");
  const fields = (given && typeof given === "object" ? given : {}) as Record<string, unknown>;
  const input: Record<string, string> = {};
  for (const k of found.fields) {
    const value = String(fields[k] ?? "").trim();
    if (value.length > 4000) throw new ConnectionError(`${k} is too long.`);
    const problem = publicUrlProblem(value);
    if (problem) throw new ConnectionError(`${k}: ${problem}`);
    if (value) input[k] = value;
  }
  const missing = found.network.auth.fields.find((f) => !f.optional && found.fields.includes(f.key) && !input[f.key]);
  if (missing) throw new ConnectionError(`${missing.label} is required.`);

  let account: Omit<Account, "id" | "network" | "addedAt">;
  try {
    account = await login(found.network, input);
  } catch (error) {
    throw new ConnectionError(`${found.network.name} refused that: ${(error as Error).message}`.slice(0, 400));
  }
  const handle = String(account.handle || "").slice(0, 300) || found.network.id;

  const sql = db();
  const [existing] = await sql<{ id: string }[]>`SELECT id FROM hosted_connections WHERE user_id = ${userId} AND network = ${found.network.id} AND handle = ${handle}`;
  if (!existing) {
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM hosted_connections WHERE user_id = ${userId}`;
    if (n >= MAX_CONNECTIONS) throw new ConnectionError(`You have ${n} connected accounts; ${MAX_CONNECTIONS} is the most. Remove one first.`);
  }
  const id = existing?.id ?? `hc_${randomId()}`;
  const creds = await sealer.sealSecrets(key, account.creds ?? {}, userId, field(id));
  const meta = sql.json((account.meta ?? {}) as never);
  const [row] = existing
    ? await sql<ConnectionRow[]>`
        UPDATE hosted_connections SET creds = ${sql.json(creds as never)}, meta = ${meta}, display_name = ${account.displayName ?? null}
        WHERE id = ${id} AND user_id = ${userId} RETURNING *`
    : await sql<ConnectionRow[]>`
        INSERT INTO hosted_connections (id, user_id, network, handle, display_name, creds, meta)
        VALUES (${id}, ${userId}, ${found.network.id}, ${handle}, ${account.displayName ?? null}, ${sql.json(creds as never)}, ${meta})
        RETURNING *`;
  return publicConnection(row!);
}

const defaultLogin = (network: Network, input: Record<string, string>) =>
  network.login(input, {
    report: () => {},
    openUrl: async () => {
      throw new Error("This network needs a browser sign-in; paste a token instead.");
    },
  });

export async function disconnect(userId: string, id: string): Promise<boolean> {
  const rows = await db()`DELETE FROM hosted_connections WHERE id = ${id} AND user_id = ${userId} RETURNING id`;
  return rows.length > 0;
}

/** Find one connection by id, "network:handle" or a network the person has exactly one of. */
async function resolve(userId: string, ref: string): Promise<ConnectionRow> {
  const rows = await db()<ConnectionRow[]>`SELECT * FROM hosted_connections WHERE user_id = ${userId}`;
  const want = ref.trim().toLowerCase();
  const exact = rows.find((r) => r.id === ref.trim() || `${r.network}:${r.handle}`.toLowerCase() === want);
  if (exact) return exact;
  const byNetwork = rows.filter((r) => r.network === want);
  if (byNetwork.length === 1) return byNetwork[0]!;
  if (byNetwork.length > 1) {
    throw new ConnectionError(`You have ${byNetwork.length} ${want} accounts; name one: ${byNetwork.map((r) => `${r.network}:${r.handle}`).join(", ")}.`);
  }
  if (!rows.length) throw new ConnectionError(`No accounts connected yet. Connect one at ${connectUrl()}.`, 404);
  throw new ConnectionError(`No connected account matches "${ref}". Connected: ${rows.map((r) => `${r.network}:${r.handle}`).join(", ")}.`, 404);
}

export interface PostOutcome {
  account: string;
  ok: boolean;
  url: string | null;
  id: string | null;
  error: string | null;
}

/** Post now to each named connection, with myna's per-network tailoring. */
export async function postNow(
  userId: string,
  input: { accounts: string[]; text: string; title?: string | null },
  send: typeof sendTo = sendTo,
): Promise<PostOutcome[]> {
  const text = String(input.text ?? "").trim();
  if (!text) throw new ConnectionError("text is required.");
  if (text.length > MAX_TEXT) throw new ConnectionError(`text is ${text.length} characters; the most is ${MAX_TEXT}.`);
  const refs = [...new Set(input.accounts.map((a) => String(a).trim()).filter(Boolean))].slice(0, 10);
  if (!refs.length) throw new ConnectionError("Name at least one connected account.");
  const key = requireKey(userId);
  const targets = await Promise.all(refs.map((r) => resolve(userId, r)));

  const sql = db();
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM hosted_posts WHERE user_id = ${userId} AND created_at > now() - interval '1 day'`;
  if (n + targets.length > postsPerDay()) {
    throw new ConnectionError(`That would pass the ${postsPerDay()} posts a day the hosted tools send for one account (${n} sent in the last 24 hours).`, 429);
  }

  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 300) : null;
  return Promise.all(
    targets.map(async (row): Promise<PostOutcome> => {
      const label = `${row.network}:${row.handle}`;
      let outcome: Awaited<ReturnType<typeof sendTo>>;
      try {
        const creds = await sealer.unsealSecrets(key, row.creds, userId, field(row.id));
        const account: Account = {
          id: label,
          network: row.network,
          handle: row.handle,
          displayName: row.display_name ?? undefined,
          addedAt: new Date(row.created_at).toISOString(),
          creds,
          meta: row.meta ?? {},
        };
        outcome = await send(account, { text, title });
      } catch (error) {
        outcome = { ok: false, error: (error as Error).message.slice(0, 500) };
      }
      await sql`
        INSERT INTO hosted_posts (id, user_id, connection_id, network, status, url, error)
        VALUES (${`hp_${randomId()}`}, ${userId}, ${row.id}, ${row.network}, ${outcome.ok ? "posted" : "failed"},
          ${outcome.ok ? (outcome.first.url ?? null) : null}, ${outcome.ok ? null : outcome.error})`;
      if (outcome.ok) await sql`UPDATE hosted_connections SET last_used_at = now() WHERE id = ${row.id}`;
      return outcome.ok
        ? { account: label, ok: true, url: outcome.first.url ?? null, id: outcome.first.id ?? null, error: null }
        : { account: label, ok: false, url: null, id: null, error: outcome.error };
    }),
  );
}
