import "server-only";

import { and, asc, count, eq, gt, inArray, lt, sql } from "drizzle-orm";

import { getDb, schema, type Db } from "@/lib/db";
import { limitsEnv, quotasEnv } from "@/lib/env";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";

import { checkBudget, type BudgetLimits } from "./budget";
import { LimitError, MESSAGES } from "./errors";

// Quotas and rate limits per user (the spec's Auth and limits, task 6.2), guests' lower
// than signed-in users'; the values are settings (src/lib/env.ts, quotas). Counts of
// what exists (notebooks, a notebook's sources) are checked where those are made, under
// the locks that keep concurrent adds from passing them; counts over time (audio
// overviews a day, requests a minute) are rows in `quota_event`, which deleting what was
// made doesn't remove. A guest who signs in takes their rows along (moveGuestData).

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type Tier = "guest" | "user";

/** A guest (the anonymous plugin's user) or a signed-in user; one that's gone: guest. */
export async function userTier(
  userId: string,
  db: Pick<Tx, "select"> = getDb(),
): Promise<Tier> {
  const [row] = await db
    .select({ isAnonymous: schema.user.isAnonymous })
    .from(schema.user)
    .where(eq(schema.user.id, userId));
  return row && row.isAnonymous !== true ? "user" : "guest";
}

// The studio outputs counted per day (at creation; src/lib/studio-outputs/queries.ts).
export const DAILY_OUTPUTS = ["audio", "video", "infographic", "presentation"] as const;
export type DailyOutput = (typeof DAILY_OUTPUTS)[number];

export type Quotas = {
  maxNotebooks: number;
  maxSourcesPerNotebook: number;
  maxUploadBytes: number;
  // All the user's uploaded files together.
  maxStorageBytes: number;
  // Studio outputs queued or running at once.
  maxActiveOutputs: number;
  perDay: Record<DailyOutput, number>;
  // Minutes of audio transcribed (src/lib/ingest/extract/audio.ts).
  audioMinutesPerDay: number;
  copiesPerDay: number;
  // Web searches for new sources (src/lib/sources/discover.ts).
  discoverPerDay: number;
  requestsPerMinute: number;
};

export function quotasFor(tier: Tier): Quotas {
  const env = quotasEnv();
  const limits = limitsEnv();
  const MB = 1024 * 1024;
  return tier === "guest"
    ? {
        maxNotebooks: env.GUEST_MAX_NOTEBOOKS,
        maxSourcesPerNotebook: env.GUEST_MAX_SOURCES_PER_NOTEBOOK,
        maxUploadBytes: limits.MAX_UPLOAD_MB * MB,
        maxStorageBytes: env.GUEST_MAX_STORAGE_MB * MB,
        maxActiveOutputs: env.GUEST_MAX_ACTIVE_STUDIO_OUTPUTS,
        perDay: {
          audio: env.GUEST_AUDIO_PER_DAY,
          video: env.GUEST_VIDEO_PER_DAY,
          infographic: env.GUEST_INFOGRAPHIC_PER_DAY,
          presentation: env.GUEST_PRESENTATION_PER_DAY,
        },
        audioMinutesPerDay: env.GUEST_AUDIO_MINUTES_PER_DAY,
        copiesPerDay: env.GUEST_COPIES_PER_DAY,
        discoverPerDay: env.GUEST_DISCOVER_PER_DAY,
        requestsPerMinute: env.GUEST_REQUESTS_PER_MINUTE,
      }
    : {
        maxNotebooks: env.USER_MAX_NOTEBOOKS,
        maxSourcesPerNotebook: limits.MAX_SOURCES_PER_NOTEBOOK,
        maxUploadBytes: env.USER_MAX_UPLOAD_MB * MB,
        maxStorageBytes: env.USER_MAX_STORAGE_MB * MB,
        maxActiveOutputs: limits.MAX_ACTIVE_STUDIO_OUTPUTS,
        perDay: {
          audio: env.USER_AUDIO_PER_DAY,
          video: env.USER_VIDEO_PER_DAY,
          infographic: env.USER_INFOGRAPHIC_PER_DAY,
          presentation: env.USER_PRESENTATION_PER_DAY,
        },
        audioMinutesPerDay: env.USER_AUDIO_MINUTES_PER_DAY,
        copiesPerDay: env.USER_COPIES_PER_DAY,
        discoverPerDay: env.USER_DISCOVER_PER_DAY,
        requestsPerMinute: env.USER_REQUESTS_PER_MINUTE,
      };
}

/** "…" plus, for a guest, the way to more. */
export function withSignInHint(message: string, tier: Tier): string {
  return tier === "guest" ? `${message} ${MESSAGES.signIn}.` : message;
}

export type QuotaWindow = {
  // At most this many in the window.
  max: number;
  windowMs: number;
  // The refusal's message.
  message: string;
  kind?: "quota" | "rate";
};

// Rows older than this are of no window's use any more (the longest is a day).
const KEEP_MS = 2 * 24 * 60 * 60_000;

/**
 * Counts `units` (one by default) of `kind` for the user, if they still fit under `max`
 * in the window; throws a LimitError otherwise (never for the examples' owner). Returns
 * the count's rows (null for the examples' owner), for releaseQuota. In `tx` (the work it
 * counts, so a failed one isn't counted) or its own transaction. Under a per-user,
 * per-kind advisory lock: concurrent takes count one after the other. A unit is a row
 * (an audio file's minutes are one each).
 */
export async function takeQuota(
  userId: string,
  kind: string,
  window: QuotaWindow,
  tx?: Tx,
  units = 1,
): Promise<string[] | null> {
  // The example notebooks' owner is the operator's seed (src/lib/examples), not a user:
  // no rates and no daily counts, or seeding three notebooks would hit them halfway.
  if (userId === EXAMPLE_OWNER_ID) return null;
  if (!Number.isInteger(units) || units < 1) {
    throw new RangeError(`units must be a positive integer, got ${units}`);
  }
  if (!tx) {
    return getDb().transaction((own) => takeQuota(userId, kind, window, own, units));
  }
  const { quotaEvent } = schema;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`quota:${userId}:${kind}`}, 0))`,
  );
  const since = sql`now() - ${`${window.windowMs} milliseconds`}::interval`;
  const mine = and(eq(quotaEvent.userId, userId), eq(quotaEvent.kind, kind));
  const [row] = await tx
    .select({ count: count() })
    .from(quotaEvent)
    .where(and(mine, gt(quotaEvent.createdAt, since)));
  if ((row?.count ?? 0) + units > window.max) {
    // When the oldest one in the window leaves it.
    const [oldest] = await tx
      .select({
        wait: sql`extract(epoch FROM ${quotaEvent.createdAt} + ${`${window.windowMs} milliseconds`}::interval - now())`.mapWith(
          Number,
        ),
      })
      .from(quotaEvent)
      .where(and(mine, gt(quotaEvent.createdAt, since)))
      .orderBy(asc(quotaEvent.createdAt))
      .limit(1);
    throw new LimitError(window.kind ?? "quota", window.message, {
      retryAfterSeconds: oldest?.wait,
    });
  }
  await tx
    .delete(quotaEvent)
    .where(
      and(
        mine,
        lt(quotaEvent.createdAt, sql`now() - ${`${KEEP_MS} milliseconds`}::interval`),
      ),
    );
  const inserted = await tx
    .insert(quotaEvent)
    .values(Array.from({ length: units }, () => ({ userId, kind })))
    .returning({ id: quotaEvent.id });
  return inserted.map((event) => event.id);
}

/** Takes back a count that was taken for work that never happened (takeQuota's rows). */
export async function releaseQuota(ids: readonly string[] | null): Promise<void> {
  if (ids === null || ids.length === 0) return;
  await getDb()
    .delete(schema.quotaEvent)
    .where(inArray(schema.quotaEvent.id, [...ids]));
}

export const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

// The AI routes, each with its own per-minute count: new notes too, which are indexed
// (embeddings, a job each), and web searches for new sources.
export type AiRoute = "chat" | "studio" | "sources" | "notes" | "discover";

export type AdmitOptions = {
  tier?: Tier;
  // Tests set their own; the settings otherwise.
  requestsPerMinute?: number;
  budget?: BudgetLimits;
};

/**
 * Before an AI request is taken on (a question, a studio output, a source to ingest): the
 * user's per-minute rate on that route, then whether today's budget and the user's share
 * have anything left. Throws a LimitError for the UI. The model calls still reserve their
 * own costs; this only refuses early, while the user is there to read why.
 */
export async function admitAiRequest(
  userId: string,
  route: AiRoute,
  options: AdmitOptions = {},
): Promise<void> {
  await takeRate(userId, route, options);
  await checkBudget(userId, options.budget);
}

/** The user's per-minute rate on the route only (a LimitError over it). */
export async function takeRate(
  userId: string,
  route: AiRoute,
  options: Omit<AdmitOptions, "budget"> = {},
): Promise<void> {
  const tier = options.tier ?? (await userTier(userId));
  const max = options.requestsPerMinute ?? quotasFor(tier).requestsPerMinute;
  await takeQuota(userId, `rate:${route}`, {
    max,
    windowMs: MINUTE_MS,
    message: MESSAGES.rate,
    kind: "rate",
  });
}

const AUDIO_MINUTES = "audio-minutes";

/** A recording's minutes as they're counted: whole, rounded up, a second's slack. */
export function audioMinutes(seconds: number): number {
  return Math.max(1, Math.ceil((seconds - 1) / 60));
}

/**
 * What's left of the user's daily minutes of transcription, and the day's limit (for a
 * YouTube video, whose length is known only once it's read: src/lib/ingest/extract/
 * youtube-gemini.ts). A read without a lock: takeAudioMinutes still decides.
 */
export async function audioMinutesLeft(
  userId: string,
  options: { max?: number } = {},
): Promise<{ left: number; max: number; tier: Tier }> {
  const tier = await userTier(userId);
  const max = options.max ?? quotasFor(tier).audioMinutesPerDay;
  if (userId === EXAMPLE_OWNER_ID) return { left: max, max, tier };
  const { quotaEvent } = schema;
  const [row] = await getDb()
    .select({ count: count() })
    .from(quotaEvent)
    .where(
      and(
        eq(quotaEvent.userId, userId),
        eq(quotaEvent.kind, AUDIO_MINUTES),
        gt(quotaEvent.createdAt, sql`now() - ${`${DAY_MS} milliseconds`}::interval`),
      ),
    );
  return { left: Math.max(0, max - (row?.count ?? 0)), max, tier };
}

/**
 * Counts an audio file's minutes (whole, rounded up, a second's slack for the encoder's
 * padding) against the user's daily minutes of transcription, before its pieces go to
 * the model; a LimitError when they don't fit, or when the user is gone (a guest who
 * signed in meanwhile: their rows moved, the user locked as the budget locks it, so a
 * count can't land on a user being deleted). Returns the rows, for releaseQuota when the
 * transcription fails.
 */
export async function takeAudioMinutes(
  userId: string,
  seconds: number,
  options: { max?: number } = {},
): Promise<string[] | null> {
  const minutes = audioMinutes(seconds);
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ isAnonymous: schema.user.isAnonymous })
      .from(schema.user)
      .where(eq(schema.user.id, userId))
      .for("key share");
    if (!row && userId !== EXAMPLE_OWNER_ID) {
      throw new LimitError("quota", MESSAGES.gone);
    }
    const tier: Tier = row && row.isAnonymous !== true ? "user" : "guest";
    const max = options.max ?? quotasFor(tier).audioMinutesPerDay;
    return takeQuota(
      userId,
      AUDIO_MINUTES,
      {
        max,
        windowMs: DAY_MS,
        message: withSignInHint(
          `This recording is ${minutes} ${minutes === 1 ? "minute" : "minutes"} long, more than what's left of the ${max} minutes of audio you can add a day.`,
          tier,
        ),
      },
      tx,
      minutes,
    );
  });
}
