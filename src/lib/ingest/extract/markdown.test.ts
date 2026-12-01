import { describe, expect, test } from "bun:test";

import { escapeMarkdown, safeLinkTarget, sanitizeMarkdown } from "./markdown";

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
