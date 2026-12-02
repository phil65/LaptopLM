import { describe, expect, test } from "bun:test";

import { matchesTitle } from "./notebook-search";

describe("matchesTitle", () => {
  test("case and accents don't matter, words in any order", () => {
    expect(matchesTitle("Café Culture in Lisbon", "cafe")).toBe(true);
    expect(matchesTitle("Café Culture in Lisbon", "LISBON café")).toBe(true);
    expect(matchesTitle("Plate tectonics", "tect")).toBe(true);
  });

  test("every word must be there", () => {
    expect(matchesTitle("Plate tectonics", "plate volcano")).toBe(false);
  });

  test("an empty or blank query matches everything", () => {
    expect(matchesTitle("Anything", "")).toBe(true);
    expect(matchesTitle("Anything", "   ")).toBe(true);
  });
});
