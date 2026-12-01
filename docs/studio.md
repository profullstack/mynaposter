# Myna Studio (the web app)

[mynaposter.com/studio](https://mynaposter.com/studio/) (also served as
[crawlproof.com/studio](https://crawlproof.com/studio/)) is myna for a team in a browser: a month and
week calendar you drag posts around, a composer that shows each network's limit, team seats
(owner, admin, editor, viewer) by invite link, approvals for editors' posts, analytics per channel
and per post, and an AI writer. It sends through myna's own adapters and tailoring
(`apps/api/src/studio`), so there is no second posting engine.

Sign-in is "Sign in with c0mpute" (CoinPay underneath; accounts are keyed on the c0mpute user id,
never an email). Plans are 30 days each, bought from the workspace owner's c0mpute balance through
c0mpute's app-charge route (kind `social.plan`), and nothing renews by itself: Free (3 channels,
30 posts a month), Creator $9, Team $19 (approvals, 10 seats), Agency $49 (100 channels). AI
drafts run on the c0mpute network first (c0mpute.com `/api/v1/ai/text`) and are billed per use to the person's
balance; when no node starts writing within about 20 seconds, c0mpute has OpenAI or Anthropic write them
(`@profullstack/ai-providers`, paid keys in c0mpute's vault) and charges the balance 2x that provider's list-price
cost (Infernet usage kind `ai.fallback`, idempotent per draft). The writer says which provider wrote each answer.

Server settings: `DATABASE_URL`, `MYNA_STUDIO_KEY` (64 hex characters; seals channel credentials),
optionally `MYNA_STUDIO_ORIGINS`, `MYNA_STUDIO_C0MPUTE_URL`, `MYNA_STUDIO_C0MPUTE_CLIENT_ID`,
`MYNA_STUDIO_SENDER=0`. v1 connects networks that take a pasted token or app password (Bluesky,
Mastodon, Misskey, Pixelfed, Lemmy, Nostr, Telegram, Discord, Slack, Matrix, Mattermost, dev.to,
Hashnode, Ghost, WordPress, Micro.blog).
