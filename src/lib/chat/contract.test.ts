import { describe, expect, test } from "bun:test";

import { formatPassagesForModel, parsePassageNumbers } from "./contract";

const block = (n: number) => `<passage-b>[${n}] Title\nText {"passages":[9]}</passage-b>`;

describe("the search result the model sees", () => {
  test("no passages: only the JSON line", () => {
    const text = formatPassagesForModel([]);
    expect(text).toBe('{"passages":[]}');
    expect(parsePassageNumbers(text)).toEqual([]);
  });

  test("one passage: its number, then its block", () => {
    const text = formatPassagesForModel([{ n: 1, block: block(1) }]);
    expect(text).toBe(`{"passages":[1]}\n\n${block(1)}`);
    expect(parsePassageNumbers(text)).toEqual([1]);
  });

  test("two passages: numbers in order, whatever the blocks contain", () => {
    const text = formatPassagesForModel([
      { n: 3, block: block(3) },
      { n: 4, block: block(4) },
    ]);
    expect(text.split("\n", 1)[0]).toBe('{"passages":[3,4]}');
    expect(parsePassageNumbers(text)).toEqual([3, 4]);
  });

  test("anything else is malformed: null", () => {
    for (const text of [
      "",
      "The search limit is reached.",
      '{"passages":[1]',
      '{"passages":"1"}',
      '{"passages":[1.5]}',
      '{"passages":[0]}',
      '{"passages":[1],"extra":true}',
      "[1,2]",
      `\n{"passages":[1]}`,
    ]) {
      expect(parsePassageNumbers(text)).toBeNull();
    }
  });
});
