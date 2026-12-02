"use client";

import {
  ArrowLeft,
  CircleAlert,
  Download,
  Ellipsis,
  ExternalLink,
  LoaderCircle,
  NotebookPen,
  Pencil,
  Quote,
  RotateCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import useSWR from "swr";
import { toast } from "sonner";

import { retrySourceAction } from "@/app/actions/sources";
import { Markdown, safeHref } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { callAction } from "@/lib/call-action";
import { pageDisplay } from "@/lib/citation-place";
import { canRetry } from "@/lib/sources/errors";
import { youtubeVideoId, youtubeWatchUrl } from "@/lib/youtube";

import { setChatDraft } from "../chat-draft";
import {
  fetchJson,
  FetchError,
  iconKind,
  isPending,
  sourceKey,
  topicPrompt,
  TYPE_LABELS,
  type SourceDetail,
} from "./data";
import type { PassageTarget } from "./open-source";
import { clearPassageHighlight, highlightPassage } from "./passage";
import { SourceDialogs, type SourceDialog } from "./source-dialogs";
import { SourceIcon } from "./source-icon";
import { useWorkspace } from "./workspace";

// A source inside the panel, in place of the list (NotebookLM's source reader): what it
// is, its guide (summary and topics) and its full text. Everything shown comes from the
// source or a model: text only, Markdown through <Markdown>. Opened at a cited passage
// (`target`), it scrolls to the passage in the full text and highlights it.

export function SourceView({
  id,
  target = null,
  onBack,
}: {
  id: string;
  target?: PassageTarget | null;
  onBack: () => void;
}) {
  const { notebookId, readOnly, data: panel, mutate: refreshList } = useWorkspace();
  // The list polls while anything is pending; the view reloads when the list's copy of
  // its source changes (ready, failed, renamed), so it needn't poll itself. One key, not
  // one per state: a key per state would keep what an earlier reload got under a state it
  // may return to (failed, retried, failed again) and show that instead.
  const listed = panel.sources.find((source) => source.id === id);
  const { data, error, mutate } = useSWR(sourceKey(id), fetchJson<SourceDetail>);
  const version = listed
    ? JSON.stringify([
        listed.status,
        listed.title,
        listed.note,
        listed.error,
        listed.site,
      ])
    : null;
  const shown = useRef(version);
  // Gone from the list (removed here or in another tab): nothing to reload, a request
  // would only get a 404 (issue #2, Gemini review 6).
  const [dropped, setDropped] = useState(false);
  useEffect(() => {
    if (version === shown.current) return;
    const before = shown.current;
    shown.current = version;
    if (version === null && before !== null) setDropped(true);
    else void mutate();
  }, [mutate, version]);
  const [dialog, setDialog] = useState<SourceDialog | null>(null);
  const [retrying, startRetry] = useTransition();

  function retry() {
    startRetry(async () => {
      const result = await callAction(
        () => retrySourceAction({ id }),
        "Couldn't retry, try again",
      );
      if (!result.ok) toast.error(result.error);
      // The view follows the list (above): its own reload now could get "queued" after
      // the list has already seen the source fail again, and keep showing that.
      await refreshList();
    });
  }

  function askAbout(topic: string) {
    try {
      // M2's chat input takes it (useChatDraft); until then it waits for it.
      setChatDraft(notebookId, topicPrompt(topic));
      toast.success("Saved for the chat", { description: topicPrompt(topic) });
    } catch {
      // Storage refused (a private window's quota): nothing to keep it in.
      toast.error("Couldn't keep the question");
    }
  }

  const gone = dropped || (error instanceof FetchError && error.status === 404);

  // The passage in the full text: found (highlighted, scrolled to) or not, per target.
  const scroller = useRef<HTMLDivElement>(null);
  const fullText = useRef<HTMLDivElement>(null);
  const [located, setLocated] = useState<{ target: PassageTarget; found: boolean }>();
  const markdown = data?.status === "ready" ? data.markdown : null;
  const settled = data !== undefined || gone;
  useEffect(() => {
    if (!target || !settled) return;
    // Rendered in this commit: the full text's text nodes are there.
    const root = markdown ? fullText.current : null;
    const match = root ? highlightPassage(root, target.passage) : null;
    setLocated({ target, found: match !== null });
    if (scroller.current) scrollToPassage(scroller.current, match?.range ?? null);
    return clearPassageHighlight;
  }, [target, settled, markdown]);
  const missing = target !== null && located?.target === target && !located.found;
  const page = target ? pageDisplay(target.page, target.pageLabel, target) : null;
  // A cited moment of a YouTube video opens the video there (no player here).
  const videoId =
    data?.kind === "url" ? youtubeVideoId(data.originalUrl ?? data.finalUrl ?? "") : null;
  const watchAt =
    videoId && target?.seconds != null ? youtubeWatchUrl(videoId, target.seconds) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="rounded-full"
          aria-label="Back to sources"
        >
          <ArrowLeft />
          Sources
        </Button>
        {page && (
          <p className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
            <Quote className="size-3.5 shrink-0" aria-hidden />
            <span className="sr-only">Cited passage, </span>
            {watchAt ? (
              <a
                href={watchAt}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="inline-flex min-w-0 items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
              >
                <span className="truncate">{page}</span>
                <span className="sr-only"> (watch on YouTube)</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden />
              </a>
            ) : (
              <span className="truncate">{page}</span>
            )}
          </p>
        )}
        {data && !gone && !readOnly && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="ml-auto rounded-full"
                aria-label={`Actions for ${data.title}`}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={isPending(data.status)}
                onSelect={() => setDialog("rename")}
              >
                <Pencil />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog("note")}>
                <NotebookPen />
                {data.note ? "Edit note" : "Add note"}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDialog("remove")}
              >
                <Trash2 />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {missing && (
          <section
            aria-label="Cited passage"
            className="mb-5 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 rounded-2xl border border-dashed p-4"
          >
            <p className="text-xs text-muted-foreground">
              The passage isn't in the current text.
            </p>
            <Markdown>{target.passage}</Markdown>
          </section>
        )}
        {gone ? (
          <p className="text-sm text-muted-foreground">This source no longer exists.</p>
        ) : error && !data ? (
          <p className="text-sm text-muted-foreground">
            Couldn't load the source.{" "}
            <button
              type="button"
              onClick={() => void mutate()}
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Try again
            </button>
          </p>
        ) : !data ? (
          <ViewSkeleton />
        ) : (
          <article
            aria-label={data.title}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5"
          >
            <header className="grid gap-2">
              <h3 className="text-lg leading-snug font-semibold break-words">
                {data.title}
              </h3>
              <Metadata source={data} />
              {data.note && (
                <p className="rounded-lg bg-muted px-3 py-2 text-xs whitespace-pre-line">
                  <span className="font-medium">Your note: </span>
                  {data.note}
                </p>
              )}
            </header>

            {isPending(data.status) && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" aria-hidden />
                Reading this source…
              </p>
            )}
            {data.status === "failed" && (
              <div className="flex items-start gap-2 rounded-xl border border-destructive/30 p-3 text-sm">
                <CircleAlert
                  className="mt-0.5 size-4 shrink-0 text-destructive"
                  aria-hidden
                />
                <p className="min-w-0 flex-1">
                  {data.error ?? "This source couldn't be read."}
                </p>
                {!readOnly && canRetry(data.error) && (
                  <Button variant="outline" size="xs" onClick={retry} disabled={retrying}>
                    <RotateCw />
                    Retry
                  </Button>
                )}
              </div>
            )}

            {data.summary && (
              <section
                aria-label="Source guide"
                className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 rounded-2xl bg-muted/70 p-4"
              >
                <h4 className="flex items-center gap-2 text-sm font-medium">
                  <Sparkles className="size-4 text-primary" aria-hidden />
                  Source guide
                </h4>
                {/* A model wrote it from the source: no links (security review). */}
                <Markdown links={false}>{data.summary}</Markdown>
                {data.topics.length > 0 && (
                  <ul aria-label="Topics" className="flex flex-wrap gap-2">
                    {data.topics.map((topic) => (
                      <li key={topic}>
                        {/* A topic asks the chat about it; an example has no chat. */}
                        {readOnly ? (
                          <span className="block rounded-full border bg-background px-3 py-1 text-xs">
                            {topic}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => askAbout(topic)}
                            className="rounded-full border bg-background px-3 py-1 text-xs transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                          >
                            {topic}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {data.status === "ready" && data.markdown && (
              <section
                aria-label="Full text"
                className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2"
              >
                <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  Full text
                </h4>
                <div ref={fullText}>
                  <Markdown>{data.markdown}</Markdown>
                </div>
              </section>
            )}
          </article>
        )}
      </div>

      {data && !readOnly && (
        <SourceDialogs
          source={data}
          open={dialog}
          onOpenChange={setDialog}
          onRemoved={onBack}
        />
      )}
    </div>
  );
}

// The passage's first line about a quarter down the view (scrolling the page to the panel
// first where the columns are stacked); to the top, where the note says it's missing.
function scrollToPassage(scroller: HTMLElement, range: Range | null) {
  const behavior: ScrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)")
    .matches
    ? "instant"
    : "smooth";
  scroller.scrollIntoView({ block: "nearest", behavior });
  if (!range) {
    scroller.scrollTo({ top: 0, behavior });
    return;
  }
  const box = scroller.getBoundingClientRect();
  const top = range.getBoundingClientRect().top;
  scroller.scrollTo({
    top: scroller.scrollTop + top - box.top - box.height / 4,
    behavior,
  });
}

// A published date is a day without a time zone: that day wherever the reader is.
function formatDay(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function Metadata({ source }: { source: SourceDetail }) {
  const kind = iconKind(source);
  const link =
    source.kind === "url" ? safeHref(source.finalUrl ?? source.originalUrl ?? "") : null;
  const items: { label: string; value: ReactNode }[] = [];
  if (source.site || link) {
    items.push({
      label: "Site",
      value: link ? (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="inline-flex max-w-full items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
        >
          <span className="truncate">{source.site ?? new URL(link).host}</span>
          <ExternalLink className="size-3 shrink-0" aria-hidden />
        </a>
      ) : (
        source.site
      ),
    });
  }
  if (source.author) {
    items.push({
      label: kind === "youtube" ? "Channel" : "Author",
      value: source.author,
    });
  }
  if (source.publishedDate) {
    items.push({ label: "Published", value: formatDay(source.publishedDate) });
  }
  if (source.pageCount) {
    items.push({
      label: "Pages",
      value: String(source.pageCount),
    });
  }
  items.push({
    label: "Type",
    value: (
      <span className="inline-flex items-center gap-1.5">
        <SourceIcon source={source} className="size-3.5" />
        {TYPE_LABELS[kind]}
      </span>
    ),
  });
  if (source.kind === "file") {
    items.push({
      label: "File",
      value: (
        <a
          href={`/api/files/${source.id}`}
          download
          className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
        >
          <Download className="size-3.5" aria-hidden />
          Download
        </a>
      ),
    });
  }

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
      {items.map(({ label, value }) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ViewSkeleton() {
  return (
    <div className="grid gap-3" aria-label="Loading the source">
      <Skeleton className="h-6 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-28 w-full rounded-2xl" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
    </div>
  );
}
