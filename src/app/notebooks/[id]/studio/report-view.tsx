"use client";

import { CircleAlert, CircleCheck, LoaderCircle, RotateCw, Square } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/markdown";

import { ViewerFrame } from "./output-view";
import { REPORT_LABELS, type ReportInput } from "./report-stream";

// A report as it's being written: the text as it streams (the model's, through the safe
// Markdown renderer), then saved to the notes, or why it wasn't. The note itself is in
// the sources panel's list, "Writing…" until it's done.

export type ReportState = {
  input: ReportInput;
  text: string;
  status: "writing" | "done" | "failed";
  message: string | null;
};

export function ReportView({
  report,
  onBack,
  onStop,
  onAgain,
}: {
  report: ReportState;
  onBack: () => void;
  onStop: () => void;
  onAgain: () => void;
}) {
  const label = REPORT_LABELS[report.input.type];
  return (
    <ViewerFrame
      label="Report"
      title={label}
      onBack={onBack}
      actions={
        report.status === "writing" && (
          <Button variant="ghost" size="sm" onClick={onStop} className="rounded-full">
            <Square aria-hidden />
            Stop
          </Button>
        )
      }
    >
      <output className="flex items-center gap-2 text-xs text-muted-foreground">
        {report.status === "writing" ? (
          <>
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
            Writing into a new note…
          </>
        ) : report.status === "done" ? (
          <>
            <CircleCheck className="size-3.5 text-emerald-600" aria-hidden />
            Saved to your notes
          </>
        ) : null}
      </output>
      {report.status === "failed" && (
        <div className="grid gap-3 rounded-xl border border-destructive/30 p-3 text-sm">
          <p className="flex items-start gap-2" role="alert">
            <CircleAlert
              className="mt-0.5 size-4 shrink-0 text-destructive"
              aria-hidden
            />
            {report.message}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="justify-self-start"
            onClick={onAgain}
          >
            <RotateCw aria-hidden />
            Try again
          </Button>
        </div>
      )}
      {/* A failed report's text isn't kept (its note is failed too): not shown. */}
      {report.status !== "failed" && report.text !== "" && (
        <Markdown>{report.text}</Markdown>
      )}
    </ViewerFrame>
  );
}
