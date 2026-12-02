"use client";

import {
  CircleAlert,
  Ellipsis,
  FileText,
  LoaderCircle,
  NotebookPen,
  Pencil,
  RotateCw,
  Trash2,
} from "lucide-react";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";

import {
  retrySourceAction,
  setAllSourcesSelectedAction,
  setSourceSelectedAction,
} from "@/app/actions/sources";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/empty-state";
import { callAction } from "@/lib/call-action";
import { canRetry } from "@/lib/sources/errors";
import { cn } from "@/lib/utils";

import {
  iconKind,
  isPending,
  selectionSummary,
  TYPE_LABELS,
  withAllSelected,
  type SourceItem,
} from "./data";
import { NotesGroup } from "./note-list";
import { SourceDialogs, type SourceDialog } from "./source-dialogs";
import { SourceIcon } from "./source-icon";
import { useWorkspace } from "./workspace";

export function SourceList({
  onOpen,
  onOpenNote,
}: {
  onOpen: (id: string) => void;
  onOpenNote: (id: string) => void;
}) {
  const { data, openAdd, readOnly } = useWorkspace();
  const { sources, notes } = data;

  // An example has nothing to add here.
  if (readOnly && sources.length === 0 && notes.length === 0) {
    return (
      <p className="px-5 py-4 text-sm text-muted-foreground">
        This example has no sources yet.
      </p>
    );
  }
  if (sources.length === 0 && notes.length === 0) {
    return (
      <EmptyState
        icon={FileText}
        title="Saved sources appear here"
        className="flex-1 justify-center"
      >
        Add PDFs, Office files, images, websites or text. Drop files here or{" "}
        <button
          type="button"
          onClick={() => openAdd()}
          className="font-medium text-primary underline-offset-4 hover:underline"
        >
          add a source
        </button>
        . Notes you write or save from the chat appear here too.
      </EmptyState>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SelectAll />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {notes.length > 0 && <NotesGroup notes={notes} onOpen={onOpenNote} />}
        {sources.length > 0 ? (
          // Set off from the notes above it, as one list in two groups.
          <ul
            aria-label="Sources"
            className={cn(notes.length > 0 && "mt-1 border-t pt-1")}
          >
            {sources.map((source) => (
              <SourceRow
                key={source.id}
                source={source}
                onOpen={() => onOpen(source.id)}
              />
            ))}
          </ul>
        ) : readOnly ? null : (
          <p className="px-3 py-4 text-sm text-muted-foreground">
            No sources yet.{" "}
            <button
              type="button"
              onClick={() => openAdd()}
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Add a source
            </button>{" "}
            to chat with it.
          </p>
        )}
      </div>
    </div>
  );
}

function SelectAll() {
  const { data, notebookId, readOnly, saveSelection: select } = useWorkspace();
  const id = useId();
  // Only ready sources are searched, so only they count; "select all" sets every source
  // (notes keep their own boxes), so one that becomes ready later follows the choice
  // (data.ts).
  const { ready, selected, checked } = selectionSummary(data);

  function toggle() {
    const next = checked !== true;
    void select(
      (current) => withAllSelected(current, next),
      () => setAllSourcesSelectedAction({ notebookId, selected: next }),
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 py-1 pr-2 pl-4 text-sm text-muted-foreground">
      <span className="min-w-0 truncate">
        {ready === 0
          ? "None ready yet"
          : `${selected} of ${ready} ${ready === 1 ? "source" : "sources"} selected`}
      </span>
      <div className="flex shrink-0 items-center gap-2">
        <Label htmlFor={id} className="cursor-pointer font-normal whitespace-nowrap">
          Select all
        </Label>
        {/* In a box like the rows' own, so the checkboxes line up. */}
        <div className="flex size-9 items-center justify-center">
          <Checkbox
            id={id}
            checked={checked}
            onCheckedChange={toggle}
            disabled={readOnly}
          />
        </div>
      </div>
    </div>
  );
}

function SourceRow({ source, onOpen }: { source: SourceItem; onOpen: () => void }) {
  const { mutate, readOnly, saveSelection: select } = useWorkspace();
  const [dialog, setDialog] = useState<SourceDialog | null>(null);
  const [retrying, startRetry] = useTransition();
  const describedBy = useId();
  const pending = isPending(source.status);
  const failed = source.status === "failed";

  function toggle(selected: boolean) {
    void select(
      (data) => ({
        ...data,
        sources: data.sources.map((item) =>
          item.id === source.id ? { ...item, selected } : item,
        ),
      }),
      () => setSourceSelectedAction({ id: source.id, selected }),
    );
  }

  function retry() {
    startRetry(async () => {
      const result = await callAction(
        () => retrySourceAction({ id: source.id }),
        "Couldn't retry, try again",
      );
      if (!result.ok) toast.error(result.error);
      await mutate();
    });
  }

  return (
    <li className="group/row rounded-xl hover:bg-muted/60 has-focus-visible:bg-muted/60">
      <div className="flex min-h-11 items-center gap-1 pl-2">
        {/* Named by its title; what it is and its state are its description. */}
        <button
          type="button"
          onClick={onOpen}
          aria-describedby={describedBy}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pl-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {pending ? (
            <LoaderCircle
              className="size-4 shrink-0 animate-spin text-muted-foreground"
              aria-hidden
            />
          ) : failed ? (
            <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
          ) : (
            <SourceIcon source={source} />
          )}
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-sm">{source.title}</span>
            {source.site && (
              <span className="truncate text-xs text-muted-foreground">
                {source.site}
              </span>
            )}
          </span>
        </button>
        <span id={describedBy} className="sr-only">
          {TYPE_LABELS[iconKind(source)]}
          {source.status === "queued" && ", queued"}
          {source.status === "processing" && ", processing"}
          {failed && ", failed"}
        </span>
        {!readOnly && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="shrink-0 rounded-full opacity-100 sm:opacity-0 sm:group-hover/row:opacity-100 sm:focus-visible:opacity-100 sm:data-[state=open]:opacity-100"
                aria-label={`Actions for ${source.title}`}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* The job may still name it from its page (src/lib/sources/queries.ts,
                renameSource). */}
              <DropdownMenuItem disabled={pending} onSelect={() => setDialog("rename")}>
                <Pencil />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog("note")}>
                <NotebookPen />
                {source.note ? "Edit note" : "Add note"}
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
        <div className="flex size-9 shrink-0 items-center justify-center">
          {/* A failed source is never searched: shown unticked, whatever it's set to
            (it's ticked again as it was once a retry reads it). */}
          <Checkbox
            checked={source.selected && !failed}
            onCheckedChange={(checked) => toggle(checked === true)}
            disabled={readOnly || source.status !== "ready"}
            aria-label={`Use ${source.title}`}
          />
        </div>
      </div>
      {failed && (
        <div className="flex items-start gap-2 pr-2 pb-2 pl-10">
          <p className="min-w-0 flex-1 text-xs text-destructive">
            {source.error ?? "This source couldn't be read."}
          </p>
          {/* A private address never works: no Retry (exploration F13). */}
          {!readOnly && canRetry(source.error) && (
            <Button
              variant="outline"
              size="xs"
              onClick={retry}
              disabled={retrying}
              aria-label={`Retry ${source.title}`}
            >
              <RotateCw />
              Retry
            </Button>
          )}
        </div>
      )}
      {!readOnly && (
        <SourceDialogs source={source} open={dialog} onOpenChange={setDialog} />
      )}
    </li>
  );
}
