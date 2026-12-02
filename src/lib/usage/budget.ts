import "server-only";

import { and, eq, gte, sql, type SQL } from "drizzle-orm";

import { getDb, schema, type Db } from "@/lib/db";
import { quotasEnv } from "@/lib/env";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";

import { LimitError, MESSAGES } from "./errors";

// The global daily budget (the spec's Auth and limits, task 6.1). Before a model call a
// `reserved` row with the call's estimated cost goes in, in a transaction that first sums
// the day's spending under an advisory lock: concurrent reservations take turns, each
// sees the ones before it, so together they can't pass the budget. After the call the row
// is `settled` with the real cost. A reservation that never settles (its process died)
// stops counting when it expires: counting its estimate for the rest of the day would let
// a crash loop use up the budget with calls that mostly never cost anything.
//
// The day is the UTC calendar day of the row's creation. Each user also has a daily
// share (guests a smaller one), checked in the same transaction, so one user can't spend
// the demo's budget for everyone; and guests together have a cap below the budget, so
// guests (who cost a click each to make) can't spend what is kept for signed-in users
// (security review LIMITS-2, AUTH-3).

const { usage } = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Longer than any single call may take (the chat's answer: 90 s; a studio job's calls:
// minutes), so a slow call's reservation still counts until it settles.
export const RESERVATION_TTL_MS = 20 * 60_000;

const LOCK = sql`SELECT pg_advisory_xact_lock(hashtextextended('usage-budget', 0))`;

export type BudgetLimits = {
  // USD for everyone, per UTC day; 0: no model calls at all.
  daily: number;
  // USD per user and day, by tier.
  guestDaily: number;
  userDaily: number;
  // USD for all guests together, per UTC day.
  guestsDaily: number;
};

export function budgetLimits(): BudgetLimits {
  const env = quotasEnv();
  return {
    daily: env.DAILY_BUDGET_USD,
    guestDaily: env.GUEST_DAILY_SPEND_USD,
    userDaily: env.USER_DAILY_SPEND_USD,
    guestsDaily: env.GUESTS_DAILY_BUDGET_USD,
  };
}

// What a row counts for: its cost once settled, its estimate while its reservation
// holds, nothing once that expired. The usage summary (./summary.ts) reads them too.
export const counted = sql`CASE
  WHEN ${usage.status} = 'settled' THEN ${usage.cost}
  WHEN ${usage.expiresAt} > now() THEN ${usage.estimate}
  ELSE 0 END`;
export const today = gte(usage.createdAt, sql`date_trunc('day', now(), 'UTC')`);

function sum(filter?: SQL) {
  const expression = filter
    ? sql`coalesce(sum(${counted}) FILTER (WHERE ${filter}), 0)`
    : sql`coalesce(sum(${counted}), 0)`;
  return expression.mapWith(Number);
}

export type Spent = { total: number; user: number; guests: number };

/** Today's spending, everyone's, the user's and all guests' (USD; open reservations included). */
export async function spentToday(
  userId: string | null,
  db: Pick<Tx, "select"> = getDb(),
): Promise<Spent> {
  const [row] = await db
    .select({
      total: sum(),
      user: userId === null ? sql`0`.mapWith(Number) : sum(eq(usage.userId, userId)),
      guests: sum(eq(usage.guest, true)),
    })
    .from(usage)
    .where(today);
  return { total: row?.total ?? 0, user: row?.user ?? 0, guests: row?.guests ?? 0 };
}

// `exempt`: the example notebooks' owner (the operator's seed, src/lib/examples): its
// calls count to the day's total and are recorded under it, but it has no share of its
// own, so seeding the examples isn't cut off halfway by a user's limit.
type Tier = { known: boolean; guest: boolean; exempt: boolean };

// In a reservation's transaction the user's row is held (FOR KEY SHARE) until the insert
// commits: a guest deleted at that moment (signing in) waits, rather than the insert
// failing on its foreign key (review 6.1 #3).
async function tierOf(
  tx: Pick<Tx, "select">,
  userId: string | null,
  hold = false,
): Promise<Tier> {
  if (userId === null) return { known: false, guest: false, exempt: false };
  const query = tx
    .select({ isAnonymous: schema.user.isAnonymous })
    .from(schema.user)
    .where(eq(schema.user.id, userId));
  const [row] = await (hold ? query.for("key share") : query);
  return row
    ? {
        known: true,
        guest: row.isAnonymous === true,
        exempt: userId === EXAMPLE_OWNER_ID,
      }
    : { known: false, guest: false, exempt: false };
}

// The refusal for `spent` plus `cost` more, if any. `cost` 0: whether anything is left.
function refusal(
  spent: Spent,
  cost: number,
  tier: Tier,
  limits: BudgetLimits,
): LimitError | undefined {
  const over = (total: number, limit: number) =>
    cost === 0 ? total >= limit : total + cost > limit;
  if (over(spent.total, limits.daily)) return new LimitError("budget", MESSAGES.budget);
  if (!tier.known || tier.exempt) return undefined;
  if (tier.guest && over(spent.guests, limits.guestsDaily)) {
    return new LimitError("budget", MESSAGES.guestsBudget);
  }
  const share = tier.guest ? limits.guestDaily : limits.userDaily;
  if (over(spent.user, share)) {
    return new LimitError("spend", tier.guest ? MESSAGES.guestSpend : MESSAGES.userSpend);
  }
  return undefined;
}

export type Reservation = {
  userId: string | null;
  feature: string;
  model: string;
  // USD, what the call may cost at most (roughly: see src/lib/ai/metered.ts).
  estimate: number;
};

export type ReserveOptions = { limits?: BudgetLimits; ttlMs?: number };

/**
 * Reserves the estimate against today's budget and the user's share: the row's ID, or a
 * LimitError when either has no room for it, or the user no longer exists. A call for
 * nobody (no user named) counts against the day's total only.
 */
export async function reserve(
  call: Reservation,
  options: ReserveOptions = {},
): Promise<string> {
  const limits = options.limits ?? budgetLimits();
  const ttlMs = options.ttlMs ?? RESERVATION_TTL_MS;
  const estimate = Number.isFinite(call.estimate) ? Math.max(0, call.estimate) : 0;
  return getDb().transaction(async (tx) => {
    await tx.execute(LOCK);
    // A statement after the lock: under READ COMMITTED it sees every reservation
    // committed by those that held the lock before.
    const tier = await tierOf(tx, call.userId, true);
    // Named, but gone: a guest who signed in (their notebooks moved, and the calls'
    // owner lookup finds the account) or was deleted, and what the calls were for is
    // gone too. Counted to nobody, they would skip every share (review: Gemini #3).
    if (call.userId !== null && !tier.known) {
      throw new LimitError("spend", MESSAGES.gone);
    }
    const userId = call.userId;
    const spent = await spentToday(userId, tx);
    // Nothing reserves past a budget of 0, not even a call estimated at nothing.
    const refused =
      limits.daily <= 0
        ? new LimitError("budget", MESSAGES.budget)
        : refusal(spent, estimate, tier, limits);
    if (refused) throw refused;
    const [row] = await tx
      .insert(usage)
      .values({
        userId,
        guest: tier.known && tier.guest,
        feature: call.feature.slice(0, 100),
        model: call.model.slice(0, 200),
        estimate,
        expiresAt: sql`now() + ${`${ttlMs} milliseconds`}::interval`,
      })
      .returning({ id: usage.id });
    return row!.id;
  });
}

export type Settlement = {
  // USD.
  cost: number;
  inputTokens?: number;
  outputTokens?: number;
  // Pages of a conversion.
  units?: number;
};

const MAX_INT = 2_147_483_647;

function count(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.min(MAX_INT, Math.max(0, Math.round(value)));
}

/** The reservation with what the call really cost; also after it expired. */
export async function settle(id: string, settlement: Settlement): Promise<void> {
  const cost = Number.isFinite(settlement.cost) ? Math.max(0, settlement.cost) : 0;
  await getDb()
    .update(usage)
    .set({
      status: "settled",
      cost,
      inputTokens: count(settlement.inputTokens),
      outputTokens: count(settlement.outputTokens),
      units: count(settlement.units),
      settledAt: sql`now()`,
    })
    .where(and(eq(usage.id, id), eq(usage.status, "reserved")));
}

/**
 * Throws the LimitError the next reservation would get if nothing is left (no estimate:
 * a check before work is queued, so the user hears it at once instead of from a failed
 * job). Not a reservation: the calls themselves still reserve.
 */
export async function checkBudget(
  userId: string | null,
  limits: BudgetLimits = budgetLimits(),
): Promise<void> {
  if (limits.daily <= 0) throw new LimitError("budget", MESSAGES.budget);
  const db = getDb();
  const tier = await tierOf(db, userId);
  const spent = await spentToday(tier.known ? userId : null, db);
  const refused = refusal(spent, 0, tier, limits);
  if (refused) throw refused;
}
