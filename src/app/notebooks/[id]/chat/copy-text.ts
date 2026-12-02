import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { CITATION_GROUP, CITATION_RUN, groupNumbers } from "@/lib/chat/markers";
import { pageDisplay } from "@/lib/citation-place";

import type { ChipCitation } from "./messages";

// "Copy" on a chat answer: the answer as plain text, for pasting anywhere (an email, a
// document), with its citation markers as they are ([1], [2][3]) and the cited sources
// listed at the end, so the numbers still mean something outside the app.

/** Markdown as plain text: the syntax gone, the blocks on their own lines. */
export function plainText(markdown: string): string {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return blockText(tree)
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

function children(node: { children: Nodes[] }, join: string, as = blockText): string {
  return node.children
    .map((child) => as(child))
    .filter((text) => text !== "")
    .join(join);
}

function inlineText(node: Nodes): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "html":
      return node.value;
    case "break":
      return "\n";
    case "image":
      return node.alt ?? "";
    case "link": {
      const text = children(node, "", inlineText);
      return text === "" || text === node.url ? node.url : `${text} (${node.url})`;
    }
    case "footnoteReference":
      return "";
    default:
      return "children" in node ? children(node, "", inlineText) : "";
  }
}

function blockText(node: Nodes): string {
  switch (node.type) {
    case "root":
      return children(node, "\n\n");
    case "paragraph":
    case "heading":
    case "tableCell":
      return children(node, "", inlineText);
    case "code":
      return node.value;
    case "thematicBreak":
      return "---";
    case "blockquote":
      return children(node, "\n\n")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    case "list":
      return node.children
        .map((item, index) => {
          const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : "- ";
          const check = item.checked == null ? "" : item.checked ? "[x] " : "[ ] ";
          const [first = "", ...rest] = children(item, "\n").split("\n");
          const indent = " ".repeat(marker.length);
          return [marker + check + first, ...rest.map((line) => indent + line)].join(
            "\n",
          );
        })
        .join("\n");
    // Every cell, empty ones too: a column left out would shift the rest (review #4).
    case "table":
      return node.children.map((row) => blockText(row)).join("\n");
    case "tableRow":
      return node.children.map((cell) => blockText(cell)).join("\t");
    // Nothing of these shows in the answer.
    case "definition":
    case "footnoteDefinition":
      return "";
    default:
      return inlineText(node);
  }
}

/** The answer to copy: its text, then the sources its markers cite. */
export function answerCopyText(
  markdown: string,
  citations: ReadonlyMap<number, ChipCitation>,
): string {
  const text = plainText(markdown);
  const marked = new Set<number>();
  for (const [, , run = ""] of text.matchAll(CITATION_RUN)) {
    for (const [, group = ""] of run.matchAll(CITATION_GROUP)) {
      for (const n of groupNumbers(group)) marked.add(n);
    }
  }
  const cited = [...citations.values()]
    .filter((citation) => marked.has(citation.n))
    .toSorted((a, b) => a.n - b.n);
  if (cited.length === 0) return text;
  const lines = cited.map((citation) => {
    const where = pageDisplay(citation.page, citation.pageLabel, citation);
    return `[${citation.n}] ${citation.sourceTitle}${where ? `, ${where}` : ""}`;
  });
  return `${text}\n\nSources:\n${lines.join("\n")}`;
}
