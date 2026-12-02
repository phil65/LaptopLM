"use client";

import type { Gestures, Markmap, ViewOptions } from "@markmap/view";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Download,
  ListTree,
  Maximize,
  Network,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  parseMindMap,
  type MindMapCitation,
  type MindMapContent,
  type MindMapNode,
} from "@/lib/studio/mind-map-tree";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

import { askChat } from "../../chat/ask";
import {
  fileName,
  MAP_OPTIONS,
  nodeSources,
  pathTo,
  questionFor,
  toMarkmap,
} from "./mind-map-view";

// The mind map (task 5.2): markmap draws the stored tree as SVG (pan and zoom, a node's
// circle folds it), a click on a label asks the chat about it (../../chat/ask.ts). The
// outline shows the same tree as a list, for the keyboard and screen readers. Labels are model output: they reach the DOM only as React text and as
// markmap's escaped SVG text (toMarkmap), never as HTML.

type ColorScheme = "light" | "dark";

// Folds the map's circle, asks the chat on its label. Clicks that end a drag never come
// here: d3-zoom swallows them.
function clickGestures(onAsk: (id: string) => void): Gestures {
  return (mm) => {
    const element = mm.element as SVGSVGElement;
    const targetAt = (event: MouseEvent) =>
      mm.hitAt(...mm.layoutPoint(event.clientX, event.clientY));
    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = targetAt(event);
      if (target?.kind === "toggle") mm.toggle(target.nodeId);
      else if (target?.kind === "node") onAsk(target.nodeId);
    };
    const handleHover = (event: PointerEvent) => {
      if (event.buttons) return;
      element.style.cursor = targetAt(event) ? "pointer" : "";
    };
    element.addEventListener("click", handleClick);
    element.addEventListener("pointermove", handleHover);
    return () => {
      element.removeEventListener("click", handleClick);
      element.removeEventListener("pointermove", handleHover);
      element.style.cursor = "";
    };
  };
}

function viewOptions(gestures: Gestures, colorScheme: ColorScheme): ViewOptions {
  return { ...MAP_OPTIONS, gestures, colorScheme };
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // After the click has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The SVG drawn on a canvas at twice its size: an image from a blob URL (img-src allows
// blob:), so no request leaves the page and the canvas stays exportable.
async function svgToPng(svg: string): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(image.naturalWidth * scale);
    canvas.height = Math.ceil(image.naturalHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas");
    context.scale(scale, scale);
    context.drawImage(image, 0, 0);
    return await new Promise((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("No PNG"))),
        "image/png",
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function MindMapViewer({ output }: { output: StudioOutputView }) {
  const content = useMemo(() => parseMindMap(output.content), [output.content]);
  if (output.status !== "ready") {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        The mind map isn&apos;t ready yet.
      </p>
    );
  }
  if (!content) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        This mind map can&apos;t be shown.
      </p>
    );
  }
  return <MindMap content={content} title={output.title} />;
}

function MindMap({ content, title }: { content: MindMapContent; title: string }) {
  const { resolvedTheme } = useTheme();
  const colorScheme: ColorScheme = resolvedTheme === "dark" ? "dark" : "light";
  const [mode, setMode] = useState<"map" | "outline">("map");
  const svgRef = useRef<SVGSVGElement>(null);
  // The map and the gestures it was made with: setOptions replaces all options, and the
  // same gestures keep their listeners.
  const [view, setView] = useState<{ map: Markmap; gestures: Gestures } | null>(null);
  const [failed, setFailed] = useState(false);
  // Read when the map is made; later changes go through setOptions below.
  const schemeRef = useRef(colorScheme);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || mode !== "map") return;
    let cancelled = false;
    let map: Markmap | undefined;
    const ask = (id: string) => {
      const question = questionFor(pathTo(content.root, id));
      if (question) askChat(question);
    };
    // markmap needs the DOM (canvas measuring, d3-zoom): loaded in the browser only.
    // A failure (a chunk gone after a deploy, no 2D canvas to measure with) leaves the
    // outline, which needs neither (review 5.2 #2).
    import("@markmap/view")
      .then(({ Markmap, combineGestures, panZoomGestures }) => {
        if (cancelled) return;
        const gestures = combineGestures(panZoomGestures, clickGestures(ask));
        map = Markmap.create(
          svg,
          toMarkmap(content.root),
          viewOptions(gestures, schemeRef.current),
        );
        setView({ map, gestures });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.error("The mind map couldn't be drawn", error);
        setFailed(true);
      });
    return () => {
      cancelled = true;
      map?.destroy();
      setView(null);
    };
  }, [content.root, mode]);

  useEffect(() => {
    if (schemeRef.current === colorScheme) return;
    schemeRef.current = colorScheme;
    view?.map.setOptions(viewOptions(view.gestures, colorScheme));
  }, [view, colorScheme]);

  const map = view?.map;

  // The column widened or narrowed (the viewer expanded, the window resized, the studio
  // shown again after a collapse): the map fits the new size once it has settled.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !map) return;
    let size = `${svg.clientWidth}x${svg.clientHeight}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      const next = `${svg.clientWidth}x${svg.clientHeight}`;
      if (next === size) return;
      size = next;
      clearTimeout(timer);
      if (svg.clientWidth === 0) return;
      timer = setTimeout(() => void map.fit(), 200);
    });
    observer.observe(svg);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [map]);
  const showMap = mode === "map" && !failed;

  async function save(format: "svg" | "png") {
    const result = map?.result;
    if (!result) return;
    try {
      const { toSVGString } = await import("@markmap/render");
      const svg = toSVGString(result, { background: true, colorScheme, padding: 16 });
      const blob =
        format === "svg"
          ? new Blob([svg], { type: "image/svg+xml" })
          : await svgToPng(svg);
      download(blob, fileName(title, format));
    } catch (error) {
      console.error("The mind map couldn't be downloaded", error);
      toast.error(`The ${format.toUpperCase()} couldn't be made. Try again.`);
    }
  }

  const controls = [
    { label: "Zoom in", icon: ZoomIn, run: () => map?.zoomIn() },
    { label: "Zoom out", icon: ZoomOut, run: () => map?.zoomOut() },
    { label: "Fit to view", icon: Maximize, run: () => map?.fit() },
    // Each refits: the tree's size changed, and in a narrow column the new one would
    // otherwise run off the view (exploration F3).
    {
      label: "Expand all",
      icon: ChevronsUpDown,
      run: () => {
        map?.expandAll();
        map?.fit();
      },
    },
    // Down to the main branches: the root alone says little.
    {
      label: "Collapse all",
      icon: ChevronsDownUp,
      run: () => {
        map?.foldToLevel(1);
        map?.fit();
      },
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div
        className="flex flex-wrap items-center gap-1"
        role="toolbar"
        aria-label="Mind map"
      >
        {showMap &&
          controls.map(({ label, icon: Icon, run }) => (
            <Button
              key={label}
              variant="ghost"
              size="icon-sm"
              aria-label={label}
              title={label}
              disabled={!map}
              onClick={run}
            >
              <Icon />
            </Button>
          ))}
        <div className="ml-auto flex items-center gap-1">
          {!failed && (
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={mode === "outline"}
              onClick={() => setMode(mode === "map" ? "outline" : "map")}
            >
              {mode === "map" ? <ListTree /> : <Network />}
              {mode === "map" ? "Outline" : "Map"}
            </Button>
          )}
          {showMap && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Download"
                  title="Download"
                  disabled={!map}
                >
                  <Download />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void save("svg")}>
                  Download SVG
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void save("png")}>
                  Download PNG
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {showMap ? (
        <svg
          ref={svgRef}
          role="img"
          aria-label={`Mind map: ${content.root.label}. Use the outline to browse it by keyboard.`}
          data-testid="mind-map"
          // The column's height, less the headers, the toolbar and the audio player's
          // bar: flex-1 alone gave it the SVG's default 150 px (the viewer's article
          // sizes to its content).
          className="h-[clamp(18rem,calc(100dvh-19rem-var(--audio-player-space,0px)),52rem)] w-full touch-none rounded-2xl border bg-background"
        />
      ) : (
        <>
          {failed && (
            <output className="text-sm text-muted-foreground">
              The map couldn&apos;t be drawn here. Its outline:
            </output>
          )}
          <MindMapOutline content={content} />
        </>
      )}
    </div>
  );
}

// The tree as nested lists: a disclosure button per node with children, the label a
// button that asks the chat. The main branches start collapsed.
export function MindMapOutline({ content }: { content: MindMapContent }) {
  return (
    <ul
      className="min-h-0 flex-1 overflow-auto rounded-2xl border p-2 text-sm"
      aria-label="Mind map outline"
    >
      <OutlineNode
        node={content.root}
        path={[content.root]}
        citations={content.citations}
      />
    </ul>
  );
}

function OutlineNode({
  node,
  path,
  citations,
}: {
  node: MindMapNode;
  path: MindMapNode[];
  citations: readonly MindMapCitation[];
}) {
  const [open, setOpen] = useState(path.length === 1);
  const sources = nodeSources(node, citations);
  const hasChildren = node.children.length > 0;
  return (
    <li>
      <div className="flex items-start gap-0.5">
        {hasChildren ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${node.label}`}
            onClick={() => setOpen(!open)}
          >
            {open ? <ChevronDown /> : <ChevronRight />}
          </Button>
        ) : (
          <span className="size-6 shrink-0" />
        )}
        <button
          type="button"
          className="rounded-md px-1.5 py-0.5 text-left hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          title={sources.length > 0 ? `From ${sources.join(", ")}` : undefined}
          onClick={() => {
            const question = questionFor(path);
            if (question) askChat(question);
          }}
        >
          {node.label}
        </button>
      </div>
      {hasChildren && open && (
        <ul className="ml-3 border-l pl-1">
          {node.children.map((child, index) => (
            <OutlineNode
              // oxlint-disable-next-line react/no-array-index-key -- a stored tree never reorders
              key={index}
              node={child}
              path={[...path, child]}
              citations={citations}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
