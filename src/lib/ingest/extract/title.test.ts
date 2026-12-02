import { describe, expect, test } from "bun:test";

import { earlyTitle } from "./title";

// Title pages as docling writes them (headings for every large line, a wrapped line cut
// into a heading and a paragraph), from the exploratory test's arXiv theses.
describe("a converted document's title from its first page (exploration F7)", () => {
  test('a "Title:" label wins over the headings above it, with its wrapped line', () => {
    const markdown = [
      "## University of Siegen",
      "arXiv:2502.08845v2 [cs.IR] 14 Feb 2025",
      "## Faculty IV: Department of Electrical Engineering and",
      "Computer Science",
      "## Master Thesis",
      "Title:",
      "## Optimal Dataset Size for Recommender Systems:",
      "Evaluating Algorithms’ Performance via Downsampling",
      "Supervisors:",
      "Prof. Dr. Jöran Beel",
    ].join("\n\n");
    expect(earlyTitle(markdown)).toBe(
      "Optimal Dataset Size for Recommender Systems: Evaluating Algorithms’ Performance via Downsampling",
    );
    expect(earlyTitle("**Title:** A study of lighthouses\n\nBody")).toBe(
      "A study of lighthouses",
    );
    expect(earlyTitle("**Title: A study of lighthouses**\n\nBody")).toBe(
      "A study of lighthouses",
    );
  });

  test("affiliations and the kind of thesis are skipped; a cut heading takes its next line", () => {
    const markdown = [
      "## DEPARTMENT OF INFORMATICS",
      "## TECHNISCHE UNIVERSITÄT MÜNCHEN",
      "## Master Thesis in Informatics",
      "## Out-of-distribution Detection with",
      "Energy-based Models",
      "Sven Elflein",
    ].join("\n\n");
    expect(earlyTitle(markdown)).toBe(
      "Out-of-distribution Detection with Energy-based Models",
    );
    expect(
      earlyTitle(
        "## Pontificia Universidad Católica de Chile\n\n## Facultad de Física\n\n## QUANTUM SCALAR THEORIES IN THE\n\n## ADS/CFT CORRESPONDENCE\n\nErnesto",
      ),
    ).toBe("QUANTUM SCALAR THEORIES IN THE ADS/CFT CORRESPONDENCE");
  });

  test("a title is never cut at a line break, nor joined with a paragraph", () => {
    expect(earlyTitle("# Plate tectonics and\nthe mantle\n\nBody text.")).toBe(
      "Plate tectonics and the mantle",
    );
    const paragraph = "word ".repeat(40).trim();
    expect(earlyTitle(`## Notes on\n\n${paragraph}`)).toBe("Notes on");
  });

  test("past the title page, nothing: a section heading isn't a title", () => {
    expect(earlyTitle("## Abstract\n\nText.\n\n## 2 Related Work\n\nMore.")).toBeNull();
    expect(earlyTitle("Just text.\n\nMore text.")).toBeNull();
    // A year or a slide number above the title is passed over.
    expect(earlyTitle("## 2025\n\n## Annual Sustainability Report\n\nBody")).toBe(
      "Annual Sustainability Report",
    );
    expect(earlyTitle("## Slide 1\n\n## Q4 Revenue Review")).toBe("Q4 Revenue Review");
    // Page-break markers between the lines don't count as text.
    expect(earlyTitle("<!-- docler:page_break 1 -->\n## A Title of One's Own")).toBe(
      "A Title of One's Own",
    );
  });
});
