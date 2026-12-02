"use client";

import { ChevronLeft, ChevronRight, RotateCcw, Shuffle } from "lucide-react";
import { useId, useReducer, useRef, type KeyboardEvent } from "react";

import { Button } from "@/components/ui/button";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";
import {
  flashcardsContent,
  type FlashcardsContent,
} from "@/lib/studio-outputs/study-content";
import { cn } from "@/lib/utils";

import { SourceRefs } from "./source-refs";
import { cardsReducer, initialCards, shuffledOrder } from "./study-state";

// Flashcards (task 5.3): one card at a time, a click or Space/Enter flips it (it is a
// button), the arrow keys go to the previous and next card, a counter, a shuffle. The
// side turned away is hidden from screen readers, and a live region reads the side that
// turned up. The flip is a 3D turn, or with reduced motion an instant swap. The sides are
// model output, shown as plain text.

export default function FlashcardsViewer({ output }: { output: StudioOutputView }) {
  const parsed = flashcardsContent.safeParse(output.content);
  if (!parsed.success) {
    return (
      <p className="text-sm text-muted-foreground">
        These flashcards can&apos;t be shown.
      </p>
    );
  }
  return (
    <Flashcards key={`${output.id}:${String(output.updatedAt)}`} content={parsed.data} />
  );
}

export function Flashcards({ content }: { content: FlashcardsContent }) {
  const { cards } = content;
  const id = useId();
  const [state, dispatch] = useReducer(cardsReducer, cards.length, initialCards);
  const card = cards[state.order[state.position] ?? 0]!;
  const total = cards.length;
  const first = state.position === 0;
  const last = state.position === total - 1;
  const shuffled = state.order.some((value, index) => value !== index);
  // "In order" goes away once used: focus moves to "Shuffle" first, which stays.
  const shuffleButton = useRef<HTMLButtonElement>(null);
  const citations = content.citations.filter((citation) =>
    card.citations.includes(citation.n),
  );

  function onCardKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      dispatch({ type: "next" });
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      dispatch({ type: "previous" });
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground tabular-nums">
          Card {state.position + 1} of {total}
        </p>
        <div className="flex gap-1">
          {shuffled && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                shuffleButton.current?.focus();
                dispatch({ type: "reset" });
              }}
            >
              <RotateCcw aria-hidden />
              In order
            </Button>
          )}
          {total > 1 && (
            <Button
              ref={shuffleButton}
              variant="ghost"
              size="sm"
              onClick={() =>
                dispatch({
                  type: "shuffle",
                  order: shuffledOrder(state.order, Math.random),
                })
              }
            >
              <Shuffle aria-hidden />
              Shuffle
            </Button>
          )}
        </div>
      </div>

      <button
        type="button"
        aria-labelledby={`${id}-${state.flipped ? "back" : "front"}`}
        aria-describedby={`${id}-keys`}
        onClick={() => dispatch({ type: "flip" })}
        onKeyDown={onCardKey}
        className="group w-full rounded-2xl outline-none perspective-distant focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        {/* A new card is a new element: turning back from the old card's back would show
            the new card's back for the first half of the turn. Both faces share one grid
            cell, so the card is as tall as its longer side: no scrolling inside the
            button. */}
        <span
          key={`${state.position}:${state.order[state.position]}`}
          className={cn(
            "grid transition-transform duration-500 transform-3d motion-reduce:transition-none",
            state.flipped && "rotate-y-180",
          )}
        >
          <CardFace
            id={`${id}-front`}
            hidden={state.flipped}
            label="Front"
            className="bg-card"
          >
            {card.front}
          </CardFace>
          <CardFace
            id={`${id}-back`}
            hidden={!state.flipped}
            label="Back"
            className="rotate-y-180 bg-muted"
          >
            {card.back}
          </CardFace>
        </span>
      </button>
      <p id={`${id}-keys`} className="text-center text-xs text-muted-foreground">
        Click or press Space to flip · arrow keys for previous and next
      </p>
      {/* Read when a side turns up or another card comes: the button's own name changes
          silently. */}
      <p aria-live="polite" className="sr-only">
        {state.flipped
          ? `Back: ${card.back}`
          : `Card ${state.position + 1} of ${total}, front: ${card.front}`}
      </p>

      <div className="flex items-center justify-between gap-2">
        <Button
          variant="outline"
          aria-disabled={first || undefined}
          className="aria-disabled:opacity-50"
          onClick={() => dispatch({ type: "previous" })}
        >
          <ChevronLeft aria-hidden />
          Previous
        </Button>
        <Button
          variant="outline"
          aria-disabled={last || undefined}
          className="aria-disabled:opacity-50"
          onClick={() => dispatch({ type: "next" })}
        >
          Next
          <ChevronRight aria-hidden />
        </Button>
      </div>
      {state.flipped && <SourceRefs citations={citations} className="justify-center" />}
    </div>
  );
}

function CardFace({
  id,
  hidden,
  label,
  className,
  children,
}: {
  id: string;
  hidden: boolean;
  label: string;
  className?: string;
  children: string;
}) {
  return (
    <span
      id={id}
      aria-hidden={hidden || undefined}
      className={cn(
        "col-start-1 row-start-1 flex min-h-60 flex-col items-center justify-center gap-2 rounded-2xl border p-6 text-center backface-hidden sm:min-h-64",
        className,
      )}
    >
      <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </span>
      <span
        className={cn(
          "break-words whitespace-pre-line",
          label === "Front" ? "text-lg font-medium" : "text-sm leading-6",
        )}
      >
        {children}
      </span>
    </span>
  );
}
