/**
 * The Studio sender: every turn it claims the posts that are due and sends
 * each to its channels through myna's own adapters, with myna's per-network
 * tailoring (length, threads, titles). There is no second posting engine here:
 * `tailor` and `network.post` are the ones the CLI and daemon use.
 *
 * At most once. A post is claimed (`scheduled` to `sending`) with SKIP LOCKED,
 * so two processes never take the same one, and a target is marked `sending`
 * before its network call. A process that dies mid-send leaves `sending`
 * targets behind; the next turn marks those failed ("interrupted") instead of
 * posting them again, because a second copy on someone's timeline is worse
 * than a failure they can see and resend.
 */
import { deriveTitle, tailor, type Account, type PostResult } from "@profullstack/myna-core";
import { db } from "../db/index.ts";
import { unseal } from "./crypto.ts";
import { getNetwork } from "@profullstack/myna-core";
import { saveStats, staleStats, type ChannelRow, type PostRow } from "./store.ts";

export function accountFor(channel: ChannelRow, key: Buffer): Account {
  return {
    id: `${channel.network}:${channel.handle}`,
    network: channel.network,
    handle: channel.handle,
    displayName: channel.display_name ?? undefined,
    addedAt: new Date(channel.created_at).toISOString(),
    creds: JSON.parse(unseal(channel.creds_sealed, key)) as Record<string, string>,
    meta: channel.meta ?? {},
  };
}

/** Send one post's text to one channel. Exported for tests with a fake network. */
export async function sendTo(
  account: Account,
  post: { text: string; title: string | null },
  network = getNetwork(account.network),
): Promise<{ ok: true; first: PostResult } | { ok: false; error: string }> {
  if (!network) return { ok: false, error: `${account.network} is not a network myna knows.` };
  try {
    const title = post.title || (network.caps.needsTitle ? deriveTitle(post.text) : undefined);
    const parts = tailor(network.id, { text: post.text, title, thread: true });
    let replyTo: string | undefined;
    let first: PostResult | undefined;
    for (const part of parts) {
      const result = await network.post(account, { text: part, title, replyTo });
      first ??= result;
      replyTo = result.id;
    }
    return { ok: true, first: first! };
  } catch (error) {
    return { ok: false, error: (error as Error).message.slice(0, 500) };
  }
}

export async function runSenderTurn(key: Buffer, limit = 10): Promise<number> {
  const sql = db();
  await sql`
    UPDATE studio_post_targets SET status = 'failed', error = 'interrupted while sending; not retried to avoid a double post', sent_at = now()
    WHERE status = 'sending' AND post_id IN (SELECT id FROM studio_posts WHERE status = 'sending' AND updated_at < now() - interval '10 minutes')`;
  await finishStuck();

  const claimed = await sql<PostRow[]>`
    UPDATE studio_posts SET status = 'sending', updated_at = now()
    WHERE id IN (
      SELECT id FROM studio_posts WHERE status = 'scheduled' AND scheduled_for <= now()
      ORDER BY scheduled_for LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ) RETURNING *`;
  for (const post of claimed) await sendPost(post, key);
  return claimed.length;
}

async function finishStuck(): Promise<void> {
  const sql = db();
  const stuck = await sql<{ id: string }[]>`SELECT id FROM studio_posts WHERE status = 'sending' AND updated_at < now() - interval '10 minutes'`;
  for (const { id } of stuck) await settle(id);
}

async function settle(postId: string): Promise<void> {
  const sql = db();
  const [c] = await sql<{ ok: number; bad: number; open: number }[]>`
    SELECT count(*) FILTER (WHERE status = 'sent')::int AS ok, count(*) FILTER (WHERE status = 'failed')::int AS bad,
      count(*) FILTER (WHERE status NOT IN ('sent', 'failed'))::int AS open
    FROM studio_post_targets WHERE post_id = ${postId}`;
  if (!c || c.open > 0) return;
  const status = c.bad === 0 ? "sent" : c.ok === 0 ? "failed" : "partial";
  await sql`UPDATE studio_posts SET status = ${status}, sent_at = now(), updated_at = now() WHERE id = ${postId}`;
}

async function sendPost(post: PostRow, key: Buffer): Promise<void> {
  const sql = db();
  const targets = await sql<(ChannelRow & { target_status: string })[]>`
    SELECT c.*, t.status AS target_status FROM studio_post_targets t JOIN studio_channels c ON c.id = t.channel_id
    WHERE t.post_id = ${post.id}`;
  await Promise.all(
    targets
      .filter((c) => c.target_status === "waiting" || c.target_status === "failed")
      .map(async (channel) => {
        await sql`UPDATE studio_post_targets SET status = 'sending', error = NULL WHERE post_id = ${post.id} AND channel_id = ${channel.id}`;
        let outcome: Awaited<ReturnType<typeof sendTo>>;
        try {
          outcome = await sendTo(accountFor(channel, key), post);
        } catch (error) {
          outcome = { ok: false, error: (error as Error).message };
        }
        if (outcome.ok) {
          await sql`
            UPDATE studio_post_targets SET status = 'sent', url = ${outcome.first.url ?? null}, remote_id = ${outcome.first.id}, sent_at = now()
            WHERE post_id = ${post.id} AND channel_id = ${channel.id}`;
        } else {
          await sql`UPDATE studio_post_targets SET status = 'failed', error = ${outcome.error}, sent_at = now() WHERE post_id = ${post.id} AND channel_id = ${channel.id}`;
        }
      }),
  );
  await settle(post.id);
}

/** Pull likes, reposts and replies for recent sends on networks that report them. */
export async function refreshStats(workspaceId: string, key: Buffer): Promise<number> {
  const sql = db();
  let n = 0;
  for (const t of await staleStats(workspaceId)) {
    const [channel] = await sql<ChannelRow[]>`SELECT * FROM studio_channels WHERE id = ${t.channel_id}`;
    const network = channel ? getNetwork(channel.network) : undefined;
    if (!channel || !network?.stats || !t.remote_id) continue;
    try {
      const s = await network.stats(accountFor(channel, key), t.remote_id);
      await saveStats(t.post_id, t.channel_id, s);
      n++;
    } catch {
      await saveStats(t.post_id, t.channel_id, { likes: t.likes ?? undefined, reposts: t.reposts ?? undefined, replies: t.replies ?? undefined });
    }
  }
  return n;
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startSender(key: Buffer, intervalMs = 30_000): void {
  if (timer) return;
  let busy = false;
  timer = setInterval(() => {
    if (busy) return;
    busy = true;
    runSenderTurn(key)
      .then((n) => {
        if (n) console.log(`studio sender: ${n} post(s)`);
      })
      .catch((error: Error) => console.error(`studio sender: ${error.message}`))
      .finally(() => {
        busy = false;
      });
  }, intervalMs);
}
