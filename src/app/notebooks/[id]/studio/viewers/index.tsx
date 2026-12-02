"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

import type { StudioOutputType } from "@/lib/studio-outputs/options";

import type { StudioOutputView } from "../data";

// A ready output's viewer by its type, each loaded when first opened. A type's task adds
// its own line to VIEWERS, `<type>: dynamic(() => import("./<type-in-kebab-case>")),`,
// for its file's default export `function XViewer({ output }: ViewerProps)`. A type
// without one shows the fallback (title, status, files). Queued, running and failed
// outputs show the panel's status view (../output-view.tsx), not these.

export type ViewerProps = { output: StudioOutputView };

const FallbackViewer = dynamic(() => import("./fallback"));

export const VIEWERS: Partial<Record<StudioOutputType, ComponentType<ViewerProps>>> = {
  audio: dynamic(() => import("./audio")),
  mind_map: dynamic(() => import("./mind-map")),
  quiz: dynamic(() => import("./quiz")),
  flashcards: dynamic(() => import("./flashcards")),
  infographic: dynamic(() => import("./infographic")),
  presentation: dynamic(() => import("./presentation")),
  video: dynamic(() => import("./video")),
  data_table: dynamic(() => import("./data-table")),
};

/** The output's viewer: its type's, or the fallback. */
export function OutputViewer({ output }: ViewerProps) {
  const Viewer = VIEWERS[output.type] ?? FallbackViewer;
  return <Viewer output={output} />;
}
