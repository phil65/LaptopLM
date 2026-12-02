import {
  AudioLines,
  ChartColumn,
  FileText,
  Layers,
  ListChecks,
  Network,
  Presentation,
  Table2,
  Video,
  type LucideIcon,
} from "lucide-react";

import { DEFAULT_TITLES, type StudioOutputType } from "@/lib/studio-outputs/options";
import { cn } from "@/lib/utils";

// How the studio shows each kind of output: its tile's label (the tile button's
// accessible name, which E2E tests find it by), a tooltip, an icon in a colour of its
// own (NotebookLM's, docs/research/2026-12-01-notebooklm.md 4.1).

export type TileKind = StudioOutputType | "reports";

type Look = { label: string; hint: string; icon: LucideIcon; tone: string };

export const LOOKS: Record<TileKind, Look> = {
  audio: {
    label: DEFAULT_TITLES.audio,
    hint: "A podcast-style conversation about your sources",
    icon: AudioLines,
    tone: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  },
  presentation: {
    label: DEFAULT_TITLES.presentation,
    hint: "Slides from your sources, as PDF and PowerPoint",
    icon: Presentation,
    tone: "bg-pink-500/10 text-pink-700 dark:text-pink-300",
  },
  video: {
    label: DEFAULT_TITLES.video,
    hint: "Narrated slides that explain your sources",
    icon: Video,
    tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  mind_map: {
    label: DEFAULT_TITLES.mind_map,
    hint: "The topics of your sources as a tree",
    icon: Network,
    tone: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
  },
  reports: {
    label: "Reports",
    hint: "Briefing doc, study guide, FAQ, timeline, or your own format",
    icon: FileText,
    tone: "bg-rose-500/10 text-rose-700 dark:text-rose-300",
  },
  flashcards: {
    label: DEFAULT_TITLES.flashcards,
    hint: "Cards to learn from, with the answer on the back",
    icon: Layers,
    tone: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  quiz: {
    label: DEFAULT_TITLES.quiz,
    hint: "Questions to test yourself, with hints",
    icon: ListChecks,
    tone: "bg-teal-500/10 text-teal-700 dark:text-teal-300",
  },
  infographic: {
    label: DEFAULT_TITLES.infographic,
    hint: "One image with the key facts",
    icon: ChartColumn,
    tone: "bg-orange-500/10 text-orange-700 dark:text-orange-300",
  },
  data_table: {
    label: DEFAULT_TITLES.data_table,
    hint: "A table with the columns you describe",
    icon: Table2,
    tone: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
};

// The grid's order, NotebookLM's, with the data table last.
export const TILE_ORDER: TileKind[] = [
  "audio",
  "presentation",
  "video",
  "mind_map",
  "reports",
  "flashcards",
  "quiz",
  "infographic",
  "data_table",
];

export function TypeIcon({ kind, className }: { kind: TileKind; className?: string }) {
  const { icon: Icon, tone } = LOOKS[kind];
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg",
        tone,
        className,
      )}
      aria-hidden
    >
      <Icon className="size-4" />
    </span>
  );
}
