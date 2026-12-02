import "server-only";

import { eq, sql } from "drizzle-orm";

import { getDb, schema, type Db } from "@/lib/db";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// A guest who signs in keeps what they made: called from the anonymous plugin's
// onLinkAccount (src/lib/auth/server.ts), before the plugin deletes the guest, whose rows
// would otherwise go with it (ON DELETE CASCADE). Into a new account or an existing one.
//
// What moves, as later milestones add it:
// - notebooks (here); sources and chunks (M1), notes, chat messages, audio overviews and
//   studio outputs hang off a notebook (a foreign key) and follow it;
// - jobs: their payloads name sources and notebooks, never a user, and those keep their
//   IDs; the owner they were queued for (the queue's turns, whom a job's calls count to
//   once what it works on is gone) moves here;
// - usage rows (the day's spending) and quota events (audio overviews a day, requests a
//   minute): moved here, so a guest can't reset their share of the budget or their quotas
//   by signing in. Usage would survive the guest's deletion anyway (SET NULL, for the
//   global total), but no longer count to anyone's share.
//
// One transaction: a guest ends up with all of it moved or none. Pass `tx` to make it part
// of a larger one.
export async function moveGuestData(
  fromUserId: string,
  toUserId: string,
  tx?: Tx,
): Promise<void> {
  if (!tx) return getDb().transaction((own) => moveGuestData(fromUserId, toUserId, own));

  await tx
    .update(schema.notebook)
    // updatedAt as it was (the column would otherwise take $onUpdate's now()): moving
    // isn't a change, and the home grid keeps its order.
    .set({ ownerId: toUserId, updatedAt: sql`${schema.notebook.updatedAt}` })
    .where(eq(schema.notebook.ownerId, fromUserId));
  await tx
    .update(schema.usage)
    .set({ userId: toUserId })
    .where(eq(schema.usage.userId, fromUserId));
  await tx
    .update(schema.job)
    // updatedAt as it was: the pruning of old jobs goes by it.
    .set({ ownerId: toUserId, updatedAt: sql`${schema.job.updatedAt}` })
    .where(eq(schema.job.ownerId, fromUserId));
  await tx
    .update(schema.quotaEvent)
    .set({ userId: toUserId })
    .where(eq(schema.quotaEvent.userId, fromUserId));
}
