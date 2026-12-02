import { beforeEach, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

import type { BudgetLimits } from "./budget";
import { quotasFor } from "./limits";
import { budgetUsed, usageSummary } from "./summary";

// The user menu's usage indicator, against real Postgres: the counts the limits take.

// Other files leave usage rows behind: the budget's sums start from none.
beforeEach(async () => {
  await getDb().delete(schema.usage);
});

const LIMITS: BudgetLimits = { daily: 10, guestDaily: 1, userDaily: 2, guestsDaily: 4 };

async function events(userId: string, kind: string, count: number, hoursAgo = 0) {
  await getDb()
    .insert(schema.quotaEvent)
    .values(
      Array.from({ length: count }, () => ({
        userId,
        kind,
        createdAt: sql`now() - ${`${hoursAgo} hours`}::interval`,
      })),
    );
}

async function spend(userId: string | null, cost: number, guest = false) {
  await getDb()
    .insert(schema.usage)
    .values({
      userId,
      guest,
      feature: "test",
      model: "test",
      status: "settled",
      estimate: cost,
      cost,
      expiresAt: sql`now()`,
    });
}

describe("usageSummary", () => {
  test("a guest: the day's counts per kind, the notebooks, their tier's maxima", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const other = await createTestUser({ isAnonymous: true });
    await events(guest.id, "audio", 2);
    await events(guest.id, "discover", 1);
    await events(guest.id, "audio-minutes", 7);
    // Outside the 24-hour window, another kind, another user: none of them count.
    await events(guest.id, "audio", 3, 25);
    await events(guest.id, "rate:chat", 4);
    await events(other.id, "video", 1);
    await getDb()
      .insert(schema.notebook)
      .values([{ ownerId: guest.id }, { ownerId: guest.id }]);

    const summary = await usageSummary(guest.id, { limits: LIMITS });
    const quotas = quotasFor("guest");
    expect(summary?.guest).toBe(true);
    expect(summary?.items).toEqual([
      {
        key: "audio",
        label: "Audio overviews",
        used: 2,
        max: quotas.perDay.audio,
        daily: true,
      },
      {
        key: "video",
        label: "Video overviews",
        used: 0,
        max: quotas.perDay.video,
        daily: true,
      },
      {
        key: "infographic",
        label: "Infographics",
        used: 0,
        max: quotas.perDay.infographic,
        daily: true,
      },
      {
        key: "presentation",
        label: "Presentations",
        used: 0,
        max: quotas.perDay.presentation,
        daily: true,
      },
      {
        key: "discover",
        label: "Web searches",
        used: 1,
        max: quotas.discoverPerDay,
        daily: true,
      },
      {
        key: "audio-minutes",
        label: "Audio minutes",
        used: 7,
        max: quotas.audioMinutesPerDay,
        daily: true,
      },
      {
        key: "notebooks",
        label: "Notebooks",
        used: 2,
        max: quotas.maxNotebooks,
        daily: false,
      },
    ]);
  });

  test("a signed-in user gets their tier's maxima", async () => {
    const user = await createTestUser();
    const summary = await usageSummary(user.id, { limits: LIMITS });
    expect(summary?.guest).toBe(false);
    const quotas = quotasFor("user");
    expect(summary?.items.find((item) => item.key === "notebooks")?.max).toBe(
      quotas.maxNotebooks,
    );
    expect(summary?.items.find((item) => item.key === "audio")?.max).toBe(
      quotas.perDay.audio,
    );
  });

  test("the budget: the user's spending against their share", async () => {
    const user = await createTestUser();
    await spend(user.id, 0.5);
    await spend(null, 1);
    expect((await usageSummary(user.id, { limits: LIMITS }))?.budgetUsed).toBeCloseTo(
      0.25,
      10,
    );
  });

  test("the budget: all guests' pool when it's tighter than the guest's own share", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const other = await createTestUser({ isAnonymous: true });
    await spend(guest.id, 0.1, true);
    await spend(other.id, 3, true);
    // 3.1 of 4: whole percent.
    expect((await usageSummary(guest.id, { limits: LIMITS }))?.budgetUsed).toBe(0.78);
  });

  test("a user that's gone: null", async () => {
    expect(await usageSummary(crypto.randomUUID(), { limits: LIMITS })).toBeNull();
  });
});

describe("budgetUsed", () => {
  const spent = { total: 0, user: 0, guests: 0 };

  test("the tightest limit wins, capped at 1", () => {
    expect(budgetUsed({ ...spent, user: 1 }, false, LIMITS)).toBe(0.5);
    expect(budgetUsed({ ...spent, total: 9, user: 1 }, false, LIMITS)).toBe(0.9);
    expect(budgetUsed({ ...spent, total: 30 }, false, LIMITS)).toBe(1);
  });

  test("the guests' pool counts for guests only", () => {
    const busy = { ...spent, guests: 3 };
    expect(budgetUsed(busy, true, LIMITS)).toBe(0.75);
    expect(budgetUsed(busy, false, LIMITS)).toBe(0);
  });

  test("in whole percent: finer steps would show others' calls as they happen", () => {
    expect(budgetUsed({ ...spent, total: 0.0123 }, false, LIMITS)).toBe(0);
    expect(budgetUsed({ ...spent, total: 1.234 }, false, LIMITS)).toBe(0.12);
  });

  test("a limit of 0 is used up", () => {
    expect(budgetUsed(spent, false, { ...LIMITS, daily: 0 })).toBe(1);
  });
});
