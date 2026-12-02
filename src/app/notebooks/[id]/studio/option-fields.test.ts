import { describe, expect, test } from "bun:test";

import { STUDIO_OUTPUT_TYPES } from "@/lib/studio-outputs/options";

import {
  fieldsFor,
  initialValues,
  startsWithDefaults,
  validateOptions,
} from "./option-fields";

describe("optionFields", () => {
  test("a quiz: its choices with their defaults, then the focus text", () => {
    expect(fieldsFor("quiz")).toEqual([
      {
        name: "amount",
        kind: "choice",
        label: "Number",
        initial: "standard",
        choices: [
          { value: "fewer", label: "Fewer" },
          { value: "standard", label: "Standard" },
          { value: "more", label: "More" },
        ],
      },
      {
        name: "difficulty",
        kind: "choice",
        label: "Difficulty",
        initial: "medium",
        choices: [
          { value: "easy", label: "Easy" },
          { value: "medium", label: "Medium" },
          { value: "hard", label: "Hard" },
        ],
      },
      {
        name: "language",
        kind: "choice",
        label: "Language",
        initial: "en",
        choices: [
          { value: "en", label: "English" },
          { value: "de", label: "German" },
        ],
      },
      {
        name: "customize",
        kind: "text",
        label: "What should it focus on?",
        placeholder: "A topic to focus on, the audience, the tone…",
        maxLength: 500,
        required: false,
      },
    ]);
  });

  test("the audio overview's formats, and its optional focus", () => {
    const fields = fieldsFor("audio");
    expect(fields.map((field) => field.name)).toEqual([
      "format",
      "length",
      "language",
      "customize",
    ]);
    expect(fields[0]).toMatchObject({
      initial: "deep-dive",
      choices: [
        { value: "deep-dive", label: "Deep Dive" },
        { value: "brief", label: "The Brief" },
        { value: "critique", label: "The Critique" },
        { value: "debate", label: "The Debate" },
      ],
    });
    expect(fields[3]).toMatchObject({ kind: "text", required: false, maxLength: 500 });
  });

  test("a data table's columns are required, through their pipes", () => {
    expect(fieldsFor("data_table")[0]).toMatchObject({
      name: "columns",
      kind: "text",
      required: true,
      maxLength: 1000,
    });
    expect(startsWithDefaults("data_table")).toBe(false);
    for (const type of STUDIO_OUTPUT_TYPES.filter((one) => one !== "data_table")) {
      expect(startsWithDefaults(type)).toBe(true);
    }
  });
});

describe("validateOptions", () => {
  test.each([...STUDIO_OUTPUT_TYPES].filter((type) => type !== "data_table"))(
    "%s: the initial values are valid",
    (type) => {
      expect(validateOptions(type, initialValues(fieldsFor(type))).ok).toBe(true);
    },
  );

  test("the server's messages, by field", () => {
    const table = initialValues(fieldsFor("data_table"));
    expect(validateOptions("data_table", { ...table, columns: "  " })).toEqual({
      ok: false,
      fields: { columns: "Describe the table's columns" },
    });
    const quiz = initialValues(fieldsFor("quiz"));
    expect(validateOptions("quiz", { ...quiz, customize: "x".repeat(501) })).toEqual({
      ok: false,
      fields: { customize: "The instruction can have at most 500 characters" },
    });
  });

  test("valid: the options as they will be stored, cleaned", () => {
    const values = { ...initialValues(fieldsFor("quiz")), customize: "  Dates\u0000 " };
    expect(validateOptions("quiz", values)).toEqual({
      ok: true,
      options: {
        amount: "standard",
        difficulty: "medium",
        language: "en",
        customize: "Dates",
      },
    });
  });
});
