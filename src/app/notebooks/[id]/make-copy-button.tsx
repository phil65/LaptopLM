"use client";

import { Copy } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";

import { copyNotebookAction } from "@/app/actions/notebooks";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

// What an example notebook says where it can't be changed: the server refuses every
// change to it from anyone but its owner (src/lib/notebooks/access.ts).
export const READ_ONLY_HINT = "Make a copy to chat and create.";

// "Make a copy": the action copies the example into the user's own notebooks and
// redirects there; a failure is a toast and the user stays on the example.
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
  const [isPending, startTransition] = useTransition();

  function copy() {
    startTransition(async () => {
      const result = await callAction(
        () => copyNotebookAction({ id: notebookId }),
        "Couldn't make a copy, try again",
      );
      if (!result.ok) toast.error(result.error);
    });
  }

  return (
    <Button
      variant={variant}
      disabled={isPending}
      onClick={copy}
      aria-label={compact ? "Make a copy" : undefined}
      className={cn("shrink-0 rounded-full", className)}
    >
      <Copy aria-hidden />
      <span className={cn(compact && "sr-only sm:not-sr-only")}>
        {isPending ? "Copying…" : "Make a copy"}
      </span>
    </Button>
  );
}
