import { reportError, traceUser } from "@/lib/app-sentry";
import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { reportResponse } from "@/lib/studio/reports";

type Context = { params: Promise<{ id: string }> };

// A studio report (FAQ, study guide, briefing doc, timeline, custom), streamed back as a
// UI message stream and into a new note. The work and its tests are in
// src/lib/studio/reports.ts; here only the origin and the session.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  await traceUser(user.id);
  const { id } = await params;
  return reportResponse(user.id, id, request, { report: reportError });
}
