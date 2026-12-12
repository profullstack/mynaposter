/**
 * The outbox: posts a connected app queued (OpenConnection scope post:queue)
 * for the person's own myna to post from their own computer.
 *
 * The server holds text, never a social credential, and never posts. An app
 * POSTs /openconnection/v1/posts; the person's daemon, signed in to myna
 * cloud, pulls /v1/outbox, hands each item to its local pacer (so the
 * person's skills, caps and gaps all apply) and acks what happened.
 *
 *   pending  -> claimed   pulled by a myna; back to pending if no ack in 10 minutes
 *   claimed  -> queued    in the local pacer's queue
 *   queued   -> posted | failed   reported once the local queue entries finish
 *
 * The pure parts (input validation, the ack transitions) are exported so they
 * can be tested without a database.
 */
import { db } from "./db/index.ts";
import type { Connection } from "./openconnection.ts";

export const MAX_TEXT = 2000;
export const CLAIM_MINUTES = 10;
export const STATUSES = ["pending", "claimed", "queued", "posted", "failed"] as const;
export type OutboxStatus = (typeof STATUSES)[number];
export const ACK_STATUSES = ["queued", "posted", "failed"] as const;
export type AckStatus = (typeof ACK_STATUSES)[number];

/** Posts one connection may queue in a rolling day, so a buggy app cannot flood a person. */
export const perDayLimit = (): number => Math.max(1, Number(process.env.OC_OUTBOX_PER_DAY) || 50);

export class OutboxInputError extends Error {
  constructor(
    public field: string,
    message: string,
  ) {
    super(message);
  }
}

export class OutboxRateLimited extends Error {
  constructor(public retryAfter: number) {
    super(`This connection queued its ${perDayLimit()} posts for the day; try again in ${retryAfter}s.`);
  }
}

export interface OutboxInput {
  text: string;
  url: string | null;
  targets: string | null;
  notBefore: Date | null;
  idempotencyKey: string;
}

const TARGET = /^[a-z0-9][a-z0-9._:@-]{0,199}$/i;

/** The app's body, checked, or a thrown OutboxInputError naming the field. */
export function parsePostInput(input: unknown): OutboxInput {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;

  if (typeof body.text !== "string" || !body.text.trim()) throw new OutboxInputError("text", "text is required.");
  const text = body.text.trim();
  if (text.length > MAX_TEXT) throw new OutboxInputError("text", `text is ${text.length} characters; the most is ${MAX_TEXT}.`);

  let url: string | null = null;
  if (body.url !== undefined && body.url !== null && body.url !== "") {
    if (typeof body.url !== "string") throw new OutboxInputError("url", "url must be a string.");
    let parsed: URL;
    try {
      parsed = new URL(body.url.trim());
    } catch {
      throw new OutboxInputError("url", "url is not a URL.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new OutboxInputError("url", "url must be http or https.");
    if (body.url.length > 1000) throw new OutboxInputError("url", "url is too long.");
    url = parsed.toString();
  }

  let targets: string | null = null;
  if (body.targets !== undefined && body.targets !== null && body.targets !== "") {
    const raw = Array.isArray(body.targets) ? body.targets.map(String) : typeof body.targets === "string" ? body.targets.split(",") : null;
    if (!raw) throw new OutboxInputError("targets", "targets must be a comma list of networks or account ids.");
    const list = [...new Set(raw.map((entry) => entry.trim()).filter(Boolean))];
    for (const entry of list) {
      if (!TARGET.test(entry)) throw new OutboxInputError("targets", `"${entry}" is not a network or account id.`);
    }
    // "all" is the person's call, not an app's: an app names networks or leaves targets out.
    if (list.some((entry) => entry === "all" || entry === "*")) throw new OutboxInputError("targets", 'targets cannot be "all"; leave it out to use the person\'s default.');
    targets = list.length ? list.join(",") : null;
  }

  let notBefore: Date | null = null;
  if (body.not_before !== undefined && body.not_before !== null && body.not_before !== "") {
    if (typeof body.not_before !== "string" || Number.isNaN(Date.parse(body.not_before))) throw new OutboxInputError("not_before", "not_before must be an ISO 8601 time.");
    notBefore = new Date(body.not_before);
  }

  if (typeof body.idempotency_key !== "string" || !body.idempotency_key.trim()) throw new OutboxInputError("idempotency_key", "idempotency_key is required.");
  const idempotencyKey = body.idempotency_key.trim();
  if (idempotencyKey.length > 200) throw new OutboxInputError("idempotency_key", "idempotency_key is longer than 200 characters.");

  return { text, url, targets, notBefore, idempotencyKey };
}

/**
 * May an item in `from` be acked as `to`? A repeat of the same ack is fine
 * (a retry after a lost reply); a finished item does not change its mind.
 */
export function canAck(from: OutboxStatus, to: AckStatus): boolean {
  if (from === to) return true;
  if (from === "posted" || from === "failed") return false;
  if (to === "queued") return from === "pending" || from === "claimed";
  return true;
}

/* -------------------------------------------------------- the app side ---- */

export interface OutboxRef {
  id: string;
  status: OutboxStatus;
}

export interface OutboxState extends OutboxRef {
  error: string | null;
}

/** Queue one post for a connection. `created` is false when the idempotency key was seen before. */
export async function queuePost(connection: Connection, input: OutboxInput): Promise<OutboxRef & { created: boolean }> {
  const existing = (await db()`
    select id, status from outbox
    where user_id = ${connection.userId} and connection_id = ${connection.id} and idempotency_key = ${input.idempotencyKey}
  `) as unknown as OutboxRef[];
  if (existing[0]) return { ...existing[0], created: false };

  const limit = perDayLimit();
  const window = (await db()`
    select count(*)::int as n, min(created_at) as oldest from outbox
    where connection_id = ${connection.id} and created_at > now() - interval '1 day'
  `) as unknown as { n: number; oldest: Date | null }[];
  if (window[0].n >= limit) {
    const oldest = window[0].oldest ? new Date(window[0].oldest).getTime() : Date.now();
    throw new OutboxRateLimited(Math.max(1, Math.ceil((oldest + 86_400_000 - Date.now()) / 1000)));
  }

  const inserted = (await db()`
    insert into outbox (user_id, connection_id, app, text, url, targets, not_before, idempotency_key)
    values (${connection.userId}, ${connection.id}, ${connection.app.name ?? null}, ${input.text}, ${input.url}, ${input.targets}, ${input.notBefore}, ${input.idempotencyKey})
    on conflict (user_id, connection_id, idempotency_key) do nothing
    returning id, status
  `) as unknown as OutboxRef[];
  if (inserted[0]) return { ...inserted[0], created: true };
  // Two requests with one key raced; the other one won.
  const raced = (await db()`
    select id, status from outbox
    where user_id = ${connection.userId} and connection_id = ${connection.id} and idempotency_key = ${input.idempotencyKey}
  `) as unknown as OutboxRef[];
  return { ...raced[0], created: false };
}

/** One of this connection's own posts, or null. */
export async function getPost(connection: Connection, id: string): Promise<OutboxState | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = (await db()`
    select id, status, error from outbox where id = ${id} and connection_id = ${connection.id}
  `) as unknown as OutboxState[];
  return rows[0] ?? null;
}

/* ------------------------------------------------------ the myna side ---- */

export interface OutboxItem {
  id: string;
  app: string | null;
  text: string;
  url: string | null;
  targets: string | null;
  not_before: string | null;
  created_at: string;
}

/**
 * Hand the person's myna what is ready: pending, due (not_before passed),
 * from a connection not revoked, plus anything claimed more than ten minutes
 * ago and never acked. Each comes back claimed; two machines pulling at once
 * get different items.
 */
export async function pull(userId: string, limit = 20): Promise<OutboxItem[]> {
  const take = Math.min(100, Math.max(1, Math.floor(limit) || 20));
  const rows = (await db()`
    with picked as (
      select o.id from outbox o join oc_access_tokens t on t.id = o.connection_id
      where o.user_id = ${userId}
        and t.revoked_at is null
        and (o.status = 'pending' or (o.status = 'claimed' and o.claimed_at < now() - (${CLAIM_MINUTES} || ' minutes')::interval))
        and (o.not_before is null or o.not_before <= now())
      order by o.created_at
      limit ${take}
      for update of o skip locked
    )
    update outbox set status = 'claimed', claimed_at = now(), updated_at = now()
    from picked where outbox.id = picked.id
    returning outbox.id, outbox.app, outbox.text, outbox.url, outbox.targets, outbox.not_before, outbox.created_at
  `) as unknown as Array<Omit<OutboxItem, "not_before" | "created_at"> & { not_before: Date | null; created_at: Date }>;
  return rows
    .map((row) => ({
      id: row.id,
      app: row.app,
      text: row.text,
      url: row.url,
      targets: row.targets,
      not_before: row.not_before ? new Date(row.not_before).toISOString() : null,
      created_at: new Date(row.created_at).toISOString(),
    }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export class AckError extends Error {
  constructor(
    public status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** The person's myna says what became of an item. */
export async function ack(userId: string, id: string, input: unknown): Promise<OutboxState> {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const status = body.status as AckStatus;
  if (!(ACK_STATUSES as readonly string[]).includes(status)) throw new AckError(400, `status must be one of ${ACK_STATUSES.join(", ")}.`);
  const error = typeof body.error === "string" && body.error.trim() ? body.error.trim().slice(0, 1000) : null;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AckError(404, "No such outbox item.");
  const rows = (await db()`select status from outbox where id = ${id} and user_id = ${userId}`) as unknown as { status: OutboxStatus }[];
  if (!rows[0]) throw new AckError(404, "No such outbox item.");
  if (!canAck(rows[0].status, status)) throw new AckError(409, `This item is already ${rows[0].status}.`);
  const updated = (await db()`
    update outbox set status = ${status}, error = ${status === "posted" ? error : (error ?? (status === "failed" ? "failed" : null))}, updated_at = now()
    where id = ${id} and user_id = ${userId}
    returning id, status, error
  `) as unknown as OutboxState[];
  return updated[0];
}
