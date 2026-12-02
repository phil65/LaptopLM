"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

import type { StudioOutputType } from "@/lib/studio-outputs/options";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

// Each output type's viewer, loaded when an output of that type opens. A minimal version
// for tasks 5.2 and 5.3; task 3.5 owns this file (its generic fallback, the panel that
// uses it): on merge, only the entries below are 5.2's and 5.3's.

export type ViewerProps = { output: StudioOutputView };

export const VIEWERS: Partial<Record<StudioOutputType, ComponentType<ViewerProps>>> = {
  audio: dynamic(() => import("./audio")),
  mind_map: dynamic(() => import("./mind-map")),
  quiz: dynamic(() => import("./quiz")),
  flashcards: dynamic(() => import("./flashcards")),
};
