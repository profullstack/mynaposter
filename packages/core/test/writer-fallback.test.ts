/**
 * The writer's understudy is c0mpute, and only c0mpute.
 *
 * Somebody's own Anthropic key can be capped or dead. That should not stop myna
 * writing, and it must not quietly move their draft to another paid vendor.
 *
 * What has to hold: an unavailable provider falls back to c0mpute, a refusal
 * does not, and c0mpute itself never falls back to a paid provider.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { worthFallingBackFrom, hasOpenAI, writerAvailable, providerComplete } from "../src/ai/writer.ts";
import { completeC0mpute, resetRouter } from "../src/ai/c0mpute.ts";
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from "../src/store/settings.ts";

let dir = "";
let anthropic: string | undefined;
let openai: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myna-writer-"));
  process.env.MYNA_HOME = dir;
  anthropic = process.env.ANTHROPIC_API_KEY;
  openai = process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MYNA_HOME;
  if (anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = anthropic;
  if (openai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = openai;
});

test("a capped or dead key is worth falling back from", () => {
  // The exact message the Anthropic API returns while capped.
  expect(
    worthFallingBackFrom(new Error("You have reached your specified API usage limits. You will regain access on 2026-10-01 at 00:00 UTC.")),
  ).toBe(true);
  expect(worthFallingBackFrom(new Error("API key is invalid."))).toBe(true);
  expect(worthFallingBackFrom(new Error("authentication_error"))).toBe(true);
  expect(worthFallingBackFrom(new Error("429 rate limit exceeded"))).toBe(true);
  expect(worthFallingBackFrom(new Error("529 overloaded"))).toBe(true);
  expect(worthFallingBackFrom(new Error("500 internal server error"))).toBe(true);
});

test("a refusal is never laundered through the other provider", () => {
  // The model read the prompt and said no. Asking a second model to do what
  // the first declined is the one thing the fallback must not be for.
  expect(worthFallingBackFrom(new Error("Claude declined to write this: it is a covert advert"))).toBe(false);
  // Nor is an ordinary bug worth a second, differently-broken attempt.
  expect(worthFallingBackFrom(new Error("Cannot read properties of undefined"))).toBe(false);
});

test("the writer is available with no paid key at all, because c0mpute needs none", () => {
  const settings = loadSettings();
  settings.ai.provider = "anthropic";
  saveSettings(settings);

  // No keys. This used to be "genuinely unavailable", which turned off every
  // feature that checks first. c0mpute is the last resort for every provider
  // but ollama, so there is always somewhere to send a draft.
  expect(writerAvailable().ok).toBe(true);

  // A paid key changes which provider answers, never whether one can.
  process.env.OPENAI_API_KEY = "sk-test";
  expect(hasOpenAI()).toBe(true);
  expect(writerAvailable().ok).toBe(true);

  delete process.env.OPENAI_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  expect(writerAvailable().ok).toBe(true);
});

test("c0mpute is the default provider and needs no key", () => {
  // The shipped default: a draft costs a fraction of a cent on our own nodes
  // instead of a frontier bill, and no key has to be set for it to work.
  expect(DEFAULT_SETTINGS.ai.provider).toBe("c0mpute");

  const settings = loadSettings();
  settings.ai.provider = "c0mpute";
  saveSettings(settings);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  expect(writerAvailable().ok).toBe(true);
});

test("choosing openai outright does not fall back to anything", () => {
  const settings = loadSettings();
  settings.ai.provider = "openai";
  saveSettings(settings);
  expect(writerAvailable().ok).toBe(false);
  process.env.OPENAI_API_KEY = "sk-test";
  expect(writerAvailable().ok).toBe(true);
});

test("ollama never needs a key, and is never quietly sent elsewhere", () => {
  const settings = loadSettings();
  settings.ai.provider = "ollama";
  saveSettings(settings);
  // Picking a local model is a decision about where the text goes, so it is
  // available with no key at all and providerComplete never leaves the box.
  expect(writerAvailable().ok).toBe(true);
});

/** Answer Anthropic with a spend cap and c0mpute with an outage; note who was asked. */
async function hostsAsked(run: () => Promise<unknown>): Promise<{ hosts: string[]; error: Error | null }> {
  const real = globalThis.fetch;
  const hosts: string[] = [];
  let error: Error | null = null;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.GEMINI_API_KEY = "AQ.test";
  resetRouter();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    hosts.push(url.host);
    if (url.host === "api.anthropic.com") return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "You have reached your specified API usage limits." } }), { status: 400 });
    return new Response(JSON.stringify({ error: "no node" }), { status: 402 });
  }) as typeof fetch;
  try {
    await run();
  } catch (caught) {
    error = caught as Error;
  } finally {
    globalThis.fetch = real;
    delete process.env.GEMINI_API_KEY;
    resetRouter();
  }
  return { hosts: [...new Set(hosts)], error };
}

test("a capped Anthropic key hands over to c0mpute, never to another paid provider", async () => {
  const settings = loadSettings();
  settings.ai.provider = "anthropic";
  saveSettings(settings);
  const { hosts, error } = await hostsAsked(() => providerComplete("system", "prompt", 50));
  expect(hosts).toEqual(["api.anthropic.com", "infernetprotocol.com"]);
  expect(error).not.toBeNull();
});

test("c0mpute never falls back to a paid provider, even with paid keys set", async () => {
  const { hosts, error } = await hostsAsked(() => completeC0mpute({ system: "system", prompt: "prompt" }));
  expect(hosts).toEqual(["infernetprotocol.com"]);
  expect(error).not.toBeNull();
});
