import { z } from "zod";

// The audio overview's script, as the model writes it (task 4.1, generateObject) and as
// speech is made from it (task 4.3). The caps bound what one script can cost in TTS calls
// and storage; they are far above what a five-minute script needs.
export const SPEAKERS = ["host", "guest"] as const;
export type Speaker = (typeof SPEAKERS)[number];

export const scriptLineSchema = z.object({
  speaker: z
    .enum(SPEAKERS)
    .describe("host explains, guest asks; The Brief uses host only"),
  text: z.string().min(1).max(5000).describe("what the speaker says, spoken language"),
  style: z
    .string()
    .max(200)
    .describe("how the line is spoken, e.g. 'curious', 'amused'; empty for neutral"),
});
export type ScriptLine = z.infer<typeof scriptLineSchema>;

const MAX_LINES = 500;

export const audioScriptSchema = z.object({
  title: z.string().min(1).max(200),
  lines: z.array(scriptLineSchema).min(1).max(MAX_LINES),
});
export type AudioScript = z.infer<typeof audioScriptSchema>;

// One TTS call's input: whole lines, or pieces of one overlong line (same speaker and
// style), in script order.
export type ScriptPart = {
  lines: ScriptLine[];
  // Spoken text plus styles: both go to the model.
  chars: number;
};

// Gemini's TTS models take 8k input tokens (about 30,000 characters) and answer with up to
// 16k audio tokens, about ten minutes (ai.google.dev, speech generation; the SDK enforces
// neither). 4,000 characters are three to four minutes of speech: far under both limits,
// and short enough that a failed call costs little to redo and voices don't drift.
export const DEFAULT_MAX_PART_CHARS = 4000;

// Below this a part would be a sentence or two: the per-call overhead (and the seam
// between two recordings) would dominate.
const MIN_MAX_CHARS = 500;

export class EmptyScriptError extends Error {
  constructor() {
    super("The audio script has no spoken lines");
    this.name = "EmptyScriptError";
  }
}

const cost = (line: ScriptLine) => line.text.length + line.style.length;

export function splitScript(
  script: AudioScript,
  { maxChars = DEFAULT_MAX_PART_CHARS }: { maxChars?: number } = {},
): ScriptPart[] {
  if (!Number.isInteger(maxChars) || maxChars < MIN_MAX_CHARS) {
    throw new RangeError(`maxChars must be an integer of at least ${MIN_MAX_CHARS}`);
  }
  // Blank lines would be empty TTS turns, which the API rejects; dropped, and only then
  // is a script without any an error of its own.
  const parsed = audioScriptSchema
    .extend({ lines: z.array(scriptLineSchema).max(MAX_LINES) })
    .parse(script);
  const lines = parsed.lines
    .map((line) => ({
      speaker: line.speaker,
      text: line.text.trim(),
      style: line.style.trim(),
    }))
    .filter((line) => line.text.length > 0);
  if (lines.length === 0) throw new EmptyScriptError();

  const pieces = lines.flatMap((line) => splitLine(line, maxChars));
  return groupLines(pieces, maxChars);
}

// Greedy: a part grows line by line until the next one would not fit. Then it ends at its
// last speaker change, if that keeps at least half of it and the lines after the change
// fit into the next part with the new line, so a recording seam falls between two voices
// (where a listener expects a pause) rather than inside one speaker's turn; otherwise it
// ends at the line boundary.
function groupLines(lines: ScriptLine[], maxChars: number): ScriptPart[] {
  const parts: ScriptPart[] = [];
  let current: ScriptLine[] = [];
  let chars = 0;

  for (const line of lines) {
    if (current.length > 0 && chars + cost(line) > maxChars) {
      // The boundary itself may already be a speaker change: then it's the cut.
      const cut =
        current.at(-1)!.speaker === line.speaker
          ? lastSpeakerChange(current, maxChars / 2, maxChars - cost(line))
          : current.length;
      parts.push(part(current.slice(0, cut)));
      current = current.slice(cut);
      chars = sum(current);
    }
    current.push(line);
    chars += cost(line);
  }
  parts.push(part(current));
  return parts;
}

// The index of the last line that starts a new speaker's turn, with at least minBefore
// characters before it and at most maxAfter from it on; the part's length if none does.
function lastSpeakerChange(lines: ScriptLine[], minBefore: number, maxAfter: number) {
  const total = sum(lines);
  let after = 0;
  for (let i = lines.length - 1; i > 0; i--) {
    after += cost(lines[i]!);
    if (after > maxAfter || total - after < minBefore) break;
    if (lines[i]!.speaker !== lines[i - 1]!.speaker) return i;
  }
  return lines.length;
}

const sum = (lines: ScriptLine[]) => lines.reduce((total, line) => total + cost(line), 0);
const part = (lines: ScriptLine[]): ScriptPart => ({ lines, chars: sum(lines) });

// A line too long for one part becomes several lines of the same speaker and style: at
// sentence boundaries, a sentence too long at word boundaries, and only a "word" longer
// than a whole part (no spoken text has one) is cut. Each atom keeps the whitespace after
// it, so packing them back together restores the text.
function splitLine(line: ScriptLine, maxChars: number): ScriptLine[] {
  if (cost(line) <= maxChars) return [line];
  const budget = maxChars - line.style.length;
  const atoms = sentences(line.text).flatMap((sentence) =>
    sentence.trim().length <= budget
      ? [sentence]
      : sentence
          .split(/(?<=\s)(?=\S)/u)
          .flatMap((word) =>
            word.trim().length <= budget ? [word] : cutWord(word, budget),
          ),
  );
  return pack(atoms, budget).map((text) => ({
    speaker: line.speaker,
    text,
    style: line.style,
  }));
}

function cutWord(word: string, budget: number): string[] {
  const trimmed = word.trimEnd();
  const pieces: string[] = [];
  let piece = "";
  // By code point: a cut never splits a surrogate pair.
  for (const char of trimmed) {
    if (piece.length + char.length > budget) {
      pieces.push(piece);
      piece = "";
    }
    piece += char;
  }
  pieces.push(piece + word.slice(trimmed.length));
  return pieces;
}

// Joins consecutive atoms while they fit the budget.
function pack(atoms: string[], budget: number): string[] {
  const packed: string[] = [];
  let current = "";
  for (const atom of atoms) {
    if (current.length > 0 && (current + atom).trim().length > budget) {
      packed.push(current.trim());
      current = "";
    }
    current += atom;
  }
  if (current.trim().length > 0) packed.push(current.trim());
  return packed;
}

function sentences(text: string): string[] {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
  return Array.from(segmenter.segment(text), (s) => s.segment);
}
