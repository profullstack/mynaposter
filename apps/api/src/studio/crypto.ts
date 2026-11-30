/**
 * Secrets at rest for Myna Studio: channel credentials and the c0mpute key a
 * person signed in with are sealed with AES-256-GCM under MYNA_STUDIO_KEY
 * (64 hex characters). Short-lived values the browser carries (the OAuth state
 * cookie) are signed with an HMAC under a key derived from the same secret.
 *
 * No key, no studio: the routes answer 503 rather than storing a credential in
 * the clear.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function studioKey(env: Record<string, string | undefined> = process.env): Buffer | null {
  const raw = (env.MYNA_STUDIO_KEY ?? "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
  return Buffer.from(raw, "hex");
}

/** `v1.<iv>.<tag>.<ciphertext>`, base64url parts. */
export function seal(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

export function unseal(sealed: string, key: Buffer): string {
  const [version, iv, tag, body] = String(sealed).split(".");
  if (version !== "v1" || !iv || !tag || body === undefined) throw new Error("Not a sealed value.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}

function macKey(key: Buffer): Buffer {
  return createHash("sha256").update("myna-studio-mac:").update(key).digest();
}

/** `<payload base64url>.<mac>`: tamper-evident, not secret. */
export function sign(payload: unknown, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", macKey(key)).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verify<T>(signed: string, key: Buffer): T | null {
  const [body, mac] = String(signed ?? "").split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", macKey(key)).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export const randomId = (bytes = 12) => randomBytes(bytes).toString("base64url");
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** PKCE S256: a verifier and its challenge. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
