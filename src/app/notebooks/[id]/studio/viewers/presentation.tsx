"use client";

import { ChevronLeft, ChevronRight, Download, Maximize, Minimize } from "lucide-react";
import { cn } from "cn";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  presentationContentSchema,
  type PresentationContent,
} from "@/lib/presentation/deck";
import type {
  StudioOutputFileView,
  StudioOutputView,
} from "@/lib/studio-outputs/queries";
import { pageDisplay } from "../../sources/passage";

// The presentation (task 5.4): its slides as the PNGs the job rendered, one at a time
// (a click on the slide, the arrow keys, Home and End on any of the viewer's controls;
// the thumbnails; fullscreen), the
// slide's speaker notes and sources below, and the PDF and PPTX as downloads through the
// owner-checked file route. Every text is the model's, so plain React text only.

/** The slide images in slide order. */
export function slideImages(
  files: readonly StudioOutputFileView[],
): StudioOutputFileView[] {
  return files
    .filter((file) => file.role === "png")
    .toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** The slide a key moves to, or null for a key the viewer doesn't use. */
export function slideForKey(key: string, current: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
      return Math.min(current + 1, count - 1);
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return Math.max(current - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

function deckOf(content: unknown): PresentationContent | null {
  const parsed = presentationContentSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
}

function pageText(
  page: number | null,
  label: string | null,
  seconds: number | null | undefined,
): string {
  if (seconds != null) return pageDisplay(null, null, { seconds }) ?? "";
  if (label) return `p. ${label}`;
  return page === null ? "" : `p. ${page}`;
}

export default function PresentationViewer({ output }: { output: StudioOutputView }) {
  const images = slideImages(output.files);
  const pdf = output.files.find((file) => file.role === "pdf");
  const pptx = output.files.find((file) => file.role === "pptx");
  const deck = deckOf(output.content);
  const [current, setCurrent] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const thumbnails = useRef<(HTMLButtonElement | null)[]>([]);

  const count = images.length;
  const index = Math.min(current, Math.max(count - 1, 0));
  const slide = deck?.slides[index];
  const image = images[index];

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stage.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // In fullscreen the keys work wherever the focus is (a click on the black bars around
  // the slide takes it off the controls). A key a control has handled is left alone.
  const shown = useRef(index);
  useEffect(() => {
    shown.current = index;
  }, [index]);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
        return;
      const next = slideForKey(event.key, shown.current, count);
      if (next === null) return;
      event.preventDefault();
      setCurrent(next);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [fullscreen, count]);

  // The current thumbnail stays in view (without scrolling the page around it).
  useEffect(() => {
    thumbnails.current[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);

  if (count === 0) {
    return (
      <p className="text-sm text-muted-foreground">This presentation has no slides.</p>
    );
  }

  const go = (next: number) => setCurrent(Math.min(Math.max(next, 0), count - 1));

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = slideForKey(event.key, index, count);
    if (next === null) return;
    event.preventDefault();
    go(next);
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      stage.current?.requestFullscreen().catch(() => {
        // Refused (an iframe without permission, an old browser): the inline view stays.
      });
    }
  };

  // A source once per page: several passages of one page read the same here.
  const sources = [
    ...new Set(
      (deck?.citations ?? [])
        .filter((citation) => slide?.citations.includes(citation.n))
        .map((citation) => {
          const page = pageText(citation.page, citation.pageLabel, citation.seconds);
          return page ? `${citation.sourceTitle}, ${page}` : citation.sourceTitle;
        }),
    ),
  ];
  const label = (position: number) =>
    deck?.slides[position]?.heading ?? `Slide ${position + 1}`;

  return (
    <section aria-label="Presentation" className="flex min-w-0 flex-col gap-3">
      <figure
        ref={stage}
        className={cn(
          "relative m-0 flex items-center justify-center overflow-hidden rounded-lg border bg-white",
          fullscreen && "rounded-none border-0 bg-black",
        )}
      >
        {/* A click on the slide goes on, as in a slide show; the arrow keys work on every
            control of the viewer. */}
        <button
          type="button"
          aria-label={`Slide ${index + 1} of ${count}: ${label(index)}. Next slide`}
          onClick={() => go(index + 1)}
          onKeyDown={onKeyDown}
          className="block w-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          {/* oxlint-disable-next-line nextjs/no-img-element -- our own files from the owner-checked route */}
          <img
            src={image!.url}
            alt={label(index)}
            className={cn(
              "aspect-video w-full object-contain",
              fullscreen && "h-full max-h-screen",
            )}
          />
        </button>
        <Button
          variant="secondary"
          size="icon-sm"
          aria-label="Previous slide"
          // Not `disabled`: a disabled button loses the focus, and the keys with it.
          aria-disabled={index === 0}
          onClick={() => go(index - 1)}
          onKeyDown={onKeyDown}
          className="absolute top-1/2 left-2 aria-disabled:opacity-40 -translate-y-1/2 opacity-80 shadow-sm hover:opacity-100"
        >
          <ChevronLeft />
        </Button>
        <Button
          variant="secondary"
          size="icon-sm"
          aria-label="Next slide"
          aria-disabled={index === count - 1}
          onClick={() => go(index + 1)}
          onKeyDown={onKeyDown}
          className="absolute top-1/2 right-2 aria-disabled:opacity-40 -translate-y-1/2 opacity-80 shadow-sm hover:opacity-100"
        >
          <ChevronRight />
        </Button>
        <Button
          variant="secondary"
          size="icon-sm"
          aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          onClick={toggleFullscreen}
          onKeyDown={onKeyDown}
          className="absolute right-2 bottom-2 opacity-80 shadow-sm hover:opacity-100"
        >
          {fullscreen ? <Minimize /> : <Maximize />}
        </Button>
      </figure>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Slide {index + 1} of {count}
        </p>
        <div className="flex gap-2">
          {pdf && (
            <Button asChild variant="outline" size="sm">
              <a href={pdf.url} download>
                <Download />
                PDF
              </a>
            </Button>
          )}
          {pptx && (
            <Button asChild variant="outline" size="sm">
              <a href={pptx.url} download>
                <Download />
                PowerPoint
              </a>
            </Button>
          )}
        </div>
      </div>

      {/* w-0 min-w-full: the strip scrolls within the viewer's width instead of widening
          its container (a flex item's minimum width is its content's). */}
      <ol
        aria-label="Slides"
        className="flex w-0 min-w-full gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]"
      >
        {images.map((file, position) => (
          <li key={file.url} className="shrink-0">
            <button
              type="button"
              ref={(element) => {
                thumbnails.current[position] = element;
              }}
              aria-label={`Slide ${position + 1}: ${label(position)}`}
              aria-current={position === index ? "true" : undefined}
              onClick={() => go(position)}
              onKeyDown={onKeyDown}
              className={cn(
                "block w-28 overflow-hidden rounded-md border-2 border-transparent bg-white outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                position === index ? "border-primary" : "opacity-70 hover:opacity-100",
              )}
            >
              {/* oxlint-disable-next-line nextjs/no-img-element -- our own files from the owner-checked route */}
              <img
                src={file.url}
                alt=""
                loading="lazy"
                className="aspect-video w-full object-contain"
              />
            </button>
          </li>
        ))}
      </ol>

      {slide && (slide.notes || sources.length > 0) && (
        <div className="space-y-2 rounded-lg border bg-muted/40 p-3 text-sm">
          {slide.notes && (
            <div>
              <h3 className="mb-1 font-medium">Speaker notes</h3>
              <p className="leading-6 whitespace-pre-line">{slide.notes}</p>
            </div>
          )}
          {sources.length > 0 && (
            <div>
              <h3 className="mb-1 font-medium">Sources</h3>
              <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                {sources.map((source) => (
                  <li key={source}>{source}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
