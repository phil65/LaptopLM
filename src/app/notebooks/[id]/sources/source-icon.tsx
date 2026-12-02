import {
  FileAudio,
  FileImage,
  FileText,
  FileType,
  Globe,
  Presentation,
  SquarePlay,
  StickyNote,
  Type,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";

import { iconKind, type IconSource } from "./data";

// A colour per file type, as NotebookLM's list has: the icon says what a row is at a glance.
const ICONS = {
  pdf: { icon: FileText, className: "text-red-600 dark:text-red-400" },
  word: { icon: FileType, className: "text-blue-600 dark:text-blue-400" },
  slides: { icon: Presentation, className: "text-orange-600 dark:text-orange-400" },
  image: { icon: FileImage, className: "text-violet-600 dark:text-violet-400" },
  audio: { icon: FileAudio, className: "text-emerald-600 dark:text-emerald-400" },
  web: { icon: Globe, className: "text-sky-600 dark:text-sky-400" },
  youtube: { icon: SquarePlay, className: "text-red-600 dark:text-red-400" },
  text: { icon: Type, className: "text-muted-foreground" },
  note: { icon: StickyNote, className: "text-amber-600 dark:text-amber-400" },
} satisfies Record<ReturnType<typeof iconKind>, { icon: LucideIcon; className: string }>;

export function SourceIcon({
  source,
  className,
}: {
  source: IconSource;
  className?: string;
}) {
  const kind = iconKind(source);
  const { icon: Icon, className: tone } = ICONS[kind];
  // Decorative: where the type matters, it's written out (the view) or described (a row).
  return <Icon className={cn("size-4 shrink-0", tone, className)} aria-hidden />;
}
