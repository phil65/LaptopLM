import { spyOn } from "bun:test";

import type { PgTable } from "drizzle-orm/pg-core";

import { getDb } from "@/lib/db";

// What another session does in the gap between two statements of the code under test:
// `between` runs right before (or right after) the next select from `table` that goes out
// through getDb(), not a transaction's (subqueries built from it are left alone).
export function aroundNextSelect(
  table: PgTable,
  when: "before" | "after",
  between: () => Promise<unknown>,
): void {
  const db = getDb();
  const select = db.select.bind(db);
  const spy = spyOn(db, "select").mockImplementation(((
    ...args: Parameters<typeof select>
  ) => {
    const builder = select(...args);
    const from = builder.from.bind(builder);
    builder.from = ((...source: Parameters<typeof from>) => {
      const query = from(...source);
      if (source[0] !== table) return query;
      spy.mockRestore();
      const execute = query.execute.bind(query);
      query.execute = async (...rest: Parameters<typeof execute>) => {
        if (when === "before") await between();
        const result = await execute(...rest);
        if (when === "after") await between();
        return result;
      };
      return query;
    }) as typeof from;
    return builder;
  }) as typeof select);
}
