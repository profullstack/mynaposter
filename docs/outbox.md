# Apps that queue posts: OpenConnection `post:queue` and the outbox

A third-party app (the first is [bot.seo](https://bot.seo.w3bs.org)) can queue
posts that the person's **own** myna then posts, from their own computer, with
their own accounts. mynaposter.com holds the text for a few minutes and never
holds a social credential or posts anything itself.

```
app server ──POST /openconnection/v1/posts──▶ mynaposter.com (outbox table)
                                                   ▲
person's myna daemon ──GET /v1/outbox, POST /v1/outbox/:id/ack──┘
        │
        └─▶ local pacer (skills, caps, gaps) ─▶ Bluesky, Mastodon, LinkedIn, ...
```

## 1. Connect: the redirect flow

Send the person's browser to:

```
https://mynaposter.com/connect?app=<name>&scopes=post:queue&redirect_uri=<https url>&state=<opaque>
```

| Parameter | |
| --- | --- |
| `app` | The name shown to the person and in their connected-apps list. |
| `scopes` | Comma list. `post:queue` is never granted unless named. Others: `accounts:read`, `analyze:create`, `write:create`, `suggest:create`, `activity:write`. |
| `redirect_uri` | Must be `https`, no credentials. Any fragment is dropped; existing query parameters are kept. |
| `state` | Opaque, returned unchanged (up to 500 characters). Check it. |

The person signs in (or creates an account), sees the app name, the host of
`redirect_uri` and what each scope allows, and approves. The browser is sent to:

```
<redirect_uri>?setup=<secret>&state=<state>
```

If they deny: `<redirect_uri>?error=access_denied&state=<state>`.

`setup` is single use and expires in 15 minutes. Claim it from your server:

```
POST https://mynaposter.com/api/openconnection/claim/<secret>
     (https://mynaposter.com/openconnection/claim/<secret> is the same route)
Content-Type: application/json

{ "app": { "name": "bot.seo", "url": "https://bot.seo.w3bs.org", "version": "1.0.0" } }   (body optional)
```

```json
200 {
  "access_url": "https://mynaposter.com/api/openconnection/v1",
  "token": "oc_...",
  "auth": "bearer",
  "scopes": ["post:queue"],
  "profiles": ["social"],
  "expires": null,
  "expires_at": null,
  "principal": { "name": "..." }
}
```

Errors: `404 {"error":"unknown"}`, `403 {"error":"claimed"}` (already used:
someone else saw it), `410 {"error":"expired"}`.

The token does not expire. It works until the person revokes it at
mynaposter.com/connect (or `myna connect revoke <id>`), or the app calls
`DELETE /openconnection/v1`. A revoked token gets `401 {"error":"revoked"}`, and
any of its posts still waiting are never handed out.

The app name the person approved wins over the name the app sends at claim.

Without a browser, the person can also make a setup token by hand
(mynaposter.com/connect, or `myna connect token --scopes post:queue`): the
token is the claim URL in base64url.

## 2. Queue a post

```
POST https://mynaposter.com/api/openconnection/v1/posts
Authorization: Bearer oc_...
Content-Type: application/json

{
  "text": "What we found on example.com this week",   // required, at most 2000 characters
  "url": "https://example.com/report",                 // optional; appended on a line of its own unless text already contains it
  "targets": "bluesky,mastodon",                       // optional; networks or account ids; omitted = the person's default
  "not_before": "2026-12-13T09:00:00Z",                // optional; held on the server until then
  "idempotency_key": "report-1234"                     // required, at most 200 characters, unique per connection
}
```

| Answer | |
| --- | --- |
| `202 {"id": "<uuid>", "status": "pending"}` | queued |
| `200 {"id": "<uuid>", "status": "..."}` | that `idempotency_key` was seen before on this connection: the existing post, unchanged |
| `400 {"error": "invalid", "field": "text", "message": "..."}` | a field is wrong (`targets` cannot be `all`) |
| `401 {"error": "unauthorized" \| "revoked"}` | |
| `403 {"error": "scope", "scope": "post:queue"}` | the connection lacks `post:queue` |
| `429 {"error": "rate_limited"}` + `Retry-After` | more than 50 posts in a rolling day on this connection |

## 3. Watch it

```
GET https://mynaposter.com/api/openconnection/v1/posts/<id>
Authorization: Bearer oc_...

200 { "id": "<uuid>", "status": "pending", "error": null }
```

| Status | |
| --- | --- |
| `pending` | waiting for the person's myna |
| `claimed` | their myna pulled it; back to `pending` if it does not answer in 10 minutes |
| `queued` | in their local pacer's queue; it goes out on their schedule (hours, sometimes days) |
| `posted` | at least one target went out (`error` lists any that did not) |
| `failed` | none did; `error` says why |

The person's own webhooks (`post.published`, `post.failed`) also fire when
their myna relays them.

## 4. What the person needs running

- **myna 0.59.0 or later** (`curl -fsSL https://mynaposter.com/install.sh | sh`, or
  `bun add -g @profullstack/myna`).
- **Signed in to myna cloud** with the same account they approved with:
  `myna cloud login`.
- **The daemon running**: `myna run` (or the systemd user service). It pulls
  the outbox every 5 minutes.
- **Accounts connected** for the targets (`myna login bluesky`, ...), and the
  vault unlocked if it uses a passphrase.

`myna outbox` lists what was pulled and what became of it; `myna outbox pull`
pulls now; `myna outbox off` stops the daemon pulling (settings.json
`outbox.enabled`, `outbox.everyMinutes`). Each post goes through the same
pacer as `myna post`: the person's skills, daily caps and gaps all apply, and
`myna queue` / `myna cancel <id>` work on it like any other queued post.

## The person's myna side (for reference)

```
GET  https://mynaposter.com/api/v1/outbox?limit=20        (myna cloud bearer, not the site cookie)
200 { "ok": true, "items": [ { "id", "app", "text", "url", "targets", "not_before", "created_at" } ], "claim_minutes": 10 }

POST https://mynaposter.com/api/v1/outbox/<id>/ack        { "status": "queued" | "posted" | "failed", "error"?: "..." }
200 { "ok": true, "id", "status", "error" }   404 not yours   409 already posted/failed
```
