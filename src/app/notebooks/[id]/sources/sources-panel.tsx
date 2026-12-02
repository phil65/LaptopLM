"use client";

import { CircleAlert, FileUp, NotebookPen, Plus } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState, useTransition, type DragEvent } from "react";
import { toast } from "sonner";

import { createNoteAction } from "@/app/actions/notes";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

import { FetchError } from "./data";
import { AddSourcesDialog } from "./add-sources-dialog";
import { NoteView } from "./note-view";
import { useOpenSource, type PassageTarget } from "./open-source";
import { SourceList } from "./source-list";
import { SourceView } from "./source-view";
import { useWorkspace } from "./workspace";

// Files dragged over the panel itself. The dialogs and menus are portals: outside the
// panel in the DOM, their events still bubble here through React's tree. The add dialog
// takes its own drops; one here too would upload every file twice.
function filesOverPanel(event: DragEvent): boolean {
  return (
    event.dataTransfer.types.includes("Files") &&
    event.currentTarget.contains(event.target as Node)
  );
}

type OpenNote = { id: string; created: boolean };

// The left column: the list, or one source or note in its place; the whole panel takes
// dropped files (NotebookLM's too), which upload as the dialog's Upload tab shows.
export function SourcesPanel() {
  const { notebookId, data, loadError, mutate, openAdd, upload } = useWorkspace();
  const [openId, setOpenId] = useState<string | null>(null);
  const [openNote, setOpenNote] = useState<OpenNote | null>(null);
  // A cited passage to show in the open source (a chip in the chat: open-source.ts).
  const [target, setTarget] = useState<PassageTarget | null>(null);
  useOpenSource(
    useCallback((next: PassageTarget) => {
      // An open note's editor saves as it closes.
      setOpenNote(null);
      setOpenId(next.sourceId);
      setTarget(next);
    }, []),
  );
  const openSource = (id: string | null) => {
    setOpenNote(null);
    setOpenId(id);
    setTarget(null);
  };
  const showNote = (note: OpenNote | null) => {
    setOpenId(null);
    setTarget(null);
    setOpenNote(note);
  };
  const [creating, startCreate] = useTransition();
  function newNote() {
    startCreate(async () => {
      const result = await callAction(
        () => createNoteAction({ notebookId, markdown: "" }),
        "Couldn't create the note, try again",
      );
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      showNote({ id: result.id, created: true });
      await mutate();
    });
  }
  const [dragging, setDragging] = useState(false);
  // dragenter and dragleave fire for every child the pointer crosses: counted, the zone
  // shows until the pointer has left the panel itself.
  const depth = useRef(0);
  const status = loadError instanceof FetchError ? loadError.status : null;
  const gone = status === 404;
  const count = data.sources.length;

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- a drop target for the pointer; the keyboard's way in is the Add sources button
    <section
      aria-label="Sources"
      className="relative flex max-h-[85dvh] min-h-64 min-w-0 flex-col rounded-3xl border bg-card lg:max-h-none lg:min-h-0"
      onDragEnter={(event) => {
        if (!filesOverPanel(event)) return;
        event.preventDefault();
        depth.current++;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!filesOverPanel(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!filesOverPanel(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!filesOverPanel(event)) return;
        event.preventDefault();
        depth.current = 0;
        setDragging(false);
        upload([...event.dataTransfer.files]);
      }}
    >
      <div className="flex items-center gap-2 border-b px-5 py-3">
        <h2 className="text-sm font-medium">Sources</h2>
        {count > 0 && <span className="text-xs text-muted-foreground">{count}</span>}
      </div>
      {/* The list below is the last one loaded; polling waits until a load works. */}
      {loadError && !gone && (
        <p
          role="alert"
          className="flex items-center gap-2 border-b bg-destructive/5 px-5 py-2 text-xs"
        >
          <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
          {status === 401 ? (
            <>
              <span className="flex-1">You're signed out.</span>
              <Link
                href="/sign-in"
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                Sign in
              </Link>
            </>
          ) : (
            <>
              <span className="flex-1">Couldn't load the sources.</span>
              <button
                type="button"
                onClick={() => void mutate()}
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                Try again
              </button>
            </>
          )}
        </p>
      )}
      {gone ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">This notebook no longer exists.</p>
          <Button variant="outline" asChild>
            <Link href="/">Back to notebooks</Link>
          </Button>
        </div>
      ) : openNote !== null ? (
        <NoteView
          key={openNote.id}
          id={openNote.id}
          created={openNote.created}
          onBack={() => showNote(null)}
        />
      ) : openId !== null ? (
        <SourceView
          key={openId}
          id={openId}
          target={target?.sourceId === openId ? target : null}
          onBack={() => openSource(null)}
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 px-4 pt-3 pb-1">
            <Button variant="outline" className="rounded-full" onClick={() => openAdd()}>
              <Plus />
              Add sources
            </Button>
            <Button
              variant="outline"
              className="rounded-full"
              onClick={newNote}
              disabled={creating}
            >
              <NotebookPen />
              New note
            </Button>
          </div>
          <SourceList
            onOpen={openSource}
            onOpenNote={(id) => showNote({ id, created: false })}
          />
        </>
      )}
      <AddSourcesDialog />
      {dragging && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-primary bg-card/90 text-center",
          )}
        >
          <FileUp className="size-8 text-primary" strokeWidth={1.5} />
          <p className="font-medium">Drop files to add them</p>
          <p className="text-xs text-muted-foreground">PDF, Word, PowerPoint, images</p>
        </div>
      )}
    </section>
  );
}
