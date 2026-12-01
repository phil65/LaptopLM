import Link from "next/link";

import { Button } from "@/components/ui/button";

// Missing and someone else's notebooks both end here: the text says neither.
export default function NotebookNotFound() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold">Notebook not found</h1>
      <p className="text-sm text-muted-foreground">
        It may have been deleted, or the link is wrong.
      </p>
      <Button asChild variant="outline">
        <Link href="/">Back to notebooks</Link>
      </Button>
    </main>
  );
}
