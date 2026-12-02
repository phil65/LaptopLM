import { useEffect } from "react";

import { validSeconds } from "@/lib/timestamps";

// Opening a source at a passage, from outside the sources panel (a citation chip in the
// chat): the panel opens the source's view, which highlights the passage. Not URL state:
// the citation carries its own passage text, so a source re-indexed or removed since
// still gets its passage shown. An event on window, like the chat draft's
// (chat-draft.ts): both columns are on the page whenever a chip is.
//
// The event is the contract: the E2E test dispatches it as a chip would, so production
// needs no test hook.

export type PassageTarget = {
  sourceId: string;
  /** The cited chunk's raw Markdown. */
  passage: string;
  /** The printed page label (`/PageLabels`), where the PDF has one. */
  pageLabel?: string | null;
  /** The physical PDF page, where the source has pages. */
  page?: number | null;
  /** Where the passage ends, when that's a later page (a "pp. 21–22" citation). */
  endPage?: number;
  endPageLabel?: string | null;
  /** Where the passage starts in a recording (a video's captions, audio), in seconds. */
  seconds?: number | null;
};

export const OPEN_SOURCE_EVENT = "laptoplm:open-source";

// Whatever dispatched the event, only a well-formed target opens anything.
function asTarget(detail: unknown): PassageTarget | null {
  if (typeof detail !== "object" || detail === null) return null;
  const { sourceId, passage, pageLabel, page, endPage, endPageLabel, seconds } =
    detail as Record<string, unknown>;
  if (typeof sourceId !== "string" || typeof passage !== "string") return null;
  const target: PassageTarget = {
    sourceId,
    passage,
    pageLabel: typeof pageLabel === "string" ? pageLabel : null,
    page: typeof page === "number" && Number.isInteger(page) ? page : null,
  };
  const time = validSeconds(seconds);
  if (time !== null) target.seconds = time;
  if (typeof endPage === "number" && Number.isInteger(endPage)) {
    target.endPage = endPage;
    target.endPageLabel = typeof endPageLabel === "string" ? endPageLabel : null;
  }
  return target;
}

/** Opens the source's view in the sources panel, scrolled to the highlighted passage. */
export function openSourceAt(target: PassageTarget, events: EventTarget = window): void {
  events.dispatchEvent(
    new CustomEvent<PassageTarget>(OPEN_SOURCE_EVENT, { detail: target }),
  );
}

/** Calls `onOpen` with each target from now on (a new object each time); returns the stop. */
export function onOpenSource(
  onOpen: (target: PassageTarget) => void,
  events: EventTarget = window,
): () => void {
  function listener(event: Event) {
    const target = asTarget((event as CustomEvent<unknown>).detail);
    if (target) onOpen(target);
  }
  events.addEventListener(OPEN_SOURCE_EVENT, listener);
  return () => events.removeEventListener(OPEN_SOURCE_EVENT, listener);
}

/** The sources panel's side. `onOpen` stable, or it subscribes again on every render. */
export function useOpenSource(onOpen: (target: PassageTarget) => void): void {
  useEffect(() => onOpenSource(onOpen), [onOpen]);
}
