import type { NoteView } from "@/lib/notes/queries";
import { youtubeVideoId } from "@/lib/youtube";
import type { SourcesPanel, SourceView } from "@/lib/sources/queries";

// What the sources panel and the chat column share on the client: the polled data's
// types and keys, when to poll, and small pure helpers (tested in data.test.ts).

export type PanelData = SourcesPanel;
export type SourceItem = SourcesPanel["sources"][number];
export type SourceStatus = SourceItem["status"];

// The view's source as it comes from the route: its dates as JSON strings.
type JsonValue<V> = V extends Date ? string : V;
type Jsonified<T> = { [K in keyof T]: JsonValue<T[K]> };
export type SourceDetail = Jsonified<SourceView>;
export type NoteDetail = Jsonified<NoteView>;

export const POLL_MS = 2000;

export const panelKey = (notebookId: string) => `/api/notebooks/${notebookId}/sources`;
export const sourceKey = (sourceId: string) => `/api/sources/${sourceId}`;
export const noteKey = (noteId: string) => `/api/notes/${noteId}`;
// The Markdown downloads (src/lib/notes/download.ts).
export const noteMarkdownUrl = (noteId: string) => `/api/notes/${noteId}/markdown`;
export const notesMarkdownUrl = (notebookId: string) =>
  `/api/notebooks/${notebookId}/notes/markdown`;

export class FetchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "FetchError";
  }
}

export async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    throw new FetchError(response.status, body?.message ?? "Couldn't load, try again");
  }
  return (await response.json()) as T;
}

/** Whether SWR tries a failed load again: not signed out (401) or gone (404). */
export function retryLoad(error: unknown): boolean {
  return !(error instanceof FetchError && (error.status === 401 || error.status === 404));
}

type ChangeResult = { ok: true } | { ok: false; error: string; notFound?: true };

/**
 * After a change to a source (rename, note, remove): the list reloads, and the dialog
 * closes when it has nothing left to do (saved, or the source is gone). A change that
 * `leaves` (a removal, which also closes the source's view) closes before the list
 * reloads: the open view would otherwise reload the source the list just dropped and get
 * a 404 (issue #2).
 */
export async function settleChange(
  result: ChangeResult,
  {
    leaves = false,
    close,
    refresh,
  }: { leaves?: boolean; close: () => void; refresh: () => Promise<unknown> },
): Promise<void> {
  const done = result.ok || result.notFound === true;
  if (done && leaves) close();
  await refresh();
  if (done && !leaves) close();
}

/** The panel without a source (removed: shown gone before the list reloads). */
export function withoutSource(data: PanelData, sourceId: string): PanelData {
  return { ...data, sources: data.sources.filter((source) => source.id !== sourceId) };
}

export function isPending(status: SourceStatus): boolean {
  return status === "queued" || status === "processing";
}

export type NoteItem = SourcesPanel["notes"][number];

/**
 * Poll while a source or a note is being indexed, a studio note is being written, or the
 * notebook summary is being written.
 */
export function panelInterval(data: PanelData | undefined): number {
  if (!data) return 0;
  const busy =
    data.notebook.summaryStatus === "pending" ||
    data.sources.some((item) => isPending(item.status)) ||
    data.notes.some(
      (note) =>
        note.status === "streaming" ||
        (note.indexStatus !== null && isPending(note.indexStatus)),
    );
  return busy ? POLL_MS : 0;
}

// The studio's report types (task 3.4) as the list names them; a type added later reads
// as its words until it's named here.
const STUDIO_LABELS: Record<string, string> = {
  faq: "FAQ",
  study_guide: "Study guide",
  briefing: "Briefing doc",
  timeline: "Timeline",
  custom: "Report",
};

/** What a note is: written by the user, a saved chat answer, or a studio report's type. */
export function noteKindLabel(note: Pick<NoteItem, "kind" | "studioType">): string {
  switch (note.kind) {
    case "manual":
      return "Note";
    case "saved_answer":
      return "Saved answer";
    case "studio": {
      const type = note.studioType;
      if (!type) return "Report";
      const words = type.replaceAll("_", " ");
      return STUDIO_LABELS[type] ?? words.charAt(0).toUpperCase() + words.slice(1);
    }
  }
}

export type NoteState =
  "writing" | "write-failed" | "indexing" | "index-failed" | "ready";

/**
 * Where a note is: a studio note still being written (or failed at it), then its source's
 * indexing. Only a ready one is searched, so only its checkbox can be used.
 */
export function noteState(
  note: Pick<NoteItem, "status" | "sourceId" | "indexStatus">,
): NoteState {
  if (note.status === "streaming") return "writing";
  if (note.status === "failed") return "write-failed";
  // Ready without a source: the next save makes one (src/lib/notes/queries.ts).
  if (note.sourceId === null || note.indexStatus === null) return "indexing";
  if (isPending(note.indexStatus)) return "indexing";
  return note.indexStatus === "failed" ? "index-failed" : "ready";
}

// "Select all" covers the sources, not the notes: as in NotebookLM, notes stay apart
// (unticked when made, src/lib/notes/queries.ts) and are ticked one by one on purpose,
// as the server's setAllSourcesSelected leaves them (exploration F2).
function checkables(data: PanelData): { ready: boolean; selected: boolean }[] {
  return data.sources.map((source) => ({
    ready: source.status === "ready",
    selected: source.selected,
  }));
}

/**
 * "Select all": how many sources are searched (ready) and selected. Only ready ones count;
 * with none ready yet, every pending one does, so the box shows what they'll be once
 * ready. A failed source is never searched: it doesn't count, and its box shows unticked.
 */
export function selectionSummary(data: PanelData): {
  ready: number;
  selected: number;
  checked: boolean | "indeterminate";
} {
  const items = checkables(data);
  const ready = items.filter((item) => item.ready);
  const counted =
    ready.length > 0
      ? ready
      : data.sources
          .filter((source) => isPending(source.status))
          .map((source) => ({ ready: false, selected: source.selected }));
  const selected = counted.filter((item) => item.selected).length;
  const checked =
    counted.length > 0 && selected === counted.length
      ? true
      : selected === 0
        ? false
        : "indeterminate";
  return { ready: ready.length, selected, checked };
}

/** The panel with every source's checkbox set, as "select all" saves it. */
export function withAllSelected(data: PanelData, selected: boolean): PanelData {
  return { ...data, sources: data.sources.map((source) => ({ ...source, selected })) };
}

/** What an answer searches: the ticked sources and notes that are ready. */
export function searchedCounts(data: PanelData): { sources: number; notes: number } {
  return {
    sources: data.sources.filter((source) => source.selected && source.status === "ready")
      .length,
    notes: data.notes.filter(
      (note) => note.selected === true && noteState(note) === "ready",
    ).length,
  };
}

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * The one way counts read (exploration F12): "3 sources", and "3 sources · 1 note" when
 * notes are in it too.
 */
export function countLabel(counts: { sources: number; notes: number }): string {
  const sources = plural(counts.sources, "source");
  return counts.notes > 0 ? `${sources} · ${plural(counts.notes, "note")}` : sources;
}

export type UrlLine = { line: number; url: string };

/** The Websites tab's textarea: one URL per line, blank lines skipped. Lines count from 1. */
export function urlLines(text: string): UrlLine[] {
  return text
    .split(/\r?\n/)
    .map((url, index) => ({ line: index + 1, url: url.trim() }))
    .filter(({ url }) => url !== "");
}

// What uploads take (the server decides by the bytes: src/lib/sources/files.ts); the
// picker and the drop zone only filter what's obviously something else.
export const UPLOAD_ACCEPT =
  ".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.markdown,.mp3,.m4a,.wav,.ogg,.oga,.opus,.webm";
const UPLOAD_EXTENSIONS = new Set(UPLOAD_ACCEPT.split(","));

/** A message for a file the server would refuse anyway, or null to send it. */
export function precheckFile(
  file: { name: string; size: number },
  maxUploadMb: number,
): string | null {
  const dot = file.name.lastIndexOf(".");
  const extension = dot === -1 ? "" : file.name.slice(dot).toLowerCase();
  if (!UPLOAD_EXTENSIONS.has(extension)) {
    return "Upload a PDF, Word or PowerPoint file, a text or Markdown file, an image (PNG, JPEG, WebP) or audio (MP3, M4A, WAV, OGG, WebM).";
  }
  if (file.size > maxUploadMb * 1024 * 1024) {
    return `Files can be at most ${maxUploadMb} MB.`;
  }
  if (file.size === 0) return "The file is empty.";
  return null;
}

export type SourceIconKind =
  "pdf" | "word" | "slides" | "image" | "audio" | "web" | "youtube" | "text" | "note";

export type IconSource = Pick<SourceItem, "kind" | "contentType"> & {
  originalUrl?: string | null;
};

/** Which icon a row gets: files by their sniffed type, the rest by kind. */
export function iconKind(item: IconSource): SourceIconKind {
  switch (item.kind) {
    case "url":
      return item.originalUrl && youtubeVideoId(item.originalUrl) ? "youtube" : "web";
    case "text":
      return "text";
    case "note":
      return "note";
    case "file": {
      const type = item.contentType ?? "";
      if (type === "application/pdf") return "pdf";
      if (type.startsWith("image/")) return "image";
      if (type.startsWith("audio/")) return "audio";
      if (type.includes("presentationml")) return "slides";
      if (type.includes("wordprocessingml")) return "word";
      return "text";
    }
  }
}

export const TYPE_LABELS: Record<SourceIconKind, string> = {
  pdf: "PDF",
  word: "Word document",
  slides: "PowerPoint",
  image: "Image",
  audio: "Audio",
  web: "Web page",
  youtube: "YouTube video",
  text: "Text",
  note: "Note",
};

// A topic chip's question for the chat (../chat-draft.ts hands it over).
export function topicPrompt(topic: string): string {
  return `Tell me about ${topic}`;
}
