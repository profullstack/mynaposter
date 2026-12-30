/**
 * Builds the marketing site into public/.
 *
 * The network table and the counts are generated from the registry rather than
 * typed into the HTML, so the site cannot claim support for something that was
 * removed. The screenshots are real frames rendered through hqtui's HTML
 * renderer, not mockups.
 */
import { appendFileSync, mkdirSync, writeFileSync, copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { renderPrivacyPage, renderTermsPage } from "./legal-pages.ts";
import { renderPricingPage } from "./pricing-page.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToHtml } from "@profullstack/hqtui";
import { NETWORKS, authSummary, cloud } from "@profullstack/myna-core";
import { composeScreenshot, loginScreenshot } from "./screens.ts";
import { renderHandoffPage } from "./handoff-page.ts";
import { renderConnectPage } from "./connect-page.ts";
import { renderDashboardPage } from "./dashboard-page.ts";
import { renderStudioPage } from "./studio-page.ts";
import { versionAssets, hashFile } from "./asset-version.ts";
import { footerHtml, latestTemplate, descriptor } from "@profullstack/footer";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const out = join(root, "public");
mkdirSync(out, { recursive: true });

const escape = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const byCategory = (category: string) => NETWORKS.filter((network) => network.category === category);

const passwordNetworks = NETWORKS.filter((network) => network.auth.kind === "password");
const oauthNetworks = NETWORKS.filter((network) => network.auth.kind === "oauth2");
const deviceNetworks = NETWORKS.filter((network) => network.auth.kind === "device");

/** The provider page that issues the credentials, by the name people know it by. */
const keysCell = (network: (typeof NETWORKS)[number]): string => {
  const url = network.auth.docsUrl;
  if (!url) return "&mdash;";
  const label = new URL(url).hostname.replace(/^www\./, "");
  return `<a href="${escape(url)}" rel="noopener nofollow" target="_blank">${escape(label)}</a>`;
};

const networkRows = NETWORKS.map(
  (network) => `<tr>
    <td><code>${network.id}</code></td>
    <td>${escape(network.name)}</td>
    <td>${escape(authSummary(network))}</td>
    <td>${keysCell(network)}</td>
    <td class="num">${network.caps.charLimit || "&mdash;"}</td>
  </tr>`,
).join("\n");

const shot = (view: Parameters<typeof renderToHtml>[0], width: number, height: number) =>
  renderToHtml(view, { width, height, fontSize: 13, padding: 14, theme: "dark" });

/**
 * The Profullstack footer: our links, the << Profullstack >> webring row and the
 * built.indie + pwamart badges, baked into the HTML (the ring verifier reads the
 * page and never runs script). The site is built when the container starts, so it
 * takes the @latest template from the CDN then (bundled copy if offline). The CSP
 * is style-src 'self', so css:false, and the template's own rules are appended to
 * site.css (and Studio's app.css) below, so a footer release brings its styles too.
 */
const footerCss = (await latestTemplate()).css.replace(/html:has\(\[data-pfs-footer\]\) footer[^{}]*\{[^}]*\}/g, "");
const SITE = "https://mynaposter.com/";
const siteFooter = await footerHtml({
  site: SITE,
  links: [
    { label: "Privacy Policy", href: "/privacy" },
    { label: "Terms of Service", href: "/terms" },
    { label: "Source", href: "https://github.com/profullstack/mynaposter" },
    { label: "Built with HQTUI", href: "https://hqtui.com" },
  ],
  tagline: "MIT licensed",
  css: false,
});

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>myna &mdash; post to every social network from your terminal</title>
<meta name="description" content="A terminal social media manager. Log in, write, schedule and post to ${NETWORKS.length} networks from one TUI, one CLI or a desktop app.">
<link rel="stylesheet" href="/site.css">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.png" type="image/png" sizes="512x512">
<link rel="icon" href="/icons/favicon-32.png" type="image/png" sizes="32x32">
<link rel="icon" href="/icons/favicon-16.png" type="image/png" sizes="16x16">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon-180x180.png">
<link rel="apple-touch-icon" sizes="152x152" href="/icons/apple-touch-icon-152x152.png">
<link rel="apple-touch-icon" sizes="144x144" href="/icons/apple-touch-icon-144x144.png">
<link rel="apple-touch-icon" sizes="120x120" href="/icons/apple-touch-icon-120x120.png">
<link rel="apple-touch-icon" sizes="76x76" href="/icons/apple-touch-icon-76x76.png">
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#080d1a">
<meta name="apple-mobile-web-app-title" content="myna">
<meta name="msapplication-TileColor" content="#080d1a">
<meta name="msapplication-config" content="/browserconfig.xml">
<meta name="msapplication-TileImage" content="/icons/apple-touch-icon-144x144.png">
<meta property="og:title" content="myna">
<meta property="og:description" content="Post to ${NETWORKS.length} social networks from your terminal.">
<meta property="og:url" content="https://mynaposter.com">
<meta property="og:type" content="website">
<meta property="og:image" content="https://mynaposter.com/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
</head>
<body>

<header class="top">
  <a class="wordmark" href="/"><img src="/brand/myna-mark.svg" alt="" width="28" height="28">myna</a>
  <nav>
    <a href="#networks">Networks</a>
    <a href="#cli">CLI</a>
    <a href="#writer">Writer</a>
    <a href="https://github.com/profullstack/mynaposter">GitHub</a>
    <a href="/pricing">Pricing</a>
    <a href="/privacy">Privacy</a>
    <a href="/dashboard">Dashboard</a>
  </nav>
</header>

<main>

<section class="hero">
  <h1>myna: post to every network<br>from your terminal.</h1>
  <p class="lede">
    myna is a social media manager that lives where you already work. Connect an account,
    write once, and it goes everywhere &mdash; tailored to each network's limits, not truncated
    to the smallest one.
  </p>
  <div class="install">
    <code id="install">curl -fsSL https://mynaposter.com/install.sh | sh</code>
    <button id="copy" type="button" aria-label="Copy install command">Copy</button>
  </div>
  <p class="fineprint">
    A single binary with its runtime built in &mdash; no Bun, Node or npm needed.
    Linux, macOS and Windows. Already have a package manager?
    <code>bun add -g @profullstack/myna</code>.
    <a href="/install.sh">Read the script</a> before you pipe it, as you should with any of these.
  </p>
  <p class="fineprint">${NETWORKS.length} networks. Credentials encrypted on your own machine. MIT.</p>
</section>

<section class="shot-wrap">
  ${shot(composeScreenshot, 108, 22)}
  <p class="caption">
    The right pane counts the way each network counts. X reads one character higher than the
    others here because it bills every URL at 23 characters regardless of length.
  </p>
</section>

<section class="grid-3">
  <div>
    <h3>One post, every network</h3>
    <p>
      Character limits, URL weighting, threads where they exist and truncation where they do not.
      A 900-character post becomes a four-part thread on Bluesky, one post on Mastodon, and an
      article on your blog.
    </p>
  </div>
  <div>
    <h3>Schedule and forget</h3>
    <p>
      <code>myna schedule "tomorrow 9am"</code> queues it. The scheduler sends it while the TUI is
      open, or run <code>myna run</code> as a daemon and close the terminal.
    </p>
  </div>
  <div>
    <h3>Read back</h3>
    <p>
      Home timelines, mentions, per-post engagement, and a history of exactly what landed and what
      failed &mdash; with the error, not a shrug.
    </p>
  </div>
</section>

<section>
  <h2>A newsletter, from the same terminal</h2>
  <p>
    <code>myna newsletter create --list moshcode &lt; issue.md</code> writes the issue;
    <code>myna newsletter send</code> mails it through your own SMTP server, a daily cap at a time,
    and picks up where it stopped without mailing anyone twice. Every issue carries a one-click
    unsubscribe (the header Gmail and Apple Mail turn into a button, and a link in the footer)
    and your postal address. The unsubscribe page is hosted here and never sees an address.
  </p>
</section>

<section id="login">
  <h2>Logging in, honestly</h2>
  <p class="lede narrow">
    Most tools are vague about this, so here it is plainly. <code>myna login &lt;network&gt;</code>
    asks for whatever that network actually accepts.
  </p>

  <div class="split-2">
    <div class="card good">
      <h3>${passwordNetworks.length} take a real password</h3>
      <p>${passwordNetworks.map((network) => escape(network.name)).join(", ")}.</p>
      <p class="small">
        You type a username and a password and you are in. Use an app password where the network
        offers one.
      </p>
    </div>
    <div class="card good">
      <h3>${deviceNetworks.length} show you a code to approve</h3>
      <p>${deviceNetworks.map((network) => escape(network.name)).join(", ")}.</p>
      <p class="small">
        The board prints a short code, you approve it in a browser, and it hands myna a token.
        No password crosses the terminal and no local port has to be free.
      </p>
    </div>
    <div class="card">
      <h3>${oauthNetworks.length} need a browser sign-in</h3>
      <p>${oauthNetworks.map((network) => escape(network.name)).join(", ")}.</p>
      <p class="small">
        Not a limitation of myna. These removed password APIs years ago, and scraping a login
        session breaks without warning and violates their terms. myna does a normal OAuth round
        trip through your browser instead.
      </p>
    </div>
  </div>

  <div class="shot-wrap tight">
    ${shot(loginScreenshot, 92, 17)}
  </div>

  <div class="notice">
    <strong>Two things worth knowing before you plan a workflow.</strong>
    Facebook and Instagram cannot post to a personal profile at all &mdash; Facebook needs a Page you
    administer, Instagram a Business or Creator account linked to one. And Reddit script apps and
    Mastodon's password grant are both refused on accounts with two-factor enabled; those fall back
    to a token.
  </div>
</section>

<section id="cli">
  <h2>A TUI and a CLI, same commands</h2>
  <p class="lede narrow">
    Every slash command in the TUI is also a subcommand, so anything you can do by hand you can put
    in a script or a cron job.
  </p>
  <pre class="code"><code>myna                                  <span class="c"># the TUI</span>
myna login bluesky                    <span class="c"># connect an account</span>
myna post all "the release notes are up"
echo "shipping today" | myna post bluesky,mastodon
myna link https://example.com/post --to all
myna schedule "tomorrow 9am" "good morning" --to mastodon
myna accounts --json | jq '.[].id'</code></pre>
</section>

<section id="writer">
  <h2>An optional writer</h2>
  <div class="split-2">
    <div>
      <p>
        Paste a link and myna reads the page and drafts a post about it, with hashtags that suit
        each network and none where they would look out of place. It drafts; you edit; you post.
        It never posts on its own.
      </p>
      <p class="small">
        Anthropic by default, or OpenAI, or a local model through Ollama. Turned off entirely
        unless you configure a provider &mdash; myna is a perfectly good poster without it.
      </p>
    </div>
    <div>
      <h3>Infographics with real text</h3>
      <p>
        The model picks the copy; myna renders the graphic. The words on the image are exactly the
        words in the copy.
      </p>
      <p class="small">
        This is not a stylistic choice. Ask an image model to draw a chart with labels and it
        rewrites the labels: invented figures, misspelled names, quotes nobody said. Separating the
        two removes that failure rather than hoping against it.
      </p>
    </div>
  </div>
</section>

<section id="networks">
  <h2>${NETWORKS.length} networks</h2>
  <div class="cats">
    <span><strong>Major</strong> ${byCategory("major").length}</span>
    <span><strong>Fediverse</strong> ${byCategory("fediverse").length + byCategory("minor").length}</span>
    <span><strong>Forums</strong> ${byCategory("forum").length}</span>
    <span><strong>Chat</strong> ${byCategory("chat").length}</span>
    <span><strong>Long-form</strong> ${byCategory("blog").length}</span>
  </div>
  <table class="networks">
    <thead><tr><th>Command</th><th>Network</th><th>Login</th><th>Where the keys come from</th><th class="num">Chars</th></tr></thead>
    <tbody>
${networkRows}
    </tbody>
  </table>
</section>

<section class="closing">
  <h2>Where your credentials live</h2>
  <p class="lede narrow">
    In <code>~/.config/myna/vault.json</code>, encrypted with AES-256-GCM, on your machine. There is
    no myna account and no server in the path. The only thing that leaves your computer is the post
    you asked to send.
  </p>
  <div class="install">
    <code>curl -fsSL https://mynaposter.com/install.sh | sh</code>
  </div>
</section>

<section class="purpose" id="about">
  <h2>What myna does</h2>
  <p>
    myna is a social media manager by Profullstack that runs on your own computer. You connect your
    social accounts once, write a post once, and myna publishes it to the networks you pick, now or on a
    schedule, each version fitted to that network. Your accounts and access tokens stay in an encrypted
    vault on your machine.
  </p>
  <p>
    Optionally, myna can connect to <strong>Google Calendar</strong>: it then adds an event for each post you
    schedule to your calendar, updates it if you move the post and deletes it if you cancel. You can also add
    events and see your upcoming ones from the terminal (<code>myna calendar add</code>, <code>myna calendar list</code>).
    It asks only for permission to manage events and to list your calendars so you can choose one, and never
    stores or uploads your events. See exactly what myna does with Google data in the
    <a href="/privacy#google">privacy policy</a>.
  </p>
</section>

</main>

${siteFooter}

<script src="/site.js"></script>
</body>
</html>
`;

writeFileSync(join(out, "index.html"), page);
mkdirSync(join(out, ".well-known"), { recursive: true });
writeFileSync(join(out, ".well-known", "openwebring.json"), JSON.stringify(descriptor({ site: SITE, name: "myna" }), null, 2));
// Required by Google's OAuth verification (and by everyone else): linked from the home page.
writeFileSync(join(out, "privacy.html"), renderPrivacyPage());
writeFileSync(join(out, "terms.html"), renderTermsPage());
writeFileSync(join(out, "pricing.html"), renderPricingPage());

writeFileSync(
  join(out, "404.html"),
  `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found &mdash; myna</title><link rel="stylesheet" href="/site.css"></head>
<body><header class="top"><a class="wordmark" href="/"><img src="/brand/myna-mark.svg" alt="" width="28" height="28">myna</a></header>
<main><section class="hero"><h1>Not here.</h1>
<p class="lede">That page does not exist. <a href="/">Back to the start</a>.</p></section></main></body></html>`,
);

// The atproto directory: a page that reads the hosted list at request time,
// so a server listed with `myna atproto add` shows up without a site build.
// Script and stylesheet are files: the site CSP allows nothing inline.
mkdirSync(join(out, "listing", "atproto"), { recursive: true });
writeFileSync(
  join(out, "listing", "atproto", "index.html"),
  `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AT Protocol servers &mdash; myna</title>
<meta name="description" content="A public directory of AT Protocol servers: PDSes you can make an account on, relays, feed generators and labelers. Probed before they are listed and every half hour after. Add one with myna atproto add.">
<link rel="canonical" href="https://mynaposter.com/listing/atproto">
<link rel="stylesheet" href="/site.css"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/atproto.css"></head>
<body><header class="top"><a class="wordmark" href="/"><img src="/brand/myna-mark.svg" alt="" width="28" height="28">myna</a></header>
<main class="dir" data-api="${cloud.DEFAULT_SERVER}"><section class="hero"><h1>AT Protocol servers</h1>
<p class="lede">The network behind Bluesky is servers anyone can run. A <strong>PDS</strong> holds accounts (it is where you sign up), a <strong>relay</strong> streams the firehose, a <strong>feed generator</strong> serves a custom feed, a <strong>labeler</strong> applies labels. Everything here answered a probe before it was listed, and is probed again every half hour.</p>
<p class="fineprint">List one from a terminal: <code>myna atproto add https://pds.example</code> (after <code>myna cloud login</code>). Read it as data: <code>GET ${cloud.DEFAULT_SERVER}/v1/atproto</code>.</p>
</section>
<p id="status" class="fineprint">Loading the directory&hellip;</p>
<table id="servers" hidden><thead><tr><th></th><th>Kind</th><th>Server</th><th>Handles / what it is</th><th>Signup</th><th>Last seen</th></tr></thead><tbody></tbody></table>
<noscript><p class="fineprint">This page reads the list with JavaScript. Without it: <a href="${cloud.DEFAULT_SERVER}/v1/atproto">the list as JSON</a>.</p></noscript>
</main>
<script src="/atproto.js"></script></body></html>`,
);

// Served at /oauth/callback, for authorizing from a browser that is not on the
// same machine as myna. Loopback redirects cannot reach a myna running over SSH.
mkdirSync(join(out, "oauth"), { recursive: true });
copyFileSync(join(root, "assets", "oauth-callback.html"), join(out, "oauth", "callback.html"));
// LinkedIn only accepts absolute HTTPS redirect URLs, so its app is registered
// with this path and every LinkedIn sign-in lands here. Same page, same job.
mkdirSync(join(out, "api", "linkedin"), { recursive: true });
copyFileSync(join(root, "assets", "oauth-callback.html"), join(out, "api", "linkedin", "callback.html"));
// Google gets a path of its own too, so the OAuth client's redirect list reads
// as what it is: the site's /api namespace, the API's version, then provider,
// function, endpoint. New providers follow this shape. Same page, same job.
for (const provider of ["google", "facebook", "instagram"]) {
  mkdirSync(join(out, "api", "v1", provider, "oauth"), { recursive: true });
  copyFileSync(join(root, "assets", "oauth-callback.html"), join(out, "api", "v1", provider, "oauth", "callback.html"));
}

// A hand-off card: one shell for every card, the id in the path, the card
// read from the API by handoff.js. The server maps /handoff/<id> here.
mkdirSync(join(out, "handoff"), { recursive: true });
writeFileSync(join(out, "handoff", "index.html"), renderHandoffPage(cloud.DEFAULT_SERVER));

// The signed-in dashboard: the hand-off cards waiting on you. Served as
// /dashboard (extensionless URLs map to .html). The API base is relative on
// purpose: the session cookie is same-origin, Path=/api, so the page must
// call the API on whatever host served it.
const dashboardVersion = createHash("sha256")
  .update(readFileSync(join(root, "assets", "dashboard.js")))
  .update(readFileSync(join(root, "assets", "dashboard.css")))
  .update(readFileSync(join(root, "assets", "connections.js")))
  .digest("hex")
  .slice(0, 10);
writeFileSync(join(out, "dashboard.html"), renderDashboardPage("/api", dashboardVersion));

// Myna Studio, the multi-user social scheduler: /studio/ here and on crawlproof.com,
// which proxies /studio/* to this server. Everything the page loads lives under
// /studio/ for that reason, the fleet footer rules included (no /site.css there).
// One shell per host: its own name, canonical URL and footer; server.ts picks
// by the x-studio-origin header the crawlproof proxy sets.
{
  const dir = join(out, "studio");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.css"), `${readFileSync(join(root, "assets", "studio.css"), "utf8")}\n/* fleet footer (@profullstack/footer, css:false) */\n${footerCss}\n`);
  copyFileSync(join(root, "assets", "studio.js"), join(dir, "app.js"));
  copyFileSync(join(root, "assets", "brand", "myna-mark.svg"), join(dir, "mark.svg"));
  const studioFooter = async (site: string) =>
    await footerHtml({
      site,
      links: [
        { label: "Privacy Policy", href: "https://mynaposter.com/privacy" },
        { label: "Terms of Service", href: "https://mynaposter.com/terms" },
        { label: "Built on myna", href: "https://mynaposter.com" },
        { label: "Paid with c0mpute", href: "https://c0mpute.com" },
      ],
      css: false,
    });
  writeFileSync(join(dir, "index.html"), renderStudioPage({ origin: "https://mynaposter.com", name: "Myna Studio", footer: await studioFooter("https://mynaposter.com/") }));
  writeFileSync(join(dir, "index.crawlproof.html"), renderStudioPage({ origin: "https://crawlproof.com", name: "CrawlProof Social", footer: await studioFooter("https://crawlproof.com/") }));
}

// OpenConnection (https://logicsrc.com/openconnection): where a person makes
// the setup token an app such as DefPromo asks for, and revokes an app.
writeFileSync(join(out, "connect.html"), renderConnectPage(cloud.DEFAULT_SERVER));

writeFileSync(
  join(out, "robots.txt"),
  "User-agent: *\nAllow: /\nDisallow: /oauth/\nDisallow: /api/v1/\nDisallow: /handoff/\nDisallow: /dashboard\n\nSitemap: https://mynaposter.com/sitemap.xml\n",
);

writeFileSync(
  join(out, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://mynaposter.com/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>https://mynaposter.com/pricing</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>
  <url><loc>https://mynaposter.com/studio/</loc><changefreq>weekly</changefreq><priority>0.9</priority></url>
</urlset>
`,
);

// A machine-readable description of the product, for the agents that read these.
writeFileSync(
  join(out, "llms.txt"),
  `# myna

> A terminal social media manager. Connect accounts, write once, and post to ${NETWORKS.length}
> networks from a TUI, a scriptable CLI, a desktop app, an HTTP API or MCP.

Install: bun add -g @profullstack/myna
Source: https://github.com/profullstack/mynaposter
Licence: MIT

## Networks

${NETWORKS.map((network) => `- ${network.id} (${network.name}): ${authSummary(network)}, ${network.caps.charLimit || "no"} character limit`).join("\n")}

## How logging in works

${passwordNetworks.length} networks accept a real username and password: ${passwordNetworks.map((n) => n.id).join(", ")}.
${deviceNetworks.length} use a device flow, where you approve a short code in a browser: ${deviceNetworks.map((n) => n.id).join(", ")}.
${oauthNetworks.length} require a browser OAuth flow because they removed password APIs: ${oauthNetworks.map((n) => n.id).join(", ")}.
The rest take a token or app keys you paste in.

## Commands

myna login <network>       connect an account
myna post [target] [text]  post now; target is "all", a network, or an account id
myna schedule <when> [text]  queue for later
myna skill show <target>   the rules for a network or an account, as a skill
myna link <url>            read a link and draft a post about it
myna infographic <input>   build a graphic to attach
myna run                   run the scheduler as a daemon

## Skills: read these first

Every network and every account has a skill.md, a Markdown file with frontmatter that says what
belongs there and carries the limits myna enforces (maxPerDay, minGapMinutes, maxChars,
requiresCanonical, contentPolicy). They live in ~/.config/myna/skills/<network>/skill.md and
~/.config/myna/skills/<network>/<account>/skill.md. An agent should read the account's skill,
then the network's, before posting: \`myna skill show <network:account>\`, GET
/<network>/<account>/skill.md on the local dashboard, or the myna_skill MCP tool. A blog's skill
allows four posts a day, major feature announcements only, and never a title it already carries.
Post types live beside them at skills/types/<type>/skill.md (launch-announcement, release-notes,
bug-story, essay, repost, promo, reply, event, social-update): what a post is wherever it goes,
which kinds of target carry it, and the sections to write. \`myna post --type <slug>\` names one.

## MCP

The package @profullstack/myna-mcp exposes myna_accounts, myna_networks, myna_skills, myna_skill,
myna_preview, myna_post, myna_schedule, myna_queue, myna_cancel, myna_history, myna_draft,
myna_timeline and myna_search. There is deliberately no login tool: connecting an account needs a
password or a browser flow and belongs to a person.

## Apps that queue posts (OpenConnection post:queue)

A web app can queue posts that the person's own myna posts from their computer with their own
accounts; mynaposter.com never holds a social credential. Send the browser to
https://mynaposter.com/connect?app=<name>&scopes=post:queue&redirect_uri=<https url>&state=<opaque>;
after approval it lands on redirect_uri?setup=<secret>&state=<state>. Claim once from the server:
POST https://mynaposter.com/api/openconnection/claim/<secret> returns {token, scopes, expires_at: null}
(the token lasts until the person revokes it). Queue: POST
https://mynaposter.com/api/openconnection/v1/posts with Authorization: Bearer <token> and
{text (<= 2000), url?, targets? (comma networks; omitted = the person's default), not_before? (ISO),
idempotency_key} -> 202 {id, status}, 200 for a repeated key, 429 past 50 a day. Status: GET
/api/openconnection/v1/posts/<id> -> {id, status: pending|claimed|queued|posted|failed, error}.
The person needs myna running (\`myna run\`) and signed in (\`myna cloud login\`). Full guide:
https://github.com/profullstack/mynaposter/blob/main/docs/outbox.md
`,
);

mkdirSync(join(out, "brand"), { recursive: true });
mkdirSync(join(out, "icons"), { recursive: true });
// The OpenMCP descriptor (https://logicsrc.com/openmcp): where the MCP
// endpoint is and how to authenticate to it, so a catalog probing this host
// can list it as verified. Copied byte for byte, because that is what the
// catalog compares against. The API serves the same file at its own origin.
mkdirSync(join(out, ".well-known"), { recursive: true });
for (const asset of [
  "manifest.json", "browserconfig.xml",
  // The icon set for every platform, generated from favicon.png with
  // @profullstack/favicon-generator.
  "handoff.js",
  "atproto.js",
  "atproto.css",
  "handoff.css",
  "dashboard.js",
  "dashboard.css",
  "connections.js",
  "connect.js",
  "connect.css",
  "pricing.js",
  ...readdirSync(join(root, "assets", "icons")).map((name) => `icons/${name}`),
  "site.css", "site.js", "favicon.svg", "favicon.png", "apple-touch-icon.png", "og.png", "install.sh", "oauth-callback.js",
  ".well-known/openmcp.json",
  ".well-known/openconnection.json",
  // The logo in every form someone might need to reuse it: the bare mark,
  // and the mark with the wordmark for dark and light backgrounds.
  "brand/myna-mark.svg", "brand/myna-mark-1024.png", "brand/myna-mark-512.png", "brand/myna-mark-256.png",
  "brand/myna-logo-dark.svg", "brand/myna-logo-dark-1424.png", "brand/myna-logo-light.svg", "brand/myna-logo-light-1424.png",
]) {
  const source = join(root, "assets", asset);
  if (existsSync(source)) copyFileSync(source, join(out, asset));
}
appendFileSync(join(out, "site.css"), `\n/* @profullstack/footer, from its template */\n${footerCss}\n`);

// Every page's own CSS and JS get ?v=<hash>: the server marks them immutable
// for a year, so an unversioned site.css or handoff.js would never update.
{
  const versionOf = (path: string): string | null => {
    const file = join(out, path);
    return existsSync(file) ? hashFile(readFileSync(file)) : null;
  };
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".html")) writeFileSync(path, versionAssets(readFileSync(path, "utf8"), versionOf));
    }
  };
  walk(out);
}

console.log(`Built ${out} — ${NETWORKS.length} networks, ${passwordNetworks.length} password, ${oauthNetworks.length} oauth`);
