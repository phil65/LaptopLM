import { describe, expect, test } from "bun:test";

import {
  countLabel,
  iconKind,
  noteKindLabel,
  noteState,
  panelInterval,
  POLL_MS,
  precheckFile,
  searchedCounts,
  selectionSummary,
  settleChange,
  topicPrompt,
  urlLines,
  withAllSelected,
  withoutSource,
  type NoteItem,
  type PanelData,
  type SourceItem,
} from "./data";

function item(status: SourceItem["status"]): SourceItem {
  return {
    id: crypto.randomUUID(),
    kind: "text",
    status,
    title: "A source",
    site: null,
    error: null,
    note: null,
    selected: true,
    contentType: "text/plain",
    originalUrl: null,
  };
}

function panel(
  statuses: SourceItem["status"][],
  summaryStatus: PanelData["notebook"]["summaryStatus"] = "none",
  notes: Pick<NoteItem, "status" | "indexStatus">[] = [],
): PanelData {
  return {
    notebook: { summary: null, summaryStatus, suggestedQuestions: [] },
    sources: statuses.map(item),
    notes: notes.map((note) => ({
      id: crypto.randomUUID(),
      kind: "manual",
      studioType: null,
      title: "Note",
      sourceId: note.indexStatus === null ? null : crypto.randomUUID(),
      error: null,
      selected: note.indexStatus === null ? null : true,
      ...note,
    })),
  };
}

describe("polling", () => {
  test("while a source or the summary is pending, then not", () => {
    expect(panelInterval(undefined)).toBe(0);
    expect(panelInterval(panel([]))).toBe(0);
    expect(panelInterval(panel(["ready", "queued"]))).toBe(POLL_MS);
    expect(panelInterval(panel(["processing"]))).toBe(POLL_MS);
    expect(panelInterval(panel(["ready", "failed"], "pending"))).toBe(POLL_MS);
    expect(panelInterval(panel(["ready", "failed"], "ready"))).toBe(0);
    expect(panelInterval(panel(["failed"], "failed"))).toBe(0);
  });

  test("while a note is being indexed or a studio note written, then not", () => {
    const done = { status: "ready", indexStatus: "ready" } as const;
    expect(panelInterval(panel(["ready"], "ready", [done]))).toBe(0);
    expect(panelInterval(panel([], "none", [{ ...done, indexStatus: "failed" }]))).toBe(
      0,
    );
    expect(
      panelInterval(panel([], "none", [{ status: "failed", indexStatus: null }])),
    ).toBe(0);
    for (const note of [
      { status: "ready", indexStatus: "queued" },
      { status: "ready", indexStatus: "processing" },
      { status: "streaming", indexStatus: null },
    ] as const) {
      expect(panelInterval(panel(["ready"], "ready", [done, note]))).toBe(POLL_MS);
    }
  });
});

test("URL lines: trimmed, blank ones skipped, numbered as typed", () => {
  expect(urlLines(" https://a.example \r\n\n\nftp://b.example\n  ")).toEqual([
    { line: 1, url: "https://a.example" },
    { line: 4, url: "ftp://b.example" },
  ]);
  expect(urlLines("")).toEqual([]);
});

test("files: refused before the upload by name and size", () => {
  expect(precheckFile({ name: "paper.PDF", size: 10 }, 20)).toBeNull();
  expect(precheckFile({ name: "slides.pptx", size: 20 * 1024 * 1024 }, 20)).toBeNull();
  expect(precheckFile({ name: "big.pdf", size: 20 * 1024 * 1024 + 1 }, 20)).toBe(
    "Files can be at most 20 MB.",
  );
  // Text and Markdown files are taken (exploration F13), a CSV isn't.
  expect(precheckFile({ name: "notes.txt", size: 10 }, 20)).toBeNull();
  expect(precheckFile({ name: "README.md", size: 10 }, 20)).toBeNull();
  expect(precheckFile({ name: "data.csv", size: 10 }, 20)).toMatch(/^Upload a PDF/);
  expect(precheckFile({ name: "animation.gif", size: 10 }, 20)).toMatch(/^Upload a PDF/);
  expect(precheckFile({ name: "noextension", size: 10 }, 20)).toMatch(/^Upload a PDF/);
  expect(precheckFile({ name: "empty.png", size: 0 }, 20)).toBe("The file is empty.");
  for (const name of ["talk.mp3", "memo.M4A", "a.wav", "b.ogg", "c.opus", "d.webm"]) {
    expect(precheckFile({ name, size: 10 }, 20)).toBeNull();
  }
});

const file = (contentType: string | null) => ({ kind: "file" as const, contentType });

test("icons: files by their sniffed type, others by kind", () => {
  expect(iconKind(file("application/pdf"))).toBe("pdf");
  expect(iconKind(file("image/webp"))).toBe("image");
  expect(
    iconKind(
      file("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ),
  ).toBe("word");
  expect(
    iconKind(
      file("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ),
  ).toBe("slides");
  expect(iconKind(file(null))).toBe("text");
  expect(iconKind({ kind: "url", contentType: "text/html" })).toBe("web");
  expect(iconKind(file("audio/mpeg"))).toBe("audio");
  expect(iconKind(file("audio/webm"))).toBe("audio");
  expect(
    iconKind({
      kind: "url",
      contentType: null,
      originalUrl: "https://youtu.be/dQw4w9WgXcQ",
    }),
  ).toBe("youtube");
  expect(
    iconKind({
      kind: "url",
      contentType: null,
      originalUrl: "https://example.com/watch?v=1",
    }),
  ).toBe("web");
  expect(iconKind({ kind: "note", contentType: null })).toBe("note");
});

test("a topic chip asks about its topic", () => {
  expect(topicPrompt("Plate boundaries")).toBe("Tell me about Plate boundaries");
});

function noteItem(change: Partial<NoteItem> = {}): NoteItem {
  return {
    id: crypto.randomUUID(),
    kind: "manual",
    studioType: null,
    title: "Note",
    status: "ready",
    sourceId: crypto.randomUUID(),
    indexStatus: "ready",
    error: null,
    selected: true,
    ...change,
  };
}

test("notes: a label per kind, a studio note by its type", () => {
  expect(noteKindLabel({ kind: "manual", studioType: null })).toBe("Note");
  expect(noteKindLabel({ kind: "saved_answer", studioType: null })).toBe("Saved answer");
  expect(noteKindLabel({ kind: "studio", studioType: "faq" })).toBe("FAQ");
  expect(noteKindLabel({ kind: "studio", studioType: "study_guide" })).toBe(
    "Study guide",
  );
  // The type the report route stores (src/lib/studio/reports.ts).
  expect(noteKindLabel({ kind: "studio", studioType: "briefing" })).toBe("Briefing doc");
  // A type this list doesn't know yet still reads as words.
  expect(noteKindLabel({ kind: "studio", studioType: "reading_list" })).toBe(
    "Reading list",
  );
  expect(noteKindLabel({ kind: "studio", studioType: null })).toBe("Report");
});

test("notes: written, indexed, failed", () => {
  expect(noteState(noteItem())).toBe("ready");
  expect(
    noteState(noteItem({ status: "streaming", sourceId: null, indexStatus: null })),
  ).toBe("writing");
  expect(
    noteState(noteItem({ status: "failed", sourceId: null, indexStatus: null })),
  ).toBe("write-failed");
  expect(noteState(noteItem({ indexStatus: "queued" }))).toBe("indexing");
  expect(noteState(noteItem({ indexStatus: "processing" }))).toBe("indexing");
  expect(noteState(noteItem({ indexStatus: "failed", error: "No" }))).toBe(
    "index-failed",
  );
  // A ready note without a source is indexed by its next save (src/lib/notes/queries.ts).
  expect(noteState(noteItem({ sourceId: null, indexStatus: null }))).toBe("indexing");
});

const ready = (selected: boolean) => ({ ...item("ready"), selected });

describe("select all", () => {
  test("counts ready sources only: notes keep their own boxes, failed ones don't count", () => {
    const data = {
      ...panel([]),
      sources: [ready(true), ready(false), item("queued"), item("failed")],
      notes: [
        noteItem({ selected: true }),
        noteItem({ indexStatus: "processing", selected: true }),
        noteItem({
          status: "streaming",
          sourceId: null,
          indexStatus: null,
          selected: null,
        }),
      ],
    };
    expect(selectionSummary(data)).toEqual({
      ready: 2,
      selected: 1,
      checked: "indeterminate",
    });
  });

  test("with nothing ready yet, it follows the pending sources' checkboxes", () => {
    const data = { ...panel(["queued", "processing", "failed"]), notes: [] };
    expect(selectionSummary(data)).toEqual({ ready: 0, selected: 2, checked: true });
    expect(selectionSummary({ ...panel([]), notes: [] })).toEqual({
      ready: 0,
      selected: 0,
      checked: false,
    });
    expect(selectionSummary(panel(["failed"])).checked).toBe(false);
  });

  test("sets the sources and leaves the notes, as the server does", () => {
    const data = {
      ...panel(["ready", "queued"]),
      notes: [noteItem({ selected: true }), noteItem({ selected: false })],
    };
    const none = withAllSelected(data, false);
    expect(none.sources.map((source) => source.selected)).toEqual([false, false]);
    expect(none.notes.map((note) => note.selected)).toEqual([true, false]);
    expect(selectionSummary(none).checked).toBe(false);
    expect(withAllSelected(none, true).sources.map((source) => source.selected)).toEqual([
      true,
      true,
    ]);
  });
});

describe("what an answer searches", () => {
  test("ticked and ready sources and notes, counted apart", () => {
    const data = {
      ...panel([]),
      sources: [ready(true), ready(false), item("queued"), { ...item("failed") }],
      notes: [
        noteItem({ selected: true }),
        noteItem({ selected: false }),
        noteItem({ indexStatus: "processing", selected: true }),
      ],
    };
    expect(searchedCounts(data)).toEqual({ sources: 1, notes: 1 });
  });

  test("one format: sources, then notes when there are any", () => {
    expect(countLabel({ sources: 0, notes: 0 })).toBe("0 sources");
    expect(countLabel({ sources: 1, notes: 0 })).toBe("1 source");
    expect(countLabel({ sources: 3, notes: 1 })).toBe("3 sources · 1 note");
    expect(countLabel({ sources: 0, notes: 2 })).toBe("0 sources · 2 notes");
  });
});

// What settleChange calls, in order.
function recorder() {
  const calls: string[] = [];
  return {
    calls,
    close: () => calls.push("close"),
    refresh: async () => {
      calls.push("refresh");
    },
  };
}

describe("settleChange", () => {
  test("a removal closes the view before the list drops the source (issue #2)", async () => {
    const { calls, ...callbacks } = recorder();
    await settleChange({ ok: true }, { leaves: true, ...callbacks });
    expect(calls).toEqual(["close", "refresh"]);
  });

  test("a removal of a source already gone closes first too", async () => {
    const { calls, ...callbacks } = recorder();
    await settleChange(
      { ok: false, error: "Not found", notFound: true },
      { leaves: true, ...callbacks },
    );
    expect(calls).toEqual(["close", "refresh"]);
  });

  test("a rename closes once the list shows the new title", async () => {
    const { calls, ...callbacks } = recorder();
    await settleChange({ ok: true }, callbacks);
    expect(calls).toEqual(["refresh", "close"]);
  });

  test("a refused change keeps the dialog open", async () => {
    const { calls, ...callbacks } = recorder();
    await settleChange({ ok: false, error: "Too long" }, { leaves: true, ...callbacks });
    expect(calls).toEqual(["refresh"]);
  });
});

describe("withoutSource", () => {
  test("drops the one source, keeps the rest", () => {
    const data = panel(["ready", "failed"]);
    const [a, b] = data.sources;
    expect(withoutSource(data, a!.id).sources).toEqual([b!]);
    expect(data.sources).toHaveLength(2);
  });
});
