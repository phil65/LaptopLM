import { cn } from "cn";
import type { ReactNode } from "react";

import type { SidePanel } from "./layout-state";
import { CollapseButton } from "./workspace-layout";

// What the three columns share: the card and its header row (title, a count or such
// next to it, actions at the end, a side column's collapse button last).

export const PANEL_CLASS =
  "relative flex min-h-0 min-w-0 flex-1 flex-col rounded-3xl border bg-card";

// On phones the tab names the panel: a header with nothing else to offer goes.
export function PanelHeader({
  title,
  extra,
  actions,
  collapse,
  className,
}: {
  title: string;
  extra?: ReactNode;
  actions?: ReactNode;
  collapse?: SidePanel;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-12 shrink-0 items-center gap-2 border-b pr-2 pl-5",
        !actions && "max-lg:hidden",
        className,
      )}
    >
      <h2 className="text-sm font-medium">{title}</h2>
      {extra}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {actions}
        {collapse && <CollapseButton panel={collapse} />}
      </div>
    </div>
  );
}
