import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { observabilityEnv } from "@/lib/env";
import { reportResponse } from "@/lib/studio/reports";

type Context = { params: Promise<{ id: string }> };

// Errors the report catches (and so Next's onRequestError never sees) but someone has to
// look at: a provider refusing our key. As instrumentation.ts: no DSN, no SDK.
function report(error: unknown): void {
  if (!observabilityEnv().SENTRY_DSN) return;
  void import("@sentry/nextjs").then((Sentry) => Sentry.captureException(error));
}

// A studio report (FAQ, study guide, briefing doc, timeline, custom), streamed back as a
// UI message stream and into a new note. The work and its tests are in
// src/lib/studio/reports.ts; here only the origin and the session.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return reportResponse(user.id, id, request, { report });
}
