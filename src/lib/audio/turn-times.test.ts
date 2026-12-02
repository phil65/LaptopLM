import { describe, expect, test } from "bun:test";

import { turnStarts } from "./turn-times";

describe("turnStarts", () => {
  test("each turn starts where the characters before it end, as a share of the audio", () => {
    const transcript = [
      { text: "a".repeat(10) },
      { text: "b".repeat(30) },
      { text: "c".repeat(60) },
    ];
    expect(turnStarts(transcript, 200)).toEqual([0, 20, 80]);
  });

  test("characters, not UTF-16 units: an emoji is one", () => {
    expect(turnStarts([{ text: "😀😀" }, { text: "ab" }], 10)).toEqual([0, 5]);
  });

  test("nothing to go by: every turn at the start", () => {
    expect(turnStarts([{ text: "" }, { text: "" }], 100)).toEqual([0, 0]);
    expect(turnStarts([{ text: "a" }, { text: "b" }], 0)).toEqual([0, 0]);
    expect(turnStarts([{ text: "a" }], Number.NaN)).toEqual([0]);
    expect(turnStarts([], 100)).toEqual([]);
  });
});
