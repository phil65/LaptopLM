import { z } from "zod";

import { audioOptionsSchema, MAX_CUSTOMIZE_CHARS } from "@/lib/audio/options";

// What the user picks for each studio output (the spec's Studio section), validated
// before an output is created. Not server-only: the studio's dialogs (task 5.7) build
// their forms from these. Each type's task may add options here. Every option but a data
// table's columns (the user's own description) has a default.

export const STUDIO_OUTPUT_TYPES = [
  "audio",
  "mind_map",
  "quiz",
  "flashcards",
  "presentation",
  "video",
  "infographic",
  "data_table",
] as const;
export type StudioOutputType = (typeof STUDIO_OUTPUT_TYPES)[number];

// The user's focus request: a sentence or two, as the audio overview's.
export const MAX_CUSTOMIZE_LENGTH = 500;
export const MAX_COLUMNS_LENGTH = 1000;

// A line break is fine in an instruction; other control characters are not (NUL above
// all, which Postgres refuses in text), nor a lone surrogate (valid in JSON, refused by
// Postgres's JSONB: review 3.5).
function instruction(max: number) {
  return z
    .string()
    .max(max, `The instruction can have at most ${max} characters`)
    .transform((text) =>
      text
        .toWellFormed()
        .replaceAll(/[^\P{Cc}\n\t]/gu, " ")
        .trim(),
    );
}
const customize = instruction(MAX_CUSTOMIZE_LENGTH).default("");

const language = z.enum(["en", "de"]).default("en");

// Quiz and flashcards: how many, how hard.
const amount = z.enum(["fewer", "standard", "more"]).default("standard");
const difficulty = z.enum(["easy", "medium", "hard"]).default("medium");

// The audio overview's own (src/lib/audio/options.ts), strict like the others, with its
// instruction cleaned like theirs: a NUL would make Postgres refuse the JSONB.
export const audioOptions = z.strictObject({
  ...audioOptionsSchema.shape,
  customize: instruction(MAX_CUSTOMIZE_CHARS).optional(),
});

export const mindMapOptions = z.strictObject({ language, customize });

export const quizOptions = z.strictObject({ amount, difficulty, language, customize });

export const flashcardsOptions = z.strictObject({
  amount,
  difficulty,
  language,
  customize,
});

export const presentationOptions = z.strictObject({
  length: z.enum(["short", "default"]).default("default"),
  language,
  customize,
});

export const videoOptions = z.strictObject({ language, customize });

export const infographicOptions = z.strictObject({
  orientation: z.enum(["square", "portrait", "landscape"]).default("landscape"),
  detail: z.enum(["concise", "standard", "detailed"]).default("standard"),
  language,
  customize,
});

export const dataTableOptions = z.strictObject({
  // What the table's columns are: the user describes them.
  columns: instruction(MAX_COLUMNS_LENGTH).pipe(
    z.string().min(1, "Describe the table's columns"),
  ),
  language,
  customize,
});

export const OPTION_SCHEMAS = {
  audio: audioOptions,
  mind_map: mindMapOptions,
  quiz: quizOptions,
  flashcards: flashcardsOptions,
  presentation: presentationOptions,
  video: videoOptions,
  infographic: infographicOptions,
  data_table: dataTableOptions,
} as const satisfies Record<StudioOutputType, z.ZodType>;

export type StudioOutputOptions<T extends StudioOutputType = StudioOutputType> = z.output<
  (typeof OPTION_SCHEMAS)[T]
>;

// The request to create an output: its type and the options for that type; missing
// options take their defaults (`prefault`: `{}` is parsed, so each field's default
// applies). A data table has none for its columns: they are the user's.
export const createStudioOutputInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("audio"), options: audioOptions.prefault({}) }),
  z.strictObject({ type: z.literal("mind_map"), options: mindMapOptions.prefault({}) }),
  z.strictObject({ type: z.literal("quiz"), options: quizOptions.prefault({}) }),
  z.strictObject({
    type: z.literal("flashcards"),
    options: flashcardsOptions.prefault({}),
  }),
  z.strictObject({
    type: z.literal("presentation"),
    options: presentationOptions.prefault({}),
  }),
  z.strictObject({ type: z.literal("video"), options: videoOptions.prefault({}) }),
  z.strictObject({
    type: z.literal("infographic"),
    options: infographicOptions.prefault({}),
  }),
  z.strictObject({ type: z.literal("data_table"), options: dataTableOptions }),
]);
export type CreateStudioOutputInput = z.input<typeof createStudioOutputInput>;
export type StudioOutputChoice = z.output<typeof createStudioOutputInput>;

// A new output's title until its job names it.
export const DEFAULT_TITLES: Record<StudioOutputType, string> = {
  audio: "Audio overview",
  mind_map: "Mind map",
  quiz: "Quiz",
  flashcards: "Flashcards",
  presentation: "Presentation",
  video: "Video overview",
  infographic: "Infographic",
  data_table: "Data table",
};
