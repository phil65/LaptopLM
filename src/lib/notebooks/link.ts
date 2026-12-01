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
// - jobs need nothing: their payloads name sources and notebooks, never a user, and those
//   keep their IDs;
// - usage rows (M6, usage and budget): moved here, so a guest can't reset their quotas
//   by signing in.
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
}
