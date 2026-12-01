import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";

import { AuthErrorToast } from "@/components/auth-error-toast";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { getSession } from "@/lib/auth/session";

import { SignInButtons } from "./sign-in-buttons";

export const metadata: Metadata = { title: "Sign in · LaptopLM" };

export default function SignInPage() {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      {/* A GitHub sign-in that failed comes back here (errorCallbackURL). */}
      <AuthErrorToast />
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1 className="text-2xl font-semibold">💻 LaptopLM</h1>
          </CardTitle>
          <CardDescription>A NotebookLM-style research notebook.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* The session is request data: the card prerenders, the buttons stream in. */}
          <Suspense fallback={<ButtonsSkeleton />}>
            <SignedOutOnly />
          </Suspense>
        </CardContent>
      </Card>
    </main>
  );
}

// Anyone signed in (a guest too) goes home: "Try as guest" must not replace a GitHub
// session. Guests link GitHub from the home page.
async function SignedOutOnly() {
  if (await getSession()) redirect("/");
  return <SignInButtons />;
}

function ButtonsSkeleton() {
  return (
    <div className="flex flex-col gap-2">
      <Skeleton className="h-9" />
      <Skeleton className="h-9" />
    </div>
  );
}
