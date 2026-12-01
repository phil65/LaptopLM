"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth/client";

export function SignOutButton() {
  const router = useRouter();
  // A transition, not state: Next keeps a left page's state, see sign-in-buttons.tsx.
  const [isPending, startTransition] = useTransition();

  function signOut() {
    startTransition(async () => {
      const { error } = await authClient.signOut();
      if (error) {
        toast.error(error.message || "Sign-out failed, please try again");
        return;
      }
      // In a transition again (state after an await isn't): isPending lasts until the
      // sign-in page is there.
      startTransition(() => router.replace("/sign-in"));
    });
  }

  return (
    <Button variant="outline" disabled={isPending} onClick={signOut}>
      Sign out
    </Button>
  );
}
