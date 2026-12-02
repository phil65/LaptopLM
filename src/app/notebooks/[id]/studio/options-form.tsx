"use client";

import { useId, type ComponentType } from "react";

import { Textarea } from "@/components/ui/textarea";
import type { StudioOutputType } from "@/lib/studio-outputs/options";
import { cn } from "@/lib/utils";

import { fieldsFor, type OptionField, type OptionValues } from "./option-fields";

// The customize dialog's fields: built from the type's options schema (./option-fields),
// or a type's own form where it needs more than pills and a text (one line per type in
// FORMS, its file's default export taking OptionsFormProps).

export type OptionsFormProps = {
  type: StudioOutputType;
  values: OptionValues;
  onChange: (name: string, value: string) => void;
  // A message per field, the client's check's or the server's.
  errors: Record<string, string>;
  disabled: boolean;
};

const FORMS: Partial<Record<StudioOutputType, ComponentType<OptionsFormProps>>> = {
  // One line per type, e.g.: audio: dynamic(() => import("./audio-options")),
};

export function OptionsForm(props: OptionsFormProps) {
  const Own = FORMS[props.type];
  if (Own) return <Own {...props} />;
  return <GenericOptionsForm {...props} />;
}

export function GenericOptionsForm({
  type,
  values,
  onChange,
  errors,
  disabled,
}: OptionsFormProps) {
  return (
    <div className="grid gap-5">
      {fieldsFor(type).map((field) => (
        <Field
          key={field.name}
          field={field}
          value={values[field.name] ?? ""}
          onChange={(value) => onChange(field.name, value)}
          error={errors[field.name]}
          disabled={disabled}
        />
      ))}
    </div>
  );
}

function Field({
  field,
  value,
  onChange,
  error,
  disabled,
}: {
  field: OptionField;
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
  disabled: boolean;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  const message = error && (
    <p id={errorId} className="text-xs text-destructive">
      {error}
    </p>
  );
  if (field.kind === "choice") {
    return (
      <fieldset className="grid gap-2" aria-describedby={error ? errorId : undefined}>
        <legend className="mb-2 text-sm font-medium">{field.label}</legend>
        <div className="flex flex-wrap gap-2">
          {field.choices.map((choice) => (
            <label key={choice.value} className="relative">
              <input
                type="radio"
                name={`${id}-${field.name}`}
                value={choice.value}
                checked={value === choice.value}
                onChange={() => onChange(choice.value)}
                disabled={disabled}
                className="peer sr-only"
              />
              <span
                className={cn(
                  "flex h-8 cursor-pointer items-center rounded-full border px-3 text-sm transition-colors",
                  "peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50",
                  "peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground",
                  "peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
                  "hover:bg-muted peer-checked:hover:bg-primary",
                )}
              >
                {choice.label}
              </span>
            </label>
          ))}
        </div>
        {message}
      </fieldset>
    );
  }
  const counter = `${id}-count`;
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {field.label}
        {!field.required && (
          <span className="font-normal text-muted-foreground"> (optional)</span>
        )}
      </label>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={field.placeholder}
        disabled={disabled}
        rows={3}
        className="max-h-48"
        aria-invalid={Boolean(error)}
        aria-required={field.required}
        aria-describedby={
          [error ? errorId : null, field.maxLength ? counter : null]
            .filter(Boolean)
            .join(" ") || undefined
        }
      />
      <div className="flex items-start gap-2">
        <div className="flex-1">{message}</div>
        {field.maxLength && (
          <span
            id={counter}
            className={cn(
              "text-xs text-muted-foreground tabular-nums",
              value.length > field.maxLength && "text-destructive",
            )}
          >
            {value.length}/{field.maxLength}
          </span>
        )}
      </div>
    </div>
  );
}
