import { unstable_rethrow } from "next/navigation";

export const SAVE_FAILED = "Couldn't save, try again";

type Result = { ok: true } | { ok: false; error: string; notFound?: true };

// For client components calling a Server Action: a rejected call (offline, a 500) becomes
// an error result like a refused one, so every caller has one path to roll back on. Next's
// own errors go on: an action that redirected rejects with the redirect, which the router
// has to see.
export async function callAction<T extends Result>(
  run: () => Promise<T>,
  failed = SAVE_FAILED,
): Promise<T | { ok: false; error: string }> {
  try {
    return await run();
  } catch (error) {
    unstable_rethrow(error);
    console.error(error);
    return { ok: false, error: failed };
  }
}
