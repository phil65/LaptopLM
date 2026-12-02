"use client";

import { CircleAlert, LoaderCircle, WandSparkles, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { EmptyState } from "@/components/empty-state";
import { showUsage } from "@/components/user-menu";
import type {
  CreateStudioOutputInput,
  StudioOutputOptions,
  StudioOutputType,
} from "@/lib/studio-outputs/options";

import { MakeCopyButton, READ_ONLY_HINT } from "../make-copy-button";
import { PANEL_CLASS, PanelHeader } from "../panel";
import { retryLoad, searchedCounts } from "../sources/data";
import { useWorkspace } from "../sources/workspace";
import {
  focusToggle,
  PanelRail,
  RailButton,
  railSide,
  useWorkspaceLayout,
} from "../workspace-layout";
import { AudioOptionsDialog } from "./audio-options";
import { useAudioPlayer } from "./audio-player";
import { CustomizeDialog, type SubmitResult } from "./customize-dialog";
import {
  createOutput,
  deleteOutput,
  fetchOutputs,
  isActive,
  outputsInterval,
  outputsKey,
  renameOutput,
  retryOutput,
  StudioRequestError,
  withEntry,
  withUpdate,
  type StudioOutputListEntry,
} from "./data";
import { startsWithDefaults } from "./option-fields";
import { OutputList } from "./output-list";
import { LOOKS, TILE_ORDER, TypeIcon, type TileKind } from "./output-types";
import { OutputView } from "./output-view";
import { ReportDialog } from "./report-dialog";
import {
  REPORT_LABELS,
  runReport,
  type ReportInput,
  type ReportType,
} from "./report-stream";
import { ReportView, type ReportState } from "./report-view";
import { StudioTiles } from "./tiles";

// The right column (task 3.5): the tiles that make outputs from the ticked sources, the
// outputs below them (polled while one is being made), and in place of both an opened
// output's viewer or a report being written. Reports stream into a note (the sources
// panel's list shows it); every other output is a job (src/lib/studio-outputs).

type View = { kind: "grid" } | { kind: "output"; id: string } | { kind: "report" };

// The time for the rows' ages, a minute at a time; none while server rendering (the
// server's clock would make the hydrated text differ).
const MINUTE = 60_000;
function subscribeMinutes(onChange: () => void): () => void {
  const timer = setInterval(onChange, MINUTE);
  return () => clearInterval(timer);
}
function useMinute(): Date | null {
  const minute = useSyncExternalStore(
    subscribeMinutes,
    () => Math.floor(Date.now() / MINUTE),
    () => null,
  );
  return minute === null ? null : new Date(minute * MINUTE);
}

function entryOf(output: StudioOutputListEntry & { content?: unknown }) {
  const { content: _, ...entry } = output;
  return entry as StudioOutputListEntry;
}

function without<T>(set: ReadonlySet<T>, item: T): Set<T> {
  const next = new Set(set);
  next.delete(item);
  return next;
}

export function StudioPanel({ initial }: { initial: StudioOutputListEntry[] }) {
  const { notebookId, readOnly, data: panel, mutate: reloadPanel } = useWorkspace();
  // What an output is made from: the ticked and ready sources, and notes ticked on
  // purpose (the server reads the same). An example's outputs are shown, not made (the
  // server refuses it).
  const searched = searchedCounts(panel);
  const enabled = !readOnly && searched.sources + searched.notes > 0;

  // A number, not SWR's function form (as the sources panel's, ../sources/workspace.tsx):
  // a changed number restarts SWR's timer after polling had stopped.
  const [interval, setPollInterval] = useState(() => outputsInterval(initial));
  const {
    data: outputs = initial,
    error: loadError,
    mutate,
  } = useSWR(outputsKey(notebookId), fetchOutputs, {
    fallbackData: initial,
    refreshInterval: interval,
    shouldRetryOnError: retryLoad,
  });
  const nextInterval = outputsInterval(outputs);
  if (nextInterval !== interval) setPollInterval(nextInterval);

  const [view, setView] = useState<View>({ kind: "grid" });
  const [customizing, setCustomizing] = useState<StudioOutputType | null>(null);
  const [reportDialog, setReportDialog] = useState<ReportType | null>(null);
  // The cap on outputs in progress: said in the panel until the next start or dismissed.
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState<ReadonlySet<TileKind>>(new Set());
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const [report, setReport] = useState<ReportState | null>(null);
  // The report being written; aborted by Stop, and when the notebook is left (the route
  // then fails its note: a half report isn't kept).
  const reportRun = useRef<AbortController | null>(null);
  useEffect(() => () => reportRun.current?.abort(), []);
  const now = useMinute();
  const player = useAudioPlayer();
  const { rails, reveal } = useWorkspaceLayout();

  // SWR's cache has no data until its first load (fallbackData isn't written into it):
  // the updaters below start from what's shown then, not from nothing (review 3.5).

  // An opened output that's gone (deleted here or elsewhere): back to the grid.
  const opened = view.kind === "output" ? outputs.find((o) => o.id === view.id) : null;
  if (view.kind === "output" && !opened) setView({ kind: "grid" });

  const busy = new Set<TileKind>(
    outputs.filter((entry) => isActive(entry.status)).map((entry) => entry.type),
  );
  if (report?.status === "writing") busy.add("reports");

  // A refusal without a field to show it at: the cap in the grid's notice (a toast while
  // a viewer is open, where the notice isn't shown: review 3.5), the rest as a toast.
  function refused(error: unknown, fallback: string) {
    if (error instanceof StudioRequestError) {
      if (error.code === "limit" && view.kind === "grid") setNotice(error.message);
      else if (error.code === "limit") {
        toast.error(error.message, {
          action: { label: "See usage", onClick: showUsage },
        });
      } else toast.error(error.message);
      if (error.status === 404) void mutate();
      return;
    }
    toast.error(fallback);
  }

  async function create(
    type: StudioOutputType,
    options: Partial<StudioOutputOptions> = {},
    fromDialog = false,
  ): Promise<SubmitResult> {
    setNotice(null);
    setStarting((set) => new Set(set).add(type));
    try {
      const input = { type, options } as CreateStudioOutputInput;
      const created = await createOutput(notebookId, input);
      await mutate((list) => withEntry(list ?? outputs, entryOf(created)));
      return { ok: true };
    } catch (error) {
      // At the option it's about, in the dialog; a tile has no dialog to show it in.
      const fields = error instanceof StudioRequestError ? error.fields : {};
      if (fromDialog && Object.keys(fields).length > 0) {
        return { ok: false, fields, message: (error as StudioRequestError).message };
      }
      refused(error, "Couldn't start it, try again");
      return { ok: true };
    } finally {
      setStarting((set) => without(set, type));
    }
  }

  function startTile(type: StudioOutputType) {
    // A data table needs its columns described first.
    if (!startsWithDefaults(type)) setCustomizing(type);
    else void create(type);
  }

  async function retry(entry: StudioOutputListEntry) {
    setNotice(null);
    setRetrying((set) => new Set(set).add(entry.id));
    try {
      const retried = await retryOutput(entry.id);
      await mutate((list) => withUpdate(list ?? outputs, retried));
    } catch (error) {
      refused(error, "Couldn't retry, try again");
    } finally {
      setRetrying((set) => without(set, entry.id));
    }
  }

  async function rename(entry: StudioOutputListEntry, title: string): Promise<boolean> {
    try {
      const renamed = await renameOutput(entry.id, title);
      await mutate((list) => withUpdate(list ?? outputs, renamed));
      return true;
    } catch (error) {
      refused(error, "Couldn't rename, try again");
      return error instanceof StudioRequestError && error.status === 404;
    }
  }

  async function remove(entry: StudioOutputListEntry): Promise<boolean> {
    try {
      await deleteOutput(entry.id);
    } catch (error) {
      // Gone already: what the user wanted.
      if (!(error instanceof StudioRequestError && error.status === 404)) {
        refused(error, "Couldn't delete, try again");
        return false;
      }
    }
    // Its file is gone: a player playing it stops.
    player?.close(entry.id);
    await mutate((list) => (list ?? outputs).filter((item) => item.id !== entry.id));
    toast.success(`Deleted “${entry.title}”`);
    return true;
  }

  function startReport(input: ReportInput) {
    if (reportRun.current) return;
    setReportDialog(null);
    const controller = new AbortController();
    reportRun.current = controller;
    setReport({ input, text: "", status: "writing", message: null });
    setView({ kind: "report" });
    void runReport(notebookId, input, {
      signal: controller.signal,
      // The note exists, being written: the sources panel lists it (and polls it).
      onNote: () => void reloadPanel(),
      onText: (text) => setReport((current) => current && { ...current, text }),
    }).then((result) => {
      if (reportRun.current === controller) reportRun.current = null;
      void reloadPanel();
      const label = REPORT_LABELS[input.type];
      if (result.ok) {
        setReport(
          (current) =>
            current && {
              ...current,
              text: result.text,
              status: "done",
              checked: result.checked,
              citations: result.citations,
            },
        );
        toast.success(`${label} saved to your notes`);
        return;
      }
      const message = result.aborted
        ? "Stopped. The report wasn't kept."
        : result.message;
      setReport((current) => current && { ...current, status: "failed", message });
      if (!result.aborted) toast.error(message);
    });
  }

  const content =
    view.kind === "output" && opened ? (
      <OutputView
        entry={opened}
        onBack={() => setView({ kind: "grid" })}
        onRetry={(entry) => void retry(entry)}
        retrying={retrying.has(opened.id)}
        readOnly={readOnly}
        // Deleted elsewhere: the list drops it, and the panel goes back to the grid.
        onGone={() => void mutate()}
      />
    ) : view.kind === "report" && report ? (
      <ReportView
        report={report}
        onBack={() => setView({ kind: "grid" })}
        onStop={() => reportRun.current?.abort()}
        onAgain={() => startReport(report.input)}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <StudioTiles
          enabled={enabled}
          busy={busy}
          starting={starting}
          onStart={startTile}
          onCustomize={setCustomizing}
          onReport={(type) => startReport({ type })}
          onCustomizeReport={setReportDialog}
        />
        {readOnly ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
            <span>{READ_ONLY_HINT}</span>
            <MakeCopyButton notebookId={notebookId} variant="outline" />
          </div>
        ) : (
          !enabled && (
            <p className="text-xs text-muted-foreground">
              {panel.sources.length === 0 && panel.notes.length === 0
                ? "Add a source to create studio outputs from it."
                : "Tick at least one ready source to create studio outputs."}
            </p>
          )
        )}
        {notice && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          >
            <CircleAlert
              className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
              aria-hidden
            />
            <span className="flex-1">
              {notice}{" "}
              <button
                type="button"
                onClick={showUsage}
                className="font-medium underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                See your usage
              </button>
            </span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss"
              className="rounded-full p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        )}
        {loadError instanceof StudioRequestError &&
          loadError.status !== 401 &&
          loadError.status !== 404 && (
            <p role="alert" className="flex items-center gap-2 text-xs">
              <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
              <span className="flex-1">Couldn't load the studio's outputs.</span>
              <button
                type="button"
                onClick={() => void mutate()}
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                Try again
              </button>
            </p>
          )}
        <div className="grid gap-1 border-t pt-3">
          {report?.status === "writing" && (
            <button
              type="button"
              onClick={() => setView({ kind: "report" })}
              className="flex min-h-12 items-center gap-3 rounded-xl px-2 text-left text-sm outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <LoaderCircle
                className="size-4 shrink-0 animate-spin text-muted-foreground"
                aria-hidden
              />
              <span className="grid min-w-0">
                <span className="truncate">{REPORT_LABELS[report.input.type]}</span>
                <span className="text-xs text-muted-foreground">
                  Writing into a note…
                </span>
              </span>
            </button>
          )}
          {outputs.length > 0 ? (
            <OutputList
              entries={outputs}
              now={now}
              onOpen={(id) => setView({ kind: "output", id })}
              onRetry={(entry) => void retry(entry)}
              onRename={rename}
              onDelete={remove}
              retrying={retrying}
              readOnly={readOnly}
            />
          ) : (
            report?.status !== "writing" && (
              <EmptyState
                icon={WandSparkles}
                title={
                  readOnly
                    ? "This example has no studio outputs yet"
                    : "Studio outputs are saved here"
                }
              >
                {!readOnly &&
                  "Pick one above to make it from your ticked sources: an audio overview, a mind map, a quiz and more."}
              </EmptyState>
            )
          )}
        </div>
      </div>
    );

  return (
    <section aria-label="Studio" className={PANEL_CLASS}>
      {rails.studio && (
        // The tiles as icons (NotebookLM's collapsed studio): a click starts the output
        // and opens the column, where it shows in the list. Reports open the column only:
        // their formats are a menu there.
        // An example's rail: only the way back (nothing is made in it).
        <PanelRail panel="studio">
          {(readOnly ? [] : TILE_ORDER).map((kind) => (
            <RailButton
              key={kind}
              label={LOOKS[kind].label}
              side={railSide("studio")}
              disabled={!enabled || starting.has(kind)}
              onClick={() => {
                reveal("studio");
                // The grid, where the new output shows (or the reports' menu is); the
                // focus to the column's header, not lost with the rail (review 6.4 #6).
                setView({ kind: "grid" });
                focusToggle("studio");
                if (kind !== "reports") startTile(kind);
              }}
            >
              {busy.has(kind) || starting.has(kind) ? (
                <LoaderCircle className="animate-spin" aria-hidden />
              ) : (
                <TypeIcon kind={kind} className="size-7" />
              )}
            </RailButton>
          ))}
        </PanelRail>
      )}
      {/* Collapsed, the panel stays as it was, hidden: an open viewer too. */}
      <div hidden={rails.studio} className="contents">
        <PanelHeader title="Studio" collapse="studio" />
        {content}
      </div>
      {/* The audio overview's own dialog (task 4.4), the generic one for the rest. */}
      <AudioOptionsDialog
        open={customizing === "audio"}
        onOpenChange={(open) => {
          if (!open && !starting.has("audio")) setCustomizing(null);
        }}
        pending={starting.has("audio")}
        onSubmit={(options) => {
          void create("audio", options).then(() =>
            setCustomizing((current) => (current === "audio" ? null : current)),
          );
        }}
      />
      <CustomizeDialog
        type={customizing === "audio" ? null : customizing}
        onOpenChange={(open) => {
          if (!open) setCustomizing(null);
        }}
        onSubmit={async (type, options) => {
          const result = await create(type, options, true);
          // Only this type's dialog: one opened since stays (review 3.5).
          if (result.ok) setCustomizing((current) => (current === type ? null : current));
          return result;
        }}
      />
      <ReportDialog
        open={reportDialog !== null}
        initialType={reportDialog ?? "briefing"}
        onOpenChange={(open) => {
          if (!open) setReportDialog(null);
        }}
        onStart={startReport}
      />
    </section>
  );
}
