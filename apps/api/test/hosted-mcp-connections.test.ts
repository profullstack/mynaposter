/**
 * The hosted MCP's connection tools without a database: what a ChatGPT
 * connector is offered, and that connecting is a link, never a secret in chat.
 */
import { test, expect } from "bun:test";
import { handleMcp } from "../src/mcp.ts";

const user = { id: "11111111-1111-1111-1111-111111111111", email: "someone@example.com" };
const call = async (name: string, args: Record<string, unknown> = {}) =>
  ((await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { canCall: false, user })) as {
    result: { content: { text: string }[]; isError?: boolean };
  }).result;

test("a ChatGPT connector does not get the credit checkout, everyone else does; connection tools are there for both", async () => {
  const list = async (chatgpt: boolean) =>
    ((await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { canCall: false, user, chatgpt })) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  const chat = await list(true);
  const other = await list(false);
  expect(chat).not.toContain("myna_buy_credits");
  expect(other).toContain("myna_buy_credits");
  for (const name of ["myna_connections", "myna_connect_account", "myna_disconnect_account", "myna_post_now"]) {
    expect(chat).toContain(name);
    expect(other).toContain(name);
  }
  const refused = (await handleMcp(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "myna_buy_credits", arguments: {} } },
    { canCall: false, user, chatgpt: true },
  )) as { result: { isError?: boolean } };
  expect(refused.result.isError).toBe(true);
});

test("myna_connect_account hands out a link and never asks for the secret itself", async () => {
  const body = JSON.parse((await call("myna_connect_account", { network: "bluesky" })).content[0]!.text);
  expect(body.url).toBe("https://mynaposter.com/dashboard?connect=bluesky#connections");
  expect(body.needs.length).toBeGreaterThan(0);
  const unknown = JSON.parse((await call("myna_connect_account", { network: "myspace" })).content[0]!.text);
  expect(unknown.error).toContain("cannot be connected");
});

test("the instructions tell the assistant to keep credentials out of chat and confirm before posting", async () => {
  const init = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize" }, { canCall: false, user })) as { result: { instructions: string } };
  expect(init.result.instructions).toContain("never ask for passwords or tokens in chat");
  expect(init.result.instructions).toContain("myna_post_now");
});
