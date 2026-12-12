/**
 * The outbox, local side: posts a connected app (bot.seo, anything holding
 * an OpenConnection post:queue bearer) queued on myna cloud, pulled here and
 * posted from this machine with this person's own accounts.
 *
 * myna cloud never holds a social credential and never posts. This turn
 * pulls what is ready (GET /v1/outbox, which marks it claimed), hands each
 * item to the same pacer `myna post` uses, so every skill, cap and gap
 * applies, and acks the item `queued`. Once every queue entry it became has
 * finished, a later turn acks it `posted` (at least one went out) or
 * `failed` (none did), so the app can see what happened.
 *
 * A ledger (outbox.json) remembers which items were already handed to the
 * pacer: if an ack is lost and the server hands the same item back after its
 * ten-minute claim, it is re-acked, never posted twice.
 */
import { readJson, writeJson } from "../util/json.ts";
import { cloudFetch, DEFAULT_SERVER, session } from "../store/cloud.ts";
import { loadSettings, saveSettings } from "../store/settings.ts";
import { listQueue, type QueuedPost } from "../store/queue.ts";
import { resolveTargets } from "../store/accounts.ts";
import { postPaced, type PacedOutcome } from "./poster.ts";
import type { Account } from "../net/types.ts";

export interface OutboxItem {
  id: string;
  app: string | null;
  text: string;
  url: string | null;
  targets: string | null;
  not_before: string | null;
  created_at: string;
}

export type AckStatus = "queued" | "posted" | "failed";

export interface LedgerEntry {
  app: string | null;
  /** Queue entries the item became. */
  queueIds: string[];
  /** Targets that went out, or failed, at hand-off time (their slot was free). */
  sentNow: number;
  failedNow: string[];
  /** The last status the server accepted. */
  acked?: AckStatus;
  error?: string;
  at: string;
}

interface LedgerFile {
  items: Record<string, LedgerEntry>;
}

const FILE = "outbox.json";
/** A finished item is forgotten after this long; the server's claim window is ten minutes. */
const KEEP_MS = 30 * 24 * 3_600_000;

export const readLedger = (): LedgerFile => readJson<LedgerFile>(FILE, { items: {} });
const writeLedger = (file: LedgerFile): void => writeJson(FILE, file);

/** The text as posted: the app's text, then its URL last on a line of its own. */
export function composeText(item: Pick<OutboxItem, "text" | "url">): string {
  const text = item.text.trim();
  if (!item.url) return text;
  if (text.includes(item.url)) {
    // Already there: move it to the end on its own line so link cards pick it up.
    const without = text.split(item.url).join("").replace(/ {2,}/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return without ? `${without}\n\n${item.url}` : item.url;
  }
  return `${text}\n\n${item.url}`;
}

/** What the queue entries an item became add up to, or null while any is still waiting. */
export function settle(entry: LedgerEntry, queue: QueuedPost[]): { status: "posted" | "failed"; error?: string } | null {
  const byId = new Map(queue.map((post) => [post.id, post]));
  let sent = entry.sentNow;
  const errors = [...entry.failedNow];
  for (const id of entry.queueIds) {
    const post = byId.get(id);
    // Removed by `myna cancel`: it will not go out.
    if (!post) {
      errors.push(`${id}: cancelled`);
      continue;
    }
    if (post.status === "pending" || post.status === "sending") return null;
    if (post.status === "sent") sent++;
    else errors.push(`${post.targets.join(",")}: ${post.lastError ?? post.status}`);
  }
  if (sent > 0) return { status: "posted", ...(errors.length ? { error: errors.join("; ").slice(0, 1000) } : {}) };
  return { status: "failed", error: (errors.join("; ") || "nothing was sent").slice(0, 1000) };
}

export interface OutboxDeps {
  pull(limit: number): Promise<OutboxItem[]>;
  ack(id: string, status: AckStatus, error?: string): Promise<void>;
  post(accounts: Account[], text: string): Promise<Pick<PacedOutcome, "results" | "queued" | "skipped">>;
  targets(spec: string): Account[];
  queue(): QueuedPost[];
  defaultTargets(): string;
}

const serverBase = (): string => (session()?.server ?? process.env.MYNA_SERVER ?? DEFAULT_SERVER).replace(/\/+$/, "");

async function cloudCall<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const current = session();
  if (!current?.token) throw new Error("Not signed in to myna cloud. Run: myna cloud login");
  const reply = await cloudFetch(`${serverBase()}${path}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: {
      accept: "application/json",
      authorization: `Bearer ${current.token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await reply.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
  if (!reply.ok || data.ok === false) throw new Error(data.error ?? `HTTP ${reply.status}`);
  return data;
}

export const cloudOutbox = {
  async pull(limit = 20): Promise<OutboxItem[]> {
    return (await cloudCall<{ items: OutboxItem[] }>(`/v1/outbox?limit=${limit}`)).items ?? [];
  },
  async ack(id: string, status: AckStatus, error?: string): Promise<void> {
    await cloudCall(`/v1/outbox/${encodeURIComponent(id)}/ack`, { body: { status, ...(error ? { error } : {}) } });
  },
};

export const defaultDeps = (): OutboxDeps => ({
  pull: (limit) => cloudOutbox.pull(limit),
  ack: (id, status, error) => cloudOutbox.ack(id, status, error),
  async post(accounts, text) {
    const settings = loadSettings();
    return postPaced(accounts, { text, thread: settings.threadByDefault, signature: settings.signature || undefined });
  },
  targets: (spec) => resolveTargets(spec),
  queue: () => listQueue(),
  defaultTargets: () => loadSettings().defaultTargets,
});

export interface OutboxTurn {
  idle: boolean;
  reason?: string;
  pulled: number;
  queued: string[];
  posted: string[];
  failed: Array<{ id: string; error: string }>;
}

/** May the daemon run the outbox now? On, and signed in to myna cloud. */
export function outboxActive(): { ok: boolean; reason?: string } {
  if (!loadSettings().outbox.enabled) return { ok: false, reason: "off (myna outbox on)" };
  const current = session();
  if (!current?.token || current.status === "expired") return { ok: false, reason: "not signed in to myna cloud" };
  return { ok: true };
}

export function setOutboxEnabled(enabled: boolean): void {
  const settings = loadSettings();
  saveSettings({ ...settings, outbox: { ...settings.outbox, enabled } });
}

/**
 * One turn: report finished items, then pull and hand over what is ready.
 * Every server call that fails leaves the ledger as it was, so the next turn
 * picks up where this one stopped.
 */
export async function runOutbox(options: { deps?: OutboxDeps; limit?: number; log?: (line: string) => void; now?: Date } = {}): Promise<OutboxTurn> {
  const deps = options.deps ?? defaultDeps();
  const log = options.log ?? (() => {});
  const now = options.now ?? new Date();
  const turn: OutboxTurn = { idle: false, pulled: 0, queued: [], posted: [], failed: [] };
  const ledger = readLedger();

  const ackAndRecord = async (id: string, status: AckStatus, error?: string): Promise<boolean> => {
    try {
      await deps.ack(id, status, error);
    } catch (problem) {
      const message = (problem as Error).message;
      // The server has moved on (it was acked from another machine, or finished): stop asking.
      if (/already (posted|failed)/.test(message)) {
        if (ledger.items[id]) ledger.items[id].acked = /already posted/.test(message) ? "posted" : "failed";
        return true;
      }
      log(`ack ${id} ${status} failed: ${message}`);
      return false;
    }
    if (ledger.items[id]) {
      ledger.items[id].acked = status;
      if (error) ledger.items[id].error = error;
    }
    if (status === "queued") turn.queued.push(id);
    else if (status === "posted") turn.posted.push(id);
    else turn.failed.push({ id, error: error ?? "failed" });
    return true;
  };

  // 1. Items handed over earlier whose queue entries have all finished.
  const queue = deps.queue();
  for (const [id, entry] of Object.entries(ledger.items)) {
    if (entry.acked === "posted" || entry.acked === "failed") continue;
    const outcome = settle(entry, queue);
    if (!outcome) {
      // Handed to the pacer, but the queued ack never landed: say it again.
      if (entry.acked !== "queued") await ackAndRecord(id, "queued");
      continue;
    }
    await ackAndRecord(id, outcome.status, outcome.error);
  }

  // 2. What is ready on the server.
  let items: OutboxItem[];
  try {
    items = await deps.pull(options.limit ?? 20);
  } catch (problem) {
    writeLedger(prune(ledger, now));
    throw problem;
  }
  turn.pulled = items.length;

  for (const item of items) {
    const known = ledger.items[item.id];
    if (known) {
      // Seen before: the ack was lost. Re-ack what we know, never post it again.
      await ackAndRecord(item.id, known.acked && known.acked !== "queued" ? known.acked : "queued", known.error);
      continue;
    }

    let accounts: Account[];
    try {
      accounts = deps.targets(item.targets ?? deps.defaultTargets());
      if (!accounts.length) throw new Error(`No connected account matches ${item.targets ?? "the default targets"}.`);
    } catch (problem) {
      const message = (problem as Error).message.slice(0, 1000);
      ledger.items[item.id] = { app: item.app, queueIds: [], sentNow: 0, failedNow: [message], at: now.toISOString() };
      await ackAndRecord(item.id, "failed", message);
      continue;
    }

    let paced: Pick<PacedOutcome, "results" | "queued" | "skipped">;
    try {
      paced = await deps.post(accounts, composeText(item));
    } catch (problem) {
      const message = (problem as Error).message.slice(0, 1000);
      ledger.items[item.id] = { app: item.app, queueIds: [], sentNow: 0, failedNow: [message], at: now.toISOString() };
      await ackAndRecord(item.id, "failed", message);
      continue;
    }

    const entry: LedgerEntry = {
      app: item.app,
      queueIds: paced.queued.map((post) => post.id),
      sentNow: paced.results.filter((result) => result.ok).length,
      failedNow: [
        ...paced.results.filter((result) => !result.ok).map((result) => `${result.account.id}: ${result.error ?? "failed"}`),
        ...paced.skipped.map((skip) => `${skip.account.id}: ${skip.reason}`),
      ],
      at: now.toISOString(),
    };
    // Written before the ack, so a crash between the two can never post it twice.
    ledger.items[item.id] = entry;
    writeLedger(ledger);
    log(`${item.id}${item.app ? ` from ${item.app}` : ""}: ${entry.queueIds.length} queued, ${entry.sentNow} sent now, ${entry.failedNow.length} skipped or failed`);

    const outcome = settle(entry, deps.queue());
    if (outcome) await ackAndRecord(item.id, outcome.status, outcome.error);
    else await ackAndRecord(item.id, "queued");
  }

  writeLedger(prune(ledger, now));
  if (!turn.pulled && !turn.posted.length && !turn.failed.length && !turn.queued.length) turn.idle = true;
  return turn;
}

function prune(file: LedgerFile, now: Date): LedgerFile {
  const cutoff = now.getTime() - KEEP_MS;
  for (const [id, entry] of Object.entries(file.items)) {
    if ((entry.acked === "posted" || entry.acked === "failed") && Date.parse(entry.at) < cutoff) delete file.items[id];
  }
  return file;
}

export function describeOutboxTurn(turn: OutboxTurn): string | void {
  if (turn.idle) return;
  const parts = [`${turn.pulled} pulled`];
  if (turn.queued.length) parts.push(`${turn.queued.length} queued`);
  if (turn.posted.length) parts.push(`${turn.posted.length} posted`);
  if (turn.failed.length) parts.push(`${turn.failed.length} failed (${turn.failed.map((entry) => `${entry.id.slice(0, 8)}: ${entry.error}`).join("; ").slice(0, 300)})`);
  return parts.join(", ");
}
