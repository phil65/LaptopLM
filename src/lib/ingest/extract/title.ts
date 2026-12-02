// A converted document's own title (task 6.4, exploration F7): what its metadata says,
// else what its first page shows. docling writes a paper's title as a heading, but also
// the university, the faculty and "Master Thesis" above it, and it cuts a title that
// wraps onto a second line into a heading and a paragraph ("… Engineering and" /
// "Computer Science"). So: a "Title:" label wins, affiliations are skipped, and a heading
// that ends mid-phrase takes the line after it.

// What a document says its title is, unless that says nothing: an editor's or a
// converter's placeholder ("Microsoft Word - report.docx", "PowerPoint Presentation"),
// a file name, or a section heading that happens to come first ("Abstract", "Contents").
const PLACEHOLDER_TITLE =
  /^(?:microsoft (?:word|powerpoint|excel) - |(?:powerpoint )?presentation\d*$|slide \d+$|untitled(?: document| presentation)?(?: ?\(?\d+\)?)?$)/i;
const SECTION_TITLE =
  /^(?:\d+(?:\.\d+)*\.?\s+)?(?:abstract|(?:table of )?contents|introduction|(?:executive )?summary|preface|foreword|acknowledge?ments?|overview)$/i;
const FILE_NAME = /^\S+\.(?:pdf|docx?|pptx?|xlsx?|odt|rtf|txt|md)$/i;
// A heading wrapped in emphasis or code as a whole ("**Title**"); a closing mark alone
// belongs to the text ("Notes on *Homo sapiens*": review 6.4 #1).
const WRAPPED = /^(\*\*|__|\*|_|`)(.+)\1$/;

export function documentTitle(candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string") return null;
  let text = candidate.trim().replace(/^#+\s*/, "");
  for (let match = WRAPPED.exec(text); match; match = WRAPPED.exec(text)) {
    text = match[2]!.trim();
  }
  if ((text.match(/\p{L}/gu)?.length ?? 0) < 2) return null;
  if (PLACEHOLDER_TITLE.test(text) || SECTION_TITLE.test(text) || FILE_NAME.test(text)) {
    return null;
  }
  return text;
}

// What's read: the start of the document, where a title page is.
const EARLY_CHARS = 3000;
// Headings of the two top levels only: further down they're sections.
const HEADING = /^#{1,2} +\S/;
// "Title: …", also in bold, as forms and title pages print it.
const TITLE_LABEL = /^(?:\*\*|__)?title(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;
// What stands above a title without being one.
const AFFILIATION =
  /\b(?:universit(?:y|ät|at|é|à)|universidad|universidade|faculty|facultad|fakultät|faculté|department|departamento|institut(?:e|o)?|school of|college|laborator(?:y|ies)|(?:master|bachelor|doctoral|phd|diploma)(?:'|’)?s?\s+thesis)\b|^arxiv:/i;
// A line that can't end a title: a joining word, or a colon, comma or dash.
const DANGLING =
  /(?:\b(?:and|or|of|for|the|a|an|in|on|at|to|with|via|from|by|into|und|oder|der|die|das|des|für|von|zur|zum|im|de|la|le|les|el|en|y|et|du)|[:,;–—-])$/i;
// The line after a cut title is short; a paragraph of text isn't part of it.
const MAX_CONTINUATION = 150;

type Block = { heading: boolean; text: string };

// The start as paragraphs: blank-line separated, each one line of text, page-break
// comments out.
function blocksOf(markdown: string): Block[] {
  return markdown
    .slice(0, EARLY_CHARS)
    .replaceAll(/<!--[\s\S]*?-->/g, "\n\n")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block !== "")
    .map((block) => ({
      heading: HEADING.test(block),
      text: block
        .split("\n")
        .map((line) => line.trim().replace(/^#+\s*/, ""))
        .join(" ")
        .replaceAll(/\s+/g, " "),
    }));
}

// The title from block `index` on, with the lines it wrapped onto.
function withContinuation(blocks: Block[], index: number, start: string): string {
  let text = start;
  for (let next = index + 1; next < blocks.length && next <= index + 3; next++) {
    if (!DANGLING.test(text)) break;
    const line = blocks[next]!.text;
    if (line.length > MAX_CONTINUATION || TITLE_LABEL.test(line)) break;
    text = `${text} ${line}`;
  }
  return text;
}

/** The title the start of a converted document shows, or null. */
export function earlyTitle(markdown: string): string | null {
  const blocks = blocksOf(markdown);
  for (const [index, block] of blocks.entries()) {
    const label = TITLE_LABEL.exec(block.text);
    if (!label) continue;
    // `**Title: A study**`: the closing mark of the label's bold.
    const rest = label[1]!.replace(/(?:\*\*|__)$/, "").trim();
    const next = blocks[index + 1];
    const title =
      rest !== ""
        ? withContinuation(blocks, index, rest)
        : next
          ? withContinuation(blocks, index + 1, next.text)
          : null;
    const accepted = documentTitle(title);
    if (accepted) return accepted;
  }
  for (const [index, block] of blocks.entries()) {
    if (!block.heading || AFFILIATION.test(block.text)) continue;
    const accepted = documentTitle(withContinuation(blocks, index, block.text));
    if (accepted) return accepted;
    // "Abstract", "Contents": past the title page, the next heading is a section's. A year
    // or a "Slide 1" above the title is skipped like an affiliation.
    if (SECTION_TITLE.test(block.text.replaceAll(/^[*_`]+|[*_`]+$/g, "").trim()))
      return null;
  }
  return null;
}
