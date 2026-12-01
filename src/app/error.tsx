"use client";

import { ErrorView, type ErrorProps } from "@/components/error-view";

// Everything below the root layout (home, sign-in) that has no closer boundary.
export default function RootError(props: ErrorProps) {
  return <ErrorView {...props} />;
}
