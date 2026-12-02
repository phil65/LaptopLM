"use client";

import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import {
  REPORT_DESCRIPTIONS,
  REPORT_LABELS,
  REPORT_ORDER,
  type ReportInput,
  type ReportType,
} from "./report-stream";

// A report with its options: the type, the format for a custom one (required), and what
// to focus on. The limits are the report route's (src/lib/studio/reports.ts).
export const MAX_REPORT_CUSTOMIZE = 500;
export const MAX_REPORT_FORMAT = 300;

/** The dialog's check, as the route's: a custom report needs its format; both texts capped. */
export function checkReport(
  type: ReportType,
  format: string,
  customize: string,
): { ok: true; input: ReportInput } | { ok: false; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (type === "custom" && format.trim() === "") {
    fields.customFormat = "Describe the report's format.";
  }
  if (type === "custom" && format.length > MAX_REPORT_FORMAT) {
    fields.customFormat = `The format can have at most ${MAX_REPORT_FORMAT} characters.`;
  }
  if (customize.length > MAX_REPORT_CUSTOMIZE) {
    fields.customize = `The instructions can have at most ${MAX_REPORT_CUSTOMIZE} characters.`;
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  const focus = customize.trim() || undefined;
  return {
    ok: true,
    input:
      type === "custom"
        ? { type, customFormat: format.trim(), customize: focus }
        : { type, customize: focus },
  };
}

export function ReportDialog({
  open,
  initialType,
  onOpenChange,
  onStart,
}: {
  open: boolean;
  initialType: ReportType;
  onOpenChange: (open: boolean) => void;
  onStart: (input: ReportInput) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {open && (
          <ReportForm key={initialType} initialType={initialType} onStart={onStart} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReportForm({
  initialType,
  onStart,
}: {
  initialType: ReportType;
  onStart: (input: ReportInput) => void;
}) {
  const id = useId();
  const [type, setType] = useState<ReportType>(initialType);
  const [format, setFormat] = useState("");
  const [customize, setCustomize] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  // After a first try, checked as the user types (review 3.5).
  const [tried, setTried] = useState(false);

  function recheck(next: { format?: string; customize?: string }) {
    if (!tried) return;
    const checked = checkReport(type, next.format ?? format, next.customize ?? customize);
    setFields(checked.ok ? {} : checked.fields);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTried(true);
    const checked = checkReport(type, format, customize);
    if (!checked.ok) {
      setFields(checked.fields);
      return;
    }
    onStart(checked.input);
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-5">
      <DialogHeader>
        <DialogTitle>Create report</DialogTitle>
        <DialogDescription>
          Written from the ticked sources, with citations, into a new note.
        </DialogDescription>
      </DialogHeader>
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Format</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {REPORT_ORDER.map((value) => (
            <label key={value} className="relative">
              <input
                type="radio"
                name={`${id}-type`}
                value={value}
                checked={type === value}
                onChange={() => {
                  setType(value);
                  setFields({});
                }}
                className="peer sr-only"
              />
              <span
                className={cn(
                  "grid h-full cursor-pointer gap-0.5 rounded-xl border p-3 text-sm font-medium transition-colors hover:bg-muted",
                  "peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50",
                  "peer-checked:border-primary peer-checked:bg-primary/5",
                )}
              >
                {REPORT_LABELS[value]}
                <span className="text-xs font-normal text-muted-foreground">
                  {REPORT_DESCRIPTIONS[value]}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {type === "custom" && (
        <TextField
          id={`${id}-format`}
          label="Describe the format"
          placeholder="e.g. A one-page memo for the board, with a recommendation at the end"
          value={format}
          onChange={(value) => {
            setFormat(value);
            recheck({ format: value });
          }}
          required
          max={MAX_REPORT_FORMAT}
          error={fields.customFormat}
        />
      )}
      <TextField
        id={`${id}-customize`}
        label="What should it focus on?"
        optional
        placeholder="A topic to focus on, the audience, the tone…"
        value={customize}
        onChange={(value) => {
          setCustomize(value);
          recheck({ customize: value });
        }}
        max={MAX_REPORT_CUSTOMIZE}
        error={fields.customize}
      />
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit">Generate</Button>
      </DialogFooter>
    </form>
  );
}

function TextField({
  id,
  label,
  optional,
  placeholder,
  value,
  onChange,
  max,
  error,
  required,
}: {
  id: string;
  label: string;
  optional?: boolean;
  required?: boolean;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
  error: string | undefined;
}) {
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
        {optional && (
          <span className="font-normal text-muted-foreground"> (optional)</span>
        )}
      </label>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        rows={3}
        className="max-h-48"
        aria-invalid={Boolean(error)}
        aria-required={required}
        aria-describedby={`${id}-count${error ? ` ${id}-error` : ""}`}
      />
      <div className="flex items-start gap-2">
        <div className="flex-1">
          {error && (
            <p id={`${id}-error`} className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
        <span
          id={`${id}-count`}
          className={cn(
            "text-xs text-muted-foreground tabular-nums",
            value.length > max && "text-destructive",
          )}
        >
          {value.length}/{max}
        </span>
      </div>
    </div>
  );
}
