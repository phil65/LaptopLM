// The workspace's layout as plain data (tested in layout-state.test.ts): which side
// columns are collapsed (remembered per browser), whether the studio's viewer is
// expanded, and the grid's columns for each case. The React side is
// ./workspace-layout.tsx.

export type Panel = "sources" | "chat" | "studio";
export type SidePanel = Exclude<Panel, "chat">;
export type Collapsed = Readonly<Record<SidePanel, boolean>>;

export const STORAGE_KEY = "laptoplm:columns";
export const NONE_COLLAPSED: Collapsed = { sources: false, studio: false };

/** The stored value, or nothing collapsed for anything else (absent, old, edited). */
export function parseCollapsed(raw: string | null): Collapsed {
  if (raw === null) return NONE_COLLAPSED;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return NONE_COLLAPSED;
    const { sources, studio } = value as Record<string, unknown>;
    return { sources: sources === true, studio: studio === true };
  } catch {
    return NONE_COLLAPSED;
  }
}

// Each a full class name, so Tailwind finds it. A collapsed column is a rail of icons;
// the chat takes what the side columns give up. Expanded, the studio's viewer gets two
// thirds and the sources make room as a rail (their stored state stays).
const COLUMNS = {
  open: "lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)]",
  sourcesRail: "lg:grid-cols-[3.5rem_minmax(0,2fr)_minmax(0,1fr)]",
  studioRail: "lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_3.5rem]",
  bothRails: "lg:grid-cols-[3.5rem_minmax(0,1fr)_3.5rem]",
  expanded: "lg:grid-cols-[3.5rem_minmax(0,1fr)_minmax(0,2fr)]",
} as const;

/** What each side column shows: the panel, or its rail. */
export function railsFor(
  collapsed: Collapsed,
  expanded: boolean,
): Readonly<Record<SidePanel, boolean>> {
  if (expanded) return { sources: true, studio: false };
  return collapsed;
}

/** The grid's columns from lg. */
export function columnsClass(collapsed: Collapsed, expanded: boolean): string {
  if (expanded) return COLUMNS.expanded;
  if (collapsed.sources && collapsed.studio) return COLUMNS.bothRails;
  if (collapsed.sources) return COLUMNS.sourcesRail;
  if (collapsed.studio) return COLUMNS.studioRail;
  return COLUMNS.open;
}

// The phone layout's tabs, in the columns' order.
export const PANELS: readonly Panel[] = ["sources", "chat", "studio"];

/** The tab a key moves to in the phone layout's tab list, or null for other keys. */
export function tabAfterKey(current: Panel, key: string): Panel | null {
  const index = PANELS.indexOf(current);
  switch (key) {
    case "ArrowRight":
      return PANELS[(index + 1) % PANELS.length]!;
    case "ArrowLeft":
      return PANELS[(index + PANELS.length - 1) % PANELS.length]!;
    case "Home":
      return PANELS[0]!;
    case "End":
      return PANELS.at(-1)!;
    default:
      return null;
  }
}
