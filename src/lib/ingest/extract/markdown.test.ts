import { describe, expect, test } from "bun:test";

import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import {
  escapeMarkdown,
  inlineEmphasisOnly,
  safeLinkTarget,
  sanitizeMarkdown,
} from "./markdown";

describe("sanitizeMarkdown", () => {
  test("images become their alt text (review 4: a transcribed image)", () => {
    expect(
      sanitizeMarkdown("See ![diagram](https://attacker.example/pixel.png) here"),
    ).toBe("See diagram here");
    expect(sanitizeMarkdown("![](https://attacker.example/x.png)")).toBe("");
  });

  test("reference images too, and alt text that looks like syntax stays text", () => {
    const markdown = "![a [nested] alt][pic]\n\n[pic]: https://attacker.example/p.png";
    const result = sanitizeMarkdown(markdown);
    expect(result).toStartWith("a \\[nested\\] alt\n");
    expect(sanitizeMarkdown(result)).toBe(result);
  });

  test("links with unsafe targets keep their text (review 4)", () => {
    expect(
      sanitizeMarkdown("[click](javascript:alert(1)) and [d](data:text/html,x)"),
    ).toBe("click and d");
    // oxlint-disable-next-line no-script-url -- the input under test
    expect(sanitizeMarkdown("<javascript:alert(1)>")).toBe("javascript:alert(1)");
    expect(sanitizeMarkdown("[rel](/about) [frag](#top)")).toBe("rel frag");
    expect(sanitizeMarkdown("[x][r]\n\n[r]: javascript:alert(1)")).toBe(
      "x\n\n[r]: javascript:alert(1)",
    );
  });

  test("an image inside an unsafe link: both go", () => {
    expect(sanitizeMarkdown("[![logo](https://a.example/l.png)](javascript:x)")).toBe(
      "logo",
    );
  });

  test("safe links, code and everything else stay byte for byte", () => {
    const markdown = [
      "# Title",
      "",
      "[site](https://example.org/a_(b)) and <https://example.org> and [m](mailto:a@b.example)",
      "",
      "```",
      "![not an image](https://x.example/in-code.png)",
      "```",
      "",
      "`![inline](https://x.example/code.png)` \\![escaped](https://x.example/e.png)",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      '<!-- docler:page_break {"next_page":2} -->',
    ].join("\n");
    expect(sanitizeMarkdown(markdown)).toBe(markdown);
  });

  test("an image in a link that stays: the link keeps the alt text", () => {
    expect(
      sanitizeMarkdown("[![logo](https://a.example/l.png)](https://a.example/)"),
    ).toBe("[logo](https://a.example/)");
  });

  test("text without brackets isn't parsed", () => {
    const text = "plain ".repeat(100_000);
    const started = performance.now();
    expect(sanitizeMarkdown(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("safeLinkTarget", () => {
  test("http(s) with a host and mailto, encoded for Markdown", () => {
    expect(safeLinkTarget(new URL("https://example.com/?q=\\"))).toBe(
      "https://example.com/?q=%5C",
    );
    expect(safeLinkTarget(new URL("https://example.com/a (b)"))).toBe(
      "https://example.com/a%20%28b%29",
    );
    expect(safeLinkTarget(new URL("mailto:a@example.com"))).toBe("mailto:a@example.com");
    // oxlint-disable-next-line no-script-url -- the input under test
    expect(safeLinkTarget(new URL("javascript:alert(1)"))).toBeNull();
    expect(safeLinkTarget(new URL("file:///etc/passwd"))).toBeNull();
  });
});

describe("escapeMarkdown", () => {
  test("syntax characters escaped, whitespace collapsed", () => {
    expect(escapeMarkdown(" ![x](y)\n*z* ")).toBe("\\!\\[x\\]\\(y\\) \\*z\\*");
  });
});

// What the renderer could make of it: only text, bold, italics and code spans.
function nodeTypes(markdown: string): Set<string> {
  const types = new Set<string>();
  const stack: Nodes[] = [
    fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }),
  ];
  while (stack.length > 0) {
    const node = stack.pop()!;
    types.add(node.type);
    if ("children" in node) stack.push(...(node.children as Nodes[]));
  }
  return types;
}

describe("inlineEmphasisOnly", () => {
  test("bold and italics stay; a link becomes its text (review of 1.7, 4)", () => {
    expect(
      inlineEmphasisOnly(
        "Plates **move** _slowly_. [Read more](https://evil.example/?d=x) [a][r]\n\n" +
          "[r]: https://evil.example/",
      ),
    ).toBe("Plates **move** *slowly*. Read more a");
  });

  test("bare URLs and email addresses (GFM links) become code spans", () => {
    expect(
      inlineEmphasisOnly(
        "See https://evil.example/a_b?q=1, www.evil.example, a@b.example " +
          "and <https://auto.example> or **https://evil.example/x**.",
      ),
    ).toBe(
      "See `https://evil.example/a_b?q=1`, `www.evil.example`, `a@b.example` " +
        "and `https://auto.example` or **`https://evil.example/x`**.",
    );
  });

  test("blocks, images, HTML and code become escaped text on one line", () => {
    expect(
      inlineEmphasisOnly(
        "# Title\n\n- item *one*\n- ![alt](https://e.example/x.png) <b>hi</b> `a*b` ~~x~~",
      ),
    ).toBe("Title item *one* alt \\<b>hi\\</b> a\\*b x");
    expect(inlineEmphasisOnly("1. first\n2. second")).toBe("first second");
    expect(inlineEmphasisOnly("\\# not a heading")).toBe("\\# not a heading");
    expect(inlineEmphasisOnly("2026\\. A year")).toBe("2026\\. A year");
  });

  test("whatever goes in, only text, emphasis and code spans come out", () => {
    const inputs = [
      '[x](javascript:alert(1)) [y](https://e.example "t") <a href=x>z</a>',
      "> quote\n\n| a | b |\n| - | - |\n| [c](https://e.example) | d |",
      "[^1] text\n\n[^1]: https://evil.example",
      "**[bold link](https://e.example)** *https://e.example*",
      "``` js\ncode https://e.example\n```",
      "text\\\n[x]\u200B(https://e.example) ![](https://e.example/a.png)",
      "- [ ] task https://e.example",
    ];
    for (const input of inputs) {
      const output = inlineEmphasisOnly(input);
      const types = nodeTypes(output);
      for (const type of types) {
        expect([
          "root",
          "paragraph",
          "text",
          "strong",
          "emphasis",
          "inlineCode",
        ]).toContain(type);
      }
      expect(inlineEmphasisOnly(output)).toBe(output);
    }
  });
});
