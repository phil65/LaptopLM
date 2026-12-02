import "server-only";

import type { EmbeddingModel, ImageModel, LanguageModel, SpeechModel } from "ai";

// What a model is for; each role's model ID comes from the environment (src/lib/env.ts).
// chat: answers in the chat; generate: studio texts and longer generation; fast: summaries,
// transcription and other short, cheap calls.
export type Role = "chat" | "generate" | "fast";

export type Models = {
  language: Record<Role, LanguageModel>;
  embedding: EmbeddingModel;
  // Text to speech (the audio overview); Gemini with either language provider.
  speech: SpeechModel;
  // A public YouTube video by its URL (Gemini fetches it): Gemini with either provider.
  video: LanguageModel;
  // The infographic's image; IMAGE_PROVIDER's (the language models' by default).
  image: ImageModel;
};
