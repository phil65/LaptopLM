import type { z } from "zod";

import {
  OPTION_SCHEMAS,
  type StudioOutputOptions,
  type StudioOutputType,
} from "@/lib/studio-outputs/options";

// The customize dialog's form, read from a type's options schema (OPTION_SCHEMAS): an
// enum is a choice of pills, a string a text field with its limit; a field without a
// default is required. So a type's task adds an option in options.ts and the dialog
// offers it, named here (or by its own words until then).

export type Choice = { value: string; label: string };

export type OptionField =
  | { name: string; kind: "choice"; label: string; choices: Choice[]; initial: string }
  | {
      name: string;
      kind: "text";
      label: string;
      placeholder: string;
      maxLength: number | null;
      required: boolean;
    };

export type OptionValues = Record<string, string>;

const FIELD_LABELS: Record<string, string> = {
  format: "Format",
  length: "Length",
  language: "Language",
  amount: "Number",
  difficulty: "Difficulty",
  orientation: "Orientation",
  detail: "Level of detail",
  customize: "What should it focus on?",
  columns: "Columns",
};

const VALUE_LABELS: Record<string, string> = {
  "deep-dive": "Deep Dive",
  brief: "The Brief",
  critique: "The Critique",
  debate: "The Debate",
  short: "Shorter",
  default: "Default",
  en: "English",
  de: "German",
  fewer: "Fewer",
  standard: "Standard",
  more: "More",
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
  square: "Square",
  portrait: "Portrait",
  landscape: "Landscape",
  concise: "Concise",
  detailed: "Detailed",
};

const PLACEHOLDERS: Record<string, string> = {
  customize: "A topic to focus on, the audience, the tone…",
  columns: "What each row's columns are, e.g. name, year, place, what happened",
};

function words(name: string): string {
  const text = name.replaceAll(/[-_]/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Zod 4's own description of a schema: `def.type` and the wrapped schema.
type Def = {
  type: string;
  innerType?: Schema;
  in?: Schema;
  defaultValue?: unknown;
  entries?: Record<string, string | number>;
};
type Schema = { def: Def; maxLength?: number | null };

// Through defaults, optionals and pipes (a cleaning transform) to the input's own type.
function unwrap(field: Schema): { base: Schema; initial: unknown; required: boolean } {
  let current: Schema = field;
  let initial: unknown;
  let required = true;
  for (let depth = 0; depth < 8; depth++) {
    const { def } = current;
    if (def.type === "default" || def.type === "prefault") {
      initial ??= def.defaultValue;
      required = false;
    } else if (def.type === "optional") {
      required = false;
    }
    const next = def.innerType ?? (def.type === "pipe" ? def.in : undefined);
    if (!next) break;
    current = next;
  }
  return { base: current, initial, required };
}

/** The form's fields for a type's options schema, in the schema's order. */
export function optionFields(schema: z.ZodObject): OptionField[] {
  return Object.entries(schema.shape).flatMap(([name, field]): OptionField[] => {
    const { base, initial, required } = unwrap(field as unknown as Schema);
    const label = FIELD_LABELS[name] ?? words(name);
    if (base.def.type === "enum" && base.def.entries) {
      const values = Object.values(base.def.entries).map(String);
      const choices = values.map((value) => ({
        value,
        label: VALUE_LABELS[value] ?? words(value),
      }));
      const start = typeof initial === "string" ? initial : (values[0] ?? "");
      return [{ name, kind: "choice", label, choices, initial: start }];
    }
    if (base.def.type === "string") {
      return [
        {
          name,
          kind: "text",
          label,
          placeholder: PLACEHOLDERS[name] ?? "",
          maxLength: base.maxLength ?? null,
          required,
        },
      ];
    }
    // A kind of option the form can't offer: its default applies.
    return [];
  });
}

export function fieldsFor(type: StudioOutputType): OptionField[] {
  return optionFields(OPTION_SCHEMAS[type] as unknown as z.ZodObject);
}

export function initialValues(fields: readonly OptionField[]): OptionValues {
  return Object.fromEntries(
    fields.map((field) => [field.name, field.kind === "choice" ? field.initial : ""]),
  );
}

export type Validated =
  | { ok: true; options: StudioOutputOptions }
  | { ok: false; fields: Record<string, string> };

/** The values as the server will check them: the first message for each field. */
export function validateOptions(type: StudioOutputType, values: OptionValues): Validated {
  const parsed = OPTION_SCHEMAS[type].safeParse(values);
  if (parsed.success) return { ok: true, options: parsed.data };
  const fields: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const name = issue.path[0];
    if (typeof name === "string") fields[name] ??= issue.message;
  }
  return { ok: false, fields };
}

/** Whether a type can start with its defaults alone (a data table needs its columns). */
export function startsWithDefaults(type: StudioOutputType): boolean {
  return fieldsFor(type).every((field) => field.kind === "choice" || !field.required);
}
