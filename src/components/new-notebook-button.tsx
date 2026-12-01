"use client";

import { Plus } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";

import { createNotebookAction } from "@/app/actions/notebooks";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";

// The action redirects to the new notebook; a failure (offline, the database) is a toast
// and the user stays where they are.
export function NewNotebookButton({ size = "default" }: { size?: "default" | "lg" }) {
  const [isPending, startTransition] = useTransition();

  function create() {
    startTransition(async () => {
      const result = await callAction(
        createNotebookAction,
        "Couldn't create a notebook, try again",
      );
      if (!result.ok) toast.error(result.error);
    });
  }

  return (
    <Button
      size={size}
      disabled={isPending}
      onClick={create}
      className="rounded-full px-4"
    >
      <Plus />
      {isPending ? "Creating…" : "New notebook"}
    </Button>
  );
}
