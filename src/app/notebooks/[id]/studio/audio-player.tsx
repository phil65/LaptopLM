"use client";

import { cn } from "cn";
import { Download, Gauge, Sparkles, X } from "lucide-react";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import {
  parseSpeed,
  SPEEDS,
  speedLabel,
  speedSnapshot,
  storeSpeed,
  subscribeSpeed,
  type Speed,
} from "./playback-speed";

// The notebook's audio player (task 4.4): one <audio> element for the whole notebook
// page, in a small bar at the bottom of the window, so an audio overview keeps playing
// while the user reads sources, chats, or opens another studio output. Viewers start and
// pause it through the context; without the provider (a viewer on its own) they play
// inline instead.

export type Track = {
  outputId: string;
  // The owner-checked file route (Range requests: seeking).
  src: string;
  title: string;
};

export type AudioPlayer = {
  track: Track | null;
  playing: boolean;
  // Loads the track (unless it is the current one) and plays it.
  play: (track: Track) => void;
  // Plays the track from that second (a transcript line).
  seek: (track: Track, seconds: number) => void;
  pause: () => void;
  // Stops and hides the player; with an output ID only if that output is playing (it
  // was deleted, its file is gone).
  close: (outputId?: string) => void;
};

// A CSS variable on the document: the height the bar covers at the bottom of the window
// (0 without it). The notebook's frame (../page.tsx) subtracts it.
export const PLAYER_SPACE = "--audio-player-space";

const PlayerContext = createContext<AudioPlayer | null>(null);

/** The notebook's player, or null outside <AudioPlayerProvider>. */
export function useAudioPlayer(): AudioPlayer | null {
  return use(PlayerContext);
}

export function AudioPlayerProvider({ children }: { children: ReactNode }) {
  const audio = useRef<HTMLAudioElement>(null);
  const bar = useRef<HTMLElement>(null);
  const [track, setTrack] = useState<Track | null>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);

  // What the element has loaded; state for the render, the ref for the handlers.
  const loaded = useRef<Track | null>(null);
  // A seek into a track whose metadata isn't loaded yet: done once it is.
  const pendingSeek = useRef<{ src: string; seconds: number } | null>(null);
  // The remembered speed (1 on the server, which has no storage). The element keeps it
  // across tracks through defaultPlaybackRate (a new source resets the rate).
  const speed = useSyncExternalStore<Speed>(subscribeSpeed, speedSnapshot, () => 1);
  useEffect(() => {
    const element = audio.current;
    if (!element) return;
    element.defaultPlaybackRate = speed;
    element.playbackRate = speed;
  }, [speed]);

  // From the click itself, not an effect after the render: browsers allow play() in
  // the user's gesture. The element is always rendered, so it's there to call.
  const play = useCallback((next: Track) => {
    const element = audio.current;
    if (!element) return;
    // Another track, or this one after it failed (offline for a moment): load it anew.
    // A seek still waiting for an earlier load isn't this play's (seek sets its own after).
    if (loaded.current?.src !== next.src || element.error !== null) {
      element.src = next.src;
      pendingSeek.current = null;
      setFailed(false);
    }
    loaded.current = next;
    setTrack(next);
    element.play().catch((error: unknown) => {
      // A pause or another track before playback started: nothing to show.
      if (error instanceof DOMException && error.name === "AbortError") return;
      // A late answer for a track that is no longer the loaded one isn't this one's.
      if (loaded.current?.src === next.src) setFailed(true);
    });
  }, []);

  const seek = useCallback(
    (next: Track, seconds: number) => {
      const element = audio.current;
      if (!element) return;
      const fresh = loaded.current?.src !== next.src || element.error !== null;
      play(next);
      // HAVE_METADATA: before it, the element has no duration to seek in.
      if (!fresh && element.readyState >= 1) {
        pendingSeek.current = null;
        element.currentTime = seconds;
      } else {
        pendingSeek.current = { src: next.src, seconds };
      }
    },
    [play],
  );

  const pause = useCallback(() => audio.current?.pause(), []);

  const close = useCallback((outputId?: string) => {
    if (outputId !== undefined && loaded.current?.outputId !== outputId) return;
    const element = audio.current;
    if (element) {
      element.pause();
      element.removeAttribute("src");
      element.load();
    }
    loaded.current = null;
    pendingSeek.current = null;
    setTrack(null);
    setFailed(false);
  }, []);

  // Leaving the notebook stops it (the element goes with the page); this also lets go of
  // the connection.
  useEffect(() => {
    const element = audio.current;
    return () => {
      element?.pause();
      element?.removeAttribute("src");
      // Without a load the element keeps its request open (the HTML loading algorithm).
      element?.load();
    };
  }, []);

  // The room the bar takes at the bottom of the window, for the page to keep free
  // (PLAYER_SPACE): the notebook's frame ends above it, so the bar never covers a
  // column's last rows (or, on phones, the chat's prompt box).
  const shown = track !== null;
  useEffect(() => {
    const element = bar.current;
    const root = document.documentElement;
    if (!shown || !element) {
      root.style.removeProperty(PLAYER_SPACE);
      return;
    }
    const measure = () => {
      const bottom = window.innerHeight - element.getBoundingClientRect().bottom;
      root.style.setProperty(PLAYER_SPACE, `${element.offsetHeight + 2 * bottom}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      root.style.removeProperty(PLAYER_SPACE);
    };
  }, [shown]);

  const value = useMemo(
    () => ({ track, playing, play, seek, pause, close }),
    [track, playing, play, seek, pause, close],
  );

  return (
    <PlayerContext value={value}>
      {children}
      <section
        ref={bar}
        aria-label="Audio player"
        hidden={!track}
        className={cn(
          "fixed inset-x-3 bottom-3 z-40 rounded-2xl border bg-card p-3 shadow-lg sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-96",
        )}
      >
        <div className="mb-2 flex min-w-0 items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm font-medium" title={track?.title}>
            {track?.title}
          </p>
          <AiGenerated />
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 shrink-0 px-2 tabular-nums"
                aria-label={`Playback speed: ${speedLabel(speed)}`}
              >
                <Gauge aria-hidden />
                {speedLabel(speed)}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                Playback speed
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={String(speed)}
                onValueChange={(choice) => storeSpeed(parseSpeed(choice))}
              >
                {SPEEDS.map((option) => (
                  <DropdownMenuRadioItem key={option} value={String(option)}>
                    {speedLabel(option)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          {track && (
            <Button variant="ghost" size="icon" className="size-8 shrink-0" asChild>
              <a href={track.src} download aria-label="Download audio">
                <Download />
              </a>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Close player"
            onClick={() => close()}
          >
            <X />
          </Button>
        </div>
        {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- the transcript is in the viewer */}
        <audio
          ref={audio}
          controls
          preload="metadata"
          className="h-10 w-full"
          onLoadedMetadata={(event) => {
            const element = event.currentTarget;
            const pending = pendingSeek.current;
            // Only the metadata of the track the seek is for (currentSrc is absolute).
            if (
              !pending ||
              element.currentSrc !== new URL(pending.src, location.href).href
            ) {
              return;
            }
            pendingSeek.current = null;
            element.currentTime = pending.seconds;
          }}
          onPlay={() => setPlaying(true)}
          onPlaying={() => setFailed(false)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => {
            // An element without a source (closed) reports an error too.
            if (audio.current?.getAttribute("src")) setFailed(true);
            pendingSeek.current = null;
            setPlaying(false);
          }}
        />
        {failed && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            This audio can&apos;t be played. It may have been deleted.
          </p>
        )}
      </section>
    </PlayerContext>
  );
}

/** The label every generated audio carries. */
export function AiGenerated({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground",
        className,
      )}
    >
      <Sparkles className="size-3" aria-hidden />
      AI-generated
    </span>
  );
}
