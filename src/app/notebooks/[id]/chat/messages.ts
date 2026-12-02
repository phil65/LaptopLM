import { APICallError } from "ai";

import type { ChatUIMessage } from "@/lib/chat/answer";
import type { ChatCitation } from "@/lib/db/schema";

// The chat column's view of useChat's messages: what the transport sends, which numbers
// become chips, the search steps, the error to show. Pure, tested in messages.test.ts.

export type { ChatUIMessage };
type Part = ChatUIMessage["parts"][number];
type SearchPart = Extract<Part, { type: "tool-search_sources" }>;

/** What a chip knows: the passage only once the answer is done (its citations). */
export type ChipCitation = Omit<ChatCitation, "passage"> & { passage: string | null };

export type ChatTrigger = "submit-message" | "regenerate-message";

export type ChatRequestBody = {
  trigger: ChatTrigger;
  message?: { id: string; text: string };
};

export function messageText(message: ChatUIMessage): string {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");
}

/**
 * The request body (prepareSendMessagesRequest): only the question being answered, never
 * the history, which the server keeps. A regenerate sends it too: the server stores it if
 * it never got it (the first request failed before reaching it) and finds it otherwise.
 */
export function chatRequestBody(
  trigger: ChatTrigger,
  messages: readonly ChatUIMessage[],
): ChatRequestBody {
  const question = messages.findLast((message) => message.role === "user");
  if (!question) return { trigger };
  return { trigger, message: { id: question.id, text: messageText(question) } };
}

/**
 * An answer's text as the reader sees it: once finished, the server's stored text (its
 * links checked against the passages, invalid markers gone: src/lib/chat/citations.ts),
 * else what has streamed. A loaded answer's text parts are the stored text.
 */
export function answerText(message: ChatUIMessage): string {
  const stored = message.parts.find((part) => part.type === "data-stored");
  return stored ? stored.data : messageText(message);
}

/**
 * Whether the answer's links may be links: only in the server's text (a finished answer,
 * streamed or loaded). While it streams, the model's links show as text, since a link
 * an injected source made it write could carry what it read elsewhere.
 */
export function linksChecked(message: ChatUIMessage): boolean {
  return isFinished(message);
}

function citationsPart(message: ChatUIMessage) {
  return message.parts.find((part) => part.type === "data-citations");
}

/** An answer that has its citations: complete (streamed to the end, or loaded). */
export function isFinished(message: ChatUIMessage): boolean {
  return message.role === "assistant" && citationsPart(message) !== undefined;
}

/**
 * The numbers that may become chips: a finished answer's citations (checked by the
 * server, with their passages); while it streams (or after it was stopped), the passages
 * its searches returned, without their text.
 */
export function chipCitations(message: ChatUIMessage): Map<number, ChipCitation> {
  const result = new Map<number, ChipCitation>();
  const done = citationsPart(message);
  if (done) {
    for (const citation of done.data) result.set(citation.n, citation);
    return result;
  }
  for (const part of message.parts) {
    if (part.type !== "tool-search_sources" || part.state !== "output-available")
      continue;
    if (part.output.status !== "ok") continue;
    for (const passage of part.output.passages) {
      result.set(passage.n, { ...passage, passage: null });
    }
  }
  return result;
}

export type SearchStep = {
  id: string;
  query: string;
  // stopped: the answer ended (Stop, an error) while it was searching.
  state: "running" | "done" | "failed" | "stopped";
  // Passages found; null while running or when it didn't search.
  count: number | null;
  passages: Omit<ChipCitation, "passage">[];
};

function searchStep(part: SearchPart, writing: boolean): SearchStep {
  const query = typeof part.input?.query === "string" ? part.input.query : "";
  const base = { id: part.toolCallId, query, count: null, passages: [] };
  if (part.state === "input-streaming" || part.state === "input-available") {
    // Its result can't come any more once the answer isn't being written.
    return { ...base, state: writing ? "running" : "stopped" };
  }
  if (part.state === "output-available" && part.output.status === "ok") {
    return {
      ...base,
      state: "done",
      count: part.output.count,
      passages: part.output.passages,
    };
  }
  return { ...base, state: "failed" };
}

/** The answer's searches, in order. `writing`: the answer is still streaming. */
export function searchSteps(
  message: ChatUIMessage,
  { writing }: { writing: boolean },
): SearchStep[] {
  return message.parts.flatMap((part) =>
    part.type === "tool-search_sources" ? [searchStep(part, writing)] : [],
  );
}

/**
 * Whether "Save to note" can be offered: the answer is finished (its citations come once
 * the server has stored it: src/lib/chat/answer.ts) and its stream has ended.
 */
export function canSave(
  message: ChatUIMessage,
  { writing }: { writing: boolean },
): boolean {
  return !writing && isFinished(message) && answerText(message).trim() !== "";
}

// HTTP refusals the route gives before it stores the question (the route: the origin
// and the session; src/lib/chat/answer.ts: the notebook, the body, the lock; a question
// it can't store rolls back). A 5xx or a lost connection may come after it was stored.
const REFUSED = new Set([400, 401, 403, 404, 409, 413, 429]);

/**
 * The conversation as a new question finds it after a failed one: an answer that failed
 * half-way wasn't stored, nor was a question the route refused; both go, so the chat
 * shows what a reload would. A question that may have been stored stays.
 */
export function beforeNewQuestion(
  messages: readonly ChatUIMessage[],
  error: Error | undefined,
): ChatUIMessage[] {
  const list = [...messages];
  const last = list.at(-1);
  if (last?.role === "assistant" && !isFinished(last)) {
    list.pop();
    return list;
  }
  const refused = APICallError.isInstance(error) && REFUSED.has(error.statusCode ?? 0);
  if (last?.role === "user" && refused) list.pop();
  return list;
}

export const BUSY_TEXT = "An answer is already being written.";
export const SIGNED_OUT_TEXT = "You're signed out. Sign in again, then try again.";
const FAILED_TEXT = "Something went wrong. Try again.";
const OFFLINE_TEXT = "The connection was lost. Try again.";

/**
 * What the chat says about a failed answer. The route's refusals (HTTP errors) carry a
 * JSON `message` of ours; a proxy's error page or anything else is never shown as it is.
 * An error chunk in the stream (our server's mapped text) arrives as a plain Error.
 */
export function chatErrorText(error: Error | undefined): string {
  if (!error) return FAILED_TEXT;
  if (APICallError.isInstance(error)) {
    if (error.statusCode === 409) return BUSY_TEXT;
    // requireApiUser's 401 has no message of its own.
    if (error.statusCode === 401) return SIGNED_OUT_TEXT;
    try {
      const body = JSON.parse(error.responseBody ?? "") as { message?: unknown };
      if (typeof body.message === "string" && body.message.length <= 200) {
        return body.message;
      }
    } catch {
      // Not ours.
    }
    return FAILED_TEXT;
  }
  if (error instanceof TypeError) return OFFLINE_TEXT;
  // Other errors (a stream that didn't parse, a bug) say nothing a reader could use.
  const plain = error.name === "Error" && error.message.length <= 200;
  return plain && error.message.trim() !== "" ? error.message : FAILED_TEXT;
}

/**
 * The conversation with one answer replaced by its stored copy (`loaded`: the server's
 * conversation), or null while the server hasn't stored it yet. For a stopped answer:
 * live it never gets its citations (the stream ends with the stop), the stored copy has
 * them with their passages (M2 milestone review #5).
 */
export function withStoredAnswer(
  messages: readonly ChatUIMessage[],
  loaded: readonly ChatUIMessage[],
  id: string,
): ChatUIMessage[] | null {
  const copy = loaded.find((message) => message.id === id && isFinished(message));
  if (!copy) return null;
  return messages.map((message) => (message.id === id ? copy : message));
}

/**
 * The searches as the folded step names them: each in quotes, unless it has its own (a
 * model's phrase search, `"Bell Rock" 1955`, read `""Bell Rock" 1955"`: exploration F13).
 */
export function searchQueries(queries: readonly string[]): string {
  return queries.map((query) => (/["“”„]/.test(query) ? query : `“${query}”`)).join(", ");
}
