import { describe, expect, test } from "bun:test";

import { answerTitle, firstSentence, plainLine } from "./title";

describe("a saved answer's title", () => {
  test("Markdown off a line", () => {
    expect(plainLine("* **Shift Duration:** A keeper's shift")).toBe(
      "Shift Duration: A keeper's shift",
    );
    expect(plainLine("## The _light_ and `code`")).toBe("The light and code");
    expect(plainLine("1. See [the page](https://example.com) ![a map](x.png)")).toBe(
      "See the page a map",
    );
    expect(plainLine("> - [x] done ~~not~~")).toBe("done not");
    // A lone star or underscore is text.
    expect(plainLine("5 * 3 = 15 and snake_case")).toBe("5 * 3 = 15 and snake_case");
  });

  test("the first sentence of the first line with words", () => {
    expect(
      firstSentence("\n---\n* **Shift Duration:** A keeper's shift was six weeks. Then"),
    ).toBe("Shift Duration: A keeper's shift was six weeks.");
    expect(firstSentence("No end here")).toBe("No end here");
    // 3.5 isn't a sentence end.
    expect(firstSentence("It grew 3.5 times. Later more.")).toBe("It grew 3.5 times.");
  });

  test("the question first, else the answer's first sentence", () => {
    expect(answerTitle("  How long was a keeper's **shift**?\n", "* **A:** b.")).toBe(
      "How long was a keeper's shift?",
    );
    expect(answerTitle(null, "* **Shift Duration:** Six weeks. More.")).toBe(
      "Shift Duration: Six weeks.",
    );
    expect(answerTitle("  ", "**Six weeks** on the rock.")).toBe(
      "Six weeks on the rock.",
    );
    expect(answerTitle(null, "---\n***")).toBe("Saved answer");
    const long = answerTitle(`${"why ".repeat(40)}?`, "x");
    expect([...long].length).toBe(80);
    expect(long.endsWith("…")).toBe(true);
  });
});
