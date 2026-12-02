import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import type { InfographicContent } from "@/lib/studio-outputs/infographic-content";

import type { StudioOutputView } from "../data";
import InfographicViewer from "./infographic";

// The infographic's viewer, first render: the image from our file route with the brief
// as its alt text, the facts as text with their sources, the label and the download;
// model text loads nothing.

const HOSTILE = '<img src=x onerror="alert(1)">';

const CONTENT: InfographicContent = {
  title: "Rents",
  facts: [
    {
      figure: "12%",
      label: "rent rise in 2025",
      detail: "Fastest in a decade.",
      citations: [1],
    },
    { figure: "3", label: HOSTILE, detail: "", citations: [] },
    { figure: "1998", label: "the last such rise", detail: "", citations: [1] },
  ],
  layout: "grid",
  orientation: "landscape",
  image: { width: 1376, height: 768 },
  citations: [
    {
      n: 1,
      sourceId: "00000000-0000-4000-8000-000000000001",
      sourceTitle: "Annual report",
      page: 23,
      pageLabel: "17",
      passage: "Rents rose by 12%.",
    },
  ],
};

const FILE_URL = "/api/studio-outputs/00000000-0000-4000-8000-0000000000aa/files/0";

function view(content: unknown, files = true): StudioOutputView {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    notebookId: "00000000-0000-4000-8000-0000000000bb",
    type: "infographic",
    status: "ready",
    progress: null,
    options: {},
    title: "Rents",
    content: content as Record<string, unknown>,
    files: files
      ? [{ role: "image", contentType: "image/jpeg", size: 1000, url: FILE_URL }]
      : [],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function render(output: StudioOutputView) {
  const html = renderToStaticMarkup(<InfographicViewer output={output} />);
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body;
}

describe("InfographicViewer", () => {
  test("the image, its alt text from the brief, its size reserved", () => {
    const body = render(view(CONTENT));
    const images = [...body.querySelectorAll("img")];
    expect(images).toHaveLength(1);
    const [image] = images;
    expect(image!.getAttribute("src")).toBe(FILE_URL);
    expect(image!.getAttribute("width")).toBe("1376");
    expect(image!.getAttribute("height")).toBe("768");
    expect(image!.getAttribute("alt")).toBe(
      `Infographic: Rents. 12% rent rise in 2025; 3 ${HOSTILE}; 1998 the last such rise.`,
    );
    const zoom = image!.closest("button");
    expect(zoom?.getAttribute("aria-label")).toBe("Show the infographic full size");
  });

  test("the facts as text with their sources; the label; the download", () => {
    const body = render(view(CONTENT));
    const facts = [...body.querySelectorAll("section[aria-label='Key facts'] li")];
    expect(facts.map((li) => li.querySelector("p")?.textContent)).toEqual([
      "12% rent rise in 2025",
      `3 ${HOSTILE}`,
      "1998 the last such rise",
    ]);
    expect(facts[0]!.textContent).toContain("Fastest in a decade.");
    expect(facts[0]!.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Open Annual report, p. 17 (PDF p. 23) at the passage",
    );
    expect(facts[1]!.querySelector("button")).toBeNull();
    expect(body.textContent).toContain("AI-generated");
    const download = [...body.querySelectorAll("a")].find(
      (a) => a.textContent === "Download",
    );
    expect(download?.getAttribute("href")).toBe(FILE_URL);
    expect(download?.hasAttribute("download")).toBe(true);
  });

  test("model text loads nothing and runs nothing", () => {
    const body = render(view(CONTENT));
    expect(body.querySelectorAll("img")).toHaveLength(1);
    expect(body.querySelector("[onerror]")).toBeNull();
  });

  test("content that isn't an infographic, or no image: a message", () => {
    for (const output of [
      view(null),
      view({ ...CONTENT, facts: [] }),
      view({ ...CONTENT, image: { width: 0, height: 1 } }),
      view(CONTENT, false),
    ]) {
      expect(render(output).textContent).toBe("This infographic can't be shown.");
    }
  });
});
