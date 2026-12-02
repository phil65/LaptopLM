"use client";

import { CircleAlert, Ellipsis, Pencil, RotateCw, Trash2 } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import {
  age,
  isActive,
  sourcesText,
  statusText,
  type StudioOutputListEntry,
} from "./data";
import { LOOKS, TypeIcon } from "./output-types";

// The outputs under the tiles, newest first: each row opens its output; its line says
// what it is (or how far it got, or why it failed, with Retry); its menu renames
// (once it's done: its job names it) and deletes (confirmed). Rows are list items in the
// list "Studio outputs", their button named by the title.

export type OutputActions = {
  onOpen: (id: string) => void;
  onRetry: (entry: StudioOutputListEntry) => void;
  // Resolve true when done (the dialog closes), false to keep the dialog open.
  onRename: (entry: StudioOutputListEntry, title: string) => Promise<boolean>;
  onDelete: (entry: StudioOutputListEntry) => Promise<boolean>;
  retrying: ReadonlySet<string>;
  // An example's: opened only, no Retry and no menu.
  readOnly?: boolean;
};

export function OutputList({
  entries,
  now,
  ...actions
}: OutputActions & { entries: readonly StudioOutputListEntry[]; now: Date | null }) {
  return (
    <ul aria-label="Studio outputs" className="grid gap-0.5">
      {entries.map((entry) => (
        <OutputRow key={entry.id} entry={entry} now={now} {...actions} />
      ))}
    </ul>
  );
}

type OpenDialog = "rename" | "delete" | null;

function OutputRow({
  entry,
  now,
  onOpen,
  onRetry,
  onRename,
  onDelete,
  retrying,
  readOnly = false,
}: OutputActions & { entry: StudioOutputListEntry; now: Date | null }) {
  const describedBy = useId();
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const active = isActive(entry.status);
  const failed = entry.status === "failed";
  const look = LOOKS[entry.type];
  const line =
    entry.status === "ready"
      ? [
          look.label,
          sourcesText(entry.sourceIds.length),
          ...(now ? [age(entry.createdAt, now)] : []),
        ].join(" · ")
      : statusText(entry);

  return (
    <li className="group/row rounded-xl hover:bg-muted/60 has-focus-visible:bg-muted/60">
      <div className="flex min-h-12 items-center gap-1 pl-1">
        <button
          type="button"
          onClick={() => onOpen(entry.id)}
          aria-describedby={describedBy}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pl-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <span className="relative">
            <TypeIcon kind={entry.type} className={cn(active && "animate-pulse")} />
            {failed && (
              <CircleAlert
                className="absolute -right-1 -bottom-1 size-3.5 rounded-full bg-card text-destructive"
                aria-hidden
              />
            )}
          </span>
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-sm">{entry.title}</span>
            {/* Read as the button's description (below), not its name: the name is the title. */}
            <span
              aria-hidden
              className={cn(
                "truncate text-xs text-muted-foreground",
                failed && "text-destructive",
              )}
            >
              {line}
            </span>
          </span>
        </button>
        <span id={describedBy} className="sr-only">
          {failed ? `Failed: ${line}` : line}
        </span>
        {failed && !readOnly && (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            disabled={retrying.has(entry.id)}
            onClick={() => onRetry(entry)}
            aria-label={`Retry ${entry.title}`}
          >
            <RotateCw aria-hidden />
            Retry
          </Button>
        )}
        {!readOnly && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="mr-1 shrink-0 rounded-full opacity-100 sm:opacity-0 sm:group-hover/row:opacity-100 sm:focus-visible:opacity-100 sm:data-[state=open]:opacity-100"
                aria-label={`Actions for ${entry.title}`}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={active} onSelect={() => setDialog("rename")}>
                <Pencil />
                Rename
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
      </div>
      <RenameDialog
        entry={entry}
        open={dialog === "rename"}
        onOpenChange={(open) => setDialog(open ? "rename" : null)}
        onRename={onRename}
      />
      <DeleteDialog
        entry={entry}
        open={dialog === "delete"}
        onOpenChange={(open) => setDialog(open ? "delete" : null)}
        onDelete={onDelete}
      />
    </li>
  );
}

function RenameDialog({
  entry,
  open,
  onOpenChange,
  onRename,
}: {
  entry: StudioOutputListEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: OutputActions["onRename"];
}) {
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const title = String(new FormData(event.currentTarget).get("title") ?? "");
    setSaving(true);
    try {
      if (await onRename(entry, title)) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    // Not closed while saving: the answer closes it (review 3.5).
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
    >
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename</DialogTitle>
            <DialogDescription className="sr-only">
              Give “{entry.title}” a new title.
            </DialogDescription>
          </DialogHeader>
          <Input
            key={String(open)}
            name="title"
            defaultValue={entry.title}
            aria-label="Title"
            maxLength={200}
            required
            readOnly={saving}
          />
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={saving}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  entry,
  open,
  onOpenChange,
  onDelete,
}: {
  entry: StudioOutputListEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: OutputActions["onDelete"];
}) {
  const [deleting, setDeleting] = useState(false);

  async function confirm() {
    if (deleting) return;
    setDeleting(true);
    try {
      if (await onDelete(entry)) onOpenChange(false);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!deleting) onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Delete {LOOKS[entry.type].label.toLowerCase()}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            “{entry.title}” will be deleted from this notebook
            {isActive(entry.status) && ", and making it stops"}. This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={deleting}
            onClick={() => void confirm()}
          >
            {deleting ? "Deleting…" : "Delete"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
