"use client";

import { CircleAlert, FileUp, NotebookPen, Plus } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState, useTransition, type DragEvent } from "react";
import { toast } from "sonner";

import { createNoteAction } from "@/app/actions/notes";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

import { READ_ONLY_HINT } from "../make-copy-button";
import { PANEL_CLASS, PanelHeader } from "../panel";
import {
  focusToggle,
  PanelRail,
  RailButton,
  railSide,
  useWorkspaceLayout,
} from "../workspace-layout";
import { FetchError } from "./data";
import { AddSourcesDialog } from "./add-sources-dialog";
import { NoteView } from "./note-view";
import { useOpenSource, type PassageTarget } from "./open-source";
import { SourceList } from "./source-list";
import { SourceView } from "./source-view";
import { useWorkspace } from "./workspace";

// Files dragged over the panel itself (an example's panel takes none). The dialogs and
// menus are portals: outside the panel in the DOM, their events still bubble here
// through React's tree. The add dialog takes its own drops; one here too would upload
// every file twice.
function filesOverPanel(event: DragEvent, readOnly: boolean): boolean {
  return (
    !readOnly &&
    event.dataTransfer.types.includes("Files") &&
    event.currentTarget.contains(event.target as Node)
  );
}

// In a narrow column (a 1024 px window) both still fit on one row.
const HEADER_BUTTON =
  "rounded-full @max-[17rem]:gap-1 @max-[17rem]:px-2 @max-[17rem]:text-[13px]";

// What the panel shows in place of the list. One value, so a note made after the user
// opened something else meanwhile can tell and leave that open.
type Open =
  | { kind: "source"; id: string; target: PassageTarget | null }
  | { kind: "note"; id: string; created: boolean }
  | null;

// The left column: the list, or one source or note in its place; the whole panel takes
// dropped files (NotebookLM's too), which upload as the dialog's Upload tab shows.
export function SourcesPanel() {
  const { notebookId, readOnly, data, loadError, mutate, openAdd, upload } =
    useWorkspace();
  const { rails, reveal } = useWorkspaceLayout();
  const rail = rails.sources;
  const [open, setOpen] = useState<Open>(null);
  // A cited passage to show in its source (a chip in the chat: open-source.ts), the
  // panel brought into view for it (its tab, or its column out of the rail); an open
  // note's editor saves as it closes.
  useOpenSource(
    useCallback(
      (next: PassageTarget) => {
        setOpen({ kind: "source", id: next.sourceId, target: next });
        reveal("sources");
      },
      [reveal],
    ),
  );
  const openSource = (id: string) => setOpen({ kind: "source", id, target: null });
  const openNote = (id: string) => setOpen({ kind: "note", id, created: false });
  const back = () => setOpen(null);
  const [creating, startCreate] = useTransition();
  function newNote() {
    const before = open;
    startCreate(async () => {
      const result = await callAction(
        () => createNoteAction({ notebookId, markdown: "" }),
        "Couldn't create the note, try again",
      );
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      const created: Open = { kind: "note", id: result.id, created: true };
      setOpen((current) => (current === before ? created : current));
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
      className={cn(PANEL_CLASS, "@container")}
      onDragEnter={(event) => {
        if (!filesOverPanel(event, readOnly)) return;
        event.preventDefault();
        depth.current++;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!filesOverPanel(event, readOnly)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!filesOverPanel(event, readOnly)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!filesOverPanel(event, readOnly)) return;
        event.preventDefault();
        depth.current = 0;
        setDragging(false);
        upload([...event.dataTransfer.files]);
      }}
    >
      {rail && (
        <PanelRail panel="sources">
          {/* An example's rail: only the way back (nothing can be added to it). */}
          {!readOnly && (
            <>
              <RailButton
                label="Add sources"
                side={railSide("sources")}
                onClick={() => openAdd()}
              >
                <Plus />
              </RailButton>
              {/* The note opens in the panel: the panel comes out of the rail for it. */}
              <RailButton
                label="New note"
                side={railSide("sources")}
                onClick={() => {
                  reveal("sources");
                  focusToggle("sources");
                  newNote();
                }}
                disabled={creating}
              >
                <NotebookPen />
              </RailButton>
            </>
          )}
        </PanelRail>
      )}
      {/* Collapsed, the panel stays as it was, hidden: an open source or note too. */}
      <div hidden={rail} className="contents">
        <PanelHeader
          title="Sources"
          extra={
            count > 0 && <span className="text-xs text-muted-foreground">{count}</span>
          }
          collapse="sources"
        />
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
            <p className="text-sm text-muted-foreground">
              This notebook no longer exists.
            </p>
            <Button variant="outline" asChild>
              <Link href="/">Back to notebooks</Link>
            </Button>
          </div>
        ) : open?.kind === "note" ? (
          <NoteView key={open.id} id={open.id} created={open.created} onBack={back} />
        ) : open?.kind === "source" ? (
          <SourceView key={open.id} id={open.id} target={open.target} onBack={back} />
        ) : (
          <>
            {readOnly ? (
              <p className="px-5 pt-3 pb-1 text-xs text-muted-foreground">
                An example notebook. {READ_ONLY_HINT}
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-2 px-4 pt-3 pb-1">
                <Button
                  variant="outline"
                  className={HEADER_BUTTON}
                  onClick={() => openAdd()}
                >
                  <Plus />
                  Add sources
                </Button>
                <Button
                  variant="outline"
                  className={HEADER_BUTTON}
                  onClick={newNote}
                  disabled={creating}
                >
                  <NotebookPen />
                  New note
                </Button>
              </div>
            )}
            <SourceList onOpen={openSource} onOpenNote={openNote} />
          </>
        )}
      </div>
      {!readOnly && <AddSourcesDialog />}
      {dragging && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-primary bg-card/90 text-center",
          )}
        >
          <FileUp className="size-8 text-primary" strokeWidth={1.5} />
          {/* A rail is too narrow for the words (review 6.4 #5). */}
          {!rail && (
            <>
              <p className="font-medium">Drop files to add them</p>
              <p className="text-xs text-muted-foreground">
                PDF, Word, PowerPoint, images
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
