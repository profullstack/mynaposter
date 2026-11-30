/**
 * Myna Studio plans: what a workspace may do, and what a 30-day period costs.
 *
 * Every paid plan is paid from the workspace owner's c0mpute balance (CoinPay
 * top-ups plus node earnings), one 30-day period at a time. Nothing renews by
 * itself: CoinPay is crypto top-ups, there is no card on file to pull from, so
 * a lapsed plan drops back to the free limits until someone buys another
 * period. Pure: no database, no network, so the limits are unit tested.
 */

export type PlanId = "free" | "creator" | "team" | "agency";

export interface Plan {
  id: PlanId;
  name: string;
  /** USD for one 30-day period. 0 for free. Under the $50 cap of one c0mpute app charge. */
  priceUsd: number;
  /** Connected channels (social accounts) in the workspace. */
  channels: number;
  /** People in the workspace, the owner included. */
  members: number;
  /** Posts scheduled per calendar month (UTC). Infinity for unlimited. */
  postsPerMonth: number;
  /** Posts by editors wait for an owner or admin to approve them. */
  approvals: boolean;
  blurb: string;
}

export const PERIOD_DAYS = 30;

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    priceUsd: 0,
    channels: 3,
    members: 1,
    postsPerMonth: 30,
    approvals: false,
    blurb: "3 channels, 30 posts a month, just you.",
  },
  creator: {
    id: "creator",
    name: "Creator",
    priceUsd: 9,
    channels: 10,
    members: 2,
    postsPerMonth: Infinity,
    approvals: false,
    blurb: "10 channels, unlimited posts, you plus one helper.",
  },
  team: {
    id: "team",
    name: "Team",
    priceUsd: 19,
    channels: 30,
    members: 10,
    postsPerMonth: Infinity,
    approvals: true,
    blurb: "30 channels, 10 seats, approvals before anything goes out.",
  },
  agency: {
    id: "agency",
    name: "Agency",
    priceUsd: 49,
    channels: 100,
    members: 1000,
    postsPerMonth: Infinity,
    approvals: true,
    blurb: "100 channels, unlimited seats, approvals, for client work.",
  },
};

export const PLAN_IDS = Object.keys(PLANS) as PlanId[];

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as string[]).includes(value);
}

/** The plan in force: the bought one until it lapses, then free. */
export function effectivePlan(plan: string, until: Date | null, now = new Date()): Plan {
  if (!isPlanId(plan) || plan === "free") return PLANS.free;
  if (!until || until.getTime() <= now.getTime()) return PLANS.free;
  return PLANS[plan];
}

/**
 * When a new period ends. Buying the plan already in force extends it from its
 * current end, so nobody loses days by renewing early; buying a different plan
 * starts a fresh 30 days now (the old plan's remaining days are not carried,
 * and the UI says so before the charge).
 */
export function nextUntil(current: { plan: string; until: Date | null }, buying: PlanId, now = new Date()): Date {
  const ms = PERIOD_DAYS * 86_400_000;
  const active = current.until && current.until.getTime() > now.getTime() && current.plan === buying;
  const from = active ? current.until!.getTime() : now.getTime();
  return new Date(from + ms);
}

/** The first instant of the UTC month `now` is in: where the monthly post count starts. */
export function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export type Role = "owner" | "admin" | "editor" | "viewer";
export const ROLES: Role[] = ["owner", "admin", "editor", "viewer"];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as string[]).includes(value);
}

/** What each role may do. Owners and admins run the workspace; editors write; viewers read. */
export const can = {
  write: (role: Role) => role !== "viewer",
  approve: (role: Role) => role === "owner" || role === "admin",
  manageChannels: (role: Role) => role === "owner" || role === "admin",
  manageTeam: (role: Role) => role === "owner" || role === "admin",
  billing: (role: Role) => role === "owner",
};

/**
 * The status a post gets when it is saved with a time. With approvals on, an
 * editor's post waits for an owner or admin; everyone else's is scheduled.
 */
export function statusOnSchedule(role: Role, approvalsOn: boolean): "scheduled" | "pending" {
  return approvalsOn && !can.approve(role) ? "pending" : "scheduled";
}

/** The idempotency key for buying one period, stable across retries of the same click. */
export function planChargeKey(workspaceId: string, plan: PlanId, nonce: string): string {
  return `studio:${workspaceId}:${plan}:${nonce}`.slice(0, 120);
}
