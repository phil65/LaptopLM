"use client";

import { Copy } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore, useTransition } from "react";
import { toast } from "sonner";

import { copyNotebookAction } from "@/app/actions/notebooks";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

// What an example notebook says where it can't be changed: the server refuses every
// change to it from anyone but its owner (src/lib/notebooks/access.ts).
export const READ_ONLY_HINT = "Make a copy to chat and create.";

// The notebooks being copied, shared by every button of the page (the header, the chat,
// the studio): one copy at a time, whichever was clicked, and all of them say so. A set
// checked before the call, so a double click can't start two either.
const copying = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setCopying(notebookId: string, on: boolean): void {
  if (on) copying.add(notebookId);
  else copying.delete(notebookId);
  for (const listener of listeners) listener();
}

/** "Make a copy". */
export function MakeCopyButton({
  notebookId,
  variant = "default",
  compact = false,
  className,
}: {
  notebookId: string;
  variant?: "default" | "outline";
  // Only the icon on phones (the header, where the title needs the room).
  compact?: boolean;
  className?: string;
}) {
  const shared = useSyncExternalStore(
    subscribe,
    () => copying.has(notebookId),
    () => false,
  );
  const [isPending, startTransition] = useTransition();
  const pending = shared || isPending;

  // Started here: cleared when this button goes (the redirect to the copy), so the
  // others stay disabled until then.
  const started = useRef(false);
  useEffect(
    () => () => {
      if (started.current) setCopying(notebookId, false);
    },
    [notebookId],
  );

  // The action copies the example into the user's own notebooks and redirects there (in
  // this transition, so the router sees the redirect: callAction rethrows it); a failure
  // is a toast and the user stays on the example.
  function copy() {
    if (copying.has(notebookId)) return;
    started.current = true;
    setCopying(notebookId, true);
    startTransition(async () => {
      const result = await callAction(
        () => copyNotebookAction({ id: notebookId }),
        "Couldn't make a copy, try again",
      );
      if (result.ok) return;
      toast.error(result.error);
      started.current = false;
      setCopying(notebookId, false);
    });
  }

  return (
    <Button
      variant={variant}
      disabled={pending}
      onClick={copy}
      className={cn("shrink-0 rounded-full", className)}
    >
      <Copy aria-hidden />
      {/* The button's name on phones too (visually hidden there), "Copying…" included. */}
      <span className={cn(compact && "sr-only sm:not-sr-only")}>
        {pending ? "Copying…" : "Make a copy"}
      </span>
    </Button>
  );
}
