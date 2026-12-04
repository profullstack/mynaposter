import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeNewsletter, variantIndex, variantsFor } from "../src/core/newsletter.ts";
import { createNewsletter, normalizeEmailVariants } from "../src/store/newsletters.ts";

let dir = "";
const layouts = [
  { id: "editorial", name: "Editorial", html: '<table role="presentation"><tr><td style="color:#201b19">One</td></tr></table>', text: "One" },
  { id: "signal", name: "Signal", html: '<table role="presentation"><tr><td style="color:#101820">Two</td></tr></table><img src="https://ai.bl0ggers.com/open?m={{newsletter.messageId}}&v=B" width="1" height="1" alt="">', text: "Two" },
  { id: "brief", name: "Brief", html: '<table role="presentation"><tr><td style="color:#172033">Three</td></tr></table>', text: "Three" },
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myna-email-variants-"));
  process.env.MYNA_HOME = dir;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MYNA_HOME;
});

test("validates one to four safe, uniquely named email layouts", () => {
  expect(normalizeEmailVariants(layouts)).toHaveLength(3);
  expect(normalizeEmailVariants([layouts[0]!])).toHaveLength(1);
  expect(() => normalizeEmailVariants([])).toThrow(/one to four/);
  expect(() => normalizeEmailVariants([layouts[0], { ...layouts[1], id: "editorial" }])).toThrow(/unique/);
  expect(() => normalizeEmailVariants([layouts[0], { ...layouts[1], html: '<img src="x" onerror="alert(1)">' }])).toThrow(/unsafe HTML/);
});

test("stores body layouts as deterministic per-recipient arms", () => {
  const issue = createNewsletter({ subject: "AI News Daily", body: "plain text fallback", list: "ai-users", emailVariants: layouts });
  const variants = variantsFor(issue);
  expect(variants.map((variant) => [variant.key, variant.emailVariant?.id])).toEqual([
    ["A", "editorial"],
    ["B", "signal"],
    ["C", "brief"],
  ]);
  expect(variantIndex(issue.id, "Ada@example.com", 3)).toBe(variantIndex(issue.id, "ada@example.com", 3));
  const selected = createNewsletter({ subject: "AI News Daily", body: "plain text fallback", list: "ai-users", emailVariants: [layouts[1]!] });
  expect(variantsFor(selected).map((variant) => variant.emailVariant?.id)).toEqual(["signal"]);
  expect(() => createNewsletter({
    subject: "Bad combination",
    body: "body",
    list: "ai-users",
    emailVariants: layouts,
    subjectB: "second subject",
  })).toThrow(/cannot be combined/);
});

test("composes a selected layout with the normal Myna unsubscribe footer and message id", () => {
  const issue = createNewsletter({ subject: "AI News Daily", body: "plain text fallback", list: "ai-users", emailVariants: layouts });
  const [variant] = variantsFor(issue);
  const message = composeNewsletter(issue, {
    link: "https://mynaposter.com/unsubscribe/tok",
    address: "Profullstack, Inc.\n1 Main St",
    from: "AI News <news@example.com>",
    token: "tok",
    emailVariant: variant.emailVariant,
    messageId: "8f598646-8f74-4ca9-9152-4aa3d8d3a4a1",
  });
  expect(message.html).toContain('<table role="presentation">');
  expect(message.html).toContain("Unsubscribe");
  expect(message.html).toContain("1 Main St");
  expect(message.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

  const [, signal] = variantsFor(issue);
  const tracked = composeNewsletter(issue, {
    link: "https://mynaposter.com/unsubscribe/tok",
    address: "Profullstack, Inc.",
    from: "AI News <news@example.com>",
    token: "tok",
    emailVariant: signal.emailVariant,
    messageId: "msg-42",
  });
  expect(tracked.html).toContain("https://ai.bl0ggers.com/open?m=msg-42&v=B");
  expect(tracked.html).not.toContain("{{newsletter.messageId}}");
  expect(tracked.text).toContain("Two");
});
