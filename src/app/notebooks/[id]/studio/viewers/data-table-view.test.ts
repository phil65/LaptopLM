import { describe, expect, test } from "bun:test";

import type { DataTableContent } from "@/lib/studio-outputs/data-table-content";

import {
  csvField,
  csvFileName,
  isNumeric,
  nextSort,
  parseNumber,
  sortedRows,
  tableCsv,
} from "./data-table-view";

const row = (...values: string[]) =>
  values.map((value) => ({ value, citations: value === "" ? [] : [1] }));

describe("parseNumber", () => {
  test.each([
    ["12", 12],
    ["-3.5", -3.5],
    ["−4", -4],
    ["+7", 7],
    ["€1,200", 1200],
    ["$ 3.99", 3.99],
    ["10 cm/yr", 10],
    ["12 %", 12],
    ["12%", 12],
    ["1,200.5", 1200.5],
    ["1.200,5", 1200.5],
    ["1,000,000", 1_000_000],
    ["2.5 million", 2_500_000],
    ["500 thousand", 500_000],
    ["1.2 bn", 1_200_000_000],
    ["5e6", 5_000_000],
    ["1.5E-3", 0.0015],
    ["5.", 5],
    ["1'000", 1000],
  ])("%p is %p (en)", (value, number) => {
    expect(parseNumber(value, "en")).toBe(number);
  });

  test("a lone separator before three digits: the language's thousands separator", () => {
    expect(parseNumber("1,200", "en")).toBe(1200);
    expect(parseNumber("1.200", "en")).toBe(1.2);
    expect(parseNumber("1.200", "de")).toBe(1200);
    expect(parseNumber("1,200", "de")).toBe(1.2);
    expect(parseNumber("1,5", "en")).toBe(1.5);
    expect(parseNumber("1,5", "de")).toBe(1.5);
  });

  test("German scale words: a Billion is a thousand Milliarden", () => {
    expect(parseNumber("2 Mrd.", "de")).toBe(2e9);
    expect(parseNumber("1,5 Millionen", "de")).toBe(1_500_000);
    expect(parseNumber("1 Billion", "de")).toBe(1e12);
    expect(parseNumber("1 billion", "en")).toBe(1e9);
  });

  test.each([
    "",
    "about 5",
    "1998–2004",
    "5-10",
    "12.03.2024",
    "Mock row 2",
    "x1",
    "1 (est.)",
  ])("%p is no number", (value) => {
    expect(parseNumber(value, "en")).toBeNull();
  });
});

test("nextSort: ascending, descending, then none; another column starts ascending", () => {
  expect(nextSort(null, 1)).toEqual({ column: 1, direction: "ascending" });
  expect(nextSort({ column: 1, direction: "ascending" }, 1)).toEqual({
    column: 1,
    direction: "descending",
  });
  expect(nextSort({ column: 1, direction: "descending" }, 1)).toBeNull();
  expect(nextSort({ column: 1, direction: "descending" }, 0)).toEqual({
    column: 0,
    direction: "ascending",
  });
});

describe("sortedRows", () => {
  const rows = [
    row("Pacific", "10"),
    row("nazca", "9"),
    row("Item 10", "100"),
    row("Item 2", ""),
    row("", "9"),
  ];

  test("numbers as numbers, empty cells last both ways, ties in the table's order", () => {
    expect(isNumeric(rows, 1, "en")).toBe(true);
    expect(sortedRows(rows, { column: 1, direction: "ascending" }, "en")).toEqual([
      1, 4, 0, 2, 3,
    ]);
    expect(sortedRows(rows, { column: 1, direction: "descending" }, "en")).toEqual([
      2, 0, 1, 4, 3,
    ]);
  });

  test("text in the language's order: case aside, numbers in it as numbers", () => {
    expect(isNumeric(rows, 0, "en")).toBe(false);
    expect(sortedRows(rows, { column: 0, direction: "ascending" }, "en")).toEqual([
      3, 2, 1, 0, 4,
    ]);
    expect(sortedRows(rows, { column: 0, direction: "descending" }, "en")).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  test("a column with a word among numbers sorts as text; no sort keeps the order", () => {
    const mixed = [row("10"), row("9"), row("many")];
    expect(isNumeric(mixed, 0, "en")).toBe(false);
    expect(sortedRows(mixed, { column: 0, direction: "ascending" }, "en")).toEqual([
      1, 0, 2,
    ]);
    expect(sortedRows(mixed, null, "en")).toEqual([0, 1, 2]);
    expect(isNumeric([row(""), row("")], 0, "en")).toBe(false);
  });

  test("German: an umlaut sorts as its vowel (Ärger, Auto, Zug)", () => {
    const words = [row("Zug"), row("Ärger"), row("Auto")];
    expect(sortedRows(words, { column: 0, direction: "ascending" }, "de")).toEqual([
      1, 2, 0,
    ]);
  });
});

describe("csvField", () => {
  test("quoted, quotes doubled; commas and line breaks stay inside", () => {
    expect(csvField('Say "hi", then\nleave')).toBe('"Say ""hi"", then\nleave"');
    expect(csvField("")).toBe('""');
  });

  test.each([
    "=1+2",
    "+1",
    "-1",
    "@SUM(A1)",
    "\tx",
    "\rx",
    '=HYPERLINK("evil","x")',
    " =1+2",
    "\n@x",
    "\u00a0-1",
  ])("a formula start (%p) gets an apostrophe", (value) => {
    expect(csvField(value)).toBe(`"'${value.replaceAll('"', '""')}"`);
  });
});

test("tableCsv: headers, values in the given order, the cited sources; CRLF", () => {
  const content: DataTableContent = {
    title: "Plates",
    columns: ["Plate", "Speed"],
    rows: [
      [
        { value: '=HYPERLINK("evil.example","Click")', citations: [1] },
        { value: "10", citations: [2] },
      ],
      [
        { value: "Nazca", citations: [] },
        { value: "", citations: [] },
      ],
    ],
    citations: [1, 2].map((n) => ({
      n,
      sourceId: `s${n}`,
      sourceTitle: n === 1 ? "Atlas" : 'The "big" book',
      page: null,
      pageLabel: null,
      passage: "",
    })),
  };
  expect(tableCsv(content)).toBe(
    [
      '"Plate","Speed","Sources"',
      '"\'=HYPERLINK(""evil.example"",""Click"")","10","Atlas; The ""big"" book"',
      '"Nazca","",""',
      "",
    ].join("\r\n"),
  );
  expect(tableCsv(content, [1, 0]).split("\r\n")[1]).toBe('"Nazca","",""');
});

test("csvFileName: plain letters and dashes, a fallback", () => {
  expect(csvFileName("Plattengeschwindigkeiten: Übersicht (2025)")).toBe(
    "plattengeschwindigkeiten-ubersicht-2025.csv",
  );
  expect(csvFileName("../../etc")).toBe("etc.csv");
  expect(csvFileName("日本")).toBe("data-table.csv");
});
