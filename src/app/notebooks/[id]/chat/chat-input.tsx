"use client";

import { ArrowUp, Square } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { useChatDraft } from "../chat-draft";
import { countLabel } from "../sources/data";

// The prompt box at the bottom of the chat: Enter sends, Shift+Enter is a new line; the
// count of sources the answer will search; Stop while an answer is on its way. A topic
// chip's question (chat-draft.ts) lands here as a draft, not sent.

// The route's limit (src/lib/chat/answer.ts, MAX_QUESTION_LENGTH).
const MAX_LENGTH = 4_000;

export function ChatInput({
  notebookId,
  counts,
  hint,
  empty = false,
  busy,
  onSend,
  onStop,
}: {
  notebookId: string;
  // Ticked and ready: what the answer searches.
  counts: { sources: number; notes: number };
  // Why nothing can be asked yet; null when it can.
  hint: string | null;
  // Nothing in the notebook yet: a count of 0 is no warning then.
  empty?: boolean;
  busy: boolean;
  /** False when the question wasn't sent (the input keeps it). */
  onSend: (text: string) => boolean;
  onStop: () => void;
}) {
  const [input, setInput] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null);
  useChatDraft(
    notebookId,
    useCallback((text: string) => {
      setInput(text.slice(0, MAX_LENGTH));
      textarea.current?.focus();
    }, []),
  );
  const blocked = hint !== null;
  const canSend = !blocked && !busy && input.trim() !== "";

  function submit() {
    if (canSend && onSend(input)) setInput("");
  }

  return (
    // grid-cols-1 and min-w-0: a long unbroken paste wraps instead of widening the box
    // (field-sizing grows a textarea to its content; M2 milestone review #3).
    <div className="grid grid-cols-1 gap-1.5 border-t px-4 pt-3 pb-3 sm:px-6">
      <form
        className="mx-auto flex w-full max-w-2xl items-end gap-2 rounded-3xl border bg-background py-1.5 pr-1.5 pl-4 focus-within:ring-3 focus-within:ring-ring/50"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={textarea}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            ) {
              return;
            }
            event.preventDefault();
            submit();
          }}
          disabled={blocked}
          maxLength={MAX_LENGTH}
          rows={1}
          aria-label="Ask about your sources"
          aria-describedby={blocked ? "chat-input-hint" : undefined}
          placeholder={
            blocked ? "No sources to ask about yet" : "Ask about your sources…"
          }
          className="field-sizing-content max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-6 outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <span
          className={cn(
            "shrink-0 self-center text-xs whitespace-nowrap text-muted-foreground tabular-nums",
            counts.sources + counts.notes === 0 && !empty && "text-destructive",
          )}
        >
          {countLabel(counts)}
        </span>
        {busy ? (
          <Button
            type="button"
            size="icon"
            className="shrink-0 rounded-full"
            aria-label="Stop"
            onClick={onStop}
          >
            <Square className="fill-current" />
          </Button>
        ) : (
          <Button
            type="submit"
            size="icon"
            className="shrink-0 rounded-full"
            aria-label="Send"
            disabled={!canSend}
          >
            <ArrowUp />
          </Button>
        )}
      </form>
      <p
        id="chat-input-hint"
        className="mx-auto w-full max-w-2xl px-4 text-center text-xs text-muted-foreground"
      >
        {hint ??
          "Answers come from your sources, and can still be wrong: check the citations."}
      </p>
    </div>
  );
}
