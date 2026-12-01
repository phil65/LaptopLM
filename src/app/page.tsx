import { Suspense } from "react";

import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { requireUser } from "@/lib/auth/session";

import { SignOutButton } from "./sign-out-button";

// A placeholder until task 0.5 builds the notebook grid.
export default function Home() {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>
            <h1 className="text-2xl font-semibold">💻 LaptopLM</h1>
          </CardTitle>
          <CardDescription>A NotebookLM-style research notebook.</CardDescription>
        </CardHeader>
        {/* The session is request data: with Cache Components it streams in behind a
            boundary, and the card above prerenders into the static shell. */}
        <Suspense fallback={<Skeleton className="mx-6 h-8" />}>
          <SignedInAs />
        </Suspense>
      </Card>
    </main>
  );
}

async function SignedInAs() {
  const user = await requireUser();
  return (
    <div className="flex items-center justify-between gap-4 px-6">
      <p className="text-sm">Signed in as {user.isAnonymous ? "Guest" : user.name}</p>
      <SignOutButton />
    </div>
  );
}
