import { z } from "zod";

// What the model answers for a piece of audio (./audio.ts), shared with the mock models
// (src/lib/ai/mock.ts), which answer this output by its name.

export const AUDIO_TRANSCRIPT_OUTPUT_NAME = "audio_transcript";
// A YouTube video's piece in Gemini's words, where its transcript was refused as
// recitation (./youtube-gemini.ts): the same schema.
export const VIDEO_NOTES_OUTPUT_NAME = "video_notes";

// No bounds in the schema itself: Gemini refuses a schema with long array or string
// limits ("too many states for serving", measured through OpenRouter on 2026-12-02).
// ./audio.ts bounds what comes back instead.
export const audioTranscriptSchema = z.object({
  segments: z.array(
    z.object({
      // "MM:SS" from the piece's start, as Gemini writes audio times most reliably.
      start: z.string(),
      text: z.string(),
    }),
  ),
});

export type AudioTranscript = z.infer<typeof audioTranscriptSchema>;

// The mock's transcript (AI_MOCK): eight segments half a minute apart, so a recording of a
// few minutes gets chunks with times other than 0:00.
export const MOCK_AUDIO_SEGMENTS = [
  "Good morning, and welcome to this recorded seminar on coral reefs.",
  "Reefs cover less than one percent of the ocean floor, yet a quarter of all marine species live on them.",
  "The builders are tiny animals called polyps, which live together with algae inside their tissue.",
  "The algae turn sunlight into sugar and give the polyps most of their food.",
  "When the water gets too warm, the polyps expel the algae and turn white: this is coral bleaching.",
  "A bleached reef can recover if the water cools again within a few weeks.",
  "Longer heat waves kill the corals, and the reef turns into rubble covered by seaweed.",
  "That is why marine biologists watch the sea surface temperature so closely.",
].map((text, index) => {
  // Long enough for several chunks: each segment is one sentence, said a few times.
  const said = Array.from({ length: 6 }, () => text).join(" ");
  const seconds = index * 30;
  const start = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return { start, text: said };
});

// A YouTube video read by Gemini under AI_MOCK (./youtube-gemini.ts, the mock video model
// in src/lib/ai/mock.ts, the mock YouTube in ./youtube-mock.ts): a four-minute talk on
// volcanoes, a segment every 30 seconds. Three videos answer otherwise: one is two hours
// long, one is private (Gemini refuses it), one's transcript is refused as recitation.
export const MOCK_VIDEO_SECONDS = 240;
export const MOCK_LONG_VIDEO = "longVideo00";
export const MOCK_LONG_VIDEO_SECONDS = 2 * 60 * 60;
export const MOCK_PRIVATE_VIDEO = "privateVid0";
// A video whose transcript Gemini refuses as recitation (its notes it writes).
export const MOCK_RECITED_VIDEO = "recitation0";
export const MOCK_VIDEO_SEGMENTS = [
  "Hello, and welcome to this short talk about volcanoes.",
  "A volcano is an opening in the crust where molten rock reaches the surface.",
  "Below ground that rock is called magma; once it erupts it is called lava.",
  "Most volcanoes sit where tectonic plates pull apart or push under one another.",
  "The Pacific Ring of Fire holds about three quarters of the active volcanoes on Earth.",
  "Runny basalt lava builds broad shield volcanoes, like those of Hawaii.",
  "Sticky, gas-rich magma explodes instead and builds steep cones of ash.",
  "Thank you for listening to this talk about volcanoes.",
].map((text, index) => {
  const seconds = index * 30;
  const start = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return { start, seconds, text: Array.from({ length: 4 }, () => text).join(" ") };
});
