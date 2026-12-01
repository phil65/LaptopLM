import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { chatResponse } from "@/lib/chat/answer";
import { observabilityEnv } from "@/lib/env";

type Context = { params: Promise<{ id: string }> };

// Errors the answer catches (and so Next's onRequestError never sees) but someone has to
// look at: a provider refusing our key. As instrumentation.ts: no DSN, no SDK.
function report(error: unknown): void {
  if (!observabilityEnv().SENTRY_DSN) return;
  void import("@sentry/nextjs").then((Sentry) => Sentry.captureException(error));
}

// A question for the notebook's chat; the answer streams back as a UI message stream.
// The work and its tests are in src/lib/chat/answer.ts; here only the origin and the
// session.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return chatResponse(user.id, id, request, { report });
}
