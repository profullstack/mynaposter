/**
 * Myna Studio's page shell: <site>/studio/.
 *
 * One static page per host that serves it (mynaposter.com, and crawlproof.com,
 * which proxies /studio/* here), differing only in name, canonical URL and the
 * fleet footer. Everything it loads lives under /studio/, the one prefix both
 * hosts send to this server, so the same absolute paths work on either.
 * studio.js renders the app; the CSP allows no inline script or style.
 */

export interface StudioSite {
  /** https://host, no trailing slash. */
  origin: string;
  /** Shown in the header and the title. */
  name: string;
  /** The fleet footer, already rendered for this host. */
  footer: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderStudioPage(site: StudioSite): string {
  const title = `${site.name}: schedule social posts, paid from your c0mpute balance`;
  const description =
    "Plan, write and schedule posts to Bluesky, Mastodon, dev.to, Discord, Telegram and more from one calendar. Team seats, approvals, analytics and an AI writer on the c0mpute network. Free for 3 channels.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="color-scheme" content="dark light">
<link rel="canonical" href="${esc(site.origin)}/studio/">
<meta property="og:title" content="${esc(site.name)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(site.origin)}/studio/">
<link rel="stylesheet" href="/studio/app.css"><link rel="icon" href="/studio/mark.svg" type="image/svg+xml">
<script src="/studio/app.js" defer></script>
</head>
<body>
<header class="top">
  <a class="brand" href="/studio/"><img src="/studio/mark.svg" alt="" width="26" height="26"><span>${esc(site.name)}</span></a>
  <nav class="who" aria-label="Account">
    <select id="ws-select" aria-label="Workspace" hidden></select>
    <a id="balance" class="chip" hidden target="_blank" rel="noopener"></a>
    <span id="user-name" class="muted" hidden></span>
    <button id="signout" type="button" class="linkish" hidden>Sign out</button>
  </nav>
</header>

<main id="app" data-site="${esc(site.origin)}">
  <p id="status" class="muted" role="status" aria-live="polite">Loading&hellip;</p>

  <section id="landing" hidden>
    <div class="hero">
      <h1>Every channel, one calendar.</h1>
      <p class="lede">Write once, schedule everywhere: Bluesky, Mastodon, Misskey, Lemmy, Nostr, Discord, Telegram, Slack, Matrix, dev.to, Hashnode, Ghost and WordPress. Drag posts around the calendar, bring your team, approve before anything goes out, and see what landed.</p>
      <p><a class="button" id="signin" href="/studio/api/auth/start">Sign in with c0mpute</a></p>
      <p class="muted small">c0mpute signs you in with CoinPay. Plans and AI drafts are paid from your c0mpute balance, the same balance that rents a Linux desktop or shell by the day and runs AI chat on the c0mpute network. Free for 3 channels, no card, nothing renews by itself.</p>
    </div>
    <ul class="features">
      <li><b>Calendar</b> Month and week views. Drag a post to another day to reschedule it.</li>
      <li><b>Composer</b> One draft, tailored per network: character limits, threads where the network has them, titles for blogs.</li>
      <li><b>AI writer</b> Three drafts from a one-line brief, written on the c0mpute network and billed per use to your balance.</li>
      <li><b>Team seats</b> Invite admins, editors and viewers by link.</li>
      <li><b>Approvals</b> Editors' posts wait for an owner or admin before they are scheduled.</li>
      <li><b>Analytics</b> Sends, failures, likes, reposts and replies per channel and per post.</li>
    </ul>
    <h2>Plans</h2>
    <div id="plans" class="plans"></div>
    <p class="muted small">Each plan is 30 days, taken from the workspace owner's c0mpute balance when you buy it. Buy again to extend. AI drafts are billed separately at c0mpute network rates. Built on <a href="https://mynaposter.com">myna</a>, the open-source social media manager.</p>
  </section>

  <section id="studio" hidden>
    <nav class="tabs" aria-label="Studio">
      <button type="button" data-tab="calendar" aria-current="page">Calendar</button>
      <button type="button" data-tab="approvals">Approvals <span id="pending-count" class="count" hidden></span></button>
      <button type="button" data-tab="channels">Channels</button>
      <button type="button" data-tab="team">Team</button>
      <button type="button" data-tab="analytics">Analytics</button>
      <button type="button" data-tab="plan">Plan</button>
    </nav>
    <div id="notice" class="notice" role="alert" hidden></div>
    <div id="view"></div>
  </section>
</main>

<dialog id="composer" aria-labelledby="composer-title"></dialog>

${site.footer}
</body></html>
`;
}
