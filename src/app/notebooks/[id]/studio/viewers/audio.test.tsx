import { describe, expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { AudioContent } from "@/lib/audio/content";
import { turnStarts } from "@/lib/audio/turn-times";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

import { AudioPlayerProvider } from "../audio-player";
import AudioViewer, { formatDuration } from "./audio";

const ID = "00000000-0000-4000-8000-0000000000aa";
const URL = `/api/studio-outputs/${ID}/files/0`;

const content: AudioContent = {
  format: "deep-dive",
  language: "en",
  durationSeconds: 125.4,
  transcript: [
    { speaker: "host", text: "Plates move a few centimetres a year." },
    { speaker: "guest", text: "Wait, <b>really</b>?" },
  ],
};

function output(overrides: Partial<StudioOutputView> = {}): StudioOutputView {
  return {
    id: ID,
    notebookId: "00000000-0000-4000-8000-0000000000bb",
    type: "audio",
    status: "ready",
    progress: null,
    options: {},
    title: "Plates and volcanoes",
    content,
    files: [{ role: "mp3", contentType: "audio/mpeg", size: 1000, url: URL }],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

const render = (view: StudioOutputView) =>
  renderToStaticMarkup(<AudioViewer output={view} />);

describe("AudioViewer", () => {
  test("ready, on its own: an inline player on the file route, a download, the label", () => {
    const html = render(output());
    expect(html).toContain(`<audio controls="" preload="metadata" src="${URL}"`);
    expect(html).toMatch(new RegExp(`<a[^>]*href="${URL}"[^>]*download=""`));
    expect(html).toContain("AI-generated");
    expect(html).toContain("Deep Dive");
    expect(html).toContain("2:05");
  });

  test("the transcript with the speakers' names, the model's text as text", () => {
    const html = render(output());
    expect(html).toContain("Host: </span>");
    expect(html).toContain("Plates move a few centimetres a year.");
    expect(html).toContain("Guest: </span>");
    // Escaped, never markup.
    expect(html).toContain("Wait, &lt;b&gt;really&lt;/b&gt;?");
    expect(html).not.toContain("<b>really");
  });

  test("each transcript line is a button with where it starts (estimated)", () => {
    const html = render(output());
    const [, second] = turnStarts(content.transcript, content.durationSeconds);
    expect(html.match(/<li><button type="button"/g)).toHaveLength(2);
    expect(html).toContain(">0:00</span>");
    expect(html).toContain(`>${formatDuration(second!)}</span>`);
    expect(formatDuration(second!)).toBe("1:21");
  });

  test("inside the notebook's player: a play button, the one <audio> is the player's", () => {
    const html = renderToStaticMarkup(
      <AudioPlayerProvider>
        <AudioViewer output={output()} />
      </AudioPlayerProvider>,
    );
    expect(html).toContain(">Play</button>");
    // Only the player's element, without a source until something plays.
    expect(html.match(/<audio/g)).toHaveLength(1);
    expect(html).not.toContain(`<audio controls="" preload="metadata" src=`);
    expect(html).toMatch(/<section aria-label="Audio player" hidden=""/);
  });

  test("while it's made: the step and how far", () => {
    const html = render(
      output({
        status: "running",
        content: null,
        files: [],
        progress: { step: "Recording part 2 of 4", done: 1, total: 4 },
      }),
    );
    expect(html).toContain("Recording part 2 of 4…");
    expect(html).toContain("translateX(-75%)");
    expect(render(output({ status: "queued", content: null, files: [] }))).toContain(
      "Waiting to start…",
    );
  });

  test("failed: the job's message", () => {
    const html = render(
      output({ status: "failed", content: null, files: [], error: "Too long." }),
    );
    expect(html).toContain("Too long.");
  });

  test("content that doesn't fit, or no MP3: a message, no player", () => {
    for (const view of [
      output({ content: { transcript: "nope" } }),
      output({ files: [] }),
    ]) {
      const html = render(view);
      expect(html).toContain("can&#x27;t be shown");
      expect(html).not.toContain("<audio");
    }
  });
});

describe("formatDuration", () => {
  test("minutes and seconds, hours from an hour", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(59.6)).toBe("1:00");
    expect(formatDuration(305)).toBe("5:05");
    expect(formatDuration(3723)).toBe("1:02:03");
    expect(formatDuration(-3)).toBe("0:00");
  });
});
