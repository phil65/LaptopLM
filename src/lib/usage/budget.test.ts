import { beforeEach, describe, expect, test } from "bun:test";

import { setTimeout as sleep } from "node:timers/promises";

import { eq, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

import { ensureExampleOwner } from "@/lib/examples/seed";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";

import { checkBudget, reserve, settle, spentToday, type BudgetLimits } from "./budget";
import { LimitError, MESSAGES } from "./errors";

// The daily budget against real Postgres (task 6.1). The other test files leave usage
// rows behind (under the test run's huge budget): each test starts from none.
beforeEach(async () => {
  await getDb().delete(schema.usage);
});

const LIMITS: BudgetLimits = {
  daily: 1,
  guestDaily: 0.3,
  userDaily: 0.6,
  guestsDaily: 1,
};

function call(estimate: number, userId: string | null = null) {
  return { userId, feature: "test", model: "gemini-3.8-flash", estimate };
}

async function row(id: string) {
  const [found] = await getDb()
    .select()
    .from(schema.usage)
    .where(eq(schema.usage.id, id));
  return found!;
}

describe("reservations", () => {
  test("concurrent reservations can't overshoot the budget together", async () => {
    // 25 at once, each a tenth of the budget: exactly 10 fit, whatever the interleaving.
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => reserve(call(0.1), { limits: LIMITS })),
    );
    const reserved = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    expect(reserved).toHaveLength(10);
    for (const result of refused) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(LimitError);
      expect((result as PromiseRejectedResult).reason.message).toBe(MESSAGES.budget);
    }
    expect((await spentToday(null)).total).toBeCloseTo(1, 10);
  });

  test("concurrent reservations of one user can't overshoot their share", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => reserve(call(0.05, guest.id), { limits: LIMITS })),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(6);
    const refusal = results.find((result) => result.status === "rejected");
    expect((refusal as PromiseRejectedResult).reason.kind).toBe("spend");
    expect((await spentToday(guest.id)).user).toBeCloseTo(0.3, 10);
  });

  test("a signed-in user's share is larger than a guest's", async () => {
    const user = await createTestUser();
    await reserve(call(0.5, user.id), { limits: LIMITS });
    await expect(reserve(call(0.2, user.id), { limits: LIMITS })).rejects.toThrow(
      MESSAGES.userSpend,
    );
    // Others still have room in the budget.
    await reserve(call(0.2), { limits: LIMITS });
  });

  test("a budget of 0 refuses everything, also a call estimated at nothing", async () => {
    await expect(
      reserve(call(0), { limits: { ...LIMITS, daily: 0 } }),
    ).rejects.toBeInstanceOf(LimitError);
  });

  // Counted to nobody, such calls skipped every share (review of the M7 fixes, #3).
  test("a user that no longer exists is refused; a call for nobody isn't", async () => {
    await expect(
      reserve(call(0.1, crypto.randomUUID()), { limits: LIMITS }),
    ).rejects.toMatchObject({ kind: "spend", message: MESSAGES.gone });
    const id = await reserve(call(0.1), { limits: LIMITS });
    expect((await row(id)).userId).toBeNull();
  });
});

// Security review LIMITS-2 / AUTH-3: guests cost a click each to make, so all of them
// together have a cap below the day's budget, and signed-in users keep the rest.
describe("all guests together", () => {
  const POOL: BudgetLimits = {
    daily: 1,
    guestDaily: 0.3,
    userDaily: 0.6,
    guestsDaily: 0.5,
  };

  test("guests can't spend past their cap together; signed-in users still can", async () => {
    const guests = await Promise.all(
      Array.from({ length: 4 }, () => createTestUser({ isAnonymous: true })),
    );
    // Each guest within their own share (0.3), 0.2 each at once: two fit the pool (0.5).
    const results = await Promise.allSettled(
      guests.map((guest) => reserve(call(0.2, guest.id), { limits: POOL })),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    const refusal = results.find((result) => result.status === "rejected");
    expect((refusal as PromiseRejectedResult).reason).toMatchObject({
      kind: "budget",
      message: MESSAGES.guestsBudget,
    });
    expect((await spentToday(null)).guests).toBeCloseTo(0.4, 10);
    // Two refused guests, who have spent nothing: one more call of 0.1 fits, then none.
    const [first, second] = guests.filter((_, i) => results[i]!.status === "rejected");
    await expect(checkBudget(first!.id, POOL)).resolves.toBeUndefined();
    await reserve(call(0.1, first!.id), { limits: POOL });
    await expect(checkBudget(second!.id, POOL)).rejects.toThrow(MESSAGES.guestsBudget);
    // The rest of the day's budget is the signed-in users'.
    const user = await createTestUser();
    const id = await reserve(call(0.5, user.id), { limits: POOL });
    expect((await row(id)).guest).toBe(false);
  });

  test("a guest's rows stay guests' when the guest signs in", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    const id = await reserve(call(0.25, guest.id), { limits: POOL });
    expect((await row(id)).guest).toBe(true);
    await getDb()
      .update(schema.user)
      .set({ isAnonymous: false })
      .where(eq(schema.user.id, guest.id));
    expect((await spentToday(guest.id)).guests).toBeCloseTo(0.25, 10);
  });
});

describe("settling", () => {
  test("the real cost replaces the estimate in the day's total", async () => {
    const id = await reserve(call(0.8), { limits: LIMITS });
    await expect(reserve(call(0.3), { limits: LIMITS })).rejects.toThrow(MESSAGES.budget);
    await settle(id, { cost: 0.01, inputTokens: 1000, outputTokens: 20 });
    expect(await row(id)).toMatchObject({
      status: "settled",
      cost: 0.01,
      estimate: 0.8,
      inputTokens: 1000,
      outputTokens: 20,
    });
    expect((await spentToday(null)).total).toBeCloseTo(0.01, 10);
    await reserve(call(0.3), { limits: LIMITS });
  });

  test("settling twice keeps the first", async () => {
    const id = await reserve(call(0.1), { limits: LIMITS });
    await settle(id, { cost: 0.02 });
    await settle(id, { cost: 0.5 });
    expect((await row(id)).cost).toBe(0.02);
  });
});

describe("expiry", () => {
  test("a reservation that never settles stops counting once it expires", async () => {
    const id = await reserve(call(0.9), { limits: LIMITS, ttlMs: 1 });
    await sleep(20);
    expect((await spentToday(null)).total).toBe(0);
    await reserve(call(0.9), { limits: LIMITS });
    // Settled late after all: it counts again, with its real cost.
    await settle(id, { cost: 0.05 });
    expect((await spentToday(null)).total).toBeCloseTo(0.95, 10);
  });

  test("yesterday's spending doesn't count today", async () => {
    await getDb()
      .insert(schema.usage)
      .values({
        feature: "test",
        model: "gemini-3.8-flash",
        status: "settled",
        estimate: 5,
        cost: 5,
        createdAt: sql`date_trunc('day', now(), 'UTC') - interval '1 second'`,
        expiresAt: sql`now()`,
      });
    expect((await spentToday(null)).total).toBe(0);
    await reserve(call(0.5), { limits: LIMITS });
  });
});

describe("checkBudget", () => {
  test("passes while something is left, refuses once nothing is", async () => {
    const guest = await createTestUser({ isAnonymous: true });
    await checkBudget(guest.id, LIMITS);
    const id = await reserve(call(0.3, guest.id), { limits: LIMITS });
    await expect(checkBudget(guest.id, LIMITS)).rejects.toThrow(MESSAGES.guestSpend);
    // Someone else is still fine until the day's budget is gone.
    const other = await createTestUser();
    await checkBudget(other.id, LIMITS);
    await settle(id, { cost: 1 });
    await expect(checkBudget(other.id, LIMITS)).rejects.toThrow(MESSAGES.budget);
  });
});

describe("the example notebooks' owner", () => {
  test("has no share of its own; the day's budget still holds", async () => {
    await ensureExampleOwner();
    // Past a signed-in user's share (0.6), recorded under the owner.
    const id = await reserve(call(0.9, EXAMPLE_OWNER_ID), { limits: LIMITS });
    expect((await row(id)).userId).toBe(EXAMPLE_OWNER_ID);
    await checkBudget(EXAMPLE_OWNER_ID, LIMITS);
    await expect(
      reserve(call(0.2, EXAMPLE_OWNER_ID), { limits: LIMITS }),
    ).rejects.toThrow(MESSAGES.budget);
  });
});
