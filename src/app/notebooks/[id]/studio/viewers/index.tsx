"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import type { StudioOutputType } from "@/lib/studio-outputs/options";

import type { StudioOutputView } from "../data";

// A ready output's viewer by its type, each loaded when first opened (its skeleton
// meanwhile). A type's task adds its own line to VIEWERS,
// `<type>: dynamic(() => import("./<type-kebab>"), { loading: ViewerSkeleton }),`,
// for its file's default export `function XViewer({ output }: ViewerProps)`. A type
// without one shows the fallback (title, status, files). Queued, running and failed
// outputs show the panel's status view (../output-view.tsx), not these.

export type ViewerProps = { output: StudioOutputView };

/** While a viewer's content or its code loads: its shape, so it doesn't jump in. */
export function ViewerSkeleton() {
  return (
    <div className="grid gap-3" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="aspect-video w-full rounded-2xl" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}

const FallbackViewer = dynamic(() => import("./fallback"), { loading: ViewerSkeleton });

export const VIEWERS: Partial<Record<StudioOutputType, ComponentType<ViewerProps>>> = {
  audio: dynamic(() => import("./audio"), { loading: ViewerSkeleton }),
  mind_map: dynamic(() => import("./mind-map"), { loading: ViewerSkeleton }),
  quiz: dynamic(() => import("./quiz"), { loading: ViewerSkeleton }),
  flashcards: dynamic(() => import("./flashcards"), { loading: ViewerSkeleton }),
  infographic: dynamic(() => import("./infographic"), { loading: ViewerSkeleton }),
  presentation: dynamic(() => import("./presentation"), { loading: ViewerSkeleton }),
  video: dynamic(() => import("./video"), { loading: ViewerSkeleton }),
  data_table: dynamic(() => import("./data-table"), { loading: ViewerSkeleton }),
};

/** The output's viewer: its type's, or the fallback. */
export function OutputViewer({ output }: ViewerProps) {
  const Viewer = VIEWERS[output.type] ?? FallbackViewer;
  return <Viewer output={output} />;
}
