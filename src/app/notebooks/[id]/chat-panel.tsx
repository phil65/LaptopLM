"use client";

import { CornerDownRight, LoaderCircle, MessageSquare } from "lucide-react";

import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { isPending } from "./sources/data";
import { useWorkspace } from "./sources/workspace";

// The middle column until M2 brings the chat: the notebook summary (model output, so
// through <Markdown>) and the suggested questions, shown but not yet sent.
export function ChatPanel() {
  const { data } = useWorkspace();
  const { notebook, sources } = data;

  return (
    <section
      aria-label="Chat"
      className="flex min-h-64 min-w-0 flex-col rounded-3xl border bg-card lg:min-h-0"
    >
      <h2 className="border-b px-5 py-3 text-sm font-medium">Chat</h2>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-2xl gap-6 px-5 py-6 sm:px-8">
          <Summary
            status={notebook.summaryStatus}
            summary={notebook.summary}
            hasSources={sources.length > 0}
            reading={sources.some((source) => isPending(source.status))}
          />
          {notebook.summaryStatus === "ready" &&
            notebook.suggestedQuestions.length > 0 && (
              <SuggestedQuestions questions={notebook.suggestedQuestions} />
            )}
        </div>
      </div>
    </section>
  );
}

function Summary({
  status,
  summary,
  hasSources,
  reading,
}: {
  status: "none" | "pending" | "ready" | "failed";
  summary: string | null;
  hasSources: boolean;
  reading: boolean;
}) {
  const { openAdd } = useWorkspace();

  if (status === "pending") {
    return (
      <div
        className="grid gap-3"
        aria-busy="true"
        aria-label="Writing the notebook summary"
      >
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          Writing the notebook summary…
        </p>
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (status === "ready" && summary) {
    return (
      <article aria-label="Notebook summary">
        <Markdown className="text-[15px] leading-7">{summary}</Markdown>
      </article>
    );
  }
  if (status === "failed") {
    return (
      <p className="text-sm text-muted-foreground">
        The notebook summary couldn't be written. It's tried again when the sources
        change.
      </p>
    );
  }
  if (reading) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Reading your sources…
      </p>
    );
  }
  if (hasSources) {
    return (
      <p className="text-sm text-muted-foreground">
        None of the sources could be read yet. Retry them, or add others.
      </p>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3 py-10 text-center">
      <MessageSquare className="size-8 text-muted-foreground" strokeWidth={1.5} />
      <p className="font-medium">Add a source to get started</p>
      <p className="max-w-sm text-sm text-muted-foreground">
        Once your sources are read, a summary of the notebook and questions to ask appear
        here.
      </p>
      <Button variant="outline" className="rounded-full" onClick={() => openAdd()}>
        Add sources
      </Button>
    </div>
  );
}

function SuggestedQuestions({ questions }: { questions: string[] }) {
  return (
    <section aria-label="Suggested questions" className="grid gap-2">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Suggested questions
      </h3>
      <ul className="grid gap-2 xl:grid-cols-3">
        {questions.map((question) => (
          <li key={question} className="flex">
            <Tooltip>
              <TooltipTrigger asChild>
                {/* aria-disabled, not disabled: a disabled button gets no hover or focus,
                    so the tooltip would never show. */}
                <button
                  type="button"
                  aria-disabled="true"
                  className="flex w-full cursor-default items-start gap-2 rounded-2xl border bg-background p-3 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  <CornerDownRight
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span>{question}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>Chat comes next</TooltipContent>
            </Tooltip>
          </li>
        ))}
      </ul>
    </section>
  );
}
