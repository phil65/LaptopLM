import { eq } from "drizzle-orm";

import { mockEmbedding } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { ensureExampleOwner } from "@/lib/examples/seed";
import { EXAMPLE_OWNER_ID } from "@/lib/notebooks/access";
import type { Storage } from "@/lib/storage";

// An example notebook as the seed leaves it, written straight into the database (tests of
// the read-only rules and of copies don't need the worker): under the examples' owner, a
// ready text source with two chunks, a ready uploaded PDF with its stored file, a failed
// source, a note with its indexed source, a finished studio output with a file, and the
// notebook summary.

const TEXT = "Clean-room design copies a program's function, not its code.";

export type ExampleFixture = {
  notebook: schema.Notebook;
  text: schema.Source;
  file: schema.Source;
  failed: schema.Source;
  note: schema.Note;
  noteSource: schema.Source;
  output: schema.StudioOutput;
  fileKey: string;
  outputKey: string;
};

// Seconds apart: the lists are ordered by creation, and a copy must keep the order.
function at(second: number): Date {
  return new Date(Date.UTC(2026, 11, 1, 12, 0, second));
}

export async function createExample(storage: Storage): Promise<ExampleFixture> {
  await ensureExampleOwner();
  const db = getDb();
  const [notebook] = await db
    .insert(schema.notebook)
    .values({
      ownerId: EXAMPLE_OWNER_ID,
      title: "Example: clean rooms",
      emoji: "🧬",
      summary: "A notebook about **clean rooms**.",
      suggestedQuestions: ["What is a clean room?"],
      summaryStatus: "ready",
      summaryBasis: "basis",
    })
    .returning();
  const id = notebook!.id;

  const stored = await storage.put(new TextEncoder().encode("%PDF-1.7 example"), {
    contentType: "application/pdf",
  });
  const outputFile = await storage.put(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
    contentType: "audio/mpeg",
  });

  const [text, file, failed, noteSource] = await db
    .insert(schema.source)
    .values([
      {
        notebookId: id,
        kind: "text",
        status: "ready",
        title: "Clean-room design",
        markdown: TEXT,
        summary: "About clean rooms.",
        topics: ["clean rooms"],
        note: "Encyclopedia",
        contentHash: "hash-text",
        createdAt: at(1),
      },
      {
        notebookId: id,
        kind: "file",
        status: "ready",
        title: "The directive",
        markdown: "Article 6: decompilation.",
        contentType: "application/pdf",
        fileKey: stored.key,
        size: stored.size,
        pageCount: 1,
        selected: false,
        createdAt: at(2),
      },
      {
        notebookId: id,
        kind: "url",
        status: "failed",
        title: "A page that failed",
        originalUrl: "https://example.com/failed",
        error: "This page couldn't be read.",
        createdAt: at(3),
      },
      {
        notebookId: id,
        kind: "note",
        status: "ready",
        title: "Questions to try",
        markdown: "Ask about Phoenix.",
        createdAt: at(4),
      },
    ])
    .returning();
  await db.insert(schema.chunk).values([
    {
      sourceId: text!.id,
      notebookId: id,
      position: 0,
      text: TEXT,
      embedding: mockEmbedding(TEXT),
      startOffset: 0,
      endOffset: TEXT.length,
    },
    {
      sourceId: file!.id,
      notebookId: id,
      position: 0,
      text: "Article 6: decompilation.",
      embedding: mockEmbedding("Article 6: decompilation."),
      startOffset: 0,
      endOffset: 25,
      page: 1,
      pageLabel: "1",
    },
    {
      sourceId: noteSource!.id,
      notebookId: id,
      position: 0,
      text: "Ask about Phoenix.",
      embedding: mockEmbedding("Ask about Phoenix."),
      startOffset: 0,
      endOffset: 18,
    },
  ]);
  const [note] = await db
    .insert(schema.note)
    .values({
      notebookId: id,
      kind: "manual",
      title: "Questions to try",
      markdown: "Ask about Phoenix.",
      sourceId: noteSource!.id,
      createdAt: at(4),
    })
    .returning();
  const [output] = await db
    .insert(schema.studioOutput)
    .values({
      notebookId: id,
      type: "audio",
      status: "ready",
      title: "Audio overview",
      content: { script: [] },
      files: [
        {
          role: "mp3",
          key: outputFile.key,
          contentType: "audio/mpeg",
          size: outputFile.size,
        },
      ],
      sourceIds: [text!.id],
    })
    .returning();
  return {
    notebook: notebook!,
    text: text!,
    file: file!,
    failed: failed!,
    note: note!,
    noteSource: noteSource!,
    output: output!,
    fileKey: stored.key,
    outputKey: outputFile.key,
  };
}

/** Everything of the notebook, to compare before and after. */
export async function snapshot(notebookId: string) {
  const db = getDb();
  const [notebook] = await db
    .select()
    .from(schema.notebook)
    .where(eq(schema.notebook.id, notebookId));
  const sources = await db
    .select()
    .from(schema.source)
    .where(eq(schema.source.notebookId, notebookId))
    .orderBy(schema.source.createdAt);
  const chunks = await db
    .select({
      id: schema.chunk.id,
      sourceId: schema.chunk.sourceId,
      text: schema.chunk.text,
      position: schema.chunk.position,
    })
    .from(schema.chunk)
    .where(eq(schema.chunk.notebookId, notebookId))
    .orderBy(schema.chunk.id);
  const notes = await db
    .select()
    .from(schema.note)
    .where(eq(schema.note.notebookId, notebookId));
  const outputs = await db
    .select()
    .from(schema.studioOutput)
    .where(eq(schema.studioOutput.notebookId, notebookId));
  const messages = await db
    .select()
    .from(schema.chatMessage)
    .where(eq(schema.chatMessage.notebookId, notebookId));
  return { notebook, sources, chunks, notes, outputs, messages };
}
