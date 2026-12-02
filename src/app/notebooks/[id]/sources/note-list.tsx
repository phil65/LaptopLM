"use client";

import {
  CalendarClock,
  ChevronDown,
  CircleAlert,
  Download,
  Ellipsis,
  FileText,
  GraduationCap,
  LoaderCircle,
  MessageCircleQuestion,
  MessageSquareText,
  Pencil,
  RotateCw,
  ScrollText,
  StickyNote,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";

import { retrySourceAction, setSourceSelectedAction } from "@/app/actions/sources";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

import {
  noteKindLabel,
  noteMarkdownUrl,
  notesMarkdownUrl,
  noteState,
  type NoteItem,
} from "./data";
import { NoteDialogs, type NoteDialog } from "./note-dialogs";
import { useWorkspace } from "./workspace";

// The notes, grouped at the top of the sources list as NotebookLM's "Notes": collapsible,
// each with what made it, its state and a checkbox that selects its source for the chat
// and the studio like a source's.

const STUDIO_ICONS: Record<string, LucideIcon> = {
  faq: MessageCircleQuestion,
  study_guide: GraduationCap,
  briefing: FileText,
  timeline: CalendarClock,
};

export function NoteIcon({
  note,
  className,
}: {
  note: Pick<NoteItem, "kind" | "studioType">;
  className?: string;
}) {
  const { icon: Icon, tone } =
    note.kind === "manual"
      ? { icon: StickyNote, tone: "text-amber-600 dark:text-amber-400" }
      : note.kind === "saved_answer"
        ? { icon: MessageSquareText, tone: "text-sky-600 dark:text-sky-400" }
        : {
            icon: STUDIO_ICONS[note.studioType ?? ""] ?? ScrollText,
            tone: "text-emerald-600 dark:text-emerald-400",
          };
  return <Icon className={cn("size-4 shrink-0", tone, className)} aria-hidden />;
}

export function NotesGroup({
  notes,
  onOpen,
}: {
  notes: NoteItem[];
  onOpen: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  const { notebookId } = useWorkspace();

  return (
    <div className="pb-1">
      <div className="flex items-center gap-1">
        <h3 className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded(!expanded)}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <ChevronDown
              className={cn("size-4 transition-transform", !expanded && "-rotate-90")}
              aria-hidden
            />
            Notes
            <span className="font-normal tabular-nums">{notes.length}</span>
          </button>
        </h3>
        {/* A file download: the browser saves it, the page stays. */}
        <Button
          variant="ghost"
          size="icon-sm"
          className="shrink-0 rounded-full text-muted-foreground"
          asChild
        >
          <a
            href={notesMarkdownUrl(notebookId)}
            download
            aria-label="Export all notes"
            title="Export all notes"
          >
            <Download />
          </a>
        </Button>
      </div>
      <ul id={listId} aria-label="Notes" hidden={!expanded}>
        {notes.map((note) => (
          <NoteRow key={note.id} note={note} onOpen={() => onOpen(note.id)} />
        ))}
      </ul>
    </div>
  );
}

function NoteRow({ note, onOpen }: { note: NoteItem; onOpen: () => void }) {
  const { mutate, readOnly, saveSelection: select } = useWorkspace();
  const [dialog, setDialog] = useState<NoteDialog | null>(null);
  const [retrying, startRetry] = useTransition();
  const describedBy = useId();
  const state = noteState(note);
  const busy = state === "writing" || state === "indexing";
  const failed = state === "write-failed" || state === "index-failed";
  const label = noteKindLabel(note);
  const sourceId = note.sourceId;

  function toggle(selected: boolean) {
    if (!sourceId) return;
    void select(
      (data) => ({
        ...data,
        notes: data.notes.map((item) =>
          item.id === note.id ? { ...item, selected } : item,
        ),
      }),
      () => setSourceSelectedAction({ id: sourceId, selected }),
    );
  }

  // Indexing failed: its source goes back to the queue, as a source's retry.
  function retry() {
    if (!sourceId) return;
    startRetry(async () => {
      const result = await callAction(
        () => retrySourceAction({ id: sourceId }),
        "Couldn't retry, try again",
      );
      if (!result.ok) toast.error(result.error);
      await mutate();
    });
  }

  return (
    <li className="group/row rounded-xl hover:bg-muted/60 has-focus-visible:bg-muted/60">
      <div className="flex min-h-11 items-center gap-1 pl-2">
        <button
          type="button"
          onClick={onOpen}
          aria-describedby={describedBy}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pl-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {busy ? (
            <LoaderCircle
              className="size-4 shrink-0 animate-spin text-muted-foreground"
              aria-hidden
            />
          ) : failed ? (
            <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
          ) : (
            <NoteIcon note={note} />
          )}
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-sm">{note.title}</span>
            {(note.kind !== "manual" || state === "writing") && (
              <span className="truncate text-xs text-muted-foreground">
                {state === "writing" ? `${label} · Writing…` : label}
              </span>
            )}
          </span>
        </button>
        <span id={describedBy} className="sr-only">
          {note.kind === "studio" ? `${label}, studio` : label}
          {state === "writing" && ", being written"}
          {state === "indexing" && ", indexing"}
          {failed && ", failed"}
        </span>
        {!readOnly && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="shrink-0 rounded-full opacity-100 sm:opacity-0 sm:group-hover/row:opacity-100 sm:focus-visible:opacity-100 sm:data-[state=open]:opacity-100"
                aria-label={`Actions for ${note.title}`}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {/* The server takes no changes to a studio note before it's written. */}
              <DropdownMenuItem
                disabled={note.status !== "ready"}
                onSelect={() => setDialog("rename")}
              >
                <Pencil />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem disabled={note.status !== "ready"} asChild>
                <a href={noteMarkdownUrl(note.id)} download>
                  <Download />
                  Export as Markdown
                </a>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDialog("delete")}
              >
                <Trash2 />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <div className="flex size-9 shrink-0 items-center justify-center">
          <Checkbox
            checked={note.selected === true}
            onCheckedChange={(checked) => toggle(checked === true)}
            disabled={readOnly || state !== "ready"}
            aria-label={`Use ${note.title}`}
          />
        </div>
      </div>
      {failed && (
        <div className="flex items-start gap-2 pr-2 pb-2 pl-10">
          <p className="min-w-0 flex-1 text-xs text-destructive">
            {state === "write-failed"
              ? "This note couldn't be written. Delete it and try again."
              : (note.error ?? "This note couldn't be indexed.")}
          </p>
          {state === "index-failed" && !readOnly && (
            <Button
              variant="outline"
              size="xs"
              onClick={retry}
              disabled={retrying}
              aria-label={`Retry ${note.title}`}
            >
              <RotateCw />
              Retry
            </Button>
          )}
        </div>
      )}
      {!readOnly && <NoteDialogs note={note} open={dialog} onOpenChange={setDialog} />}
    </li>
  );
}
