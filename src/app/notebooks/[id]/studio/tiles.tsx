"use client";

import { LoaderCircle, Pencil } from "lucide-react";
import { useId, type ReactNode } from "react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { StudioOutputType } from "@/lib/studio-outputs/options";
import { cn } from "@/lib/utils";

import { LOOKS, TILE_ORDER, TypeIcon, type TileKind } from "./output-types";
import { REPORT_LABELS, REPORT_ORDER, type ReportType } from "./report-stream";

// The studio's grid (NotebookLM's tiles): a tile starts its output with the defaults, its
// pencil opens "Customize". Each tile is a group named by its label, holding the tile
// button (named by the label alone) and the pencil ("Customize"). Reports open a menu of
// their formats instead; a custom one asks for its format first.

type Props = {
  // At least one ticked ready source: else every tile is disabled (a hint says why).
  enabled: boolean;
  // Types with an output queued or running: their tiles show it.
  busy: ReadonlySet<TileKind>;
  starting: ReadonlySet<TileKind>;
  onStart: (type: StudioOutputType) => void;
  onCustomize: (type: StudioOutputType) => void;
  onReport: (type: Exclude<ReportType, "custom">) => void;
  onCustomizeReport: (type: ReportType) => void;
};

export function StudioTiles(props: Props) {
  return (
    <fieldset aria-label="Create" className="@container min-w-0">
      <div className="grid grid-cols-2 gap-2 @sm:grid-cols-3">
        {TILE_ORDER.map((kind) =>
          kind === "reports" ? (
            <ReportsTile key={kind} {...props} />
          ) : (
            <OutputTile key={kind} kind={kind} {...props} />
          ),
        )}
      </div>
    </fieldset>
  );
}

// In a narrow column (a 1024 px window, both side columns open) a smaller label, so
// "Presentation" fits its tile; a longer word still breaks rather than overflow.
const TILE =
  "flex min-h-20 w-full min-w-0 flex-col items-start gap-2 rounded-xl p-3 text-left text-sm font-medium outline-none transition-[transform,background-color] hover:scale-[0.985] hover:bg-muted/70 focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:hover:scale-100 motion-reduce:active:scale-100 @max-[16rem]:p-2.5 @max-[16rem]:text-xs";

function TileFrame({
  kind,
  children,
  pencil,
}: {
  kind: TileKind;
  children: ReactNode;
  pencil: ReactNode;
}) {
  return (
    <fieldset
      aria-label={LOOKS[kind].label}
      className="relative min-w-0 rounded-xl border bg-background/40"
    >
      {children}
      {pencil}
    </fieldset>
  );
}

function TileContent({ kind, busy }: { kind: TileKind; busy: boolean }) {
  return (
    <>
      {busy ? (
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg",
            LOOKS[kind].tone,
          )}
          aria-hidden
        >
          <LoaderCircle className="size-4 animate-spin" />
        </span>
      ) : (
        <TypeIcon kind={kind} />
      )}
      <span className="max-w-full leading-tight break-words hyphens-auto">
        {LOOKS[kind].label}
      </span>
    </>
  );
}

// Named "Customize" (in its tile's group, which names the type) so that the tile's own
// button is the only one whose name holds the label; described by the label for lists
// of buttons outside the group (review 3.5).
function PencilButton({
  kind,
  onClick,
  disabled,
}: {
  kind: TileKind;
  onClick: () => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <button
      type="button"
      aria-label="Customize"
      aria-describedby={id}
      onClick={onClick}
      disabled={disabled}
      className="absolute top-2 right-2 flex size-7 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
    >
      <Pencil className="size-3.5" aria-hidden />
      <span id={id} className="sr-only">
        {LOOKS[kind].label}
      </span>
    </button>
  );
}

function OutputTile({
  kind,
  enabled,
  busy,
  starting,
  onStart,
  onCustomize,
}: Props & { kind: StudioOutputType }) {
  const disabled = !enabled || starting.has(kind);
  return (
    <TileFrame
      kind={kind}
      pencil={
        <PencilButton kind={kind} onClick={() => onCustomize(kind)} disabled={!enabled} />
      }
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={TILE}
            disabled={disabled}
            onClick={() => onStart(kind)}
          >
            <TileContent kind={kind} busy={busy.has(kind) || starting.has(kind)} />
          </button>
        </TooltipTrigger>
        <TooltipContent>{LOOKS[kind].hint}</TooltipContent>
      </Tooltip>
    </TileFrame>
  );
}

function ReportsTile({ enabled, busy, onReport, onCustomizeReport }: Props) {
  // One report at a time (the route refuses a second while one is written).
  const writing = busy.has("reports");
  return (
    <TileFrame
      kind="reports"
      pencil={
        <PencilButton
          kind="reports"
          onClick={() => onCustomizeReport("briefing")}
          disabled={!enabled || writing}
        />
      }
    >
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button" className={TILE} disabled={!enabled || writing}>
            <TileContent kind="reports" busy={writing} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-48">
          {REPORT_ORDER.filter((type) => type !== "custom").map((type) => (
            <DropdownMenuItem key={type} onSelect={() => onReport(type)}>
              {REPORT_LABELS[type]}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onCustomizeReport("custom")}>
            Custom report…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </TileFrame>
  );
}
