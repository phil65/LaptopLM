"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, Download } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  dataTableContent,
  type DataTableCell,
  type DataTableContent,
} from "@/lib/studio-outputs/data-table-content";
import type { StudyCitation } from "@/lib/studio-outputs/study-content";
import { cn } from "@/lib/utils";

import { openSourceAt } from "../../sources/open-source";
import { pageDisplay } from "../../sources/passage";
import { AiGenerated } from "../audio-player";
import type { StudioOutputView } from "../data";
import {
  csvFileName,
  nextSort,
  sortedRows,
  tableCsv,
  type Sort,
  type TableLanguage,
} from "./data-table-view";

// A data table (task 5.8): the columns the user described, sortable by each (numbers as
// numbers), the header kept in view while the rows scroll, wide tables scrolled sideways
// in the narrow studio column. Each value's numbered chips open its source at the
// passage; the numbers are the list's below the table. The CSV is built in the browser
// in the order shown. The content is model output: checked against its schema, every
// text rendered as plain React text.

export default function DataTableViewer({ output }: { output: StudioOutputView }) {
  const parsed = dataTableContent.safeParse(output.content);
  if (!parsed.success) {
    return (
      <p className="text-sm text-muted-foreground">This table can&apos;t be shown.</p>
    );
  }
  const language: TableLanguage = output.options.language === "de" ? "de" : "en";
  return (
    <DataTable
      key={`${output.id}:${String(output.updatedAt)}`}
      content={parsed.data}
      title={output.title}
      language={language}
    />
  );
}

function citationLabel(citation: StudyCitation): string {
  const where = pageDisplay(citation.page, citation.pageLabel, citation);
  return where ? `${citation.sourceTitle}, ${where}` : citation.sourceTitle;
}

function open(citation: StudyCitation) {
  const { sourceId, passage, page, pageLabel, seconds } = citation;
  openSourceAt({ sourceId, passage, page, pageLabel, seconds });
}

function download(content: DataTableContent, order: readonly number[], title: string) {
  // A byte order mark, so that spreadsheets read the file as UTF-8 (umlauts).
  const blob = new Blob(["\uFEFF", tableCsv(content, order)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = csvFileName(title);
  link.click();
  // After the click has started the download: revoked at once, some browsers lose it.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function DataTable({
  content,
  title,
  language,
}: {
  content: DataTableContent;
  title: string;
  language: TableLanguage;
}) {
  const id = useId();
  const [sort, setSort] = useState<Sort>(null);
  const order = sortedRows(content.rows, sort, language);
  // The chips' numbers: the citations' order in the content, from 1.
  const numbers = new Map(
    content.citations.map((citation, index) => [citation.n, index]),
  );
  const rowCount = content.rows.length;

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <AiGenerated />
        <span className="text-xs text-muted-foreground">
          {rowCount} {rowCount === 1 ? "row" : "rows"}. Check the values against the
          sources.
        </span>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => download(content, order, title)}
        >
          <Download aria-hidden />
          Download CSV
        </Button>
      </div>

      {/* Scrolls both ways, so the sticky header stays in view; focusable, so a keyboard
          can scroll it too. */}
      <section
        aria-labelledby={`${id}-caption`}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be reachable by keyboard (WCAG 2.1.1)
        tabIndex={0}
        className="max-h-[min(70dvh,40rem)] min-w-0 overflow-auto rounded-xl border outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
          <caption id={`${id}-caption`} className="sr-only">
            {title}: sortable by each column
          </caption>
          <thead>
            <tr>
              {content.columns.map((name, column) => {
                const sorted = sort?.column === column ? sort.direction : null;
                const Icon =
                  sorted === "ascending"
                    ? ArrowUp
                    : sorted === "descending"
                      ? ArrowDown
                      : ArrowUpDown;
                return (
                  <th
                    // oxlint-disable-next-line react/no-array-index-key -- headers can repeat; a column is its position
                    key={column}
                    scope="col"
                    aria-sort={sorted ?? undefined}
                    className="sticky top-0 z-10 border-b bg-muted p-0 text-left font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => setSort((current) => nextSort(current, column))}
                      className="flex w-full max-w-64 min-w-24 items-center gap-1.5 px-3 py-2 text-left outline-none hover:bg-foreground/5 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
                    >
                      <span className="break-words">{name}</span>
                      <Icon
                        className={cn(
                          "size-3.5 shrink-0",
                          sorted === null && "text-muted-foreground opacity-60",
                        )}
                        aria-hidden
                      />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {order.map((index) => (
              <tr key={index} className="even:bg-muted/30">
                {content.rows[index]!.map((cell, column) => (
                  <td
                    // oxlint-disable-next-line react/no-array-index-key -- a cell is its column
                    key={column}
                    className="max-w-64 min-w-24 border-b px-3 py-2 align-top break-words"
                  >
                    <Cell cell={cell} content={content} numbers={numbers} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {content.citations.length > 0 && (
        <div className="grid gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">Sources</p>
          <ol className="grid gap-1 text-xs">
            {content.citations.map((citation, index) => (
              <li key={citation.n} className="flex min-w-0 items-start gap-2">
                <span
                  aria-hidden
                  className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-muted px-1 font-medium tabular-nums"
                >
                  {index + 1}
                </span>
                <button
                  type="button"
                  className="min-w-0 truncate pt-0.5 text-left underline-offset-2 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                  title={citationLabel(citation)}
                  onClick={() => open(citation)}
                >
                  <span className="sr-only">Source {index + 1}: </span>
                  {citationLabel(citation)}
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function Cell({
  cell,
  content,
  numbers,
}: {
  cell: DataTableCell;
  content: DataTableContent;
  numbers: ReadonlyMap<number, number>;
}) {
  if (cell.value === "") {
    return (
      <span className="text-muted-foreground" title="Not in the sources">
        <span aria-hidden>–</span>
        <span className="sr-only">Not in the sources</span>
      </span>
    );
  }
  const cited = cell.citations.flatMap((n) => {
    const index = numbers.get(n);
    return index === undefined ? [] : [{ citation: content.citations[index]!, index }];
  });
  return (
    <>
      {cell.value}
      {cited.map(({ citation, index }) => {
        const label = citationLabel(citation);
        return (
          <button
            key={citation.n}
            type="button"
            title={label}
            // The visible number in the name too (WCAG 2.5.3, review 5.8 #8).
            aria-label={`Source ${index + 1}: open ${label} at the passage`}
            className="ml-1 inline-flex h-4.5 min-w-4.5 -translate-y-px items-center justify-center rounded-full bg-muted px-1 align-middle text-[10px] leading-none font-medium tabular-nums transition-colors outline-none hover:bg-primary hover:text-primary-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
            onClick={() => open(citation)}
          >
            {index + 1}
          </button>
        );
      })}
    </>
  );
}
