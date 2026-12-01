"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";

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
  const router = useRouter();
  // A transition, not a pending flag in state: Next keeps a left page's state (React
  // Activity), so a flag set before navigating away would still be set on the way back.
  const [isPending, startTransition] = useTransition();
  const [method, setMethod] = useState<"guest" | "github">();
  // Set once the browser is on its way to github.com: the transition ends before the page
  // unloads, and the buttons stay disabled until then.
  const [leaving, setLeaving] = useState(false);

  // Back from github.com via the back/forward cache: the page comes back as it was left.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  function signInAsGuest() {
    setMethod("guest");
    startTransition(async () => {
      const { error } = await authClient.signIn.anonymous();
      // Already a guest (an open tab): nothing to sign in to.
      if (!error || error.code === "ANONYMOUS_USERS_CANNOT_SIGN_IN_AGAIN_ANONYMOUSLY") {
        // In a transition again (state after an await isn't): isPending lasts until the
        // home page is there.
        startTransition(() => router.replace("/"));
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
      // On success the client sends the browser to github.com.
      const { error } = await authClient.signIn.social({
        provider: "github",
        callbackURL: "/",
      });
      if (error) {
        toast.error(
          errorMessage(error, "Too many sign-in attempts, try again in a moment"),
        );
        return;
      }
      setLeaving(true);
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
