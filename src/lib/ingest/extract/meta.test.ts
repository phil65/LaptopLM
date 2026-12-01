import { afterEach, describe, expect, test } from "bun:test";

import {
  MAX_AUTHOR,
  MAX_SITE,
  MAX_TITLE,
  cleanDate,
  cleanLanguage,
  cleanMeta,
  cleanPageCount,
  cleanText,
  firstDate,
  firstLanguage,
  firstText,
} from "./meta";

const FIXED = { contentType: "text/html", extraction: "readability", finalUrl: null };

describe("cleanMeta", () => {
  test("caps title, author and site, by code points, with an ellipsis", () => {
    const meta = cleanMeta(
      { title: "t".repeat(1000), author: "a".repeat(1000), site: "😀".repeat(1000) },
      FIXED,
    );
    expect(Array.from(meta.title!)).toHaveLength(MAX_TITLE);
    expect(meta.title!.endsWith("…")).toBe(true);
    expect(Array.from(meta.author!)).toHaveLength(MAX_AUTHOR);
    expect(Array.from(meta.site!)).toHaveLength(MAX_SITE);
    // Never half a surrogate pair.
    expect(meta.site!.isWellFormed()).toBe(true);
  });

  test("keeps what fits as it is", () => {
    expect(cleanText("x".repeat(MAX_TITLE), MAX_TITLE)).toBe("x".repeat(MAX_TITLE));
  });

  test("strips control characters, bidi overrides and zero-width characters", () => {
    expect(cleanText("Evil\u0000 title\u202E\u2066 with\u200B\nbreaks\t", 300)).toBe(
      "Evil title with breaks",
    );
    expect(cleanText("\u0007\u200B ", 300)).toBeNull();
    // The Arabic letter mark is a bidi control too (M1 review).
    expect(cleanText("a\u061Cb", 300)).toBe("a b");
    expect(cleanText("half \uD800 pair", 300)).toBe("half \uFFFD pair");
  });

  test("nulls what isn't text", () => {
    const meta = cleanMeta(
      {
        title: 42,
        author: {},
        site: ["x"],
        publishedAt: 1,
        language: true,
        pageCount: "3",
      },
      FIXED,
    );
    expect(meta).toEqual({
      title: null,
      author: null,
      site: null,
      publishedAt: null,
      language: null,
      pageCount: null,
      ...FIXED,
    });
  });
});

describe("cleanText: huge input (review 2)", () => {
  test("a 5 MB title is cut before it is processed", () => {
    const huge = `${"\u{1F600}".repeat(1_000)}${"A".repeat(5 * 1024 * 1024)}`;
    const started = performance.now();
    const title = cleanText(huge, MAX_TITLE);
    expect(performance.now() - started).toBeLessThan(50);
    expect(Array.from(title!)).toHaveLength(MAX_TITLE);
    expect(title!.isWellFormed()).toBe(true);
  });

  test("the cut never splits a surrogate pair", () => {
    // 4 × 2 units: the prefix ends after a high surrogate, which goes.
    const text = `${"a".repeat(7)}\u{1F600}rest`;
    expect(cleanText(text, 2)).toBe("a…");
    expect(cleanText(text, 2)!.isWellFormed()).toBe(true);
  });
});

describe("first valid candidate (review 8)", () => {
  test("empty, blank and unreadable candidates don't stop the chain", () => {
    expect(firstText(MAX_TITLE, "", "   ", "\u0000", null, "Title", "Other")).toBe(
      "Title",
    );
    expect(firstDate("forthcoming", "", "2026-11-03")).toBe("2026-11-03");
    expect(firstLanguage("", "nonsense words", "en_GB")).toBe("en-GB");
    expect(firstText(MAX_TITLE, "", null)).toBeNull();
  });
});

describe("cleanDate", () => {
  test("the day as written", () => {
    expect(cleanDate("2026-11-03T00:30:00+01:00")).toBe("2026-11-03");
    expect(cleanDate("2026-11-03")).toBe("2026-11-03");
    expect(cleanDate("2017/06/12")).toBe("2017-06-12");
    expect(cleanDate("June 12, 2017")).toBe("2017-06-12");
    expect(cleanDate("Tue, 03 Nov 2026 10:00:00 GMT")).toBe("2026-11-03");
    expect(cleanDate(new Date(Date.UTC(2020, 1, 29)))).toBe("2020-02-29");
  });

  test("impossible and implausible dates are null", () => {
    expect(cleanDate("2026-02-30")).toBeNull();
    expect(cleanDate("0001-01-01")).toBeNull();
    expect(cleanDate("9999-01-01")).toBeNull();
    expect(cleanDate("yesterday")).toBeNull();
    expect(cleanDate("")).toBeNull();
    expect(cleanDate(new Date(Number.NaN))).toBeNull();
  });
});

describe("cleanDate in other time zones (review 10)", () => {
  const original = process.env.TZ;
  afterEach(() => {
    process.env.TZ = original;
  });

  test.each(["America/Los_Angeles", "Pacific/Kiritimati", "UTC"])("%s", (zone) => {
    process.env.TZ = zone;
    expect(cleanDate("2026")).toBe("2026-01-01");
    expect(cleanDate("2026-11")).toBe("2026-11-01");
    expect(cleanDate("2026/11")).toBe("2026-11-01");
    expect(cleanDate("June 12, 2017")).toBe("2017-06-12");
    expect(cleanDate("12 June 2017")).toBe("2017-06-12");
    expect(cleanDate("2017/06/12")).toBe("2017-06-12");
    expect(cleanDate("Tue, 03 Nov 2026 10:00:00 GMT")).toBe("2026-11-03");
    expect(cleanDate("2026-13")).toBeNull();
  });
});

describe("cleanLanguage", () => {
  test("canonical BCP 47 tags", () => {
    expect(cleanLanguage("en")).toBe("en");
    expect(cleanLanguage("en-gb")).toBe("en-GB");
    expect(cleanLanguage("de_DE")).toBe("de-DE");
  });

  test("anything else is null", () => {
    expect(cleanLanguage("english please")).toBeNull();
    expect(cleanLanguage("x".repeat(40))).toBeNull();
    expect(cleanLanguage("en-<script>")).toBeNull();
    expect(cleanLanguage("")).toBeNull();
  });
});

describe("cleanPageCount", () => {
  test("a positive integer up to the cap", () => {
    expect(cleanPageCount(15)).toBe(15);
    expect(cleanPageCount(0)).toBeNull();
    expect(cleanPageCount(1.5)).toBeNull();
    expect(cleanPageCount(1_000_000)).toBeNull();
  });
});
