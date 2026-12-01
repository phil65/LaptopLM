"use client";

import Link from "next/link";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";

export type ErrorProps = { error: unknown; retry: () => void };

// What error.tsx shows: something failed unexpectedly (the database, a bug). The message
// says nothing of the cause: in production a server error arrives without its text
// anyway, only a digest that matches the server's log.
export function ErrorView({ error, retry }: ErrorProps) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="text-sm text-muted-foreground">
        This page couldn't be loaded. Try again in a moment.
      </p>
      <div className="flex gap-2">
        {/* retry(), not reset(): it fetches the segment from the server again, where a
            server error came from; reset() would only render the same payload anew. */}
        <Button onClick={retry}>Try again</Button>
        <Button asChild variant="outline">
          <Link href="/">Back to notebooks</Link>
        </Button>
      </div>
    </main>
  );
}
