/**
 * A text message through Telnyx.
 *
 * One POST to the messaging API with a bearer key. The `from` number has to be
 * on a messaging profile at Telnyx; the API says so in its own words when it
 * is not, and those words are what the caller sees.
 */
export interface SmsConfig {
  apiKey: string;
  /** E.164, +14085550100. */
  from: string;
}

export interface SmsResult {
  id: string;
  to: string;
  /** Segments Telnyx will bill, when it says. */
  parts: number | null;
}

export const TELNYX_MESSAGES_URL = "https://api.telnyx.com/v2/messages";

/** A number as Telnyx wants it: digits with a leading +, US ten-digit numbers assumed +1. */
export function e164(value: string): string {
  const digits = value.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return `+${digits.slice(1).replace(/\D/g, "")}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return `+${digits}`;
}

/**
 * Texts about crypto never go out over Telnyx. Telnyx compliance (2026-12-21)
 * flagged a text that named a crypto product and threatened to block the
 * account; carriers treat crypto as restricted content on toll-free and 10DLC.
 * The check is on the words and errs toward blocking.
 */
const CRYPTO_WORDS =
  /\b(crypto(s|currency|currencies|coins?)?|coin\s?pay\w*|[a-z]*coins?|btc|ethereum|eth|usd[ct]|tether|solana|doge|monero|xmr|xrp|matic|satoshis?|block\s?chains?|on[- ]?chain|web3|defi|nfts?|wallets?|seed\s+phrases?|airdrops?|staking|hodl\w*|relayers?|coinbase|binance|metamask|x402|b1dz)\b/i;

/** The crypto term a text mentions, or null when it mentions none. */
export function cryptoMention(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = CRYPTO_WORDS.exec(text.replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, ""));
  return match ? match[0].toLowerCase() : null;
}

export async function sendSms(config: SmsConfig, to: string, text: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<SmsResult> {
  const term = cryptoMention(text);
  if (term) throw new Error(`Not sent: texts that mention crypto ("${term}") are not allowed over Telnyx.`);
  const fetcher = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  try {
    const response = await fetcher(TELNYX_MESSAGES_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ from: e164(config.from), to: e164(to), text }),
      signal: controller.signal,
    });
    const body = (await response.json().catch(() => ({}))) as { data?: { id?: string; parts?: number }; errors?: Array<{ title?: string; detail?: string }> };
    if (!response.ok) {
      const why = (body.errors ?? []).map((error) => [error.title, error.detail].filter(Boolean).join(": ")).join("; ");
      throw new Error(`Telnyx answered ${response.status}${why ? `: ${why}` : ""}`);
    }
    return { id: body.data?.id ?? "", to: e164(to), parts: typeof body.data?.parts === "number" ? body.data.parts : null };
  } catch (error) {
    if ((error as Error).name === "AbortError") throw new Error("Telnyx did not answer in time.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
