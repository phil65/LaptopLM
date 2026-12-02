import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import type { DataTableContent } from "@/lib/studio-outputs/data-table-content";

import type { StudioOutputView } from "../data";
import DataTableViewer from "./data-table";

// The data table's first render (sorting and the CSV are data-table-view.ts's, tested
// there): the headers as sort buttons, the values as text with their chips, an empty
// cell named, the label and the download; model text loads nothing.

const HOSTILE = '<img src=x onerror="alert(1)">';

const CONTENT: DataTableContent = {
  title: "Plates",
  columns: ["Plate", "Speed"],
  rows: [
    [
      { value: "Pacific", citations: [7] },
      { value: "10 cm/yr", citations: [7, 9] },
    ],
    [
      { value: HOSTILE, citations: [] },
      { value: "", citations: [] },
    ],
  ],
  citations: [
    {
      n: 7,
      sourceId: "00000000-0000-4000-8000-000000000001",
      sourceTitle: "Atlas",
      page: 23,
      pageLabel: "17",
      passage: "The Pacific plate moves 10 cm a year.",
    },
    {
      n: 9,
      sourceId: "00000000-0000-4000-8000-000000000002",
      sourceTitle: "Field notes",
      page: null,
      pageLabel: null,
      passage: "Fast.",
    },
  ],
};

function view(content: unknown): StudioOutputView {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    notebookId: "00000000-0000-4000-8000-0000000000bb",
    type: "data_table",
    status: "ready",
    progress: null,
    options: { columns: "Plate, speed", language: "en", customize: "" },
    title: "Plates",
    content: content as Record<string, unknown>,
    files: [],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function render(output: StudioOutputView) {
  const html = renderToStaticMarkup(<DataTableViewer output={output} />);
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body;
}

describe("DataTableViewer", () => {
  test("headers as sort buttons in a scrollable, named region", () => {
    const body = render(view(CONTENT));
    const region = body.querySelector("section");
    expect(region?.getAttribute("tabindex")).toBe("0");
    const caption = body.querySelector("caption");
    expect(region?.getAttribute("aria-labelledby")).toBe(caption!.id);
    expect(caption?.textContent).toBe("Plates: sortable by each column");
    const headers = [...body.querySelectorAll("th")];
    expect(headers.map((th) => th.textContent)).toEqual(["Plate", "Speed"]);
    expect(headers.every((th) => th.getAttribute("scope") === "col")).toBe(true);
    expect(headers.every((th) => th.querySelector("button"))).toBe(true);
    // Unsorted: no aria-sort yet.
    expect(headers.some((th) => th.hasAttribute("aria-sort"))).toBe(false);
  });

  test("values as text with numbered chips; an empty cell says so", () => {
    const body = render(view(CONTENT));
    const cells = [...body.querySelectorAll("tbody tr")].map((tr) =>
      Array.from(tr.querySelectorAll("td")),
    );
    expect(cells).toHaveLength(2);
    const chips = [...cells[0]![1]!.querySelectorAll("button")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["1", "2"]);
    expect(chips.map((chip) => chip.getAttribute("aria-label"))).toEqual([
      "Source 1: open Atlas, p. 17 (PDF p. 23) at the passage",
      "Source 2: open Field notes at the passage",
    ]);
    expect(cells[0]![0]!.textContent).toBe("Pacific1");
    expect(cells[1]![0]!.textContent).toBe(HOSTILE);
    expect(cells[1]![0]!.querySelector("button")).toBeNull();
    expect(cells[1]![1]!.textContent).toContain("Not in the sources");
  });

  test("the sources listed by number; the label; the download; nothing loads", () => {
    const body = render(view(CONTENT));
    const sources = [...body.querySelectorAll("ol li")].map((li) => li.textContent);
    expect(sources).toEqual([
      "1Source 1: Atlas, p. 17 (PDF p. 23)",
      "2Source 2: Field notes",
    ]);
    expect(body.textContent).toContain("AI-generated");
    expect(body.textContent).toContain("2 rows.");
    const buttons = [...body.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Download CSV");
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("[onerror]")).toBeNull();
  });

  test("content that isn't a table: a message", () => {
    for (const content of [
      null,
      { ...CONTENT, rows: [] },
      // A row short of a cell.
      { ...CONTENT, rows: [[{ value: "x", citations: [] }]] },
      // A cited number the citations don't list.
      {
        ...CONTENT,
        rows: [
          [
            { value: "x", citations: [3] },
            { value: "", citations: [] },
          ],
        ],
      },
    ]) {
      expect(render(view(content)).textContent).toBe("This table can't be shown.");
    }
  });
});
