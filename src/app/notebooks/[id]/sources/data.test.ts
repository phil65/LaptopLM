import { describe, expect, test } from "bun:test";

import {
  iconKind,
  panelInterval,
  POLL_MS,
  precheckFile,
  readChatDraft,
  storeChatDraft,
  topicPrompt,
  urlLines,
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
): PanelData {
  return {
    notebook: { summary: null, summaryStatus, suggestedQuestions: [] },
    sources: statuses.map(item),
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

test("the chat draft: per notebook", () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  } as Pick<Storage, "getItem" | "setItem"> as Storage;
  storeChatDraft("a", topicPrompt("Plate boundaries"), store);
  expect(readChatDraft("a", store)).toBe("Tell me about Plate boundaries");
  expect(readChatDraft("b", store)).toBeNull();
});
