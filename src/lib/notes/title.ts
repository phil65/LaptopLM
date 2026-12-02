import { firstLineTitle } from "@/lib/sources/queries";

// A saved answer's note title (exploration F4): its first line was raw Markdown
// ("* **Shift Duration:** A keeper's s…"). The question it answers names it best; without
// one, the answer's first sentence as plain text.

/** Inline and block Markdown off one line: what a reader sees of it. */
export function plainLine(line: string): string {
  return (
    line
      // Block markers: headings, quotes, list bullets and numbers, task boxes.
      .replace(/^\s*(?:#{1,6}\s+|>\s*)+/, "")
      .replace(/^\s*(?:[*+-]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, "")
      // Images keep their alt text, links their text.
      .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Emphasis, strong, strike-through and code marks (the words stay).
      .replaceAll(/(\*{1,3}|_{1,3}|~~|`+)(?=\S)([^*_~`]*?\S)\1/g, "$2")
      .replaceAll(/\s+/g, " ")
      .trim()
  );
}

/** The first sentence of the text's first line with words on it, without Markdown. */
export function firstSentence(markdown: string): string {
  const line =
    markdown
      .split("\n", 50)
      .map(plainLine)
      .find((part) => /[\p{L}\p{N}]/u.test(part)) ?? "";
  // Up to the first sentence end followed by a space; a heading-like "Label:" stays
  // whole with its text.
  const end = /[.!?](?=\s)/.exec(line);
  return end ? line.slice(0, end.index + 1) : line;
}

/** The note's title: the question (as asked), else the answer's first sentence. */
export function answerTitle(question: string | null, answer: string): string {
  const asked = question === null ? "" : plainLine(question.replaceAll(/\s+/g, " "));
  if (/[\p{L}\p{N}]/u.test(asked)) return firstLineTitle(asked);
  const sentence = firstSentence(answer);
  return sentence === "" ? "Saved answer" : firstLineTitle(sentence);
}
