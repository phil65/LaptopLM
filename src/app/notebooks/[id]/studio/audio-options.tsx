"use client";

import { cn } from "cn";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AUDIO_FORMATS,
  AUDIO_LANGUAGES,
  AUDIO_LENGTHS,
  MAX_CUSTOMIZE_CHARS,
  type AudioFormat,
  type AudioLanguage,
  type AudioLength,
} from "@/lib/audio/options";
import { audioOptions, type StudioOutputOptions } from "@/lib/studio-outputs/options";

// The audio overview's options (task 4.4), as NotebookLM offers them: the format with
// what it is, the length, the language, and what to focus on. The studio panel mounts
// the dialog from the audio tile; the form is the same values the create route takes.

export type AudioOptionsValue = StudioOutputOptions<"audio">;

const FORMATS: Record<AudioFormat, { label: string; description: string }> = {
  "deep-dive": {
    label: "Deep Dive",
    description: "Two hosts unpack and connect the topics in your sources.",
  },
  brief: {
    label: "The Brief",
    description: "One voice, the key points in under two minutes.",
  },
  critique: {
    label: "The Critique",
    description: "Two hosts review the material and say how it could be better.",
  },
  debate: {
    label: "The Debate",
    description: "Two hosts argue two sides of a question.",
  },
};

const LENGTHS: Record<AudioLength, string> = { short: "Shorter", default: "Default" };
const LANGUAGES: Record<AudioLanguage, string> = { en: "English", de: "German" };

export const DEFAULT_AUDIO_OPTIONS: AudioOptionsValue = audioOptions.parse({});

type FormProps = {
  initial?: Partial<AudioOptionsValue>;
  onSubmit: (options: AudioOptionsValue) => void;
  // A create on its way: the button waits.
  pending?: boolean;
  // In the dialog: a Cancel button that closes it, as in the other customize dialogs.
  onCancel?: () => void;
};

export function AudioOptionsForm({
  initial,
  onSubmit,
  pending = false,
  onCancel,
}: FormProps) {
  const id = useId();
  const [format, setFormat] = useState(initial?.format ?? DEFAULT_AUDIO_OPTIONS.format);
  const [length, setLength] = useState(initial?.length ?? DEFAULT_AUDIO_OPTIONS.length);
  const [language, setLanguage] = useState(
    initial?.language ?? DEFAULT_AUDIO_OPTIONS.language,
  );
  const [customize, setCustomize] = useState(initial?.customize ?? "");
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = audioOptions.safeParse({
      format,
      length,
      language,
      ...(customize.trim() !== "" && { customize }),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the options.");
      return;
    }
    setError(null);
    onSubmit(parsed.data);
  }

  return (
    <form onSubmit={submit} className="grid gap-5">
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Format</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {AUDIO_FORMATS.map((value) => (
            <label
              key={value}
              className={cn(
                "grid cursor-pointer gap-1 rounded-xl border p-3 text-sm transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                format === value ? "border-primary bg-primary/5" : "hover:bg-muted",
              )}
            >
              <span className="flex items-center gap-2 font-medium">
                <input
                  type="radio"
                  name={`${id}-format`}
                  value={value}
                  checked={format === value}
                  onChange={() => setFormat(value)}
                  className="accent-primary"
                />
                {FORMATS[value].label}
              </span>
              <span className="text-xs text-muted-foreground">
                {FORMATS[value].description}
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="grid gap-5 sm:grid-cols-2">
        <Choices
          legend="Length"
          name={`${id}-length`}
          options={AUDIO_LENGTHS.map((value) => ({ value, label: LENGTHS[value] }))}
          value={length}
          onChange={setLength}
        />
        <Choices
          legend="Language"
          name={`${id}-language`}
          options={AUDIO_LANGUAGES.map((value) => ({ value, label: LANGUAGES[value] }))}
          value={language}
          onChange={setLanguage}
        />
      </div>

      <div className="grid gap-2">
        <Label htmlFor={`${id}-customize`}>What should the hosts focus on?</Label>
        <Textarea
          id={`${id}-customize`}
          value={customize}
          maxLength={MAX_CUSTOMIZE_CHARS}
          onChange={(event) => setCustomize(event.target.value)}
          placeholder="A topic to focus on, the audience, the tone…"
          rows={3}
        />
        <p className="text-right text-xs text-muted-foreground">
          {customize.length}/{MAX_CUSTOMIZE_CHARS}
        </p>
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        {onCancel && (
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={pending}>
          {pending ? "Starting…" : "Generate"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Choices<T extends string>({
  legend,
  name,
  options,
  value,
  onChange,
}: {
  legend: string;
  name: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label
            key={option.value}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
              value === option.value ? "border-primary bg-primary/5" : "hover:bg-muted",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="accent-primary"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

type DialogProps = FormProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** The audio tile's dialog: the form, which submits the chosen options. */
export function AudioOptionsDialog({ open, onOpenChange, ...form }: DialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Customize the audio overview</DialogTitle>
          <DialogDescription>
            Made from the ticked sources. It takes a minute or two.
          </DialogDescription>
        </DialogHeader>
        <AudioOptionsForm {...form} onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
