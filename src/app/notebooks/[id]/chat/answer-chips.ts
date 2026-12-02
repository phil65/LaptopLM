import type { Parent, PhrasingContent, Root, RootContent, Text } from "mdast";

import { CITATION_GROUP, CITATION_RUN, groupNumbers } from "@/lib/chat/markers";

// The answer renderer's one step on top of the safe Markdown pipeline (a remark plugin,
// after GFM's parsing): `[n]` markers whose numbers are in the answer's citations become
// chip elements, which AnswerMarkdown renders as buttons. Only in plain text: never in
// code (inline code and code blocks are leaves without text nodes) nor in a link's text,
// where a button can't go and a chip would sit on someone else's URL.
//
// A streamed answer is the model's raw text: the server removes link reference and
// footnote definitions only from the answer it stores (src/lib/chat/citations.ts). A
// definition `[1]: https://…` written by the model would turn the marker `[1]` into a
// link to wherever it points, so definitions go here too and references are put back as
// the text they were written as, as the renderer does for a reference without its
// definition. Answers never need them; inline links stay.

/** The element the chips become; Markdown can't produce it (no raw HTML). */
export const CHIP_ELEMENT = "cite";

export type ChipOptions = {
  // The numbers that may become chips: the answer's citations, or while it streams the
  // passages its searches have returned.
  cited: ReadonlySet<number>;
};

type Content = RootContent;

function text(value: string): Text {
  return { type: "text", value };
}

function chip(n: number): Text {
  // mdast-util-to-hast wraps the text in an element named hName (applyData).
  return {
    type: "text",
    value: String(n),
    data: { hName: CHIP_ELEMENT, hProperties: { dataCitation: n } } as Text["data"],
  };
}

function hasChildren(node: Content | Root): node is Content & Parent {
  return "children" in node;
}

function suffix(node: {
  referenceType: string;
  label?: string | null;
  identifier: string;
}) {
  if (node.referenceType === "full") return `[${node.label ?? node.identifier}]`;
  return node.referenceType === "collapsed" ? "[]" : "";
}

// Definitions out, references back to their text.
function revertReferences(parent: Parent): void {
  parent.children = parent.children.flatMap((node): Content[] => {
    switch (node.type) {
      case "definition":
      case "footnoteDefinition":
        return [];
      case "linkReference":
        revertReferences(node);
        return [text("["), ...node.children, text(`]${suffix(node)}`)];
      case "imageReference":
        return [text(`![${node.alt ?? ""}]${suffix(node)}`)];
      case "footnoteReference":
        return [text(`[^${node.label ?? node.identifier}]`)];
      default:
        if (hasChildren(node)) revertReferences(node);
        return [node];
    }
  }) as Parent["children"];
}

// Adjacent text nodes as one: a reverted reference is three of them, and a marker can't
// be matched across nodes.
function mergeTexts(parent: Parent): void {
  const merged: Content[] = [];
  for (const node of parent.children) {
    const last = merged.at(-1);
    if (node.type === "text" && last?.type === "text" && !last.data && !node.data) {
      merged[merged.length - 1] = text(last.value + node.value);
      continue;
    }
    if (hasChildren(node)) mergeTexts(node);
    merged.push(node);
  }
  parent.children = merged as Parent["children"];
}

// A text node with its runs of markers split out: each run with at least one cited
// number becomes its chips (numbers that aren't cited go, as the server removes them);
// a run without one stays text (`[2024]` in a sentence is not a citation).
function splitText(node: Text, cited: ReadonlySet<number>): PhrasingContent[] {
  const { value } = node;
  const result: PhrasingContent[] = [];
  let done = 0;
  for (const match of value.matchAll(CITATION_RUN)) {
    const [run, space = "", groups = ""] = match;
    const numbers = [
      ...new Set(
        [...groups.matchAll(CITATION_GROUP)].flatMap((group) =>
          groupNumbers(group[1] ?? "").filter((n) => cited.has(n)),
        ),
      ),
    ];
    if (numbers.length === 0) continue;
    result.push(text(value.slice(done, match.index) + space), ...numbers.map(chip));
    done = match.index + run.length;
  }
  if (done === 0) return [node];
  if (done < value.length) result.push(text(value.slice(done)));
  return result.filter((part) => part.type !== "text" || part.value !== "" || part.data);
}

function addChips(parent: Parent, cited: ReadonlySet<number>): void {
  parent.children = parent.children.flatMap((node): Content[] => {
    if (node.type === "text") return splitText(node, cited);
    // A link's text stays as it is; code has no text nodes.
    if (node.type === "link") return [node];
    if (hasChildren(node)) addChips(node, cited);
    return [node];
  }) as Parent["children"];
}

/** The step on a parsed answer, in place. */
export function citationChips(tree: Root, { cited }: ChipOptions): void {
  revertReferences(tree);
  mergeTexts(tree);
  addChips(tree, cited);
}

/** As a remark plugin: `[remarkCitationChips, { cited }]`. */
export function remarkCitationChips(options: ChipOptions) {
  return (tree: Root) => {
    citationChips(tree, options);
  };
}
