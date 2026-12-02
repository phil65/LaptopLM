import { z } from "zod";

// The audio overview's options (the spec's Studio section, NotebookLM's formats): what
// the UI offers, the job stores and the script is written for. No server code here, so
// the options dialog can import the lists.

// deep-dive: two hosts unpack the sources (the default); brief: one voice, under two
// minutes; critique: two hosts review the material; debate: two hosts argue two sides.
export const AUDIO_FORMATS = ["deep-dive", "brief", "critique", "debate"] as const;
export type AudioFormat = (typeof AUDIO_FORMATS)[number];

// short: about two minutes; default: about five (the Brief: one and under two).
export const AUDIO_LENGTHS = ["short", "default"] as const;
export type AudioLength = (typeof AUDIO_LENGTHS)[number];

export const AUDIO_LANGUAGES = ["en", "de"] as const;
export type AudioLanguage = (typeof AUDIO_LANGUAGES)[number];

// The user's focus request ("customize"): a sentence or two on topic, audience, tone.
export const MAX_CUSTOMIZE_CHARS = 500;

export const audioOptionsSchema = z.object({
  format: z.enum(AUDIO_FORMATS).default("deep-dive"),
  length: z.enum(AUDIO_LENGTHS).default("default"),
  language: z.enum(AUDIO_LANGUAGES).default("en"),
  customize: z.string().trim().max(MAX_CUSTOMIZE_CHARS).optional(),
});
export type AudioOptions = z.output<typeof audioOptionsSchema>;
