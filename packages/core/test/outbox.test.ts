/**
 * The outbox, local side: posts a connected app queued on myna cloud,
 * pulled here and handed to the pacer.
 *
 * What has to hold: the URL goes last on a line of its own; an item becomes
 * the pacer's queue entries and is acked `queued`, then `posted` once one of
 * them went out (or `failed` when none did); an item handed back after a
 * lost ack is re-acked, never posted twice; a target that does not resolve
 * is acked `failed` with the reason; the daemon does nothing when the switch
 * is off or nobody is signed in; the client calls /v1/outbox with the cloud
 * token.
 */
import { test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveSession } from "../src/store/cloud.ts";
import { composeText, runOutbox, settle, outboxActive, setOutboxEnabled, cloudOutbox, readLedger, type OutboxDeps, type OutboxItem, type AckStatus } from "../src/core/outbox.ts";
import type { QueuedPost } from "../src/store/queue.ts";
import type { Account } from "../src/net/types.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myna-outbox-"));
  process.env.MYNA_HOME = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MYNA_HOME;
});

const account = (id: string): Account => ({ id, network: id.split(":")[0], handle: id.split(":")[1] ?? id, creds: {}, addedAt: "2026-12-01T00:00:00Z" }) as unknown as Account;

const item = (id: string, extra: Partial<OutboxItem> = {}): OutboxItem => ({
  id,
  app: "bot.seo",
  text: "New post",
  url: "https://example.com/p/1",
  targets: null,
  not_before: null,
  created_at: "2026-12-12T00:00:00Z",
  ...extra,
});

const queued = (id: string, status: QueuedPost["status"], target = "bluesky:me"): QueuedPost => ({
  id,
  createdAt: "2026-12-12T00:00:00Z",
  scheduledFor: "2026-12-12T04:00:00Z",
  targets: [target],
  text: "x",
  status,
});

function fakes(options: { items?: OutboxItem[][]; queue?: QueuedPost[]; immediate?: boolean; targets?: (spec: string) => Account[] } = {}) {
  const acks: Array<{ id: string; status: AckStatus; error?: string }> = [];
  const posted: Array<{ accounts: string[]; text: string }> = [];
  const pulls = [...(options.items ?? [])];
  const queue = options.queue ?? [];
  let n = 0;
  const deps: OutboxDeps = {
    pull: async () => pulls.shift() ?? [],
    ack: async (id, status, error) => {
      acks.push({ id, status, ...(error ? { error } : {}) });
    },
    async post(accounts, text) {
      posted.push({ accounts: accounts.map((a) => a.id), text });
      if (options.immediate) {
        return { results: Object.assign(accounts.map((a) => ({ account: a, ok: true, posts: [] })), { hooks: [] }), queued: [], skipped: [] } as never;
      }
      const entries = accounts.map((a) => queued(`q${++n}`, "pending", a.id));
      queue.push(...entries);
      return { results: Object.assign([], { hooks: [] }), queued: entries, skipped: [] } as never;
    },
    targets: options.targets ?? ((spec) => spec.split(",").map((part) => account(part.includes(":") ? part : `${part}:me`))),
    queue: () => queue,
    defaultTargets: () => "bluesky,mastodon",
  };
  return { deps, acks, posted, queue };
}

test("the URL goes last, on a line of its own, and is never doubled when the text carries it", () => {
  expect(composeText({ text: "Read this", url: "https://a.example/x" })).toBe("Read this\n\nhttps://a.example/x");
  expect(composeText({ text: "Read https://a.example/x today", url: "https://a.example/x" })).toBe("Read https://a.example/x today");
  expect(composeText({ text: "New report\nhttps://a.example/x", url: "https://a.example/x" })).toBe("New report\nhttps://a.example/x");
  expect(composeText({ text: "  just text  ", url: null })).toBe("just text");
  expect(composeText({ text: "https://a.example/x", url: "https://a.example/x" })).toBe("https://a.example/x");
});

test("an item becomes queue entries, acked queued, then posted once one went out", async () => {
  const { deps, acks, posted, queue } = fakes({ items: [[item("a1", { targets: "bluesky" })]] });
  const first = await runOutbox({ deps });
  expect(posted).toEqual([{ accounts: ["bluesky:me"], text: "New post\n\nhttps://example.com/p/1" }]);
  expect(acks).toEqual([{ id: "a1", status: "queued" }]);
  expect(first.queued).toEqual(["a1"]);
  expect(readLedger().items.a1).toMatchObject({ app: "bot.seo", queueIds: ["q1"], acked: "queued" });

  // Still waiting in the pacer: nothing to say.
  const second = await runOutbox({ deps });
  expect(second.idle).toBe(true);
  expect(acks).toHaveLength(1);

  queue[0].status = "sent";
  await runOutbox({ deps });
  expect(acks[1]).toEqual({ id: "a1", status: "posted" });
  expect(readLedger().items.a1.acked).toBe("posted");

  // Finished: never reported again.
  await runOutbox({ deps });
  expect(acks).toHaveLength(2);
});

test("no targets named means the person's default; a failed queue entry makes the item failed", async () => {
  const { deps, acks, posted, queue } = fakes({ items: [[item("d1")]] });
  await runOutbox({ deps });
  expect(posted[0].accounts).toEqual(["bluesky:me", "mastodon:me"]);
  queue[0].status = "failed";
  queue[0].lastError = "401 from bluesky";
  queue[1].status = "cancelled";
  await runOutbox({ deps });
  expect(acks[1].status).toBe("failed");
  expect(acks[1].error).toContain("401 from bluesky");
});

test("posted at once when the slot was free", async () => {
  const { deps, acks } = fakes({ items: [[item("n1", { targets: "bluesky" })]], immediate: true });
  await runOutbox({ deps });
  expect(acks).toEqual([{ id: "n1", status: "posted" }]);
});

test("an item handed back after a lost ack is re-acked, never posted twice", async () => {
  const { deps, acks, posted } = fakes({ items: [[item("r1", { targets: "bluesky" })], [item("r1", { targets: "bluesky" })]] });
  const failingOnce = { ...deps, ack: async () => { throw new Error("socket hang up"); } };
  await runOutbox({ deps: failingOnce });
  expect(posted).toHaveLength(1);
  expect(readLedger().items.r1.acked).toBeUndefined();

  await runOutbox({ deps });
  expect(posted).toHaveLength(1);
  // Step 1 re-acks from the ledger; the second delivery is acked again, not posted.
  expect(acks.every((entry) => entry.id === "r1" && entry.status === "queued")).toBe(true);
  expect(acks.length).toBeGreaterThanOrEqual(1);
});

test("a target that does not resolve is failed with the reason, and nothing is posted", async () => {
  const { deps, acks, posted } = fakes({
    items: [[item("t1", { targets: "myspace" })]],
    targets: () => {
      throw new Error('No connected account matches "myspace".');
    },
  });
  await runOutbox({ deps });
  expect(posted).toHaveLength(0);
  expect(acks).toEqual([{ id: "t1", status: "failed", error: 'No connected account matches "myspace".' }]);
});

test("settle: waiting while any entry is pending; a removed entry counts as cancelled", () => {
  const entry = { app: null, queueIds: ["q1", "q2"], sentNow: 0, failedNow: [], at: "2026-12-12T00:00:00Z" };
  expect(settle(entry, [queued("q1", "sent"), queued("q2", "pending")])).toBeNull();
  expect(settle(entry, [queued("q1", "sent")])).toMatchObject({ status: "posted", error: "q2: cancelled" });
  expect(settle(entry, [])).toMatchObject({ status: "failed" });
});

test("the daemon's switch: on by default, off by setting, and idle until signed in", () => {
  expect(outboxActive()).toEqual({ ok: false, reason: "not signed in to myna cloud" });
  saveSession({ server: "https://mynaposter.com/api", email: "a@example.com", token: "tok", since: "2026-12-12T00:00:00Z" });
  expect(outboxActive()).toEqual({ ok: true });
  setOutboxEnabled(false);
  expect(outboxActive().ok).toBe(false);
  setOutboxEnabled(true);
  expect(outboxActive().ok).toBe(true);
});

const seen: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    seen.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.get("authorization"), body: await request.text() });
    if (url.pathname.endsWith("/ack")) return Response.json({ ok: true, id: "x", status: "queued", error: null });
    return Response.json({ ok: true, items: [item("c1")], claim_minutes: 10 });
  },
});
afterAll(() => server.stop(true));

test("the client pulls /v1/outbox and acks with the cloud token", async () => {
  seen.length = 0;
  saveSession({ server: `http://127.0.0.1:${server.port}`, email: "a@example.com", token: "cloud-token", since: "2026-12-12T00:00:00Z" });
  const items = await cloudOutbox.pull(5);
  expect(items.map((entry) => entry.id)).toEqual(["c1"]);
  await cloudOutbox.ack("c1", "failed", "nope");
  expect(seen[0]).toMatchObject({ method: "GET", path: "/v1/outbox?limit=5", auth: "Bearer cloud-token" });
  expect(seen[1]).toMatchObject({ method: "POST", path: "/v1/outbox/c1/ack", auth: "Bearer cloud-token" });
  expect(JSON.parse(seen[1].body)).toEqual({ status: "failed", error: "nope" });
});
