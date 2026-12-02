"use client";

import { useState, type FormEvent } from "react";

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
import type { StudioOutputOptions, StudioOutputType } from "@/lib/studio-outputs/options";

import {
  fieldsFor,
  initialValues,
  validateOptions,
  type OptionValues,
} from "./option-fields";
import { OptionsForm } from "./options-form";
import { LOOKS } from "./output-types";

// "Customize" before an output is made: its options, checked as the server checks them
// (the same schema), then sent. The server's refusal of a field shows at that field; any
// other refusal (no ticked source, the cap) closes the dialog and shows in the panel.

export type SubmitResult =
  { ok: true } | { ok: false; fields: Record<string, string>; message: string };

export function CustomizeDialog({
  type,
  onOpenChange,
  onSubmit,
}: {
  // The type being customized, or null when closed.
  type: StudioOutputType | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (
    type: StudioOutputType,
    options: StudioOutputOptions,
  ) => Promise<SubmitResult>;
}) {
  // Not closed while it's being sent: its answer would close a dialog opened since.
  const [sending, setSending] = useState(false);
  return (
    <Dialog
      open={type !== null}
      onOpenChange={(open) => {
        if (!sending) onOpenChange(open);
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        {/* Keyed: each opening starts from the defaults. */}
        {type && (
          <CustomizeForm
            key={type}
            type={type}
            onSubmit={onSubmit}
            sending={sending}
            setSending={setSending}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CustomizeForm({
  type,
  onSubmit,
  sending,
  setSending,
}: {
  type: StudioOutputType;
  sending: boolean;
  setSending: (sending: boolean) => void;
  onSubmit: (
    type: StudioOutputType,
    options: StudioOutputOptions,
  ) => Promise<SubmitResult>;
}) {
  const [values, setValues] = useState<OptionValues>(() =>
    initialValues(fieldsFor(type)),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Checked as the user goes only after a first try: no error for a field not yet typed.
  const [tried, setTried] = useState(false);
  // The server's refusal when it names no field this form shows.
  const [general, setGeneral] = useState<string | null>(null);
  const { label } = LOOKS[type];
  const shown = new Set(fieldsFor(type).map((field) => field.name));

  function change(name: string, value: string) {
    const next = { ...values, [name]: value };
    setValues(next);
    if (tried) {
      const checked = validateOptions(type, next);
      setErrors(checked.ok ? {} : checked.fields);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    setTried(true);
    const checked = validateOptions(type, values);
    if (!checked.ok) {
      setErrors(checked.fields);
      return;
    }
    setSending(true);
    try {
      setGeneral(null);
      const result = await onSubmit(type, checked.options);
      if (!result.ok) {
        setErrors(result.fields);
        if (!Object.keys(result.fields).some((name) => shown.has(name))) {
          setGeneral(result.message);
        }
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-5">
      <DialogHeader>
        <DialogTitle>Customize {label.toLowerCase()}</DialogTitle>
        <DialogDescription>
          {LOOKS[type].hint}. Made from the ticked sources.
        </DialogDescription>
      </DialogHeader>
      <OptionsForm
        type={type}
        values={values}
        onChange={change}
        errors={errors}
        disabled={sending}
      />
      {general && (
        <p role="alert" className="text-sm text-destructive">
          {general}
        </p>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={sending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={sending}>
          {sending ? "Starting…" : "Generate"}
        </Button>
      </DialogFooter>
    </form>
  );
}
