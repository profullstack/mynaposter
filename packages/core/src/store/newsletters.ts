/**
 * Newsletters: the issues, who each one reached, and how a subscriber leaves.
 *
 * An issue is a Markdown body and a subject aimed at one contacts list. The
 * subscribers are that list, so `myna contacts` and `myna newsletter` see the
 * same people, and the permanent opt-out in contacts.json is the unsubscribe.
 *
 * The delivery ledger is per issue and per contact. A recipient is marked
 * `pending` before the SMTP conversation starts and `sent` once the server
 * takes it, so a send that dies half way resumes where it stopped, and one
 * that died mid-message leaves a `pending` that is never mailed again without
 * being asked (the server may have taken it; nobody knows).
 *
 * Each subscriber gets one random unsubscribe token, kept here and nowhere
 * else: the server that hosts the one-click link sees the token, never the
 * address behind it.
 */
import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "../util/json.ts";
import { NEWSLETTERS_FILE } from "../util/paths.ts";
import { slugify } from "../util/markdown.ts";

export type NewsletterStatus = "draft" | "scheduled" | "sending" | "sent";

/** A rendered HTML body for one layout arm in a multi-variant issue. */
export interface NewsletterEmailVariant {
  /** Stable id such as `editorial`, `brief`, or `signal`. */
  id: string;
  /** Human-readable name shown in send reports. */
  name: string;
  /** Trusted, inline-styled HTML fragment. The standard Myna footer is added after it. */
  html: string;
  /** Accessible plain-text alternative for this layout. */
  text: string;
}

export interface Newsletter {
  id: string;
  subject: string;
  /** Markdown. Sent as text and as HTML. */
  body: string;
  /** The contacts list it goes to. */
  list: string;
  status: NewsletterStatus;
  /** When the daemon sends it. Set means scheduled; a partial send resumes on its own. */
  scheduledFor: string | null;
  /**
   * The mail provider it goes out through: a `myna mail provider` id or an
   * SMTP server id (`--via`, or `--smtp` as before). The default when null.
   * The name is kept from when SMTP was the only door.
   */
  smtp: string | null;
  replyTo: string | null;
  /** Overrides settings.newsletter.address for this issue. */
  address: string | null;
  /** A second subject line: variants A/B test it against `subject`. */
  subjectB?: string | null;
  /** Full email-body layout variants. Mutually exclusive with subject/CTA variants. */
  emailVariants?: NewsletterEmailVariant[];
  /** The CTA set (settings.newsletter.ctaSets) each variant takes one call to action from; null is none. */
  ctaSet?: string | null;
  /**
   * The service the list has accounts at. Set, the footer says why they get
   * mail ("an account at <service>; our Terms say..."), not that they subscribed.
   */
  service?: string | null;
  /**
   * Where the issue went up on the web once it went out: account id → the
   * post. Written by `publishNewsletter`, so an issue is published once per
   * account however many daemon turns see it.
   */
  published?: Record<string, PublishedCopy>;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
}

export interface PublishedCopy {
  at: string;
  ok: boolean;
  url?: string;
  postId?: string;
  /** Why the last try failed; the daemon tries again on a later turn. */
  error?: string;
  attempts: number;
}

export type DeliveryState = "pending" | "sent" | "failed";

export interface Delivery {
  state: DeliveryState;
  at: string;
  to: string;
  messageId?: string;
  error?: string;
  /** A failure the provider said is worth another go (a 429, a 5xx): the next run tries it again on its own. */
  retryable?: boolean;
  /** The provider it went out through. */
  via?: string;
  /** The tracking msgId crawlproof reports events against. */
  msgId?: string;
  /** Which variant this person got, and what it was. */
  variant?: string;
  /** Email layout assigned to this person, when this is a layout experiment. */
  templateId?: string;
  templateName?: string;
  subjectKey?: string;
  cta?: string;
}

export interface NewslettersFile {
  newsletters: Newsletter[];
  /** newsletter id → contact id → what happened. */
  deliveries: Record<string, Record<string, Delivery>>;
  /** contact id → unsubscribe token. */
  tokens: Record<string, string>;
  /** The myna cloud inbox the hosted unsubscribe links point at. */
  inbox: { id: string; server: string } | null;
  /** The newest unsubscribe already pulled from myna cloud. */
  unsubscribesSince: string | null;
  /** The newest unsubscribe already pulled from crawlproof tracking. */
  trackingSince: string | null;
  /**
   * contact id → the newest unsubscribe or re-subscribe applied from either
   * source, with the time the source recorded it. A pulled event older than
   * this is stale and skipped, so a myna cloud re-subscribe is never undone by
   * an older crawlproof unsubscribe that arrives later, or the reverse.
   */
  optChanges: Record<string, OptChange>;
}

export interface OptChange {
  state: "unsubscribed" | "resubscribed";
  /** When the source recorded it (its own clock), ISO. */
  at: string;
  source: "cloud" | "crawlproof";
}

export function readNewsletters(): NewslettersFile {
  const file = readJson<Partial<NewslettersFile>>(NEWSLETTERS_FILE, {});
  return {
    newsletters: Array.isArray(file.newsletters) ? file.newsletters : [],
    deliveries: file.deliveries ?? {},
    tokens: file.tokens ?? {},
    inbox: file.inbox ?? null,
    unsubscribesSince: file.unsubscribesSince ?? null,
    trackingSince: file.trackingSince ?? null,
    optChanges: file.optChanges ?? {},
  };
}

export function writeNewsletters(file: NewslettersFile): void {
  writeJson(NEWSLETTERS_FILE, file);
}

/**
 * Whether an unsubscribe or re-subscribe pulled from a source is newer than
 * the last one applied for that contact; if so it is recorded, and the caller
 * applies it. Timestamps compare as instants, not strings.
 */
export function claimOptChange(contactId: string, change: OptChange): boolean {
  const file = readNewsletters();
  const last = file.optChanges[contactId];
  if (last && Date.parse(change.at) < Date.parse(last.at)) return false;
  file.optChanges[contactId] = change;
  writeNewsletters(file);
  return true;
}

/** One line: a subject or an address with a newline in it is a header injection. */
const oneLine = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

export interface NewsletterInput {
  subject: string;
  body: string;
  list: string;
  id?: string;
  scheduledFor?: string | null;
  smtp?: string | null;
  replyTo?: string | null;
  address?: string | null;
  subjectB?: string | null;
  emailVariants?: NewsletterEmailVariant[];
  ctaSet?: string | null;
  service?: string | null;
}

export function getNewsletter(id: string, file = readNewsletters()): Newsletter | undefined {
  return file.newsletters.find((entry) => entry.id === id) ?? file.newsletters.find((entry) => entry.id.startsWith(id));
}

export function requireNewsletter(id: string, file = readNewsletters()): Newsletter {
  const found = getNewsletter(id, file);
  if (!found) throw new Error(`No newsletter "${id}". myna newsletter list shows them.`);
  return found;
}

export function createNewsletter(input: NewsletterInput, file = readNewsletters()): Newsletter {
  const subject = oneLine(input.subject);
  if (!subject) throw new Error("A newsletter needs a subject.");
  if (!input.body.trim()) throw new Error("A newsletter needs a body.");
  const list = input.list.trim().toLowerCase();
  if (!list) throw new Error("A newsletter needs a list to go to.");
  const emailVariants = normalizeEmailVariants(input.emailVariants);
  if (emailVariants.length && (input.subjectB || input.ctaSet))
    throw new Error("Email-layout variants cannot be combined with subject or CTA variants.");
  const base = input.id ? slugify(input.id) : slugify(subject).slice(0, 40).replace(/-+$/, "") || "issue";
  let id = base;
  for (let n = 2; file.newsletters.some((entry) => entry.id === id); n++) id = `${base}-${n}`;
  const now = new Date().toISOString();
  const scheduledFor = input.scheduledFor ?? null;
  const newsletter: Newsletter = {
    id,
    subject,
    body: input.body,
    list,
    status: scheduledFor ? "scheduled" : "draft",
    scheduledFor,
    smtp: input.smtp ?? null,
    replyTo: input.replyTo ? oneLine(input.replyTo) : null,
    address: input.address ?? null,
    subjectB: input.subjectB ? oneLine(input.subjectB) || null : null,
    ...(emailVariants.length ? { emailVariants } : {}),
    ctaSet: input.ctaSet ?? null,
    service: input.service ? oneLine(input.service) || null : null,
    createdAt: now,
    updatedAt: now,
    sentAt: null,
  };
  file.newsletters.push(newsletter);
  writeNewsletters(file);
  return newsletter;
}

export type NewsletterPatch = Partial<Omit<NewsletterInput, "id">> & { draft?: boolean };

/** Validate operator-supplied layout HTML before it is saved into Myna's issue store. */
export function normalizeEmailVariants(value: unknown): NewsletterEmailVariant[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length < 2 || value.length > 4)
    throw new Error("Email variants must be an array of two to four layouts.");
  const seen = new Set<string>();
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object") throw new Error(`Email variant ${index + 1} is not an object.`);
    const variant = raw as Partial<NewsletterEmailVariant>;
    const id = typeof variant.id === "string" ? variant.id.trim().toLowerCase() : "";
    const name = typeof variant.name === "string" ? oneLine(variant.name).slice(0, 80) : "";
    const html = typeof variant.html === "string" ? variant.html : "";
    const text = typeof variant.text === "string" ? variant.text : "";
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || seen.has(id))
      throw new Error(`Email variant ${index + 1} needs a unique lowercase id.`);
    if (!name || !html.trim() || !text.trim() || html.length > 200_000 || text.length > 100_000)
      throw new Error(`Email variant ${id} needs a name, HTML (max 200 KB), and text (max 100 KB).`);
    if (/<\s*script\b|\son[a-z]+\s*=|javascript\s*:/i.test(html))
      throw new Error(`Email variant ${id} contains active or unsafe HTML.`);
    seen.add(id);
    return { id, name, html, text };
  });
}

export function editNewsletter(id: string, patch: NewsletterPatch, file = readNewsletters()): Newsletter {
  const newsletter = requireNewsletter(id, file);
  if (newsletter.status === "sent") throw new Error(`${newsletter.id} has been sent; it cannot change. myna newsletter create makes the next one.`);
  if (patch.subject !== undefined) {
    const subject = oneLine(patch.subject);
    if (!subject) throw new Error("A newsletter needs a subject.");
    newsletter.subject = subject;
  }
  if (patch.body !== undefined) {
    if (!patch.body.trim()) throw new Error("A newsletter needs a body.");
    newsletter.body = patch.body;
  }
  if (patch.list !== undefined) {
    if (newsletter.status === "sending") throw new Error(`${newsletter.id} is part way out to ${newsletter.list}; its list cannot change now.`);
    newsletter.list = patch.list.trim().toLowerCase();
  }
  if (patch.smtp !== undefined) newsletter.smtp = patch.smtp;
  if (patch.replyTo !== undefined) newsletter.replyTo = patch.replyTo ? oneLine(patch.replyTo) : null;
  if (patch.address !== undefined) newsletter.address = patch.address;
  if ((patch.subjectB !== undefined || patch.ctaSet !== undefined) && newsletter.status === "sending")
    throw new Error(`${newsletter.id} is part way out; changing its variants now would break the A/B test.`);
  if (patch.subjectB !== undefined) newsletter.subjectB = patch.subjectB ? oneLine(patch.subjectB) || null : null;
  if (patch.emailVariants !== undefined) {
    if (newsletter.status === "sending") throw new Error(`${newsletter.id} is part way out; changing its layouts now would break the experiment.`);
    const emailVariants = normalizeEmailVariants(patch.emailVariants);
    if (emailVariants.length && (newsletter.subjectB || newsletter.ctaSet))
      throw new Error("Email-layout variants cannot be combined with subject or CTA variants.");
    newsletter.emailVariants = emailVariants.length ? emailVariants : undefined;
  }
  if (patch.ctaSet !== undefined) newsletter.ctaSet = patch.ctaSet;
  if (patch.service !== undefined) newsletter.service = patch.service ? oneLine(patch.service) || null : null;
  if (patch.scheduledFor !== undefined) newsletter.scheduledFor = patch.scheduledFor;
  if (patch.draft) newsletter.scheduledFor = null;
  if (newsletter.status !== "sending") newsletter.status = newsletter.scheduledFor ? "scheduled" : "draft";
  newsletter.updatedAt = new Date().toISOString();
  writeNewsletters(file);
  return newsletter;
}

/** Remove an issue. Its ledger goes with it, so one that reached anyone needs `force`. */
export function removeNewsletter(id: string, options: { force?: boolean } = {}, file = readNewsletters()): boolean {
  const newsletter = getNewsletter(id, file);
  if (!newsletter) return false;
  const reached = Object.values(file.deliveries[newsletter.id] ?? {}).filter((entry) => entry.state !== "failed").length;
  if (reached && !options.force) throw new Error(`${newsletter.id} reached ${reached} people; removing it forgets who. Add --force to remove it anyway.`);
  file.newsletters = file.newsletters.filter((entry) => entry.id !== newsletter.id);
  delete file.deliveries[newsletter.id];
  writeNewsletters(file);
  return true;
}

/** The subscriber's unsubscribe token, made the first time it is asked for. */
export function tokenFor(contactId: string, file = readNewsletters()): string {
  const existing = file.tokens[contactId];
  if (existing) return existing;
  const token = randomBytes(16).toString("base64url");
  file.tokens[contactId] = token;
  writeNewsletters(file);
  return token;
}

/**
 * Tokens for many subscribers: one read of the file, and one write only if a
 * token had to be made. A send asks for one per recipient, and newsletters.json
 * holds every delivery of every past issue (tens of megabytes after a few
 * months), so asking one at a time re-parsed the whole file thousands of times
 * before the first message left. By then the provider's connection was dead.
 */
export function tokensFor(contactIds: readonly string[], file = readNewsletters()): Map<string, string> {
  const tokens = new Map<string, string>();
  let made = false;
  for (const contactId of contactIds) {
    let token = file.tokens[contactId];
    if (!token) {
      token = randomBytes(16).toString("base64url");
      file.tokens[contactId] = token;
      made = true;
    }
    tokens.set(contactId, token);
  }
  if (made) writeNewsletters(file);
  return tokens;
}

/** The contact a token belongs to. */
export function contactForToken(token: string, file = readNewsletters()): string | undefined {
  return Object.entries(file.tokens).find(([, value]) => value === token)?.[0];
}

export function deliveriesFor(id: string, file = readNewsletters()): Record<string, Delivery> {
  return file.deliveries[id] ?? {};
}

export function recordDelivery(id: string, contactId: string, delivery: Delivery, file = readNewsletters()): void {
  (file.deliveries[id] ??= {})[contactId] = delivery;
  writeNewsletters(file);
}

/** Several deliveries of one issue in one read and one write (a provider batch is up to 100 messages). */
export function recordDeliveries(id: string, deliveries: ReadonlyArray<readonly [contactId: string, delivery: Delivery]>, file = readNewsletters()): void {
  if (!deliveries.length) return;
  const ledger = (file.deliveries[id] ??= {});
  for (const [contactId, delivery] of deliveries) ledger[contactId] = delivery;
  writeNewsletters(file);
}

export function tally(id: string, file = readNewsletters()): Record<DeliveryState, number> {
  const counts: Record<DeliveryState, number> = { pending: 0, sent: 0, failed: 0 };
  for (const entry of Object.values(file.deliveries[id] ?? {})) counts[entry.state]++;
  return counts;
}
