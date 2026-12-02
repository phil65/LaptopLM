import type {
  DataTableCell,
  DataTableContent,
} from "@/lib/studio-outputs/data-table-content";

// What the data table viewer (./data-table.tsx) needs besides React: the rows sorted by
// a column (numbers as numbers, text in the language's order, empty cells last) and the
// table as CSV, built in the browser, with formulas neutralized.

export type TableLanguage = "en" | "de";
export type SortDirection = "ascending" | "descending";
export type Sort = { column: number; direction: SortDirection } | null;

/** A header's click: ascending, then descending, then the table's own order again. */
export function nextSort(sort: Sort, column: number): Sort {
  if (sort?.column !== column) return { column, direction: "ascending" };
  return sort.direction === "ascending" ? { column, direction: "descending" } : null;
}

// A number, maybe signed, maybe after a currency sign, maybe in e-notation, maybe with a
// unit, a scale word or a percent sign after it: "12", "-3.5", "€1,200", "10 cm/yr",
// "12 %", "2.5 million", "5e6". The unit has no digits: not a date ("15. März 2025"), a
// quarter ("2024 Q3"), a range ("1998–2004") or a number inside words (review 5.8 #3).
const NUMBER =
  /^([-+−]?)\s*[$€£¥]?\s*(\d[\d.,'\u00a0\u202f]*)(e[-+]?\d+)?\s*(%|‰|[\p{L}°$€£¥²³][\p{L}°$€£¥²³/.\s]*)?$/iu;

// What a scale word after a number multiplies it by (review 5.8 #4); "billion" is a
// thousand times more in German.
const SCALES: Record<TableLanguage, Record<string, number>> = {
  en: {
    thousand: 1e3,
    k: 1e3,
    million: 1e6,
    mn: 1e6,
    billion: 1e9,
    bn: 1e9,
    trillion: 1e12,
  },
  de: {
    tausend: 1e3,
    mio: 1e6,
    million: 1e6,
    millionen: 1e6,
    mrd: 1e9,
    milliarde: 1e9,
    milliarden: 1e9,
    billion: 1e12,
    billionen: 1e12,
  },
};

function scale(unit: string | undefined, language: TableLanguage): number {
  const word = unit?.trim().split(/\s/)[0]?.replace(/\.$/, "").toLowerCase();
  return (word && SCALES[language][word]) || 1;
}

// Groups of three after a first of one to three digits: "1,200,000", not "12.03.2024".
function grouped(integer: string, separator: string): boolean {
  const parts = integer.split(separator);
  return parts[0]!.length <= 3 && parts.slice(1).every((part) => part.length === 3);
}

/**
 * The cell's value as a number, or null. "1,200.5" and "1.200,5" both read right; a
 * lone separator before three digits ("1,200", "1.200") is the language's thousands
 * separator, one used twice ("1,000,000") always is.
 */
export function parseNumber(value: string, language: TableLanguage): number | null {
  const match = NUMBER.exec(value.trim());
  if (!match) return null;
  const sign = match[1] === "" || match[1] === "+" ? 1 : -1;
  const digits = match[2]!.replaceAll(/['\u00a0\u202f]/g, "").replace(/[.,]+$/, "");
  const comma = digits.lastIndexOf(",");
  const dot = digits.lastIndexOf(".");
  let integer = digits;
  let fraction = "";
  if (comma !== -1 && dot !== -1) {
    // Both: the last one is the decimal separator, the other groups thousands.
    const decimal = comma > dot ? "," : ".";
    const at = Math.max(comma, dot);
    integer = digits.slice(0, at);
    fraction = digits.slice(at + 1);
    if (!grouped(integer, decimal === "," ? "." : ",")) return null;
  } else if (comma !== -1 || dot !== -1) {
    const separator = comma === -1 ? "." : ",";
    const parts = digits.split(separator);
    const thousands = language === "de" ? "." : ",";
    const grouping =
      parts.length > 2 || (parts[1]!.length === 3 && separator === thousands);
    if (grouping && !grouped(digits, separator)) return null;
    if (!grouping) [integer, fraction] = [parts[0]!, parts[1]!];
  }
  integer = integer.replaceAll(/[.,]/g, "");
  if (!/^\d+$/.test(integer) || !/^\d*$/.test(fraction)) return null;
  const number = Number(`${integer}.${fraction || "0"}${match[3] ?? ""}`);
  if (!Number.isFinite(number)) return null;
  return sign * number * scale(match[4], language);
}

/** Whether every filled cell of the column is a number (and one is filled). */
export function isNumeric(
  rows: readonly (readonly DataTableCell[])[],
  column: number,
  language: TableLanguage,
): boolean {
  const values = rows.map((row) => row[column]?.value ?? "").filter((v) => v !== "");
  return values.length > 0 && values.every((v) => parseNumber(v, language) !== null);
}

/**
 * The rows' indices in the sort's order; the table's own without one. Empty cells go
 * last either way; equal values keep their order.
 */
export function sortedRows(
  rows: readonly (readonly DataTableCell[])[],
  sort: Sort,
  language: TableLanguage,
): number[] {
  const order = rows.map((_, index) => index);
  if (sort === null) return order;
  const { column, direction } = sort;
  const value = (index: number) => rows[index]![column]?.value ?? "";
  const factor = direction === "ascending" ? 1 : -1;
  let compare: (a: string, b: string) => number;
  if (isNumeric(rows, column, language)) {
    compare = (a, b) => parseNumber(a, language)! - parseNumber(b, language)!;
  } else {
    const collator = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
    compare = collator.compare;
  }
  return order.toSorted((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left === "" || right === "") {
      return (left === "" ? 1 : 0) - (right === "" ? 1 : 0) || a - b;
    }
    return factor * compare(left, right) || a - b;
  });
}

// What a spreadsheet would run as a formula when a field starts with it (OWASP's CSV
// injection list), also after spaces or line breaks, which an import may trim (a source's
// title isn't trimmed): such a field gets a leading apostrophe, which shows it as text.
const FORMULA_START = /^\s*[=+\-@]|^[\t\r]/;

/** One CSV field: neutralized, quoted, its quotes doubled (RFC 4180). */
export function csvField(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * The table as CSV: the headers, then each row's values and the titles of the sources
 * it cites (a last column); CRLF line ends. The rows in the given order (as sorted).
 */
export function tableCsv(
  content: DataTableContent,
  order: readonly number[] = content.rows.map((_, index) => index),
): string {
  const titles = new Map(content.citations.map((c) => [c.n, c.sourceTitle]));
  const lines = [[...content.columns, "Sources"]];
  for (const index of order) {
    const row = content.rows[index]!;
    const cited = [...new Set(row.flatMap((cell) => cell.citations))].flatMap(
      (n) => titles.get(n) ?? [],
    );
    lines.push([...row.map((cell) => cell.value), [...new Set(cited)].join("; ")]);
  }
  return lines.map((line) => line.map(csvField).join(",")).join("\r\n") + "\r\n";
}

/** A file name from the table's title: letters, digits and dashes, `.csv`. */
export function csvFileName(title: string): string {
  const base = title
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `${base || "data-table"}.csv`;
}
