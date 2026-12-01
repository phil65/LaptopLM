import { expect, test } from "bun:test";

import { onChatDraft, setChatDraft, takeChatDraft, type DraftEnv } from "./chat-draft";

// A tab's sessionStorage and window, without a DOM.
function tab(): DraftEnv {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  } as Pick<Storage, "getItem" | "setItem" | "removeItem"> as Storage;
  return { storage, events: new EventTarget() };
}

test("a draft set before the chat input mounts waits for it, per notebook", () => {
  const env = tab();
  setChatDraft("a", "Tell me about Plate boundaries", env);
  expect(takeChatDraft("b", env)).toBeNull();
  expect(takeChatDraft("a", env)).toBe("Tell me about Plate boundaries");
  // Taken once: a reload doesn't bring it back.
  expect(takeChatDraft("a", env)).toBeNull();
});

test("a mounted chat input gets the draft at once, and only its notebook's", () => {
  const env = tab();
  const got: string[] = [];
  const stop = onChatDraft("a", (text) => got.push(text), env);
  setChatDraft("b", "For another notebook", env);
  setChatDraft("a", "Tell me about Subduction", env);
  expect(got).toEqual(["Tell me about Subduction"]);
  // Taken by the input: nothing waits in storage.
  expect(takeChatDraft("a", env)).toBeNull();
  expect(takeChatDraft("b", env)).toBe("For another notebook");

  stop();
  setChatDraft("a", "After unmount", env);
  expect(got).toEqual(["Tell me about Subduction"]);
  expect(takeChatDraft("a", env)).toBe("After unmount");
});
