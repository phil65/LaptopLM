"use client";

import { Download, Maximize2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  infographicAlt,
  infographicContent,
  type InfographicContent,
} from "@/lib/studio-outputs/infographic-content";
import type { StudyCitation } from "@/lib/studio-outputs/study-content";
import { cn } from "@/lib/utils";

import { AiGenerated } from "../audio-player";
import type { StudioOutputView } from "../data";
import { SourceRefs } from "./source-refs";

// An infographic (task 5.6): the image, fit to the panel (a click opens it fit to the
// window, another shows its actual size, scrollable), a download, the "AI-generated" label, and the brief it was drawn from as
// text: its facts with the sources they rest on. The alt text comes from the brief too.
// Everything shown is model output: plain React text, checked against its schema first;
// the image is our own file route's (same origin, as the CSP wants).

export default function InfographicViewer({ output }: { output: StudioOutputView }) {
  const parsed = infographicContent.safeParse(output.content);
  const file = output.files.find((entry) => entry.role === "image");
  if (!parsed.success || !file) {
    return (
      <p role="alert" className="text-sm text-destructive">
        This infographic can&apos;t be shown.
      </p>
    );
  }
  return <Infographic content={parsed.data} src={file.url} title={output.title} />;
}

// Fit to the window first (nothing to scroll), then a click shows every pixel (a
// phone's way to read the small print), scrollable.
function FullSize({
  src,
  alt,
  width,
  height,
}: {
  src: string;
  alt: string;
  width: number;
  height: number;
}) {
  const [actual, setActual] = useState(false);
  return (
    <button
      type="button"
      aria-pressed={actual}
      aria-label="Actual size"
      onClick={() => setActual((value) => !value)}
      className={cn(
        "block rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        actual ? "cursor-zoom-out" : "cursor-zoom-in",
      )}
    >
      {/* oxlint-disable-next-line nextjs/no-img-element -- as in the panel */}
      <img
        src={src}
        alt={alt}
        width={width}
        height={height}
        className={
          actual ? "max-w-none" : "h-auto max-h-[calc(100dvh-5rem)] w-auto max-w-full"
        }
      />
    </button>
  );
}

export function Infographic({
  content,
  src,
  title,
}: {
  content: InfographicContent;
  src: string;
  title: string;
}) {
  const [full, setFull] = useState(false);
  const alt = infographicAlt(content);
  const { width, height } = content.image;
  const citations = new Map(content.citations.map((citation) => [citation.n, citation]));
  const refs = (numbers: readonly number[]) =>
    numbers.flatMap((n): StudyCitation[] => {
      const citation = citations.get(n);
      return citation ? [citation] : [];
    });

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <AiGenerated />
        <span className="text-xs text-muted-foreground">
          Check the figures against the sources below.
        </span>
      </div>

      <Dialog open={full} onOpenChange={setFull}>
        <DialogTrigger asChild>
          <button
            type="button"
            aria-label="Show the infographic full size"
            className="group relative block w-full cursor-zoom-in overflow-hidden rounded-lg bg-muted ring-1 ring-foreground/10 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {/* oxlint-disable-next-line nextjs/no-img-element -- a private file behind the owner check; next/image would proxy and cache it */}
            <img
              src={src}
              alt={alt}
              width={width}
              height={height}
              className="mx-auto h-auto max-h-[70vh] w-full object-contain"
            />
            <span className="absolute right-2 bottom-2 rounded-full bg-background/80 p-1.5 text-foreground opacity-80 shadow-sm group-hover:opacity-100">
              <Maximize2 className="size-4" aria-hidden />
            </span>
          </button>
        </DialogTrigger>
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-auto overflow-auto p-2 pt-10 sm:max-w-[calc(100%-2rem)]">
          <DialogTitle className="sr-only">{title}</DialogTitle>
          <DialogDescription className="sr-only">
            The infographic, fit to the window; its button shows it at its actual size.
          </DialogDescription>
          <FullSize src={src} alt={alt} width={width} height={height} />
        </DialogContent>
      </Dialog>

      <div>
        <Button variant="outline" className="rounded-full" asChild>
          <a href={src} download>
            <Download />
            Download
          </a>
        </Button>
      </div>

      <section aria-label="Key facts" className="grid gap-3">
        <h4 className="text-sm font-medium">Key facts</h4>
        <ol className="grid gap-3">
          {content.facts.map((fact, index) => (
            // The facts are fixed once written: their order is their identity.
            // oxlint-disable-next-line react/no-array-index-key -- see above
            <li key={index} className="grid gap-1 text-sm leading-relaxed">
              <p>
                <span className="font-semibold tabular-nums">{fact.figure}</span>{" "}
                {fact.label}
              </p>
              {fact.detail && <p className="text-muted-foreground">{fact.detail}</p>}
              <SourceRefs citations={refs(fact.citations)} />
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
