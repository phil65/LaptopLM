import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import type { PresentationContent } from "@/lib/presentation/deck";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

import PresentationViewer, { slideForKey, slideImages } from "./presentation";

const id = "00000000-0000-4000-8000-000000000001";
const url = (position: number) => `/api/studio-outputs/${id}/files/${position}`;

const content: PresentationContent = {
  title: "Plates",
  language: "en",
  markdown: "---\nmarp: true\n---\n",
  slides: [
    {
      kind: "title",
      heading: "Plates",
      subtitle: "How they move",
      bullets: [],
      notes: "Welcome <b>all</b>.",
      citations: [],
    },
    {
      kind: "content",
      heading: "Movement",
      subtitle: "",
      bullets: ["Slowly"],
      notes: "",
      citations: [1, 2],
    },
  ],
  citations: [
    {
      n: 1,
      sourceId: "s",
      sourceTitle: "Geology",
      page: 3,
      pageLabel: null,
      passage: "…",
    },
    {
      n: 2,
      sourceId: "s",
      sourceTitle: "Geology",
      page: 3,
      pageLabel: null,
      passage: "…",
    },
  ],
};

function output(overrides: Partial<StudioOutputView> = {}): StudioOutputView {
  return {
    id,
    notebookId: "00000000-0000-4000-8000-000000000002",
    type: "presentation",
    status: "ready",
    progress: null,
    options: {},
    title: "Plates",
    content,
    // Out of order on purpose: the viewer orders the PNGs by index.
    files: [
      { role: "png", contentType: "image/png", size: 1, index: 1, url: url(0) },
      { role: "png", contentType: "image/png", size: 1, index: 0, url: url(1) },
      { role: "pdf", contentType: "application/pdf", size: 1, url: url(2) },
      { role: "pptx", contentType: "application/vnd…", size: 1, url: url(3) },
    ],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function render(view: StudioOutputView) {
  const html = renderToStaticMarkup(<PresentationViewer output={view} />);
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
}

describe("the presentation viewer", () => {
  test("the first slide, thumbnails in slide order, downloads, the slide's notes", () => {
    const document = render(output());
    const main = document.querySelector("figure img")!;
    expect(main.getAttribute("src")).toBe(url(1));
    expect(main.getAttribute("alt")).toBe("Plates");
    const thumbs = [...document.querySelectorAll("ol[aria-label=Slides] button")];
    expect(thumbs.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Slide 1: Plates",
      "Slide 2: Movement",
    ]);
    expect(thumbs[0]!.getAttribute("aria-current")).toBe("true");
    expect(
      [...document.querySelectorAll("ol img")].map((img) => img.getAttribute("src")),
    ).toEqual([url(1), url(0)]);
    const links = [...document.querySelectorAll("a[download]")];
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["PDF", url(2)],
      ["PowerPoint", url(3)],
    ]);
    // The model's notes as text, never markup.
    expect(document.body.textContent).toContain("Welcome <b>all</b>.");
    expect(document.querySelector("b")).toBeNull();
    expect(document.body.textContent).toContain("Slide 1 of 2");
    // Not disabled: a disabled button would drop the focus, and the keys with it
    // (review 5.4 #5).
    const previous = document.querySelector('[aria-label="Previous slide"]')!;
    expect(previous.hasAttribute("disabled")).toBe(false);
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    expect(
      document.querySelector('[aria-label="Next slide"]')!.getAttribute("aria-disabled"),
    ).toBe("false");
  });

  test("without content or downloads it still shows the slides", () => {
    const document = render(
      output({
        content: { nonsense: true },
        files: [
          { role: "png", contentType: "image/png", size: 1, index: 0, url: url(0) },
        ],
      }),
    );
    expect(document.querySelector("figure img")!.getAttribute("alt")).toBe("Slide 1");
    expect(document.querySelectorAll("a[download]")).toHaveLength(0);
  });

  test("no slides: says so", () => {
    expect(render(output({ files: [] })).body.textContent).toContain("has no slides");
  });

  test("slideImages and slideForKey", () => {
    expect(slideImages(output().files).map((file) => file.index)).toEqual([0, 1]);
    expect(slideForKey("ArrowRight", 0, 3)).toBe(1);
    expect(slideForKey("ArrowRight", 2, 3)).toBe(2);
    expect(slideForKey("ArrowLeft", 0, 3)).toBe(0);
    expect(slideForKey("PageUp", 2, 3)).toBe(1);
    expect(slideForKey("End", 0, 3)).toBe(2);
    expect(slideForKey("Home", 2, 3)).toBe(0);
    expect(slideForKey("a", 0, 3)).toBeNull();
    expect(slideForKey("ArrowRight", 0, 0)).toBeNull();
  });
});
