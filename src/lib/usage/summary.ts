import "server-only";

import { eq, sql, type SQL } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { budgetLimits, counted, today, type BudgetLimits } from "./budget";
import { DAY_MS, quotasFor, type Tier } from "./limits";

// What the user menu shows of the limits (its usage indicator): each per-user quota with
// what's used of it, and how much of today's AI budget the user has spent. Read in one
// query from the rows the limits themselves count (quota_event, usage, notebook), so it
// says what the next request would be told.

export type UsageKey =
  | "audio"
  | "video"
  | "infographic"
  | "presentation"
  | "discover"
  | "audio-minutes"
  | "notebooks";

export type UsageItem = {
  key: UsageKey;
  label: string;
  used: number;
  max: number;
  // Counted over the last 24 hours (quota_event); otherwise what exists now (notebooks).
  daily: boolean;
};

export type UsageSummary = {
  guest: boolean;
  items: UsageItem[];
  // 0 to 1: the tightest of the user's share, all guests' pool (a guest) and the demo's
  // budget, the one that refuses the next model call first. A fraction, not dollars.
  budgetUsed: number;
};

// The kinds takeQuota counts them under (src/lib/studio-outputs/queries.ts,
// src/lib/sources/discover.ts, takeAudioMinutes), in the menu's order.
const DAILY: { key: Exclude<UsageKey, "notebooks">; label: string }[] = [
  { key: "audio", label: "Audio overviews" },
  { key: "video", label: "Video overviews" },
  { key: "infographic", label: "Infographics" },
  { key: "presentation", label: "Presentations" },
  { key: "discover", label: "Web searches" },
  { key: "audio-minutes", label: "Audio minutes" },
];

function ratio(spent: number, limit: number): number {
  return limit <= 0 ? 1 : spent / limit;
}

/**
 * The share of what the user may spend today that is spent (0 to 1), in whole percent:
 * it follows everyone's spending (the demo's budget, the guests' pool), and finer steps
 * would show each other user's calls as they happen (review #4).
 */
export function budgetUsed(
  spent: { total: number; user: number; guests: number },
  guest: boolean,
  limits: BudgetLimits,
): number {
  const ratios = [
    ratio(spent.user, guest ? limits.guestDaily : limits.userDaily),
    ratio(spent.total, limits.daily),
  ];
  if (guest) ratios.push(ratio(spent.guests, limits.guestsDaily));
  return Math.round(Math.min(1, Math.max(0, ...ratios)) * 100) / 100;
}

/** The user's usage today; null for a user that no longer exists. */
export async function usageSummary(
  userId: string,
  options: { limits?: BudgetLimits } = {},
): Promise<UsageSummary | null> {
  const limits = options.limits ?? budgetLimits();
  const { quotaEvent, usage, notebook, user } = schema;
  // takeQuota's window: the last 24 hours, not the calendar day.
  const since = sql`now() - ${`${DAY_MS} milliseconds`}::interval`;
  const events = (kind: string) =>
    sql`(SELECT count(*) FROM ${quotaEvent} WHERE ${quotaEvent.userId} = ${userId} AND ${quotaEvent.kind} = ${kind} AND ${quotaEvent.createdAt} > ${since})`.mapWith(
      Number,
    );
  // spentToday's sums (./budget.ts), as subqueries of the same statement.
  const spent = (filter: SQL) =>
    sql`(SELECT coalesce(sum(${counted}), 0) FROM ${usage} WHERE ${today} AND ${filter})`.mapWith(
      Number,
    );
  const [row] = await getDb()
    .select({
      isAnonymous: user.isAnonymous,
      audio: events("audio"),
      video: events("video"),
      infographic: events("infographic"),
      presentation: events("presentation"),
      discover: events("discover"),
      audioMinutes: events("audio-minutes"),
      notebooks:
        sql`(SELECT count(*) FROM ${notebook} WHERE ${notebook.ownerId} = ${userId})`.mapWith(
          Number,
        ),
      total: spent(sql`true`),
      user: spent(eq(usage.userId, userId)),
      guests: spent(eq(usage.guest, true)),
    })
    .from(user)
    .where(eq(user.id, userId));
  if (!row) return null;

  const guest = row.isAnonymous === true;
  const tier: Tier = guest ? "guest" : "user";
  const quotas = quotasFor(tier);
  const used: Record<Exclude<UsageKey, "notebooks">, number> = {
    audio: row.audio,
    video: row.video,
    infographic: row.infographic,
    presentation: row.presentation,
    discover: row.discover,
    "audio-minutes": row.audioMinutes,
  };
  const max: Record<Exclude<UsageKey, "notebooks">, number> = {
    ...quotas.perDay,
    discover: quotas.discoverPerDay,
    "audio-minutes": quotas.audioMinutesPerDay,
  };
  const items: UsageItem[] = [
    ...DAILY.map(({ key, label }) => ({
      key,
      label,
      used: used[key],
      max: max[key],
      daily: true,
    })),
    {
      key: "notebooks",
      label: "Notebooks",
      used: row.notebooks,
      max: quotas.maxNotebooks,
      daily: false,
    },
  ];
  return { guest, items, budgetUsed: budgetUsed(row, guest, limits) };
}
