/**
 * The channels a Studio workspace can connect, and how.
 *
 * Studio reuses myna's network adapters as they are: the same `login` that
 * checks credentials in the terminal checks them here, and the same `post`
 * sends. What differs is the sign-in: in a browser on a shared server there is
 * no loopback redirect and no terminal to ask, so v1 offers the networks that
 * take a pasted token, an app password or a webhook. A network whose only way
 * in is its own OAuth app (LinkedIn, Threads, Instagram, YouTube, X) needs an
 * app registered per network for the hosted studio, and is not offered yet.
 *
 * Fields are the adapter's own keys; `fields` here picks the ones that make
 * sense pasted into a form (Mastodon's token, never its browser flow).
 */
import { getNetwork, type CredentialField, type Network } from "@profullstack/myna-core";

interface StudioNetwork {
  id: string;
  /** Adapter field keys to ask for, in order. Others the adapter knows are left empty. */
  fields: string[];
  /** One line on where the value comes from. */
  how: string;
}

const CATALOG: StudioNetwork[] = [
  { id: "bluesky", fields: ["handle", "password"], how: "Your handle and an app password from Settings, Privacy and security, App passwords." },
  { id: "mastodon", fields: ["instance", "token"], how: "Preferences, Development, New application (read and write scopes), then copy Your access token." },
  { id: "misskey", fields: ["instance", "token"], how: "Settings, API, Generate access token with note writing allowed." },
  { id: "pixelfed", fields: ["instance", "token"], how: "Settings, Applications, Personal access tokens." },
  { id: "lemmy", fields: ["instance", "username", "password", "community"], how: "Your Lemmy login and the community to post in." },
  { id: "nostr", fields: ["nsec", "relays"], how: "Your nsec and the relays to publish to, comma separated." },
  { id: "telegram", fields: ["token", "chatId"], how: "A bot token from @BotFather and the channel or chat id it posts to." },
  { id: "discord", fields: ["webhook"], how: "Channel settings, Integrations, Webhooks, Copy webhook URL." },
  { id: "slack", fields: ["token", "channel"], how: "A bot token with chat:write and the channel id." },
  { id: "matrix", fields: ["homeserver", "username", "password", "room"], how: "Your homeserver, login and the room id." },
  { id: "mattermost", fields: ["server", "token", "channelId"], how: "A personal access token and the channel id." },
  { id: "devto", fields: ["apiKey"], how: "dev.to Settings, Extensions, DEV Community API Keys." },
  { id: "hashnode", fields: ["token", "publicationId"], how: "Hashnode Developer settings, Personal access token." },
  { id: "ghost", fields: ["url", "adminApiKey"], how: "Ghost Admin, Integrations, Add custom integration." },
  { id: "wordpress", fields: ["url", "username", "password"], how: "Your site URL, user and an application password." },
  { id: "microblog", fields: ["token"], how: "Micro.blog Account, App tokens." },
];

export interface StudioNetworkInfo {
  id: string;
  name: string;
  category: string;
  how: string;
  charLimit: number;
  mediaLimit: number;
  needsTitle: boolean;
  stats: boolean;
  fields: Array<Pick<CredentialField, "key" | "label" | "secret" | "optional" | "placeholder" | "help">>;
}

/** What the browser shows in "Add channel". */
export function studioNetworks(): StudioNetworkInfo[] {
  const out: StudioNetworkInfo[] = [];
  for (const entry of CATALOG) {
    const network = getNetwork(entry.id);
    if (!network) continue;
    const byKey = new Map(network.auth.fields.map((f) => [f.key, f]));
    out.push({
      id: network.id,
      name: network.name,
      category: network.category,
      how: entry.how,
      charLimit: network.caps.charLimit,
      mediaLimit: network.caps.mediaLimit,
      needsTitle: Boolean(network.caps.needsTitle),
      stats: typeof network.stats === "function",
      fields: entry.fields
        .map((key) => byKey.get(key))
        .filter((f): f is CredentialField => Boolean(f))
        .map((f) => ({ key: f.key, label: f.label, secret: f.secret, optional: f.optional, placeholder: f.placeholder, help: f.help })),
    });
  }
  return out;
}

export function studioNetwork(id: string): { network: Network; fields: string[] } | null {
  const entry = CATALOG.find((e) => e.id === id);
  const network = entry ? getNetwork(entry.id) : undefined;
  return entry && network ? { network, fields: entry.fields } : null;
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/**
 * Refuse a value that would make the server call somewhere private: an
 * instance or webhook on localhost, a private address, a bare hostname that
 * only resolves inside the container network, or plain http. Applied to every
 * field that looks like a URL or a host before an adapter sees it.
 *
 * A hostname that later resolves to a private address (DNS rebinding) is not
 * caught here; the adapters only ever speak the network's public API, and the
 * container has no credentials worth reaching on its private network.
 */
export function publicUrlProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(v);
  const looksLikeHost = !looksLikeUrl && /^[a-z0-9.-]+(:\d+)?(\/.*)?$/i.test(v) && v.includes(".") && !v.includes("@");
  if (!looksLikeUrl && !looksLikeHost) return null;
  let url: URL;
  try {
    url = new URL(looksLikeUrl ? v : `https://${v}`);
  } catch {
    return "That address does not parse.";
  }
  if (url.protocol !== "https:") return "Use an https address.";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(".") && !host.includes(":")) return "Use a public address.";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return "Use a public address.";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && PRIVATE_V4.some((re) => re.test(host))) return "Use a public address.";
  if (host.includes(":") && (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host === "::")) return "Use a public address.";
  return null;
}
