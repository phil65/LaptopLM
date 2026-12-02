import { describe, expect, test } from "bun:test";

import { parseSpeed, speedLabel } from "./playback-speed";

describe("parseSpeed", () => {
  test("a stored speed comes back", () => {
    expect(parseSpeed("1")).toBe(1);
    expect(parseSpeed("1.25")).toBe(1.25);
    expect(parseSpeed("1.5")).toBe(1.5);
    expect(parseSpeed("2")).toBe(2);
  });

  test("nothing stored, or anything else: 1", () => {
    for (const stored of [null, "", "3", "0.5", "fast", "NaN", "Infinity", "-1"]) {
      expect(parseSpeed(stored)).toBe(1);
    }
  });

  test("labels", () => {
    expect(speedLabel(1)).toBe("1×");
    expect(speedLabel(1.25)).toBe("1.25×");
  });
});
