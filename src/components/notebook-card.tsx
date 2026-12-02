"use client";

import { Ellipsis, Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState, useTransition, type FormEvent } from "react";
import { toast } from "sonner";

import { deleteNotebookAction, renameNotebookAction } from "@/app/actions/notebooks";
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { callAction } from "@/lib/call-action";

export type NotebookCardData = {
  id: string;
  title: string;
  emoji: string;
  // Formatted on the server: the same text on both sides of hydration.
  date: string;
  sourceCount: number;
};

// An example (`example`): read-only for the user, so no menu; marked as an example.
export function NotebookCard({
  notebook,
  example = false,
}: {
  notebook: NotebookCardData;
  example?: boolean;
}) {
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);

  return (
    <div className="group relative">
      {example && (
        <span className="pointer-events-none absolute top-3 right-3 rounded-full border bg-background px-2 py-0.5 text-xs text-muted-foreground">
          Example
        </span>
      )}
      <Link
        href={`/notebooks/${notebook.id}`}
        className="flex h-44 flex-col rounded-2xl border bg-card p-4 transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span className="text-4xl leading-none" aria-hidden="true">
          {notebook.emoji}
        </span>
        <span className="mt-auto line-clamp-2 text-lg leading-snug font-medium break-words">
          {notebook.title}
        </span>
        <span className="mt-1 text-xs text-muted-foreground">
          {notebook.date} · {notebook.sourceCount}{" "}
          {notebook.sourceCount === 1 ? "source" : "sources"}
        </span>
      </Link>

      {/* Outside the link: a button inside an <a> is invalid and would navigate. Not
          modal, so the dialog it opens gets the focus and pointer events cleanly. */}
      {!example && (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="absolute top-2 right-2 rounded-full"
                aria-label={`Actions for ${notebook.title}`}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setDialog("rename")}>
                <Pencil />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDialog("delete")}
              >
                <Trash2 />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <RenameDialog
            notebook={notebook}
            open={dialog === "rename"}
            onOpenChange={(open) => setDialog(open ? "rename" : null)}
          />
          <DeleteDialog
            notebook={notebook}
            open={dialog === "delete"}
            onOpenChange={(open) => setDialog(open ? "delete" : null)}
          />
        </>
      )}
    </div>
  );
}

type DialogProps = {
  notebook: NotebookCardData;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

function RenameDialog({ notebook, open, onOpenChange }: DialogProps) {
  const [isPending, startTransition] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get("title") ?? "");
    startTransition(async () => {
      const result = await callAction(() =>
        renameNotebookAction({ id: notebook.id, title }),
      );
      if (!result.ok) {
        toast.error(result.error);
        // Deleted meanwhile (another tab): the action refreshed home, so the card goes;
        // otherwise the dialog stays for another try.
        if ("notFound" in result && result.notFound) onOpenChange(false);
        return;
      }
      onOpenChange(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename notebook</DialogTitle>
            <DialogDescription className="sr-only">
              Give the notebook a new title.
            </DialogDescription>
          </DialogHeader>
          {/* Keyed by open: each opening starts from the current title. Focused by the
              dialog on open (Radix: the first focusable element), no autoFocus needed. */}
          <Input
            key={String(open)}
            name="title"
            defaultValue={notebook.title}
            aria-label="Title"
            maxLength={200}
            required
          />
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={isPending}>
              {isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ notebook, open, onOpenChange }: DialogProps) {
  const [isPending, startTransition] = useTransition();

  function confirm() {
    startTransition(async () => {
      const result = await callAction(
        () => deleteNotebookAction({ id: notebook.id }),
        "Couldn't delete, try again",
      );
      if (!result.ok) {
        toast.error(result.error);
        // Already gone (another tab): the action refreshed home, so the card goes too.
        if ("notFound" in result && result.notFound) onOpenChange(false);
        return;
      }
      onOpenChange(false);
      toast.success(`Deleted "${notebook.title}"`);
    });
  }

  return (
    // An alert dialog, as every delete confirmation (issue #5).
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete notebook?</AlertDialogTitle>
          <AlertDialogDescription>
            “{notebook.title}” and everything in it will be deleted. This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={isPending} onClick={confirm}>
            {isPending ? "Deleting…" : "Delete"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
