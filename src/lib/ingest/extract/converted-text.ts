// What a converter leaves in a document's text that no reader wants (exploration F8),
// removed before the text is sanitized, chunked and shown in a highlighted passage.

// docling's image placeholders: with images off (extract/docler.ts) an image is still
// written, as `![img-3](img-3.png)` or a bare `img-3` line. The images aren't kept, so
// neither is their syntax.
const IMAGE = /!\[[^\]\n]{0,200}\]\([^)\n]{0,500}\)/g;
const PLACEHOLDER_LINE = /^[ \t]*(?:image|img)[-_]?\d+(?:\.[a-z]{3,4})?[ \t]*$/gim;

// LaTeX writes an accent as its own spacing character before the letter (\"o): the PDF's
// text then reads "J¨oran" for "Jöran". Each spacing accent before a letter it can mark
// becomes the combining one after it, and NFC makes one character of the pair. Only the
// letters each accent marks in the languages that use it: "it´s" (the acute as an
// apostrophe) stays as it is.
const ACCENTS: Record<string, { combining: string; letters: string }> = {
  "¨": { combining: "̈", letters: "aeiouyAEIOUY" },
  "´": { combining: "́", letters: "aeiouycnzAEIOUYCNZ" },
  ˆ: { combining: "̂", letters: "aeiouAEIOU" },
  "˜": { combining: "̃", letters: "anoANO" },
  ˇ: { combining: "̌", letters: "cdenrstzCDENRSTZ" },
  "˚": { combining: "̊", letters: "auAU" },
  "¸": { combining: "̧", letters: "cstCST" },
  "˘": { combining: "̆", letters: "agAG" },
};
// A dotless i under its accent (\'\i: "F´ısica") is the i with it.
const ACCENT_BEFORE_LETTER = /([¨´ˆ˜ˇ˚¸˘])([A-Za-zı])/g;
// A dotless i under an accent ("Fı́sica"): the accent is the dot's place.
const DOTLESS_I = /ı(?=[̀-ͯ])/g;

/** A converted document's text without image placeholders, its accents composed. */
export function cleanConvertedText(markdown: string): string {
  return markdown
    .replaceAll(IMAGE, "")
    .replaceAll(PLACEHOLDER_LINE, "")
    .replaceAll(ACCENT_BEFORE_LETTER, (match, accent: string, letter: string) => {
      const known = ACCENTS[accent];
      const base = letter === "ı" ? "i" : letter;
      return known?.letters.includes(base) ? `${base}${known.combining}` : match;
    })
    .replaceAll(DOTLESS_I, "i")
    .normalize("NFC")
    .replaceAll(/\n{3,}/g, "\n\n");
}
