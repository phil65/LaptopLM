"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";
import { ALREADY_SIGNED_IN } from "@/lib/auth/codes";
import { useLeavePage } from "@/lib/use-leave-page";

type AuthError = {
  status: number;
  code?: string | undefined;
  message?: string | undefined;
};

function errorMessage(error: AuthError, tooMany: string): string {
  if (error.status === 429) return tooMany;
  return error.message || "Sign-in failed, please try again";
}

export function SignInButtons() {
  // A transition, not a pending flag in state: Next keeps a left page's state (React
  // Activity), so a flag set before navigating away would still be set on the way back.
  const [isPending, startTransition] = useTransition();
  const [method, setMethod] = useState<"guest" | "github">();
  // Set once the browser is on its way (home, github.com): the transition ends before the
  // page unloads, and the buttons stay disabled until then.
  const { leaving, markLeaving, leaveTo } = useLeavePage();

  function signInAsGuest() {
    setMethod("guest");
    startTransition(async () => {
      const { error } = await authClient.signIn.anonymous();
      // Signed in already (an open tab, a guest or an account): nothing to sign in to.
      if (
        !error ||
        error.code === "ANONYMOUS_USERS_CANNOT_SIGN_IN_AGAIN_ANONYMOUSLY" ||
        error.code === ALREADY_SIGNED_IN
      ) {
        leaveTo("/");
        return;
      }
      toast.error(
        errorMessage(error, "Too many guest sign-ins from your network, try again later"),
      );
    });
  }

  function signInWithGitHub() {
    setMethod("github");
    startTransition(async () => {
      // On success the client sends the browser to github.com; it comes back with a full
      // page load, to `/sign-in?error=…` if it failed there.
      const { error } = await authClient.signIn.social({
        provider: "github",
        callbackURL: "/",
        errorCallbackURL: "/sign-in",
      });
      if (error) {
        toast.error(
          errorMessage(error, "Too many sign-in attempts, try again in a moment"),
        );
        return;
      }
      markLeaving();
    });
  }

  const busy = isPending || leaving;
  return (
    <div className="flex flex-col gap-2">
      <Button size="lg" disabled={busy} onClick={signInAsGuest}>
        {busy && method === "guest" ? "Signing in…" : "Try as guest"}
      </Button>
      <Button size="lg" variant="outline" disabled={busy} onClick={signInWithGitHub}>
        {busy && method === "github" ? "Redirecting…" : "Sign in with GitHub"}
      </Button>
    </div>
  );
}
