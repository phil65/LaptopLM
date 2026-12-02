import { reportError, traceUser } from "@/lib/app-sentry";
import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { chatResponse } from "@/lib/chat/answer";

type Context = { params: Promise<{ id: string }> };

// A question for the notebook's chat; the answer streams back as a UI message stream.
// The work and its tests are in src/lib/chat/answer.ts; here only the origin and the
// session.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  await traceUser(user.id);
  const { id } = await params;
  return chatResponse(user.id, id, request, { report: reportError });
}
