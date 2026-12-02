import { z } from "zod";

// A mind map as it is stored (studio_output.content) and shown (task 5.2): a central topic
// with nested nodes, each with a short label and the context's passages it rests on.
// Not server-only: the viewer parses the content with the same schema. The bounds keep a
// map readable and the row small, whatever the model answers (the job enforces them
// before storing, src/lib/studio/mind-map.ts).

// Levels below the central topic: main branches, their subtopics, details.
export const MAX_DEPTH = 3;
// Children of the central topic, and of every other node.
export const MAX_BRANCHES = 8;
export const MAX_CHILDREN = 6;
// Nodes besides the central topic: enough for a dense map, few enough to read.
export const MAX_NODES = 80;
export const MAX_LABEL = 80;
export const MAX_NODE_CITATIONS = 5;

// The structured output's name: providers use it as guidance, the mock model
// (src/lib/ai/mock.ts) recognizes a mind map's call by it.
export const MIND_MAP_OUTPUT_NAME = "mind_map";

export type MindMapNode = {
  label: string;
  // Numbers (`n`) of the content's citations this node rests on.
  citations: number[];
  children: MindMapNode[];
};

export type MindMapCitation = {
  n: number;
  sourceId: string;
  sourceTitle: string;
  page: number | null;
  pageLabel: string | null;
  // A recording's time (seconds); absent in maps made before there were any.
  seconds?: number | null;
  passage: string;
};

export type MindMapContent = {
  // The central topic (depth 0).
  root: MindMapNode;
  // The passages the nodes cite, by `n`.
  citations: MindMapCitation[];
};

const label = z.string().min(1).max(MAX_LABEL);
const citationNumbers = z.array(z.number().int().positive()).max(MAX_NODE_CITATIONS);

// Depth by construction: each level is its own schema, the last has no children.
function levelSchema(depth: number): z.ZodType<MindMapNode> {
  const children =
    depth >= MAX_DEPTH
      ? z.array(z.never()).max(0)
      : z.array(levelSchema(depth + 1)).max(depth === 0 ? MAX_BRANCHES : MAX_CHILDREN);
  return z.object({ label, citations: citationNumbers, children });
}

const citationSchema = z.object({
  n: z.number().int().positive(),
  sourceId: z.string(),
  sourceTitle: z.string(),
  page: z.number().int().nullable(),
  pageLabel: z.string().nullable(),
  seconds: z.number().int().nonnegative().nullish(),
  passage: z.string(),
});

/** The stored shape, with the bounds. */
export const mindMapContentSchema: z.ZodType<MindMapContent> = z
  .object({ root: levelSchema(0), citations: z.array(citationSchema) })
  .refine((content) => countNodes(content.root) <= MAX_NODES, {
    message: `A mind map has at most ${MAX_NODES} nodes`,
  })
  .refine(
    (content) => {
      const known = new Set(content.citations.map((cited) => cited.n));
      return everyNode(content.root, (node) => node.citations.every((n) => known.has(n)));
    },
    { message: "A node cites a passage the mind map doesn't have" },
  );

/** Nodes below the root. */
export function countNodes(root: MindMapNode): number {
  return root.children.reduce((total, child) => total + 1 + countNodes(child), 0);
}

function everyNode(node: MindMapNode, test: (node: MindMapNode) => boolean): boolean {
  return test(node) && node.children.every((child) => everyNode(child, test));
}

/** The stored content as a mind map, or null when it isn't one (an old or broken row). */
export function parseMindMap(content: unknown): MindMapContent | null {
  const parsed = mindMapContentSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
}
