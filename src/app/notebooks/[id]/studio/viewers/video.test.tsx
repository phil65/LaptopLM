import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import type { StudioOutputView } from "@/lib/studio-outputs/queries";
import type { VideoContent } from "@/lib/video/content";

import VideoViewer, { slideAt } from "./video";

const id = "00000000-0000-4000-8000-000000000001";
const url = (position: number) => `/api/studio-outputs/${id}/files/${position}`;

const content: VideoContent = {
  language: "en",
  durationSeconds: 75,
  slides: [
    {
      heading: "Plates",
      narration: "Welcome <b>all</b>.",
      startSeconds: 0,
      durationSeconds: 5,
      citations: [],
    },
    {
      heading: "Movement",
      narration: "They move.",
      startSeconds: 5,
      durationSeconds: 70,
      citations: [1],
    },
  ],
  citations: [],
};

function output(overrides: Partial<StudioOutputView> = {}): StudioOutputView {
  return {
    id,
    notebookId: "00000000-0000-4000-8000-000000000002",
    type: "video",
    status: "ready",
    progress: null,
    options: {},
    title: "Plates",
    content,
    files: [
      { role: "mp4", contentType: "video/mp4", size: 1, url: url(0) },
      { role: "png", contentType: "image/png", size: 1, index: 0, url: url(1) },
    ],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function render(view: StudioOutputView) {
  const html = renderToStaticMarkup(<VideoViewer output={view} />);
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
}

describe("the video viewer", () => {
  test("the player on the file route, its poster, the label, a download, the transcript", () => {
    const document = render(output());
    const video = document.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(url(0));
    expect(video.getAttribute("poster")).toBe(url(1));
    expect(video.hasAttribute("controls")).toBe(true);
    expect(document.body.textContent).toContain("AI-generated");
    expect(document.body.textContent).toContain("1:15");
    const download = document.querySelector("a[download]")!;
    expect(download.getAttribute("href")).toBe(url(0));
    const items = [...document.querySelectorAll("section[aria-label=Transcript] li")];
    expect(items.map((item) => item.querySelector("button")!.textContent)).toEqual([
      "0:00Plates",
      "0:05Movement",
    ]);
    expect(items[0]!.getAttribute("aria-current")).toBe("true");
    // The model's text as text, never markup.
    expect(document.body.textContent).toContain("Welcome <b>all</b>.");
    expect(document.querySelector("b")).toBeNull();
  });

  test("content it can't read, or no MP4: says so", () => {
    expect(render(output({ content: { nope: 1 } })).body.textContent).toContain(
      "can't be shown",
    );
    expect(render(output({ files: [] })).body.textContent).toContain("can't be shown");
  });

  test("slideAt: the last slide that has started", () => {
    expect(slideAt(content.slides, 0)).toBe(0);
    expect(slideAt(content.slides, 4.9)).toBe(0);
    expect(slideAt(content.slides, 5)).toBe(1);
    expect(slideAt(content.slides, 500)).toBe(1);
  });
});
