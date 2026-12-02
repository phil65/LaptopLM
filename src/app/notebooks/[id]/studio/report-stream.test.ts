import { describe, expect, test } from "bun:test";

import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessageChunk,
} from "ai";

import { runReport } from "./report-stream";

const NOTE = "6d1f6a52-7c55-4a9a-9d0e-4f1b0a3c2e11";

// As the route answers (src/lib/studio/reports.ts): the note's ID in the header, then the
// UI message stream.
function streamed(chunks: UIMessageChunk[], noteId: string | null = NOTE): typeof fetch {
  return (async () => {
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        for (const chunk of chunks) writer.write(chunk);
      },
    });
    return createUIMessageStreamResponse({
      stream,
      headers: noteId ? { "X-Note-Id": noteId } : {},
    });
  }) as unknown as typeof fetch;
}

const TEXT: UIMessageChunk[] = [
  { type: "start", messageId: NOTE },
  { type: "text-start", id: "report" },
  { type: "text-delta", id: "report", delta: "# FAQ\n\n" },
  { type: "text-delta", id: "report", delta: "Why? [1]" },
  { type: "text-end", id: "report" },
];

describe("runReport", () => {
  test("the note first, the text as it grows, then done", async () => {
    const seen: string[] = [];
    let note = null as string | null;
    const result = await runReport(
      "nb",
      { type: "faq" },
      {
        fetch: streamed([...TEXT, { type: "finish" }]),
        onNote: (id) => {
          note = id;
        },
        onText: (text) => seen.push(text),
      },
    );
    expect(note).toBe(NOTE);
    expect(seen).toEqual(["# FAQ\n\n", "# FAQ\n\nWhy? [1]"]);
    // No stored text from the server: the streamed one, its links unchecked.
    expect(result).toEqual({
      ok: true,
      noteId: NOTE,
      text: "# FAQ\n\nWhy? [1]",
      checked: false,
      citations: [],
    });
  });

  test("done: the text as stored replaces the streamed one, with its citations", async () => {
    const citation = {
      n: 1,
      sourceId: "s1",
      sourceTitle: "Source",
      page: null,
      pageLabel: null,
      passage: "Because.",
    };
    const result = await runReport(
      "nb",
      { type: "faq" },
      {
        fetch: streamed([
          ...TEXT,
          { type: "data-stored", data: "# FAQ\n\nWhy? [1]\n\nStored." },
          { type: "data-citations", data: [citation] },
          { type: "finish" },
        ]),
      },
    );
    expect(result).toEqual({
      ok: true,
      noteId: NOTE,
      text: "# FAQ\n\nWhy? [1]\n\nStored.",
      checked: true,
      citations: [citation],
    });
  });

  test("an error chunk: its text for the user", async () => {
    const result = await runReport(
      "nb",
      { type: "faq" },
      {
        fetch: streamed([
          ...TEXT,
          { type: "error", errorText: "The AI service is busy" },
        ]),
      },
    );
    expect(result).toEqual({
      ok: false,
      noteId: NOTE,
      message: "The AI service is busy",
    });
  });

  test("a stream that ends without finishing: cut off", async () => {
    const result = await runReport("nb", { type: "faq" }, { fetch: streamed(TEXT) });
    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining("stopped"),
    });
  });

  test("a refusal before the stream: the route's message", async () => {
    const refuse = (async () =>
      Response.json(
        { error: "busy", message: "Another report is being written." },
        { status: 409 },
      )) as unknown as typeof fetch;
    expect(await runReport("nb", { type: "faq" }, { fetch: refuse })).toEqual({
      ok: false,
      noteId: null,
      message: "Another report is being written.",
    });
  });

  test("offline, and stopped by the user", async () => {
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await runReport("nb", { type: "faq" }, { fetch: offline })).toMatchObject({
      ok: false,
      message: "Couldn't reach the server, try again",
    });
    const controller = new AbortController();
    controller.abort();
    const aborted = (async () => {
      throw new DOMException("Aborted", "AbortError");
    }) as unknown as typeof fetch;
    expect(
      await runReport(
        "nb",
        { type: "faq" },
        { fetch: aborted, signal: controller.signal },
      ),
    ).toMatchObject({ ok: false, aborted: true });
  });
});
