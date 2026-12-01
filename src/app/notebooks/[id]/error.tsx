"use client";

import { ErrorView, type ErrorProps } from "@/components/error-view";

// A notebook that fails to load: the link home stays one click away.
export default function NotebookError(props: ErrorProps) {
  return <ErrorView {...props} />;
}
