import { z } from "zod";

import { deckCitationSchema } from "@/lib/presentation/deck";

// A ready video overview's content (studio_output.content), as the job writes it and the
// viewer reads it (task 5.5): per slide its heading, the narration as spoken and where it
// starts in the MP4, so the transcript can follow and seek the video. The MP4 and the
// first slide's PNG (the poster) are the output's files. No server code here: the viewer
// parses it too.

export const MAX_NARRATION = 900;

export const videoSlideSchema = z.object({
  heading: z.string().min(1),
  narration: z.string().max(MAX_NARRATION),
  startSeconds: z.number().nonnegative(),
  durationSeconds: z.number().positive(),
  // The context passages (their `n`) the slide is made from.
  citations: z.array(z.number().int().positive()),
});
export type VideoSlide = z.infer<typeof videoSlideSchema>;

export const videoContentSchema = z.object({
  language: z.enum(["en", "de"]),
  durationSeconds: z.number().positive(),
  slides: z.array(videoSlideSchema).min(1),
  citations: z.array(deckCitationSchema),
});
export type VideoContent = z.infer<typeof videoContentSchema>;
