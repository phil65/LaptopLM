import { describe, expect, test } from "bun:test";

import { cleanConvertedText } from "./converted-text";

describe("a converted document's leftovers (exploration F8)", () => {
  test("image placeholders go, the text around them stays", () => {
    expect(
      cleanConvertedText("Before.\n\nimg-3\n\n![img-4](img-4.png)\n\nAfter img-5 here."),
    ).toBe("Before.\n\nAfter img-5 here.");
    expect(cleanConvertedText("A ![chart](x.png) inline.")).toBe("A  inline.");
  });

  test("LaTeX's spacing accents become the letters they mark", () => {
    expect(cleanConvertedText("Prof. Dr. J¨oran Beel, Universit¨at, caf´e")).toBe(
      "Prof. Dr. Jöran Beel, Universität, café",
    );
    expect(cleanConvertedText("Facultad de Fı́sica")).toBe("Facultad de Física");
    expect(cleanConvertedText("Facultad de F´ısica, na¨ıve")).toBe(
      "Facultad de Física, naïve",
    );
    // Alone, or before a non-letter, an accent is kept.
    expect(cleanConvertedText("a ´ b, ¨1")).toBe("a ´ b, ¨1");
    // The acute as an apostrophe: no accent on an s or a t.
    expect(cleanConvertedText("it´s, don´t")).toBe("it´s, don´t");
  });

  test("page-break markers are untouched", () => {
    const marker = "<!-- docler:page_break 2 -->";
    expect(cleanConvertedText(`One.\n${marker}\nTwo.`)).toBe(`One.\n${marker}\nTwo.`);
  });
});
