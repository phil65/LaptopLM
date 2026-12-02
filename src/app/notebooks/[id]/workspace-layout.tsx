"use client";

import { cn } from "cn";
import {
  BookOpen,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  WandSparkles,
  type LucideIcon,
} from "lucide-react";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import {
  columnsClass,
  NONE_COLLAPSED,
  PANELS,
  parseCollapsed,
  railsFor,
  STORAGE_KEY,
  tabAfterKey,
  type Collapsed,
  type Panel,
  type SidePanel,
} from "./layout-state";

// The notebook's three columns and how they're laid out (task 6.4). From lg, the side
// columns collapse to rails of icons (remembered per browser), and a studio viewer can be
// expanded to two thirds of the width (NotebookLM widens its studio panel for an output);
// narrower, the columns are tabs, one at a time. The panels stay mounted in every case,
// so a collapse or a tab change keeps what they show (an open source, a quiz's answers,
// an audio overview playing).

export const PANEL_LABELS: Record<Panel, string> = {
  sources: "Sources",
  chat: "Chat",
  studio: "Studio",
};

const TAB_ICONS: Record<Panel, LucideIcon> = {
  sources: BookOpen,
  chat: MessageSquare,
  studio: WandSparkles,
};

// The collapsed columns, in localStorage. In memory too: storage can refuse writes
// (private modes, a full quota), and the toggle should still work for the page's life.
let memory: Collapsed | null = null;
const listeners = new Set<() => void>();

function readCollapsed(): Collapsed {
  if (memory) return memory;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage unavailable: nothing remembered.
  }
  memory = parseCollapsed(raw);
  return memory;
}

function writeCollapsed(next: Collapsed): void {
  memory = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Kept in memory only.
  }
  for (const listener of listeners) listener();
}

function subscribeCollapsed(onChange: () => void): () => void {
  listeners.add(onChange);
  // Another tab changed it.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    memory = parseCollapsed(event.newValue);
    onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement &&
      !["checkbox", "radio", "button", "submit", "range"].includes(target.type))
  );
}

// The phone layout's tab, for the page's life (not stored): outside React state, since
// the loading frame and the loaded notebook are two layouts one after the other, and a
// tab picked while the first was shown must still be the tab in the second.
let currentTab: Panel = "chat";
const tabListeners = new Set<() => void>();

function setCurrentTab(tab: Panel): void {
  if (tab === currentTab) return;
  currentTab = tab;
  for (const listener of tabListeners) listener();
}

function subscribeTab(onChange: () => void): () => void {
  tabListeners.add(onChange);
  return () => tabListeners.delete(onChange);
}

// Below Tailwind's lg, in its own terms (`max-lg:` is `width < 64rem`): no gap between
// the two at a fractional width (review 6.4 #7).
const NARROW = "(width < 64rem)";

function subscribeNarrow(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

type Layout = {
  // The phone and tablet layout: tabs instead of columns.
  narrow: boolean;
  // What each side column shows as a rail now (never while narrow).
  rails: Readonly<Record<SidePanel, boolean>>;
  collapse: (panel: SidePanel, collapsed: boolean) => void;
  // A studio viewer at two thirds of the width (never while narrow).
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  tab: Panel;
  // Brings a panel into view: its tab, or its column out of its rail.
  reveal: (panel: Panel) => void;
  // Whether a change of the columns animates (not before the first frame).
  animate: boolean;
};

const STATIC: Layout = {
  narrow: false,
  rails: NONE_COLLAPSED,
  collapse: () => {},
  expanded: false,
  setExpanded: () => {},
  tab: "chat",
  reveal: () => {},
  animate: false,
};

const LayoutContext = createContext<Layout | null>(null);

/** The workspace's layout; outside it (a viewer on its own, in tests) a fixed one. */
export function useWorkspaceLayout(): Layout {
  return use(LayoutContext) ?? STATIC;
}

export function WorkspaceLayout({ children }: { children: ReactNode }) {
  // The server's (and hydration's) snapshot is the default: columns open, not narrow.
  const collapsed = useSyncExternalStore(
    subscribeCollapsed,
    readCollapsed,
    () => NONE_COLLAPSED,
  );
  const narrow = useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
  const [expandedState, setExpanded] = useState(false);
  const tab = useSyncExternalStore(
    subscribeTab,
    () => currentTab,
    () => "chat" as const,
  );
  const expanded = expandedState && !narrow;
  const rails = useMemo(
    () => (narrow ? NONE_COLLAPSED : railsFor(collapsed, expanded)),
    [narrow, collapsed, expanded],
  );
  // The columns animate their changes, but not the first one: a column remembered as
  // collapsed is a rail from the start (the server rendered it open).
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setAnimate(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const collapse = useCallback((panel: SidePanel, value: boolean) => {
    // A collapsed studio has no viewer to show expanded; an opened sources column
    // takes its room back from an expanded one.
    setExpanded(false);
    const current = readCollapsed();
    if (current[panel] !== value) writeCollapsed({ ...current, [panel]: value });
  }, []);

  const reveal = useCallback(
    (panel: Panel) => {
      // The tab too, whatever the width: it only shows below lg, where the CSS decides.
      setCurrentTab(panel);
      if (narrow) return;
      if (panel === "chat") return;
      if (panel === "sources" && expanded) setExpanded(false);
      if (readCollapsed()[panel]) collapse(panel, false);
    },
    [collapse, expanded, narrow],
  );

  // Esc leaves the expanded viewer, unless something on top of it took the key (Radix's
  // dialogs and menus mark it handled) or the browser's fullscreen did.
  useEffect(() => {
    if (!expanded) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.fullscreenElement) return;
      // A text field's Esc is its own (the title's cancels the edit: review 6.4 #2).
      if (isTextField(event.target)) return;
      setExpanded(false);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expanded]);

  const value = useMemo(
    () => ({ narrow, rails, collapse, expanded, setExpanded, tab, reveal, animate }),
    [narrow, rails, collapse, expanded, tab, reveal, animate],
  );
  return <LayoutContext value={value}>{children}</LayoutContext>;
}

/**
 * The columns: from lg a grid of three, narrower a tab list and the selected panel.
 * Each panel is a <section> of its own (a region named Sources, Chat, Studio).
 */
export function WorkspaceColumns(panels: Record<Panel, ReactNode>) {
  const layout = useWorkspaceLayout();
  const { narrow, tab } = layout;
  const id = useId();
  const tabs = useRef<Partial<Record<Panel, HTMLButtonElement | null>>>({});

  return (
    <>
      <div
        role="tablist"
        aria-label="Notebook"
        className="mx-3 mb-2 grid shrink-0 grid-cols-3 gap-1 rounded-full bg-muted p-1 sm:mx-4 lg:hidden dark:bg-card"
      >
        {PANELS.map((panel) => {
          const Icon = TAB_ICONS[panel];
          const selected = tab === panel;
          return (
            <button
              key={panel}
              ref={(element) => {
                tabs.current[panel] = element;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${panel}`}
              aria-selected={selected}
              aria-controls={`${id}-panel-${panel}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => layout.reveal(panel)}
              onKeyDown={(event) => {
                const next = tabAfterKey(panel, event.key);
                if (!next) return;
                event.preventDefault();
                layout.reveal(next);
                tabs.current[next]?.focus();
              }}
              className="flex h-9 items-center justify-center gap-1.5 rounded-full text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-selected:bg-background aria-selected:text-foreground aria-selected:shadow-sm motion-reduce:transition-none dark:aria-selected:bg-muted"
            >
              <Icon className="size-4" aria-hidden />
              {PANEL_LABELS[panel]}
            </button>
          );
        })}
      </div>
      <main
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] gap-3 px-3 pb-3 sm:px-4 sm:pb-4",
          layout.animate &&
            "lg:transition-[grid-template-columns] lg:duration-300 lg:ease-out motion-reduce:transition-none",
          columnsClass(layout.rails, layout.expanded),
        )}
      >
        {PANELS.map((panel) => (
          <div
            key={panel}
            id={`${id}-panel-${panel}`}
            // Tab panels only while they are tabs; from lg plain columns.
            role={narrow ? "tabpanel" : undefined}
            aria-labelledby={narrow ? `${id}-tab-${panel}` : undefined}
            className={cn(
              "flex min-h-0 min-w-0 flex-col",
              tab !== panel && "max-lg:hidden",
            )}
          >
            {panels[panel]}
          </div>
        ))}
      </main>
    </>
  );
}

// After a collapse or an expand, the focus goes to the button that undoes it (the other
// one of the pair), not to the page: both carry the panel's name in this attribute.
export function focusToggle(panel: SidePanel): void {
  requestAnimationFrame(() => {
    for (const element of document.querySelectorAll<HTMLElement>(
      `[data-panel-toggle="${panel}"]`,
    )) {
      // The one shown: the other is in the hidden part of the panel.
      if (element.offsetParent !== null) element.focus();
    }
  });
}

// focusToggle moves the focus to the button that undoes a collapse: after a click, a
// tooltip opened by that focus stayed until the next click ("Expand studio" over the
// chat: exploration F13). Only a keyboard's focus (focus-visible) opens one; hovering
// still does. Radix's trigger skips its handler for a prevented event.
function pointerFocusOpensNoTooltip(event: FocusEvent<HTMLElement>): void {
  if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
}

/** A side column's collapse button, in its header (from lg). */
export function CollapseButton({ panel }: { panel: SidePanel }) {
  const { collapse } = useWorkspaceLayout();
  const Icon = panel === "sources" ? PanelLeftClose : PanelRightClose;
  const label = `Collapse ${PANEL_LABELS[panel].toLowerCase()}`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="hidden rounded-full text-muted-foreground lg:inline-flex"
          aria-label={label}
          aria-expanded
          data-panel-toggle={panel}
          onFocus={pointerFocusOpensNoTooltip}
          onClick={() => {
            collapse(panel, true);
            focusToggle(panel);
          }}
        >
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A collapsed side column: its expand button on top, then the panel's own shortcuts
 * (icon buttons with tooltips), as NotebookLM's rails.
 */
export function PanelRail({
  panel,
  children,
}: {
  panel: SidePanel;
  children?: ReactNode;
}) {
  const { reveal } = useWorkspaceLayout();
  const Icon = panel === "sources" ? PanelLeftOpen : PanelRightOpen;
  const label = `Expand ${PANEL_LABELS[panel].toLowerCase()}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto py-2">
      <RailButton
        label={label}
        side={railSide(panel)}
        onClick={() => {
          reveal(panel);
          focusToggle(panel);
        }}
        expanded={false}
        toggle={panel}
      >
        <Icon />
      </RailButton>
      {children && <div aria-hidden className="my-1 h-px w-6 bg-border" />}
      {children}
    </div>
  );
}

/** Where a rail's tooltips go: into the page, away from the window's edge. */
export function railSide(panel: SidePanel): "left" | "right" {
  return panel === "sources" ? "right" : "left";
}

/** An icon button in a rail, named by its tooltip's text. */
export function RailButton({
  label,
  side,
  onClick,
  disabled,
  expanded,
  toggle,
  children,
}: {
  label: string;
  side: "left" | "right";
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
  // The rail's expand button: the pair of its panel's collapse button (focusToggle).
  toggle?: SidePanel;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 shrink-0 rounded-full"
          aria-label={label}
          aria-expanded={expanded}
          data-panel-toggle={toggle}
          disabled={disabled}
          onFocus={pointerFocusOpensNoTooltip}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}
