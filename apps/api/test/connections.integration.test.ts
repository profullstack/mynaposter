/**
 * Hosted connections end to end against a real Postgres. Skipped unless
 * DATABASE_URL is set, like the other integration tests here.
 *
 * What has to hold: nothing connects or posts while the vault is locked; the
 * passphrase and only the passphrase (or the recovery key) unlocks it; the
 * sealed credentials open only for their own user and connection; posting goes
 * through the adapter with the unsealed credentials and is logged; the daily
 * limit bites; disconnecting deletes the row; the MCP tools never return a
 * credential.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { migrate, closeDatabase, hasDatabase, db } from "../src/db/index.ts";
import * as connections from "../src/connections.ts";
import { handleMcp } from "../src/mcp.ts";

const enabled = hasDatabase();
const it = enabled ? test : test.skip;

const userId = randomUUID();
const otherId = randomUUID();
const PASS = "correct horse battery staple";

// The network checks a pasted app password; this stands in for Bluesky's.
const fakeLogin = async (_network: unknown, input: Record<string, string>) => {
  if (input.password !== "app-pass-1234") throw new Error("Invalid identifier or password");
  return { handle: input.handle, displayName: "Test", creds: { handle: input.handle, password: input.password }, meta: {} };
};

beforeAll(async () => {
  if (!enabled) return;
  await migrate();
  for (const id of [userId, otherId]) await db()`INSERT INTO users (id, email) VALUES (${id}, ${`${id}@example.test`})`;
});

afterAll(async () => {
  if (!enabled) return;
  await db()`DELETE FROM users WHERE id IN (${userId}, ${otherId})`;
  connections.unlocks.lockAll();
  await closeDatabase();
});

it("connect, post, lock, unlock and disconnect", async () => {
  // No vault yet: nothing connects.
  await expect(connections.connect(userId, "bluesky", { handle: "a.test", password: "app-pass-1234" }, fakeLogin)).rejects.toThrow(/locked/);
  expect(await connections.vaultStatus(userId)).toEqual({ exists: false, unlocked: false, expiresAt: null });

  await expect(connections.createVault(userId, "short")).rejects.toThrow(/at least/);
  const made = await connections.createVault(userId, PASS, "8h");
  expect(made.unlocked).toBe(true);
  expect(made.recoveryKey.length).toBeGreaterThan(20);
  await expect(connections.createVault(userId, PASS)).rejects.toThrow(/already/);

  // The network refuses a bad password, and the refusal is passed on.
  await expect(connections.connect(userId, "bluesky", { handle: "a.test", password: "wrong" }, fakeLogin)).rejects.toThrow(/refused/);
  await expect(connections.connect(userId, "nope", {}, fakeLogin)).rejects.toThrow(/cannot connect/);
  const conn = await connections.connect(userId, "bluesky", { handle: "a.test", password: "app-pass-1234" }, fakeLogin);
  expect(conn).toMatchObject({ network: "bluesky", handle: "a.test" });
  expect(JSON.stringify(conn)).not.toContain("app-pass-1234");

  // Stored sealed: the row holds no plaintext.
  const [row] = await db()<{ creds: unknown }[]>`SELECT creds FROM hosted_connections WHERE id = ${conn.id}`;
  expect(JSON.stringify(row!.creds)).not.toContain("app-pass-1234");

  // Reconnecting the same handle updates the one row.
  const again = await connections.connect(userId, "bluesky", { handle: "a.test", password: "app-pass-1234" }, fakeLogin);
  expect(again.id).toBe(conn.id);

  // Posting unseals the credentials for the adapter and logs the result.
  const sent: unknown[] = [];
  const results = await connections.postNow(userId, { accounts: ["bluesky"], text: "hello from a test" }, async (account, post) => {
    sent.push({ creds: account.creds, text: post.text });
    return { ok: true, first: { id: "at://x/1", url: "https://bsky.app/profile/a.test/post/1" } };
  });
  expect(results).toEqual([{ account: "bluesky:a.test", ok: true, url: "https://bsky.app/profile/a.test/post/1", id: "at://x/1", error: null }]);
  expect(sent).toEqual([{ creds: { handle: "a.test", password: "app-pass-1234" }, text: "hello from a test" }]);
  await expect(connections.postNow(userId, { accounts: ["mastodon"], text: "x" })).rejects.toThrow(/No connected account/);

  // Another user's key cannot open this user's row (the seal is bound to user and connection).
  await connections.createVault(otherId, PASS);
  const otherKey = connections.unlocks.get(otherId)!;
  const [stored] = await db()<{ creds: never }[]>`SELECT creds FROM hosted_connections WHERE id = ${conn.id}`;
  await expect(connections.sealer.unsealSecrets(otherKey, stored!.creds, otherId, `connection:${conn.id}`)).rejects.toThrow();
  const ownKey = connections.unlocks.get(userId)!;
  await expect(connections.sealer.unsealSecrets(ownKey, stored!.creds, userId, "connection:hc_other")).rejects.toThrow();

  // Locked: no posting, and the error carries the unlock link.
  connections.lockVault(userId);
  await expect(connections.postNow(userId, { accounts: ["bluesky"], text: "x" })).rejects.toThrow(/mynaposter\.com\/dashboard/);
  await expect(connections.unlockVault(userId, { passphrase: "not the passphrase" })).rejects.toThrow(/does not open/);
  expect((await connections.unlockVault(userId, { passphrase: PASS })).unlocked).toBe(true);

  // The recovery key unlocks and sets a new passphrase; the old one stops working.
  connections.lockVault(userId);
  await connections.unlockVault(userId, { recoveryKey: made.recoveryKey, newPassphrase: "a brand new passphrase" });
  connections.lockVault(userId);
  await expect(connections.unlockVault(userId, { passphrase: PASS })).rejects.toThrow(/does not open/);
  await connections.unlockVault(userId, { passphrase: "a brand new passphrase" });

  // The daily limit.
  process.env.MYNA_HOSTED_POSTS_PER_DAY = "1";
  await expect(connections.postNow(userId, { accounts: ["bluesky"], text: "two" }, async () => ({ ok: true, first: { id: "2" } }))).rejects.toThrow(/posts a day/);
  delete process.env.MYNA_HOSTED_POSTS_PER_DAY;

  // Through MCP: listed without secrets.
  const reply = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "myna_connections", arguments: {} } }, { canCall: false, user: { id: userId, email: "x@example.test" } })) as {
    result: { content: { text: string }[] };
  };
  const text = reply.result.content[0]!.text;
  expect(text).toContain("bluesky:a.test");
  expect(text).not.toContain("app-pass-1234");

  expect(await connections.disconnect(otherId, conn.id)).toBe(false);
  expect(await connections.disconnect(userId, conn.id)).toBe(true);
  expect(await connections.listConnections(userId)).toEqual([]);
});
