import { pageDisplay } from "@/lib/citation-place";
import { CITATION_GROUP, CITATION_RUN, groupNumbers } from "@/lib/chat/markers";
import type { ChatCitation } from "@/lib/db/schema";

// A note as a Markdown file (the note's menu, "Export all notes"): its title as the
// heading, its text as stored (a saved answer's and a report's were sanitized when they
// were saved: src/lib/notes/queries.ts), and for its citation markers a list of the
// sources they point to, so [1] still means something in the file.

export type ExportedNote = {
  title: string;
  markdown: string;
  citations: ChatCitation[];
};

const HEADING = /^#{1,6}[ \t]+(.*?)[ \t#]*$/;

// A title on one line, with nothing a Markdown heading would read as syntax at its start.
function headingText(title: string): string {
  return title.replaceAll(/\s+/g, " ").trim();
}

function markers(markdown: string): Set<number> {
  const found = new Set<number>();
  for (const [, , run = ""] of markdown.matchAll(CITATION_RUN)) {
    for (const [, group = ""] of run.matchAll(CITATION_GROUP)) {
      for (const n of groupNumbers(group)) found.add(n);
    }
  }
  return found;
}

/** One note as Markdown, headed at `level` (1 alone, 2 under the notebook's title). */
export function noteMarkdown(note: ExportedNote, level: 1 | 2 = 1): string {
  const text = note.markdown.trim();
  const title = headingText(note.title);
  // A report (and many a manual note) starts with its own heading: not twice.
  const firstLine = text.split("\n", 1)[0] ?? "";
  const ownHeading = HEADING.exec(firstLine)?.[1]?.trim() === title;
  const heading = `${"#".repeat(level)} ${title}`;
  const body = ownHeading ? text.slice(firstLine.length).trim() : text;
  const used = markers(text);
  const cited = note.citations
    .filter((citation) => used.has(citation.n))
    .toSorted((a, b) => a.n - b.n);
  const sources = cited.map((citation) => {
    const where = pageDisplay(citation.page, citation.pageLabel, citation);
    // Escaped: "[1]" alone at a line's start is fine, a title could hold Markdown.
    const name = escapeInline(headingText(citation.sourceTitle));
    return `- \\[${citation.n}\\] ${name}${where ? `, ${where}` : ""}`;
  });
  return [heading, body, sources.length > 0 ? `**Sources**\n\n${sources.join("\n")}` : ""]
    .filter((part) => part !== "")
    .join("\n\n")
    .concat("\n");
}

/** The notebook's notes in one file, the notebook's title on top. */
export function notesMarkdown(
  notebookTitle: string,
  notes: readonly ExportedNote[],
): string {
  const head = `# ${headingText(notebookTitle)}`;
  if (notes.length === 0) return `${head}\n\nNo notes yet.\n`;
  return [head, ...notes.map((note) => noteMarkdown(note, 2).trimEnd())]
    .join("\n\n---\n\n")
    .concat("\n");
}

// Characters a source's title could use to make Markdown out of plain text.
function escapeInline(text: string): string {
  return text.replaceAll(/[\\`*_[\]<>#|~!]/g, (char) => `\\${char}`);
}

// Path separators, controls, invisible and bidi characters and what Windows refuses:
// a title can hold all of them.
const UNSAFE_NAME =
  /[\p{Cc}\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff/\\:*?"<>|]/gu;

/** The file name a download is saved under: the title, cleaned, with `.md`. */
export function markdownFileName(title: string): string {
  const name = title.replaceAll(UNSAFE_NAME, " ").replaceAll(/\s+/g, " ").trim();
  const short = [...name].slice(0, 100).join("").trim().replace(/^\.+/, "");
  return `${short || "Notes"}.md`;
}
