import { z } from "zod";

import { AUDIO_FORMATS, AUDIO_LANGUAGES } from "./options";
import { SPEAKERS } from "./script";

// A ready audio overview's content (studio_output.content), as the job writes it and the
// viewer reads it: the transcript (speaker turns, as spoken) and the MP3's duration. The
// MP3 itself is the output's file. No server code here: the viewer parses it too, since
// what comes from the database is checked again before it's shown.

export const audioContentSchema = z.object({
  format: z.enum(AUDIO_FORMATS),
  language: z.enum(AUDIO_LANGUAGES),
  durationSeconds: z.number().positive(),
  transcript: z.array(z.object({ speaker: z.enum(SPEAKERS), text: z.string() })),
});
export type AudioContent = z.infer<typeof audioContentSchema>;
