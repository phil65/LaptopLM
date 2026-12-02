"use client";

import {
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  LoaderCircle,
  Pin,
  RotateCcw,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { saveAnswerAsNoteAction } from "@/app/actions/notes";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { pageDisplay } from "@/lib/citation-place";

import { useWorkspace } from "../sources/workspace";
import { AnswerMarkdown } from "./answer-markdown";
import { answerCopyText } from "./copy-text";
import {
  canSave,
  chipCitations,
  answerText,
  linksChecked,
  messageText,
  searchQueries,
  searchSteps,
  type ChatUIMessage,
  type SearchStep,
} from "./messages";

// The conversation's pieces: a question (the user's text, plain), an answer (its search
// steps, its Markdown with citation chips, "Save to note" once it's finished), the
// waiting row and the error row.

export function Question({ message }: { message: ChatUIMessage }) {
  return (
    <article aria-label="Question" className="flex justify-end">
      <p className="max-w-[85%] rounded-3xl rounded-br-lg bg-muted px-4 py-2.5 text-[15px] leading-6 break-words whitespace-pre-wrap">
        {messageText(message)}
      </p>
    </article>
  );
}

export function Answer({
  message,
  writing,
}: {
  message: ChatUIMessage;
  // This answer is the one streaming right now.
  writing: boolean;
}) {
  const citations = useMemo(() => chipCitations(message), [message]);
  const steps = useMemo(() => searchSteps(message, { writing }), [message, writing]);
  // An example's answers aren't saved to its notes (the server refuses it).
  const { readOnly } = useWorkspace();
  const text = answerText(message);
  return (
    <article
      aria-label="Answer"
      aria-busy={writing || undefined}
      className="grid grid-cols-1 gap-2"
    >
      {steps.length > 0 && <SearchSteps steps={steps} />}
      {text.trim() !== "" && (
        <AnswerMarkdown
          className="text-[15px] leading-7"
          citations={citations}
          links={linksChecked(message)}
        >
          {text}
        </AnswerMarkdown>
      )}
      {writing && text.trim() === "" && <Waiting label="Writing the answer…" />}
      {canSave(message, { writing }) && (
        <AnswerActions
          messageId={message.id}
          copyText={() => answerCopyText(text, citations)}
          canSave={!readOnly}
        />
      )}
    </article>
  );
}

export function Waiting({ label }: { label: string }) {
  return (
    <output className="flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      {label}
    </output>
  );
}

function stepLabel(step: SearchStep): string {
  if (step.state === "running") return "searching…";
  if (step.state === "failed") return "not searched";
  if (step.state === "stopped") return "stopped";
  return step.count === 1 ? "1 passage" : `${step.count} passages`;
}

// One row for the answer's searches, folded: what it searched for and how much it found;
// open, each search with the passages it found.
function SearchSteps({ steps }: { steps: SearchStep[] }) {
  const running = steps.some((step) => step.state === "running");
  const found = steps.reduce((sum, step) => sum + (step.count ?? 0), 0);
  const queries = searchQueries(steps.map((step) => step.query));
  return (
    <details className="group rounded-2xl border bg-background/60 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-2xl px-3 py-2 text-muted-foreground select-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        {running ? (
          <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden />
        ) : (
          <Search className="size-4 shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate">
          {running ? "Searching" : "Searched"}: {queries}
        </span>
        <span className="shrink-0 text-xs tabular-nums">
          {found === 1 ? "1 passage" : `${found} passages`}
        </span>
        <ChevronRight
          className="size-4 shrink-0 transition-transform group-open:rotate-90"
          aria-hidden
        />
      </summary>
      <ol className="grid grid-cols-1 gap-2 border-t px-3 py-2">
        {steps.map((step) => (
          <li key={step.id} className="grid grid-cols-1 gap-1">
            <p className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 break-words">{searchQueries([step.query])}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {stepLabel(step)}
              </span>
            </p>
            {step.passages.length > 0 && (
              <ul className="grid grid-cols-1 gap-0.5 text-xs text-muted-foreground">
                {step.passages.map((passage) => {
                  const where = pageDisplay(passage.page, passage.pageLabel, passage);
                  return (
                    <li key={passage.n} className="flex gap-2">
                      <span className="w-5 shrink-0 text-right tabular-nums">
                        {passage.n}
                      </span>
                      <span className="min-w-0 truncate">
                        {passage.sourceTitle}
                        {where && ` · ${where}`}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

function AnswerActions({
  messageId,
  copyText,
  canSave: saveable,
}: {
  messageId: string;
  copyText: () => string;
  canSave: boolean;
}) {
  const { notebookId, mutate } = useWorkspace();
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(copyText());
    } catch {
      // Not allowed (an insecure origin, a denied permission).
      toast.error("Couldn't copy the answer");
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }
  async function save() {
    setSaving(true);
    const result = await callAction(() =>
      saveAnswerAsNoteAction({ notebookId, messageId }),
    );
    setSaving(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success("Saved to notes");
    // The notes list is the panel's data.
    void mutate();
  }
  return (
    <div className="-ml-2 flex">
      <Button
        variant="ghost"
        size="sm"
        className="rounded-full text-muted-foreground"
        onClick={() => void copy()}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </Button>
      {saveable && (
        <Button
          variant="ghost"
          size="sm"
          className="rounded-full text-muted-foreground"
          disabled={saving}
          onClick={save}
        >
          <Pin aria-hidden />
          Save to note
        </Button>
      )}
    </div>
  );
}

export function AnswerError({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm"
    >
      <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0 flex-1">{text}</span>
      <Button variant="outline" size="sm" className="rounded-full" onClick={onRetry}>
        <RotateCcw aria-hidden />
        Try again
      </Button>
    </div>
  );
}
