import { describe, expect, test } from "bun:test";

import { and, eq, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

import { ensureExampleOwner } from "@/lib/examples/seed";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";

import { LimitError, MESSAGES } from "./errors";
import {
  admitAiRequest,
  audioMinutesLeft,
  DAY_MS,
  quotasFor,
  releaseQuota,
  takeAudioMinutes,
  takeQuota,
  userTier,
} from "./limits";

// Quotas over time and the per-minute rate (task 6.2), against real Postgres.

const ROOMY = { daily: 1e6, guestDaily: 1e6, userDaily: 1e6, guestsDaily: 1e6 };

async function events(userId: string, kind: string): Promise<number> {
  const rows = await getDb()
    .select()
    .from(schema.quotaEvent)
    .where(and(eq(schema.quotaEvent.userId, userId), eq(schema.quotaEvent.kind, kind)));
  return rows.length;
}

describe("tiers", () => {
  test("a guest and a signed-in user; one that's gone counts as a guest", async () => {
    expect(await userTier((await createTestUser({ isAnonymous: true })).id)).toBe(
      "guest",
    );
    expect(await userTier((await createTestUser()).id)).toBe("user");
    expect(await userTier(crypto.randomUUID())).toBe("guest");
  });

  test("guests get the spec's example values, signed-in users more of each", () => {
    const guest = quotasFor("guest");
    const user = quotasFor("user");
    expect(guest).toMatchObject({
      maxNotebooks: 3,
      maxSourcesPerNotebook: 10,
      maxUploadBytes: 20 * 1024 * 1024,
      perDay: { audio: 3, video: 2, infographic: 3 },
      discoverPerDay: 5,
    });
    expect(user.discoverPerDay).toBe(30);
    // Not the rates: the test run sets both high (test/preload.ts); env.test.ts checks
    // their defaults.
    for (const key of [
      "maxNotebooks",
      "maxSourcesPerNotebook",
      "maxUploadBytes",
    ] as const) {
      expect(user[key]).toBeGreaterThan(guest[key]);
    }
    for (const type of ["audio", "video", "infographic"] as const) {
      expect(user.perDay[type]).toBeGreaterThan(guest.perDay[type]);
    }
  });
});

describe("takeQuota", () => {
  const window = { max: 3, windowMs: DAY_MS, message: "Three a day." };

  test("counts up to the maximum, then refuses with the message and a wait", async () => {
    const user = await createTestUser();
    for (let i = 0; i < 3; i++) await takeQuota(user.id, "audio", window);
    const error = await takeQuota(user.id, "audio", window).catch((e) => e);
    expect(error).toBeInstanceOf(LimitError);
    expect(error).toMatchObject({ kind: "quota", message: "Three a day." });
    expect(error.retryAfterSeconds).toBeGreaterThan(DAY_MS / 1000 - 60);
    expect(await events(user.id, "audio")).toBe(3);
    // Another kind, another user: their own counts.
    await takeQuota(user.id, "other", window);
    await takeQuota((await createTestUser()).id, "audio", window);
  });

  test("concurrent takes can't pass the maximum", async () => {
    const user = await createTestUser();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => takeQuota(user.id, "audio", window)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    expect(await events(user.id, "audio")).toBe(3);
  });

  test("what left the window no longer counts", async () => {
    const user = await createTestUser();
    await getDb()
      .insert(schema.quotaEvent)
      .values(
        Array.from({ length: 3 }, () => ({
          userId: user.id,
          kind: "audio",
          createdAt: sql`now() - interval '25 hours'`,
        })),
      );
    await takeQuota(user.id, "audio", window);
  });

  test("in a transaction that fails, nothing is counted", async () => {
    const user = await createTestUser();
    await expect(
      getDb().transaction(async (tx) => {
        await takeQuota(user.id, "audio", window, tx);
        throw new Error("the output couldn't be made");
      }),
    ).rejects.toThrow("the output couldn't be made");
    expect(await events(user.id, "audio")).toBe(0);
  });
});

describe("units", () => {
  const window = { max: 10, windowMs: DAY_MS, message: "Ten a day." };

  test("several at once count as many, and only when all of them fit", async () => {
    const user = await createTestUser();
    await takeQuota(user.id, "minutes", window, undefined, 7);
    expect(await events(user.id, "minutes")).toBe(7);
    const error = await takeQuota(user.id, "minutes", window, undefined, 4).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(LimitError);
    expect(await events(user.id, "minutes")).toBe(7);
    await takeQuota(user.id, "minutes", window, undefined, 3);
    expect(await events(user.id, "minutes")).toBe(10);
  });

  test("a count that isn't a positive integer is a bug", async () => {
    const user = await createTestUser();
    for (const units of [0, -1, 1.5]) {
      await expect(
        takeQuota(user.id, "minutes", window, undefined, units),
      ).rejects.toThrow(RangeError);
    }
  });

  test("audio minutes: rounded up past a second's slack, guests told how to get more", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    expect(quotasFor("guest").audioMinutesPerDay).toBe(30);
    expect(quotasFor("user").audioMinutesPerDay).toBeGreaterThan(30);
    // An exact 25 minutes with the encoder's padding counts 25, a second more 26.
    const taken = await takeAudioMinutes(guest.id, 25 * 60 + 0.07);
    expect(taken).toHaveLength(25);
    await takeAudioMinutes(guest.id, 60 + 2);
    expect(await events(guest.id, "audio-minutes")).toBe(27);
    const error = await takeAudioMinutes(guest.id, 4 * 60 - 30).catch((e) => e);
    expect(error).toBeInstanceOf(LimitError);
    expect(error.message).toBe(
      `This recording is 4 minutes long, more than what's left of the 30 minutes of audio you can add a day. ${MESSAGES.signIn}.`,
    );
    await takeAudioMinutes(guest.id, 10);
    expect(await events(guest.id, "audio-minutes")).toBe(28);
    // Given back when the transcription fails.
    await releaseQuota(taken);
    expect(await events(guest.id, "audio-minutes")).toBe(3);
  });

  test("audio minutes left: the day's limit less what's counted; a YouTube video's count can't be refused", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    expect(await audioMinutesLeft(guest.id)).toEqual({
      left: 30,
      max: 30,
      tier: "guest",
    });
    await takeAudioMinutes(guest.id, 25 * 60);
    expect(await audioMinutesLeft(guest.id)).toEqual({ left: 5, max: 30, tier: "guest" });
    // Counted after Gemini read it (src/lib/ingest/extract/youtube-gemini.ts): whatever
    // is left, as a video added at the same time may have taken some.
    await takeAudioMinutes(guest.id, 10 * 60, { max: Number.POSITIVE_INFINITY });
    expect(await audioMinutesLeft(guest.id)).toMatchObject({ left: 0 });
    const user = await createTestUser();
    expect((await audioMinutesLeft(user.id)).tier).toBe("user");
  });

  test("audio minutes for a user that's gone: refused, nothing written (review)", async () => {
    const gone = crypto.randomUUID();
    const error = await takeAudioMinutes(gone, 60).catch((e) => e);
    expect(error).toBeInstanceOf(LimitError);
    expect(error.message).toBe(MESSAGES.gone);
    expect(await events(gone, "audio-minutes")).toBe(0);
  });
});

describe("admitAiRequest", () => {
  test("a rate per route and minute", async () => {
    const user = await createTestUser();
    const options = { requestsPerMinute: 2, budget: ROOMY };
    await admitAiRequest(user.id, "chat", options);
    await admitAiRequest(user.id, "chat", options);
    const error = await admitAiRequest(user.id, "chat", options).catch((e) => e);
    expect(error).toMatchObject({ kind: "rate", message: MESSAGES.rate });
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(60);
    // The studio's own count.
    await admitAiRequest(user.id, "studio", options);
  });

  test("refused once the budget has nothing left", async () => {
    const user = await createTestUser();
    const error = await admitAiRequest(user.id, "chat", {
      budget: { ...ROOMY, daily: 0 },
    }).catch((e) => e);
    expect(error).toMatchObject({ kind: "budget", message: MESSAGES.budget });
  });
});

describe("the example notebooks' owner", () => {
  test("has no rates or daily counts: the seed runs as the operator", async () => {
    await ensureExampleOwner();
    const window = { max: 0, windowMs: DAY_MS, message: "No more" };
    await takeQuota(EXAMPLE_OWNER_ID, "audio", window);
    await admitAiRequest(EXAMPLE_OWNER_ID, "sources", { requestsPerMinute: 0 });
    const counted = await getDb()
      .select()
      .from(schema.quotaEvent)
      .where(eq(schema.quotaEvent.userId, EXAMPLE_OWNER_ID));
    expect(counted).toEqual([]);
  });
});
