"use client";

import {
  ArrowLeft,
  Check,
  CircleAlert,
  Download,
  Ellipsis,
  LoaderCircle,
  Pencil,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";

import { updateNoteAction } from "@/app/actions/notes";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";

import { AnswerMarkdown } from "../chat/answer-markdown";
import type { ChipCitation } from "../chat/messages";
import {
  fetchJson,
  FetchError,
  noteKey,
  noteKindLabel,
  noteMarkdownUrl,
  noteState,
  type NoteDetail,
  type NoteItem,
} from "./data";
import { NoteAutosave, type NoteDraft, type SaveStatus } from "./note-autosave";
import { NoteDialogs, type NoteDialog } from "./note-dialogs";
import { NoteIcon } from "./note-list";
import { useWorkspace } from "./workspace";

// A note inside the panel, in place of the list, as a source opens (./source-view.tsx).
// The user's own notes open in an editor: the title, the Markdown as text to write, and
// its preview, saved as the user goes. Saved answers and studio reports are a model's
// text: shown read-only, through the chat's answer renderer, which drops a link
// definition the model wrote (one would make its [n] markers links; the server removes
// them before storing, this holds for notes stored before that: security review,
// Gemini #2); their [n] markers stay plain text for now (no chips).

const NO_CHIPS = new Map<number, ChipCitation>();

// After this long without typing, the editor saves.
const IDLE_MS = 1500;
// The server's limits (src/lib/notes/queries.ts: MAX_NOTE_LENGTH, the title's).
const MAX_NOTE_LENGTH = 100_000;
const MAX_TITLE = 200;

// The save an editor started as it closed, per note: opening the note again waits for it,
// so the editor never starts from the text before that save.
const closingSaves = new Map<string, Promise<unknown>>();

function useNote(id: string) {
  const [state, setState] = useState<{ data?: NoteDetail; error?: unknown }>({});
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        await closingSaves.get(id);
        const data = await fetchJson<NoteDetail>(noteKey(id), controller.signal);
        if (!controller.signal.aborted) setState({ data });
      } catch (error) {
        if (!controller.signal.aborted) setState((current) => ({ ...current, error }));
      }
    })();
    return () => controller.abort();
  }, [id, version]);
  const reload = useCallback(() => setVersion((current) => current + 1), []);
  return { ...state, reload };
}

export function NoteView({
  id,
  created = false,
  onBack,
}: {
  id: string;
  // Just made with "New note": the text field takes the focus.
  created?: boolean;
  onBack: () => void;
}) {
  const { data: panel, readOnly } = useWorkspace();
  const listed = panel.notes.find((note) => note.id === id);
  const { data, error, reload } = useNote(id);
  const gone = error instanceof FetchError && error.status === 404;

  // A model's note follows the list's copy (written, renamed); the editor keeps its own
  // text and never reloads under the user's typing.
  const version = listed ? JSON.stringify([listed.status, listed.title]) : null;
  const shown = useRef(version);
  const editable = data?.kind === "manual";
  useEffect(() => {
    if (version === shown.current) return;
    shown.current = version;
    if (!editable) reload();
  }, [editable, reload, version]);

  // An example's notes are only read, a hand-written one too.
  if (data && !gone && data.kind === "manual" && !readOnly) {
    return (
      <NoteEditor
        key={data.id}
        note={data}
        listed={listed}
        focusText={created}
        onBack={onBack}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <NoteBar onBack={onBack}>
        {data && !gone && !readOnly && (
          <ReadOnlyMenu note={data} onRenamed={reload} onBack={onBack} />
        )}
      </NoteBar>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {gone ? (
          <p className="text-sm text-muted-foreground">This note no longer exists.</p>
        ) : error && !data ? (
          <p className="text-sm text-muted-foreground">
            Couldn't load the note.{" "}
            <button
              type="button"
              onClick={reload}
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Try again
            </button>
          </p>
        ) : !data ? (
          <div className="grid gap-3" aria-label="Loading the note">
            <Skeleton className="h-6 w-3/4" />
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
          </div>
        ) : (
          <>
            {/* The list moved on (a studio note written), the reload failed. */}
            {error !== undefined && (
              <p role="alert" className="mb-4 text-sm text-muted-foreground">
                Couldn't load the latest version.{" "}
                <button
                  type="button"
                  onClick={reload}
                  className="font-medium text-primary underline-offset-4 hover:underline"
                >
                  Try again
                </button>
              </p>
            )}
            <ReadOnlyNote note={data} listed={listed} />
          </>
        )}
      </div>
    </div>
  );
}

function NoteBar({ onBack, children }: { onBack: () => void; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-1 border-b px-2 py-1.5">
      <Button
        variant="ghost"
        size="sm"
        onClick={onBack}
        className="rounded-full"
        aria-label="Back to sources"
      >
        <ArrowLeft />
        Sources
      </Button>
      {children}
    </div>
  );
}

// The note's Markdown file: the browser saves it, the page stays.
function startDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
}

function NoteMenu({
  noteId,
  title,
  canRename,
  canExport,
  beforeExport,
  onRename,
  renameInPlace = false,
  onDelete,
}: {
  noteId: string;
  title: string;
  canRename: boolean;
  canExport: boolean;
  // The editor saves what was typed first, so the file has it.
  beforeExport?: () => Promise<boolean>;
  onRename?: () => void;
  // Renamed in a field of the view (the editor's title), not a dialog: onRename runs
  // once the menu has closed, and the focus stays where it puts it instead of going back
  // to the menu's button.
  renameInPlace?: boolean;
  onDelete: () => void;
}) {
  const renaming = useRef(false);
  async function exportNote() {
    if (beforeExport && !(await beforeExport())) {
      toast.error("Couldn't save the note, so it wasn't exported");
      return;
    }
    startDownload(noteMarkdownUrl(noteId));
  }
  return (
    <DropdownMenu
      modal={false}
      // Opened again before the last close's animation ended (and its onCloseAutoFocus
      // ran): that Rename is over (Gemini review 8).
      onOpenChange={(open) => {
        if (open) renaming.current = false;
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="ml-auto shrink-0 rounded-full"
          aria-label={`Actions for ${title}`}
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!renaming.current) return;
          renaming.current = false;
          event.preventDefault();
          onRename?.();
        }}
      >
        {onRename && (
          <DropdownMenuItem
            disabled={!canRename}
            onSelect={() => {
              if (renameInPlace) renaming.current = true;
              else onRename();
            }}
          >
            <Pencil />
            Rename
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={!canExport} onSelect={() => void exportNote()}>
          <Download />
          Export as Markdown
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ReadOnlyMenu({
  note,
  onRenamed,
  onBack,
}: {
  note: NoteDetail;
  onRenamed: () => void;
  onBack: () => void;
}) {
  const [dialog, setDialog] = useState<NoteDialog | null>(null);
  return (
    <>
      <NoteMenu
        noteId={note.id}
        title={note.title}
        canRename={note.status === "ready"}
        canExport={note.status === "ready"}
        onRename={() => setDialog("rename")}
        onDelete={() => setDialog("delete")}
      />
      <NoteDialogs
        note={note}
        open={dialog}
        onOpenChange={setDialog}
        onRenamed={onRenamed}
        onDeleted={onBack}
      />
    </>
  );
}

// What made the note, and where its indexing is (from the polled list).
function NoteMeta({
  note,
  listed,
  text = note.markdown,
}: {
  note: NoteDetail;
  listed: NoteItem | undefined;
  // The editor's current text, which the loaded note doesn't follow.
  text?: string;
}) {
  const state = listed ? noteState(listed) : null;
  const label = noteKindLabel(note);
  return (
    <div className="grid gap-1 text-xs text-muted-foreground">
      <p className="flex items-center gap-1.5">
        <NoteIcon note={note} className="size-3.5" />
        {note.kind === "studio" ? `${label} · Studio` : label}
        {/* An empty note has nothing to index (exploration F13). */}
        {state === "indexing" && text.trim() !== "" && (
          <>
            <span aria-hidden>·</span>
            <LoaderCircle className="size-3 animate-spin" aria-hidden />
            Indexing for the chat
          </>
        )}
      </p>
      {state === "index-failed" && (
        <p className="flex items-center gap-1.5 text-destructive">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          {listed?.error ?? "This note couldn't be indexed."}
        </p>
      )}
    </div>
  );
}

function ReadOnlyNote({
  note,
  listed,
}: {
  note: NoteDetail;
  listed: NoteItem | undefined;
}) {
  // The loaded note's own, with its text: the list's may be newer (a studio note just
  // written), and the view reloads for it; until then it shows what it has.
  const status = note.status;
  return (
    <article
      aria-label={note.title}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4"
    >
      <header className="grid gap-2">
        <h3 className="text-lg leading-snug font-semibold break-words">{note.title}</h3>
        <NoteMeta note={note} listed={listed} />
      </header>
      {status === "streaming" ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          Writing this note…
        </p>
      ) : status === "failed" ? (
        <p className="flex items-start gap-2 rounded-xl border border-destructive/30 p-3 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
          This note couldn't be written. Delete it and try again.
        </p>
      ) : note.markdown.trim() === "" ? (
        <p className="text-sm text-muted-foreground">This note is empty.</p>
      ) : (
        <AnswerMarkdown citations={NO_CHIPS}>{note.markdown}</AnswerMarkdown>
      )}
    </article>
  );
}

function SaveIndicator({
  status,
  dirty,
  onRetry,
}: {
  status: SaveStatus | null;
  dirty: boolean;
  onRetry: () => void;
}) {
  let content: ReactNode = null;
  if (status?.status === "failed") {
    content = (
      <>
        <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />
        <span className="truncate text-destructive">{status.error}</span>
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 font-medium text-primary underline-offset-4 hover:underline"
        >
          Try again
        </button>
      </>
    );
  } else if (dirty || status?.status === "saving") {
    content = (
      <>
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
        Saving…
      </>
    );
  } else if (status?.status === "saved") {
    content = (
      <>
        <Check className="size-3.5 shrink-0" aria-hidden />
        Saved
      </>
    );
  }
  return (
    <output className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
      {content}
    </output>
  );
}

function NoteEditor({
  note,
  listed,
  focusText,
  onBack,
}: {
  note: NoteDetail;
  listed: NoteItem | undefined;
  focusText: boolean;
  onBack: () => void;
}) {
  const { mutate: refreshList } = useWorkspace();
  const [title, setTitle] = useState(note.title);
  const [markdown, setMarkdown] = useState(note.markdown);
  const [mode, setMode] = useState("write");
  const [status, setStatus] = useState<SaveStatus | null>(null);
  const [dialog, setDialog] = useState<NoteDialog | null>(null);
  // The editor's current text for the saver, timers and listeners, which outlive a render.
  const draft = useRef<NoteDraft>({ title: note.title, markdown: note.markdown });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const textField = useRef<HTMLTextAreaElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const leave = useRef(onBack);
  useEffect(() => {
    leave.current = onBack;
  }, [onBack]);

  const [saver] = useState(
    // oxlint-disable-next-line react/refs -- its callbacks run after a save, never in a render
    () =>
      new NoteAutosave(
        { title: note.title, markdown: note.markdown },
        async (changes) => {
          const result = await callAction(() =>
            updateNoteAction({ id: note.id, ...changes }),
          );
          // The list shows the title, and polls while the new text is indexed.
          if (result.ok) void refreshList();
          return result;
        },
        (next) => {
          if (next.status === "failed" && next.notFound) {
            // The saver stops on its own: no second save (and toast) as the editor closes.
            toast.error(next.error);
            void refreshList();
            if (mounted.current) leave.current();
            return;
          }
          if (!mounted.current) {
            // Closed before its last save went through: the edit is lost, say so.
            if (next.status === "failed") {
              toast.error(`Your last changes to “${draft.current.title}” weren't saved`, {
                description: next.error,
              });
            }
            return;
          }
          setStatus(next);
        },
      ),
  );

  // Against the saver's copy of what the server has, which changes with each status.
  const dirty = saver.isDirty({ title, markdown });

  const saveNow = useCallback(() => {
    clearTimeout(timer.current);
    saver.save(draft.current);
  }, [saver]);

  function change(next: Partial<NoteDraft>) {
    draft.current = { ...draft.current, ...next };
    clearTimeout(timer.current);
    timer.current = setTimeout(() => saver.save(draft.current), IDLE_MS);
  }

  // Just made: ready to write in.
  useEffect(() => {
    if (focusText) textField.current?.focus();
  }, [focusText]);

  // Saved when the tab is hidden (closing it, switching away) and as the editor closes
  // (Back, another source opened from the chat); leaving the page with an unsaved edit
  // asks first.
  useEffect(() => {
    mounted.current = true;
    const onHidden = () => {
      if (document.visibilityState === "hidden") saveNow();
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!saver.isDirty(draft.current)) return;
      saveNow();
      event.preventDefault();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("beforeunload", onBeforeUnload);
      const closing = saver.flush(draft.current);
      closingSaves.set(note.id, closing);
      void closing.finally(() => {
        if (closingSaves.get(note.id) === closing) closingSaves.delete(note.id);
      });
    };
  }, [note.id, saveNow, saver]);

  // Until what the user typed while it saved is saved too; false when a save failed or
  // the editor closed meanwhile (the note was deleted: nothing to export).
  async function saveAll(): Promise<boolean> {
    clearTimeout(timer.current);
    for (;;) {
      const saving = draft.current;
      // oxlint-disable-next-line no-await-in-loop -- each round saves the edits of the last
      const saved = await saver.flush(saving);
      if (!saved || !mounted.current) return false;
      if (draft.current === saving) return true;
    }
  }

  async function back() {
    clearTimeout(timer.current);
    // Until what the user typed while it saved is saved too. Stays open when a save
    // fails (the indicator says so, the text is still here); closed meanwhile (another
    // source opened from the chat), it leaves the panel as it is.
    for (;;) {
      const saving = draft.current;
      // oxlint-disable-next-line no-await-in-loop -- each round saves the edits of the last
      const saved = await saver.flush(saving);
      if (!saved || !mounted.current) return;
      if (draft.current === saving) break;
    }
    onBack();
  }

  function onTitleBlur() {
    if (title.trim() === "") {
      // The server keeps a title: the one it has comes back.
      toast.error("The title can't be empty");
      const saved = saver.savedTitle;
      setTitle(saved);
      draft.current = { ...draft.current, title: saved };
    }
    saveNow();
  }

  function onTitleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      setMode("write");
      // After the switch renders the text field.
      requestAnimationFrame(() => textField.current?.focus());
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <NoteBar onBack={() => void back()}>
        <SaveIndicator status={status} dirty={dirty} onRetry={saveNow} />
        <NoteMenu
          noteId={note.id}
          title={title || note.title}
          // The title is a field here: Rename takes the user there (issue #5).
          canRename
          renameInPlace
          onRename={() => {
            titleField.current?.focus();
            titleField.current?.select();
          }}
          canExport
          beforeExport={saveAll}
          onDelete={() => setDialog("delete")}
        />
      </NoteBar>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <article
          aria-label={title || note.title}
          className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3"
        >
          <header className="grid gap-1">
            <input
              ref={titleField}
              aria-label="Note title"
              value={title}
              maxLength={MAX_TITLE}
              placeholder="Title"
              onChange={(event) => {
                setTitle(event.target.value);
                change({ title: event.target.value });
              }}
              onBlur={onTitleBlur}
              onKeyDown={onTitleKeyDown}
              className="-mx-2 min-w-0 rounded-lg border border-transparent bg-transparent px-2 py-1 text-lg leading-snug font-semibold outline-none hover:border-border focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
            <NoteMeta note={note} listed={listed} text={markdown} />
          </header>
          <Tabs value={mode} onValueChange={setMode} className="min-w-0">
            <TabsList aria-label="Editor mode">
              <TabsTrigger value="write">Write</TabsTrigger>
              <TabsTrigger value="preview">Preview</TabsTrigger>
            </TabsList>
            <TabsContent value="write" className="min-w-0">
              <Textarea
                ref={textField}
                aria-label="Note text"
                value={markdown}
                maxLength={MAX_NOTE_LENGTH}
                placeholder="Write in Markdown: **bold**, - lists, # headings…"
                onChange={(event) => {
                  setMarkdown(event.target.value);
                  change({ markdown: event.target.value });
                }}
                onBlur={saveNow}
                className="min-h-72 resize-none font-mono text-sm leading-relaxed md:text-sm"
              />
            </TabsContent>
            <TabsContent
              value="preview"
              className="min-h-72 min-w-0 rounded-lg border px-3 py-2"
            >
              {markdown.trim() === "" ? (
                <p className="text-sm text-muted-foreground">Nothing to preview yet.</p>
              ) : (
                <Markdown>{markdown}</Markdown>
              )}
            </TabsContent>
          </Tabs>
        </article>
      </div>
      <NoteDialogs
        note={{ id: note.id, title: title || note.title }}
        open={dialog}
        onOpenChange={setDialog}
        onDeleting={() => {
          clearTimeout(timer.current);
          saver.stop();
        }}
        onDeleteFailed={() => saver.resume(draft.current)}
        onDeleted={onBack}
      />
    </div>
  );
}
