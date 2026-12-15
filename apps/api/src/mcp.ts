/**
 * MCP over HTTP.
 *
 * The stdio server suits an assistant that can launch a subprocess. This is for
 * the ones that cannot — a hosted agent, something in a browser, anything that
 * only has a URL. It serves the same tool table as `packages/mcp`, imported
 * rather than restated, so the two transports cannot offer different things.
 *
 * The transport is one JSON-RPC message per POST, which is the subset of
 * streamable HTTP that request/response tools need. There is no long-lived
 * stream because nothing here streams: every tool answers once.
 */
import { VERSION } from "@profullstack/myna-core";
import { TOOLS, callTool } from "@profullstack/myna-mcp/tools";
import { callHostedTool, hostedToolList, type HostedUser } from "./hosted-mcp.ts";

const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const ok = (id: JsonRpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

const fail = (id: JsonRpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  id,
  error: { code, message },
});

/**
 * Who is calling. canCall: an operator (the instance's own posting tools).
 * Anyone else signed in (`user`) gets the hosted tools for their own account
 * (hosted-mcp.ts); with neither, tools/call is refused.
 */
export interface McpCaller {
  canCall: boolean;
  user?: HostedUser | null;
  /** A ChatGPT connector: no credit checkout tool (OpenAI bars selling digital goods in apps). */
  chatgpt?: boolean;
}

const HOSTED_INSTRUCTIONS =
  "myna writes social media posts. myna_analyze_site reads a product's website into a brief; myna_write_posts " +
  "writes ready-to-post variations shaped for a network; myna_suggest_places lists places a project could be posted; " +
  "myna_save_handoff saves a draft as a hand-off card (a private link to copy the text, open the network and mark it done). " +
  "To post for the user, they connect their own accounts on mynaposter.com (myna_connect_account gives the link; never ask " +
  "for passwords or tokens in chat). myna_connections lists what is connected and whether their key vault is unlocked; " +
  "myna_post_now publishes immediately to the accounts named and several networks cannot delete afterwards, so show the " +
  "final text and get the user's go-ahead first. The three AI tools cost 1 credit each; posting is free within a daily limit; " +
  "myna_account shows the balance.";

/**
 * Handle one JSON-RPC message.
 * Returns null for a notification, which by the spec gets no reply at all.
 */
export async function handleMcp(message: JsonRpcRequest, caller: McpCaller = { canCall: true }): Promise<object | null> {
  const { id = null, method, params = {} } = message ?? ({} as JsonRpcRequest);

  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "myna", version: VERSION },
        instructions: !caller.canCall && caller.user ? HOSTED_INSTRUCTIONS :
          "myna posts to social networks. Call myna_accounts first to see what is connected; " +
          "posting to an account that is not connected will fail. myna_post publishes immediately " +
          "and several networks cannot delete afterwards, so confirm wording with the user and use " +
          "myna_preview or dry_run when unsure. myna also submits products to software directories, " +
          "which is a different act from posting: a listing is a product entry, it is reviewed by a " +
          "person, and myna_directory_preview shows what would be sent before myna_directory_submit " +
          "sends it.",
      });

    // Notifications carry no id and expect no response.
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return ok(id, {});

    case "tools/list":
      // resultType, ttlMs and cacheScope: Claude Code's client rejects a list without all three.
      if (!caller.canCall && caller.user) return ok(id, { tools: hostedToolList({ chatgpt: caller.chatgpt }), resultType: "complete", ttlMs: 300_000, cacheScope: "public" });
      return ok(id, { tools: TOOLS, resultType: "complete", ttlMs: 300_000, cacheScope: "public" });

    case "tools/call": {
      const name = String(params.name ?? "");
      if (!name) return fail(id, -32602, "tools/call needs a tool name");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (!caller.canCall) {
        if (caller.user) return ok(id, await callHostedTool(caller.user, name, args, { chatgpt: caller.chatgpt }));
        return ok(id, { content: [{ type: "text", text: "Sign in to use myna's tools." }], isError: true });
      }
      return ok(id, await callTool(name, args));
    }

    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

/** A whole POST body, which may be one message or a batch. */
export async function handleMcpBody(body: unknown, caller: McpCaller = { canCall: true }): Promise<object | object[] | null> {
  if (Array.isArray(body)) {
    const replies = await Promise.all(body.map((message) => handleMcp(message as JsonRpcRequest, caller)));
    const answered = replies.filter((reply): reply is object => reply !== null);
    return answered.length ? answered : null;
  }
  return handleMcp(body as JsonRpcRequest, caller);
}
