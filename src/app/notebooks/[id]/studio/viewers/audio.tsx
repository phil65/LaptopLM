"use client";

import { Download, Pause, Play } from "lucide-react";
import { useMemo, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { audioContentSchema, type AudioContent } from "@/lib/audio/content";
import type { AudioFormat } from "@/lib/audio/options";
import type { Speaker } from "@/lib/audio/script";
import { turnStarts } from "@/lib/audio/turn-times";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

import { AiGenerated, useAudioPlayer } from "../audio-player";

// The audio overview (task 4.4): a player, the duration, a download, the "AI-generated"
// label and the transcript with the speakers' names. Inside the notebook's player
// (../audio-player.tsx) it plays there, and goes on when the viewer closes; on its own it
// plays inline. Everything shown comes from the model: plain React text only. A
// transcript line plays the audio from where that turn starts (estimated:
// src/lib/audio/turn-times.ts).

export const FORMAT_LABELS: Record<AudioFormat, string> = {
  "deep-dive": "Deep Dive",
  brief: "The Brief",
  critique: "The Critique",
  debate: "The Debate",
};

export const SPEAKER_NAMES: Record<Speaker, string> = { host: "Host", guest: "Guest" };

/** 4:05, or 1:02:03 from an hour. */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export default function AudioViewer({ output }: { output: StudioOutputView }) {
  if (output.status === "queued" || output.status === "running") {
    return <Making output={output} />;
  }
  if (output.status === "failed") {
    return (
      <p role="alert" className="text-sm text-destructive">
        {output.error ?? "This audio overview couldn't be made."}
      </p>
    );
  }
  const parsed = audioContentSchema.safeParse(output.content);
  const file = output.files.find((entry) => entry.role === "mp3");
  if (!parsed.success || !file) {
    return (
      <p role="alert" className="text-sm text-destructive">
        This audio overview can&apos;t be shown.
      </p>
    );
  }
  return <Ready output={output} content={parsed.data} src={file.url} />;
}

function Making({ output }: { output: StudioOutputView }) {
  const progress = output.progress;
  const step =
    progress?.step ?? (output.status === "queued" ? "Waiting to start" : "Starting");
  const share =
    progress?.total && progress.done !== undefined
      ? Math.round((progress.done / progress.total) * 100)
      : null;
  return (
    <div className="grid gap-2" aria-live="polite">
      <p className="text-sm text-muted-foreground">{step}…</p>
      <Progress
        value={share ?? 0}
        aria-label="Progress"
        className={share === null ? "animate-pulse" : ""}
      />
    </div>
  );
}

function Ready({
  output,
  content,
  src,
}: {
  output: StudioOutputView;
  content: AudioContent;
  src: string;
}) {
  const player = useAudioPlayer();
  const current = player?.track?.outputId === output.id;
  const playing = current && player?.playing;
  const inline = useRef<HTMLAudioElement>(null);
  const starts = useMemo(
    () => turnStarts(content.transcript, content.durationSeconds),
    [content],
  );
  const track = { outputId: output.id, src, title: output.title };

  function playFrom(seconds: number) {
    if (player) {
      player.seek(track, seconds);
      return;
    }
    const element = inline.current;
    if (!element) return;
    element.currentTime = seconds;
    // A refusal (autoplay rules) leaves it paused at the line; nothing to show.
    element.play().catch(() => {});
  }

  return (
    <article className="grid gap-4">
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <AiGenerated />
          <span>{FORMAT_LABELS[content.format]}</span>
          <span aria-hidden>·</span>
          <span>{formatDuration(content.durationSeconds)}</span>
        </div>
        {player ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className="rounded-full"
              onClick={() => (playing ? player.pause() : player.play(track))}
            >
              {playing ? <Pause /> : <Play />}
              {playing ? "Pause" : current ? "Resume" : "Play"}
            </Button>
            <DownloadButton src={src} />
          </div>
        ) : (
          <div className="grid gap-2">
            {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- the transcript is below */}
            <audio
              ref={inline}
              controls
              preload="metadata"
              src={src}
              className="w-full"
            />
            <div>
              <DownloadButton src={src} />
            </div>
          </div>
        )}
      </header>
      <section aria-label="Transcript" className="grid gap-3">
        <h3 className="text-sm font-medium">Transcript</h3>
        <p className="text-xs text-muted-foreground">
          Click a line to play from there (times are approximate).
        </p>
        <ol className="-mx-2 grid gap-1">
          {content.transcript.map((line, index) => {
            const start = starts[index] ?? 0;
            return (
              // The transcript is fixed once written: its order is its identity.
              // oxlint-disable-next-line react/no-array-index-key -- see above
              <li key={index}>
                <button
                  type="button"
                  onClick={() => playFrom(start)}
                  className="grid w-full grid-cols-[auto_1fr] gap-x-3 rounded-lg px-2 py-1.5 text-left text-sm leading-relaxed outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <span className="pt-px text-xs text-muted-foreground tabular-nums">
                    {formatDuration(start)}
                  </span>
                  <span>
                    <span className="font-medium">{SPEAKER_NAMES[line.speaker]}: </span>
                    <span className="text-muted-foreground">{line.text}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>
    </article>
  );
}

function DownloadButton({ src }: { src: string }) {
  return (
    <Button variant="outline" className="rounded-full" asChild>
      <a href={src} download>
        <Download />
        Download
      </a>
    </Button>
  );
}
