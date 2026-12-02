import "server-only";

import { NotFoundError } from "@/lib/notebooks/access";
import { contentDisposition } from "@/lib/sources/files";

import { markdownFileName, noteMarkdown, notesMarkdown } from "./export";
import { getNote, notesForExport } from "./queries";

// The notes' Markdown downloads (src/lib/notes/export.ts), for the routes: an attachment,
// never shown inline (it's text the user and models wrote), 404 for what the user can't
// read.

function download(title: string, text: string): Response {
  return new Response(text, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": contentDisposition(markdownFileName(title)),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

function notFound(message: string): Response {
  return Response.json({ error: "not-found", message }, { status: 404 });
}

/** GET one note as a Markdown file (the user's or an example's). */
export async function noteDownload(userId: string, noteId: string): Promise<Response> {
  try {
    const note = await getNote(userId, noteId);
    // A studio note being written (or that failed) has no text yet: as "Export all"
    // leaves it out, so does this.
    if (note.status !== "ready") {
      return Response.json(
        { error: "not-ready", message: "This note isn't written yet." },
        { status: 409 },
      );
    }
    return download(note.title, noteMarkdown(note));
  } catch (error) {
    if (error instanceof NotFoundError) return notFound("Note not found");
    throw error;
  }
}

/** GET all the notebook's notes as one Markdown file. */
export async function notesDownload(
  userId: string,
  notebookId: string,
): Promise<Response> {
  try {
    const { title, notes } = await notesForExport(userId, notebookId);
    return download(`${title} · Notes`, notesMarkdown(title, notes));
  } catch (error) {
    if (error instanceof NotFoundError) return notFound("Notebook not found");
    throw error;
  }
}
