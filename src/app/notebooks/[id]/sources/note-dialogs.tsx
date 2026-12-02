"use client";

import { useTransition, type FormEvent } from "react";
import { toast } from "sonner";

import {
  deleteNoteAction,
  updateNoteAction,
  type NoteActionResult,
} from "@/app/actions/notes";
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
import { Input } from "@/components/ui/input";
import { callAction } from "@/lib/call-action";

import { useWorkspace } from "./workspace";

// A note's menu dialogs: rename, delete (confirmed). As the sources' (./source-dialogs.tsx).

export type NoteDialog = "rename" | "delete";

type Props = {
  note: { id: string; title: string };
  open: NoteDialog | null;
  onOpenChange: (open: NoteDialog | null) => void;
  // Renamed: the open view shows the new title.
  onRenamed?: () => void;
  // About to delete: the editor stops saving, so no save reaches the note after it; and
  // goes on if the note couldn't be deleted.
  onDeleting?: () => void;
  onDeleteFailed?: () => void;
  onDeleted?: () => void;
};

type Change = {
  action: () => Promise<NoteActionResult>;
  // Done, or the note is gone (deleted meanwhile, in another tab).
  close: () => void;
  saved?: () => void;
  // Refused or failed, the note still there.
  refused?: () => void;
  failed?: string;
};

function useNoteChange() {
  const { mutate } = useWorkspace();
  const [isPending, startTransition] = useTransition();
  function run({ action, close, saved, refused, failed }: Change) {
    startTransition(async () => {
      const result = await callAction(action, failed);
      await mutate();
      if (!result.ok) {
        toast.error(result.error);
        if ("notFound" in result && result.notFound) close();
        else refused?.();
        return;
      }
      close();
      saved?.();
    });
  }
  return { isPending, run };
}

export function NoteDialogs(props: Props) {
  return (
    <>
      <RenameDialog {...props} />
      <DeleteDialog {...props} />
    </>
  );
}

function RenameDialog({ note, open, onOpenChange, onRenamed }: Props) {
  const { isPending, run } = useNoteChange();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get("title") ?? "");
    run({
      action: () => updateNoteAction({ id: note.id, title }),
      close: () => onOpenChange(null),
      saved: onRenamed,
    });
  }

  return (
    <Dialog
      open={open === "rename"}
      onOpenChange={(next) => onOpenChange(next ? "rename" : null)}
    >
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename note</DialogTitle>
            <DialogDescription className="sr-only">
              Give the note a new title.
            </DialogDescription>
          </DialogHeader>
          <Input
            key={String(open)}
            name="title"
            defaultValue={note.title}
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

function DeleteDialog({
  note,
  open,
  onOpenChange,
  onDeleting,
  onDeleteFailed,
  onDeleted,
}: Props) {
  const { isPending, run } = useNoteChange();

  function confirm() {
    onDeleting?.();
    run({
      action: () => deleteNoteAction({ id: note.id }),
      // Gone either way: an open note goes back to the list.
      close: () => {
        onOpenChange(null);
        onDeleted?.();
      },
      saved: () => toast.success(`Deleted “${note.title}”`),
      refused: onDeleteFailed,
      failed: "Couldn't delete, try again",
    });
  }

  return (
    <AlertDialog
      open={open === "delete"}
      onOpenChange={(next) => onOpenChange(next ? "delete" : null)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete note?</AlertDialogTitle>
          <AlertDialogDescription>
            “{note.title}” will be deleted from this notebook. This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {/* Not while deleting: the editor has stopped saving until the outcome. */}
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={isPending} onClick={confirm}>
            {isPending ? "Deleting…" : "Delete"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
