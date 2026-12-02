import { z } from "zod";

import {
  citationsComplete,
  MAX_CITED,
  MAX_STUDY_TITLE,
  studyCitation,
} from "./study-content";

// What a data table's job stores as the output's content (task 5.8), and what its viewer
// reads: the job checks it with this schema before storing it, the viewer again before
// showing it (the content is model output, kept as JSONB). Not server-only: the viewer
// and the mock model import it.

export const MAX_TABLE_TITLE = MAX_STUDY_TITLE;
export const MAX_COLUMNS = 8;
export const MAX_HEADER = 60;
export const MAX_ROWS = 50;
export const MAX_CELL = 200;

// The structured output's name: guidance for providers, and the mock model answers a
// data table by it (src/lib/ai/mock.ts).
export const DATA_TABLE_OUTPUT_NAME = "data_table";

// A value and the passages it rests on; empty when the sources don't say, and then
// without passages.
export const dataTableCell = z
  .object({
    value: z.string().trim().max(MAX_CELL),
    citations: z.array(z.number().int().positive()).max(MAX_CITED),
  })
  .refine((cell) => cell.value !== "" || cell.citations.length === 0, {
    message: "An empty cell cites nothing",
  });
export type DataTableCell = z.infer<typeof dataTableCell>;

export const dataTableContent = z
  .object({
    title: z.string().trim().min(1).max(MAX_TABLE_TITLE),
    columns: z.array(z.string().trim().min(1).max(MAX_HEADER)).min(1).max(MAX_COLUMNS),
    // One cell per column each, in the columns' order.
    rows: z.array(z.array(dataTableCell)).min(1).max(MAX_ROWS),
    citations: z.array(studyCitation),
  })
  .refine(
    (content) => content.rows.every((row) => row.length === content.columns.length),
    { message: "Every row has a cell per column" },
  )
  .refine(
    (content) =>
      citationsComplete({ citations: content.citations, items: content.rows.flat() }),
    { message: "Every cited number is in the citations" },
  );
export type DataTableContent = z.infer<typeof dataTableContent>;
