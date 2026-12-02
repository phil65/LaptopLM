import { describe, expect, test } from "bun:test";

import {
  audioScriptSchema,
  EmptyScriptError,
  splitScript,
  type AudioScript,
  type ScriptLine,
  type ScriptPart,
} from "./script";

const line = (speaker: ScriptLine["speaker"], text: string, style = ""): ScriptLine => ({
  speaker,
  text,
  style,
});
const script = (lines: ScriptLine[]): AudioScript => ({ title: "Test", lines });
// A sentence of exactly n characters, capitalized (ICU's sentence breaks need that).
const sentence = (n: number) => {
  let text = "Some";
  while (text.length < n) text += " words";
  return `${text
    .slice(0, n - 1)
    .trimEnd()
    .padEnd(n - 1, "s")}.`;
};
const spokenText = (parts: ScriptPart[]) =>
  parts.flatMap((part) => part.lines.map((l) => l.text)).join(" ");
const words = (text: string) => text.split(/\s+/).filter(Boolean);

describe("splitScript", () => {
  test("a short script is one part with every line, speaker and style", () => {
    const lines = [
      line("host", "Welcome to the show.", "warm"),
      line("guest", "Thanks for having me!", "excited"),
      line("host", "Let's start.", ""),
    ];
    const parts = splitScript(script(lines));
    expect(parts).toHaveLength(1);
    expect(parts[0]!.lines).toEqual(lines);
    expect(parts[0]!.chars).toBe(
      lines.reduce((n, l) => n + l.text.length + l.style.length, 0),
    );
  });

  test("no part exceeds the limit, counting text and style, and order is kept", () => {
    const lines = Array.from({ length: 40 }, (_, i) =>
      line(i % 2 ? "guest" : "host", sentence(150 + ((i * 37) % 200)), "calm"),
    );
    const parts = splitScript(script(lines), { maxChars: 1000 });
    expect(parts.length).toBeGreaterThan(5);
    for (const part of parts) {
      expect(part.chars).toBeLessThanOrEqual(1000);
      expect(part.lines.length).toBeGreaterThan(0);
    }
    expect(parts.flatMap((p) => p.lines)).toEqual(lines);
  });

  test("parts end at a speaker change rather than inside one speaker's turn", () => {
    // host speaks three lines in a row, then guest: cutting greedily at 1000 would
    // separate host's third line from the first two.
    const lines = [
      line("guest", sentence(600)),
      line("host", sentence(200)),
      line("host", sentence(200)),
      line("host", sentence(200)),
      line("guest", sentence(300)),
    ];
    const parts = splitScript(script(lines), { maxChars: 1000 });
    expect(parts.map((p) => p.lines.map((l) => l.speaker))).toEqual([
      ["guest"],
      ["host", "host", "host", "guest"],
    ]);
  });

  test("a speaker change that would leave a tiny part is not taken", () => {
    const lines = [
      line("guest", sentence(100)),
      line("host", sentence(300)),
      line("host", sentence(300)),
      line("host", sentence(350)),
    ];
    const parts = splitScript(script(lines), { maxChars: 1000 });
    expect(parts.map((p) => p.lines.length)).toEqual([3, 1]);
  });

  test("a speaker change whose rest wouldn't fit with the next line is not taken", () => {
    const lines = [
      line("guest", sentence(500)),
      line("host", sentence(450)),
      line("host", sentence(900)),
    ];
    const parts = splitScript(script(lines), { maxChars: 1000 });
    expect(parts.map((p) => p.lines.length)).toEqual([2, 1]);
    for (const part of parts) expect(part.chars).toBeLessThanOrEqual(1000);
  });

  test("an overlong line is split at sentence boundaries, keeping speaker and style", () => {
    const sentences = Array.from({ length: 12 }, (_, i) => sentence(120 + i * 10));
    const text = sentences.join(" ");
    const parts = splitScript(script([line("guest", text, "thoughtful")]), {
      maxChars: 600,
    });
    expect(parts.length).toBeGreaterThan(1);
    const pieces = parts.flatMap((p) => p.lines);
    for (const piece of pieces) {
      expect(piece.speaker).toBe("guest");
      expect(piece.style).toBe("thoughtful");
      expect(piece.text.length + piece.style.length).toBeLessThanOrEqual(600);
      // Every piece is whole sentences.
      expect(piece.text.endsWith(".")).toBe(true);
      expect(sentences.some((s) => piece.text.startsWith(s))).toBe(true);
    }
    expect(pieces.map((p) => p.text).join(" ")).toBe(text);
  });

  test("a sentence longer than the limit is split between words, never inside one", () => {
    const text = `${"alpha beta gamma delta ".repeat(100)}end.`;
    const parts = splitScript(script([line("host", text)]), { maxChars: 500 });
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.chars).toBeLessThanOrEqual(500);
      for (const w of words(part.lines.map((l) => l.text).join(" "))) {
        expect(["alpha", "beta", "gamma", "delta", "end."]).toContain(w);
      }
    }
    expect(words(spokenText(parts))).toEqual(words(text));
  });

  test("only a word longer than a whole part is cut, and nothing is lost", () => {
    const giant = "x".repeat(1200);
    const text = `Before. ${giant} after.`;
    const parts = splitScript(script([line("host", text)]), { maxChars: 500 });
    for (const part of parts) expect(part.chars).toBeLessThanOrEqual(500);
    expect(spokenText(parts).replaceAll(/\s+/g, "")).toBe(text.replaceAll(/\s+/g, ""));
  });

  test("blank lines are dropped and text is trimmed", () => {
    const parts = splitScript(
      script([line("host", "  Hello.  "), line("guest", "   "), line("guest", "Hi.")]),
    );
    expect(parts[0]!.lines).toEqual([line("host", "Hello."), line("guest", "Hi.")]);
  });

  test("an empty script is an error", () => {
    expect(() => splitScript(script([]))).toThrow(EmptyScriptError);
    expect(() => splitScript(script([line("host", " \n ")]))).toThrow(EmptyScriptError);
  });

  test("a script that breaks the schema is an error", () => {
    const bad = { title: "T", lines: [{ speaker: "narrator", text: "Hi.", style: "" }] };
    expect(() => splitScript(bad as unknown as AudioScript)).toThrow();
  });

  test("a limit too small to be useful is refused", () => {
    expect(() => splitScript(script([line("host", "Hi.")]), { maxChars: 100 })).toThrow(
      RangeError,
    );
    expect(() =>
      splitScript(script([line("host", "Hi.")]), { maxChars: 1000.5 }),
    ).toThrow(RangeError);
  });

  test("a line boundary that is a speaker change is cut there, parts stay full", () => {
    // Review finding: alternating speakers used to back up one line at every cut.
    const lines = Array.from({ length: 16 }, (_, i) =>
      line(i % 2 ? "guest" : "host", sentence(500)),
    );
    const parts = splitScript(script(lines), { maxChars: 4000 });
    expect(parts.map((p) => p.chars)).toEqual([4000, 4000]);
  });

  test("The Brief (one voice) is split at line boundaries", () => {
    const lines = Array.from({ length: 10 }, () => line("host", sentence(300)));
    const parts = splitScript(script(lines), { maxChars: 1000 });
    expect(parts.map((p) => p.lines.length)).toEqual([3, 3, 3, 1]);
  });
});

describe("audioScriptSchema", () => {
  test("accepts a script and rejects unknown speakers", () => {
    expect(
      audioScriptSchema.safeParse(script([line("host", "Hi.", "warm")])).success,
    ).toBe(true);
    expect(
      audioScriptSchema.safeParse({
        title: "T",
        lines: [{ speaker: "narrator", text: "Hi.", style: "" }],
      }).success,
    ).toBe(false);
  });
});
