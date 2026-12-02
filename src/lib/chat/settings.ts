import { z } from "zod";

// "Configure chat" (NotebookLM's): per notebook, what the answers are for and how long
// they are, with an instruction of the user's own for a custom goal. Stored on the
// notebook (notebook.chat_settings), read by the chat's prompt (./answer.ts). No server
// code: the dialog uses the schema and the labels too.

export const CHAT_GOALS = ["default", "learning-guide", "custom"] as const;
export type ChatGoal = (typeof CHAT_GOALS)[number];

export const RESPONSE_LENGTHS = ["shorter", "default", "longer"] as const;
export type ResponseLength = (typeof RESPONSE_LENGTHS)[number];

export const MAX_CHAT_INSTRUCTIONS = 500;

export const GOAL_LABELS: Record<ChatGoal, string> = {
  default: "Default",
  "learning-guide": "Learning guide",
  custom: "Custom",
};

export const GOAL_DESCRIPTIONS: Record<ChatGoal, string> = {
  default: "Answers about your sources, as they are.",
  "learning-guide": "Helps you learn: explains step by step and asks you questions.",
  custom: "Answers the way you describe.",
};

export const LENGTH_LABELS: Record<ResponseLength, string> = {
  shorter: "Shorter",
  default: "Default",
  longer: "Longer",
};

// The user's own text: nothing Postgres or UTF-8 refuses (NUL, a lone surrogate).
const instructions = z
  .string()
  .transform((text) => text.toWellFormed().replaceAll("\0", "").trim())
  .pipe(
    z
      .string()
      .max(
        MAX_CHAT_INSTRUCTIONS,
        `The instructions can have at most ${MAX_CHAT_INSTRUCTIONS} characters.`,
      ),
  );

export const chatSettingsSchema = z
  .object({
    goal: z.enum(CHAT_GOALS),
    instructions,
    length: z.enum(RESPONSE_LENGTHS),
  })
  .refine((settings) => settings.goal !== "custom" || settings.instructions !== "", {
    message: "Describe how the chat should answer.",
    path: ["instructions"],
  });
export type ChatSettings = z.output<typeof chatSettingsSchema>;

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  goal: "default",
  instructions: "",
  length: "default",
};

/** What's stored, as settings: anything unreadable (older or broken JSON) is the default. */
export function readChatSettings(stored: unknown): ChatSettings {
  const parsed = chatSettingsSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_CHAT_SETTINGS;
}

/** Whether anything differs from the default (the header marks the button then). */
export function isCustomized(settings: ChatSettings): boolean {
  return settings.goal !== "default" || settings.length !== "default";
}
