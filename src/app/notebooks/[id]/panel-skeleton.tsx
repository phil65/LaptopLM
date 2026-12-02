"use client";

import { Skeleton } from "@/components/ui/skeleton";

import { PANEL_CLASS, PanelHeader } from "./panel";
import { useWorkspaceLayout } from "./workspace-layout";

// The loading frame's columns: the same cards, the shapes of what's coming in them
// (buttons and rows, the summary and the prompt box, the studio's tiles), so nothing
// jumps when it arrives.
export function PanelSkeleton({ title }: { title: "Sources" | "Chat" | "Studio" }) {
  const { rails } = useWorkspaceLayout();
  // A column remembered as collapsed is a rail while it loads too.
  if ((title === "Sources" && rails.sources) || (title === "Studio" && rails.studio)) {
    return (
      <section aria-label={title} aria-busy="true" className={PANEL_CLASS}>
        <div className="flex flex-col items-center gap-2 py-3">
          {Array.from({ length: title === "Sources" ? 3 : 6 }, (_, index) => (
            <Skeleton key={index} className="size-8 rounded-full" />
          ))}
        </div>
      </section>
    );
  }
  return (
    <section aria-label={title} aria-busy="true" className={PANEL_CLASS}>
      <PanelHeader title={title} />
      {title === "Sources" ? (
        <div className="grid gap-3 p-4">
          <div className="grid grid-cols-2 gap-2">
            <Skeleton className="h-9 rounded-full" />
            <Skeleton className="h-9 rounded-full" />
          </div>
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-8 w-full rounded-lg" />
          ))}
        </div>
      ) : title === "Chat" ? (
        <>
          <div className="mx-auto grid w-full max-w-2xl flex-1 content-start gap-3 px-5 py-6 sm:px-8">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-4/5" />
          </div>
          <div className="border-t px-4 py-3 sm:px-6">
            <Skeleton className="mx-auto h-12 w-full max-w-2xl rounded-3xl" />
          </div>
        </>
      ) : (
        <div className="grid grid-cols-2 gap-2 p-4">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-20 rounded-xl" />
          ))}
        </div>
      )}
    </section>
  );
}
