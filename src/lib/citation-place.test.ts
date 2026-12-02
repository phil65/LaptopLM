import { expect, test } from "bun:test";

import { pageDisplay } from "./citation-place";

test("pageDisplay: the printed label with the PDF page, else the PDF page", () => {
  expect(pageDisplay(23, "17")).toBe("p. 17 (PDF p. 23)");
  expect(pageDisplay(23, "xvii")).toBe("p. xvii (PDF p. 23)");
  expect(pageDisplay(23, null)).toBe("PDF p. 23");
  expect(pageDisplay(23, "23")).toBe("PDF p. 23");
  expect(pageDisplay(null, null)).toBeNull();
  expect(pageDisplay(undefined, undefined)).toBeNull();
});

test("pageDisplay: a passage across a page break names both pages (exploration F5)", () => {
  expect(pageDisplay(29, "21", { endPage: 30, endPageLabel: "22" })).toBe(
    "pp. 21–22 (PDF pp. 29–30)",
  );
  expect(pageDisplay(29, null, { endPage: 30, endPageLabel: null })).toBe(
    "PDF pp. 29–30",
  );
  expect(pageDisplay(29, "29", { endPage: 30, endPageLabel: "30" })).toBe(
    "PDF pp. 29–30",
  );
  // A label for one end only: the PDF pages, which are certain.
  expect(pageDisplay(8, "vii", { endPage: 9, endPageLabel: null })).toBe("PDF pp. 8–9");
  // The same page, or none given: as before.
  expect(pageDisplay(29, "21", { endPage: 29, endPageLabel: "21" })).toBe(
    "p. 21 (PDF p. 29)",
  );
  expect(pageDisplay(29, "21", {})).toBe("p. 21 (PDF p. 29)");
});

test("pageDisplay: a recording's time where a page would be", () => {
  expect(pageDisplay(null, null, { seconds: 754 })).toBe("12:34");
  expect(pageDisplay(null, null, { seconds: 0 })).toBe("0:00");
  expect(pageDisplay(null, null, { seconds: 3725 })).toBe("1:02:05");
  expect(pageDisplay(null, null, { seconds: null })).toBeNull();
});
