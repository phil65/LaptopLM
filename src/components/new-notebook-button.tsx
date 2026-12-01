"use client";

import { Plus } from "lucide-react";
import { useFormStatus } from "react-dom";

import { createNotebookAction } from "@/app/actions/notebooks";
import { Button } from "@/components/ui/button";

// A form, so it works before hydration too; the action redirects to the new notebook.
export function NewNotebookButton({ size = "default" }: { size?: "default" | "lg" }) {
  return (
    <form action={createNotebookAction}>
      <SubmitButton size={size} />
    </form>
  );
}

function SubmitButton({ size }: { size: "default" | "lg" }) {
  // Pending until the notebook page is there: the redirect is part of the action.
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size={size} disabled={pending} className="rounded-full px-4">
      <Plus />
      {pending ? "Creating…" : "New notebook"}
    </Button>
  );
}
