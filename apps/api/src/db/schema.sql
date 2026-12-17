-- myna hosted schema.
--
-- The local CLI keeps everything in ~/.config/myna; this is the shape when
-- myna runs as a service for more than one person. Credentials arrive already
-- encrypted by the same AES-256-GCM envelope the local vault uses, so the
-- database never holds a usable token.

create table if not exists users (
  id           uuid primary key default gen_random_uuid(),
  email        text not null unique,
  created_at   timestamptz not null default now()
);

create table if not exists api_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id) on delete cascade,
  -- sha256 of the token. The token itself is shown once, at creation.
  token_hash   text not null unique,
  name         text not null default 'default',
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists api_tokens_user_idx on api_tokens(user_id);

-- OAuth sessions bind short lived access tokens to a refresh-token family. A
-- password reset or token revoke kills the family, including refresh tokens
-- that have not yet been exchanged.
create table if not exists oauth_sessions (
  id           uuid primary key,
  user_id      uuid not null references users(id) on delete cascade,
  client_id    text not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz
);

alter table api_tokens add column if not exists expires_at timestamptz;
alter table api_tokens add column if not exists oauth_session_id uuid references oauth_sessions(id) on delete cascade;
create index if not exists api_tokens_oauth_expiry_idx on api_tokens(expires_at) where oauth_session_id is not null;

create table if not exists oauth_refresh_tokens (
  id           uuid primary key,
  session_id   uuid not null references oauth_sessions(id) on delete cascade,
  token_hash   text not null unique,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  used_at      timestamptz
);

create index if not exists oauth_refresh_session_idx on oauth_refresh_tokens(session_id);
-- The token this one replaced, and when a never-used token was retired because
-- its parent was presented again (the client lost the reply that carried it).
alter table oauth_refresh_tokens add column if not exists parent_id uuid;
alter table oauth_refresh_tokens add column if not exists superseded_at timestamptz;
create index if not exists oauth_refresh_parent_idx on oauth_refresh_tokens(parent_id) where parent_id is not null;
create index if not exists oauth_refresh_expiry_idx on oauth_refresh_tokens(expires_at) where used_at is not null;

create table if not exists oauth_authorization_requests (
  id               uuid primary key,
  csrf_hash        text not null,
  client_id        text not null,
  redirect_uri     text not null,
  code_challenge   text not null,
  state            text not null,
  login_hint       text not null default '',
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null
);

create index if not exists oauth_authorization_requests_expiry_idx on oauth_authorization_requests(expires_at);

create table if not exists oauth_authorization_codes (
  id               uuid primary key,
  code_hash        text not null unique,
  user_id          uuid not null references users(id) on delete cascade,
  client_id        text not null,
  redirect_uri     text not null,
  code_challenge   text not null,
  expires_at       timestamptz not null,
  used_at          timestamptz,
  created_at       timestamptz not null default now()
);

create index if not exists oauth_authorization_codes_expiry_idx on oauth_authorization_codes(expires_at);

create table if not exists oauth_device_codes (
  id               uuid primary key,
  device_code_hash text not null unique,
  user_code_hash   text not null unique,
  client_id        text not null,
  status           text not null default 'pending',
  user_id          uuid references users(id) on delete cascade,
  expires_at       timestamptz not null,
  interval_seconds integer not null default 5,
  last_polled_at   timestamptz,
  consumed_at      timestamptz,
  created_at       timestamptz not null default now()
);

create index if not exists oauth_device_codes_expiry_idx on oauth_device_codes(expires_at);

-- MCP connectors (claude.ai, ChatGPT, Claude Code) register themselves here by
-- RFC 7591 dynamic registration. Public clients only, so there is no secret.
-- client_id starts with mcpc_; their oauth_sessions carry the same id, which
-- is how cloud.whoami keeps those tokens to /api/mcp.
create table if not exists oauth_clients (
  client_id     text primary key,
  client_name   text not null,
  redirect_uris text[] not null,
  client_uri    text,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);

create table if not exists accounts (
  id           text primary key,
  user_id      uuid not null references users(id) on delete cascade,
  network      text not null,
  handle       text not null,
  display_name text,
  -- The encrypted envelope: {iv, tag, data}. Never plaintext.
  -- UNUSED as of 2026-10-28 (no code writes it; 0 rows). Fleet rule: if hosted
  -- accounts ever land here, seal creds under the USER's passphrase
  -- (@profullstack/sealed-secrets) and open them only inside an unlock session
  -- the user starts; never under a key the server holds.
  creds        jsonb not null,
  meta         jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  unique (user_id, network, handle)
);

create index if not exists accounts_user_idx on accounts(user_id);

create table if not exists queued_posts (
  id            text primary key,
  user_id       uuid not null references users(id) on delete cascade,
  scheduled_for timestamptz not null,
  targets       text[] not null,
  text          text not null,
  title         text,
  media_paths   text[],
  extra         jsonb not null default '{}'::jsonb,
  thread        boolean not null default true,
  status        text not null default 'pending',
  attempts      integer not null default 0,
  last_error    text,
  results       jsonb,
  created_at    timestamptz not null default now()
);

-- The scheduler's hot query is "pending and due", so index exactly that.
create index if not exists queued_posts_due_idx
  on queued_posts (scheduled_for)
  where status = 'pending';

create index if not exists queued_posts_user_idx on queued_posts(user_id, created_at desc);

create table if not exists post_history (
  id          bigserial primary key,
  user_id     uuid not null references users(id) on delete cascade,
  account_id  text not null,
  network     text not null,
  handle      text not null,
  text        text not null,
  ok          boolean not null,
  post_id     text,
  url         text,
  error       text,
  created_at  timestamptz not null default now()
);

create index if not exists post_history_user_idx on post_history(user_id, created_at desc);

-- Cloud backup.
--
-- The blob is a myna bundle, already sealed on the client with a passphrase
-- that never leaves that machine. The server stores ciphertext it cannot read,
-- so a full compromise here leaks no social token. That is the whole design:
-- "cloud backup" must not mean "trust the server with every account you have".
create table if not exists backups (
  user_id     uuid primary key references users(id) on delete cascade,
  -- The sealed bundle, verbatim. Opaque to this side.
  blob        text not null,
  -- Readable header the client also stores in the clear, so `cloud status`
  -- can say what is up there without the passphrase.
  meta        jsonb not null default '{}'::jsonb,
  bytes       integer not null,
  updated_at  timestamptz not null default now()
);

-- Passwords, for the devices magic links and passkeys cannot reach.
-- scrypt with a per-user salt; the parameters travel with the row so they can
-- be raised later without invalidating every existing password.
alter table users add column if not exists password_hash text;
alter table users add column if not exists password_salt text;
alter table users add column if not exists password_params jsonb;

-- The reshare network.
--
-- A profile is the person's OpenProfile.md, verbatim, plus the fields the
-- matcher reads out of it so a query can narrow before the scorer runs. The
-- Markdown is canonical; the columns are regenerated from it on every PUT.
create table if not exists reshare_profiles (
  user_id      uuid primary key references users(id) on delete cascade,
  markdown     text not null,
  name         text,
  handle       text,
  topics       text[] not null default '{}',
  refused      text[] not null default '{}',
  networks     text[] not null default '{}',
  accounts     text[] not null default '{}',
  rate_usd     numeric(10, 4) not null default 0,
  per_day      integer not null default 3,
  pay          text,
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- "Please reshare this": the post as it exists on each network, a link any
-- network can quote, the topics, and what the author offers per reshare.
create table if not exists reshare_requests (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id) on delete cascade,
  title        text,
  text         text,
  topics       text[] not null default '{}',
  posts        jsonb not null default '[]'::jsonb,
  link         text,
  bounty_usd   numeric(10, 4) not null default 0,
  max_sharers  integer not null default 10,
  status       text not null default 'open',
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '7 days'
);

create index if not exists reshare_requests_open_idx
  on reshare_requests (created_at desc)
  where status = 'open';

create index if not exists reshare_requests_user_idx on reshare_requests(user_id, created_at desc);

-- One sharer, one request, one network. Claimed when the sharer's myna picks
-- it up, done or failed when it reports back, paid when the author says so.
create table if not exists reshare_claims (
  id           uuid primary key default gen_random_uuid(),
  request_id   uuid not null references reshare_requests(id) on delete cascade,
  sharer_id    uuid not null references users(id) on delete cascade,
  network      text not null,
  status       text not null default 'claimed',
  result_url   text,
  error        text,
  bounty_usd   numeric(10, 4) not null default 0,
  created_at   timestamptz not null default now(),
  done_at      timestamptz,
  paid_at      timestamptz,
  pay_ref      text,
  unique (request_id, sharer_id, network)
);

create index if not exists reshare_claims_request_idx on reshare_claims(request_id);
create index if not exists reshare_claims_sharer_idx on reshare_claims(sharer_id, created_at desc);

-- The atproto directory: PDSes, relays, feed generators and labelers anyone
-- can list, each probed before it is shown and again on a schedule. What is
-- listed is what the server said about itself.
create table if not exists atproto_servers (
  id            text primary key,
  url           text not null unique,
  user_id       uuid references users(id) on delete set null,
  kind          text not null default 'unknown',
  online        boolean not null default false,
  did           text,
  user_domains  text[] not null default '{}',
  invite_code_required boolean,
  version       text,
  name          text,
  description   text,
  tags          text[] not null default '{}',
  seen_at       timestamptz,
  first_seen_at timestamptz not null default now(),
  failures      integer not null default 0,
  last_error    text
);

create index if not exists atproto_servers_kind_idx on atproto_servers(kind, online);

-- Hand-offs: the steps only a person can do (a Reddit comment, an HN
-- submission), kept as cards a phone can open at mynaposter.com/handoff/<id>.
-- The id is 128 random bits and is the whole secret: reading a card and
-- marking it done need the link and nothing else; listing and deleting are
-- the owner's.
create table if not exists handoffs (
  id          text primary key,
  user_id     uuid not null references users(id) on delete cascade,
  place       text not null,
  title       text not null,
  text        text not null,
  open_url    text,
  steps       text[] not null default '{}',
  account     text,
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);

create index if not exists handoffs_user_idx on handoffs(user_id, created_at desc);

-- Settings sync (@profullstack/synconfig): revisions of a user's settings
-- snapshot, plain JSON, because nothing in it is a secret (accounts travel
-- sealed through cloud backup). Revision is a monotonic integer per user;
-- the insert allocates max + 1 under a precondition on max, and the unique
-- index is the backstop. The last ten are kept.
create table if not exists settings_snapshots (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id) on delete cascade,
  revision    integer not null,
  digest      text not null,
  host        text,
  version     text,
  size        integer not null,
  body        jsonb not null,
  created_at  timestamptz not null default now(),
  unique (user_id, revision)
);

create index if not exists settings_snapshots_user_idx on settings_snapshots(user_id, revision desc);

-- OpenConnection (https://logicsrc.com/openconnection): the door an app that
-- cannot register walks through. A signed-in person makes a setup token, pastes
-- it into the app, and the app claims it once for a bearer of its own. The
-- setup secret and the bearer are stored as sha256, shown once, like api_tokens.
-- Nothing here holds a social credential: an app acts through the bridge.
create table if not exists oc_setup_tokens (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  secret_hash   text not null unique,
  scopes        text[] not null default '{}',
  expires_at    timestamptz not null,
  claimed_at    timestamptz,
  -- What the app said about itself at claim: {name, url, version}.
  claimed_by    jsonb,
  -- A second claim of a used token means someone else saw it. Counted so the
  -- person's apps page can say so.
  reclaims      integer not null default 0,
  created_at    timestamptz not null default now()
);

create index if not exists oc_setup_tokens_user_idx on oc_setup_tokens(user_id, created_at desc);

create table if not exists oc_access_tokens (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  setup_id      uuid references oc_setup_tokens(id) on delete set null,
  token_hash    text not null unique,
  app           jsonb not null default '{}'::jsonb,
  scopes        text[] not null default '{}',
  issued_at     timestamptz not null default now(),
  expires_at    timestamptz,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

create index if not exists oc_access_tokens_user_idx on oc_access_tokens(user_id, issued_at desc);

-- What an app posted with the person's own hands, reported back so the
-- person's history and recap see it. The bridge never made the post.
create table if not exists oc_activity (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  token_id      uuid references oc_access_tokens(id) on delete set null,
  app           text,
  network       text not null,
  kind          text not null default 'post',
  url           text,
  text          text,
  project       text,
  at            timestamptz not null default now(),
  created_at    timestamptz not null default now()
);

create index if not exists oc_activity_user_idx on oc_activity(user_id, at desc);

-- The redirect flow (mynaposter.com/connect?app=&scopes=&redirect_uri=&state=):
-- the app name the person approved and where the browser was sent back to.
alter table oc_setup_tokens add column if not exists app jsonb;
alter table oc_setup_tokens add column if not exists redirect_uri text;

-- The outbox: posts an app queued with post:queue, waiting for the person's own
-- myna (the daemon, signed in to myna cloud) to pull them and post them with the
-- person's own accounts. The server never holds a social credential and never
-- posts; it only hands the text over. pending -> claimed (pulled, 10 minutes to
-- ack or it goes back to pending) -> queued (in the local pacer) -> posted|failed.
create table if not exists outbox (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references users(id) on delete cascade,
  connection_id    uuid not null references oc_access_tokens(id) on delete cascade,
  app              text,
  text             text not null,
  url              text,
  -- Comma list of networks or account ids; null means the person's default.
  targets          text,
  not_before       timestamptz,
  idempotency_key  text not null,
  status           text not null default 'pending' check (status in ('pending', 'claimed', 'queued', 'posted', 'failed')),
  error            text,
  claimed_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (user_id, connection_id, idempotency_key)
);

create index if not exists outbox_user_status_idx on outbox(user_id, status, created_at);
create index if not exists outbox_connection_created_idx on outbox(connection_id, created_at desc);

-- Newsletter one-click unsubscribe. One inbox per user, a random public id
-- the links carry; the tokens were made on the sender's machine and mean
-- nothing here, so this table never holds an email address.
create table if not exists newsletter_inboxes (
  id          text primary key,
  user_id     uuid not null unique references users(id) on delete cascade,
  created_at  timestamptz not null default now()
);

create table if not exists newsletter_unsubscribes (
  inbox_id    text not null references newsletter_inboxes(id) on delete cascade,
  token       text not null,
  at          timestamptz not null default now(),
  primary key (inbox_id, token)
);

create index if not exists newsletter_unsubscribes_at_idx on newsletter_unsubscribes(inbox_id, at);

-- A token's latest state: the footer page offers Re-subscribe, and the
-- sender's myna needs to hear about that as well as the unsubscribe.
alter table newsletter_unsubscribes add column if not exists state text not null default 'unsubscribed';

-- Hosted sending (myna cloud sends mail for a user through Profullstack's
-- Resend account). One row per batch, reserved before it goes; the daily
-- cap is the sum of count over the last 24 hours. No address is kept.
create table if not exists cloud_mail_sends (
  id          bigserial primary key,
  user_id     uuid not null references users(id) on delete cascade,
  count       integer not null,
  at          timestamptz not null default now()
);

create index if not exists cloud_mail_sends_user_idx on cloud_mail_sends(user_id, at);

-- Forgot password. One row per reset mail; the token is stored hashed, lives
-- an hour and works once. Rows within the last hour also cap how many mails
-- one address can be sent.
create table if not exists password_resets (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id) on delete cascade,
  token_hash  text not null unique,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create index if not exists password_resets_user_idx on password_resets(user_id, created_at);

-- Porkbun webhooks (POST /v1/callbacks/porkbun[/<route>]). One row per event
-- id: Porkbun may deliver an event twice, and the id (a UUIDv7) is how it says
-- so. verified is false when the route had no signing secret configured.
create table if not exists porkbun_events (
  id          text primary key,
  route       text,
  event       text not null,
  created_at  timestamptz,
  received_at timestamptz not null default now(),
  verified    boolean not null default false,
  payload     jsonb not null
);

create index if not exists porkbun_events_received_idx on porkbun_events(received_at desc);

-- Customer webhooks (apps/api/src/webhooks.ts, @profullstack/webhooks). The DDL is the
-- package's own schemaSql("pg"); test/webhooks.test.ts fails if the two drift apart.
-- Endpoints belong to a myna cloud account (owner = users.id as text).
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS webhook_endpoints_owner ON webhook_endpoints(owner);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at BIGINT NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(status, next_at);

CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at);

-- Myna Studio: the multi-user social scheduler (apps/api/src/studio). People
-- sign in with c0mpute (bound to their CoinPay subject there; keyed here on the
-- c0mpute user id, never an email). Secrets are sealed with MYNA_STUDIO_KEY.
CREATE TABLE IF NOT EXISTS studio_users (
  id TEXT PRIMARY KEY,
  c0mpute_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  token_sealed TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS studio_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES studio_users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES studio_users(id),
  plan TEXT NOT NULL DEFAULT 'free',
  plan_until TIMESTAMPTZ,
  approvals BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS studio_members (
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES studio_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS studio_invites (
  code_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_by TEXT,
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS studio_channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  network TEXT NOT NULL,
  handle TEXT NOT NULL,
  display_name TEXT,
  creds_sealed TEXT NOT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  added_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS studio_channels_ws ON studio_channels(workspace_id);

CREATE TABLE IF NOT EXISTS studio_posts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  text TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL,
  scheduled_for TIMESTAMPTZ,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS studio_posts_ws_time ON studio_posts(workspace_id, scheduled_for);
CREATE INDEX IF NOT EXISTS studio_posts_due ON studio_posts(status, scheduled_for);

CREATE TABLE IF NOT EXISTS studio_post_targets (
  post_id TEXT NOT NULL REFERENCES studio_posts(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES studio_channels(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'waiting',
  url TEXT,
  remote_id TEXT,
  error TEXT,
  sent_at TIMESTAMPTZ,
  likes INTEGER,
  reposts INTEGER,
  replies INTEGER,
  stats_at TIMESTAMPTZ,
  PRIMARY KEY (post_id, channel_id)
);

CREATE TABLE IF NOT EXISTS studio_charges (
  idem_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  cost_usd NUMERIC NOT NULL,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Hosted connections (connections.ts): the social accounts a myna cloud
-- account connects so the hosted MCP (ChatGPT, Claude) can post with them.
-- Fleet rule (stack.md "User keys are sealed by the user"): every credential
-- is sealed with @profullstack/sealed-secrets under a data key that only the
-- user's passphrase or recovery key opens. The server keeps the data key in
-- memory while the user has the vault unlocked (8h default, 7d max); a
-- restart locks every vault. No server-held key opens these rows.
CREATE TABLE IF NOT EXISTS hosted_vaults (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  seal JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hosted_connections (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  network TEXT NOT NULL,
  handle TEXT NOT NULL,
  display_name TEXT,
  -- A sealed-secrets CipherBlob {ciphertext, iv, tag}, bound to user id and connection id.
  creds JSONB NOT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  UNIQUE (user_id, network, handle)
);

CREATE INDEX IF NOT EXISTS hosted_connections_user ON hosted_connections(user_id);

CREATE TABLE IF NOT EXISTS hosted_posts (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT REFERENCES hosted_connections(id) ON DELETE SET NULL,
  network TEXT NOT NULL,
  status TEXT NOT NULL,
  url TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hosted_posts_user_time ON hosted_posts(user_id, created_at);
