"use client";

import { ArrowRight, ExternalLink, LoaderCircle, Search } from "lucide-react";
import { useEffect, useId, useRef, useState, useTransition, type FormEvent } from "react";
import { toast } from "sonner";

import { addUrlSourcesAction, discoverSourcesAction } from "@/app/actions/sources";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { callAction } from "@/lib/call-action";
import {
  MAX_DISCOVER_QUERY,
  type DiscoveredSource,
} from "@/lib/sources/discover-contract";

import { useWorkspace } from "./workspace";

// The add-sources dialog's web search (NotebookLM's "Search the web for new sources",
// Fast Research): a query, a checklist of what the search proposes, and "Add selected",
// which adds them as websites (the URL add path: its checks, limits and ingestion). The
// results' titles and reasons come from the web and a model: plain text only.

const SEARCH_FAILED = "Couldn't search the web, try again";
const ADD_FAILED = "Couldn't add, try again";

type State =
  | { status: "idle" }
  | { status: "searching"; query: string }
  | { status: "failed"; error: string }
  | { status: "done"; query: string; results: DiscoveredSource[] };

export function DiscoverSources({ onAdded }: { onAdded: () => void }) {
  const { notebookId, mutate } = useWorkspace();
  const [query, setQuery] = useState("");
  const [state, setState] = useState<State>({ status: "idle" });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // Per result (its URL): why the add refused it.
  const [addErrors, setAddErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [addError, setAddError] = useState<string | null>(null);
  const [isAdding, startAdding] = useTransition();
  // Only the latest search's answer counts: one sent before it may come back after.
  const latest = useRef(0);
  const mounted = useRef(false);
  const queryField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const id = useId();
  const searching = state.status === "searching";

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = query.trim();
    // Not while adding: the add's answer would clear a list it didn't add from.
    if (text.length < 2 || searching || isAdding) return;
    const request = ++latest.current;
    setState({ status: "searching", query: text });
    setSelected(new Set());
    setAddErrors(new Map());
    setAddError(null);
    const result = await callAction(
      () => discoverSourcesAction({ notebookId, query: text }),
      SEARCH_FAILED,
    );
    if (!mounted.current || request !== latest.current) return;
    setState(
      result.ok
        ? { status: "done", query: text, results: result.results }
        : { status: "failed", error: result.error },
    );
  }

  function toggle(url: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(url);
      else next.delete(url);
      return next;
    });
  }

  // The query too (issue #5): a Clear that left it read as if the search still stood.
  function reset() {
    latest.current++;
    setState({ status: "idle" });
    setSelected(new Set());
    setAddErrors(new Map());
    setAddError(null);
    setQuery("");
  }

  // The button goes with the results: the focus goes to the field for the next search.
  function clear() {
    reset();
    queryField.current?.focus();
  }

  function addSelected() {
    if (state.status !== "done") return;
    // In the list's order.
    const urls = state.results.map((item) => item.url).filter((url) => selected.has(url));
    if (urls.length === 0) return;
    setAddErrors(new Map());
    setAddError(null);
    startAdding(async () => {
      const result = await callAction(
        () => addUrlSourcesAction({ notebookId, urls }),
        ADD_FAILED,
      );
      if (!result.ok) {
        const lines = "lines" in result ? (result.lines ?? []) : [];
        setAddErrors(
          new Map(
            lines.flatMap(({ index, message }) => {
              const url = urls[index];
              return url ? [[url, message] as const] : [];
            }),
          ),
        );
        setAddError(lines.length > 0 ? null : result.error);
        return;
      }
      await mutate();
      toast.success(
        result.added === 1 ? "Added 1 website" : `Added ${result.added} websites`,
      );
      if (!mounted.current) return;
      reset();
      onAdded();
    });
  }

  return (
    <section aria-label="Search the web" className="grid min-w-0 gap-3">
      <form onSubmit={search} className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            ref={queryField}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            readOnly={isAdding}
            maxLength={MAX_DISCOVER_QUERY}
            placeholder="Search the web for new sources"
            aria-label="Search the web for new sources"
            className="pl-8"
          />
        </div>
        <Button
          type="submit"
          size="icon"
          disabled={searching || isAdding || query.trim().length < 2}
          aria-label="Search"
        >
          {searching ? <LoaderCircle className="animate-spin" /> : <ArrowRight />}
        </Button>
      </form>

      <div aria-live="polite" className="min-w-0">
        {state.status === "searching" && (
          <div className="grid gap-2">
            <p className="text-xs text-muted-foreground">Searching the web…</p>
            {[0, 1, 2].map((row) => (
              <div key={row} className="grid gap-1.5 rounded-lg border px-3 py-2.5">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            ))}
          </div>
        )}
        {state.status === "failed" && (
          <p role="alert" className="text-xs text-destructive">
            {state.error}
          </p>
        )}
        {state.status === "done" && state.results.length === 0 && (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <p>No new sources found. Try other words.</p>
            <Button type="button" variant="ghost" size="sm" onClick={clear}>
              Clear
            </Button>
          </div>
        )}
        {state.status === "done" && state.results.length > 0 && (
          <div className="grid gap-2">
            <p id={`${id}-count`} className="text-xs text-muted-foreground">
              {state.results.length === 1
                ? "1 source found. Pick what to add."
                : `${state.results.length} sources found. Pick what to add.`}
            </p>
            <ul
              aria-label="Web results"
              aria-describedby={`${id}-count`}
              className="grid max-h-60 gap-1.5 overflow-y-auto overscroll-contain sm:max-h-72"
            >
              {state.results.map((item, index) => (
                <ResultItem
                  key={item.url}
                  id={`${id}-${index}`}
                  item={item}
                  checked={selected.has(item.url)}
                  error={addErrors.get(item.url)}
                  disabled={isAdding}
                  onCheckedChange={(checked) => toggle(item.url, checked)}
                />
              ))}
            </ul>
            {addError && (
              <p role="alert" className="text-xs text-destructive">
                {addError}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={clear} disabled={isAdding}>
                Clear
              </Button>
              <Button
                type="button"
                onClick={addSelected}
                disabled={isAdding || selected.size === 0}
              >
                {isAdding
                  ? "Adding…"
                  : selected.size === 0
                    ? "Add selected"
                    : `Add selected (${selected.size})`}
              </Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function ResultItem({
  id,
  item,
  checked,
  error,
  disabled,
  onCheckedChange,
}: {
  id: string;
  item: DiscoveredSource;
  checked: boolean;
  error: string | undefined;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <li className="grid gap-1 rounded-lg border px-3 py-2 has-data-checked:border-primary/60 has-data-checked:bg-primary/5">
      <div className="flex min-w-0 items-start gap-3">
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={(value) => onCheckedChange(value === true)}
          disabled={disabled}
          aria-describedby={item.reason ? `${id}-reason` : undefined}
          className="mt-0.5"
        />
        <label htmlFor={id} className="grid min-w-0 flex-1 cursor-pointer gap-0.5">
          <span className="line-clamp-2 text-sm font-medium break-words">
            {item.title}
          </span>
          <span className="truncate text-xs text-muted-foreground">{item.domain}</span>
        </label>
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          referrerPolicy="no-referrer"
          className="-m-1 shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          aria-label={`Open ${item.title} in a new tab`}
        >
          <ExternalLink className="size-4" aria-hidden />
        </a>
      </div>
      {item.reason && (
        <p id={`${id}-reason`} className="pl-7 text-xs text-muted-foreground">
          {item.reason}
        </p>
      )}
      {error && (
        <p role="alert" className="pl-7 text-xs text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}
