/**
 * A post that comes due is sent even when the queue behind it is full: one
 * booking every gap, out to the horizon. The posts booked after it were paced
 * behind it and must not push it to the back of the line.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDuePosts } from "../src/core/scheduler.ts";
import { enqueue, listQueue } from "../src/store/queue.ts";
import { resetAccountCache, saveAccount } from "../src/store/accounts.ts";
import { registerNetwork, unregisterNetwork } from "../src/net/registry.ts";
import { loadSettings } from "../src/store/settings.ts";
import { pacingRules } from "../src/core/pacing.ts";
import { NO_CAPS, type Account, type Network } from "../src/net/types.ts";

let dir = "";
const sent: string[] = [];

const net: Network = {
  id: "slotnet",
  name: "slotnet",
  category: "minor",
  blurb: "Test double.",
  auth: { kind: "token", fields: [] },
  caps: { ...NO_CAPS },
  async login() {
    throw new Error("not used");
  },
  async post(_account, input) {
    sent.push(input.text);
    return { id: String(sent.length), url: `https://slotnet/${sent.length}` };
  },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myna-slot-"));
  process.env.MYNA_HOME = dir;
  sent.length = 0;
  resetAccountCache();
  registerNetwork(net);
  saveAccount({ id: "slotnet:me", network: "slotnet", handle: "me", addedAt: new Date().toISOString(), creds: {}, meta: {} } as Account);
});

afterEach(() => {
  unregisterNetwork("slotnet");
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MYNA_HOME;
  resetAccountCache();
});

test("a due post is sent when every later slot of the queue is booked", async () => {
  const gap = pacingRules(loadSettings().pacing).minGapMs;
  expect(gap).toBeGreaterThan(0);
  const now = Date.now();
  const due = enqueue({ scheduledFor: new Date(now - 30_000).toISOString(), targets: ["slotnet:me"], text: "the one that is due" });
  for (let slot = 1; slot <= 11; slot++) {
    enqueue({ scheduledFor: new Date(now - 30_000 + slot * gap).toISOString(), targets: ["slotnet:me"], text: `later post ${slot}` });
  }

  await runDuePosts(new Date(now));

  expect(sent).toEqual(["the one that is due"]);
  expect(listQueue().find((item) => item.id === due.id)?.status).toBe("sent");
  expect(listQueue().filter((item) => item.status === "pending")).toHaveLength(11);
});

test("the next post still waits out the gap after the one just sent", async () => {
  const gap = pacingRules(loadSettings().pacing).minGapMs;
  const now = Date.now();
  enqueue({ scheduledFor: new Date(now - 30_000).toISOString(), targets: ["slotnet:me"], text: "first" });
  const second = enqueue({ scheduledFor: new Date(now - 10_000).toISOString(), targets: ["slotnet:me"], text: "second" });

  await runDuePosts(new Date(now));

  expect(sent).toEqual(["first"]);
  const held = listQueue().find((item) => item.id === second.id);
  expect(held?.status).toBe("pending");
  expect(new Date(held?.scheduledFor ?? 0).getTime()).toBe(now + gap);
});
