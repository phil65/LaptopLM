import { useEffect } from "react";

// The chat input's draft, per notebook: what a topic chip in the source view (or anything
// else outside the chat) asks the chat. sessionStorage keeps it until a chat input takes
// it, through a reload too (this tab's, like a form's); an event on window hands it to a
// chat input that is already mounted, since the `storage` event only reaches other tabs.
//
// For M2's chat input: `useChatDraft(notebookId, setInput)`.

export type DraftEnv = { storage: Storage; events: EventTarget };

const EVENT = "laptoplm:chat-draft";

type DraftDetail = { notebookId: string };

const draftKey = (notebookId: string) => `laptoplm:chat-draft:${notebookId}`;

const browser = (): DraftEnv => ({ storage: window.sessionStorage, events: window });

/** Stores the draft and tells a mounted chat input. Throws when storage refuses it. */
export function setChatDraft(
  notebookId: string,
  text: string,
  env: DraftEnv = browser(),
): void {
  env.storage.setItem(draftKey(notebookId), text);
  env.events.dispatchEvent(
    new CustomEvent<DraftDetail>(EVENT, { detail: { notebookId } }),
  );
}

/** The waiting draft, removed: a chat input takes it once. */
export function takeChatDraft(
  notebookId: string,
  env: DraftEnv = browser(),
): string | null {
  const key = draftKey(notebookId);
  const text = env.storage.getItem(key);
  if (text !== null) env.storage.removeItem(key);
  return text;
}

/** Calls `onDraft` with each draft set for this notebook from now on; returns the stop. */
export function onChatDraft(
  notebookId: string,
  onDraft: (text: string) => void,
  env: DraftEnv = browser(),
): () => void {
  function listener(event: Event) {
    if ((event as CustomEvent<DraftDetail>).detail.notebookId !== notebookId) return;
    const text = takeChatDraft(notebookId, env);
    if (text !== null) onDraft(text);
  }
  env.events.addEventListener(EVENT, listener);
  return () => env.events.removeEventListener(EVENT, listener);
}

/**
 * A chat input's side: the draft waiting from before it mounted, then each new one.
 * `onDraft` stable (a state setter), or it subscribes again on every render.
 */
export function useChatDraft(notebookId: string, onDraft: (text: string) => void): void {
  useEffect(() => {
    const waiting = takeChatDraft(notebookId);
    if (waiting !== null) onDraft(waiting);
    return onChatDraft(notebookId, onDraft);
  }, [notebookId, onDraft]);
}
