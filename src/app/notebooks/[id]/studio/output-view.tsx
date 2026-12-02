"use client";

import {
  ArrowLeft,
  CircleAlert,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RotateCw,
} from "lucide-react";
import { useEffect, type ReactNode } from "react";
import useSWR from "swr";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { FetchError, retryLoad } from "../sources/data";
import { useWorkspaceLayout } from "../workspace-layout";
import {
  fetchOutput,
  isActive,
  outputKey,
  sourcesText,
  statusText,
  type StudioOutputListEntry,
} from "./data";
import { LOOKS } from "./output-types";
import { OutputViewer, ViewerSkeleton } from "./viewers";

// An output opened in the studio panel, in place of the grid (NotebookLM's viewers open
// there too): "Studio › type", its title, then its viewer once it's ready, loaded with
// its content; until then how far it is, or why it failed.

export function ViewerFrame({
  label,
  title,
  onBack,
  actions,
  children,
}: {
  label: string;
  title: string;
  onBack: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { expanded, setExpanded } = useWorkspaceLayout();
  // Back to the grid (or the output gone): the studio column goes back to its width.
  useEffect(() => () => setExpanded(false), [setExpanded]);
  const expandLabel = expanded ? "Exit expanded view" : "Expand view";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="rounded-full"
          aria-label="Back to studio"
        >
          <ArrowLeft />
          Studio
        </Button>
        <span className="truncate text-xs text-muted-foreground" aria-hidden>
          › {label}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {actions}
          {/* From lg, where the columns are side by side; on phones the tab is the
              whole width already. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="hidden rounded-full text-muted-foreground lg:inline-flex"
                aria-label={expandLabel}
                aria-keyshortcuts={expanded ? "Escape" : undefined}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? <Minimize2 /> : <Maximize2 />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {expanded ? "Exit expanded view (Esc)" : "Expand view"}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* One column of at most the frame's width (grid-cols-1 is minmax(0, 1fr)): a
          wide table scrolls in its own box instead of widening the column and the page
          (exploration F6). */}
        <article
          aria-label={title}
          className="mx-auto grid w-full max-w-5xl min-w-0 grid-cols-1 content-start gap-4 p-5"
        >
          <h3 className="text-lg leading-snug font-semibold break-words">{title}</h3>
          {children}
        </article>
      </div>
    </div>
  );
}

export function OutputView({
  entry,
  onBack,
  onRetry,
  retrying,
  onGone,
  readOnly = false,
}: {
  entry: StudioOutputListEntry;
  onBack: () => void;
  onRetry: (entry: StudioOutputListEntry) => void;
  retrying: boolean;
  onGone: () => void;
  // An example's: no Retry.
  readOnly?: boolean;
}) {
  const look = LOOKS[entry.type];
  return (
    <ViewerFrame label={look.label} title={entry.title} onBack={onBack}>
      {entry.status === "ready" ? (
        <ReadyOutput entry={entry} onGone={onGone} />
      ) : isActive(entry.status) ? (
        <output className="grid gap-2 text-sm">
          <p className="flex items-center gap-2">
            <LoaderCircle
              className="size-4 animate-spin text-muted-foreground"
              aria-hidden
            />
            {statusText(entry)}
          </p>
          <p className="text-xs text-muted-foreground">
            From {sourcesText(entry.sourceIds.length)}. This takes a minute or two; you
            can go on meanwhile.
          </p>
        </output>
      ) : (
        <div className="grid gap-3 rounded-xl border border-destructive/30 p-3 text-sm">
          <p className="flex items-start gap-2" role="alert">
            <CircleAlert
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden
            />
            {statusText(entry)}
          </p>
          {!readOnly && (
            <Button
              variant="outline"
              size="sm"
              className="justify-self-start"
              disabled={retrying}
              onClick={() => onRetry(entry)}
            >
              <RotateCw aria-hidden />
              Retry
            </Button>
          )}
        </div>
      )}
    </ViewerFrame>
  );
}

// Keyed by the entry's last change too: a rename (or a retry that finished again) loads
// the output anew.
function ReadyOutput({
  entry,
  onGone,
}: {
  entry: StudioOutputListEntry;
  onGone: () => void;
}) {
  const { data, error, mutate } = useSWR(
    [outputKey(entry.id), entry.updatedAt.getTime()] as const,
    ([url]) => fetchOutput(url),
    {
      shouldRetryOnError: retryLoad,
      revalidateOnFocus: false,
      // Deleted elsewhere (the list may not be polling): the list learns it, and the
      // panel leaves the viewer (review 3.5).
      onError: (failure: unknown) => {
        if (failure instanceof FetchError && failure.status === 404) onGone();
      },
    },
  );
  if (error && !data) {
    return (
      <p className="flex items-center gap-2 text-sm" role="alert">
        <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
        <span className="flex-1">Couldn't load this output.</span>
        <Button variant="outline" size="sm" onClick={() => void mutate()}>
          Try again
        </Button>
      </p>
    );
  }
  if (!data) return <ViewerSkeleton />;
  return <OutputViewer output={data} />;
}
