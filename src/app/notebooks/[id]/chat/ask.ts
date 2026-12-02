// Asking the chat from elsewhere on the page (a studio viewer: "ask about this node"): the
// question is sent as if typed. An event on window, like opening a source at a passage
// (../sources/open-source.ts): the chat column is on the page whenever such a viewer is.
// A topic chip in the source view only fills the input (../chat-draft.ts); this sends.
//
//   window.dispatchEvent(new CustomEvent("laptoplm:ask", { detail: { question } }))

export const ASK_EVENT = "laptoplm:ask";

// The route's limit (src/lib/chat/answer.ts, MAX_QUESTION_LENGTH).
const MAX_LENGTH = 4_000;

type AskDetail = { question: string };

// Whatever dispatched the event, only a question that can be sent is.
function asQuestion(detail: unknown): string | null {
  if (typeof detail !== "object" || detail === null) return null;
  const { question } = detail as Record<string, unknown>;
  if (typeof question !== "string") return null;
  const text = question.trim().slice(0, MAX_LENGTH);
  return text === "" ? null : text;
}

/** Sends the question in the notebook's chat. */
export function askChat(question: string, events: EventTarget = window): void {
  events.dispatchEvent(new CustomEvent<AskDetail>(ASK_EVENT, { detail: { question } }));
}

/** Calls `onQuestion` with each question asked from now on; returns the stop. */
export function onAsk(
  onQuestion: (question: string) => void,
  events: EventTarget = window,
): () => void {
  function listener(event: Event) {
    const question = asQuestion((event as CustomEvent<unknown>).detail);
    if (question !== null) onQuestion(question);
  }
  events.addEventListener(ASK_EVENT, listener);
  return () => events.removeEventListener(ASK_EVENT, listener);
}
