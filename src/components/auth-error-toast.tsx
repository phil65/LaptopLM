"use client";

import { useEffect } from "react";
import { toast } from "sonner";

// Better Auth sends a failed GitHub sign-in or link back to its errorCallbackURL with
// `?error=<code>` (and `error_description`). Shown once, then dropped from the URL, so a
// reload or a shared link doesn't repeat it. Read from window.location in an effect, not
// useSearchParams(): the page's static shell then needs no Suspense boundary for it.
export function AuthErrorToast() {
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("error");
    if (code === null) return;
    toast.error(
      code === "access_denied"
        ? "GitHub sign-in was cancelled"
        : "GitHub sign-in failed, please try again",
    );
    url.searchParams.delete("error");
    url.searchParams.delete("error_description");
    // Next keeps its router in step with the native History API.
    window.history.replaceState(null, "", url);
  }, []);
  return null;
}
