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
import { pageDisplay } from "@/lib/citation-place";

// The presentation (task 5.4): its slides as the PNGs the job rendered, one at a time
// (a click on the slide, the arrows below it, the arrow keys, Home and End on any of the
// viewer's controls; the thumbnails; fullscreen), the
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
  const toggle = useRef<HTMLButtonElement>(null);
  const thumbnails = useRef<(HTMLButtonElement | null)[]>([]);

  const count = images.length;
  const index = Math.min(current, Math.max(count - 1, 0));
  const slide = deck?.slides[index];
  const image = images[index];

  useEffect(() => {
    const onChange = () => {
      setFullscreen(document.fullscreenElement === stage.current);
      // The toggle moves between the row below the slide and the fullscreen bar: the
      // focus follows it instead of falling to the page, and the keys with it (Gemini
      // review 7).
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) {
          toggle.current?.focus();
        }
      });
    };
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

  // Opaque over the slide in fullscreen; outlined in the row below it.
  const controlVariant = fullscreen ? "secondary" : "outline";
  const previous = (
    <Button
      variant={controlVariant}
      size="icon-sm"
      aria-label="Previous slide"
      // Not `disabled`: a disabled button loses the focus, and the keys with it.
      aria-disabled={index === 0}
      onClick={() => go(index - 1)}
      onKeyDown={onKeyDown}
      className="aria-disabled:opacity-40"
    >
      <ChevronLeft />
    </Button>
  );
  const next = (
    <Button
      variant={controlVariant}
      size="icon-sm"
      aria-label="Next slide"
      aria-disabled={index === count - 1}
      onClick={() => go(index + 1)}
      onKeyDown={onKeyDown}
      className="aria-disabled:opacity-40"
    >
      <ChevronRight />
    </Button>
  );
  const fullscreenToggle = (
    <Button
      ref={toggle}
      variant={controlVariant}
      size="icon-sm"
      aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
      onClick={toggleFullscreen}
      onKeyDown={onKeyDown}
    >
      {fullscreen ? <Minimize /> : <Maximize />}
    </Button>
  );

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
        {/* In fullscreen the controls sit at the bottom edge, as small as they are (a
            click beside them still goes on). With a mouse they show when the pointer or
            the focus gets there: the slide fills the screen, they'd cover its text. A
            touch screen has no pointer to show them: there they stay. */}
        {fullscreen && (
          <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-2 rounded-full p-2 opacity-90 transition-opacity pointer-fine:opacity-0 pointer-fine:focus-within:opacity-100 pointer-fine:hover:opacity-100">
            {previous}
            {next}
            {fullscreenToggle}
          </div>
        )}
      </figure>

      {/* Inline, the controls are below the slide (issue #3: on it, the previous arrow
          covered left-aligned titles). */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {!fullscreen && previous}
          <p
            className="px-1 text-sm text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            Slide {index + 1} of {count}
          </p>
          {!fullscreen && next}
        </div>
        <div className="flex gap-2">
          {!fullscreen && fullscreenToggle}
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
