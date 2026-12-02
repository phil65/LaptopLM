import { describe, expect, test } from "bun:test";

import { approximateMeasurer, primitivesToSVG, renderTree } from "@markmap/render";
import { renderToStaticMarkup } from "react-dom/server";

import type { MindMapContent } from "@/lib/studio/mind-map-tree";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";

import MindMapViewer, { MindMapOutline } from "./mind-map";
import {
  fileName,
  MAP_OPTIONS,
  nodeSources,
  pathTo,
  questionFor,
  toMarkmap,
} from "./mind-map-view";

const HOSTILE = '<img src=x onerror="alert(1)">';

const content: MindMapContent = {
  root: {
    label: "Plants",
    citations: [],
    children: [
      {
        label: HOSTILE,
        citations: [1],
        children: [{ label: "**Not bold**", citations: [1, 2], children: [] }],
      },
      { label: "Water", citations: [2], children: [] },
    ],
  },
  citations: [
    {
      n: 1,
      sourceId: "s1",
      sourceTitle: "Botany <b>101</b>",
      page: null,
      pageLabel: null,
      passage: "p1",
    },
    {
      n: 2,
      sourceId: "s2",
      sourceTitle: "Hydrology",
      page: 3,
      pageLabel: null,
      passage: "p2",
    },
  ],
};

function output(values: Partial<StudioOutputView> = {}): StudioOutputView {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    notebookId: "00000000-0000-4000-8000-000000000002",
    type: "mind_map",
    status: "ready",
    progress: null,
    options: {},
    title: "Plants",
    content,
    files: [],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...values,
  };
}

describe("toMarkmap", () => {
  test("it opens down to the main branches' children, not the whole tree", () => {
    // Depth 0 is the root: nodes at depth 2 show, folded, with their children hidden.
    expect(MAP_OPTIONS.foldLevel).toBe(2);
  });

  test("labels as text nodes, IDs as index paths", () => {
    const tree = toMarkmap(content.root);
    expect(tree.id).toBe("0");
    expect(tree.content).toEqual([{ type: "text", value: "Plants" }]);
    expect(tree.children.map((child) => child.id)).toEqual(["0.0", "0.1"]);
    expect(tree.children[0]!.content).toEqual([{ type: "text", value: HOSTILE }]);
    expect(tree.children[0]!.children[0]!.id).toBe("0.0.0");
  });

  test("markmap draws a hostile label as escaped SVG text", () => {
    const result = renderTree(toMarkmap(content.root), { measurer: approximateMeasurer });
    const svg = primitivesToSVG(result.primitives);
    expect(svg).not.toContain("<img");
    expect(svg).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    // Markdown stays the characters it is.
    expect(svg).toContain("**Not bold**");
  });
});

describe("pathTo and questionFor", () => {
  test("the path from the root by index", () => {
    expect(pathTo(content.root, "0").map((node) => node.label)).toEqual(["Plants"]);
    expect(pathTo(content.root, "0.0.0").map((node) => node.label)).toEqual([
      "Plants",
      HOSTILE,
      "**Not bold**",
    ]);
    expect(pathTo(content.root, "0.5")).toEqual([]);
    expect(pathTo(content.root, "1")).toEqual([]);
    expect(pathTo(content.root, "0.x")).toEqual([]);
  });

  test("the question names the node and its branch", () => {
    expect(questionFor([content.root])).toBe('What do the sources say about "Plants"?');
    expect(questionFor(pathTo(content.root, "0.1"))).toBe(
      'What do the sources say about "Water", in the context of "Plants"?',
    );
    expect(questionFor(pathTo(content.root, "0.0.0"))).toBe(
      `What do the sources say about "**Not bold**", in the context of "Plants › ${HOSTILE}"?`,
    );
    expect(questionFor([])).toBeNull();
  });
});

describe("helpers", () => {
  test("nodeSources: titles once, unknown numbers skipped", () => {
    expect(
      nodeSources(content.root.children[0]!.children[0]!, content.citations),
    ).toEqual(["Botany <b>101</b>", "Hydrology"]);
    expect(
      nodeSources({ label: "x", citations: [9], children: [] }, content.citations),
    ).toEqual([]);
  });

  test("fileName", () => {
    expect(fileName("Photosynthese: Grundlagen & Öko", "svg")).toBe(
      "photosynthese-grundlagen-oko.svg",
    );
    expect(fileName("../../etc/passwd", "png")).toBe("etc-passwd.png");
    expect(fileName("<>", "png")).toBe("mind-map.png");
  });
});

describe("the viewer", () => {
  test("the outline shows hostile labels and source titles as text", () => {
    const html = renderToStaticMarkup(<MindMapOutline content={content} />);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain('title="From Botany &lt;b&gt;101&lt;/b&gt;"');
    // The main branches are open, deeper levels closed.
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Expand &lt;img');
    expect(html).not.toContain("**Not bold**");
  });

  test("the map's frame, without the tree in the server's markup", () => {
    const html = renderToStaticMarkup(<MindMapViewer output={output()} />);
    expect(html).toContain('data-testid="mind-map"');
    expect(html).toContain('aria-label="Mind map: Plants.');
    expect(html).not.toContain("<img");
  });

  test("not ready, or content that isn't a mind map", () => {
    expect(
      renderToStaticMarkup(
        <MindMapViewer output={output({ status: "running", content: null })} />,
      ),
    ).toContain("isn&#x27;t ready yet");
    expect(
      renderToStaticMarkup(<MindMapViewer output={output({ content: { nodes: [] } })} />),
    ).toContain("can&#x27;t be shown");
  });
});
