"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireUser } from "@/lib/auth/session";
import type { ChatUIMessage } from "@/lib/chat/answer";
import {
  clearChat,
  getChatSettings,
  loadChat,
  updateChatSettings,
} from "@/lib/chat/queries";
import type { ChatSettings } from "@/lib/chat/settings";
import { NotFoundError } from "@/lib/notebooks/access";

import type { ActionResult } from "./notebooks";

// Server Actions are public POST endpoints: the session is checked here, the input taken
// as unknown; clearChat checks that the notebook is the user's.

// The notebook's ID, for both actions.
const clearInput = z.object({ id: z.string() });

/**
 * "Clear chat": the conversation goes; an answer still being written isn't stored (its
 * generation is older).
 */
export async function clearChatAction(input: unknown): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = clearInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  const { id } = parsed.data;
  try {
    await clearChat(user.id, id);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    revalidatePath("/");
    return { ok: false, error: "This notebook no longer exists.", notFound: true };
  }
  // The page's initial messages come from the server: a later visit gets the empty chat.
  revalidatePath(`/notebooks/${id}`);
  return { ok: true };
}

export type LoadChatResult =
  { ok: true; messages: ChatUIMessage[] } | { ok: false; error: string; notFound?: true };

/**
 * The stored conversation, as the page loads it: the chat column asks for it after a
 * stop, whose answer the server stores with its citations while the live one has none.
 */
export async function loadChatAction(input: unknown): Promise<LoadChatResult> {
  const user = await requireUser();
  const parsed = clearInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  try {
    return { ok: true, messages: await loadChat(user.id, parsed.data.id) };
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    return { ok: false, error: "This notebook no longer exists.", notFound: true };
  }
}

export type ChatSettingsResult =
  { ok: true; settings: ChatSettings } | { ok: false; error: string; notFound?: true };

const NOT_FOUND = "This notebook no longer exists.";

/** "Configure chat" opened: the notebook's settings. */
export async function getChatSettingsAction(input: unknown): Promise<ChatSettingsResult> {
  const user = await requireUser();
  const parsed = clearInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  try {
    return { ok: true, settings: await getChatSettings(user.id, parsed.data.id) };
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    return { ok: false, error: NOT_FOUND, notFound: true };
  }
}

const saveSettingsInput = z.object({ id: z.string(), settings: z.unknown() });

/** "Configure chat" saved; the next question is answered with them. */
export async function saveChatSettingsAction(
  input: unknown,
): Promise<ChatSettingsResult> {
  const user = await requireUser();
  const parsed = saveSettingsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  try {
    return {
      ok: true,
      settings: await updateChatSettings(user.id, parsed.data.id, parsed.data.settings),
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { ok: false, error: error.issues[0]?.message ?? "Invalid settings" };
    }
    if (!(error instanceof NotFoundError)) throw error;
    return { ok: false, error: NOT_FOUND, notFound: true };
  }
}
