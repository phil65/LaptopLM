"use client";

import { Download } from "lucide-react";
import { cn } from "cn";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";
import { videoContentSchema, type VideoContent } from "@/lib/video/content";

import { AiGenerated } from "../audio-player";
import { formatDuration } from "./audio";

// The video overview (task 5.5): the MP4 from the owner-checked file route (it serves
// byte ranges, so the player seeks), its first slide as the poster, the "AI-generated"
// label, a download, and the narration as a transcript per slide: a slide's time jumps
// there, and the slide playing is marked. Everything shown comes from the model: plain
// React text only.

/** The slide playing at `time`: the last one that has started. */
export function slideAt(slides: VideoContent["slides"], time: number): number {
  let current = 0;
  slides.forEach((slide, index) => {
    if (slide.startSeconds <= time + 0.05) current = index;
  });
  return current;
}

export default function VideoViewer({ output }: { output: StudioOutputView }) {
  const parsed = videoContentSchema.safeParse(output.content);
  const mp4 = output.files.find((file) => file.role === "mp4");
  const poster = output.files.find((file) => file.role === "png");
  if (!parsed.success || !mp4) {
    return (
      <p role="alert" className="text-sm text-destructive">
        This video overview can&apos;t be shown.
      </p>
    );
  }
  return <Ready content={parsed.data} src={mp4.url} poster={poster?.url} />;
}

function Ready({
  content,
  src,
  poster,
}: {
  content: VideoContent;
  src: string;
  poster?: string;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [current, setCurrent] = useState(0);

  const seek = (index: number) => {
    const element = video.current;
    const slide = content.slides[index];
    if (!element || !slide) return;
    element.currentTime = slide.startSeconds;
    setCurrent(index);
    void element.play().catch(() => {
      // Autoplay refused: the position is set, the user presses play.
    });
  };

  return (
    <section aria-label="Video overview" className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <AiGenerated />
        <span>{formatDuration(content.durationSeconds)}</span>
      </div>
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- the transcript is below */}
      <video
        ref={video}
        controls
        preload="metadata"
        playsInline
        src={src}
        poster={poster}
        onTimeUpdate={(event) =>
          setCurrent(slideAt(content.slides, event.currentTarget.currentTime))
        }
        className="aspect-video w-full rounded-lg border bg-black"
      />
      <div>
        <Button variant="outline" className="rounded-full" asChild>
          <a href={src} download>
            <Download />
            Download
          </a>
        </Button>
      </div>
      <section aria-label="Transcript" className="grid gap-3">
        <h3 className="text-sm font-medium">Transcript</h3>
        <ol className="grid gap-3">
          {content.slides.map((slide, index) => (
            <li
              // The transcript is fixed once written: its order is its identity.
              // oxlint-disable-next-line react/no-array-index-key -- see above
              key={index}
              aria-current={index === current ? "true" : undefined}
              className={cn(
                "grid gap-1 rounded-lg border-l-2 border-transparent py-1 pl-3 text-sm",
                index === current && "border-primary bg-muted/40",
              )}
            >
              <button
                type="button"
                onClick={() => seek(index)}
                className="flex items-baseline gap-2 text-left font-medium hover:underline focus-visible:underline focus-visible:outline-none"
              >
                <span className="text-xs text-muted-foreground tabular-nums">
                  {formatDuration(slide.startSeconds)}
                </span>
                <span>{slide.heading}</span>
              </button>
              <p className="leading-relaxed text-muted-foreground">{slide.narration}</p>
            </li>
          ))}
        </ol>
      </section>
    </section>
  );
}
