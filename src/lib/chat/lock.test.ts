import { describe, expect, test } from "bun:test";

import { eq, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";

import { createTestUser } from "../../../test/users";

import { acquireChatLock, releaseChatLock } from "./lock";

async function notebook(): Promise<string> {
  const user = await createTestUser();
  return (await createNotebook(user.id)).id;
}

describe("the chat lock", () => {
  test("one holder at a time; released, it can be taken again", async () => {
    const id = await notebook();
    const token = await acquireChatLock(id);
    expect(token).not.toBeNull();
    expect(await acquireChatLock(id)).toBeNull();
    await releaseChatLock(id, token!);
    expect(await acquireChatLock(id)).not.toBeNull();
  });

  test("of ten requests at once, exactly one wins", async () => {
    const id = await notebook();
    const tokens = await Promise.all(
      Array.from({ length: 10 }, () => acquireChatLock(id)),
    );
    expect(tokens.filter((token) => token !== null)).toHaveLength(1);
  });

  test("per notebook: another notebook's lock doesn't block", async () => {
    const [a, b] = [await notebook(), await notebook()];
    expect(await acquireChatLock(a)).not.toBeNull();
    expect(await acquireChatLock(b)).not.toBeNull();
  });

  test("an expired lock (its process died) is taken over", async () => {
    const id = await notebook();
    const stale = await acquireChatLock(id);
    await getDb()
      .update(schema.chatLock)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(schema.chatLock.notebookId, id));
    const token = await acquireChatLock(id);
    expect(token).not.toBeNull();
    expect(token).not.toBe(stale);
  });

  test("only its holder releases it: the stale holder can't free the new one's", async () => {
    const id = await notebook();
    const stale = await acquireChatLock(id, { ttlMs: 0 });
    const current = await acquireChatLock(id);
    expect(current).not.toBeNull();
    await releaseChatLock(id, stale!);
    expect(await acquireChatLock(id)).toBeNull();
    await releaseChatLock(id, current!);
    expect(await acquireChatLock(id)).not.toBeNull();
  });
});
