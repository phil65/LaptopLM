import type { MarkmapNode } from "@markmap/core";
import type { ViewOptions } from "@markmap/view";

import type { MindMapCitation, MindMapNode } from "@/lib/studio/mind-map-tree";

// What the mind map viewer (./mind-map.tsx) needs besides React: the stored tree as
// markmap's and the question a click asks the chat (../../chat/ask.ts sends it).

/**
 * How the map is drawn, besides its gestures and colors. It opens down to the main
 * branches' children (depth 2 and deeper folded): a full tree of ~120 nodes fitted into a
 * 290 px column is too small to read (exploration F3); "Expand all" shows the rest.
 */
export const MAP_OPTIONS = {
  fitMaxScale: 1.2,
  wrapWidth: 220,
  duration: 300,
  foldLevel: 2,
} as const satisfies ViewOptions;

/**
 * The tree as markmap draws it. Labels go in as mdast text nodes, which markmap measures
 * and draws as SVG text (escaped): never as HTML or Markdown, so a label like
 * `<img onerror=…>` or `**x**` shows as the characters it is. IDs are paths of child
 * indices ("0", "0.2", "0.2.1"): stable for one tree, and free of the label's text.
 */
export function toMarkmap(node: MindMapNode, id = "0"): MarkmapNode {
  return {
    id,
    type: "listItem",
    content: [{ type: "text", value: node.label }],
    notes: [],
    data: {},
    children: node.children.map((child, index) => toMarkmap(child, `${id}.${index}`)),
  };
}

/** The nodes from the root to the one with `id`, both included; empty when it's unknown. */
export function pathTo(root: MindMapNode, id: string): MindMapNode[] {
  const [first, ...rest] = id.split(".");
  if (first !== "0") return [];
  const path = [root];
  let node = root;
  for (const part of rest) {
    if (!/^\d+$/.test(part)) return [];
    const next = node.children[Number(part)];
    if (!next) return [];
    path.push(next);
    node = next;
  }
  return path;
}

/** What a click on a node asks the chat: the node's topic in its branch's context. */
export function questionFor(path: readonly MindMapNode[]): string | null {
  const node = path.at(-1);
  if (!node) return null;
  if (path.length === 1) return `What do the sources say about "${node.label}"?`;
  const context = path
    .slice(0, -1)
    .map((ancestor) => ancestor.label)
    .join(" › ");
  return `What do the sources say about "${node.label}", in the context of "${context}"?`;
}

/** The titles of the sources a node rests on, each once, in citation order. */
export function nodeSources(
  node: MindMapNode,
  citations: readonly MindMapCitation[],
): string[] {
  const byNumber = new Map(citations.map((citation) => [citation.n, citation]));
  const titles = node.citations.flatMap((n) => {
    const title = byNumber.get(n)?.sourceTitle;
    return title ? [title] : [];
  });
  return [...new Set(titles)];
}

/** A download's file name from the map's title: letters, digits and dashes. */
export function fileName(title: string, extension: string): string {
  const base = title
    .normalize("NFKD")
    .replaceAll(/\p{Mn}/gu, "")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `${base || "mind-map"}.${extension}`;
}
