"use client";

import {
  createContext,
  use,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import {
  ALLOWED_ELEMENTS,
  Markdown,
  markdownComponents,
  remarkHtmlAsText,
  scrub,
  urlTransformFor,
} from "@/components/markdown";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { pageDisplay } from "@/lib/citation-place";
import { cn } from "@/lib/utils";

import { openSourceAt } from "../sources/open-source";
import { CHIP_ELEMENT, remarkCitationChips } from "./answer-chips";
import type { ChipCitation } from "./messages";

// A chat answer: the safe renderer's pipeline (src/components/markdown.tsx: no raw HTML,
// the URL and class allowlists) with the citation chips as its one extra step
// (./answer-chips.ts). The chips are buttons: hovering or focusing one shows the cited
// passage, clicking it opens the source at the passage.

const Citations = createContext<ReadonlyMap<number, ChipCitation>>(new Map());

const ANSWER_ELEMENTS = [...ALLOWED_ELEMENTS, CHIP_ELEMENT];

type ChipProps = {
  node?: { properties?: Record<string, unknown> };
  children?: ReactNode;
};

function ChipElement({ node, children }: ChipProps) {
  const n = Number(node?.properties?.dataCitation);
  const citation = use(Citations).get(n);
  // Only the step makes this element, only for numbers in the map; anything else is text.
  if (!citation) return <>{children}</>;
  return <CitationChip citation={citation} />;
}

const answerComponents: Components = {
  ...markdownComponents,
  [CHIP_ELEMENT]: ChipElement,
};

export function CitationChip({ citation }: { citation: ChipCitation }) {
  const { n, sourceId, sourceTitle, page, pageLabel, passage } = citation;
  const where = pageDisplay(page, pageLabel, citation);
  const [open, setOpen] = useState(false);
  // Clicked, the card stays closed until the pointer leaves: the card's open delay may
  // still be running from the pointer's arrival (review 2.5 #5).
  const clicked = useRef(false);
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => setOpen(next && !clicked.current)}
      openDelay={150}
      closeDelay={100}
    >
      <HoverCardTrigger asChild>
        <button
          type="button"
          aria-label={`Citation ${n}: ${sourceTitle}`}
          aria-disabled={passage === null || undefined}
          className={cn(
            "mx-0.5 inline-flex h-5 min-w-5 -translate-y-px items-center justify-center rounded-full bg-muted px-1.5 align-middle font-sans text-[11px] leading-none font-medium text-foreground tabular-nums transition-colors",
            "hover:bg-primary hover:text-primary-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
            passage === null && "cursor-default",
          )}
          // A click doesn't focus the chip: a focus opens the card after its delay,
          // which would bring it back right after the click closed it.
          onMouseDown={(event) => event.preventDefault()}
          onPointerLeave={() => {
            clicked.current = false;
          }}
          // Opened with the keyboard there's no pointer to leave (M2 milestone review #4).
          onBlur={() => {
            clicked.current = false;
          }}
          onClick={() => {
            // While the answer streams the passage isn't known yet; it comes with the
            // answer's citations.
            if (passage === null) return;
            // The source shows the passage now; the card would cover the answer.
            clicked.current = true;
            setOpen(false);
            openSourceAt({
              sourceId,
              passage,
              page,
              pageLabel,
              seconds: citation.seconds,
              ...(citation.endPage !== undefined && {
                endPage: citation.endPage,
                endPageLabel: citation.endPageLabel,
              }),
            });
          }}
        >
          {n}
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        className="w-80 max-w-[calc(100vw-2rem)] p-3"
        aria-label={`Passage ${n}`}
      >
        <p className="text-sm font-medium break-words">{sourceTitle}</p>
        {where && <p className="text-xs text-muted-foreground">{where}</p>}
        {passage === null ? (
          <p className="mt-2 text-xs text-muted-foreground">
            The passage shows once the answer is complete.
          </p>
        ) : (
          <div className="mt-2 max-h-60 overflow-y-auto border-t pt-2">
            <Markdown className="text-[13px] leading-6">{passage}</Markdown>
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

export function AnswerMarkdown({
  children,
  citations,
  className,
  links = true,
}: {
  children: string;
  citations: ReadonlyMap<number, ChipCitation>;
  className?: string;
  // True for the server's text, whose links it checked against the passages
  // (src/lib/chat/citations.ts): a finished answer or report. While one streams, its
  // links and images show as their text.
  links?: boolean;
}) {
  // As <Markdown>: footnote IDs per block.
  const idPrefix = `md-${useId().replaceAll(/[^\w-]/g, "")}-`;
  const cited = useMemo(() => new Set(citations.keys()), [citations]);
  const transform = useMemo(() => urlTransformFor({ links }), [links]);
  return (
    <Citations value={citations}>
      <div className={cn("text-sm break-words", className)}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkHtmlAsText, [remarkCitationChips, { cited }]]}
          remarkRehypeOptions={{ clobberPrefix: idPrefix }}
          rehypePlugins={[[scrub, { idPrefix }]]}
          skipHtml
          allowedElements={ANSWER_ELEMENTS}
          unwrapDisallowed
          urlTransform={transform}
          components={answerComponents}
        >
          {children}
        </ReactMarkdown>
      </div>
    </Citations>
  );
}
