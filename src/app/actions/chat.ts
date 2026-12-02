"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireUser } from "@/lib/auth/session";
import { clearChat } from "@/lib/chat/queries";
import { NotFoundError } from "@/lib/notebooks/access";

import type { ActionResult } from "./notebooks";

// Server Actions are public POST endpoints: the session is checked here, the input taken
// as unknown; clearChat checks that the notebook is the user's.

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
