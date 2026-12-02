"use client";

import { Search } from "lucide-react";
import { useDeferredValue, useState, type ReactNode } from "react";

import { Input } from "@/components/ui/input";

import { NotebookCard, type NotebookCardData } from "./notebook-card";
import { matchesTitle } from "./notebook-search";

// "Your notebooks" on the home page: the heading, a search over the titles (in the
// browser: the list is all there), the grid.

export function OwnNotebooks({
  notebooks,
  empty,
}: {
  notebooks: NotebookCardData[];
  // Shown when there are none at all.
  empty: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  // Only while the box is shown: a delete down to one notebook hides it, and a query
  // left behind would hide that one with nothing to clear it (review #1).
  const searchable = notebooks.length > 1;
  const shown = searchable
    ? notebooks.filter((notebook) => matchesTitle(notebook.title, deferred))
    : notebooks;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <OwnHeading />
        {searchable && (
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search notebooks"
              aria-label="Search your notebooks"
              className="h-9 rounded-full pl-8"
            />
          </div>
        )}
      </div>
      {notebooks.length === 0 ? (
        empty
      ) : shown.length === 0 ? (
        <p className="rounded-3xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
          No notebook&apos;s title matches “{deferred.trim()}”.
        </p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
          {shown.map((notebook) => (
            <li key={notebook.id}>
              <NotebookCard notebook={notebook} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function OwnHeading() {
  return (
    <h2 id="own-heading" className="text-lg font-semibold">
      Your notebooks
    </h2>
  );
}
