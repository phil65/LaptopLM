import "server-only";

import { and, desc, eq, gt, lte } from "drizzle-orm";
import type { ModelMessage } from "ai";

import { getDb, schema, type Db } from "@/lib/db";

// The conversation as the server keeps it: the client sends only its new question (or asks
// for the last one to be answered again); what the model sees comes from here.

// The history the model gets, the question included: enough for follow-ups ("and the
// second one?"), bounded so a long conversation doesn't grow every prompt.
export const HISTORY_MESSAGES = 10;

export class ChatRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatRequestError";
  }
}

export type Turn = {
  // The question being answered.
  question: schema.ChatMessage;
  // The notebook's chat generation when the question was stored: "clear chat" bumps it,
  // and an answer stored for an older one would land in the cleared chat.
  generation: number;
  history: ModelMessage[];
};

// Citation markers out of an answer that goes back into the prompt: its old passage
// numbers mean nothing in a new answer, whose numbering starts again at 1.
const MARKERS = /[ \t]*\[\d+(?:\s*,\s*\d+)*\]/g;

export function withoutCitationMarkers(text: string): string {
  return text.replaceAll(MARKERS, "");
}

/**
 * The model's messages from stored ones: plain text, no tool calls or passages of earlier
 * answers (they would fill the prompt with old passages under old numbers). Only
 * question-and-answer pairs, plus the last question (the one being answered): a question
 * left without an answer with text (refused, failed, stopped before any text) would put
 * two user turns in a row, and a refused one would be refused again with every later
 * question (review 2.3 #1). An answer without its question (at the start of the window)
 * goes too: the provider expects the conversation to open with the user.
 */
function answerText(message: schema.ChatMessage | undefined): string {
  return message?.role === "assistant" ? withoutCitationMarkers(message.text).trim() : "";
}

export function historyMessages(messages: readonly schema.ChatMessage[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user") {
      const last = index === messages.length - 1;
      if (last || answerText(messages[index + 1]) !== "") {
        result.push({ role: "user", content: message.text });
      }
      return;
    }
    const text = answerText(message);
    if (text !== "" && messages[index - 1]?.role === "user") {
      result.push({ role: "assistant", content: text });
    }
  });
  return result;
}

export type TurnRequest =
  | { trigger: "submit-message"; message: { id: string; text: string } }
  | { trigger: "regenerate-message"; message?: { id: string; text: string } };

/**
 * Stores the question (idempotently: a client retrying with the same message ID finds
 * its question again) and settles which one is answered: a new question; on regenerate
 * the last one. Answers after it are deleted (the one being regenerated, or the answer to
 * a resent question), and the history ends with it. The caller holds the chat lock.
 */
export async function prepareTurn(
  notebookId: string,
  request: TurnRequest,
  db: Db = getDb(),
): Promise<Turn> {
  const { chatMessage, notebook } = schema;
  return db.transaction(async (tx) => {
    // Shared: "clear chat" (an update of the row) waits for this transaction, or this one
    // for it, so a question is never stored into a chat that is being cleared.
    const [row] = await tx
      .select({ generation: notebook.chatGeneration })
      .from(notebook)
      .where(eq(notebook.id, notebookId))
      .for("share");
    if (!row) throw new ChatRequestError("The notebook is gone");

    let question: schema.ChatMessage | undefined;
    if (request.message) {
      const { id, text } = request.message;
      [question] = await tx
        .insert(chatMessage)
        .values({ notebookId, clientId: id, role: "user", text })
        .onConflictDoNothing()
        .returning();
      if (!question) {
        [question] = await tx
          .select()
          .from(chatMessage)
          .where(
            and(eq(chatMessage.notebookId, notebookId), eq(chatMessage.clientId, id)),
          );
        if (question?.role !== "user") {
          throw new ChatRequestError("That message ID belongs to an answer");
        }
      }
    }
    const [lastQuestion] = await tx
      .select()
      .from(chatMessage)
      .where(and(eq(chatMessage.notebookId, notebookId), eq(chatMessage.role, "user")))
      .orderBy(desc(chatMessage.seq))
      .limit(1);
    question ??= lastQuestion;
    if (!question) throw new ChatRequestError("There is no question to answer");
    // An older question resent: answering it would put its answer after newer ones.
    if (question.seq !== lastQuestion?.seq) {
      throw new ChatRequestError("Only the last question can be answered again");
    }

    await tx
      .delete(chatMessage)
      .where(
        and(eq(chatMessage.notebookId, notebookId), gt(chatMessage.seq, question.seq)),
      );
    const recent = await tx
      .select()
      .from(chatMessage)
      .where(
        and(eq(chatMessage.notebookId, notebookId), lte(chatMessage.seq, question.seq)),
      )
      .orderBy(desc(chatMessage.seq))
      .limit(HISTORY_MESSAGES);
    return {
      question,
      generation: row.generation,
      history: historyMessages(recent.toReversed()),
    };
  });
}

export type StoredAnswer = Pick<
  schema.ChatMessage,
  "clientId" | "text" | "parts" | "citations" | "status"
>;

// What makes an answer still the one to store: the chat wasn't cleared since its question
// was stored (the generation), and its request still holds the notebook's lock (a request
// that stalled past the lock's expiry may have been overtaken by the next question).
export type AnswerFence = { generation: number; lockToken: string };

/** Stores an answer if its fence still holds. False: not stored. */
export async function storeAnswer(
  notebookId: string,
  fence: AnswerFence,
  answer: StoredAnswer,
  db: Db = getDb(),
): Promise<boolean> {
  const { chatLock, chatMessage, notebook } = schema;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ generation: notebook.chatGeneration })
      .from(notebook)
      .where(eq(notebook.id, notebookId))
      .for("share");
    if (row?.generation !== fence.generation) return false;
    // Shared: a takeover (an upsert of this row) waits until the answer is stored, so the
    // next question comes after it.
    const [lock] = await tx
      .select({ token: chatLock.token })
      .from(chatLock)
      .where(
        and(eq(chatLock.notebookId, notebookId), eq(chatLock.token, fence.lockToken)),
      )
      .for("share");
    if (!lock) return false;
    await tx.insert(chatMessage).values({ notebookId, role: "assistant", ...answer });
    return true;
  });
}
