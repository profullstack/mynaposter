/**
 * Myna Studio data and rules: people, workspaces, seats, channels, posts,
 * approvals and plan limits, in Postgres. The HTTP layer (routes.ts) checks who
 * is asking; everything here takes the acting user and refuses what their role
 * or the workspace's plan does not allow, so a rule cannot be skipped by
 * calling a different route.
 */
import { db } from "../db/index.ts";
import { randomId, sha256 } from "./crypto.ts";
import { can, effectivePlan, isRole, monthStart, statusOnSchedule, type Plan, type Role } from "./plans.ts";

export class StudioError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export interface StudioUser {
  id: string;
  c0mpute_id: string;
  name: string;
  token_sealed: string;
  scope: string;
}

export interface WorkspaceRow {
  id: string;
  name: string;
  owner_id: string;
  plan: string;
  plan_until: Date | null;
  approvals: boolean;
  created_at: Date;
}

export interface Membership {
  workspace: WorkspaceRow;
  role: Role;
  plan: Plan;
}

const SESSION_DAYS = 30;
const MAX_TEXT = 20_000;

// ── people and sessions ─────────────────────────────────────────────────────

/**
 * Sign-in: find the person by their c0mpute id (never by email) or make them,
 * refresh the key they just granted, and make sure they have a workspace.
 */
export async function upsertUser(input: { c0mputeId: string; name: string; tokenSealed: string; scope: string }): Promise<StudioUser> {
  const sql = db();
  const [user] = await sql<StudioUser[]>`
    INSERT INTO studio_users (id, c0mpute_id, name, token_sealed, scope)
    VALUES (${`u_${randomId()}`}, ${input.c0mputeId}, ${input.name.slice(0, 120)}, ${input.tokenSealed}, ${input.scope})
    ON CONFLICT (c0mpute_id) DO UPDATE SET name = EXCLUDED.name, token_sealed = EXCLUDED.token_sealed, scope = EXCLUDED.scope, seen_at = now()
    RETURNING id, c0mpute_id, name, token_sealed, scope`;
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM studio_members WHERE user_id = ${user!.id}`;
  if (n === 0) await createWorkspace(user!.id, `${input.name.split(/\s+/)[0] || "My"}'s workspace`.slice(0, 80));
  return user!;
}

export async function userById(id: string): Promise<StudioUser | null> {
  const [user] = await db()<StudioUser[]>`SELECT id, c0mpute_id, name, token_sealed, scope FROM studio_users WHERE id = ${id}`;
  return user ?? null;
}

export async function createSession(userId: string): Promise<string> {
  const token = `mst_${randomId(24)}`;
  await db()`INSERT INTO studio_sessions (token_hash, user_id, expires_at) VALUES (${sha256(token)}, ${userId}, ${new Date(Date.now() + SESSION_DAYS * 86_400_000)})`;
  return token;
}

export async function sessionUser(token: string): Promise<StudioUser | null> {
  if (!token.startsWith("mst_")) return null;
  const [user] = await db()<StudioUser[]>`
    SELECT u.id, u.c0mpute_id, u.name, u.token_sealed, u.scope FROM studio_sessions s JOIN studio_users u ON u.id = s.user_id
    WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now()`;
  return user ?? null;
}

export async function endSession(token: string): Promise<void> {
  await db()`DELETE FROM studio_sessions WHERE token_hash = ${sha256(token)}`;
}

// ── workspaces and seats ────────────────────────────────────────────────────

export async function createWorkspace(ownerId: string, name: string): Promise<WorkspaceRow> {
  const sql = db();
  const clean = name.trim().slice(0, 80) || "Workspace";
  return await sql.begin(async (tx) => {
    const [ws] = await tx<WorkspaceRow[]>`INSERT INTO studio_workspaces (id, name, owner_id) VALUES (${`w_${randomId()}`}, ${clean}, ${ownerId}) RETURNING *`;
    await tx`INSERT INTO studio_members (workspace_id, user_id, role) VALUES (${ws!.id}, ${ownerId}, 'owner')`;
    return ws!;
  });
}

export async function workspacesFor(userId: string) {
  const rows = await db()<(WorkspaceRow & { role: string })[]>`
    SELECT w.*, m.role FROM studio_members m JOIN studio_workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ${userId} ORDER BY w.created_at`;
  return rows.map((r) => ({ id: r.id, name: r.name, role: r.role, plan: effectivePlan(r.plan, r.plan_until).id }));
}

/** The caller's seat in a workspace, or a 404 that does not say whether it exists. */
export async function membership(userId: string, workspaceId: string): Promise<Membership> {
  const [row] = await db()<(WorkspaceRow & { role: string })[]>`
    SELECT w.*, m.role FROM studio_members m JOIN studio_workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ${userId} AND w.id = ${workspaceId}`;
  if (!row || !isRole(row.role)) throw new StudioError("No such workspace.", 404);
  const { role, ...workspace } = row;
  return { workspace, role: row.role as Role, plan: effectivePlan(workspace.plan, workspace.plan_until) };
}

export function approvalsOn(m: Membership): boolean {
  return m.workspace.approvals && m.plan.approvals;
}

export async function workspaceSummary(m: Membership) {
  const sql = db();
  const id = m.workspace.id;
  const [counts] = await sql<{ channels: number; members: number; month: number; pending: number }[]>`
    SELECT
      (SELECT count(*)::int FROM studio_channels WHERE workspace_id = ${id}) AS channels,
      (SELECT count(*)::int FROM studio_members WHERE workspace_id = ${id}) AS members,
      (SELECT count(*)::int FROM studio_posts WHERE workspace_id = ${id} AND status <> 'draft' AND scheduled_for >= ${monthStart()}) AS month,
      (SELECT count(*)::int FROM studio_posts WHERE workspace_id = ${id} AND status = 'pending') AS pending`;
  const lim = (n: number) => (Number.isFinite(n) ? n : null);
  return {
    id,
    name: m.workspace.name,
    role: m.role,
    approvals: m.workspace.approvals,
    approvalsActive: approvalsOn(m),
    plan: {
      id: m.plan.id,
      name: m.plan.name,
      bought: m.workspace.plan,
      until: m.workspace.plan_until ? new Date(m.workspace.plan_until).toISOString() : null,
      limits: { channels: m.plan.channels, members: lim(m.plan.members), postsPerMonth: lim(m.plan.postsPerMonth), approvals: m.plan.approvals },
    },
    usage: counts,
  };
}

export async function renameWorkspace(m: Membership, name: string, approvals?: boolean): Promise<void> {
  if (!can.manageTeam(m.role)) throw new StudioError("Only an owner or admin can change the workspace.", 403);
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new StudioError("A workspace needs a name.");
  if (approvals === true && !m.plan.approvals) throw new StudioError(`Approvals come with the Team and Agency plans; this workspace is on ${m.plan.name}.`, 402);
  await db()`UPDATE studio_workspaces SET name = ${clean}, approvals = ${approvals ?? m.workspace.approvals} WHERE id = ${m.workspace.id}`;
}

export async function setPlan(workspaceId: string, plan: string, until: Date): Promise<void> {
  await db()`UPDATE studio_workspaces SET plan = ${plan}, plan_until = ${until} WHERE id = ${workspaceId}`;
}

export async function recordCharge(row: { idemKey: string; workspaceId: string; userId: string; plan: string; costUsd: number; outcome: string }): Promise<boolean> {
  const out = await db()`
    INSERT INTO studio_charges (idem_key, workspace_id, user_id, plan, cost_usd, outcome)
    VALUES (${row.idemKey}, ${row.workspaceId}, ${row.userId}, ${row.plan}, ${row.costUsd}, ${row.outcome})
    ON CONFLICT (idem_key) DO NOTHING`;
  return out.count === 1;
}

export async function chargeOutcome(idemKey: string): Promise<string | null> {
  const [row] = await db()<{ outcome: string }[]>`SELECT outcome FROM studio_charges WHERE idem_key = ${idemKey}`;
  return row?.outcome ?? null;
}

export async function updateChargeOutcome(idemKey: string, outcome: string): Promise<void> {
  await db()`UPDATE studio_charges SET outcome = ${outcome} WHERE idem_key = ${idemKey}`;
}

export async function members(m: Membership) {
  return await db()<{ user_id: string; name: string; role: string; added_at: Date }[]>`
    SELECT m.user_id, u.name, m.role, m.added_at FROM studio_members m JOIN studio_users u ON u.id = m.user_id
    WHERE m.workspace_id = ${m.workspace.id} ORDER BY m.added_at`;
}

export async function createInvite(m: Membership, actorId: string, role: string): Promise<string> {
  if (!can.manageTeam(m.role)) throw new StudioError("Only an owner or admin can invite people.", 403);
  if (!isRole(role) || role === "owner") throw new StudioError("Invite as admin, editor or viewer.");
  const [{ n }] = await db()<{ n: number }[]>`SELECT count(*)::int AS n FROM studio_members WHERE workspace_id = ${m.workspace.id}`;
  if (n >= m.plan.members) throw new StudioError(`${m.plan.name} has ${m.plan.members} seat${m.plan.members === 1 ? "" : "s"}. Upgrade to invite more people.`, 402);
  const code = `msi_${randomId(18)}`;
  await db()`
    INSERT INTO studio_invites (code_hash, workspace_id, role, created_by, expires_at)
    VALUES (${sha256(code)}, ${m.workspace.id}, ${role}, ${actorId}, ${new Date(Date.now() + 7 * 86_400_000)})`;
  return code;
}

export async function acceptInvite(userId: string, code: string): Promise<string> {
  const sql = db();
  return await sql.begin(async (tx) => {
    const [inv] = await tx<{ workspace_id: string; role: string }[]>`
      UPDATE studio_invites SET used_by = ${userId}, used_at = now()
      WHERE code_hash = ${sha256(String(code))} AND used_at IS NULL AND expires_at > now()
      RETURNING workspace_id, role`;
    if (!inv) throw new StudioError("That invite is used, expired or wrong.", 404);
    const [ws] = await tx<WorkspaceRow[]>`SELECT * FROM studio_workspaces WHERE id = ${inv.workspace_id} FOR UPDATE`;
    const plan = effectivePlan(ws!.plan, ws!.plan_until);
    const [{ n }] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM studio_members WHERE workspace_id = ${inv.workspace_id}`;
    if (n >= plan.members) throw new StudioError("That workspace has no free seat. Ask its owner to upgrade.", 402);
    await tx`
      INSERT INTO studio_members (workspace_id, user_id, role) VALUES (${inv.workspace_id}, ${userId}, ${inv.role})
      ON CONFLICT (workspace_id, user_id) DO NOTHING`;
    return inv.workspace_id;
  });
}

export async function setRole(m: Membership, targetUserId: string, role: string | null): Promise<void> {
  if (!can.manageTeam(m.role)) throw new StudioError("Only an owner or admin can change the team.", 403);
  if (targetUserId === m.workspace.owner_id) throw new StudioError("The owner's seat cannot be changed.", 403);
  if (role === null) {
    await db()`DELETE FROM studio_members WHERE workspace_id = ${m.workspace.id} AND user_id = ${targetUserId}`;
    return;
  }
  if (!isRole(role) || role === "owner") throw new StudioError("Roles: admin, editor or viewer.");
  await db()`UPDATE studio_members SET role = ${role} WHERE workspace_id = ${m.workspace.id} AND user_id = ${targetUserId}`;
}

// ── channels ────────────────────────────────────────────────────────────────

export interface ChannelRow {
  id: string;
  workspace_id: string;
  network: string;
  handle: string;
  display_name: string | null;
  creds_sealed: string;
  meta: Record<string, string>;
  created_at: Date;
}

export async function channels(workspaceId: string): Promise<ChannelRow[]> {
  return await db()<ChannelRow[]>`SELECT * FROM studio_channels WHERE workspace_id = ${workspaceId} ORDER BY created_at`;
}

export const publicChannel = (c: ChannelRow) => ({ id: c.id, network: c.network, handle: c.handle, name: c.display_name ?? c.handle, addedAt: new Date(c.created_at).toISOString() });

export async function addChannel(m: Membership, actorId: string, row: { network: string; handle: string; displayName?: string; credsSealed: string; meta: Record<string, string> }): Promise<ChannelRow> {
  if (!can.manageChannels(m.role)) throw new StudioError("Only an owner or admin can connect channels.", 403);
  const existing = await channels(m.workspace.id);
  if (existing.length >= m.plan.channels) throw new StudioError(`${m.plan.name} allows ${m.plan.channels} channels. Upgrade to connect more.`, 402);
  if (existing.some((c) => c.network === row.network && c.handle === row.handle)) throw new StudioError("That channel is already connected.", 409);
  const [c] = await db()<ChannelRow[]>`
    INSERT INTO studio_channels (id, workspace_id, network, handle, display_name, creds_sealed, meta, added_by)
    VALUES (${`c_${randomId()}`}, ${m.workspace.id}, ${row.network}, ${row.handle.slice(0, 200)}, ${row.displayName?.slice(0, 200) ?? null}, ${row.credsSealed}, ${db().json(row.meta)}, ${actorId})
    RETURNING *`;
  return c!;
}

export async function removeChannel(m: Membership, channelId: string): Promise<void> {
  if (!can.manageChannels(m.role)) throw new StudioError("Only an owner or admin can remove channels.", 403);
  await db()`DELETE FROM studio_channels WHERE id = ${channelId} AND workspace_id = ${m.workspace.id}`;
}

// ── posts ───────────────────────────────────────────────────────────────────

export interface PostRow {
  id: string;
  workspace_id: string;
  author_id: string;
  text: string;
  title: string | null;
  status: string;
  scheduled_for: Date | null;
  approved_by: string | null;
  note: string | null;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
}

export interface TargetRow {
  post_id: string;
  channel_id: string;
  status: string;
  url: string | null;
  error: string | null;
  sent_at: Date | null;
  likes: number | null;
  reposts: number | null;
  replies: number | null;
}

const EDITABLE = new Set(["draft", "pending", "scheduled", "failed"]);

export interface PostInputBody {
  text?: unknown;
  title?: unknown;
  channels?: unknown;
  scheduledFor?: unknown;
  draft?: unknown;
}

function parseWhen(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) throw new StudioError("scheduledFor must be an ISO date and time.");
  // A time in the past means "now": the sender picks it up on its next turn.
  return d;
}

async function checkSchedulable(m: Membership, excludePostId: string | null, when: Date): Promise<void> {
  const sql = db();
  const [{ ch }] = await sql<{ ch: number }[]>`SELECT count(*)::int AS ch FROM studio_channels WHERE workspace_id = ${m.workspace.id}`;
  if (ch > m.plan.channels) {
    throw new StudioError(`This workspace has ${ch} channels and ${m.plan.name} allows ${m.plan.channels}. Renew the plan or remove channels to schedule.`, 402);
  }
  if (Number.isFinite(m.plan.postsPerMonth)) {
    const start = monthStart(when);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM studio_posts WHERE workspace_id = ${m.workspace.id} AND status <> 'draft'
      AND scheduled_for >= ${start} AND scheduled_for < ${end} AND id <> ${excludePostId ?? ""}`;
    if (n >= m.plan.postsPerMonth) throw new StudioError(`${m.plan.name} schedules ${m.plan.postsPerMonth} posts a month. Upgrade for unlimited posts.`, 402);
  }
}

export async function savePost(m: Membership, actorId: string, body: PostInputBody, postId: string | null = null): Promise<PostRow> {
  if (!can.write(m.role)) throw new StudioError("Viewers cannot write posts.", 403);
  const sql = db();
  const existing = postId ? await postById(m.workspace.id, postId) : null;
  if (postId && !existing) throw new StudioError("No such post.", 404);
  if (existing && !EDITABLE.has(existing.status)) throw new StudioError(`A ${existing.status} post cannot be changed.`, 409);
  if (existing && existing.author_id !== actorId && !can.approve(m.role)) throw new StudioError("Editors can change only their own posts.", 403);

  const text = body.text === undefined && existing ? existing.text : String(body.text ?? "").trim();
  if (!text) throw new StudioError("Write something first.");
  if (text.length > MAX_TEXT) throw new StudioError(`Posts are limited to ${MAX_TEXT} characters.`);
  const title = body.title === undefined ? (existing?.title ?? null) : String(body.title ?? "").trim().slice(0, 300) || null;

  const all = await channels(m.workspace.id);
  let channelIds: string[];
  if (body.channels === undefined && existing) {
    channelIds = (await sql<{ channel_id: string }[]>`SELECT channel_id FROM studio_post_targets WHERE post_id = ${existing.id}`).map((r) => r.channel_id);
  } else {
    if (!Array.isArray(body.channels)) throw new StudioError("Pick at least one channel.");
    channelIds = [...new Set(body.channels.map(String))];
  }
  if (channelIds.length === 0) throw new StudioError("Pick at least one channel.");
  if (!channelIds.every((id) => all.some((c) => c.id === id))) throw new StudioError("A picked channel is not in this workspace.");

  const when = body.scheduledFor === undefined && existing ? existing.scheduled_for : parseWhen(body.scheduledFor);
  const draft = body.draft === true || !when;
  let status: string;
  if (draft) status = "draft";
  else {
    await checkSchedulable(m, existing?.id ?? null, when!);
    status = statusOnSchedule(m.role, approvalsOn(m));
  }
  const approvedBy = status === "scheduled" && approvalsOn(m) ? actorId : null;

  return await sql.begin(async (tx) => {
    let row: PostRow;
    if (existing) {
      [row] = (await tx<PostRow[]>`
        UPDATE studio_posts SET text = ${text}, title = ${title}, status = ${status}, scheduled_for = ${when ?? null},
          approved_by = ${approvedBy}, approved_at = ${approvedBy ? new Date() : null}, note = NULL, updated_at = now()
        WHERE id = ${existing.id} RETURNING *`) as unknown as [PostRow];
      await tx`DELETE FROM studio_post_targets WHERE post_id = ${existing.id}`;
    } else {
      [row] = (await tx<PostRow[]>`
        INSERT INTO studio_posts (id, workspace_id, author_id, text, title, status, scheduled_for, approved_by, approved_at)
        VALUES (${`p_${randomId()}`}, ${m.workspace.id}, ${actorId}, ${text}, ${title}, ${status}, ${when ?? null}, ${approvedBy}, ${approvedBy ? new Date() : null})
        RETURNING *`) as unknown as [PostRow];
    }
    for (const channelId of channelIds) await tx`INSERT INTO studio_post_targets (post_id, channel_id) VALUES (${row.id}, ${channelId})`;
    return row;
  });
}

/** Drag on the calendar: only the time changes. Same rules as a save. */
export async function reschedule(m: Membership, actorId: string, postId: string, when: unknown): Promise<PostRow> {
  return await savePost(m, actorId, { scheduledFor: when }, postId);
}

export async function postById(workspaceId: string, postId: string): Promise<PostRow | null> {
  const [row] = await db()<PostRow[]>`SELECT * FROM studio_posts WHERE id = ${postId} AND workspace_id = ${workspaceId}`;
  return row ?? null;
}

export async function deletePost(m: Membership, actorId: string, postId: string): Promise<void> {
  const post = await postById(m.workspace.id, postId);
  if (!post) throw new StudioError("No such post.", 404);
  if (post.status === "sending") throw new StudioError("That post is going out right now.", 409);
  if (post.author_id !== actorId && !can.approve(m.role)) throw new StudioError("Editors can delete only their own posts.", 403);
  await db()`DELETE FROM studio_posts WHERE id = ${postId} AND workspace_id = ${m.workspace.id}`;
}

export async function review(m: Membership, actorId: string, postId: string, decision: "approve" | "reject", note?: string): Promise<void> {
  if (!can.approve(m.role)) throw new StudioError("Only an owner or admin can approve posts.", 403);
  const status = decision === "approve" ? "scheduled" : "draft";
  const out = await db()`
    UPDATE studio_posts SET status = ${status}, approved_by = ${decision === "approve" ? actorId : null},
      approved_at = ${decision === "approve" ? new Date() : null}, note = ${note?.slice(0, 500) || null}, updated_at = now()
    WHERE id = ${postId} AND workspace_id = ${m.workspace.id} AND status = 'pending'`;
  if (out.count === 0) throw new StudioError("That post is not waiting for approval.", 409);
}

export async function listPosts(workspaceId: string, from: Date, to: Date, extra: { includeDrafts?: boolean } = {}) {
  const sql = db();
  const posts = await sql<PostRow[]>`
    SELECT * FROM studio_posts WHERE workspace_id = ${workspaceId}
      AND ((scheduled_for >= ${from} AND scheduled_for < ${to}) OR (${extra.includeDrafts ?? true} AND status IN ('draft', 'pending')))
    ORDER BY scheduled_for NULLS LAST, created_at LIMIT 1000`;
  const ids = posts.map((p) => p.id);
  const targets = ids.length ? await sql<TargetRow[]>`SELECT * FROM studio_post_targets WHERE post_id IN ${sql(ids)}` : [];
  return posts.map((p) => shapePost(p, targets.filter((t) => t.post_id === p.id)));
}

export function shapePost(p: PostRow, targets: TargetRow[]) {
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return {
    id: p.id,
    authorId: p.author_id,
    text: p.text,
    title: p.title,
    status: p.status,
    scheduledFor: iso(p.scheduled_for),
    note: p.note,
    sentAt: iso(p.sent_at),
    updatedAt: iso(p.updated_at),
    targets: targets.map((t) => ({ channelId: t.channel_id, status: t.status, url: t.url, error: t.error, likes: t.likes, reposts: t.reposts, replies: t.replies })),
  };
}

// ── analytics ───────────────────────────────────────────────────────────────

export async function analytics(workspaceId: string, days = 30) {
  const sql = db();
  const since = new Date(Date.now() - days * 86_400_000);
  const perChannel = await sql<{ channel_id: string; network: string; handle: string; sent: number; failed: number; likes: number; reposts: number; replies: number }[]>`
    SELECT c.id AS channel_id, c.network, c.handle,
      count(*) FILTER (WHERE t.status = 'sent')::int AS sent,
      count(*) FILTER (WHERE t.status = 'failed')::int AS failed,
      coalesce(sum(t.likes), 0)::int AS likes, coalesce(sum(t.reposts), 0)::int AS reposts, coalesce(sum(t.replies), 0)::int AS replies
    FROM studio_channels c LEFT JOIN studio_post_targets t ON t.channel_id = c.id AND t.sent_at >= ${since}
    WHERE c.workspace_id = ${workspaceId} GROUP BY c.id ORDER BY c.created_at`;
  const perDay = await sql<{ day: string; sent: number; failed: number }[]>`
    SELECT to_char(date_trunc('day', t.sent_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
      count(*) FILTER (WHERE t.status = 'sent')::int AS sent, count(*) FILTER (WHERE t.status = 'failed')::int AS failed
    FROM studio_post_targets t JOIN studio_posts p ON p.id = t.post_id
    WHERE p.workspace_id = ${workspaceId} AND t.sent_at >= ${since} GROUP BY 1 ORDER BY 1`;
  const top = await sql<{ post_id: string; text: string; url: string | null; network: string; likes: number; reposts: number; replies: number }[]>`
    SELECT t.post_id, left(p.text, 140) AS text, t.url, c.network,
      coalesce(t.likes, 0) AS likes, coalesce(t.reposts, 0) AS reposts, coalesce(t.replies, 0) AS replies
    FROM studio_post_targets t JOIN studio_posts p ON p.id = t.post_id JOIN studio_channels c ON c.id = t.channel_id
    WHERE p.workspace_id = ${workspaceId} AND t.status = 'sent' AND t.sent_at >= ${since}
    ORDER BY coalesce(t.likes, 0) + 2 * coalesce(t.reposts, 0) + coalesce(t.replies, 0) DESC, t.sent_at DESC LIMIT 10`;
  return { days, perChannel, perDay, top };
}

/** Sent targets whose engagement counts are older than an hour, for a stats refresh. */
export async function staleStats(workspaceId: string, limit = 40) {
  return await db()<(TargetRow & { remote_id: string | null })[]>`
    SELECT t.* FROM studio_post_targets t JOIN studio_posts p ON p.id = t.post_id
    WHERE p.workspace_id = ${workspaceId} AND t.status = 'sent' AND t.remote_id IS NOT NULL
      AND t.sent_at >= now() - interval '30 days' AND (t.stats_at IS NULL OR t.stats_at < now() - interval '1 hour')
    ORDER BY t.sent_at DESC LIMIT ${limit}`;
}

export async function saveStats(postId: string, channelId: string, s: { likes?: number; reposts?: number; replies?: number }): Promise<void> {
  await db()`
    UPDATE studio_post_targets SET likes = ${s.likes ?? null}, reposts = ${s.reposts ?? null}, replies = ${s.replies ?? null}, stats_at = now()
    WHERE post_id = ${postId} AND channel_id = ${channelId}`;
}
