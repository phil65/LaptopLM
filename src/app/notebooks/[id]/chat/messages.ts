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
  state: "running" | "done" | "failed";
  // Passages found; null while running or when it didn't search.
  count: number | null;
  passages: Omit<ChipCitation, "passage">[];
};

function searchStep(part: SearchPart): SearchStep {
  const query = typeof part.input?.query === "string" ? part.input.query : "";
  const base = { id: part.toolCallId, query, count: null, passages: [] };
  if (part.state === "input-streaming" || part.state === "input-available") {
    return { ...base, state: "running" };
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

/** The answer's searches, in order. */
export function searchSteps(message: ChatUIMessage): SearchStep[] {
  return message.parts.flatMap((part) =>
    part.type === "tool-search_sources" ? [searchStep(part)] : [],
  );
}

export const BUSY_TEXT = "An answer is already being written.";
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
