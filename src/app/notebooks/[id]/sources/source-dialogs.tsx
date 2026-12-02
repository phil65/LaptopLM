"use client";

import { useTransition, type FormEvent } from "react";
import { toast } from "sonner";

import {
  removeSourceAction,
  renameSourceAction,
  setSourceNoteAction,
  type SourceActionResult,
} from "@/app/actions/sources";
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
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";

import { settleChange, withoutSource } from "./data";
import { useWorkspace } from "./workspace";

// The row menu's dialogs: rename, note, remove (confirmed).

export type SourceDialog = "rename" | "note" | "remove";

type Props = {
  source: { id: string; title: string; note?: string | null };
  open: SourceDialog | null;
  onOpenChange: (open: SourceDialog | null) => void;
  onRemoved?: () => void;
};

type Change = {
  action: () => Promise<SourceActionResult>;
  // Saved, or the source is gone (removed meanwhile, in another tab): the dialog has
  // nothing left to do either way.
  close: () => void;
  // The source the change takes away (settleChange says why that matters).
  leaves?: string;
  // Only when saved.
  saved?: () => void;
  failed?: string;
};

// Runs the action; the list follows either way (a source removed meanwhile disappears).
function useSourceChange() {
  const { mutate } = useWorkspace();
  const [isPending, startTransition] = useTransition();
  function run({
    action,
    close,
    leaves,
    saved,
    failed = "Couldn't save, try again",
  }: Change) {
    startTransition(async () => {
      const result = await callAction(action, failed);
      const gone = result.ok || ("notFound" in result && result.notFound === true);
      await settleChange(result, {
        leaves: leaves !== undefined,
        close,
        // Gone from the list at once, before the reload: neither the list nor the view
        // the dialog goes back to shows it meanwhile (Gemini review 6).
        refresh: () =>
          leaves !== undefined && gone
            ? mutate((current) => current && withoutSource(current, leaves), {
                revalidate: true,
              })
            : mutate(),
      });
      if (result.ok) saved?.();
      else toast.error(result.error);
    });
  }
  return { isPending, run };
}

export function SourceDialogs(props: Props) {
  return (
    <>
      <RenameDialog {...props} />
      <NoteDialog {...props} />
      <RemoveDialog {...props} />
    </>
  );
}

function RenameDialog({ source, open, onOpenChange }: Props) {
  const { isPending, run } = useSourceChange();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get("title") ?? "");
    run({
      action: () => renameSourceAction({ id: source.id, title }),
      close: () => onOpenChange(null),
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
            <DialogTitle>Rename source</DialogTitle>
            <DialogDescription className="sr-only">
              Give the source a new title.
            </DialogDescription>
          </DialogHeader>
          <Input
            key={String(open)}
            name="title"
            defaultValue={source.title}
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

function NoteDialog({ source, open, onOpenChange }: Props) {
  const { isPending, run } = useSourceChange();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const note = String(new FormData(event.currentTarget).get("note") ?? "");
    run({
      action: () => setSourceNoteAction({ id: source.id, note }),
      close: () => onOpenChange(null),
      saved: () => toast.success(note.trim() ? "Note saved" : "Note removed"),
    });
  }

  return (
    <Dialog
      open={open === "note"}
      onOpenChange={(next) => onOpenChange(next ? "note" : null)}
    >
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Note on this source</DialogTitle>
            <DialogDescription>
              Your remark, e.g. “advertorial” or “outdated”. The chat sees it next to the
              title. Leave it empty to remove it.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            key={String(open)}
            name="note"
            defaultValue={source.note ?? ""}
            aria-label="Note"
            maxLength={1000}
            rows={3}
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

function RemoveDialog({ source, open, onOpenChange, onRemoved }: Props) {
  const { isPending, run } = useSourceChange();

  function confirm() {
    run({
      action: () => removeSourceAction({ id: source.id }),
      // Gone either way: the source view goes back to the list.
      leaves: source.id,
      close: () => {
        onOpenChange(null);
        onRemoved?.();
      },
      saved: () => toast.success(`Removed “${source.title}”`),
      failed: "Couldn't remove, try again",
    });
  }

  return (
    <AlertDialog
      open={open === "remove"}
      onOpenChange={(next) => onOpenChange(next ? "remove" : null)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove source?</AlertDialogTitle>
          <AlertDialogDescription>
            “{source.title}” and what was made from it will be removed from this notebook.
            This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={isPending} onClick={confirm}>
            {isPending ? "Removing…" : "Remove"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
