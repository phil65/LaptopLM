import { describe, expect, test } from "bun:test";

import type { ChatCitation } from "@/lib/db/schema";

import { markdownFileName, noteMarkdown, notesMarkdown } from "./export";

function citation(n: number, overrides: Partial<ChatCitation> = {}): ChatCitation {
  return {
    n,
    sourceId: `00000000-0000-4000-8000-00000000000${n}`,
    sourceTitle: `Source ${n}`,
    page: null,
    pageLabel: null,
    passage: "…",
    ...overrides,
  };
}

describe("noteMarkdown", () => {
  test("the title as the heading, the text as stored", () => {
    expect(
      noteMarkdown({ title: "Field notes", markdown: "- **Basalt**\n", citations: [] }),
    ).toBe("# Field notes\n\n- **Basalt**\n");
  });

  test("a note that starts with its own title as a heading isn't headed twice", () => {
    const note = {
      title: "FAQ · Rocks",
      markdown: "# FAQ · Rocks\n\nText.",
      citations: [],
    };
    expect(noteMarkdown(note)).toBe("# FAQ · Rocks\n\nText.\n");
    expect(noteMarkdown(note, 2)).toBe("## FAQ · Rocks\n\nText.\n");
  });

  test("its markers' sources listed at the end, escaped, with where", () => {
    const markdown = "Rises [1][2], then [1, 3].";
    const citations = [
      citation(2, { page: 4, pageLabel: "2" }),
      citation(1, { sourceTitle: "[click](https://evil.example) *x*", seconds: 75 }),
      citation(3),
      // No marker for it in the text.
      citation(4),
    ];
    expect(noteMarkdown({ title: "Answer", markdown, citations })).toBe(
      [
        "# Answer",
        "",
        "Rises [1][2], then [1, 3].",
        "",
        "**Sources**",
        "",
        "- \\[1\\] \\[click\\](https://evil.example) \\*x\\*, 1:15",
        "- \\[2\\] Source 2, p. 2 (PDF p. 4)",
        "- \\[3\\] Source 3",
        "",
      ].join("\n"),
    );
  });

  test("a title over several lines is one heading line", () => {
    expect(noteMarkdown({ title: "a\nb", markdown: "", citations: [] })).toBe("# a b\n");
  });
});

describe("notesMarkdown", () => {
  test("the notebook's title, then each note under it, apart", () => {
    expect(
      notesMarkdown("Rocks", [
        { title: "One", markdown: "First.", citations: [] },
        { title: "Two", markdown: "Second.", citations: [] },
      ]),
    ).toBe("# Rocks\n\n---\n\n## One\n\nFirst.\n\n---\n\n## Two\n\nSecond.\n");
  });

  test("no notes: says so", () => {
    expect(notesMarkdown("Rocks", [])).toBe("# Rocks\n\nNo notes yet.\n");
  });
});

describe("markdownFileName", () => {
  test("the title with .md, without what a file name can't hold", () => {
    expect(markdownFileName("Field notes")).toBe("Field notes.md");
    expect(markdownFileName("a/b\\c: d?*\u202e\u0000e")).toBe("a b c d e.md");
    expect(markdownFileName("...hidden")).toBe("hidden.md");
    expect(markdownFileName("  ")).toBe("Notes.md");
    expect(markdownFileName("x".repeat(300))).toBe(`${"x".repeat(100)}.md`);
  });
});
