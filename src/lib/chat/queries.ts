import "server-only";

import { and, asc, eq, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import {
  NotFoundError,
  parseNotebookId,
  requireNotebook,
  requireReadableNotebook,
} from "@/lib/notebooks/access";

import type { ChatUIMessage } from "./answer";
import { chatSettingsSchema, readChatSettings, type ChatSettings } from "./settings";

// The notebook's conversation for the chat column, and "clear chat".

type Part = ChatUIMessage["parts"][number];

/** A stored message as useChat holds it: the same parts the live stream produced. */
export function toUIMessage(message: schema.ChatMessage): ChatUIMessage {
  if (message.role === "user") {
    return {
      id: message.clientId,
      role: "user",
      parts: [{ type: "text", text: message.text }],
    };
  }
  const parts = message.parts.map((part, index): Part => {
    if (part.type === "text") return { type: "text", text: part.text, state: "done" };
    // The search step without its passages: the ones the answer cites come with the
    // citations, the others are no longer known.
    return {
      type: "tool-search_sources",
      toolCallId: `${message.clientId}-search-${index}`,
      state: "output-available",
      input: { query: part.query },
      output: { status: "ok", count: part.count, passages: [] },
    };
  });
  return {
    id: message.clientId,
    role: "assistant",
    parts: [...parts, { type: "data-citations", data: message.citations }],
  };
}

/**
 * The notebook's conversation, in the order it was written (`seq`, not timestamps). An
 * example's is readable too (empty: nobody can chat in one).
 */
export async function loadChat(
  userId: string,
  notebookId: string,
): Promise<ChatUIMessage[]> {
  const notebook = await requireReadableNotebook(userId, notebookId);
  const { chatMessage } = schema;
  const rows = await getDb()
    .select()
    .from(chatMessage)
    .where(eq(chatMessage.notebookId, notebook.id))
    .orderBy(asc(chatMessage.seq));
  return rows.map(toUIMessage);
}

/**
 * Deletes the notebook's conversation. The generation is bumped first, in the same
 * transaction: that update locks the notebook's row, which an answer being stored holds
 * shared (src/lib/chat/messages.ts), so either the answer is stored before and deleted
 * here, or it sees the new generation and isn't stored.
 */
export async function clearChat(userId: string, notebookId: string): Promise<void> {
  const id = parseNotebookId(notebookId);
  const { chatMessage, notebook } = schema;
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(notebook)
      .set({
        chatGeneration: sql`${notebook.chatGeneration} + 1`,
        // Not a change of the notebook itself: the home grid keeps its order.
        updatedAt: sql`${notebook.updatedAt}`,
      })
      .where(and(eq(notebook.id, id), eq(notebook.ownerId, userId)))
      .returning({ id: notebook.id });
    if (!row) throw new NotFoundError();
    await tx.delete(chatMessage).where(eq(chatMessage.notebookId, id));
  });
}

/** "Configure chat": the user's notebook's settings (NotFoundError for any other). */
export async function getChatSettings(
  userId: string,
  notebookId: string,
): Promise<ChatSettings> {
  const owned = await requireNotebook(userId, notebookId);
  return readChatSettings(owned.chatSettings);
}

/**
 * Stores the settings for the user's notebook (NotFoundError for any other, ZodError for
 * invalid ones) and returns them as stored. The next question is answered with them.
 */
export async function updateChatSettings(
  userId: string,
  notebookId: string,
  input: unknown,
): Promise<ChatSettings> {
  const settings = chatSettingsSchema.parse(input);
  const { notebook } = schema;
  const [row] = await getDb()
    .update(notebook)
    .set({
      chatSettings: settings,
      // Not a change of what's in it: the home grid keeps its order.
      updatedAt: sql`${notebook.updatedAt}`,
    })
    .where(
      and(eq(notebook.id, parseNotebookId(notebookId)), eq(notebook.ownerId, userId)),
    )
    .returning({ id: notebook.id });
  if (!row) throw new NotFoundError();
  return settings;
}
