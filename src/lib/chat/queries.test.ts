import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { NotFoundError } from "@/lib/notebooks/access";
import { createNotebook } from "@/lib/notebooks/queries";

import { createTestUser } from "../../../test/users";

import { clearChat, loadChat } from "./queries";

const CITATION = {
  n: 1,
  sourceId: "00000000-0000-4000-8000-000000000001",
  sourceTitle: "Quarterly report",
  page: 23,
  pageLabel: "17",
  passage: "Revenue rose to 4.7 million euros.",
};

async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  return { userId: user.id, notebookId: notebook.id };
}

// Questions and answers written in one transaction: now() is the transaction's start, so
// they all share one created_at.
async function conversation(notebookId: string) {
  await getDb().transaction(async (tx) => {
    for (const values of [
      { clientId: "q1", role: "user" as const, text: "What rose?" },
      {
        clientId: "a1",
        role: "assistant" as const,
        text: "Revenue rose [1].",
        parts: [
          { type: "search" as const, query: "revenue", count: 3 },
          { type: "text" as const, text: "Revenue rose [1]." },
        ],
        citations: [CITATION],
      },
      { clientId: "q2", role: "user" as const, text: "And then?" },
      {
        clientId: "a2",
        role: "assistant" as const,
        text: "It",
        parts: [{ type: "text" as const, text: "It" }],
        status: "stopped" as const,
      },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one insert after another: their order is the test
      await tx.insert(schema.chatMessage).values({ notebookId, ...values });
    }
  });
}

describe("loading the conversation", () => {
  test("in the order written, even with equal timestamps, as useChat's messages", async () => {
    const { userId, notebookId } = await setup();
    await conversation(notebookId);
    const rows = await getDb()
      .select({ createdAt: schema.chatMessage.createdAt })
      .from(schema.chatMessage)
      .where(eq(schema.chatMessage.notebookId, notebookId));
    expect(new Set(rows.map((row) => row.createdAt.getTime())).size).toBe(1);

    expect(await loadChat(userId, notebookId)).toEqual([
      { id: "q1", role: "user", parts: [{ type: "text", text: "What rose?" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-search_sources",
            toolCallId: "a1-search-0",
            state: "output-available",
            input: { query: "revenue" },
            output: { status: "ok", count: 3, passages: [] },
          },
          { type: "text", text: "Revenue rose [1].", state: "done" },
          { type: "data-citations", data: [CITATION] },
        ],
      },
      { id: "q2", role: "user", parts: [{ type: "text", text: "And then?" }] },
      {
        id: "a2",
        role: "assistant",
        parts: [
          { type: "text", text: "It", state: "done" },
          { type: "data-citations", data: [] },
        ],
      },
    ]);
  });

  test("an empty chat, another user's notebook, a malformed ID", async () => {
    const { userId, notebookId } = await setup();
    expect(await loadChat(userId, notebookId)).toEqual([]);
    const other = await createTestUser();
    await expect(loadChat(other.id, notebookId)).rejects.toThrow(NotFoundError);
    await expect(loadChat(userId, "not-a-uuid")).rejects.toThrow(NotFoundError);
  });
});

describe("clearing the chat", () => {
  test("deletes the messages and bumps the generation, keeps updatedAt", async () => {
    const { userId, notebookId } = await setup();
    await conversation(notebookId);
    const [before] = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebookId));
    await clearChat(userId, notebookId);
    expect(await loadChat(userId, notebookId)).toEqual([]);
    const [after] = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebookId));
    expect(after?.chatGeneration).toBe(before!.chatGeneration + 1);
    expect(after?.updatedAt).toEqual(before!.updatedAt);
  });

  test("another user's notebook: not found, nothing deleted", async () => {
    const { userId, notebookId } = await setup();
    await conversation(notebookId);
    const other = await createTestUser();
    await expect(clearChat(other.id, notebookId)).rejects.toThrow(NotFoundError);
    expect(await loadChat(userId, notebookId)).toHaveLength(4);
  });
});
