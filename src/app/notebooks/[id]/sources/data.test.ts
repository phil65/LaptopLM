import { describe, expect, test } from "bun:test";

import {
  iconKind,
  panelInterval,
  POLL_MS,
  precheckFile,
  topicPrompt,
  urlLines,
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
  expect(precheckFile({ name: "notes.txt", size: 10 }, 20)).toMatch(/^Upload a PDF/);
  expect(precheckFile({ name: "noextension", size: 10 }, 20)).toMatch(/^Upload a PDF/);
  expect(precheckFile({ name: "empty.png", size: 0 }, 20)).toBe("The file is empty.");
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
  expect(iconKind({ kind: "note", contentType: null })).toBe("note");
});

test("a topic chip asks about its topic", () => {
  expect(topicPrompt("Plate boundaries")).toBe("Tell me about Plate boundaries");
});
