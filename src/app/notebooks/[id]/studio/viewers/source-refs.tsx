"use client";

import { FileText } from "lucide-react";

import type { StudyCitation } from "@/lib/studio-outputs/study-content";
import { cn } from "@/lib/utils";

import { openSourceAt } from "../../sources/open-source";
import { pageDisplay } from "../../sources/passage";

// Where a question's answer or a card's back comes from: each cited passage's source,
// a button that opens the source in the sources panel at the passage (as a chat
// citation does). Titles are the sources' own: plain text.

export function SourceRefs({
  citations,
  className,
}: {
  citations: readonly StudyCitation[];
  className?: string;
}) {
  if (citations.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5 text-xs", className)}>
      <span className="text-muted-foreground">From</span>
      {citations.map((citation) => {
        const { n, sourceId, sourceTitle, page, pageLabel, seconds, passage } = citation;
        const where = pageDisplay(page, pageLabel, citation);
        const label = where ? `${sourceTitle}, ${where}` : sourceTitle;
        return (
          <button
            key={n}
            type="button"
            title={label}
            aria-label={`Open ${label} at the passage`}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium text-foreground transition-colors outline-none hover:bg-primary hover:text-primary-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
            onClick={() => openSourceAt({ sourceId, passage, page, pageLabel, seconds })}
          >
            <FileText className="size-3 shrink-0" aria-hidden />
            {/* Capped, not only truncated: a long title would otherwise widen a column
                whose host doesn't set min-w-0. */}
            <span className="max-w-48 truncate">{sourceTitle}</span>
            {where && <span className="shrink-0 opacity-70">· {where}</span>}
          </button>
        );
      })}
    </div>
  );
}
