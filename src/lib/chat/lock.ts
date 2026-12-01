import "server-only";

import { and, eq, lt, sql } from "drizzle-orm";

import { getDb, schema, type Db } from "@/lib/db";

// One answer at a time per notebook: a second question while one is being written would
// interleave two answers in one conversation and double the model calls. The lock is a
// row in chat_lock (schema.ts says why not an advisory lock).

// Longer than an answer may take (ANSWER_TIMEOUT_MS) plus storing it: a lock only
// expires when its process died without releasing it.
export const CHAT_LOCK_TTL_MS = 2 * 60_000;

/**
 * Takes the notebook's chat lock: its token, or null while another answer holds it. An
 * expired lock is taken over in the same statement, so two requests can't both win.
 */
export async function acquireChatLock(
  notebookId: string,
  options: { ttlMs?: number; db?: Db } = {},
): Promise<string | null> {
  const db = options.db ?? getDb();
  const token = crypto.randomUUID();
  const ttl = `${options.ttlMs ?? CHAT_LOCK_TTL_MS} milliseconds`;
  const expiresAt = sql`now() + ${ttl}::interval`;
  const { chatLock } = schema;
  const rows = await db
    .insert(chatLock)
    .values({ notebookId, token, expiresAt })
    .onConflictDoUpdate({
      target: chatLock.notebookId,
      set: { token, expiresAt },
      setWhere: lt(chatLock.expiresAt, sql`now()`),
    })
    .returning({ token: chatLock.token });
  return rows[0]?.token === token ? token : null;
}

/** Releases the lock if it is still this token's (an expired one may have a new holder). */
export async function releaseChatLock(
  notebookId: string,
  token: string,
  db: Db = getDb(),
): Promise<void> {
  const { chatLock } = schema;
  await db
    .delete(chatLock)
    .where(and(eq(chatLock.notebookId, notebookId), eq(chatLock.token, token)));
}
